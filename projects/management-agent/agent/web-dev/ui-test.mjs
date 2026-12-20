// ui-test.mjs: DEV ONLY. Interaction test of the phase 9 console in headless Chrome over the DevTools protocol (no
// Puppeteer or Playwright needed: Node's built-in WebSocket speaks CDP).
//
//   node projects/management-agent/agent/web-dev/ui-test.mjs [mockup.html]       (default: <tmpdir>/ui-mockup.html)
//
// Part 1 drives the single-file mock-up (keys, clicks, refresh) and checks the EFFECTS in the DOM: one row per VM, the
// keyboard cursor and inspector, filters, an in-place refresh that rebuilds only the row whose data changed and keeps
// ticks, the open inspector, scroll and search, focus kept on a counter across repaints, 409/429 texts, the composer
// pre-fill, focus mode, collapsed groups, persistence across a reload, and Enter left alone outside the table.
// Part 2 starts web-dev/serve-dev.mjs and loads the REAL modules under the production CSP, failing on any exception,
// console error or CSP report.
// Every check prints PASS/FAIL; the exit code is the number of failures. Callbacks never return large objects (only
// strings, numbers, booleans and small arrays).

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DEV = dirname(fileURLToPath(import.meta.url));
const MOCK = process.argv[2] ?? join(tmpdir(), "ui-mockup.html"); // build-mockup.mjs's default output
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };

// ---- a minimal CDP client ------------------------------------------------------------------------------------------
const udd = mkdtempSync(join(tmpdir(), "ui-test-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", `--user-data-dir=${udd}`, "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
let port = null;
for (let i = 0; i < 100 && !port; i++) { await wait(100); const f = join(udd, "DevToolsActivePort"); if (existsSync(f)) port = Number(readFileSync(f, "utf8").split("\n")[0]); }
if (!port) throw new Error("Chrome did not start");
const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 0; const pending = new Map(); const problems = [];
ws.addEventListener("message", (m) => {
	const msg = JSON.parse(m.data);
	if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
	if (msg.method === "Runtime.exceptionThrown") problems.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`.slice(0, 300));
	if (msg.method === "Network.requestWillBeSent") netLog.push({ method: msg.params.request.method, url: msg.params.request.url }); // Atlas Task 3: the sign-out check
	if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") problems.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`.slice(0, 300));
	if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error" && !/favicon/.test(msg.params.entry.url ?? "")) problems.push(`log: ${msg.params.entry.text}`.slice(0, 300));
	// Roadmap 3.6: a fixture carries onerror=alert(1); a dialog would block every later evaluate, so it is dismissed and recorded.
	if (msg.method === "Page.javascriptDialogOpening") { dialogs.push(msg.params.message); ws.send(JSON.stringify({ id: ++seq, method: "Page.handleJavaScriptDialog", params: { accept: true } })); }
});
const dialogs = [], netLog = [];
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${r.result.exceptionDetails.exception?.description}`); return r.result?.result?.value; };
const KEYS = { ".": [190, "."], Enter: [13, "\r"], Escape: [27, ""], ArrowDown: [40, ""], ArrowUp: [38, ""], ArrowLeft: [37, ""], ArrowRight: [39, ""], Home: [36, ""], End: [35, ""], PageUp: [33, ""], PageDown: [34, ""], Tab: [9, ""], " ": [32, " "], "/": [191, "/"], "+": [187, "+"], "-": [189, "-"] };
async function key(k) {
	const [code, text] = KEYS[k] ?? [k.toUpperCase().charCodeAt(0), k];
	await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, windowsVirtualKeyCode: code, text: text || undefined });
	await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, windowsVirtualKeyCode: code });
	await wait(120);
}
await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
// Every navigation gets a fresh query string: a URL that differs from the current one only in its #fragment would be a
// same-document navigation (no reload), and the mock-up's scripted view would not run.
let navN = 0;
async function go(url, settle = 1800) { const u = new URL(url); u.searchParams.set("nav", String(++navN)); await send("Page.navigate", { url: u.href }); await wait(settle); await visibleOrStop(); }
// Final review 2 (T10, TRI-2): a browser that reports the page hidden (backgrounded, occluded, App Nap) stops the console's 1 s
// scheduler, and every later check would fail for that one environment fault (the aborted run at cdfb427: ~130 unrelated FAILs). So
// after each navigation of the MAIN tab the page's visibility is read once (no extra wait). Not "visible": the tab is brought to the
// front once (a second tab of the Task 25 checks may have been in front); still not visible: one line, and the run stops (rerun).
async function visibleOrStop() {
	const vis = async () => { try { return await ev(`document.visibilityState`); } catch { return "unreadable"; } };
	let v = await vis();
	if (v === "visible") return;
	await send("Page.bringToFront"); await wait(300);
	const v2 = await vis();
	if (v2 === "visible") { console.log(`  note: the page reported '${v}' after a navigation; visible again once brought to the front`); return; }
	console.log(`STOP: the browser reports the page '${v2}' after a navigation (not a console fault): its timers are throttled, so the remaining checks would fail for that reason alone; rerun the suite`);
	try { ws.close(); chrome.kill(); } catch {} await wait(300); try { rmSync(udd, { recursive: true, force: true }); } catch {}
	process.exit(99);
}
const rowNames = () => ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm)`);
// Atlas phase 1 Task 2: the inspector lives in the dock (#insp-dock) and follows the workspace selection even while the dock shows
// the Agent, so its title is read inside the dock whether or not that pane is on show; no selection = "Select a guest", no title.
const inspTitle = () => ev(`document.querySelector("#insp-dock #inspector #insp-title")?.textContent ?? null`);
// The dock's state as dock.js reflects it on <body> (dockMode() is module-scoped in the bundle): data-dock-mode = the selected
// mode (agent | inspector), data-dock = what is on show (agent | inspector | split), class focus-workspace = the dock hidden (Z).
const dockMode = () => ev(`document.body.dataset.dockMode ?? null`);
const dockShown = () => ev(`document.body.dataset.dock ?? null`);
const paneShown = (id) => ev(`(() => { const e = document.querySelector("#${id}"); if (!e) return null; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`);
// Atlas Task 11: the composer keeps a draft (text and context chips) per conversation in localStorage, across reloads. A check that
// pre-fills it clears it completely afterwards (the chips' remove buttons, the field, the stored drafts), so a later send in
// another section carries no "About:" line from this one.
const clearComposer = () => ev(`(() => { for (const b of [...document.querySelectorAll("#composer-ctx .ctx-x")]) b.click(); const p = document.querySelector("#prompt"); p.value = ""; p.dispatchEvent(new Event("input")); try { localStorage.removeItem("vmh-drafts"); } catch {} return true; })()`);
/** The context chips on show, by name. */
const ctxChips = () => ev(`[...document.querySelectorAll("#composer-ctx .ctx-chip .ctx-name")].map((n) => n.textContent)`);

// ==== part 1: the mock-up ===========================================================================================
await go(`file://${MOCK}#theme=dark&tab=fleet`);
let names = await rowNames();
check("one row per VM (29 VMs, no duplicates)", names.length === 29 && new Set(names).size === 29, `${names.length} rows`);
check("multi-homed VM marked once", (await ev(`document.querySelector('tr.vrow[data-vm="gw-01"] .mh')?.textContent`)) === "+2");

await ev(`document.activeElement?.blur(), true`);
await key("j"); await key("j"); await key("j");
const cur = await ev(`document.querySelector("tr.vrow.is-cursor")?.dataset.vm`);
check("j moves the cursor", cur === names[2], `cursor ${cur}`);
await key("Enter");
check("Enter opens the inspector on the cursor row", (await inspTitle()) === names[2]);
await key("]"); check("] steps to the next VM", (await inspTitle()) === names[3]);
await key("["); check("[ steps back", (await inspTitle()) === names[2]);
await key("2"); await wait(200);
check("2 shows the patch section", (await ev(`document.querySelector("#itab-patch")?.getAttribute("aria-selected")`)) === "true");
await key("Escape");
check("Esc closes the inspector", (await inspTitle()) === null);
check("focus returns to the table row", (await ev(`document.activeElement?.dataset?.vm ?? document.activeElement?.tagName`)) === names[2]);

await key("/");
check("/ focuses the search", (await ev(`document.activeElement?.id`)) === "fleet-q");
await send("Input.insertText", { text: "web" }); await wait(200);
names = await rowNames();
check("search narrows the rows", names.length === 4 && names.every((n) => n.startsWith("web-")), names.join(","));
await key("Escape"); await wait(150);
check("Esc in the search clears it", (await rowNames()).length === 29);

await ev(`document.querySelector('.ctr[data-issue="security"]').focus(), true`);
await key("Enter"); await wait(250);
names = await rowNames();
check("security counter filters", names.length > 0 && names.length < 29 && (await ev(`document.querySelector('.ctr[data-issue="security"]').getAttribute("aria-pressed")`)) === "true", names.join(","));
check("the counter keeps keyboard focus after the repaint", (await ev(`document.activeElement?.dataset?.issue`)) === "security");
await key("Enter"); await wait(250);
check("pressing it again clears the filter", (await rowNames()).length === 29);

// In-place refresh with a real change.
await ev(`document.querySelector('tr.vrow[data-vm="web-01"] input').click(), true`);
await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(600);
await ev(`(document.querySelector("#fleet-scroll").scrollTop = 120, true)`);
// Final review E2: the rows are marked only once the start has settled: every scheduler job the page has registered so far has
// run at least once and the fleet table has had no row change for 1.5 s (at most 20 s). The flake was a late first read (a
// job's first run landing after the marks) rebuilding rows that the check then blamed on the refresh.
await ev(`(() => { window.__e2rows = 0; new MutationObserver((ms) => { if (ms.some((m) => m.type === "childList")) window.__e2rows = Date.now(); }).observe(document.querySelector("#fleet-body"), { childList: true, subtree: true }); return true; })()`);
for (let t0 = Date.now(); Date.now() - t0 < 20_000;) {
	const st = await ev(`JSON.stringify({ quiet: Date.now() - window.__e2rows, runs: window.__mock.pollRuns() })`);
	const { quiet, runs } = JSON.parse(st);
	if (quiet >= 1500 && Object.keys(runs).length && Object.values(runs).every((n) => n >= 1)) break;
	await wait(250);
}
await ev(`document.querySelectorAll("#fleet-body tr.vrow").forEach((r) => { r.__keep = 1; }), true`);
const before = await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]').textContent`);
await ev(`window.__mock.setPending("web-02", 99)`);
await ev(`document.dispatchEvent(new Event("visibilitychange")), true`);
// Task 4 fix round 1: wait for the refresh itself (the changed figure on show), at most 5 s, instead of a fixed 1.5 s that a
// loaded machine could outrun; then a short settle so a second paint (if any) would be seen by the check below.
for (let t0 = Date.now(); Date.now() - t0 < 5000;) { if ((await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]')?.textContent ?? ""`)).startsWith("99")) break; await wait(100); }
await wait(300);
const after = await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]').textContent`);
check("refresh applies the changed figure", after.startsWith("99") && !before.startsWith("99"), `${before} → ${after}`);
{ const rebuilt = await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].filter((r) => !r.__keep).map((r) => r.dataset.vm).join(",")`);
check("only the changed row was rebuilt", rebuilt === "web-02", `rebuilt: ${rebuilt || "none"} · runs ${JSON.stringify(await ev(`window.__mock.pollRuns()`))}`); }
check("tick survives the refresh", (await ev(`document.querySelector('tr.vrow[data-vm="web-01"] input').checked`)) === true);
check("inspector stays open on its VM", (await inspTitle()) === "db-01");
check("scroll position survives", Math.abs((await ev(`document.querySelector("#fleet-scroll").scrollTop`)) - 120) <= 2);

// Inventory refresh: started, then 409 while it runs, then 429 within 2 minutes.
await ev(`document.querySelector("#fleet-collect").click(), true`); await wait(500);
check("collect now starts", /Collecting/.test(await ev(`document.querySelector("#fleet-refresh-out").textContent`)));
await wait(3200); await ev(`document.querySelector("#fleet-collect").click(), true`); await wait(500);
check("a second collect while running shows the 409 text", /Already collecting/.test(await ev(`document.querySelector("#fleet-refresh-out").textContent`)));
await wait(17_500); await ev(`document.querySelector("#fleet-collect").click(), true`); await wait(500);
check("collect again within 2 minutes shows the 429 text", /under 2 minutes/.test(await ev(`document.querySelector("#fleet-refresh-out").textContent`)));

// Ask the agent about the ticked rows.
await ev(`document.querySelector('tr.vrow[data-vm="web-03"] input').click(), true`);
// Atlas Task 11: "ask the agent" adds one removable context chip per VM (the field is left as it is), shows the Agent and focuses
// the field; a removed chip goes, asking again adds it back after the others; the sent text starts with the chips' "About:" line.
const askSel = `[...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent))`;
await ev(`${askSel}.click(), true`); await wait(200);
{
	const chips1 = await ctxChips(), focused = await ev(`document.activeElement?.id`), field1 = await ev(`document.querySelector("#prompt").value`);
	await ev(`[...document.querySelectorAll("#composer-ctx .ctx-chip")].find((c) => c.querySelector(".ctx-name")?.textContent === "web-03")?.querySelector(".ctx-x")?.click(), true`); await wait(100);
	const chips2 = await ctxChips();
	await ev(`${askSel}.click(), true`); await wait(200);
	const chips3 = await ctxChips();
	const n0 = await ev(`window.__mock.sendLog.length`);
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "why are these behind?"; document.querySelector("#composer").requestSubmit(); return true; })()`); await wait(900);
	const sent = await ev(`window.__mock.sendLog.at(-1)?.text ?? ""`);
	// (Task 20: each guest is named with its uuid, read from its row.)
	const uw1 = await ev(`document.querySelector('tr.vrow[data-vm="web-01"]').dataset.uuid`), uw3 = await ev(`document.querySelector('tr.vrow[data-vm="web-03"]').dataset.uuid`);
	check("composer: ask about two VMs adds two removable chips and the sent text starts 'About: web-01 (uuid …), web-03 (uuid …)'",
		chips1.join() === "web-01,web-03" && field1 === "" && focused === "prompt" && (await dockMode()) === "agent" && (await dockShown()) === "agent" && chips2.join() === "web-01" && chips3.join() === "web-01,web-03"
		&& (await ev(`window.__mock.sendLog.length`)) === n0 + 1 && sent === `About: "web-01" (uuid ${uw1}), "web-03" (uuid ${uw3})\nwhy are these behind?` && (await ctxChips()).length === 0 && (await ev(`document.querySelector("#prompt").value`)) === "",
		JSON.stringify({ chips1, field1, focused, chips2, chips3, sent, after: await ctxChips(), dock: await dockMode() }));
}
await clearComposer(); await ev(`(document.activeElement.blur(), true)`);

await key("z"); check("Z turns focus mode on (the dock is hidden, body.focus-workspace)", (await ev(`document.body.classList.contains("focus-workspace")`)) === true && (await paneShown("dock")) === false);
await key("z"); check("Z turns it off (the dock is shown again)", (await ev(`document.body.classList.contains("focus-workspace")`)) === false && (await paneShown("dock")) === true);

// Inspector sections that fetch.
await key("4"); await wait(700);
check("performance section draws bars", (await ev(`document.querySelectorAll("#insp-body .perf-row").length`)) >= 5);
await key("6"); await wait(700);
check("activity section draws a timeline", (await ev(`document.querySelectorAll("#insp-body .tl-item").length`)) >= 3);
// Phase 10 stage 4: activity records, the approver filter, and guest/agent text shown as text only.
check("activity: action records and the window are drawn, with the approver and the payload hash",
	(await ev(`document.querySelectorAll("#insp-body .tl-action").length`)) === 2 && (await ev(`document.querySelectorAll("#insp-body .tl-window").length`)) === 1
	&& /window w-mock01/.test(await ev(`document.querySelector("#insp-body .tl-action").textContent`)) && /payload sha256 (ab){32}/.test(await ev(`document.querySelector("#insp-body").textContent`)));
check("activity: markup in a command or the output stays text (no element, no script ran)",
	(await ev(`!!document.querySelector("#insp-body img, #insp-body b.planted")`)) === false && (await ev(`window.__xss === undefined`)) === true);
await ev(`(() => { const s = document.querySelector('#insp-body select[aria-label="approved by"]'); s.value = "owner"; s.dispatchEvent(new Event("change")); return true; })()`); await wait(100);
check("activity: filtering by the owner's Touch ID keeps only that action",
	(await ev(`document.querySelectorAll("#insp-body .tl-item").length`)) === 1 && /set up · owner \(touch id\) · exit 1/.test(await ev(`document.querySelector("#insp-body .tl-item").textContent`)));
await ev(`(() => { const s = document.querySelector('#insp-body select[aria-label="approved by"]'); s.value = "all"; s.dispatchEvent(new Event("change")); return true; })()`);
await key("5"); await wait(700);
check("snapshots section lists snapshots", (await ev(`document.querySelectorAll("#insp-body tbody tr").length`)) >= 1);
await ev(`document.querySelector('tr.vrow[data-vm="sbx-alpha-01"]').click(), true`); await wait(300); await key("2"); await wait(300);
check("a skipped sandbox says why instead of showing ?", /Not collected: sandbox/.test(await ev(`document.querySelector("#insp-body").textContent`)));
await key("Escape");

// Grouping: collapse every group; the table must not claim that nothing matches.
await ev(`(() => { const s = document.querySelectorAll(".fleet-tools select")[1]; s.value = "network"; s.dispatchEvent(new Event("change")); return true; })()`);
await ev(`document.querySelectorAll(".grp-btn").forEach((b) => b.click()), true`); await wait(200);
check("all groups collapsed: no 'no VM matches' row", (await ev(`document.querySelectorAll("#fleet-body tr.empty").length`)) === 0 && (await rowNames()).length === 0);

// Persistence across a reload (no hash this time, so the stored view is what loads).
await ev(`(() => { const q = document.querySelector("#fleet-q"); q.value = "ci-"; q.dispatchEvent(new Event("input")); return true; })()`);
await go(`file://${MOCK}?reload=1`);
check("search and group-by survive a reload", (await ev(`document.querySelector("#fleet-q").value`)) === "ci-" && (await ev(`document.querySelectorAll(".fleet-tools select")[1].value`)) === "network");

// Enter on a <summary> in the transcript must open it, not the inspector.
await ev(`(() => { const s = document.querySelector("#transcript details summary"); s.tabIndex = 0; s.focus(); return true; })()`);
await key("Enter"); await wait(200);
check("Enter on a summary opens it and leaves the inspector shut", (await ev(`document.querySelector("#transcript details").open`)) === true && (await inspTitle()) === null);

// Sorting and a filter chip.
await go(`file://${MOCK}#theme=dark&tab=fleet`);
const firstLast = () => ev(`(() => { const r = [...document.querySelectorAll("#fleet-body tr.vrow")]; return [r[0]?.dataset.vm, r.at(-1)?.dataset.vm]; })()`);
await ev(`document.querySelector('.th-btn[data-sort="name"]').click(), true`); await wait(150);
const desc = await firstLast();
check("clicking the sorted header reverses it (aria-sort descending)", (await ev(`document.querySelector('.th-btn[data-sort="name"]').closest("th").getAttribute("aria-sort")`)) === "descending" && desc[0] === "win-dc-01", desc.join(" … "));
await ev(`document.querySelector('.th-btn[data-sort="patch"]').click(), true`); await wait(150);
check("another header sorts by it, ascending", (await ev(`document.querySelector('.th-btn[data-sort="patch"]').closest("th").getAttribute("aria-sort")`)) === "ascending" && (await ev(`document.querySelector('.th-btn[data-sort="name"]').closest("th").getAttribute("aria-sort")`)) === "none");
await ev(`[...document.querySelectorAll(".fleet-tools .seg-opt")].find((b) => b.textContent === "windows").click(), true`); await wait(150);
check("the windows chip leaves the two Windows VMs", (await rowNames()).join(",") === "win-app-01,win-dc-01" || (await rowNames()).sort().join(",") === "win-app-01,win-dc-01", (await rowNames()).join(","));
await ev(`[...document.querySelectorAll(".fleet-tools .seg-opt")].filter((b) => b.textContent === "all")[1].click(), true`);
await ev(`document.querySelector('.th-btn[data-sort="name"]').click(), true`);

// A view change keeps the selection: the inspector lives in the dock (Atlas Task 2), so the new view is shown in the workspace
// and the inspector keeps its VM.
await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="network"]').click(), true`); await wait(800);
check("switching view keeps the inspector in the dock", (await inspTitle()) === "db-01" && (await ev(`(() => { const r = document.querySelector("#tab-network").getBoundingClientRect(); return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + 60)?.closest("#tab-network")); })()`)) === true);
await ev(`[...document.querySelectorAll("#tab-network .vm-chip")].find((b) => b.textContent.startsWith("web-02")).click(), true`); await wait(500);
check("a network chip opens the inspector (an explicit open: the dock switches to Inspector)", (await inspTitle()) === "web-02" && /\d+ \/ 29/.test(await ev(`document.querySelector(".insp-nav .label").textContent`)) && (await dockMode()) === "inspector" && (await paneShown("insp-dock")) === true);
await key("Escape");

// Cold start on the network tab, inspector opened before the fleet tab was ever shown: prev/next must work.
await go(`file://${MOCK}#theme=dark&tab=network&vm=db-01`, 2200);
check("inspector from a cold network tab has its place in the fleet order", (await inspTitle()) === "db-01" && /\d+ \/ 29/.test(await ev(`document.querySelector(".insp-nav .label").textContent`)), await ev(`document.querySelector(".insp-nav .label")?.textContent`));
{ // (final review E3, TST-9: the NEXT guest in the fleet's order, not merely "not db-01": a cleared selection would pass that)
	const order = await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm)`);
	const want = order.length ? order[order.indexOf("db-01") + 1] ?? null : null;
	await key("]"); const got = await inspTitle();
	check("and ] steps to the next VM", got !== null && got !== "db-01" && (want === null || got === want), `${got} (want ${want ?? "the next in the inspector's order"})`); }
await key("Escape");

// W0.3: the card shows the first 8 hex of the plan's content digest (since roadmap 3.2 stage 2 the owner compares it with the
// broker page's, where the changed-content refusal now lives: broker/ceremony-page-test.mjs).
const cardDigest = () => ev(`(() => { const r = [...document.querySelectorAll("#approvals .plan .meta-row")].find((x) => x.querySelector("dt")?.textContent === "digest"); return r ? r.querySelector("dd").textContent : ""; })()`);
check("W0.3: the approval card shows 'digest' with the first 8 hex of the plan's content digest", (await cardDigest()) === "5e0d2c7a", await cardDigest());
// Roadmap 3.2: the card links to the broker's approval page (new tab, no opener, no referrer) with the digest's first 8 hex to
// compare there. Stage 2 (Task 5): that link is the ONLY way to approve: the card has no approve button and runs no Touch ID
// ceremony; deny stays.
check("3.2: the approval card links 'Approve in the broker window' to http://localhost:8471/approve/<plan id>, target _blank, rel noopener noreferrer",
	(await ev(`(() => { const c = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); const a = c?.querySelector("a.broker-approve"); return !!a && a.getAttribute("href") === "http://localhost:8471/approve/p-7f31aa00bb" && a.target === "_blank" && a.rel === "noopener noreferrer" && a.textContent.startsWith("Approve in the broker window") && /5e0d2c7a/.test(c.querySelector(".broker-link").textContent); })()`)) === true,
	await ev(`document.querySelector("#approvals .plan .broker-link")?.outerHTML ?? "no link"`));
check("3.2 stage 2: the console's approval card has NO approve button (deny only), and nothing on the page can start a WebAuthn ceremony",
	(await ev(`(() => { const b = [...document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"] button')].map((x) => x.textContent); return !b.some((t) => /approve|touch id/i.test(t)) && b.includes("deny"); })()`)) === true,
	await ev(`[...document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"] button')].map((x) => x.textContent).join("|")`));
// Deny from the console still works (no passkey): the card says so and the plan moves to "recent decisions".
await ev(`[...document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"] button')].find((b) => b.textContent === "deny").click(), true`);
{ let outcome = "", t = 0; for (; t < 4000 && !/Denied/.test(outcome); t += 100) { await wait(100); outcome = await ev(`[...document.querySelectorAll("#approvals .plan .outcome")].map((o) => o.textContent).join(" | ")`); }
check("3.2 stage 2: deny from the console still works (no Touch ID) and reports", /Denied \(denied\)\. Nothing was changed\./.test(outcome), `${outcome} (after ${t} ms)`); }
// Task 9: running host plans. The fixture has 10 recent decisions, all newer than the executing host_maintenance plan.
await wait(800); // the card was just rebuilt by the refresh after the approval; its job lines load a moment later
const runCard = (id) => `document.querySelector('#approvals article.plan.running[data-plan="${id}"]')`;
check("running host_maintenance card shows Stop even with 10 newer decisions",
	(await ev(`!!${runCard("p-hm9run0001")} && !!${runCard("p-hm9run0001")}.querySelector("button.btn.stop") && /recent decisions · 1\\d/.test(document.querySelector("#approvals .recent-plans summary")?.textContent ?? "") && /\\| running/.test(${runCard("p-hm9run0001")}.querySelector(".label").textContent)`)) === true);
check("a running host_firmware card has no Stop", (await ev(`!!${runCard("p-hm9run0002")} && !${runCard("p-hm9run0002")}.querySelector("button")`)) === true);
check("job lines render as text (an <img> in the fixture output stays text)",
	(await ev(`(() => { const c = ${runCard("p-hm9run0001")}; const pre = c.querySelector("pre"); return !!pre && /<img src=x/.test(pre.textContent) && !c.querySelector("img") && !window.__xss; })()`)) === true);
await ev(`(window.__confirms = [], window.confirm = (m) => { window.__confirms.push(m); return false; }, window.__mock.stopLog.length = 0, true)`);
await ev(`${runCard("p-hm9run0001")}.querySelector("button.btn.stop").click(), true`); await wait(300);
check("Stop asks confirm first and POSTs nothing when it is declined", (await ev(`window.__confirms.length === 1 && window.__mock.stopLog.length === 0`)) === true);
await ev(`(window.confirm = (m) => { window.__confirms.push(m); return true; }, true)`);
await ev(`${runCard("p-hm9run0001")}.querySelector("button.btn.stop").click(), true`); await wait(500);
check("Stop asks confirm, then POSTs /api/plans/<id>/stop",
	(await ev(`window.__confirms.length === 2 && window.__mock.stopLog.length === 1 && window.__mock.stopLog[0].path === "/api/plans/p-hm9run0001/stop" && /Stop requested/.test(${runCard("p-hm9run0001")}.querySelector(".stop-outcome").textContent)`)) === true);
// Fix round 1 (I2): a NEW running card shows its job lines as soon as it is on the page (its first read must not be skipped
// for a card that is not attached yet), and a slow /api/delegations (which sits between building and attaching the card)
// must not stop the refresh timer: later changes of the job log still arrive.
const jobText = (id) => ev(`${runCard(id)}?.querySelector("pre")?.textContent ?? "(no card)"`);
await ev(`window.__mock.addRunning("p-hm9run0003", "first line for card three"), true`);
let t3 = "(no card)"; for (let i = 0; i < 30 && t3 === "(no card)"; i++) { await wait(500); t3 = await jobText("p-hm9run0003"); }
await wait(1000);
check("a new running card shows its job lines within about a second of appearing", (await jobText("p-hm9run0003")) === "first line for card three", await jobText("p-hm9run0003"));
await ev(`(window.__mock.delegationsDelay.ms = 7000, window.__mock.addRunning("p-hm9run0004", "slow card first"), true)`);
let t4 = "(no card)"; for (let i = 0; i < 60 && t4 === "(no card)"; i++) { await wait(500); t4 = await jobText("p-hm9run0004"); }
await ev(`(window.__mock.delegationsDelay.ms = 0, window.__mock.setJob("p-hm9run0004", "slow card second"), true)`);
await wait(14000); // overlapping slow renders: a card built later may be the one that ends up attached
check("a slow /api/delegations does not freeze the job lines (the timer outlives the detached first ticks)", (await jobText("p-hm9run0004")) === "slow card second", await jobText("p-hm9run0004"));
await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`); await wait(600);
await ev(`document.querySelector('tr.vrow[data-vm="sbx-alpha-01"]').click(), true`); await wait(400); await key("7"); await wait(300);
await ev(`[...document.querySelectorAll("#insp-body .stop-panel button")][0].click(), true`); await wait(200);
check("stop refuses a reason under 5 characters", /5 characters/.test(await ev(`document.querySelector("#insp-body .stop-panel .outcome").textContent`)));
await ev(`(() => { const i = document.querySelector("#insp-body .stop-panel input"); i.value = "probing the backend"; return true; })()`);
await ev(`[...document.querySelectorAll("#insp-body .stop-panel button")][0].click(), true`); await wait(600);
check("a sandbox stop runs at once", /Stopping: plan/.test(await ev(`document.querySelector("#insp-body .stop-panel .outcome").textContent`)));
await ev(`document.querySelector('tr.vrow[data-vm="web-01"]').click(), true`); await wait(400);
await ev(`(() => { const i = document.querySelector("#insp-body .stop-panel input"); i.value = "sending spam"; return true; })()`);
await ev(`[...document.querySelectorAll("#insp-body .stop-panel button")][0].click(), true`); await wait(600);
// (Ruling T5-b: the text points at the reviews tray, where the card now lives, never "under approvals".)
{ const t = await ev(`document.querySelector("#insp-body .stop-panel .outcome").textContent`);
check("any other VM's stop waits for Touch ID, and points at the reviews tray", /Waiting for your Touch ID/.test(t) && /reviews tray/.test(t) && !/under approvals/.test(t), t); }
await key("Escape");
// A compaction summary renders as markdown in its own block (not as a message from the owner), from escaped text only. Since
// Atlas Task 15 it is a folded card (<details>, closed): the four checks below open it first ("compaction: folded card" in the T15
// section checks that it starts closed).
const cmp = `document.querySelector("#transcript .msg.compaction")`;
await ev(`(${cmp}.open = true, true)`); await wait(100);
check("compaction summary: its own block, labelled, not shown as the owner's message", (await ev(`!!${cmp} && /compacted/.test(${cmp}.querySelector(".label").textContent) && !${cmp}.classList.contains("user")`)) === true);
check("compaction summary: headings, lists, bold and code rendered", (await ev(`(() => { const b = ${cmp}.querySelector(".body"); return b.querySelectorAll("h3,h4").length >= 3 && b.querySelectorAll("li").length >= 3 && !!b.querySelector("strong") && !!b.querySelector("code") && !!b.querySelector("blockquote"); })()`)) === true);
check("compaction summary: task boxes shown as ticks, no raw markdown or wrapper left", (await ev(`(() => { const b = ${cmp}.querySelector(".body"), t = b.textContent; return b.querySelectorAll(".task.done").length === 1 && b.querySelectorAll(".task.open").length === 1 && !/[#][#] |\\[x\\]|<summary>|compacted into the following/.test(t); })()`)) === true);
check("compaction summary: HTML inside it stays text (no element made)", (await ev(`!${cmp}.querySelector("img") && /<img src=x/.test(${cmp}.textContent)`)) === true);
const msgs = await ev(`document.querySelectorAll("#transcript .msg").length`);
await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "hello from the test"; document.querySelector("#composer").requestSubmit(); return true; })()`); await wait(800);
// Atlas Task 10: while the reply streams, it is in the activity strip (labelled, not saved yet) and NOT in the transcript; once
// saved it is in the transcript and the strip names it as the last saved entry.
const sendMid = await ev(`(() => { const t = (s) => document.querySelector(s)?.textContent ?? null; return { label: t("#act-label"), partial: t("#act-partial"), tools: [...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.textContent), msgs: document.querySelectorAll("#transcript .msg").length }; })()`);
await wait(1800);
const sendEnd = await ev(`(() => { const last = [...document.querySelectorAll("#transcript .msg.agent")].at(-1); return { msgs: document.querySelectorAll("#transcript .msg").length, text: last?.textContent ?? "", id: last?.dataset.id ?? null, saved: document.querySelector("#act-saved")?.textContent ?? null }; })()`);
check("send shows the message and the streamed reply", sendMid.label === "agent working · not saved yet" && /Looking at the inventory/.test(sendMid.partial ?? "") && /^vm_inventory · running/.test(sendMid.tools[0] ?? "") && sendMid.msgs === msgs + 1
	&& sendEnd.msgs === msgs + 2 && /mock-up/.test(sendEnd.text) && sendEnd.saved !== null && sendEnd.saved.startsWith(`last saved: agent · #${sendEnd.id} · `), JSON.stringify({ msgs, sendMid, sendEnd: { ...sendEnd, text: sendEnd.text.slice(0, 40) } }));
const theme0 = await ev(`document.documentElement.dataset.theme`);
await ev(`document.querySelector("#theme").click(), true`);
check("theme toggles", (await ev(`document.documentElement.dataset.theme`)) !== theme0);
// Atlas Task 3: density lives in the header's account menu.
await ev(`document.querySelector('#account-menu .seg-opt[data-density="default"]')?.click(), true`);
check("density switches (the account menu's control)", (await ev(`document.documentElement.dataset.density`)) === "default");
await ev(`document.querySelector('#account-menu .seg-opt[data-density="compact"]')?.click(), true`);

// Layout: drag the dock's handle, keyboard on the handle, persistence across a reload (Atlas Task 2: the dock replaces the
// panel; its width is the shown mode's, here the Agent's).
await ev(`document.querySelector("#dock-agent-btn")?.click(), true`); await wait(200);
const dockW = () => ev(`document.querySelector("#dock")?.getBoundingClientRect().width ?? -1`);
const w0 = await dockW();
const hx = await ev(`(() => { const r = document.querySelector("#dock-handle")?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + 200] : [0, 0]; })()`);
await send("Input.dispatchMouseEvent", { type: "mousePressed", x: hx[0], y: hx[1], button: "left", clickCount: 1 });
for (let d = 20; d <= 200; d += 20) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hx[0] - d, y: hx[1], button: "left", buttons: 1 });
await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hx[0] - 200, y: hx[1], button: "left", clickCount: 1 }); await wait(200);
const w1 = await dockW();
check("dragging the handle widens the dock", Math.abs(w1 - w0 - 200) <= 4, `${Math.round(w0)} → ${Math.round(w1)}`);
await ev(`document.querySelector("#dock-handle")?.focus(), true`); await key("ArrowRight");
const w2 = await dockW();
check("→ on the handle narrows it by 40 px", Math.abs(w1 - w2 - 40) <= 2, `${Math.round(w1)} → ${Math.round(w2)}`);
await go(`file://${MOCK}?reload=2`);
check("the width survives a reload", Math.abs((await dockW()) - w2) <= 2 && (await dockMode()) === "agent", `${Math.round(w2)} → ${Math.round(await dockW())}`);
// ---- Atlas phase 1 Task 2: the workspace and the right dock (Inspector | Agent) --------------------------------------------
// Every check starts from a scripted view (#dock=…&split=…&dw=… reset the four dock preferences) and the block ends with a reload
// without a hash, as the check above left it, so the checks after it start from a fresh page.
const prefs = () => ev(`JSON.stringify(["vmh-dock-mode", "vmh-dock-split", "vmh-dock-w-agent", "vmh-dock-w-insp"].map((k) => localStorage.getItem(k)))`);
const paneW = (id) => ev(`document.querySelector("#${id}")?.getBoundingClientRect().width ?? -1`);
await go(`file://${MOCK}#theme=dark&tab=fleet&dock=agent`);
{
	// Widths per mode: resize the Agent's by dragging, the Inspector's by the keyboard, switch back and forth, reload.
	const hxy = await ev(`(() => { const r = document.querySelector("#dock-handle")?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + 200] : [0, 0]; })()`);
	await send("Input.dispatchMouseEvent", { type: "mousePressed", x: hxy[0], y: hxy[1], button: "left", clickCount: 1 });
	for (let d = 20; d <= 120; d += 20) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hxy[0] - d, y: hxy[1], button: "left", buttons: 1 });
	await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hxy[0] - 120, y: hxy[1], button: "left", clickCount: 1 }); await wait(200);
	const wA = await dockW();
	await ev(`document.querySelector("#dock-insp-btn")?.click(), true`); await wait(200);
	await ev(`document.querySelector("#dock-handle")?.focus(), true`); await key("ArrowLeft"); await key("ArrowLeft");
	const wI = await dockW();
	await ev(`document.querySelector("#dock-agent-btn")?.click(), true`); await wait(200);
	const wA2 = await dockW();
	await go(`file://${MOCK}?reload=t2a`);
	const wA3 = await dockW();
	await ev(`document.querySelector("#dock-insp-btn")?.click(), true`); await wait(200);
	const wI3 = await dockW();
	check("dock: Agent and Inspector widths are remembered separately", wA > 0 && wI > 0 && Math.abs(wA - wI) > 20 && Math.abs(wA2 - wA) <= 2 && Math.abs(wA3 - wA) <= 2 && Math.abs(wI3 - wI) <= 2,
		`agent ${Math.round(wA)} / ${Math.round(wA2)} / ${Math.round(wA3)} · inspector ${Math.round(wI)} / ${Math.round(wI3)}`);
}
await go(`file://${MOCK}#theme=dark&tab=fleet&dock=agent`);
await ev(`document.querySelector('tr.vrow[data-vm="web-04"]')?.click(), true`); await wait(500);
check("dock: a row click while Agent is shown selects, updates the Inspector in the background and the toggle reads 'Inspector · <name>'; the dock stays on Agent",
	(await inspTitle()) === "web-04" && (await ev(`document.querySelector("#dock-insp-btn")?.textContent ?? null`)) === "Inspector · web-04" && (await dockMode()) === "agent"
	&& (await paneShown("agent-dock")) === true && (await paneShown("insp-dock")) === false && (await ev(`document.activeElement?.id`)) !== "insp-title",
	`title ${await inspTitle()} · toggle ${await ev(`document.querySelector("#dock-insp-btn")?.textContent ?? null`)} · mode ${await dockMode()}`);
await ev(`document.querySelector('tr.vrow[data-vm="web-04"]')?.focus(), true`); await key("Enter"); await wait(400);
check("dock: Enter on a row switches to Inspector", (await dockMode()) === "inspector" && (await paneShown("insp-dock")) === true && (await paneShown("agent-dock")) === false && (await inspTitle()) === "web-04",
	`mode ${await dockMode()} · title ${await inspTitle()}`);
await key("Escape"); await wait(200);
check("dock: Esc clears the selection and returns focus to the table row",
	(await inspTitle()) === null && /Select a guest/.test(await ev(`document.querySelector("#insp-dock #inspector")?.textContent ?? ""`)) && (await ev(`document.activeElement?.dataset?.vm ?? null`)) === "web-04"
	&& (await ev(`document.querySelector("#dock-insp-btn")?.textContent ?? null`)) === "Inspector",
	`title ${await inspTitle()} · focus ${await ev(`document.activeElement?.dataset?.vm ?? document.activeElement?.id ?? null`)}`);
{
	// Split: offered at 1800 px and wider, Inspector and Agent side by side; Review Focus 2: across the threshold the dock falls
	// back to the selected mode and returns to split, and neither remembered width (nor any stored preference) changes.
	await send("Emulation.setDeviceMetricsOverride", { width: 1900, height: 900, deviceScaleFactor: 1, mobile: false }); await wait(400);
	const offered = await ev(`(() => { const b = document.querySelector("#dock-split"); return !!b && !b.disabled; })()`);
	await ev(`document.querySelector("#dock-split")?.click(), true`); await wait(300);
	const sideBySide = await ev(`(() => { const i = document.querySelector("#insp-dock")?.getBoundingClientRect(), a = document.querySelector("#agent-dock")?.getBoundingClientRect(); return !!i && !!a && i.width > 0 && a.width > 0 && i.right <= a.left + 1 && Math.abs(i.top - a.top) <= 1; })()`);
	check("dock: split is offered at 1800 px and wider and shows both side by side", offered === true && (await dockShown()) === "split" && sideBySide === true && (await ev(`document.querySelector("#dock-split")?.getAttribute("aria-pressed")`)) === "true",
		`offered ${offered} · shown ${await dockShown()} · side by side ${sideBySide}`);
	const before = { p: await prefs(), i: await paneW("insp-dock"), a: await paneW("agent-dock") };
	await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false }); await wait(400);
	const narrow = { shown: await dockShown(), mode: await dockMode(), disabled: await ev(`document.querySelector("#dock-split")?.disabled ?? null`), why: await ev(`document.querySelector("#dock-split")?.title ?? ""`), p: await prefs() };
	await send("Emulation.setDeviceMetricsOverride", { width: 1900, height: 900, deviceScaleFactor: 1, mobile: false }); await wait(400);
	const after = { shown: await dockShown(), p: await prefs(), i: await paneW("insp-dock"), a: await paneW("agent-dock") };
	check("dock: split across the 1800 px threshold falls back to the selected mode, keeps both widths and every stored preference, and returns to split (Review Focus 2)",
		narrow.shown === narrow.mode && narrow.mode === "inspector" && narrow.disabled === true && /1800/.test(narrow.why) && narrow.p === before.p
		&& after.shown === "split" && after.p === before.p && Math.abs(after.i - before.i) <= 2 && Math.abs(after.a - before.a) <= 2,
		JSON.stringify({ before, narrow, after }));
	await ev(`document.querySelector("#dock-split")?.click(), true`); await wait(200);
	await send("Emulation.clearDeviceMetricsOverride"); await wait(400);
}
// Fix round 1 (review 001-03): the selection is keyed by uuid. A guest renamed while selected stays selected (same uuid), the
// inspector's heading and the dock's label follow the new name, and no "no longer in Xen Orchestra" note appears; a guest whose
// uuid is really gone still clears the selection with that note.
await go(`file://${MOCK}#theme=dark&tab=fleet&dock=agent`);
await ev(`document.querySelector('tr.vrow[data-vm="cache-01"]')?.click(), true`); await wait(400);
{
	const u0 = await ev(`window.__mock.selection?.()?.uuid ?? null`);
	await ev(`window.__mock.renameVm("cache-01", "cache-01b")`);
	await ev(`document.dispatchEvent(new Event("visibilitychange")), true`);
	for (let t0 = Date.now(); Date.now() - t0 < 5000 && !(await ev(`!!document.querySelector('tr.vrow[data-vm="cache-01b"]')`)); ) await wait(100);
	await wait(400);
	const s1 = { title: await inspTitle(), label: await ev(`document.querySelector("#dock-insp-btn")?.textContent ?? null`), uuid: await ev(`window.__mock.selection?.()?.uuid ?? null`), name: await ev(`window.__mock.selection?.()?.name ?? null`), note: await ev(`document.querySelector("#panel-notice")?.textContent ?? null`) };
	check("dock: a guest renamed while selected keeps the selection and the inspector follows the new name",
		!!u0 && s1.uuid === u0 && s1.name === "cache-01b" && s1.title === "cache-01b" && s1.label === "Inspector · cache-01b" && !/no longer/.test(s1.note ?? ""), JSON.stringify({ u0, ...s1 }));
	await ev(`window.__mock.removeVm("cache-01b")`);
	await ev(`document.dispatchEvent(new Event("visibilitychange")), true`); await wait(1500);
	check("dock: a guest whose uuid is gone clears the selection with the note", (await inspTitle()) === null && (await ev(`window.__mock.selection?.() ?? null`)) === null
		&& /cache-01b is no longer in Xen Orchestra/.test(await ev(`document.querySelector("#panel-notice")?.textContent ?? ""`)), await ev(`document.querySelector("#panel-notice")?.textContent ?? ""`));
}
await go(`file://${MOCK}?reload=t2b`);
// (back in the old flow: the stop reason below is typed into the Inspector, so the dock shows it)
await ev(`document.querySelector("#dock-insp-btn")?.click(), true`); await wait(200);

// Review fixes (second round): Esc in the stop reason keeps the drawer and the text; a deleted VM closes the drawer with
// a note; a decision lands in "recent decisions"; conversations have their own transcripts; a new one appears.
await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`); await wait(500);
await ev(`document.querySelector('tr.vrow[data-vm="dns-01"]').click(), true`); await wait(400); await key("7"); await wait(300);
await ev(`(() => { const i = document.querySelector("#insp-body .stop-panel input"); i.focus(); return true; })()`);
await send("Input.insertText", { text: "half typed" }); await key("Escape");
check("Esc in the stop reason leaves the drawer open and keeps the text", (await inspTitle()) === "dns-01" && (await ev(`document.querySelector("#insp-body .stop-panel input").value`)) === "half typed");
await key("Escape");
await ev(`document.querySelector('tr.vrow[data-vm="dev-01"]').click(), true`); await wait(400);
await ev(`window.__mock.removeVm("dev-01")`);
await ev(`document.dispatchEvent(new Event("visibilitychange")), true`); await wait(1500);
check("a VM deleted while open closes the drawer with a note", (await inspTitle()) === null && /dev-01 is no longer/.test(await ev(`document.querySelector("#panel-notice").textContent`)) && !(await rowNames()).includes("dev-01"));
// (Roadmap 3.2 stage 2: the console's only decision is deny; approving happens on the broker's page.)
await ev(`[...document.querySelectorAll("#approvals .plan button")].find((b) => b.textContent === "deny").click(), true`); await wait(3500);
await ev(`(() => { const d = document.querySelector("#approvals .recent-plans"); d.open = true; return true; })()`);
check("the denied plan is listed under recent decisions", /Reboot db-01/.test(await ev(`document.querySelector("#approvals .recent-plans").textContent`)));
// Archiving conversations: an auto-archived one is listed under "archived", not in the main list; select mode ticks
// several and archives them at once; restore brings one back; ops can never be ticked; a message restores one.
const railNames = (sel) => ev(`[...document.querySelectorAll("${sel} button.conv")].map((b) => b.dataset.conv)`);
check("archive: an auto-archived conversation sits in the archived list, not the main one", !(await railNames("#conv-list")).includes("old-drill") && (await railNames("#conv-archived-list")).includes("old-drill") && /archived · 1/.test(await ev(`document.querySelector("#conv-archived summary").textContent`)));
check("archive: rows say when each conversation was last used", /last used/.test(await ev(`document.querySelector('#conv-list button.conv[data-conv="triage"]').title`)));
await ev(`document.querySelector("#conv-select").click(), true`); await wait(100);
check("archive: select mode shows a tick box on every row except ops", (await ev(`document.querySelectorAll("#conv-list .conv-row input[type=checkbox]").length`)) === (await railNames("#conv-list")).length - 1 && (await ev(`!document.querySelector('#conv-list .conv-row[data-conv="ops"] input')`)) === true);
await ev(`["triage", "lab-03-setup"].forEach((n) => document.querySelector('#conv-list .conv-row[data-conv="' + n + '"] input').click()), true`);
check("archive: the archive button counts the ticked rows", /archive 2/i.test(await ev(`document.querySelector("#conv-archive").textContent`)));
await ev(`document.querySelector("#conv-archive").click(), true`); await wait(600);
check("archive: both moved to the archived list at once", (await railNames("#conv-archived-list")).join() === "lab-03-setup,old-drill,triage" && !(await railNames("#conv-list")).includes("triage") && /archived 2/.test(await ev(`document.querySelector("#conv-out").textContent`)));
await ev(`document.querySelector("#conv-archived").open = true, true`);
await ev(`document.querySelector('#conv-archived-list .conv-row[data-conv="triage"] input').click(), true`);
await ev(`document.querySelector("#conv-restore").click(), true`); await wait(600);
check("archive: restore brings a ticked one back", (await railNames("#conv-list")).includes("triage") && !(await railNames("#conv-archived-list")).includes("triage"));
await ev(`document.querySelector("#conv-done").click(), true`); await wait(300);
check("archive: done leaves select mode (no tick boxes)", (await ev(`document.querySelectorAll("#conv-list input[type=checkbox]").length`)) === 0);
await ev(`document.querySelector('#conv-archived-list button.conv[data-conv="lab-03-setup"]').click(), true`); await wait(500);
await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "back to work"; document.querySelector("#composer").requestSubmit(); return true; })()`); await wait(2600);
check("archive: a message to an archived conversation restores it", (await railNames("#conv-list")).includes("lab-03-setup") && !(await railNames("#conv-archived-list")).includes("lab-03-setup"));
await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("triage")).click(), true`); await wait(600);
check("another conversation shows its own transcript", /Lead:/.test(await ev(`document.querySelector("#transcript").textContent`)) && !/Which VMs still need/.test(await ev(`document.querySelector("#transcript").textContent`)));
await ev(`(() => { const i = document.querySelector("#new-conv-name"); i.value = "mock-new"; document.querySelector("#new-conv").requestSubmit(); return true; })()`); await wait(300);
await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "first message"; document.querySelector("#composer").requestSubmit(); return true; })()`); await wait(2500);
check("a new conversation appears in the rail after its first message", (await ev(`[...document.querySelectorAll("#conv-list button")].some((b) => b.textContent.startsWith("mock-new"))`)) === true);
await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("ops")).click(), true`); await wait(400);
// Task 3b fix round 1 (I3): incident-* conversations are read-only in the console.
await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("incident-guard-web-01-1")).click(), true`); await wait(500);
check("3b: an incident conversation opens with the composer disabled and the read-only line as its placeholder",
	(await ev(`document.querySelector("#prompt").disabled && document.querySelector("#send").disabled`)) === true && /read-only: they belong to the automatic investigation/.test(await ev(`document.querySelector("#prompt").placeholder`)));
await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("ops")).click(), true`); await wait(400);
check("3b: back in ops the composer is enabled with its usual placeholder", (await ev(`!document.querySelector("#prompt").disabled && !document.querySelector("#send").disabled`)) === true && /Ask about vmh000/.test(await ev(`document.querySelector("#prompt").placeholder`)));
await ev(`(() => { const i = document.querySelector("#new-conv-name"); i.value = "incident-mine-1"; document.querySelector("#new-conv").requestSubmit(); return true; })()`); await wait(300);
check("3b: a new conversation named incident-* is refused (the rail stays on ops)", /read-only/.test(await ev(`document.querySelector("#new-conv-name").validationMessage`)) && (await ev(`document.querySelector("#conv-title").textContent`)) === "ops");
await ev(`(document.querySelector("#new-conv-name").value = "", document.querySelector("#new-conv-name").setCustomValidity(""), true)`);

// Atlas phase 2 Task 8 (mock-api/mock-sim): the long-run fixture opens on its newest 200 entries behind a gap row, and a
// request id posted twice (window.__mock.post repeats one; the composer makes a new id per send) records one exchange only.
// Part 1 runs once over one page, so the fixed id is fresh here. Ops ends selected with two more messages: no later check
// counts ops messages absolutely (the composer checks further down count relative to their own start).
await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("long-run")).click(), true`); await wait(1200);
check("mock: a long conversation opens on its newest 200 entries with a gap event",
	/before #251/.test(await ev(`document.querySelector("#transcript .gap")?.textContent ?? ""`)), await ev(`document.querySelector("#transcript .gap")?.textContent ?? "no gap row"`));
await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("ops")).click(), true`); await wait(800);
const rid0 = await ev(`document.querySelectorAll("#transcript .msg").length`);
const ridA = await ev(`window.__mock.post("ops", "Same id twice", "ui-rid-1")`); await wait(2500);
const rid1 = await ev(`document.querySelectorAll("#transcript .msg").length`);
const ridB = await ev(`window.__mock.post("ops", "Same id twice", "ui-rid-1")`); await wait(2500);
const rid2 = await ev(`document.querySelectorAll("#transcript .msg").length`);
check("mock: a repeated request id adds no entry", ridA === 200 && ridB === 200 && rid1 === rid0 + 2 && rid2 === rid1, `${ridA}/${ridB} ${rid0} → ${rid1} → ${rid2}`);

// Phase 12: the hardware section of the host tab (GET /v1/hardware through the "hardware" view verb).
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(900);
check("hardware: the section renders on the host tab", (await ev(`!!document.querySelector("#tab-host #hw")`)) === true && /hardware/.test(await ev(`document.querySelector("#tab-host").textContent`)));
check("hardware: a missing fan is shown as missing (a dead reading and a known-missing bay)", (await ev(`[...document.querySelectorAll("#hw .hw-fan.missing")].map((e) => e.textContent).join("|")`)).split("|").length === 2 && (await ev(`document.querySelectorAll("#hw .hw-fan").length`)) === 7 && /Fan 7.*missing/.test(await ev(`document.querySelector("#hw").textContent`)));
check("hardware: the controller bar is 45 of 80 C (56.25 % wide)", (await ev(`document.querySelector("#hw .hw-ctrl-bar i")?.style.width`)) === "56.25%" && /45 C/.test(await ev(`document.querySelector("#hw .hw-ctrl").textContent`)) && /7\.00/.test(await ev(`document.querySelector("#hw .hw-ctrl").textContent`)));
check("hardware: the five hottest sensors are bars against their limits, hottest first", (await ev(`document.querySelectorAll("#hw .hw-sensor").length`)) === 5 && (await ev(`document.querySelector("#hw .hw-sensor").textContent`)).includes("02-CPU 1") && !/Offline/.test(await ev(`document.querySelector("#hw").textContent`)));
check("hardware: scopes show mode and observed hours; the last action is named", /overheat[^|]*observe[^|]*24 h/.test(await ev(`document.querySelector("#hw .hw-scopes").textContent`)) && /hung[^|]*act[^|]*48 h/.test(await ev(`document.querySelector("#hw .hw-scopes").textContent`)) && /no action under way/.test(await ev(`document.querySelector("#hw .hw-last").textContent`)));
check("hardware: the last five IML entries are text, clipped, and markup stays text", (await ev(`document.querySelectorAll("#hw .hw-iml li").length`)) === 5 && (await ev(`document.querySelectorAll("#hw .hw-iml b, #hw b").length`)) === 0 && (await ev(`Math.max(...[...document.querySelectorAll("#hw .hw-iml li")].map((e) => e.textContent.length))`)) < 260 && /<b>not markup/.test(await ev(`document.querySelector("#hw .hw-iml").textContent`)));
check("hardware: an all-clear fixture has no alert style", (await ev(`document.querySelector("#hw").classList.contains("hw-alert")`)) === false);
await ev(`(window.__mock.hwVariant.v = "critical", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(500);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(900);
check("hardware: a critical fixture shows the alert style, a hot controller bar and the action", (await ev(`document.querySelector("#hw").classList.contains("hw-alert")`)) === true && (await ev(`document.querySelector("#hw .hw-ctrl-bar").classList.contains("hot")`)) === true && /critical/.test(await ev(`document.querySelector("#hw .hw-findings").textContent`)) && /web-01/.test(await ev(`document.querySelector("#hw .hw-last").textContent`)));
// Between fresh dom0 reads the tick has no controller temperature: the panel shows the last real sample with its age.
await ev(`(window.__mock.hwVariant.v = "between", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(500);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(900);
check("hardware: between dom0 reads the controller shows its last real reading with its age (52 of 80 C, 3 min ago)", (await ev(`document.querySelector("#hw .hw-ctrl-bar i")?.style.width`)) === "65%" && /52 C of 80 C · 3 min ago/.test(await ev(`document.querySelector("#hw .hw-ctrl").textContent`)) && !/no temperature/.test(await ev(`document.querySelector("#hw .hw-ctrl").textContent`)));
await ev(`(window.__mock.hwVariant.v = "ok", true)`);

// Wave 1.1: history in the hardware section (the "metrics" view): sparklines per sensor and fan, the trends chart.
const metricsCalls = async () => (await ev(`window.__mock.metricsLog.slice()`));
// (Roadmap 2.2: the BIOS cards ask for hw.ctrl ALONE for their before-window and 7-day band: those are not trends queries.)
const trendQ = (q) => /series=/.test(q) && !/series=hw\.ctrl&/.test(q);
const lastQuery = async () => { const l = (await metricsCalls()).filter(trendQ); return new URLSearchParams(l[l.length - 1] ?? ""); };
await ev(`document.querySelector('.tabs [data-tab="backups"]').click(), true`); await wait(400);
await ev(`window.__mock.metricsLog.length = 0, true`);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(1500);
check("metrics: every sensor row that maps to a series has an svg sparkline (inlet, CPU 1, controller slot, hottest PCI zone); the others have none", (await ev(`(() => { const rows = [...document.querySelectorAll("#hw .hw-sensor")]; const want = { "01-Inlet Ambient": "hw.inlet", "02-CPU 1": "hw.cpu1", "08-PCI 1": "hw.ctrl.slot", "09-PCI 2 Zone": "hw.pcizone.max" }; return rows.length === 5 && rows.every((r) => { const n = r.firstChild.textContent; const sl = r.querySelector(".hw-spark"); return want[n] ? sl?.dataset.series === want[n] && !!sl.querySelector("svg.spark path.spark-line") : !sl; }); })()`)) === true);
check("metrics: each fan has a sparkline keyed hw.fan.<n> (the digits of its name), the known-missing bay too", (await ev(`[...document.querySelectorAll("#hw .hw-fan .hw-spark")].map((e) => e.dataset.series).join(",")`)) === "hw.fan.1,hw.fan.2,hw.fan.3,hw.fan.4,hw.fan.5,hw.fan.6,hw.fan.7");
check("metrics: ONE metrics request fills all the sparklines (6 h, 120 points)", await (async () => { const q = (await metricsCalls()).filter((c) => /points=120/.test(c)); if (q.length !== 1) return false; const p = new URLSearchParams(q[0]); const span = Date.parse(p.get("to")) - Date.parse(p.get("from")); return span === 6 * 3600_000 && p.get("series").split(",").length === 4 + 7; })());
check("metrics: the sparkline path breaks at the gap (two M commands for the inlet, one for the controller slot)", (await ev(`(() => { const d = (s) => document.querySelector('#hw .hw-spark[data-series="' + s + '"] path').getAttribute("d"); return d("hw.inlet").split("M").length - 1 === 2 && d("hw.ctrl.slot").split("M").length - 1 === 1; })()`)) === true);
check("metrics: the Hardware chart has exactly 4 paths (Inlet, Controller slot, Controller, Fans average) with 4 distinct stroke classes and colours", (await ev(`(() => { const ps = [...document.querySelectorAll("#hw-trends path.ch-line")]; const cls = ps.map((p) => [...p.classList].find((c) => /^d\\d$/.test(c))); const col = ps.map((p) => getComputedStyle(p).stroke); return ps.length === 4 && new Set(cls).size === 4 && new Set(col).size === 4 && ps.map((p) => p.dataset.series).join(",") === "hw.inlet,hw.ctrl.slot,hw.ctrl,hw.fan.avg"; })()`)) === true);
check("metrics: the path breaks at a gap (two M commands for hw.inlet) and the fan average is null where no fan is present (two M too); the others have one", (await ev(`(() => { const m = (s) => document.querySelector('#hw-trends path[data-series="' + s + '"]').getAttribute("d").split("M").length - 1; return m("hw.inlet") === 2 && m("hw.fan.avg") === 2 && m("hw.ctrl.slot") === 1 && m("hw.ctrl") === 1; })()`)) === true);
check("metrics: the chart draws two units at most (deg C on the left, % on the right) and lists the legend", (await ev(`[...document.querySelectorAll("#hw-trends .ch-unit")].map((e) => e.textContent).join("|")`)) === "\u00B0C|%" && (await ev(`document.querySelectorAll("#hw-trends .trend-legend li").length`)) === 4 && (await ev(`document.querySelector("#hw-trends .trend-note").textContent`)) === "");
check("metrics: markers render as labelled lines above the plot; labels are clipped text (12 characters), the full label is the <title>; kind as class; markup stays text (a fast rise, kind trend, has its [?] instead of a label)", (await ev(`(() => { const all = [...document.querySelectorAll("#hw-trends .ch-marker")]; const g = all.filter((e) => !e.classList.contains("mk-trend")); const fw = g.find((e) => e.classList.contains("mk-firmware")); const frame = document.querySelector("#hw-trends .ch-frame").getBBox(); return all.length === 7 && all.filter((e) => e.classList.contains("mk-trend")).length === 1 && g.length === 6 && ["plan", "boot", "firmware", "bios", "broker", "hardware"].every((k) => g.some((e) => e.classList.contains("mk-" + k))) && g.every((e) => e.querySelector("line") && e.querySelector("text.ch-mk-label") && e.querySelector("text").getBBox().y + e.querySelector("text").getBBox().height <= frame.y + 1 && e.querySelector("text").textContent.length <= 13) && fw.querySelector("title").textContent === "iLO 2.99 <b>x</b>" && fw.querySelector("text").textContent === "iLO 2.99 <b>\u2026" && document.querySelectorAll("#hw-trends b, #hw b").length === 0; })()`)) === true);
check("metrics: no marker label's box overlaps another's (getBBox)", (await ev(`(() => { const b = [...document.querySelectorAll("#hw-trends .ch-mk-label")].map((e) => e.getBBox()); for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) if (b[i].x < b[j].x + b[j].width && b[j].x < b[i].x + b[i].width && b[i].y < b[j].y + b[j].height && b[j].y < b[i].y + b[i].height) return false; return b.length === 6; })()`)) === true);
check("metrics: the legend uses friendly names (no text starting hw. or vm.) and one note gives the step", (await ev(`[...document.querySelectorAll("#hw-trends .trend-legend li")].map((e) => e.textContent.trim()).join("|")`)) === "Inlet|Controller slot|Controller|Fans (average)" && (await ev(`[...document.querySelectorAll("#hw-trends .trend-legend li")].every((e) => !/^(hw|vm)\\./.test(e.textContent.trim()))`)) === true && (await ev(`document.querySelector("#hw-trends .trend-steps").textContent`)) === "30-second readings");
check("metrics: axis labels use tabular figures", /tabular-nums/.test(await ev(`getComputedStyle(document.querySelector("#hw-trends .ch-tick")).fontVariantNumeric`)));
check("metrics: charts are built with SVG elements, none through innerHTML (the svg is in the SVG namespace)", (await ev(`document.querySelector("#hw-trends svg.trend-svg").namespaceURI === "http://www.w3.org/2000/svg" && document.querySelector("#hw .hw-spark svg").namespaceURI === "http://www.w3.org/2000/svg"`)) === true);
// Range buttons: each one changes the query's from (and keeps 300 points).
const spanOf = (p) => Date.parse(p.get("to")) - Date.parse(p.get("from"));
for (const [k, ms] of [["48h", 48 * 3600_000], ["30d", 30 * 86_400_000], ["400d", 400 * 86_400_000], ["6h", 6 * 3600_000]]) {
	await ev(`document.querySelector('#hw-trends [data-range="${k}"]').click(), true`); await wait(700);
	const p = await lastQuery();
	if (k !== "6h") check(`metrics: range ${k} says its step`, (await ev(`document.querySelector("#hw-trends .trend-steps").textContent`)) === (k === "48h" ? "5-minute averages" : "hourly averages"));
	check(`metrics: range button ${k} queries from = to - ${k} (300 points) and marks itself pressed`, spanOf(p) === ms && p.get("points") === "300" && (await ev(`document.querySelector('#hw-trends [data-range="${k}"]').getAttribute("aria-pressed")`)) === "true" && (await ev(`document.querySelectorAll('#hw-trends [aria-pressed="true"]').length`)) === 1);
}
// The picker: Hardware, and one entry per VM labelled by `labels` (names as text); choosing a VM charts its CPU (%) and memory (MiB).
check("metrics: the picker lists Hardware and one entry per VM, labelled by the VM's name as plain text", (await ev(`[...document.querySelectorAll("#hw-trends .trend-pick option")].map((o) => o.textContent).join("|")`)) === "Hardware|web-01|db-01 <i>x</i>|wide-01");
await ev(`(() => { const s = document.querySelector("#hw-trends .trend-pick"); s.value = s.options[2].value; s.dispatchEvent(new Event("change")); return true; })()`); await wait(800);
check("metrics: choosing a VM draws its cpu (%) and memory (MiB) on two axes, labelled with the VM's name", (await ev(`[...document.querySelectorAll("#hw-trends path.ch-line")].map((p) => p.dataset.series.replace(/^vm\\.[^.]+\\./, "")).join(",")`)) === "cpu,mem_used_mib" && (await ev(`[...document.querySelectorAll("#hw-trends .ch-unit")].map((e) => e.textContent).join("|")`)) === "%|MiB" && /db-01 <i>x<\/i> · CPU %/.test(await ev(`document.querySelector("#hw-trends .trend-legend").textContent`)) && (await ev(`document.querySelectorAll("#hw-trends i").length`)) === 0);
// A picker entry answered with three units draws two and names the rest in a note.
await ev(`(() => { const s = document.querySelector("#hw-trends .trend-pick"); s.value = s.options[3].value; s.dispatchEvent(new Event("change")); return true; })()`); await wait(800);
check("metrics: three units in one chart: two drawn (% and MiB), the third named in the note under the chart", (await ev(`document.querySelectorAll("#hw-trends path.ch-line").length`)) === 2 && /not drawn.*wide-01 · Net in/.test(await ev(`document.querySelector("#hw-trends .trend-note").textContent`)));
// No client cache: the same view asked twice reaches the API twice (the server-side bypass is covered in tools-test).
{
	const n0 = (await metricsCalls()).filter(trendQ).length;
	await ev(`(() => { const b = document.querySelector('#hw-trends [data-range="6h"]'); b.click(); b.click(); return true; })()`); await wait(700);
	check("metrics: the same metrics view requested twice reaches the API twice (never cached)", (await metricsCalls()).filter(trendQ).length - n0 === 2);
}
// Save a picture of the section for the task report when UI_SHOT_DIR is set (the VM view is the second shot, hardware the first).
const shot = async (name, sel) => { const dir = process.env.UI_SHOT_DIR; if (!dir) return; await ev(`(document.querySelector("${sel}").scrollIntoView({ block: "start" }), true)`); await wait(200); const b = await ev(`(() => { const r = document.querySelector("${sel}").getBoundingClientRect(); return { x: r.x, y: Math.max(0, r.y), w: r.width, h: Math.min(r.height, innerHeight - Math.max(0, r.y)) }; })()`); const { writeFileSync, mkdirSync } = await import("node:fs"); mkdirSync(dir, { recursive: true }); const r = await send("Page.captureScreenshot", { format: "png", clip: { x: b.x, y: b.y, width: b.w, height: b.h, scale: 1 } }); writeFileSync(join(dir, name), Buffer.from(r.result.data, "base64")); };
await ev(`(() => { const s = document.querySelector("#hw-trends .trend-pick"); s.value = "hw"; s.dispatchEvent(new Event("change")); document.querySelector('#hw-trends [data-range="48h"]').click(); return true; })()`); await wait(800);
await shot("hw.png", "#hw"); await shot("hw-trends.png", "#hw-trends");
await ev(`document.querySelector('#hw-trends [data-range="6h"]').click(), true`); await wait(600);
// No history: the store's error answer shows "no history" in words, never an empty section (Review Focus 2).
await ev(`(window.__mock.metricsVariant.v = "error", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(1200);
check("metrics: an error answer shows \"no history\", not an empty section (no chart, no sparkline, the controls stay)", (await ev(`document.querySelector("#hw-trends .trend-empty")?.textContent`)) === "no history" && (await ev(`document.querySelectorAll("#hw-trends svg, #hw .hw-spark svg").length`)) === 0 && (await ev(`document.querySelectorAll("#hw-trends .trend-range").length`)) === 4);
await ev(`(window.__mock.metricsVariant.v = "empty", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(1200);
check("metrics: an answer with no series says so in words too", /^no history/.test(await ev(`document.querySelector("#hw-trends .trend-empty")?.textContent ?? ""`)));
// Final-review I2: with 120 plan markers and one newer BIOS marker, the chart still draws the BIOS line AND its label, at most 60 markers.
await ev(`(window.__mock.metricsVariant.v = "manyplans", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(1200);
check("metrics I2: with many plan markers the BIOS marker keeps its line and label (at most 60 markers drawn)", (await ev(`(() => { const g = [...document.querySelectorAll("#hw-trends .ch-marker")]; const b = g.find((e) => e.classList.contains("mk-bios")); return g.length === 60 && !!b?.querySelector("line") && b?.querySelector("text.ch-mk-label")?.textContent === "ThermalConfig".slice(0, 12) + "\u2026" && b.querySelector("title").textContent === "ThermalConfig"; })()`)) === true);
check("metrics I2: no marker label's box overlaps another's with many markers (labels placed in priority order)", (await ev(`(() => { const b = [...document.querySelectorAll("#hw-trends .ch-mk-label")].map((e) => e.getBBox()); for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) if (b[i].x < b[j].x + b[j].width && b[j].x < b[i].x + b[i].width && b[i].y < b[j].y + b[j].height && b[j].y < b[i].y + b[i].height) return false; return b.length >= 2; })()`)) === true);
await ev(`(window.__mock.metricsVariant.v = "ok", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(900);

// The controller's slot sensor keeps a sparkline row even when it is not among the five hottest.
await ev(`(window.__mock.hwVariant.v = "slotcold", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(1200);
check("metrics: the controller slot sensor gets its own sparkline row although it is not among the five hottest", (await ev(`(() => { const rows = [...document.querySelectorAll("#hw .hw-sensor")]; const r = rows.find((e) => e.firstChild.textContent === "08-PCI 1"); return rows.length === 6 && !!r?.querySelector('.hw-spark[data-series="hw.ctrl.slot"] svg.spark path'); })()`)) === true);
await ev(`(window.__mock.hwVariant.v = "ok", true)`);

// Phase 13: firmware rows under the hardware section (GET /v1/firmware through the "firmware" view verb).
check("firmware: three rows (iLO, array controller, system ROM) with running and published versions", (await ev(`document.querySelectorAll("#hw-firmware .fw-row").length`)) === 3 && /ilo4[^|]*2\.82/.test(await ev(`document.querySelector("#hw-firmware .fw-row").textContent`)));
check("firmware: an update-catalogued row shows its target version and a state word", /update catalogued/.test(await ev(`document.querySelector("#hw-firmware .fw-row").textContent`)) && /2\.99/.test(await ev(`document.querySelector("#hw-firmware .fw-row").textContent`)) && (await ev(`[...document.querySelectorAll("#hw-firmware .fw-row .tag")].every((e) => e.textContent.trim().length > 0)`)) === true);
check("firmware: a current row and a not-published row each carry their own state word; a null version reads as unknown", /current/.test(await ev(`document.querySelectorAll("#hw-firmware .fw-row")[1].textContent`)) && /not published/.test(await ev(`document.querySelectorAll("#hw-firmware .fw-row")[2].textContent`)) && /unknown|none published/.test(await ev(`document.querySelectorAll("#hw-firmware .fw-row")[2].textContent`)));
check("firmware: text only (markup in a version stays text, no elements inside rows besides the tag)", (await ev(`document.querySelectorAll("#hw-firmware b, #hw-firmware img").length`)) === 0 && /<b>not markup/.test(await ev(`document.querySelector("#hw-firmware").textContent`)));
await ev(`(window.__mock.fwVariant.v = "none", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(500);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(900);
check("firmware: before any check the section says not checked yet and shows no rows", /not checked yet/.test(await ev(`document.querySelector("#hw-firmware").textContent`)) && (await ev(`document.querySelectorAll("#hw-firmware .fw-row").length`)) === 0);
await ev(`(window.__mock.fwVariant.v = "ok", true)`);

// VM history and availability (roadmap 2.5 / 2.6): the fleet column and badge, the inspector's History tab, the host tab's Arc gaps.
await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`); await wait(900);
check("fleet shows the 7-day availability and the badge text from the API",
	(await ev(`document.querySelector('tr.vrow[data-vm="web-01"] td[data-col="avail"]')?.textContent`)) === "99.87 %"
	&& /^down \d+ min, unplanned$/.test(await ev(`document.querySelector('tr.vrow[data-vm="web-01"] .avbadge')?.textContent ?? ""`))
	&& /^back since \d\d:\d\d, down 5 min, planned$/.test(await ev(`document.querySelector('tr.vrow[data-vm="db-01"] .avbadge')?.textContent ?? ""`))
	&& (await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="avail"]')?.textContent`)) === "100 %"
	&& (await ev(`document.querySelector('tr.vrow[data-vm="web-02"] .avbadge') === null`)) === true
	&& (await ev(`document.querySelector('tr.vrow[data-vm="sbx-alpha-01"] td[data-col="avail"]')?.textContent`)) === "—"
	&& (await ev(`window.__mock.availLog.some((q) => q === "availability?days=7")`)) === true);
await ev(`document.querySelector('tr.vrow[data-vm="web-01"]').click(), true`); await wait(500);
await ev(`document.querySelector("#itab-history").click(), true`); await wait(700);
check("inspector History lists outages newest first with class and cause",
	await ev(`(() => { const rows = [...document.querySelectorAll("#insp-body .history-table tbody tr")]; if (rows.length !== 3) return false; const c = (i, j) => rows[i].children[j].textContent;
		return c(0, 1) === "open" && /unplanned/.test(c(0, 3)) && /autopilot restart web-01/.test(c(0, 4))
		&& /planned/.test(c(1, 3)) && !/unplanned/.test(c(1, 3)) && /re-classed/.test(c(1, 3)) && /re-classed by owner: owner rebooted it/.test(c(1, 5))
		&& /plan p-<b>mock<\\/b>0001/.test(c(2, 4)); })()`));
check("record text is rendered as text (a cause ref holding <b> shows the characters)",
	(await ev(`document.querySelectorAll("#insp-body b, #insp-body i").length`)) === 0 && /p-<b>mock<\/b>0001/.test(await ev(`document.querySelector("#insp-body").textContent`)) && /<i>by hand<\/i>/.test(await ev(`document.querySelector("#insp-body").textContent`)));
await key("Escape");
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(1200);
check("Arc gaps panel renders rows, still-open and markup-as-text",
	await ev(`(() => { const rows = [...document.querySelectorAll("#arc-gaps .arc-table tbody tr")]; return rows.length === 3 && rows[2].children[2].textContent === "still open" && /<b>x<\\/b>/.test(rows[1].children[5].textContent) && document.querySelectorAll("#arc-gaps b").length === 0; })()`));
await ev(`(window.__clip = null, Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => { window.__clip = t; } }, configurable: true }), true)`);
await ev(`document.querySelector("#arc-copy").click(), true`); await wait(600);
check("Arc gaps: Copy as CSV puts the CSV on the clipboard (the csv field of the route's answer)",
	(await ev(`typeof window.__clip === "string" && window.__clip.startsWith("vm,uuid,from,to,minutes,cls,cause,source\\n") && window.__clip.split("\\n").length === 5`)) === true
	&& (await ev(`window.__mock.availLog.some((q) => q.startsWith("arc-gaps?format=csv&from="))`)) === true && /Copied/.test(await ev(`document.querySelector("#arc-gaps-out").textContent`)));
// Ruling T4-c: the 7-day figures are read at most once every 5 minutes, however often the view switches. Then, to see a new variant,
// the page's clock is moved on 5 minutes before each switch (window.__mock.shiftClock; given back at the end of this block).
{
	const reads = () => ev(`window.__mock.availLog.filter((q) => q === "availability?days=7").length`);
	await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`); await wait(600);
	const r0 = await reads();
	for (const t of ["backups", "fleet", "host", "fleet", "network", "fleet"]) { await ev(`document.querySelector('.tabs [data-tab="${t}"]')?.click() ?? document.querySelector('#more-menu [data-tab="${t}"]')?.click(), true`); await wait(400); }
	check("availability: switching views within 5 minutes reads the 7-day figures no more (ruling T4-c)", (await reads()) === r0, `${r0} → ${await reads()}`);
}
const T4C_SHIFT = 5 * 60_000 + 1000;
await ev(`(window.__mock.availVariant.v = "error", window.__mock.shiftClock(${T4C_SHIFT}), document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`); await wait(900);
check("availability route failing: the fleet table still has its rows and the column shows a dash, no badge",
	(await rowNames()).length >= 20 && (await ev(`document.querySelector('tr.vrow[data-vm="web-01"] td[data-col="avail"]')?.textContent`)) === "—" && (await ev(`document.querySelectorAll(".avbadge").length`)) === 0);
await ev(`(window.__mock.availVariant.v = "ok", true)`);
// Final review M3: the fleet cell is coloured by unplanned + unexplained time only: at the same 98.2 %, planned work keeps the
// figure in ink and unplanned time turns it the error colour.
await ev(`(window.__mock.availVariant.v = "low", window.__mock.shiftClock(${T4C_SHIFT}), document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`); await wait(900);
check("availability cell: planned downtime never paints the figure; unplanned does (same 98.2 %)",
	(await ev(`document.querySelector('tr.vrow[data-vm="db-01"] td[data-col="avail"] .num')?.textContent`)) === "98.20 %"
	&& (await ev(`document.querySelector('tr.vrow[data-vm="db-01"] td[data-col="avail"] .num')?.classList.contains("bad-text")`)) === false
	&& (await ev(`document.querySelector('tr.vrow[data-vm="web-01"] td[data-col="avail"] .num')?.classList.contains("bad-text")`)) === true);
await ev(`(window.__mock.availVariant.v = "ok", window.__mock.shiftClock(${T4C_SHIFT}), document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`); await wait(900);
await ev(`(window.__mock.shiftClock(${-3 * T4C_SHIFT}), true)`);

// Roadmap 2.7 (restore proofs, Task 4): the Backups tab's | RESTORE PROOFS section (panels.js restoresBlock) from the fixture
// (fixtures.js MOCK_MISC.restores): one proof card per long-lived VM, the RTO split, a 12-run sparkline, the failed step, the
// leftover copy, the next test; every value as text; the screenshot named, never shown; an older broker and a broker that could
// not read its VM list give one hint and the tab still draws.
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="backups"]').click(), true`); await wait(900);
check("restores: the section follows the backup runs, with one proof card per long-lived VM (3)",
	(await ev(`document.querySelectorAll("#tab-backups #restores .rp-card").length`)) === 3 && (await ev(`[...document.querySelectorAll("#tab-backups .section-label")].map((l) => l.textContent).join()`)) === "jobs,recent runs,restore proofs");
check("restores: the proven card shows last proof, RPO, RTO (import + boot), its age, and the RTO split as three parts summing to the whole",
	/proven/.test(await ev(`document.querySelector("#rp-0 .rp-head .status.ok")?.textContent ?? ""`)) && /8\.3 h/.test(await ev(`document.querySelector("#rp-0 .rp-stats").textContent`)) && /12 min/.test(await ev(`document.querySelector("#rp-0 .rp-stats").textContent`)) && /3 d ago\d{4}\.\d\d\.\d\d/.test(await ev(`document.querySelector("#rp-0 .rp-stats").textContent`))
	&& (await ev(`document.querySelectorAll("#rp-0 .rp-split i").length`)) === 3 && Math.abs((await ev(`[...document.querySelectorAll("#rp-0 .rp-split i")].reduce((a, e) => a + parseFloat(e.style.width), 0)`)) - 100) < 0.01
	&& /import 11 min · boot 1 min · shutdown 25 s/.test(await ev(`document.querySelector("#rp-0 .rp-legend").textContent`)));
check("restores: a 12-run RTO sparkline in the SVG namespace, its failed run a gap (two path moves)",
	(await ev(`document.querySelector("#rp-0 .rp-trend svg.spark")?.namespaceURI`)) === "http://www.w3.org/2000/svg" && /rto · 12 runs/.test(await ev(`document.querySelector("#rp-0 .rp-trend").textContent`))
	&& (await ev(`(document.querySelector("#rp-0 .rp-trend path.spark-line")?.getAttribute("d").match(/M/g) ?? []).length`)) === 2);
check("restores: the failed card shows the step it died at and its plan, in the error tone",
	(await ev(`document.querySelector("#rp-1")?.classList.contains("rp-tone-fail") ?? false`)) === true && /failed at step boot · \d{4}\.\d\d\.\d\d \d\d:\d\d · p-mockrst002/.test(await ev(`document.querySelector("#rp-1 .rp-failstep")?.textContent ?? ""`)));
check("restores: a never-proven VM reads 'no proof yet', a dash for RPO and RTO, and 'no measured run yet'",
	/no proof yet/.test(await ev(`document.querySelector("#rp-2 .rp-head").textContent`)) && (await ev(`document.querySelector("#rp-2")?.classList.contains("rp-tone-warn") ?? false`)) === true && /never/.test(await ev(`document.querySelector("#rp-2 .rp-stats").textContent`)) && /no measured run yet/.test(await ev(`document.querySelector("#rp-2 .rp-legend").textContent`)));
check("restores: names stay text (a <b> in a name is not an element); the proving run's boot screenshot is an image with alt text from the signed-in route, the others have none (ruling M)",
	(await ev(`document.querySelectorAll("#restores b").length`)) === 0 && /<b>x<\/b>/.test(await ev(`document.querySelector("#rp-2 .rp-name").textContent`))
	&& (await ev(`document.querySelectorAll("#restores img").length`)) === 1 && (await ev(`document.querySelector("#rp-0 img.rp-shot")?.alt ?? ""`)) === "Boot screenshot of web-01 from its last restore test (taken from the console, never read by the agent)"
	&& (await ev(`window.__mock.shotLog.length > 0 && window.__mock.shotLog.every((u) => u === "00000011-0000-4000-8000-000000000011")`)) === true && (await ev(`document.querySelector("#rp-0 img.rp-shot").complete && document.querySelector("#rp-0 img.rp-shot").naturalWidth > 0`)) === true
	&& /backup chain 7 points, 0 gaps in 7 days/.test(await ev(`document.querySelector("#rp-0 .rp-foot").textContent`)));
check("restores: a recorded leftover points at restore_cleanup; the values are set in mono",
	/ask the agent for restore_cleanup/.test(await ev(`document.querySelector("#rp-leftovers .hint")?.textContent ?? ""`)) && /Mono/.test(await ev(`getComputedStyle(document.querySelector("#rp-next")).fontFamily`)) && /Mono/.test(await ev(`getComputedStyle(document.querySelector("#rp-0 .rp-legend")).fontFamily`)));
check("restores: the leftover copy is listed with its state, and the next test with its VM",
	/copy of db-01 · 00000099-0000-4000-8000-000000000099 · halted · since \d{4}\.\d\d\.\d\d \d\d:\d\d/.test(await ev(`document.querySelector("#rp-leftovers")?.textContent ?? ""`)) && /^wide-01 · \d{4}\.\d\d\.\d\d \d\d:\d\d$/.test(await ev(`document.querySelector("#rp-next").textContent`)));
// Review M4: the console's times are the browser's local time, 24-hour (the next slot is 11:00 local in the fixture's zone).
check("M4: the next test's time is local 24-hour (the fixture's 11:00Z in the browser's zone)",
	(await ev(`document.querySelector("#rp-next").textContent.slice(-16)`)) === (await ev(`(() => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date("2026-12-16T11:00:00.000Z")).map((x) => [x.type, x.value])); return p.year + "." + p.month + "." + p.day + " " + p.hour + ":" + p.minute; })()`)));
// Review M5: layout polish: the trend label on one line, the leftover's date and time kept together, the three figures level.
check("M5: the trend label does not wrap, the stat figures sit level, the leftover's since stays on one line",
	(await ev(`getComputedStyle(document.querySelector("#rp-0 .rp-trend .label")).whiteSpace`)) === "nowrap"
	&& (await ev(`(() => { const t = [...document.querySelectorAll("#rp-0 .rp-stat .value")].map((e) => Math.round(e.getBoundingClientRect().top)); return t.length === 3 && t.every((x) => x === t[0]); })()`)) === true
	&& (await ev(`getComputedStyle(document.querySelector("#rp-leftovers .rp-since")).whiteSpace`)) === "nowrap");
await ev(`(window.__mock.restoresVariant.v = "error", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="backups"]').click(), true`); await wait(900);
check("restores: a broker with no restore proofs to give: one hint (review M3 wording), the backup jobs still draw",
	/could not give the restore proofs now/.test(await ev(`document.querySelector("#restores .hint.err")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#restores .rp-card").length`)) === 0 && (await ev(`document.querySelectorAll("#tab-backups tbody tr").length`)) >= 3);
await ev(`(window.__mock.restoresVariant.v = "missing", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="backups"]').click(), true`); await wait(900);
check("restores: an older broker without the route: one hint, no error callout", /not available from the broker yet/.test(await ev(`document.querySelector("#restores .hint")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#tab-backups .callout.error").length`)) === 0);
// Ruling L: restore tests switched off in the broker: a fixed next-test row, the cards still drawn (the ledger is still served).
await ev(`(window.__mock.restoresVariant.v = "off", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="backups"]').click(), true`); await wait(900);
check("L: restore tests switched off: the next-test row says so, no VM or date; the proof cards still show",
	(await ev(`document.querySelector("#rp-next")?.textContent ?? ""`)) === "restore tests switched off (RESTORE_OFF)" && (await ev(`document.querySelectorAll("#restores .rp-card").length`)) === 3);
await ev(`(window.__mock.restoresVariant.v = "ok", true)`);

// ---- Roadmap 2.2 (host_bios, Task 5): the host tab's | BIOS COOLING section (web/bios.js) from the fixture (fixtures.js
// mockBios): the BIOS line, a running watch with its phase strip and countdown, and the experiment cards: the watch readings
// over the before-window and the 7-day same-hour band (metrics view, hw.ctrl alone), the limit lines, the back-out marker, the
// broker's verdict verbatim, fan bars before/after, the sampling sentence; the failed run with no readings; the hand runs.
await ev(`(window.__mock.biosVariant.v = "ok", window.__mock.metricsLog.length = 0, document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(2200);
check("bios: the section follows the firmware rows, with setting, active, pending, latest start and the last result (verdict verbatim)",
	(await ev(`(() => { const l = [...document.querySelectorAll("#tab-host .section-label")].map((x) => x.textContent); return l.indexOf("bios cooling") === l.indexOf("firmware") + 1; })()`)) === true
	&& (await ev(`document.querySelector("#bx-active")?.textContent`)) === "IncreasedCooling" && (await ev(`document.querySelector("#bx-latest")?.textContent`)) === "before 20:20"
	&& / · IncreasedCooling → OptimalCooling · backed out · quieter but hotter \(ctrl\): backed out$/.test(await ev(`document.querySelector("#bx-last")?.textContent ?? ""`)), await ev(`document.querySelector("#bios")?.textContent.slice(0, 300) ?? "none"`));
check("bios: the running watch shows the phase strip (host cycle done, watch now with its countdown, result to come)",
	(await ev(`[...document.querySelectorAll("#bx-run .bx-step")].map((e) => e.dataset.step + ":" + (e.classList.contains("is-done") ? "done" : e.classList.contains("is-now") ? "now" : "next")).join()`)) === "experiment:done,watch:now,result:next"
	&& /^1[6-9] min left$/.test(await ev(`document.querySelector("#bx-run .bx-countdown")?.textContent ?? ""`)), await ev(`document.querySelector("#bx-run")?.textContent.slice(0, 200) ?? "none"`));
check("bios: the running watch draws its readings (controller lime, slot grey) with both limit lines",
	(await ev(`document.querySelectorAll("#bx-run svg path.ch-line.dh").length`)) === 1 && (await ev(`document.querySelectorAll("#bx-run svg path.ch-line.dg").length`)) === 1 && (await ev(`document.querySelectorAll("#bx-run svg .bx-limit").length`)) === 2);
check("bios: three experiment cards (backed out, kept, failed), then the older runs as rows with 'by hand'",
	(await ev(`[...document.querySelectorAll("#bios .bx-grid .bx-card")].map((c) => c.dataset.outcome).join()`)) === "backed_out,ok,failed" && (await ev(`document.querySelectorAll("#bios .bx-older tbody tr").length`)) === 2
	&& (await ev(`[...document.querySelectorAll("#bios .bx-older tbody tr")].every((r) => /by hand/.test(r.textContent))`)) === true);
const b0 = (q) => ev(`(() => { const c = document.querySelector("#bx-0"); return ${q}; })()`);
check("bios: the backed-out card: status with its reason, the verdict line verbatim, controller and slot lines, two limit lines, the back-out marker",
	(await b0(`c.querySelector(".status").textContent`)) === "backed out (ctrl)" && (await b0(`c.querySelector(".bx-verdict-text").textContent`)) === "quieter but hotter (ctrl): backed out"
	&& (await b0(`c.querySelectorAll("svg path.ch-line.dh").length === 1 && c.querySelectorAll("svg path.ch-line.dg").length === 1 && c.querySelectorAll("svg .bx-limit").length === 2 && c.querySelectorAll("svg .bx-backout").length === 1`)) === true
	&& /controller limit 70 °C/.test(await b0(`c.querySelector("svg .bx-limit text").textContent`)));
// (A finished run's history is read once per page and kept, bios.js historyCache: the paths, not a request count, are checked.)
check("bios: the backed-out card draws the before-window and the 7-day band from the metrics view (hw.ctrl alone, the report's windows)",
	(await b0(`c.querySelectorAll("svg path.bx-before").length === 1 && c.querySelectorAll("svg path.bx-band").length === 1`)) === true
	&& (await b0(`c.querySelector(".bx-history").textContent`)) === "");
check("bios: fan bars before (grey) and watch (lime) per fan, widths through the CSSOM; the fan change in points",
	(await b0(`c.querySelectorAll(".bx-fan").length`)) === 6 && (await b0(`c.querySelector(".bx-fan .bx-before-bar").style.width`)) === "35%" && (await b0(`c.querySelector(".bx-fan .bx-watch-bar").style.width`)) === "23%"
	&& (await b0(`c.querySelector(".bx-fan-delta").textContent`)) === "change -12 pts");
check("bios: peaks against before and the 7-day band, and the report's sampling sentence",
	/^controller peak71 °Cbefore 61 °C · 7 d 62 °C$/.test(await b0(`c.querySelector(".bx-stats .rp-stat").textContent`)) && /not like for like\.$/.test(await b0(`c.querySelector(".bx-sampling").textContent`)));
check("bios: the kept card has no back-out marker; the failed card says no readings and 'not recorded'",
	(await ev(`document.querySelectorAll("#bx-1 svg .bx-backout").length`)) === 0 && (await ev(`document.querySelector("#bx-1 .status").textContent`)) === "kept"
	&& /No watch readings were recorded/.test(await ev(`document.querySelector("#bx-2").textContent`)) && (await ev(`document.querySelector("#bx-2 .bx-verdict-text").textContent`)) === "not recorded");
check("bios: everything is text (no markup elements from data in the section)", (await ev(`document.querySelectorAll("#bios b, #bios script, #bios img").length`)) === 0);
await ev(`(window.__mock.biosVariant.v = "cycle", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(1500);
check("bios: a running experiment in its host cycle: step 1 now, no countdown, the cycle hint",
	(await ev(`[...document.querySelectorAll("#bx-run .bx-step")].map((e) => e.classList.contains("is-now") ? "now" : "-").join()`)) === "now,-,-" && (await ev(`document.querySelector("#bx-run .bx-countdown").textContent`)) === ""
	&& /cycling with the new value/.test(await ev(`document.querySelector("#bx-run").textContent`)));
await ev(`(window.__mock.biosVariant.v = "error", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(1200);
check("bios: the broker with no BIOS view to give: one error hint, no cards", /could not give it/.test(await ev(`document.querySelector("#bios .hint.err")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#bios .bx-card").length`)) === 0);
await ev(`(window.__mock.biosVariant.v = "missing", document.querySelector('.tabs [data-tab="backups"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="host"]').click(), true`); await wait(1200);
check("bios: an older agent without the view: one hint, the rest of the host tab still draws", /not available from the agent yet/.test(await ev(`document.querySelector("#bios .hint")?.textContent ?? ""`)) && (await ev(`!!document.querySelector("#hw")`)) === true);
await ev(`(window.__mock.biosVariant.v = "ok", true)`);

// ---- Roadmap 3.2 (Task 4): the AUDIT tab (web/audit.js, key A) from the fixture (fixtures.js mockAudit): head, count, state,
// the broker's check with its counts (refused, unproven and gap above zero called out), the last records with how each was
// approved; every value as text; read only (the one link leaves for the broker's page). Variants: fail, nokey, error, missing.
await ev(`(window.__mock.auditVariant.v = "ok", window.__mock.auditLog.length = 0, document.activeElement?.blur(), true)`);
await key("a"); await wait(1200);
check("audit: key A opens the Audit tab, which asks the agent for the verified view",
	(await ev(`document.body.dataset.tab`)) === "audit" && (await ev(`window.__mock.auditLog.includes("?verify=1")`)) === true, await ev(`window.__mock.auditLog.join()`));
check("audit: head (seq and 16 hex), record count, appending, and where to approve (new tab, no opener, no referrer)",
	(await ev(`document.querySelector("#au-head")?.textContent`)) === "seq 41 · 9c9c9c9c9c9c9c9c" && (await ev(`document.querySelector("#au-count")?.textContent`)) === "42"
	&& (await ev(`document.querySelector("#au-state")?.textContent`)) === "appending"
	&& (await ev(`(() => { const a = document.querySelector("#au-approve"); return a?.getAttribute("href") === "http://localhost:8471/approve/" && a.target === "_blank" && a.rel === "noopener noreferrer"; })()`)) === true,
	await ev(`document.querySelector("#audit")?.textContent.slice(0, 240) ?? "no #audit"`));
check("audit: the broker's check verifies, with every count, and refused, unproven and gap above zero called out plainly",
	/verifies/.test(await ev(`document.querySelector("#au-verify .au-verdict")?.textContent ?? ""`)) && /Look at: 1 refused at run time, 1 unproven, 1 gap\./.test(await ev(`document.querySelector("#au-verify")?.textContent ?? ""`))
	&& (await ev(`[...document.querySelectorAll("#au-verify .au-count")].map((c) => c.dataset.k + "=" + c.querySelector(".num").textContent).join()`)) === "records=42,passkey=19,policy=15,none=4,refused=1,unproven=1,genesis=1,gap=1,late=1,retired=0" // F3: retired (approvals on retired passkeys)
	&& (await ev(`[...document.querySelectorAll("#au-verify .au-count.au-flag")].map((c) => c.dataset.k).join()`)) === "refused,unproven,gap", await ev(`document.querySelector("#au-verify")?.textContent ?? "none"`));
check("audit: one row per record, newest first, with outcome and how it was approved (passkey, refused, policy with its rule, unproven, none, gap, genesis)",
	(await ev(`[...document.querySelectorAll("#audit tr.au-row")].map((r) => r.dataset.seq).join()`)) === "41,40,39,38,37,36,35,34,33,0"
	&& (await ev(`[...document.querySelectorAll("#audit tr.au-row td.au-how")].map((t) => t.textContent).join("|")`)) === "passkey Zm9vYmFy|refused at run time after passkey Zm9vYmFy|policy sandbox-quota (within the owner's quota)|passkey Zm9vYmFy|unproven (approved before the trail began)|none|none|Claude Code (admin token)|passkey Zm9vYmFy|none"
	&& /^denied/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="40"] .status').textContent`)) && /late/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="38"] .status').textContent`))
	&& /genesis/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="0"]').textContent`)), await ev(`[...document.querySelectorAll("#audit tr.au-row td.au-how")].map((t) => t.textContent).join("|")`));
// Review M6: audit.js howOf is a copy of src/audit-view.ts howText; the tab's words must equal howText over the same records
// (read through auditFacts, as ui.ts consoleAudit hands them to the console).
{
	const { howText: ht, auditFacts: af } = await import("../src/audit-view.ts");
	const { mockAudit: ma } = await import("./fixtures.js");
	const want = af(ma("ok")).records.map(ht).join("|");
	const got = await ev(`[...document.querySelectorAll("#audit tr.au-row td.au-how")].map((t) => t.textContent).join("|")`);
	check("audit: the tab's 'approved' words equal src/audit-view.ts howText over the fixture records (howOf is its copy)", got === want, `${got} vs ${want}`);
	// Final review I3: memory records read "memory write …" (memoryWhatOf is a copy of memoryWhat), a Claude Code write's
	// approval is "Claude Code (admin token)" (never "unknown"), and the verify block names the memory counts.
	const { memoryWhat: mw } = await import("../src/audit-view.ts");
	const memRows = af(ma("ok")).records.filter((r) => r.outcome === "memory");
	const gotM = await ev(`[...document.querySelectorAll('#audit tr.au-row[data-seq="34"] td, #audit tr.au-row[data-seq="33"] td')].filter((t, i) => i % 6 === 2).map((t) => t.querySelector(".mono").textContent).join("|")`);
	check("audit (I3): memory records read 'memory write m<first>-m<last> (N entries) by …' (the copy equals memoryWhat), never approval 'unknown'; the memory counts and the entries.jsonl check are shown",
		gotM === memRows.map(mw).join("|") && gotM === "memory write m3 (1 entry) by Claude Code|memory write m1-m2 (2 entries) by the owner"
		&& !/unknown/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="34"] td.au-how').textContent`))
		&& (await ev(`document.querySelector("#au-memory")?.textContent ?? ""`)) === "memory 2 (owner 1, Claude Code 1) · entries.jsonl checked", `${gotM} | ${await ev(`document.querySelector("#au-memory")?.textContent ?? "none"`)}`);
}
check("audit: everything is text (a <b> in a summary stays text), and the tab has no button (read only)",
	(await ev(`document.querySelectorAll("#audit b, #audit script, #audit img, #audit button, #audit form").length`)) === 0 && /<b>planted<\/b>/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="40"]').textContent`)));
await ev(`(window.__mock.auditVariant.v = "fail", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="audit"]').click(), true`); await wait(1000);
check("audit: a chain that does not verify shows the failing seq and why in an error callout",
	(await ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`)) === "does not verifyseq 38: the owner's passkey signature does not verify for this plan's digest", await ev(`document.querySelector("#au-verify")?.textContent ?? "none"`));
// Final review I2b, F1: the failure kinds are said apart (the verdict word, the count and seqs, and whether the chain holds).
await ev(`(window.__mock.auditVariant.v = "approval", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="audit"]').click(), true`); await wait(1000);
check("audit (I2b, F1): an older broker's approval kind says both readings, with count and seqs, and that hash links, broker signatures and anchors are intact",
	(await ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`)) === "approvals not proven2 approvals cannot be proven (a passkey no longer registered or retired, or a rewrite by someone holding the broker's audit key) (seq 38, 41); the first: the approving passkey is not registered and not in the retired file. Hash links, broker signatures and anchors are intact."
	&& (await ev(`document.querySelector("#au-verify")?.dataset.kind ?? ""`)) === "approval", await ev(`document.querySelector("#au-verify")?.textContent ?? "none"`));
await ev(`(window.__mock.auditVariant.v = "integrity", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="audit"]').click(), true`); await wait(1000);
check("audit (I2b): a broken chain says so at its seq, and names the approval failure before it",
	(await ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`)) === "chain brokenseq 40: prev is not the previous record's hash. Also before it: 1 approval cannot be proven (a passkey no longer registered or retired, or a rewrite by someone holding the broker's audit key) (seq 38).", await ev(`document.querySelector("#au-verify")?.textContent ?? "none"`));
// Approval follow-up F1: proof-failed and key-missing in their own words; F3: approvals on retired passkeys and a damaged retired file.
await ev(`(window.__mock.auditVariant.v = "proof-failed", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="audit"]').click(), true`); await wait(1000);
check("audit (F1): proof-failed says NOT proven (a rewrite by the audit key's holder) apart from the one that cannot be checked; links intact",
	(await ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`)) === "approvals NOT proven1 approval NOT proven: looks like a rewrite by someone holding the broker's audit key; 1 approval cannot be checked: signed by a passkey that is no longer registered or retired (seq 38, 41); the first: the approval's purpose is not approve:<plan>:<digest> of this record (a swapped or moved approval). Hash links, broker signatures and anchors are intact."
	&& (await ev(`document.querySelector("#au-verify")?.dataset.kind ?? ""`)) === "proof-failed", await ev(`document.querySelector("#au-verify")?.textContent ?? "none"`));
await ev(`(window.__mock.auditVariant.v = "key-missing", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="audit"]').click(), true`); await wait(1000);
check("audit (F1): key-missing alone says the approvals cannot be checked, never NOT proven",
	(await ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`)) === "approvals cannot be checked1 approval cannot be checked: signed by a passkey that is no longer registered or retired (seq 38); the first: the approving passkey is not registered and not in the retired file. Hash links, broker signatures and anchors are intact.", await ev(`document.querySelector("#au-verify")?.textContent ?? "none"`));
await ev(`(window.__mock.auditVariant.v = "retired", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="audit"]').click(), true`); await wait(1000);
check("audit (F3): the retired count is shown and a damaged retired file is named",
	(await ev(`document.querySelector('#au-verify .au-count[data-k="retired"] .num')?.textContent ?? ""`)) === "2"
	&& (await ev(`document.querySelector("#au-retired-error")?.textContent ?? ""`)) === "The retired passkey file could not be read: the retired passkey file (passkeys-retired.json) is unreadable or damaged", await ev(`document.querySelector("#au-verify")?.textContent ?? "none"`));
await ev(`(window.__mock.auditVariant.v = "nokey", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="audit"]').click(), true`); await wait(1000);
check("audit: no audit key: the state says so with the broker's note, no records", (await ev(`document.querySelector("#au-state")?.textContent`)) === "NO AUDIT KEY" && /audit-key\.sh create/.test(await ev(`document.querySelector("#audit .au-note")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#audit tr.au-row").length`)) === 0);
await ev(`(window.__mock.auditVariant.v = "error", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="audit"]').click(), true`); await wait(1000);
check("audit: the broker with no audit view to give: one error hint", /could not give it/.test(await ev(`document.querySelector("#audit .hint.err")?.textContent ?? ""`)));
await ev(`(window.__mock.auditVariant.v = "missing", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="audit"]').click(), true`); await wait(1000);
check("audit: an older agent without the view: one hint", /not available from the agent yet/.test(await ev(`document.querySelector("#audit .hint")?.textContent ?? ""`)));
await ev(`(window.__mock.auditVariant.v = "ok", document.querySelector('.tabs [data-tab="fleet"]').click(), true)`); await wait(600);

// ---- Roadmap 3.3 (Task 4): the MEMORY tab (web/memory.js, key M) from the fixture (fixtures.js mockMemory): the confirmed
// entries newest first (id, author, date, title, cause, fix, plans, refs, match), the drafts' count with the broker page
// (new tab, no opener, no referrer); everything as text (m2's cause carries a planted <b>); read only (the one link leaves).
// Checked in BOTH themes from a fresh navigation each. Variants: empty, error, missing. Then the incident report's citations.
for (const theme of ["dark", "light"]) {
	await go(`file://${MOCK}#theme=${theme}&tab=fleet`, 2200);
	await ev(`(window.__mock.memoryVariant.v = "ok", document.activeElement?.blur(), true)`);
	await key("m"); await wait(1200);
	check(`memory (${theme}): key M opens the Memory tab with three entries newest first, the drafts' count and where to confirm them`,
		(await ev(`document.body.dataset.tab`)) === "memory" && (await ev(`[...document.querySelectorAll("#memory .mem-entry")].map((e) => e.dataset.id).join()`)) === "m4,m3,m2"
		&& (await ev(`document.querySelector("#mem-count").textContent`)) === "3" && (await ev(`document.querySelector("#mem-drafts").textContent`)) === "2"
		&& (await ev(`(() => { const a = document.querySelector("#mem-approve"); return a.href === "http://localhost:8471/approve/memory" && a.target === "_blank" && a.rel === "noopener noreferrer"; })()`)) === true,
		await ev(`document.querySelector("#memory")?.textContent.slice(0, 240) ?? "no #memory"`));
	check(`memory (${theme}): an entry shows author, date, title, cause, fix, plans, refs and match; a supersede names the entry it replaces`,
		/^m4/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-head').textContent`)) && /owner · Touch ID/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"]').textContent`))
		&& /replaces m1/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-head').textContent`)) && /Claude Code/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m3"]').textContent`))
		&& (await ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m4"] dt')].map((e) => e.textContent).join()`)) === "cause,fix,plans,refs,match"
		&& /fingerprints 0123456789abcdef · duty hardware · pattern "controller \* C" · subject host/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"]').textContent`)));
	// Roadmap 3.3 Task 5: the computed figures: flags in the head, the fix check and the contradiction as rows, the computed note.
	check(`memory (${theme}): computed figures: "fix may not hold" and "contradicted in 1 report" flags, the fix-check words, labelled computed`,
		(await ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m2"] .mem-flag')].map((e) => e.textContent).join("|")`)) === "fix may not hold|contradicted in 1 report"
		&& (await ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m2"] dt')].map((e) => e.textContent).join()`)) === "cause,fix,plans,refs,match,fix check,contradicted"
		&& /fired 3 times since the fix/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m2"]').textContent`))
		&& /a supersede draft waits on the broker page/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m2"]').textContent`))
		&& (await ev(`document.querySelectorAll('#memory .mem-entry[data-id="m3"] .mem-flag').length`)) === 0
		&& /computed by the agent from its kept incident reports/.test(await ev(`document.querySelector("#mem-computed")?.textContent ?? ""`)));
	check(`memory (${theme}): everything is text (a <b> in a cause stays text), and the tab has no button or form (read only)`,
		(await ev(`document.querySelectorAll("#memory b, #memory script, #memory img, #memory button, #memory form, #memory input").length`)) === 0 && /<b>not markup<\/b>/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m2"]').textContent`)));
	// RSI R1 Task 5: the trial word per entry and the suspended group (text only, marked for hurts and floor).
	check(`memory (${theme}) R1 T5: an entry shows its trial verdict and night ("trial: helps · 2026.12.16"); the suspended entry m7 is in its own group, marked suspended, with "trial: floor · 2026.12.16 · origin unknown", outside the current list`,
		(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-trial')?.textContent ?? ""`)) === "trial: helps · 2026.12.16"
		&& !(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-trial').classList.contains("mem-trial-bad")`))
		&& (await ev(`[...document.querySelectorAll("#mem-suspended .mem-entry-suspended")].map((e) => e.dataset.id).join()`)) === "m7"
		&& (await ev(`document.querySelector('#mem-suspended [data-id="m7"] .mem-trial')?.textContent ?? ""`)) === "trial: floor · 2026.12.16 · origin unknown"
		&& (await ev(`document.querySelector('#mem-suspended [data-id="m7"] .mem-trial').classList.contains("mem-trial-bad")`))
		&& (await ev(`document.querySelector('#mem-suspended [data-id="m7"] .mem-suspended-tag')?.textContent ?? ""`)) === "suspended"
		&& /suspended by the trial rule · 1/.test(await ev(`document.querySelector("#memory").textContent`))
		&& (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 3 && /<b>not markup<\/b>/.test(await ev(`document.querySelector('#mem-suspended [data-id="m7"]').textContent`)),
		await ev(`document.querySelector("#mem-suspended")?.textContent?.slice(0, 200) ?? "no #mem-suspended"`));
	// Final review I4: each card carries a "history" disclosure (native <details>, no button) that reads ?history=<id> only
	// when opened, and draws the chain oldest first as text (the entry, then its supersede with the reason).
	if (theme === "dark") {
		await ev(`(window.__mock.memoryLog.length = 0, true)`);
		const before = await ev(`window.__mock.memoryLog.length`);
		await ev(`(() => { const d = document.querySelector('#memory .mem-entry[data-id="m4"] details.mem-hist'); d.open = true; return true; })()`); await wait(700);
		check("memory (I4): an entry's history is read only when its disclosure opens (?history=m4) and lists the chain oldest first, as text: m1 entry by the owner, then m4 superseding m1 with its reason",
			before === 0 && (await ev(`window.__mock.memoryLog.join()`)) === "?history=m4"
			&& (await ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m4"] .mem-hist-row')].map((r) => r.dataset.id).join()`)) === "m1,m4"
			&& /^m4 · supersedes m1 · owner · Touch ID · /.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-hist-row[data-id="m4"] .mem-hist-head').textContent`))
			&& (await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-hist-row[data-id="m4"] .mem-hist-reason').textContent`)) === "reason: the slot sensor is the one to trust"
			&& (await ev(`document.querySelectorAll('#memory .mem-entry[data-id="m3"] .mem-hist-row').length`)) === 0,
			await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] details.mem-hist')?.textContent ?? "none"`));
		// A citation of an entry that is no longer current (m6 retracted m5): its history at the top, the retract's reason as text.
		await ev(`(window.__mock.openMemory("m6"), true)`); await wait(1200);
		check("memory (I4): a link to an entry that is not current (retracted m5/m6) shows its history above the list: m5 entry, m6 retracting it with the reason, markup as text",
			(await ev(`document.querySelector("#mem-gone .section-label")?.textContent ?? ""`)) === "m6 is not current · its history"
			&& (await ev(`[...document.querySelectorAll("#mem-gone .mem-hist-row")].map((r) => r.dataset.id).join()`)) === "m5,m6"
			&& /^m6 · retracts m5 · Claude Code · /.test(await ev(`document.querySelector('#mem-gone .mem-hist-row[data-id="m6"] .mem-hist-head').textContent`))
			&& (await ev(`document.querySelector('#mem-gone .mem-hist-row[data-id="m6"] .mem-hist-reason').textContent`)) === "reason: proved wrong <b>not markup</b>: the scrub was not running"
			&& (await ev(`document.querySelectorAll("#memory b, #memory button, #memory form, #memory input").length`)) === 0 && (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 3,
			await ev(`document.querySelector("#mem-gone")?.textContent ?? "no #mem-gone"`));
	}
	// Contrast, shadows, weights, mono labels and tabular figures of this tab are audited with the other views (STYLE_VIEWS).
}
await ev(`(window.__mock.memoryVariant.v = "empty", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="memory"]').click(), true`); await wait(1000);
check("memory: no entries: says so, drafts 0, the broker link still there", (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 0 && /No confirmed entries yet/.test(await ev(`document.querySelector("#memory").textContent`)) && (await ev(`document.querySelector("#mem-drafts").textContent`)) === "0" && (await ev(`!!document.querySelector("#mem-approve")`)) === true);
await ev(`(window.__mock.memoryVariant.v = "error", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="memory"]').click(), true`); await wait(1000);
check("memory: the broker with no memory to give: one error hint, no entries", /could not give it/.test(await ev(`document.querySelector("#memory .hint.err")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 0);
await ev(`(window.__mock.memoryVariant.v = "missing", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="memory"]').click(), true`); await wait(1000);
check("memory: an older agent without the view: one hint", /not available from the agent yet/.test(await ev(`document.querySelector("#memory .hint")?.textContent ?? ""`)));
await ev(`(window.__mock.memoryVariant.v = "ok", document.querySelector('.tabs [data-tab="fleet"]').click(), true)`); await wait(600);
check("memory: key N still opens the network tab (M is the Memory tab's since roadmap 3.3)", await (async () => { await ev(`(document.activeElement?.blur(), true)`); await key("n"); await wait(800); return (await ev(`document.body.dataset.tab`)) === "network"; })());
await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`); await wait(600);

// ---- Incident reports (roadmap 2.3, Task 6): the Watch tab's | REPORTS list and the report view with its swimlane timeline.
// Fixtures (web-dev/fixtures.js MOCK_REPORTS): A closed on lab-a and lab-b with every kind of mark and a next-step verb;
// B open on the host with no facts yet; C a closed known pattern with no verb. Guest text carries markup on purpose.
const REP_A = "r-mio0a1b20", REP_C = "r-mio000010";
for (const theme of ["dark", "light"]) {
	await go(`file://${MOCK}#theme=${theme}&tab=watch`, 2200);
	check(`reports (${theme}): the Watch tab lists the fixture reports under | REPORTS with the mode`,
		(await ev(`document.querySelector("#reports-label")?.textContent ?? null`)) === "reports · observe · 3" && (await ev(`document.querySelectorAll("#reports tr.rep-row").length`)) === 3,
		await ev(`document.querySelector("#reports")?.textContent.slice(0, 160) ?? "no #reports"`));
}
check("reports: a row shows state, kind, scope, opened (2026.12.12 19:18 style), minutes, alerts and guests down; open first",
	(await ev(`[...document.querySelectorAll("#reports thead th")].map((t) => t.textContent).join()`)) === "state,kind,scope,opened,min,alerts,guests down"
	&& (await ev(`document.querySelector("#reports tr.rep-row .status")?.textContent`)) === "open"
	&& /^\d{4}\.\d\d\.\d\d \d\d:\d\d$/.test(await ev(`document.querySelectorAll("#reports tr.rep-row")[1].children[3].textContent`)));
check("reports: a known pattern is marked on its row, and guests down reads unknown without complete facts",
	(await ev(`document.querySelectorAll("#reports tr.rep-row .rep-known").length`)) === 1 && (await ev(`document.querySelectorAll("#reports tr.rep-row")[2].children[6].textContent`)) === "unknown");
await ev(`document.querySelector('#reports tr.rep-row[data-id="${REP_A}"]').click(), true`); await wait(700);
check("report view: a click on a row opens the report (header, spoken line, figure, facts, cause, memory, next step)",
	(await ev(`!!document.querySelector("#report-view") && !document.querySelector("#reports")`)) === true
	&& (await ev(`[...document.querySelectorAll("#report-view .section-label")].map((l) => l.textContent.split(" ·")[0]).join()`)) === "report,timeline,facts,cause (probably),memory,next step",
	await ev(`[...document.querySelectorAll("#report-view .section-label")].map((l) => l.textContent).join() || "no view"`));
check("report view: the timeline has one row for the host plus one per VM in scope, in a [ FIG. 1 ] window card",
	(await ev(`[...document.querySelectorAll("#report-view svg.rep-tl .tl-row .tl-label")].map((t) => t.textContent).join()`)) === "host,lab-a,lab-b"
	&& (await ev(`[...document.querySelectorAll("#report-view figure.window .window-bar span")].map((s) => s.textContent).join("|")`)) === "[>_] timeline|[ FIG. 1 ]|30 min");
check("report view: marks for alerts, the recovery, the plan, actions, the outage and the temperature trace (one highlighted)",
	(await ev(`["tl-alert","tl-recovery","tl-plan","tl-action","tl-outage","tl-temp"].map((c) => document.querySelectorAll("#report-view svg.rep-tl ." + c).length).join()`)) === "2,1,1,2,2,2"
	&& (await ev(`document.querySelectorAll("#report-view svg.rep-tl .tl-temp.hot").length`)) === 1 && (await ev(`document.querySelectorAll("#report-view svg.rep-tl .tl-outage.planned").length`)) === 1,
	await ev(`["tl-alert","tl-recovery","tl-plan","tl-action","tl-outage","tl-temp"].map((c) => document.querySelectorAll("#report-view svg.rep-tl ." + c).length).join()`));
check("report view: the timeline's colours come from classes (the alert in the warning text colour, the planned outage hatched), no style attribute",
	(await ev(`getComputedStyle(document.querySelector("#report-view .tl-alert")).stroke === (() => { const p = document.createElement("span"); p.style.color = "var(--warning-text)"; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; })()`)) === true
	&& /^url\(/.test(await ev(`document.querySelector("#report-view .tl-outage.planned").getAttribute("fill") ?? ""`)) && (await ev(`document.querySelectorAll("#report-view [style]").length`)) === 0);
check("report view: a cause line with markup is shown as text, labelled CAUSE (PROBABLY), apart from the facts",
	(await ev(`(() => { const c = document.querySelector("#report-cause .rep-cause-line"); return !!c && c.textContent.includes("<b>x</b>") && !c.querySelector("b"); })()`)) === true
	&& (await ev(`getComputedStyle([...document.querySelectorAll("#report-view .section-label")].find((l) => l.textContent.startsWith("cause"))).textTransform`)) === "uppercase");
check("report view: dropped cause lines are counted with their reason, never shown",
	(await ev(`document.querySelector("#report-cause-dropped")?.textContent ?? null`)) === "1 cause line dropped: named a VM outside this incident" && (await ev(`document.querySelector("#report-view").textContent.includes("DROPPEDLINE")`)) === false);
check("report view: alert texts and fact lines with markup stay text (no element, no script ran)",
	(await ev(`document.querySelectorAll("#report-view img, #report-view b").length`)) === 0 && (await ev(`window.__xss === undefined`)) === true && (await ev(`document.querySelector("#report-view").textContent.includes("<img")`)) === true);
check("report view: the spoken line and the memory are shown", /^VM incident closed after 22 minutes/.test(await ev(`document.querySelector("#report-spoken")?.textContent ?? ""`)) && /seen before 2 times/.test(await ev(`document.querySelector("#report-memory")?.textContent ?? ""`)));
// Roadmap 3.3: the confirmed memory entries the report's triage answer cited, as buttons that open the Memory tab on that entry.
check("report view: the memory citations are listed (how and id) under the memory section",
	(await ev(`[...document.querySelectorAll("#report-cited .mem-cite")].map((b) => b.textContent).join("|")`)) === "matches m4|contradicts m2");
await ev(`document.querySelector('#report-cited .mem-cite[data-id="m2"]').click(), true`); await wait(1200);
check("report view: a citation opens the Memory tab on that entry (marked)", (await ev(`document.body.dataset.tab`)) === "memory" && (await ev(`document.querySelector("#memory .mem-entry.is-focus")?.dataset.id ?? ""`)) === "m2");
// Back to the Watch tab: the report stays open there (reportState.open), so the next checks continue on it.
await ev(`document.querySelector('.tabs [data-tab="watch"]').click(), true`); await wait(1200);
const prompt0 = await ev(`document.querySelector("#prompt").value`), sent0 = await ev(`document.querySelectorAll("#transcript .msg").length`);
await ev(`document.querySelector("#report-propose").click(), true`); await wait(300);
check("report view: 'propose' pre-fills the composer with the verb and the report id, and sends nothing",
	/^Propose vm_clean_reboot/.test(await ev(`document.querySelector("#prompt").value`)) && (await ev(`document.querySelector("#prompt").value`)).includes(REP_A) && (await ev(`document.querySelectorAll("#transcript .msg").length`)) === sent0,
	`${prompt0} -> ${await ev(`document.querySelector("#prompt").value`)}`);
await clearComposer(); // (Atlas Task 11: the field, the chips and the stored drafts)
await ev(`document.querySelector('.tabs [data-tab="backups"]').click(), true`); await wait(400);
await ev(`document.querySelector('.tabs [data-tab="watch"]').click(), true`); await wait(900);
check("report view: the open report survives a repaint of the Watch tab", (await ev(`document.querySelector("#report-view")?.dataset.id ?? null`)) === REP_A);
await ev(`document.querySelector("#report-back").click(), true`); await wait(700);
check("report view: 'back' returns to the Watch tab with the list", (await ev(`!!document.querySelector("#reports") && !document.querySelector("#report-view")`)) === true);
await ev(`document.querySelector('#reports tr.rep-row[data-id="${REP_C}"]').click(), true`); await wait(700);
check("report view: no 'propose' button when the next step names no verb; incomplete facts are said, guests down unknown",
	(await ev(`document.querySelectorAll("#report-propose").length`)) === 0 && /facts incomplete: availability/.test(await ev(`document.querySelector("#report-view").textContent`)), await ev(`document.querySelector("#report-view")?.textContent.slice(0, 300) ?? ""`));
await ev(`document.querySelector("#report-back").click(), true`); await wait(500);

// ---- Explain this (roadmap 3.6, Task 6; web/explain.js): the Watch feed's [?] controls and verdict tags, the inline panel
// (verdict, cause, evidence, memory, last time, follow-up, ratings, lesson, propose), text-only rendering of the model's words,
// the waiting states, stale and pre-explained answers, and on the Trends chart the unusual bands, the fast-rise marker, their
// [?], "not enough history", evidence highlights and the X key. Fixtures: web-dev/fixtures.js MOCK_EXPLAIN.
await go(`file://${MOCK}#theme=dark&tab=watch`, 2600);
const exRows = () => ev(`[...document.querySelectorAll("#tab-watch .log-entry")].map((r) => ({ level: r.dataset.level, duty: r.dataset.duty, text: r.querySelector(".feed-text")?.textContent ?? "", key: r.dataset.exId ?? null, q: !!r.querySelector(".ex-q"), tag: r.querySelector(".ex-tag")?.textContent ?? null }))`);
{
	const rows = await exRows();
	const want = (r) => (r.level === "alert" && r.duty !== "triage") || (r.level === "info" && r.duty === "hardware" && r.text.startsWith("hardware watch "));
	check("explain: alert rows and hardware watch rows have a control; recovered, other info and triage rows have none",
		rows.length > 8 && rows.every((r) => (r.q || r.tag !== null) === want(r)) && rows.filter((r) => r.q || r.tag !== null).length === 4 && rows.some((r) => r.level === "recovered") && rows.some((r) => r.duty === "triage"),
		JSON.stringify(rows.map((r) => [r.level, r.duty, r.q, r.tag])));
	const tagOf = (start) => rows.find((r) => r.text.startsWith(start))?.tag ?? null;
	check("explain: a row with a kept answer shows its verdict tag (ACT, WATCH; the fast-rise line's NOTHING from its rise: key); the unanswered alert keeps [?]",
		tagOf("sbx-alpha-03 probed") === "ACT" && tagOf("hardware watch ctrl.slot") === "WATCH" && tagOf("hardware watch trend:ctrl") === "NOTHING" && rows.find((r) => r.text.startsWith("backup job nightly-vms"))?.q === true
		&& (await ev(`(() => { const c = (s) => getComputedStyle(document.querySelector(s)).color; const p = (v) => { const e = document.createElement("span"); e.style.color = v; document.body.append(e); const x = getComputedStyle(e).color; e.remove(); return x; }; return c(".ex-tag.ex-act") === p("var(--error-text)") && c(".ex-tag.ex-watch") === p("var(--warning-text)") && c(".ex-tag.ex-nothing") === p("var(--muted)"); })()`)) === true,
		JSON.stringify(rows.filter((r) => r.tag || r.q).map((r) => [r.text.slice(0, 24), r.tag, r.q])));
	// The console computes feed keys itself (crypto.subtle); they must equal the agent's explain.ts feedKey for the same items.
	const { feedKey } = await import("../src/explain.ts");
	const items = await ev(`window.__mock.watchItems.map((i) => ({ at: i.at, duty: i.duty, level: i.level, text: i.text }))`);
	const ours = rows.filter((r) => r.key).map((r) => r.key).sort().join();
	const theirs = items.filter((i) => (i.level === "alert" && i.duty !== "triage") || (i.level === "info" && i.duty === "hardware" && i.text.startsWith("hardware watch "))).map((i) => feedKey(i)).sort().join();
	check("explain: the console's feed keys equal the agent's explain.ts feedKey for the same items", ours === theirs && ours.split(",").length === 4, `${ours} vs ${theirs}`);
}
const exRow = (start) => `[...document.querySelectorAll("#tab-watch .log-entry")].find((r) => r.querySelector(".feed-text")?.textContent.startsWith(${JSON.stringify(start)}))`;
const exPanel = (sel) => ev(`document.querySelector("#ex-panel ${sel}")?.textContent ?? null`);
await ev(`${exRow("sbx-alpha-03 probed")}.querySelector(".ex-tag").click(), true`); await wait(900);
check("explain: the panel opens under its row (the row's next sibling) with verdict, cause, evidence, memory, last time, follow-up box, rating buttons, lesson and propose",
	(await ev(`${exRow("sbx-alpha-03 probed")}.nextElementSibling?.id`)) === "ex-panel" && (await exPanel(".ex-verdict")) === "ACT" && /^probably a port scanner/.test(await exPanel(".ex-cause-text") ?? "")
	&& (await ev(`document.querySelectorAll("#ex-panel .ex-evidence li.ex-ev").length`)) === 4 && (await ev(`[...document.querySelectorAll("#ex-panel .ex-memory .mem-cite")].map((b) => b.textContent).join()`)) === "m3"
	&& (await ev(`document.querySelectorAll("#ex-panel .ex-last li").length`)) === 2 && !!(await ev(`document.querySelector("#ex-panel input#ex-ask-text") ? "y" : null`))
	&& (await ev(`[...document.querySelectorAll("#ex-panel .ex-rate button")].map((b) => b.dataset.rating).join()`)) === "right,wrong" && (await ev(`!!document.querySelector("#ex-lesson") && !!document.querySelector("#ex-propose")`)) === true,
	await ev(`document.querySelector("#ex-panel")?.textContent.slice(0, 400) ?? "no panel"`));
check("explain: markup and a markdown link in the cause and the evidence render as literal text (no element made, no script ran)",
	(await ev(`document.querySelectorAll("#ex-panel img, #ex-panel a, #ex-panel b, #ex-panel i").length`)) === 0 && (await exPanel(".ex-cause-text")).includes("<img src=x onerror=alert(1)> see [the guide](http://example.invalid/x)")
	&& (await ev(`document.querySelector("#ex-panel .ex-evidence").textContent.includes('[click](http://example.invalid/y)')`)) === true && (await ev(`window.__xss === undefined`)) === true && dialogs.length === 0);
check("explain: a memory ref the model was not given is struck through and counted",
	(await ev(`(() => { const li = [...document.querySelectorAll("#ex-panel li.ex-ev")].find((l) => l.querySelector(".ex-ref")?.textContent === "memory m9"); return !!li && li.classList.contains("ex-struck") && /line-through/.test(getComputedStyle(li.querySelector(".ex-claim")).textDecorationLine); })()`)) === true
	&& (await exPanel(".ex-struck-count")) === "1 memory citation struck: the model was not given it");
check("explain: a pre-explained answer says so with its time (24-hour)", /^explained before you asked, \d\d:\d\d$/.test(await exPanel(".ex-pre") ?? ""), await exPanel(".ex-pre"));
check("explain: last time lists the earlier answers (date, verdict, cause, rating and the owner's note as text)",
	/^\d{4}\.\d\d\.\d\d \d\d:\d\d · ACT · probably the same scanner test · rated right$/.test(await ev(`document.querySelector("#ex-panel .ex-last li").textContent`))
	&& (await ev(`document.querySelectorAll("#ex-panel .ex-last li")[1].textContent`)).endsWith("rated wrong: it was not planned <i>at all</i>"), await ev(`document.querySelector("#ex-panel .ex-last")?.textContent`));
check("explain: the earlier follow-up and its answer are shown as text", /was anything on the backend reached\?/.test(await exPanel(".ex-asks")) && (await exPanel(".ex-asks")).includes("<b>then</b>"));
await ev(`document.querySelector("#ex-lesson").click(), true`); await wait(600);
check("explain: 'make it a lesson' shows the broker's 409 reason in fixed words", (await exPanel(".ex-out")) === "a draft for this alert is already open (fingerprint_open)", await exPanel(".ex-out"));
const sentBefore = await ev(`document.querySelectorAll("#transcript .msg").length`);
await ev(`document.querySelector("#ex-propose").click(), true`); await wait(300);
check("explain: 'propose next step' pre-fills the composer (through hooks.askAbout) with the key and conversation only (never the model's words) and sends nothing",
	/^Propose the next step that the explanation feed:[0-9a-f]{12} \(conversation explain-0a1b2c3d4e\) suggests\./.test(await ev(`document.querySelector("#prompt").value`)) && !(await ev(`document.querySelector("#prompt").value`)).includes("Release sbx-alpha-03") && (await ev(`document.querySelectorAll("#transcript .msg").length`)) === sentBefore,
	await ev(`document.querySelector("#prompt").value`));
await clearComposer(); // (Atlas Task 11: the field, the chips and the stored drafts)
await ev(`(() => { const n = document.querySelector("#ex-panel .ex-note"); n.value = "it was a drill"; return true; })()`);
await ev(`document.querySelector('#ex-panel .ex-rate button[data-rating="wrong"]').click(), true`); await wait(600);
check("explain: rating 'wrong' with a note is sent (rate {rating, note}) and the button shows pressed",
	(await ev(`JSON.stringify(window.__mock.explainLog.filter((x) => x.path.endsWith("/rate")).map((x) => x.body))`)) === JSON.stringify([{ rating: "wrong", note: "it was a drill" }])
	&& (await ev(`document.querySelector('#ex-panel .ex-rate button[data-rating="wrong"]').getAttribute("aria-pressed")`)) === "true");
await ev(`(document.querySelector("#ex-ask-text").focus(), true)`); await send("Input.insertText", { text: "draft kept over a repaint" });
await ev(`document.querySelector('.tabs [data-tab="backups"]').click(), true`); await wait(500);
await ev(`document.querySelector('.tabs [data-tab="watch"]').click(), true`); await wait(1200);
check("explain: the open panel, its answer and the follow-up draft survive a repaint of the Watch tab",
	(await ev(`${exRow("sbx-alpha-03 probed")}.nextElementSibling?.id`)) === "ex-panel" && (await ev(`document.querySelector("#ex-ask-text")?.value`)) === "draft kept over a repaint" && (await exPanel(".ex-verdict")) === "ACT");
await ev(`document.querySelector("#ex-ask").click(), true`); await wait(400);
check("explain: a follow-up question is sent to the item's route (ask {text}) and shows as waiting", (await ev(`JSON.stringify(window.__mock.explainLog.filter((x) => x.path.endsWith("/ask")).map((x) => x.body))`)) === JSON.stringify([{ text: "draft kept over a repaint" }])
	&& /waiting for an answer/.test(await exPanel(".ex-asks")) && (await ev(`document.querySelector("#ex-ask-text").value`)) === "");
for (let t0 = Date.now(); Date.now() - t0 < 5000 && !/the agent would answer here/.test(await exPanel(".ex-asks") ?? ""); ) await wait(300);
check("explain: the follow-up's answer arrives by polling (every 3 s while one waits)", /the agent would answer here/.test(await exPanel(".ex-asks") ?? ""), `${await exPanel(".ex-asks")} | connected ${await ev(`!!document.querySelector("#ex-panel")?.isConnected`)}`);
await ev(`document.querySelector("#ex-conv").click(), true`); await wait(600);
check("explain: the panel links to the item's own explain-… conversation (opened in the chat column)", (await ev(`document.querySelector("#conv-title")?.textContent`)) === "explain-0a1b2c3d4e" && (await ev(`document.querySelectorAll("#ex-panel").length`)) === 1);
// I4 (final fix wave): explain-* conversations are read-only like incident-*: the composer is disabled with its own line.
check("I4: an explain-… conversation opens with the composer disabled and the read-only line as its placeholder",
	(await ev(`document.querySelector("#prompt").disabled && document.querySelector("#send").disabled`)) === true && /explain-\* conversations are read-only/.test(await ev(`document.querySelector("#prompt").placeholder`)));
const hadPropose = await ev(`!!document.querySelector("#ex-propose")`);
if (hadPropose) { await ev(`document.querySelector("#prompt").value = "", document.querySelector("#ex-propose").click(), true`); await wait(600); }
check("I4: 'propose next step' while a read-only conversation is open moves to ops and pre-fills an enabled composer (its scope as one context chip, Atlas Task 11)",
	hadPropose === true && (await ev(`document.querySelector("#conv-title")?.textContent`)) === "ops" && (await ev(`document.querySelector("#prompt").disabled`)) === false && /^Propose the next step/.test(await ev(`document.querySelector("#prompt").value`)) && (await ctxChips()).length === 1,
	JSON.stringify({ hadPropose, title: await ev(`document.querySelector("#conv-title")?.textContent`), dis: await ev(`document.querySelector("#prompt").disabled`), val: await ev(`document.querySelector("#prompt").value`), chips: await ctxChips() }));
await clearComposer(); // (Atlas Task 11: the field, the chips and the stored drafts)
await ev(`document.querySelector('#conversations [data-conv="ops"], .conv[data-conv="ops"]')?.click(), true`); await wait(400);
await ev(`document.querySelector("#ex-close").click(), true`); await wait(300);
check("explain: close removes the panel", (await ev(`document.querySelectorAll("#ex-panel").length`)) === 0);
// The fast-rise line opens the answer kept under the rise: key (Status.key), and the stale hardware watch line says why.
await ev(`${exRow("hardware watch trend:ctrl")}.querySelector(".ex-tag").click(), true`); await wait(900);
check("explain: the fast-rise feed line opens the answer kept under its rise: key (the key Status returned)", /^rise:\d+:trend:ctrl$/.test(await ev(`document.querySelector("#ex-panel")?.dataset.key ?? ""`)) && (await exPanel(".ex-verdict")) === "NOTHING");
await ev(`${exRow("hardware watch ctrl.slot")}.querySelector(".ex-tag").click(), true`); await wait(900);
check("explain: a stale answer says 'may be out of date' with its reason and offers 'explain again'; no lesson (not an alert) and no propose (not act)",
	(await exPanel(".ex-stale-text")) === "may be out of date: a memory entry it cited (m2) has since been superseded" && (await ev(`!!document.querySelector("#ex-again")`)) === true
	&& (await ev(`document.querySelectorAll("#ex-lesson, #ex-propose").length`)) === 0 && (await ev(`document.querySelectorAll("#ex-panel").length`)) === 1);
await ev(`document.querySelector("#ex-again").click(), true`); await wait(500);
check("explain: 'explain again' sends again: true and shows the working state", (await ev(`window.__mock.explainLog.some((x) => x.path === "/api/explain" && x.body.again === true)`)) === true && /^working \(\d+ min\)$/.test(await exPanel(".ex-state") ?? ""), await exPanel(".ex-state"));
for (let t0 = Date.now(); Date.now() - t0 < 6000 && (await ev(`!!document.querySelector("#ex-panel .ex-stale-text")`)); ) await wait(300);
check("explain: the re-run's answer replaces the stale one by polling", (await ev(`!document.querySelector("#ex-panel .ex-stale-text") && !document.querySelector("#ex-panel .ex-state")`)) === true && (await exPanel(".ex-verdict")) === "WATCH");
// The waiting states: an alert with no answer is queued (2 ahead), then answered once the fixture route changes.
await ev(`${exRow("backup job nightly-vms")}.querySelector(".ex-q").click(), true`); await wait(900);
check("explain: a click on [?] queues it and the panel shows 'queued (2 ahead)'", (await exPanel(".ex-state")) === "queued (2 ahead)", await exPanel(".ex-state"));
const nightlyKey = await ev(`document.querySelector("#ex-panel").dataset.key`);
await ev(`window.__mock.explainReady(${JSON.stringify(nightlyKey)})`);
for (let t0 = Date.now(); Date.now() - t0 < 6000 && (await exPanel(".ex-verdict")) !== "WATCH"; ) await wait(300);
check("explain: the panel shows the answer once the route answers it (polled every 3 s)", (await exPanel(".ex-verdict")) === "WATCH" && /^probably the backup target/.test(await exPanel(".ex-cause-text") ?? "") && (await ev(`!document.querySelector("#ex-panel .ex-state")`)) === true);
await ev(`document.querySelector("#ex-close").click(), true`); await wait(200);

// The Trends chart: bands, the rise marker, their [?], "not enough history", highlights and the X key.
await go(`file://${MOCK}#theme=dark&tab=host`, 2600);
check("explain chart: one band per unusual run (up and down told apart by class and colour) and a trend marker; each band and rise has its [?]",
	(await ev(`document.querySelectorAll("#hw-trends rect.ch-band").length`)) === 2 && (await ev(`document.querySelectorAll("#hw-trends rect.ch-band.up").length`)) === 1 && (await ev(`document.querySelectorAll("#hw-trends rect.ch-band.down").length`)) === 1
	&& (await ev(`getComputedStyle(document.querySelector("#hw-trends rect.ch-band.up")).fill !== getComputedStyle(document.querySelector("#hw-trends rect.ch-band.down")).fill`)) === true
	&& (await ev(`document.querySelectorAll("#hw-trends .ch-marker.mk-trend").length`)) === 1 && (await ev(`document.querySelectorAll("#hw-trends .ch-ex").length`)) === 3
	&& (await ev(`[...document.querySelectorAll("#hw-trends .ch-ex")].every((e) => e.querySelector(".ch-ex-text")?.textContent === "[?]" && e.getAttribute("role") === "button" && e.getAttribute("tabindex") === "0")`)) === true,
	await ev(`[...document.querySelectorAll("#hw-trends .ch-ex")].map((e) => e.dataset.key).join()`));
check("explain chart: the [?] keys are unusual:<series>:<direction>:<since> and rise:<at>:trend:ctrl", (await ev(`[...document.querySelectorAll("#hw-trends .ch-ex")].map((e) => e.dataset.key)`)).map((k) => k.replace(/\d{6,}/g, "N")).sort().join() === "rise:N:trend:ctrl,unusual:hw.ctrl.slot:up:N,unusual:hw.inlet:down:N");
check("explain chart: a judged series the detector could not score says 'not enough history'", (await ev(`document.querySelector("#hw-trends .trend-unusual")?.textContent ?? ""`)) === "Controller: not enough history to judge unusual stretches");
check("explain chart: the hardware sparklines draw the bands too (no controls there)", (await ev(`document.querySelectorAll("#hw .hw-spark rect.spark-band").length`)) >= 2 && (await ev(`document.querySelectorAll("#hw .hw-spark .ch-ex").length`)) === 0);
await ev(`document.querySelector('#hw-trends .ch-ex[data-key^="unusual:hw.ctrl.slot"]').dispatchEvent(new MouseEvent("click", { bubbles: true })), true`); await wait(900);
check("explain chart: the band's [?] opens its panel under the chart, with the stretch's stale reason and 'explain again'",
	(await ev(`document.querySelector("#hw-trends .trend-card").nextElementSibling?.id`)) === "ex-panel" && (await exPanel(".ex-stale-text")) === "the stretch has grown since: explain again" && (await ev(`!!document.querySelector("#ex-again")`)) === true);
check("explain chart: the answer's evidence is highlighted on the chart (its series bold, the others dimmed, the cited marker, a dot per reading)",
	(await ev(`(() => { const p = (s) => document.querySelector('#hw-trends path.ch-line[data-series="' + s + '"]').classList; return p("hw.ctrl.slot").contains("is-hl") && p("hw.inlet").contains("is-hl") && p("hw.ctrl").contains("is-dim") && document.querySelector("#hw-trends .ch-marker.mk-trend").classList.contains("is-hl") && document.querySelectorAll("#hw-trends .ch-hl-dot").length === 2; })()`)) === true, await ev(`JSON.stringify({ lines: [...document.querySelectorAll('#hw-trends path.ch-line')].map((p) => p.dataset.series + ":" + p.getAttribute("class")), mk: [...document.querySelectorAll("#hw-trends .ch-marker.mk-trend")].map((m) => m.getAttribute("class")), dots: document.querySelectorAll("#hw-trends .ch-hl-dot").length, refs: [...document.querySelectorAll("#ex-panel .ex-ref")].map((r) => r.className + "=" + r.textContent), key: document.querySelector("#ex-panel")?.dataset.key ?? null, now: new Date().toTimeString().slice(0, 8), range: document.querySelector("#hw-trends .window-bar")?.textContent ?? null })`));
await ev(`(() => { const li = [...document.querySelectorAll("#ex-panel li.ex-ev")].find((l) => /^hw\.inlet@/.test(l.querySelector(".ex-ref").textContent)); li.dispatchEvent(new MouseEvent("mouseenter")); return true; })()`); await wait(150);
check("explain chart: hovering an evidence line adds the highlight class to its ref (the line's ref, and on the chart only that series)",
	(await ev(`(() => { const li = [...document.querySelectorAll("#ex-panel li.ex-ev")].find((l) => /^hw\.inlet@/.test(l.querySelector(".ex-ref").textContent)); const p = (s) => document.querySelector('#hw-trends path.ch-line[data-series="' + s + '"]').classList; return li.querySelector(".ex-ref").classList.contains("is-hl") && p("hw.inlet").contains("is-hl") && !p("hw.ctrl.slot").contains("is-hl") && document.querySelectorAll("#hw-trends .ch-hl-dot").length === 1; })()`)) === true, await ev(`JSON.stringify({ lines: [...document.querySelectorAll('#hw-trends path.ch-line')].map((p) => p.dataset.series + ":" + p.getAttribute("class")), mk: [...document.querySelectorAll("#hw-trends .ch-marker.mk-trend")].map((m) => m.getAttribute("class")), dots: document.querySelectorAll("#hw-trends .ch-hl-dot").length, refs: [...document.querySelectorAll("#ex-panel .ex-ref")].map((r) => r.className + "=" + r.textContent), key: document.querySelector("#ex-panel")?.dataset.key ?? null, now: new Date().toTimeString().slice(0, 8), range: document.querySelector("#hw-trends .window-bar")?.textContent ?? null })`));
await ev(`[...document.querySelectorAll("#ex-panel li.ex-ev")].forEach((l) => l.dispatchEvent(new MouseEvent("mouseleave"))), true`);
await ev(`document.querySelector("#ex-close").click(), true`); await wait(200);
check("explain chart: closing the panel clears the highlights", (await ev(`document.querySelectorAll("#hw-trends .is-hl, #hw-trends .is-dim, #hw-trends .ch-hl-dot").length`)) === 0);
await ev(`document.querySelector("#hw-trends rect.ch-band.down").dispatchEvent(new MouseEvent("click", { bubbles: true })), true`); await wait(200);
check("explain chart: clicking a band selects it and shows the [X] EXPLAIN hint", (await ev(`document.querySelector("#hw-trends rect.ch-band.down").classList.contains("is-sel")`)) === true && /^\[X\] EXPLAIN/.test(await ev(`document.querySelector("#hw-trends .ex-xhint")?.textContent ?? ""`)));
await ev(`document.activeElement?.blur(), true`);
await key("x"); await wait(900);
check("explain chart: key X opens the selected band's explanation", /^unusual:hw\.inlet:down:\d+$/.test(await ev(`document.querySelector("#ex-panel")?.dataset.key ?? ""`)) && (await exPanel(".ex-state")) === "queued (2 ahead)", await ev(`document.querySelector("#ex-panel")?.dataset.key ?? "none"`));
await ev(`document.querySelector("#ex-close").click(), true`); await wait(200);
await ev(`document.querySelector('#hw-trends .ch-ex[data-key^="rise:"]').dispatchEvent(new MouseEvent("click", { bubbles: true })), true`); await wait(900);
check("explain chart: the rise's [?] opens the same answer as its feed line (NOTHING)", /^rise:/.test(await ev(`document.querySelector("#ex-panel")?.dataset.key ?? ""`)) && (await exPanel(".ex-verdict")) === "NOTHING");
await ev(`(() => { const s = document.querySelector("#hw-trends .trend-pick"); s.value = s.options[1].value; s.dispatchEvent(new Event("change")); return true; })()`); await wait(900);
check("explain chart: a VM's chart has no bands, no [?] and no stale panel", (await ev(`document.querySelectorAll("#hw-trends rect.ch-band, #hw-trends .ch-ex, #ex-panel").length`)) === 0);
await ev(`(() => { const s = document.querySelector("#hw-trends .trend-pick"); s.value = "hw"; s.dispatchEvent(new Event("change")); return true; })()`); await wait(900);
if (process.env.UI_SHOT_DIR) {
	const { writeFileSync, mkdirSync } = await import("node:fs");
	mkdirSync(process.env.UI_SHOT_DIR, { recursive: true });
	for (const theme of ["dark", "light"]) {
		await go(`file://${MOCK}#theme=${theme}&tab=host`, 2600);
		await ev(`document.querySelector('#hw-trends .ch-ex[data-key^="unusual:hw.ctrl.slot"]').dispatchEvent(new MouseEvent("click", { bubbles: true })), true`); await wait(900);
		for (const [name, sel] of [["explain-trends", "#hw-trends"]]) {
			await ev(`(document.querySelector("${sel}").scrollIntoView({ block: "start" }), true)`); await wait(200);
			const b = await ev(`(() => { const r = document.querySelector("${sel}").getBoundingClientRect(); return { x: r.x, y: Math.max(0, r.y), w: r.width, h: Math.min(r.height, innerHeight - Math.max(0, r.y)) }; })()`);
			const r = await send("Page.captureScreenshot", { format: "png", clip: { x: b.x, y: b.y, width: b.w, height: b.h, scale: 1 } });
			writeFileSync(join(process.env.UI_SHOT_DIR, `${name}-${theme}.png`), Buffer.from(r.result.data, "base64"));
		}
		await go(`file://${MOCK}#theme=${theme}&tab=watch`, 2600);
		await ev(`${exRow("sbx-alpha-03 probed")}.querySelector(".ex-tag").click(), true`); await wait(900);
		await ev(`(document.querySelector("#ex-panel").scrollIntoView({ block: "start" }), true)`); await wait(200);
		const r = await send("Page.captureScreenshot", { format: "png" });
		writeFileSync(join(process.env.UI_SHOT_DIR, `explain-panel-${theme}.png`), Buffer.from(r.result.data, "base64"));
	}
}

// ---- Digest tab (roadmap 2.4 + 2.8, Task 5; web/digest.js): key D; the live view since the last look by default, the stored
// daily and weekly digests with a picker, headline tiles (null as "unknown"), | SECTION blocks of plain text, the capacity
// tables for the digest's own window, and "digest off". Fixtures: web-dev/fixtures.js MOCK_DIGEST.
for (const theme of ["dark", "light"]) {
	await go(`file://${MOCK}#theme=${theme}&tab=digest`, 2600);
	check(`digest (${theme}): the tab opens on the live view since the last look, with the label and the spoken line`,
		(await ev(`document.querySelector("#dg-label")?.textContent ?? null`)) === "digest · since 2026.12.11 09:00" && /^Since you last looked: two incidents/.test(await ev(`document.querySelector("#dg-spoken")?.textContent ?? ""`)),
		await ev(`document.querySelector("#tab-digest")?.textContent.slice(0, 200) ?? "no tab"`));
}
// Roadmap 3.2: the Audit tab (key A) comes after the digest.
// (Atlas Task 3: the header's five views, then More's six; the digest sits in More after log.)
check("digest: the D key's view button is there, in More after log (then audit and memory)", (await ev(`[...document.querySelectorAll(".tabs .nav-item[data-tab]")].map((b) => b.dataset.tab).join()`)) === "environment,fleet,signals,host,watch,network,backups,log,digest,audit,memory");
check("digest: five headline tiles; a count the agent could not read is 'unknown', never 0",
	(await ev(`[...document.querySelectorAll("#dg-tiles .stat .label")].map((l) => l.textContent).join()`)) === "incidents opened,incidents closed,serious,approvals waiting,due soon"
	&& (await ev(`[...document.querySelectorAll("#dg-tiles .stat .value")].map((v) => v.textContent).join()`)) === "2,1,unknown,1,2");
check("digest: one | SECTION block per section, in the agent's order, labels set as text",
	(await ev(`[...document.querySelectorAll("#dg-view > .dg-sec[data-key] > .section-label")].map((l) => l.textContent).join()`)) === "incidents,changes,waiting for you,guests,backups,capacity,coming up,unusual,runway,handled without you,decisions due"
	&& (await ev(`getComputedStyle(document.querySelector("#dg-view .dg-sec .section-label"), "::before").content`)) === '"|"');
check("digest: a line with markup stays text (no element made, no script ran); a section note is shown",
	(await ev(`document.querySelectorAll("#tab-digest img, #tab-digest b").length`)) === 0 && (await ev(`window.__xss === undefined`)) === true
	&& (await ev(`(document.querySelector("#tab-digest")?.textContent ?? "").includes("<img src=x")`)) === true && (await ev(`document.querySelector('.dg-sec[data-key="changes"] .dg-note')?.textContent ?? null`)) === "plans before 11 Dec 10:00 not kept");
// Task 6b (spec "Ambitions" 1, 7): the session's "start here" list on the live view, and the unusual departures with sparklines.
check("6b digest: the live view shows 'start here' (three, in the agent's order) before the sections",
	(await ev(`[...document.querySelectorAll("#dg-start li")].map((l) => l.textContent).join("|")`)) === "Plan p-mock000001 (vm_snapshot) waits for your Touch ID|Overdue (was due Thu 10 Dec): Choose the NAS model [d-mock0001]|Unusual: web-01 CPU: high, z 4.6, since 12 Dec 03:00 (6 h)"
	&& (await ev(`(() => { const a = document.querySelector("#dg-start"), b = document.querySelector('.dg-sec[data-key="incidents"]'); return !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING); })()`)) === true);
check("6b digest: the unusual block lists each departure (direction, z, 'at least' when the look-back cut it) with a drawn sparkline of its series",
	(await ev(`document.querySelectorAll("#dg-unusual tbody tr").length`)) === 2 && (await ev(`document.querySelectorAll("#dg-unusual tbody tr")[1].children[3].textContent`)) === "at least 10 Dec 09:00"
	&& (await ev(`document.querySelectorAll("#dg-unusual tbody tr")[1].children[1].textContent`)) === "↓ low" && (await ev(`document.querySelectorAll("#dg-unusual svg.spark path.spark-line").length`)) === 2
	&& (await ev(`window.__mock.metricsLog.some((q) => decodeURIComponent(q).includes("series=vm.00000011-0000-4000-8000-000000000011.cpu,hw.inlet"))`)) === true,
	await ev(`document.querySelector("#dg-unusual")?.textContent ?? "none"`));
check("6b digest: the live view's lines carry no marker (nothing to compare a live view with)", (await ev(`document.querySelectorAll("#dg-view .dg-mark").length`)) === 0);
await wait(600);
check("digest: the live view's capacity block has the window's temperatures with sparklines and the storage forecast table (a name with markup as text)",
	(await ev(`[...document.querySelectorAll("#dg-storage thead th")].map((t) => t.textContent).join()`)) === "repository,used,size,used %,allocated,growth a day,full in"
	&& (await ev(`document.querySelectorAll("#dg-storage tbody tr").length`)) === 2 && (await ev(`document.querySelectorAll("#dg-storage b").length`)) === 0
	&& (await ev(`[...document.querySelectorAll("#dg-storage tbody tr")[1].children].map((c) => c.textContent).slice(5).join("|")`)) === "unknown|not enough history"
	&& (await ev(`document.querySelectorAll("#dg-temps tbody tr").length`)) === 4 && (await ev(`document.querySelectorAll("#dg-temps svg.spark").length`)) === 4
	&& (await ev(`[...document.querySelectorAll("#dg-temps tbody tr")[1].children].map((c) => c.textContent).slice(4, 5).join()`)) === "no earlier data"
	&& (await ev(`document.querySelector("#dg-storage tbody tr").children[1].textContent`)) === "1,210.5 GiB",
	await ev(`document.querySelector("#dg-cap")?.textContent.slice(0, 300) ?? "no #dg-cap"`));
// Review Important 2: the sparklines ask for exactly the series /v1/capacity's temperatures come from (broker metrics-wire.ts TEMP:
// the controller is the iLO slot sensor hw.ctrl.slot); the mock answers only names it knows, and every one must come back drawn.
check("digest: the sparklines ask for hw.inlet, hw.cpu1, hw.cpu2 and hw.ctrl.slot (the controller row's own series), each drawn with points",
	// Review M7: the capacity block and the unusual block ask for metrics in parallel and BOTH name hw.inlet, so the check waits
	// for both and picks the capacity one by its own series (hw.cpu2), whichever lands last.
	(await (async () => { for (let i = 0; i < 40; i++) { if (await ev(`window.__mock.metricsLog.some((q) => q.includes("hw.cpu2")) && window.__mock.metricsLog.some((q) => /series=vm\./.test(q))`)) break; await wait(100); } return true; })())
	&& decodeURIComponent((await ev(`[...window.__mock.metricsLog].reverse().find((q) => q.includes("hw.cpu2")) ?? ""`)).match(/series=([^&]*)/)?.[1] ?? "") === "hw.inlet,hw.cpu1,hw.cpu2,hw.ctrl.slot"
	&& (await ev(`document.querySelectorAll("#dg-temps svg.spark path.spark-line").length`)) === 4, await ev(`[...window.__mock.metricsLog].slice(-3).join(" | ")`));
check("digest: the live view lists the latest stored daily and weekly digests below it",
	(await ev(`[...document.querySelectorAll("#dg-latest .dg-latest-row")].map((r) => r.querySelector(".hint").textContent).join("|")`)) === "day to 2026.12.12 09:00|week to Monday 2026.12.14");
const firstQ = await ev(`window.__mock.digestLog.at(-3) ?? ""`);
// Review minor 1/2: a repaint of the live view swaps the whole view once, built off-screen: no "reading capacity" placeholder.
await ev(`(() => { window.__dgSeen = []; window.__dgObs = new MutationObserver(() => { const t = document.querySelector("#tab-digest")?.textContent ?? ""; if (/reading capacity|loading/.test(t)) window.__dgSeen.push(t.slice(0, 40)); }); window.__dgObs.observe(document.querySelector("#tab-digest"), { childList: true, subtree: true, characterData: true }); return true; })()`);
await key("d"); await wait(1200);
const repaintQ = await ev(`[...window.__mock.digestLog].reverse().find((q) => q.includes("kind=since")) ?? ""`);
check("digest: a repaint keeps the window's start (since=<the start it opened with>), so the recorded look never shrinks the view",
	!/since=/.test(firstQ) && repaintQ.includes(`since=${encodeURIComponent("2026-12-11T09:00:00.000Z")}`) && (await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · since 2026.12.11 09:00", JSON.stringify([firstQ, repaintQ]));
check("digest: the live view repaints without a placeholder in between (no content jump), tables still there",
	(await ev(`(window.__dgObs.disconnect(), window.__dgSeen.length)`)) === 0 && (await ev(`document.querySelectorAll("#dg-storage tbody tr").length`)) === 2, await ev(`JSON.stringify(window.__dgSeen.slice(0, 3))`));
// Review minor 3: while the page is hidden the live view is not fetched, so no console look is recorded.
const nHidden = await ev(`window.__mock.digestLog.length`);
await ev(`(Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }), true)`); await key("d"); await wait(900);
check("digest: no live view (and so no recorded look) while the page is hidden", (await ev(`window.__mock.digestLog.length`)) === nHidden, await ev(`window.__mock.digestLog.slice(-2).join(" | ")`));
await ev(`(delete document.visibilityState, true)`);
await key("w"); await wait(600); await key("d"); await wait(900);
check("digest: leaving the tab and opening it again starts from the last look again (no since=)", !/since=/.test(await ev(`[...window.__mock.digestLog].reverse().find((q) => q.includes("kind=since")) ?? "since="`)));
const nCap = await ev(`window.__mock.capacityLog.length`);
await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="daily"]').click(), true`); await wait(900);
check("digest: 'daily' shows the latest stored daily with its model summary (as text) and the dropped count; the picker offers older ones",
	(await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · day to 2026.12.12 09:00" && (await ev(`document.querySelectorAll("#dg-summary li").length`)) === 2
	&& (await ev(`document.querySelector("#dg-dropped")?.textContent`)) === "1 summary line dropped: named a number the facts do not hold"
	&& (await ev(`[...document.querySelectorAll("#dg-pick option")].map((o) => o.textContent).join("|")`)) === "day to 2026.12.12 09:00|day to 2026.12.11 09:00"
	&& (await ev(`document.querySelector('.dg-sec[data-key="unusual"] .dg-mark')?.textContent ?? null`)) === "new", await ev(`document.querySelector("#dg-view")?.textContent.slice(0, 200) ?? "none"`));
// Task 6b (ambition 6): a stored digest's markers: new in the accent text colour, resolved struck through, shown once.
check("6b digest: markers on a stored digest's standing items only (none on runway, handled, changes, capacity): new tags in the accent text colour, a resolved line struck through",
	(await ev(`document.querySelectorAll("#dg-view .dg-mark-new").length`)) >= 3 && (await ev(`document.querySelectorAll('.dg-sec[data-key="runway"] .dg-mark, .dg-sec[data-key="handled"] .dg-mark, .dg-sec[data-key="changes"] .dg-mark, .dg-sec[data-key="capacity"] .dg-mark').length`)) === 0 && (await ev(`[...document.querySelectorAll('.dg-sec[data-key="waiting"] li.dg-line-resolved')].map((l) => l.textContent).join()`)) === "resolved Plan p-mock000000 (vm_start) waits for your Touch ID"
	&& (await ev(`getComputedStyle(document.querySelector("li.dg-line-resolved .dg-text")).textDecorationLine`)) === "line-through"
	&& (await ev(`getComputedStyle(document.querySelector(".dg-mark-new")).color`)) !== (await ev(`getComputedStyle(document.querySelector(".dg-mark:not(.dg-mark-new)")).color`)));
check("6b digest: runway and decisions are sections of their own lines; a daily has no trends", /full around Wed 3 Feb 2027/.test(await ev(`document.querySelector('.dg-sec[data-key="runway"]')?.textContent ?? ""`))
	&& /Hardware act-mode review/.test(await ev(`document.querySelector('.dg-sec[data-key="decisions"]')?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#dg-trends").length`)) === 0);
// Review Important 1: a stored digest draws ITS OWN capacity figures (1,100 GiB used then), never the live answer (1,210.5 GiB now).
check("digest: a stored daily draws the capacity figures stored with it, even though the live capacity answer differs, and never reads /v1/capacity",
	(await ev(`document.querySelector("#dg-storage tbody tr")?.children[1].textContent ?? null`)) === "1,100 GiB" && (await ev(`window.__mock.capacityLog.length`)) === nCap
	&& (await ev(`document.querySelectorAll("#dg-temps svg.spark").length`)) === 4, `${await ev(`document.querySelector("#dg-cap")?.textContent.slice(0, 200) ?? "none"`)} capacity reads ${await ev(`window.__mock.capacityLog.length`)} vs ${nCap}`);
const nStored = await ev(`window.__mock.digestLog.length`);
await key("d"); await wait(900);
check("digest: a stored digest is not fetched again on a repaint (its window never changes)", (await ev(`window.__mock.digestLog.length`)) === nStored && (await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · day to 2026.12.12 09:00");
await ev(`(() => { const s = document.querySelector("#dg-pick"); s.value = "2026-12-11"; s.dispatchEvent(new Event("change")); return true; })()`); await wait(900);
check("digest: picking an older daily loads it; one stored without figures says so instead of a table", (await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · day to 2026.12.11 09:00" && (await ev(`[...document.querySelectorAll("#dg-tiles .value")].map((v) => v.textContent).join()`)) === "0,0,0,0,1"
	&& /^capacity figures not stored with this digest/.test(await ev(`document.querySelector("#dg-cap")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#dg-storage").length`)) === 0);
await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="weekly"]').click(), true`); await wait(1200);
check("digest: 'weekly' is labelled 'week to Monday <date>' and has its stored storage table", (await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · week to Monday 2026.12.14" && (await ev(`document.querySelectorAll("#dg-storage tbody tr").length`)) === 2
	&& (await ev(`document.querySelector("#dg-storage tbody tr").children[1].textContent`)) === "1,100 GiB");
// Task 6b (ambition 4): the weekly's trends as small multiples: incidents, time to close, known-pattern share, then each VM.
check("6b digest: weekly trends draw as small multiples (one per series, 12 bars or gap ticks each, the newest week in the accent)",
	(await ev(`[...document.querySelectorAll("#dg-trends .dg-mult > .label")].map((l) => l.textContent).join("|")`)) === "incidents a week|mean time to close|known-pattern share|web-02 unplanned|db-01 unplanned"
	&& (await ev(`[...document.querySelectorAll("#dg-trends svg.dg-wks")].every((s) => s.querySelectorAll("rect.dg-wk, line.dg-wk-none").length === 12)`)) === true
	&& (await ev(`document.querySelectorAll("#dg-trends line.dg-wk-none").length`)) === 8 + 9 + 9 + 8 + 8 && (await ev(`document.querySelectorAll("#dg-trends rect.dg-wk-now").length`)) === 5
	&& (await ev(`getComputedStyle(document.querySelector("#dg-trends rect.dg-wk-now")).fill`)) !== (await ev(`getComputedStyle(document.querySelector("#dg-trends rect.dg-wk:not(.dg-wk-now)")).fill`)),
	await ev(`document.querySelector("#dg-trends")?.textContent ?? "none"`));
await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="since"]').click(), true`); await wait(1200);
await ev(`(window.__mock.digestVariant.v = "capoff", true)`); await key("d"); await wait(1200);
check("digest: with the live capacity view failing (metrics off) the block says so and the digest still shows", /^capacity tables unavailable: broker: metrics off/.test(await ev(`document.querySelector("#dg-cap")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#dg-view .dg-sec[data-key]").length`)) === 11);
await ev(`(window.__mock.digestVariant.v = "off", true)`); await key("d"); await wait(900);
check("digest: AGENT_DIGEST=off: the tab reads 'digest off'", /^digest off: AGENT_DIGEST=off/.test(await ev(`document.querySelector("#digest-off")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#dg-tiles").length`)) === 0);
await ev(`(window.__mock.digestVariant.v = "on", true)`);

// ---- Atlas phase 1 Task 1: the Atlas theme, the theme cycle and the global motion switch -----------------------------
// Theme: data-theme is atlas | light | dark; a fresh preference (no vmh-theme, or one that is not a theme) opens in atlas,
// whatever the system appearance; the button cycles atlas → light → dark → atlas and the choice survives a reload.
// Motion: html[data-motion] is "on" | "off" (vmh-motion; an old vmh-3d-motion=false migrates to off); "." toggles it;
// core.js reducedMotion() is the switch OR prefers-reduced-motion, and the 3D scene draws no particles under either.
const ATLAS_KEYS = ["vmh-theme", "vmh-motion", "vmh-3d-motion"];
const forget = (keys = ATLAS_KEYS) => ev(`(${JSON.stringify(keys)}.forEach((k) => localStorage.removeItem(k)), true)`);
const themeNow = () => ev(`document.documentElement.dataset.theme`);
await forget(); await go(`file://${MOCK}`, 2200);
check("theme: a fresh preference opens in atlas", (await themeNow()) === "atlas", await themeNow());
check("theme: atlas resolves the Atlas canvas and ink (#05141D, #EDF8FF)",
	(await ev(`(() => { const c = document.createElement("canvas").getContext("2d"), cs = getComputedStyle(document.body); c.fillStyle = cs.backgroundColor; const bg = c.fillStyle; c.fillStyle = cs.color; return bg + " " + c.fillStyle; })()`)) === "#05141d #edf8ff",
	await ev(`getComputedStyle(document.body).backgroundColor + " " + getComputedStyle(document.body).color`));
{
	const seen = [await themeNow()];
	await ev(`document.querySelector("#theme").click(), true`); seen.push(await themeNow());
	await go(`file://${MOCK}`, 2200); const afterReload = await themeNow();
	await ev(`document.querySelector("#theme").click(), true`); seen.push(await themeNow());
	await ev(`document.querySelector("#theme").click(), true`); seen.push(await themeNow());
	await go(`file://${MOCK}`, 2200); const afterReload2 = await themeNow();
	check("theme: the button cycles atlas → light → dark → atlas and the choice survives a reload",
		seen.join(">") === "atlas>light>dark>atlas" && afterReload === "light" && afterReload2 === "atlas", `${seen.join(">")} reload1=${afterReload} reload2=${afterReload2}`);
}
await ev(`(localStorage.setItem("vmh-theme", "light"), true)`); await go(`file://${MOCK}`, 2200);
check("theme: a stored light is honoured", (await themeNow()) === "light");
await ev(`(localStorage.setItem("vmh-theme", "constructor"), true)`); await go(`file://${MOCK}`, 2200);
check("theme: a stored value that is not a theme falls back to atlas", (await themeNow()) === "atlas");
// Motion switch.
const motionNow = () => ev(`document.documentElement.dataset.motion ?? "absent"`);
await forget(); await go(`file://${MOCK}#theme=atlas&tab=fleet`, 2200);
const m0 = await motionNow();
await key("."); const m1 = await motionNow(); const stored1 = await ev(`localStorage.getItem("vmh-motion")`);
const btnOff = await ev(`(() => { const b = document.querySelector(".top .btn"); return b ? getComputedStyle(b).transitionDuration : "no button"; })()`);
await key("."); const m2 = await motionNow(); const stored2 = await ev(`localStorage.getItem("vmh-motion")`);
const btnOn = await ev(`getComputedStyle(document.querySelector(".top .btn")).transitionDuration`);
check("motion: . sets data-motion=off and back, stored as vmh-motion", m0 === "on" && m1 === "off" && stored1 === "off" && m2 === "on" && stored2 === "on", `${m0} ${m1}/${stored1} ${m2}/${stored2}`);
check("motion: off stops the console's transitions (a button's transition computes to 0s), on restores them", /^0s(, 0s)*$/.test(btnOff) && !/^0s(, 0s)*$/.test(btnOn), `off=${btnOff} on=${btnOn}`);
await ev(`(document.querySelector("#fleet-q").focus(), true)`); await key(".");
check("motion: . typed in the fleet search is text, not the switch", (await motionNow()) === "on" && (await ev(`document.querySelector("#fleet-q").value`)) === ".");
await ev(`(document.querySelector("#fleet-q").value = "", document.querySelector("#fleet-q").dispatchEvent(new Event("input", { bubbles: true })), document.activeElement.blur(), true)`);
await ev(`(localStorage.removeItem("vmh-motion"), localStorage.setItem("vmh-3d-motion", "false"), true)`); await go(`file://${MOCK}`, 2200);
check("motion: an old vmh-3d-motion=false migrates to the global switch (off)", (await motionNow()) === "off" && (await ev(`localStorage.getItem("vmh-motion")`)) === "off");
// The 3D scene follows the global switch: on draws particles (the sensitivity of the checks below), off draws none, and the
// scene's own motion button drives the same switch.
const s3stats = async () => JSON.parse((await ev(`document.querySelector("#s3-stage")?.dataset.stats ?? "null"`)) ?? "null");
// (sim=1: the simulated activity, which makes the flows that carry particles, starts only on request since Atlas Task 3.)
await forget(); await go(`file://${MOCK}#theme=atlas&tab=3d&focus=1&sim=1`, 4500);
let s3 = await s3stats();
check("motion: with motion on the 3D scene draws particles (atlas)", !!s3 && s3.particles > 0 && (await ev(`window.__mock.reducedMotion()`)) === false, JSON.stringify(s3));
check("theme: the 3D palette reads every Atlas token (no colour fell back to muted)", (await ev(`document.querySelector("#s3-stage")?.dataset.paletteMiss ?? "unset"`)) === "", await ev(`document.querySelector("#s3-stage")?.dataset.paletteMiss ?? "unset"`));
await ev(`document.querySelector("#s3-motion").click(), true`); await wait(1500);
s3 = await s3stats();
check("motion: the 3D toolbar's motion button drives the global switch, and off draws no particles",
	(await motionNow()) === "off" && (await ev(`window.__mock.reducedMotion()`)) === true && s3?.particles === 0 && /off/.test(await ev(`document.querySelector("#s3-motion").textContent`)), JSON.stringify(s3));
await key("."); await wait(300);
check("motion: . turns it back on and the 3D button says so", (await motionNow()) === "on" && /motion · on/.test(await ev(`document.querySelector("#s3-motion").textContent`)));
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
await go(`file://${MOCK}#theme=atlas&tab=3d&focus=1`, 4500);
s3 = await s3stats();
check("motion: prefers-reduced-motion (Emulation.setEmulatedMedia) makes reducedMotion() true and the 3D scene draws no particles",
	(await ev(`window.__mock.reducedMotion()`)) === true && s3?.particles === 0 && /system/.test(await ev(`document.querySelector("#s3-motion").textContent`)), JSON.stringify(s3));
check("motion: prefers-reduced-motion also stops the console's transitions", /^0s(, 0s)*$/.test(await ev(`getComputedStyle(document.querySelector(".top .btn")).transitionDuration`)));
await send("Emulation.setEmulatedMedia", { features: [] });
{
	// atlas.css holds the spec's Atlas literals and nothing else: every other colour is a color-mix() of them (spec §8 and the
	// lead's ruling on open decision 3: live dots #86DDFF).
	// Fix round 1 (lead's ruling T1-b) adds the six categorical colours.
	const ALLOWED = ["#05141d", "#0a1b26", "#051019", "#75f5d2", "#ffcc73", "#ff918d", "#a8cfff", "#edf8ff", "#9eb8c7", "#213c4b", "#86ddff",
		"#f08a3c", "#a57cff", "#8fd14f", "#f05fa8", "#2fa8a0", "#9c8a2e"];
	const src = existsSync(join(DEV, "../web/atlas.css")) ? readFileSync(join(DEV, "../web/atlas.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "") : "";
	const lits = [...src.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0].toLowerCase());
	check("theme: atlas.css uses only the Atlas literals (all others are color-mix() of them) and no rgb()/hsl()",
		!!src && lits.length > 0 && lits.every((l) => ALLOWED.includes(l)) && !/\b(rgba?|hsla?)\(/.test(src), `${lits.filter((l) => !ALLOWED.includes(l)).join(",") || (src ? "ok" : "no atlas.css")}`);
}
{
	// Fix round 1 (lead's ruling T1-b): Atlas has a categorical palette (--cat-1..6) for chart series 3+ and the 3D flow kinds.
	// Computed here from the RESOLVED custom properties (a probe element's computed colour, painted on a 1x1 canvas and read
	// back as sRGB): every pair differs by CIEDE2000 ΔE ≥ 20, each differs from every role colour (mint selection, amber
	// attention, coral fault, blue comparison, live) by ΔE ≥ 15, and each holds ≥ 3:1 against the canvas and the surface.
	// Series 3-6 and the five flow kinds each take a distinct category; light and dark keep their mapping.
	const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
	const lab = (c) => { const [r, g, b] = c.map(lin); const X = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047, Y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b, Z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883;
		const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116); return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))]; };
	// CIEDE2000 (Sharma, Wu and Dalal 2005), kL = kC = kH = 1.
	const de2000 = (p, q) => { const [L1, a1, b1] = lab(p), [L2, a2, b2] = lab(q), rad = Math.PI / 180;
		const Cb = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2, G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
		const ap1 = (1 + G) * a1, ap2 = (1 + G) * a2, C1 = Math.hypot(ap1, b1), C2 = Math.hypot(ap2, b2);
		const hue = (x, y) => { if (x === 0 && y === 0) return 0; const h = Math.atan2(y, x) / rad; return h < 0 ? h + 360 : h; }, h1 = hue(ap1, b1), h2 = hue(ap2, b2);
		let dh = 0; if (C1 * C2 !== 0) { dh = h2 - h1; if (dh > 180) dh -= 360; else if (dh < -180) dh += 360; }
		const dL = L2 - L1, dC = C2 - C1, dH = 2 * Math.sqrt(C1 * C2) * Math.sin(dh * rad / 2), Lb = (L1 + L2) / 2, Cbp = (C1 + C2) / 2;
		let hb = h1 + h2; if (C1 * C2 !== 0) { if (Math.abs(h1 - h2) > 180) hb = hb < 360 ? hb + 360 : hb - 360; hb /= 2; }
		const T = 1 - 0.17 * Math.cos((hb - 30) * rad) + 0.24 * Math.cos(2 * hb * rad) + 0.32 * Math.cos((3 * hb + 6) * rad) - 0.2 * Math.cos((4 * hb - 63) * rad);
		const dT = 30 * Math.exp(-(((hb - 275) / 25) ** 2)), RC = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
		const SL = 1 + 0.015 * (Lb - 50) ** 2 / Math.sqrt(20 + (Lb - 50) ** 2), SC = 1 + 0.045 * Cbp, SH = 1 + 0.015 * Cbp * T, RT = -Math.sin(2 * dT * rad) * RC;
		return Math.sqrt((dL / SL) ** 2 + (dC / SC) ** 2 + (dH / SH) ** 2 + RT * (dC / SC) * (dH / SH)); };
	const wcag = (p, q) => { const L = (c) => { const [r, g, b] = c.map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; }; const x = L(p), y = L(q); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
	// In the page: each custom property's resolved colour as [r, g, b].
	const resolve = (names) => ev(`(() => { const k = document.createElement("canvas"); k.width = k.height = 1; const x = k.getContext("2d", { willReadFrequently: true }); const p = document.createElement("span"); document.body.append(p);
		const out = {}; for (const n of ${JSON.stringify(names)}) { p.style.color = "var(" + n + ")"; x.clearRect(0, 0, 1, 1); x.fillStyle = getComputedStyle(p).color; x.fillRect(0, 0, 1, 1); out[n] = [...x.getImageData(0, 0, 1, 1).data].slice(0, 3); }
		p.remove(); return out; })()`);
	const CAT = [1, 2, 3, 4, 5, 6].map((i) => `--cat-${i}`), ROLES = ["--accent", "--warning", "--error", "--data-3", "--live", "--data-1"], BGS = ["--canvas", "--surface"];
	const SERIES = ["--series-3", "--series-4", "--series-5", "--series-6"], FLOWS = ["--flow-control", "--flow-inventory", "--flow-backup", "--flow-patch", "--flow-egress"];
	await go(`file://${MOCK}#theme=atlas&tab=fleet`, 2200);
	const c = await resolve([...CAT, ...ROLES, ...BGS, ...SERIES, ...FLOWS]);
	const pairs = [], roleD = [], con = [];
	CAT.forEach((a, i) => CAT.slice(i + 1).forEach((b) => pairs.push([`${a}/${b}`, de2000(c[a], c[b])])));
	for (const a of CAT) for (const r of ROLES) roleD.push([`${a}/${r}`, de2000(c[a], c[r])]);
	for (const a of CAT) for (const g of BGS) con.push([`${a}/${g}`, wcag(c[a], c[g])]);
	const worst = (l) => l.reduce((m, x) => (x[1] < m[1] ? x : m), ["none", Infinity]);
	const fmt = (x) => `${x[0]} ${x[1].toFixed(1)}`;
	check(`atlas categories: every pair of --cat-1..6 differs by CIEDE2000 ΔE ≥ 20 (worst ${fmt(worst(pairs))})`, pairs.length === 15 && pairs.every((x) => x[1] >= 20));
	check(`atlas categories: each differs from mint, amber, coral, blue, live and ink by ΔE ≥ 15 (worst ${fmt(worst(roleD))}; ink added in final review E5)`, roleD.length === 36 && roleD.every((x) => x[1] >= 15));
	check(`atlas categories: each holds ≥ 3:1 against the canvas and the surface (worst ${fmt(worst(con))})`, con.length === 12 && con.every((x) => x[1] >= 3));
	const key = (n) => c[n].join(","), catKeys = CAT.map(key);
	check("atlas categories: chart series 3-6 and the five flow kinds each take a distinct category",
		SERIES.every((n) => catKeys.includes(key(n))) && new Set(SERIES.map(key)).size === 4 && FLOWS.every((n) => catKeys.includes(key(n))) && new Set(FLOWS.map(key)).size === 5,
		JSON.stringify(Object.fromEntries([...SERIES, ...FLOWS].map((n) => [n, key(n)]))));
	let same = true; const why = [];
	for (const t of ["dark", "light"]) {
		await go(`file://${MOCK}#theme=${t}&tab=fleet`, 2200);
		const d = await resolve(["--series-3", "--data-3", "--series-6", "--data-6", "--flow-control", "--data-4", "--flow-inventory", "--flow-egress", "--live"]);
		const eq = (a, b) => d[a].join() === d[b].join();
		if (!(eq("--series-3", "--data-3") && eq("--series-6", "--data-6") && eq("--flow-control", "--data-4") && eq("--flow-inventory", "--data-3") && eq("--flow-egress", "--live"))) { same = false; why.push(t); }
	}
	check("atlas categories: light and dark keep their mapping (series N = --data-N, flows as before, egress on --live)", same, why.join(","));
}
await forget();

// ---- Task 7: the Intersect house style, audited on computed styles ---------------------------------------------------
// Each rule is checked in all THREE themes (atlas since Atlas phase 1 Task 1, dark, light) over the views the owner looks at most (fleet table, inspector on its History and
// Overview tabs, approvals card (in the chat column of every view), host tab with metrics and Arc gaps, Watch feed,
// network map). Every view starts from a fresh navigation with an explicit theme, because earlier checks toggle it.
// STYLE_AUDIT installs window.__style in the page: small functions that return lists of offenders as short strings
// (never DOM objects: Runtime.evaluate returns by value).
const STYLE_AUDIT = String.raw`(() => {
	const shown = (e) => { const r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && !e.closest(".sr-only"); };
	const desc = (e) => (e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + (typeof e.className === "string" && e.className.trim() ? "." + e.className.trim().split(/\s+/).join(".") : "")).slice(0, 60);
	const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
	const els = () => [...document.querySelectorAll("body *")].filter((e) => !(e.closest("svg") && e.tagName.toLowerCase() !== "svg"));
	// Colours: computed values come as rgb()/rgba() or, after color-mix(), as color(srgb r g b / a) with 0..1 channels, or
	// (a color-mix in oklab, the status text colours) as oklab(). Any syntax the two patterns miss is painted on a 1x1 canvas
	// and read back as sRGB, so no colour is ever skipped (fix wave: an unparsed colour used to drop out of the audit).
	const px = document.createElement("canvas"); px.width = px.height = 1; const pc = px.getContext("2d", { willReadFrequently: true });
	const parse = (s) => { let m = s.match(/^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/); if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
		m = s.match(/^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.]+))?\)$/); if (m) return [m[1] * 255, m[2] * 255, m[3] * 255, m[4] === undefined ? 1 : +m[4]];
		if (!s || !CSS.supports("color", s)) return null;
		pc.clearRect(0, 0, 1, 1); pc.fillStyle = s; pc.fillRect(0, 0, 1, 1); const d = pc.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
	const over = (top, base) => { const a = top[3]; return [top[0] * a + base[0] * (1 - a), top[1] * a + base[1] * (1 - a), top[2] * a + base[2] * (1 - a), 1]; };
	const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
	const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
	// The background behind an element: its own and its ancestors' background colours, composited from the root down.
	const bgOf = (e) => { const chain = []; for (let n = e; n; n = n.parentElement) chain.unshift(n); let c = [255, 255, 255, 1];
		for (const n of chain) { const b = parse(getComputedStyle(n).backgroundColor); if (b && b[3] > 0) c = over(b, c); } return c; };
	const opacity = (e) => { let o = 1; for (let n = e; n; n = n.parentElement) o *= Number(getComputedStyle(n).opacity); return o; };
	// The accent as a computed background would read: --accent normalised to #rrggbb by a canvas, then written as rgb().
	const accentRgb = (() => { const v = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(); const cv = document.createElement("canvas").getContext("2d"); cv.fillStyle = v; const h = cv.fillStyle; return "rgb(" + [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)).join(", ") + ")"; })();
	window.__style = {
		shadows: () => els().filter((e) => getComputedStyle(e).boxShadow !== "none").map(desc),
		weights: () => els().filter((e) => ownText(e) && shown(e) && Number(getComputedStyle(e).fontWeight) > 500).map((e) => desc(e) + " " + getComputedStyle(e).fontWeight),
		mono: () => [...document.querySelectorAll("th, button, .label")].filter((e) => shown(e) && !/^"?JetBrains Mono/.test(getComputedStyle(e).fontFamily)).map((e) => desc(e) + " " + getComputedStyle(e).fontFamily.slice(0, 20)),
		// R3: buttons and button-like controls only (selection, emphasis marks and the highlighted series are allowed).
		accent: () => [...document.querySelectorAll("button, a.btn, .btn, [role=button], [role=tab], .seg-opt, summary, input[type=submit], input[type=button]")].filter((e) => shown(e) && getComputedStyle(e).backgroundColor === accentRgb).map(desc),
		tabular: () => [...document.querySelectorAll(".fleet-table td, .table td, .num, td.n, .value, .v, .countdown, .updated, .meta-row dd, .mini .kv span, .stat .value")].filter((e) => shown(e) && !/tabular-nums/.test(getComputedStyle(e).fontVariantNumeric)).map(desc),
		contrast: () => els().filter((e) => ownText(e) && shown(e) && !e.closest("button[disabled], input[disabled], .btn[disabled], [aria-disabled=true]")).map((e) => {
			const cs = getComputedStyle(e), fg = parse(cs.color); if (!fg) return desc(e) + " unparsed colour " + cs.color; const bg = bgOf(e); const f = over([fg[0], fg[1], fg[2], fg[3] * opacity(e)], bg); const r = ratio(f, bg);
			return r < 4.5 ? desc(e) + " '" + [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim().slice(0, 24) + "' " + r.toFixed(2) : null; }).filter(Boolean),
		// Coloured status words (owner's request 2026-12-12): how many shown text elements compute to each status text colour
		// (--success-text …, resolved by a probe in this theme), and the resolved colours themselves. The contrast audit above
		// covers these same elements; this proves they are there to be covered.
		coloured: () => { const out = {}; for (const k of ["success", "warning", "error", "info"]) {
			const p = document.createElement("span"); p.style.color = "var(--" + k + "-text)"; document.body.append(p); const want = getComputedStyle(p).color;
			p.style.color = "var(--" + k + ")"; const raw = getComputedStyle(p).color; p.remove();
			out[k] = { n: els().filter((e) => ownText(e) && shown(e) && getComputedStyle(e).color === want).length, text: parse(want)?.slice(0, 3).map(Math.round).join(","), raw: parse(raw)?.slice(0, 3).map(Math.round).join(",") }; }
			return out; },
	};
	return true;
})()`;
// Atlas Task 15: four more views, each opened by an action after the navigation (a click; the third element is evaluated in the
// page): the reviews tray open, the Agent dock on the "rich" fixture conversation (every construct, the hostile entry, a long code
// block, a tool card and its result opened, so the highlighted spans are on show), the command palette open, the Agent dock on the
// "charts" conversation (its chart frames drawn, the fallback shown), the More menu open (back on ops, so later sections do not
// inherit another conversation from storage).
const T15_RICH_OPEN = `(() => { for (const d of document.querySelectorAll("#transcript details")) d.open = true; document.querySelector('#transcript [data-id="4"]')?.scrollIntoView({ block: "start" }); return true; })()`;
const STYLE_VIEWS = [["fleet", "tab=fleet"], ["inspector-history", "tab=fleet&vm=web-01&itab=history"], ["inspector-overview", "tab=fleet&vm=db-01&itab=overview"], ["host", "tab=host"], ["watch", "tab=watch"], ["report", "tab=watch&report=r-mio0a1b20"], ["digest", "tab=digest"], ["network", "tab=network"], ["audit", "tab=audit"], ["memory", "tab=memory"],
	["tray-open", "tab=fleet&dock=agent", `(document.querySelector("#reviews-btn").click(), true)`],
	["agent-rich", "tab=fleet&dock=agent&conv=rich", T15_RICH_OPEN],
	["palette-open", "tab=fleet&dock=agent", `(document.querySelector("#palette-btn").click(), true)`],
	// Fix round 1 (ruling T15-c a): the tool card and its result CLOSED (their summary lines), and the compaction card closed.
	["agent-rich-closed", "tab=fleet&dock=agent&conv=rich", `(document.querySelector('#transcript [data-id="4"] details.call')?.scrollIntoView({ block: "center" }), true)`],
	["agent-ops-closed", "tab=fleet&dock=agent&conv=ops", `(document.querySelector("#transcript .msg.compaction")?.scrollIntoView({ block: "center" }), true)`],
	["agent-charts", "tab=fleet&dock=agent&conv=charts", `(async () => { for (const id of [2, 3, 4]) { document.querySelector('#transcript [data-id="' + id + '"]')?.scrollIntoView({ block: "center" }); await new Promise((r) => setTimeout(r, 600)); } return true; })()`],
	["more-open", "tab=fleet&dock=agent&conv=ops", `(document.querySelector("#more-btn").click(), true)`],
	// Final review D3 (A11Y-11): a context chip on show (web-03 ticked, "ask the agent"), so its × is in the contrast audit; the
	// chip is removed again after the audit (below), so later sections start with an empty context.
	["ctx-chip", "tab=fleet&dock=agent&conv=ops", `(document.querySelector('tr.vrow[data-vm="web-03"] input').click(), [...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent)).click(), true)`]];
const STYLE_RULES = ["shadows", "weights", "mono", "accent", "tabular", "contrast"];
const styleFound = Object.fromEntries(STYLE_RULES.map((r) => [r, []]));
let atlasInk2 = ""; // atlas: "success = ink-2, info = ink-2, warning differs, error differs" as four booleans
const colouredSeen = { atlas: {}, dark: {}, light: {} };
for (const theme of ["atlas", "dark", "light"]) for (const [view, q, act] of STYLE_VIEWS) {
	await go(`file://${MOCK}#theme=${theme}&${q}`, 2600);
	if (act) { await ev(act); await wait(700); }
	// (Task 15: the new views as screenshots for the review, scratch only: the hook refuses an unreviewed image.)
	if (act && process.env.UI_SHOT_DIR) { (await import("node:fs")).mkdirSync(process.env.UI_SHOT_DIR, { recursive: true }); const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(process.env.UI_SHOT_DIR, `t15-style-${view}-${theme}.png`), Buffer.from(r.result.data, "base64")); }
	await ev(STYLE_AUDIT);
	for (const r of STYLE_RULES) {
		const list = await ev(`window.__style.${r}()`);
		// R3: at most ONE accent-filled button per view; every other rule allows none.
		const bad = r === "accent" ? (list.length > 1 ? list : []) : list;
		for (const x of bad) styleFound[r].push(`${view}/${theme}: ${x}`);
	}
	const col = await ev(`window.__style.coloured()`);
	// Atlas: do success and info compute to exactly --ink-2's colour (and warning, error to something else)?
	if (theme === "atlas" && !atlasInk2) atlasInk2 = await ev(`(() => { const c = (v) => { const p = document.createElement("span"); p.style.color = "var(--" + v + ")"; document.body.append(p); const x = getComputedStyle(p).color; p.remove(); return x; }; const i = c("ink-2"); return [c("success") === i, c("info") === i, c("warning") !== i, c("error") !== i].join(); })()`);
	for (const k of Object.keys(col)) { const t = (colouredSeen[theme][k] ??= { n: 0, text: col[k].text, raw: col[k].raw }); t.n += col[k].n; }
	if (view === "fleet") { // focus states: a focused input must not grow a shadow either
		for (const sel of ["#fleet-q", "#prompt"]) { await ev(`(document.querySelector("${sel}").focus(), true)`); await wait(150); for (const x of await ev(`window.__style.shadows()`)) styleFound.shadows.push(`${view}/${theme} (${sel} focused): ${x}`); }
		await ev(`(document.activeElement.blur(), true)`);
	}
	if (view === "ctx-chip") { await ev(`(async () => { for (const b of [...document.querySelectorAll("#composer-ctx .ctx-x")]) { b.click(); await new Promise((r) => setTimeout(r, 50)); } return true; })()`); await wait(400); }
}
// Incident reports Task 6: the report view at 1440 x 900 in both themes (panel in focus mode), for the task report when
// UI_SHOT_DIR is set. Scratch only: a new image is refused by the pre-commit hook until the owner reviews it.
if (process.env.UI_SHOT_DIR) {
	const { writeFileSync, mkdirSync } = await import("node:fs");
	mkdirSync(process.env.UI_SHOT_DIR, { recursive: true });
	for (const theme of ["dark", "light"]) {
		await go(`file://${MOCK}#theme=${theme}&tab=watch&focus=1&report=r-mio0a1b20`, 2600);
		const r = await send("Page.captureScreenshot", { format: "png" });
		writeFileSync(join(process.env.UI_SHOT_DIR, `report-${theme}.png`), Buffer.from(r.result.data, "base64"));
	}
	// Roadmap 2.2 (host_bios, Task 5): the experiment cards in both themes: a running watch, a finished backed-out run and a
	// finished kept run (each card clipped to itself; scrolled to its top first).
	for (const theme of ["dark", "light"]) {
		await go(`file://${MOCK}#theme=${theme}&tab=host`, 3600);
		for (const [name, sel] of [["running-watch", "#bx-run"], ["backed-out", "#bx-0"], ["kept", "#bx-1"]]) {
			await ev(`(document.querySelector("${sel}").scrollIntoView({ block: "start" }), true)`); await wait(300);
			const bx = await ev(`(() => { const r = document.querySelector("${sel}").getBoundingClientRect(); return { x: r.x, y: Math.max(0, r.y), w: r.width, h: Math.min(r.height, innerHeight - Math.max(0, r.y)) }; })()`);
			const r = await send("Page.captureScreenshot", { format: "png", clip: { x: bx.x, y: bx.y, width: bx.w, height: bx.h, scale: 1 } });
			writeFileSync(join(process.env.UI_SHOT_DIR, `bios-${name}-${theme}.png`), Buffer.from(r.result.data, "base64"));
		}
	}
	// Roadmap 3.3 (Task 4): the Memory tab (panel in focus mode) and a report's memory citations, both themes.
	for (const theme of ["dark", "light"]) {
		await go(`file://${MOCK}#theme=${theme}&tab=memory&focus=1`, 2600);
		const r = await send("Page.captureScreenshot", { format: "png" });
		writeFileSync(join(process.env.UI_SHOT_DIR, `memory-${theme}.png`), Buffer.from(r.result.data, "base64"));
	}
	// Roadmap 3.2 (Task 4): the Audit tab (panel in focus mode) and the approval card with its broker-window link, both themes.
	for (const theme of ["dark", "light"]) {
		await go(`file://${MOCK}#theme=${theme}&tab=audit&focus=1`, 2600);
		const r = await send("Page.captureScreenshot", { format: "png" });
		writeFileSync(join(process.env.UI_SHOT_DIR, `audit-${theme}.png`), Buffer.from(r.result.data, "base64"));
		await go(`file://${MOCK}#theme=${theme}&tab=fleet`, 2600);
		await ev(`(document.querySelector("#reviews-tray").hidden && document.querySelector("#reviews-btn").click(), true)`); await wait(200); // Atlas Task 5: the card lives in the tray
		const bx = await ev(`(() => { const e = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); e.scrollIntoView({ block: "start" }); const r = e.getBoundingClientRect(); return { x: r.x, y: Math.max(0, r.y), w: r.width, h: Math.min(r.height, innerHeight - Math.max(0, r.y)) }; })()`);
		const c = await send("Page.captureScreenshot", { format: "png", clip: { x: bx.x, y: bx.y, width: bx.w, height: bx.h, scale: 1 } });
		writeFileSync(join(process.env.UI_SHOT_DIR, `approval-card-${theme}.png`), Buffer.from(c.result.data, "base64"));
	}
	// Digest Task 5: the Digest tab (live view) in both themes, panel in focus mode. Task 6b: the stored daily and weekly too,
	// each at its top and scrolled to the ambitions' sections (daily: unusual and runway; weekly: the trends small multiples).
	const shot = async (name) => { const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(process.env.UI_SHOT_DIR, name), Buffer.from(r.result.data, "base64")); };
	const scrollTo = (sel) => ev(`(() => { document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: "start" }); return true; })()`);
	for (const theme of ["dark", "light"]) {
		await go(`file://${MOCK}#theme=${theme}&tab=digest&focus=1`, 3200);
		await shot(`digest-${theme}.png`);
		await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="daily"]').click(), true`); await wait(1200);
		await shot(`digest-daily-${theme}.png`);
		await scrollTo('.dg-sec[data-key="unusual"]'); await wait(300);
		await shot(`digest-daily-ambitions-${theme}.png`);
		await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="weekly"]').click(), true`); await wait(1400);
		await shot(`digest-weekly-${theme}.png`);
		await scrollTo('.dg-sec[data-key="handled"]'); await wait(300);
		await shot(`digest-weekly-trends-${theme}.png`);
	}
}
const uniq = (a) => [...new Set(a)];
// UI_STYLE_ALL=1 prints every offender (one line each) instead of the first twelve.
const styleCheck = (name, r) => { if (process.env.UI_STYLE_ALL) for (const x of uniq(styleFound[r])) console.log(`  ${r}: ${x}`); check(name, styleFound[r].length === 0, uniq(styleFound[r]).slice(0, 12).join(" | ") + (uniq(styleFound[r]).length > 12 ? ` … (${uniq(styleFound[r]).length})` : "")) };
styleCheck("style: no box-shadow on any element of the console chrome", "shadows");
styleCheck("style: no element with font-weight above 500", "weights");
styleCheck("style: every th, button and .label computes to JetBrains Mono", "mono");
styleCheck("style: at most one element per view has the accent background", "accent");
styleCheck("style: numeric cells use tabular-nums", "tabular");
styleCheck("style: all three themes (atlas, dark, light): every text element meets 4.5:1 against its background", "contrast");
// The coloured status words are really there in every theme (so the contrast audit above covers them), dark and atlas use the
// status tokens as they are, and light uses a colour of its own (the token mixed toward ink). In atlas success and info have
// no colour of their own (--ink-2; the lead's ruling on open decision 3): the glyph and the word carry the state, so only the
// warning (amber) and error (coral) words are required there, and success and info must equal --ink-2.
check("style: dark and light show success, warning and error words in their status text colour, atlas its warning and error words (covered by the contrast audit)",
	["dark", "light"].every((t) => ["success", "warning", "error"].every((k) => (colouredSeen[t][k]?.n ?? 0) > 0)) && ["warning", "error"].every((k) => (colouredSeen.atlas[k]?.n ?? 0) > 0), JSON.stringify(colouredSeen));
check("style: status text colours are the tokens in dark and atlas and darker mixes of them in light",
	["success", "warning", "error", "info"].every((k) => colouredSeen.dark[k]?.text === colouredSeen.dark[k]?.raw && colouredSeen.atlas[k]?.text === colouredSeen.atlas[k]?.raw && colouredSeen.light[k]?.text !== colouredSeen.light[k]?.raw), JSON.stringify(colouredSeen));
check("style: atlas gives success and info no colour of their own (both are --ink-2) and warning and error differ from it",
	atlasInk2 === "true,true,true,true", `success=ink-2, info=ink-2, warning differs, error differs: ${atlasInk2}`);
{
	// Colours in the console's scripts come from the tokens at run time (getComputedStyle), never from literals. The
	// patterns: a quoted or spaced "#" followed by 3, 4, 6 or 8 hex digits and a word end (so "#fleet-q" and other id
	// selectors pass), rgb()/rgba()/hsl() with a number inside (a regex that PARSES rgba( text passes), and three.js
	// 0xRRGGBB numbers. vendor/ (three.js) is not ours and is not scanned.
	const hits = [];
	for (const f of readdirSync(join(DEV, "../web")).filter((n) => n.endsWith(".js"))) {
		readFileSync(join(DEV, "../web", f), "utf8").split("\n").forEach((line, i) => {
			if (/["'`\s(,:]#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![\w-])/i.test(line) || /\b(?:rgba?|hsla?)\(\s*[\d.]/i.test(line) || /\b0x[0-9a-f]{6}\b/i.test(line)) hits.push(`${f}:${i + 1}`);
		});
	}
	check("style: no hex or rgb literal colours left in web/*.js", hits.length === 0, hits.join(", "));
}

// ---- Atlas phase 1 Task 3: the header's views and More menu, the account menu, the Environment view and keyboard parity ------
// VIEWS and KEYMAP (web/shell.js) are module-scoped in the bundle, so this test keeps its own literal of both and a source check
// fails when shell.js handles a key that this literal does not list (a key added without its parity check). body[data-tab] is
// the view on show; body[data-band] the scene band ("shown" | "collapsed" | "full").
const T3_VIEWS = [["environment", "e", false], ["fleet", "f", false], ["signals", "s", false], ["host", "h", false], ["watch", "w", false],
	["network", "n", true], ["backups", "b", true], ["log", "l", true], ["digest", "d", true], ["audit", "a", true], ["memory", "m", true]];
const T3_KEYS = ["e", "f", "s", "h", "w", "n", "b", "l", "d", "a", "m", "z", "c", "i", "v", ".", "/", "j", "k", "ArrowDown", "ArrowUp", "Home", "End", "Enter", "x", " ",
	"[", "]", "1", "2", "3", "4", "5", "6", "7", "8", "Escape"];
const viewNow = () => ev(`document.body.dataset.tab ?? null`);
const bandNow = () => ev(`document.body.dataset.band ?? null`);
const t3stats = () => ev(`document.querySelector("#s3-stage")?.dataset.stats ?? null`);
// A key with modifiers (CDP: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift); `text` only when the key would type something.
async function keyMod(k, modifiers, text) {
	const [code] = KEYS[k] ?? [k.toUpperCase().charCodeAt(0)];
	await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, windowsVirtualKeyCode: code, modifiers, text });
	await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, windowsVirtualKeyCode: code, modifiers });
	await wait(150);
}
// A section that throws (an element the console does not have yet) records one failure and lets the next section run.
async function t3section(name, fn) { try { await fn(); } catch (e) { check(`${name}: aborted`, false, String(e?.message ?? e).slice(0, 200)); } }
const blur = () => ev(`(document.activeElement?.blur(), true)`);
await t3section("views and menus", async () => {
await go(`file://${MOCK}#theme=dark&tab=environment&dock=agent`, 4500);
{
	const bad = [];
	for (const [id, k, more] of T3_VIEWS) {
		await key(id === "host" ? "f" : "h"); await wait(200); // start from another view
		if (more) { await ev(`document.querySelector("#more-btn").click(), true`); await wait(100); }
		await ev(`document.querySelector('.tabs.views [data-tab="${id}"]').click(), true`); await wait(300);
		const byClick = await viewNow(), menuShut = await ev(`document.querySelector("#more-menu")?.hidden ?? null`);
		await key(id === "host" ? "f" : "h"); await wait(200); await blur();
		await key(k); await wait(300);
		const byKey = await viewNow();
		if (byClick !== id || byKey !== id || menuShut !== true) bad.push(`${id}: click ${byClick}, key ${byKey}, menu shut ${menuShut}`);
	}
	check("views: every primary view and every More item opens by click and by its key, and body[data-tab] says which", bad.length === 0, bad.join(" | ") || "11 views");
	const primary = await ev(`[...document.querySelectorAll(".tabs.views > .nav-item[data-tab]")].map((b) => b.dataset.tab).join()`);
	const inMore = await ev(`[...document.querySelectorAll("#more-menu [data-tab]")].map((b) => b.dataset.tab + ":" + (b.querySelector(".kbd")?.textContent ?? "")).join()`);
	check("views: the header lists Environment, Fleet, Signals, Host, Watch; More holds Network, Backups, Log, Digest, Audit, Memory with their key hints",
		primary === "environment,fleet,signals,host,watch" && inMore === "network:[N],backups:[B],log:[L],digest:[D],audit:[A],memory:[M]", `${primary} · ${inMore}`);
	const badKey = [];
	for (const [id, k, more] of T3_VIEWS.filter((v) => v[2])) {
		await key("h"); await wait(150); await blur(); await key(k); await wait(250);
		const st = { view: await viewNow(), menu: await ev(`document.querySelector("#more-menu")?.hidden ?? null`), exp: await ev(`document.querySelector("#more-btn")?.getAttribute("aria-expanded") ?? null`), on: await ev(`document.querySelector("#more-btn")?.classList.contains("active") ?? null`) };
		if (st.view !== id || st.menu !== true || st.exp !== "false" || st.on !== true) badKey.push(`${id} ${JSON.stringify(st)}`);
	}
	check("views: More items open directly by key without opening the menu", badKey.length === 0, badKey.join(" | ") || "6 items");
	check("views: Signals is a placeholder that says when it arrives", (await ev(`/Signals arrives in a later phase/.test(document.querySelector("#tab-signals")?.textContent ?? "")`)) === true);
	// Menus are disclosure buttons: aria-expanded, Esc closes and gives focus back to the button (and never clears the selection).
	await key("e"); await wait(300);
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(300);
	const menus = [];
	for (const [btn, menu] of [["more-btn", "more-menu"], ["account-btn", "account-menu"]]) {
		await ev(`(document.querySelector("#${btn}").focus(), document.querySelector("#${btn}").click(), true)`); await wait(150);
		const open = { exp: await ev(`document.querySelector("#${btn}").getAttribute("aria-expanded")`), shown: await ev(`!document.querySelector("#${menu}").hidden`), inside: await ev(`!!document.activeElement?.closest("#${menu}")`) };
		await key("Escape"); await wait(150);
		const shut = { exp: await ev(`document.querySelector("#${btn}").getAttribute("aria-expanded")`), hidden: await ev(`document.querySelector("#${menu}").hidden`), focus: await ev(`document.activeElement?.id ?? null`) };
		menus.push({ btn, open, shut });
	}
	check("menus: More and the account menu are disclosure buttons (aria-expanded); Esc closes them, focus returns to the button and the selection stays",
		menus.every((m) => m.open.exp === "true" && m.open.shown && m.open.inside && m.shut.exp === "false" && m.shut.hidden && m.shut.focus === m.btn) && (await inspTitle()) === "db-01", JSON.stringify(menus) + ` · ${await inspTitle()}`);
	await ev(`(document.querySelector("#account-btn").click(), true)`); await wait(100);
	check("account menu: Passkeys, density (compact | default) and Sign out", (await ev(`(() => { const m = document.querySelector("#account-menu"); return !!m.querySelector("a.acct-passkeys") && m.querySelectorAll('.seg-opt[data-density]').length === 2 && !!m.querySelector("#logout"); })()`)) === true);
	await ev(`(document.querySelector("#account-btn").click(), true)`); await wait(100);
}
});
await t3section("stored view", async () => {
// The stored view: an old "3d" opens Environment; no stored view (a fresh preference) opens Environment too. No hash, so the
// mock-up's scripted view writes nothing and the console reads the stored value itself.
await ev(`(localStorage.setItem("vmh-tab", "3d"), true)`); await go(`file://${MOCK}?t3=stored`, 3000);
const from3d = await viewNow();
await ev(`(localStorage.removeItem("vmh-tab"), true)`); await go(`file://${MOCK}?t3=fresh`, 3000);
check("views: a stored vmh-tab of 3d opens Environment; a fresh preference opens Environment", from3d === "environment" && (await viewNow()) === "environment", `3d → ${from3d}, fresh → ${await viewNow()}`);
});
await t3section("environment at 1440 x 920", async () => {
await t3section("the band's legend", async () => {
	// (The header's room for the status chips at 1440 px is Atlas Task 4's: "chips: header room at 1440 px (ruling T3-a)" below.)
	// The band's legend starts closed (open, it covered half the scene and took the clicks meant for the blocks under it); at full
	// height it is open, as the old 3D tab's was, and each size remembers its own choice.
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	const inBand = { hidden: await ev(`document.querySelector("#s3-legend").hidden`), pressed: await ev(`document.querySelector("#s3-legend-btn").getAttribute("aria-pressed")`) };
	await ev(`document.querySelector("#s3-full").click(), true`); await wait(500);
	const atFull = { hidden: await ev(`document.querySelector("#s3-legend").hidden`), pressed: await ev(`document.querySelector("#s3-legend-btn").getAttribute("aria-pressed")`) };
	await ev(`document.querySelector("#s3-full").click(), true`); await wait(300);
	check("environment: the legend is closed in the band and open at full height", inBand.hidden === true && inBand.pressed === "false" && atFull.hidden === false && atFull.pressed === "true", JSON.stringify({ inBand, atFull }));
});
// Environment at the size the spec names: the scene band above, and at least eight fleet rows wholly visible below it.
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
{
	const lay = await ev(`(() => { const b = document.querySelector("#tab-3d").getBoundingClientRect(), sc = document.querySelector("#fleet-scroll").getBoundingClientRect(), head = document.querySelector("#fleet-scroll thead").getBoundingClientRect();
		const rows = [...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.getBoundingClientRect()).filter((r) => r.top >= Math.max(sc.top, head.bottom) - 0.5 && r.bottom <= sc.bottom + 0.5 && r.height > 0);
		return { band: [Math.round(b.top), Math.round(b.bottom)], scroll: [Math.round(sc.top), Math.round(sc.bottom)], rows: rows.length, below: rows.every((r) => r.top >= b.bottom), canvas: !!document.querySelector("#s3-stage canvas") }; })()`);
	check("environment: at 1440 x 920 at least eight fleet rows are fully visible below the scene band", lay.rows >= 8 && lay.below && lay.band[1] - lay.band[0] >= 200 && lay.canvas && (await bandNow()) === "shown", JSON.stringify(lay));
	if (process.env.UI_SHOT_DIR) { const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(process.env.UI_SHOT_DIR, "t3-environment-1440x920.png"), Buffer.from(r.result.data, "base64")); }
}
});
await send("Emulation.clearDeviceMetricsOverride"); await wait(300);
await t3section("environment band and selection", async () => {
// (Fix round 1: sim=1, so the scene is drawing frames (particles fly) and polling before V; the check then proves both stop.)
await go(`file://${MOCK}#theme=dark&tab=environment&dock=agent&sim=1`, 4500);
await blur();
{
	const vmStats = () => ev(`window.__mock.apiCount("/api/view/vm-stats")`);
	// Before: frames are being drawn (the stats line changes within 1.5 s) and the scene polls vm-stats (one 10 s tick at least).
	const b0 = await t3stats(); const c0 = await vmStats(); await wait(12_000); const b1 = await t3stats(); const c1 = await vmStats();
	await key("v"); await wait(1500);
	const hidden = { band: await bandNow(), shown: await paneShown("tab-3d"), fleet: await paneShown("fleet-scroll") };
	const s1 = await t3stats(); const c2 = await vmStats(); await wait(3000); const s2 = await t3stats(); await wait(9500); const c3 = await vmStats();
	await key("v"); await wait(2500);
	const s3a = await t3stats();
	const got = { hidden, drawingBefore: b0 !== b1, polledBefore: c1 - c0, same: s1 === s2, polledCollapsed: c3 - c2, after: await bandNow(), moved: s3a !== s2 };
	check("environment: V collapses the band (the scene stops: no frame drawn for 3 s, stats unchanged) and V shows it again",
		hidden.band === "collapsed" && hidden.shown === false && hidden.fleet === true && got.drawingBefore && s1 !== null && s1 === s2 && (await bandNow()) === "shown" && (await paneShown("tab-3d")) === true && s3a !== s2,
		JSON.stringify(got));
	check("environment: while the band is collapsed the scene asks for no vm-stats (it polled before V)", got.polledBefore > 0 && got.polledCollapsed === 0, JSON.stringify(got));
	await ev(`document.querySelector("#s3-full").click(), true`); await wait(600);
	const full = { band: await bandNow(), fleet: await paneShown("fleet-scroll"), pressed: await ev(`document.querySelector("#s3-full").getAttribute("aria-pressed")`) };
	await ev(`document.querySelector("#s3-full").click(), true`); await wait(600);
	check("environment: the scene's 'full height' button gives it the whole workspace (the fleet steps aside) and gives the fleet back",
		full.band === "full" && full.fleet === false && full.pressed === "true" && (await bandNow()) === "shown" && (await paneShown("fleet-scroll")) === true, JSON.stringify(full));
	// Selecting a row selects the same guest in the scene: its label button is pressed, no other is.
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(600);
	const pressed = await ev(`[...document.querySelectorAll(".s3-lbl.vm[aria-pressed='true']")].map((b) => b.querySelector(".n")?.textContent).join()`);
	const notPressed = await ev(`[...document.querySelectorAll(".s3-lbl.vm")].filter((b) => b.getAttribute("aria-pressed") === "false").length`);
	check("environment: selecting a row selects the same VM in the scene (its button aria-pressed)", pressed === "db-01" && notPressed >= 28 && (await ev(`document.querySelector("#s3-card").hidden`)) === true, `${pressed} · ${notPressed} not pressed`);
	await key("Escape"); await wait(200);
}
});
await t3section("environment band handle", async () => {
	// Fix round 1 (ruling T3-b, spec §4.2: the band is resizable): a separator under the band, dragged or moved by keys, remembered
	// in vmh-env-band-h; a double-click resets the default (36 % of the workspace's height, 200-480 px). The hash resets it (bh=).
	await go(`file://${MOCK}#theme=dark&tab=environment&dock=agent`, 4500);
	const bandH = () => ev(`Math.round(document.querySelector("#tab-3d").getBoundingClientRect().height)`);
	const def = await ev(`Math.round(Math.min(480, Math.max(200, (innerHeight - 56) * 0.36)))`);
	const h0 = await bandH();
	const hp = await ev(`(() => { const r = document.querySelector("#env-handle")?.getBoundingClientRect(); return r && r.width > 0 ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`);
	if (hp) {
		await send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp[0], y: hp[1], button: "left", clickCount: 1 });
		for (let d = 20; d <= 100; d += 20) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hp[0], y: hp[1] + d, button: "left", buttons: 1 });
		await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp[0], y: hp[1] + 100, button: "left", clickCount: 1 }); await wait(300);
	}
	const h1 = await bandH();
	await go(`file://${MOCK}?t3=bandh`, 4500); // no hash: the stored height is what loads
	const h2 = await bandH(), stored = await ev(`localStorage.getItem("vmh-env-band-h")`);
	const aria = await ev(`document.querySelector("#env-handle")?.getAttribute("aria-valuenow") ?? null`);
	check("environment: the band's height can be dragged and is remembered across a reload",
		!!hp && Math.abs(h0 - def) <= 2 && Math.abs(h1 - h0 - 100) <= 3 && Math.abs(h2 - h1) <= 2 && Number(stored) === h1 && Number(aria) === h1, JSON.stringify({ def, h0, h1, h2, stored, aria }));
	await ev(`document.querySelector("#env-handle").focus(), true`);
	await key("ArrowDown"); const kd = await bandH(); await key("ArrowUp"); const ku = await bandH();
	await key("Home"); const kh = await bandH(); await key("End"); const ke = await bandH();
	const room = await ev(`Math.round(document.querySelector("#workspace").getBoundingClientRect().height)`);
	check("environment: ↓ and ↑ on the band handle change the height by 40 px; Home and End go to the limits (160 px; the fleet keeps 240 px)",
		Math.abs(kd - h2 - 40) <= 2 && Math.abs(ku - h2) <= 2 && Math.abs(kh - 160) <= 2 && Math.abs(ke - (room - 240)) <= 3 && (await viewNow()) === "environment", JSON.stringify({ h2, kd, ku, kh, ke, room }));
	await ev(`document.querySelector("#env-handle").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), true`); await wait(300);
	check("environment: double-click on the band handle resets it to 36 %", Math.abs((await bandH()) - def) <= 2 && (await ev(`localStorage.getItem("vmh-env-band-h")`)) === "null", `${await bandH()} vs ${def} · stored ${await ev(`localStorage.getItem("vmh-env-band-h")`)}`);
	await blur();
});
// ---- keyboard parity (spec §9 and §12 001-06): one check per row of the brief's table, each asserting the effect --------------
await t3section("parity: view keys", async () => {
await go(`file://${MOCK}#theme=dark&tab=environment&dock=agent`, 4500);
await blur();
{
	const seen = [];
	for (const [k, id] of [["f", "fleet"], ["n", "network"], ["e", "environment"], ["h", "host"], ["b", "backups"], ["l", "log"], ["w", "watch"], ["d", "digest"], ["a", "audit"], ["m", "memory"], ["s", "signals"]]) { await blur(); await key(k); await wait(250); seen.push(`${k}=${await viewNow()}${await viewNow() === id ? "" : "!"}`); }
	check("parity: F N E H B L W D A M S open fleet, network, environment, host, backups, log, watch, digest, audit, memory, signals", !seen.some((s) => s.endsWith("!")), seen.join(" "));
}
});
await t3section("parity: Z", async () => {
await key("e"); await wait(400); await blur();
await key("z"); const zHidden = await paneShown("dock"); await key("z");
check("parity: Z hides the dock, then shows it", zHidden === false && (await paneShown("dock")) === true);
});
await t3section("parity: C/I", async () => {
await key("i"); const iMode = await dockMode(); await key("c");
check("parity: I shows the Inspector in the dock, C the Agent", iMode === "inspector" && (await dockMode()) === "agent" && (await paneShown("agent-dock")) === true, `${iMode} → ${await dockMode()}`);
});
await t3section("parity: V", async () => {
await key("v"); const vBand = await bandNow(); await key("v");
check("parity: V collapses the scene band, then shows it", vBand === "collapsed" && (await bandNow()) === "shown");
});
await t3section("parity: .", async () => {
await key("."); const dotM = await ev(`document.documentElement.dataset.motion`); await key(".");
check("parity: . turns motion off, then on", dotM === "off" && (await ev(`document.documentElement.dataset.motion`)) === "on");
});
await t3section("parity: /", async () => {
await key("/"); await wait(200);
const slashEnv = { focus: await ev(`document.activeElement?.id ?? null`), view: await viewNow() };
await key("Escape"); await blur(); await key("h"); await wait(300); await key("/"); await wait(400);
check("parity: / focuses #fleet-q, keeps Environment on show, and from Host shows the Fleet", slashEnv.focus === "fleet-q" && slashEnv.view === "environment" && (await viewNow()) === "fleet" && (await ev(`document.activeElement?.id ?? null`)) === "fleet-q", `${JSON.stringify(slashEnv)} · host → ${await viewNow()}`);
});
await t3section("parity: fleet and inspector keys", async () => {
await key("Escape"); await blur(); await key("e"); await wait(400); await blur();
{
	const cur = () => ev(`document.querySelector("tr.vrow.is-cursor")?.dataset.vm ?? null`);
	const order = await rowNames();
	await key("j"); await key("j"); const afterJ = await cur(); await key("k"); const afterK = await cur();
	await blur(); await key("ArrowDown"); const bodyDown = await cur();
	await ev(`document.querySelector("tr.vrow.is-cursor").focus(), true`);
	await key("ArrowDown"); const down = await cur(); await key("ArrowUp"); const up = await cur(); await key("End"); const end = await cur(); await key("Home"); const home = await cur();
	check("parity: j k move the fleet cursor; ↓ ↑ Home End move it only with focus in the table",
		afterJ === order[1] && afterK === order[0] && bodyDown === order[0] && down === order[1] && up === order[0] && end === order.at(-1) && home === order[0], JSON.stringify({ afterJ, afterK, bodyDown, down, up, end, home }));
	await key("j"); await blur(); await key("Enter"); await wait(400);
	check("parity: Enter opens the Inspector on the cursor row (the dock switches)", (await inspTitle()) === order[1] && (await dockMode()) === "inspector", `${await inspTitle()} · ${await dockMode()}`);
	await key("c"); await blur();
	const ticked = () => ev(`[...document.querySelectorAll("#fleet-body tr.vrow input:checked")].map((i) => i.closest("tr").dataset.vm).join()`);
	await key("x"); const tx = await ticked();
	await blur(); await key(" "); const tBody = await ticked();
	await ev(`document.querySelector("tr.vrow.is-cursor").focus(), true`); await key(" "); const tRow = await ticked();
	check("parity: x ticks the cursor row; Space ticks it only in the table", tx === order[1] && tBody === order[1] && tRow === "", JSON.stringify({ tx, tBody, tRow }));
	await key("/"); await send("Input.insertText", { text: "web" }); await wait(200);
	await key("Escape"); await wait(150); const cleared = { q: await ev(`document.querySelector("#fleet-q").value`), focus: await ev(`document.activeElement?.id ?? null`) };
	await key("Escape"); await wait(150); const blurred = await ev(`document.activeElement?.id ?? null`);
	await key("/"); await key("ArrowDown"); await wait(150); const downTo = await ev(`document.activeElement?.dataset?.vm ?? null`);
	await key("/"); await key("Enter"); await wait(150); const enterTo = await ev(`document.activeElement?.dataset?.vm ?? null`);
	check("parity: Esc in the search clears it, a second Esc leaves it; ↓ or Enter in the search puts the cursor onto the table",
		cleared.q === "" && cleared.focus === "fleet-q" && blurred !== "fleet-q" && !!downTo && !!enterTo && (await viewNow()) === "environment", JSON.stringify({ cleared, blurred, downTo, enterTo }));
	await blur(); await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(400); await blur();
	await key("]"); const next = await inspTitle(); await key("["); const prev = await inspTitle(); await key("2"); await wait(300);
	check("parity: ] and [ step to the next and previous VM, 1-8 pick the inspector section", next !== "db-01" && !!next && prev === "db-01" && (await ev(`document.querySelector("#itab-patch")?.getAttribute("aria-selected")`)) === "true", `${next} / ${prev}`);
	await blur(); await key("i"); await wait(200); // the Inspector on show (the dock went back to the Agent above), so its tab bar can take focus
	await ev(`document.querySelector("#itab-patch").focus(), true`); await key("ArrowRight"); await wait(250);
	const right = await ev(`document.activeElement?.id ?? null`); await key("ArrowLeft"); await wait(250);
	check("parity: ← → on the inspector's tab bar move to the previous / next section", right === "itab-processes" && (await ev(`document.activeElement?.id ?? null`)) === "itab-patch" && (await ev(`document.querySelector("#itab-patch").getAttribute("aria-selected")`)) === "true", `${right} → ${await ev(`document.activeElement?.id ?? null`)}`);
	await blur(); await key("Escape"); await wait(250);
	check("parity: Esc with a guest selected (Environment) clears the selection and puts the focus on its row", (await inspTitle()) === null && (await ev(`window.__mock.selection?.() ?? null`)) === null && (await ev(`document.activeElement?.dataset?.vm ?? null`)) === "db-01", `${await inspTitle()} · ${await ev(`document.activeElement?.dataset?.vm ?? document.activeElement?.id ?? null`)}`);
}
});
await t3section("parity: composer", async () => {
{
	// The composer: Enter sends, Shift+Enter is a new line.
	const n0 = await ev(`window.__mock.sendLog.length`);
	await blur(); await key("c"); await wait(200); // the Agent on show, so the composer can take focus
	await ev(`(document.querySelector("#prompt").focus(), true)`); await send("Input.insertText", { text: "line one" });
	await keyMod("Enter", 8, "\r"); const typed = await ev(`document.querySelector("#prompt").value`);
	await key("Enter"); await wait(600);
	check("parity: Shift+Enter in the composer is a new line; Enter sends", typed === "line one\n" && (await ev(`window.__mock.sendLog.length`)) === n0 + 1 && (await ev(`document.querySelector("#prompt").value`)) === "", `${JSON.stringify(typed)} · sends ${await ev(`window.__mock.sendLog.length`)} (was ${n0})`);
	await blur();
}
});
await t3section("parity: 3D stage", async () => {
{
	// The 3D stage (Environment's band): arrows orbit, Shift+arrows pan, + − zoom, 0 resets; Tab walks the overlay buttons; Esc closes a card.
	const hostT = () => ev(`document.querySelector('.s3-lbl[data-key="c:host"]')?.style.transform ?? ""`);
	await ev(`document.querySelector("#s3-stage").focus(), true`);
	const t0 = await hostT(); await key("ArrowLeft"); await wait(300); const t1 = await hostT();
	await keyMod("ArrowUp", 8); await wait(300); const t2 = await hostT();
	await key("+"); await wait(300); const t3 = await hostT(); await key("-"); await wait(300); const t4 = await hostT(); await key("0"); await wait(900); const t5 = await hostT();
	check("parity: on the 3D stage arrows orbit, Shift+arrows pan, + and − zoom, 0 resets (the camera moves each time)", t0 && t1 !== t0 && t2 !== t1 && t3 !== t2 && t4 !== t3 && t5 !== t4, JSON.stringify([t0, t1, t2, t3, t4, t5].map((t) => t.slice(0, 40))));
	await ev(`document.querySelector("#s3-stage").focus(), true`); await key("Tab"); const tab1 = await ev(`document.activeElement?.dataset?.key ?? null`); await key("Tab"); const tab2 = await ev(`document.activeElement?.dataset?.key ?? null`);
	check("parity: Tab from the 3D stage walks its overlay buttons", tab1 === "c:host" && !!tab2 && tab2 !== tab1 && (await ev(`!!document.activeElement?.closest("#s3-labels")`)) === true, `${tab1} → ${tab2}`);
	await ev(`[...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "web-02").click(), true`); await wait(400);
	const open = await ev(`!document.querySelector("#s3-card").hidden`); await key("Escape"); await wait(250);
	check("parity: Esc on the 3D stage closes the card", open === true && (await ev(`document.querySelector("#s3-card").hidden`)) === true);
	await blur();
}
});
await t3section("parity: dock handle", async () => {
{
	// The dock's handle: ← widens by 40 px, → narrows by 40 px, Home and End go to the limits (360 px to the window less 640 px).
	await ev(`document.querySelector("#dock-handle").focus(), true`);
	const w0 = await dockW(); await key("ArrowLeft"); const wl = await dockW(); await key("ArrowRight"); const wr = await dockW();
	await key("Home"); const wh = await dockW(); await key("End"); const we = await dockW(); const iw = await ev(`innerWidth`);
	check("parity: on the dock's handle ← → change the width by 40 px; Home and End go to the limits", Math.abs(wl - w0 - 40) <= 2 && Math.abs(wr - w0) <= 2 && Math.abs(wh - (iw - 640)) <= 2 && Math.abs(we - 360) <= 2, JSON.stringify([w0, wl, wr, wh, we].map(Math.round)));
	await ev(`(document.querySelector("#dock-handle").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), true)`); await blur();
}
});
await t3section("parity: modifiers and fields", async () => {
{
	// Modifiers and fields: nothing happens.
	await key("e"); await wait(300); await blur();
	await keyMod("h", 4); await keyMod("n", 2); await keyMod("w", 1);
	const afterMods = await viewNow();
	await ev(`(document.querySelector("#fleet-q").focus(), true)`); await key("h"); await key("z"); await key("v");
	check("parity: a letter with ⌘, Ctrl or Alt, or typed in a field, does nothing", afterMods === "environment" && (await viewNow()) === "environment" && (await ev(`document.querySelector("#fleet-q").value`)) === "hzv"
		&& (await paneShown("dock")) === true && (await bandNow()) === "shown", `${afterMods} · ${await ev(`document.querySelector("#fleet-q").value`)}`);
	await ev(`(document.querySelector("#fleet-q").value = "", document.querySelector("#fleet-q").dispatchEvent(new Event("input", { bubbles: true })), document.activeElement.blur(), true)`);
}
});
// X on Host, Enter in the Explain follow-up box and Enter on a report row (from their own views).
await t3section("parity: X on Host", async () => {
await go(`file://${MOCK}#theme=dark&tab=host`, 2600);
await ev(`document.querySelector("#hw-trends rect.ch-band.down").dispatchEvent(new MouseEvent("click", { bubbles: true })), true`); await wait(200); await blur();
await key("x"); await wait(900);
check("parity: X on Host opens the explanation panel for the selected band", /^unusual:hw\.inlet:down:\d+$/.test(await ev(`document.querySelector("#ex-panel")?.dataset.key ?? ""`)), await ev(`document.querySelector("#ex-panel")?.dataset.key ?? "none"`));
});
await t3section("parity: explain follow-up and report row", async () => {
await go(`file://${MOCK}#theme=dark&tab=watch`, 2600);
await ev(`[...document.querySelectorAll("#tab-watch .log-entry")].find((r) => r.querySelector(".feed-text")?.textContent.startsWith("sbx-alpha-03 probed")).querySelector(".ex-tag").click(), true`); await wait(900);
await ev(`(document.querySelector("#ex-ask-text").focus(), true)`); await send("Input.insertText", { text: "parity follow-up" }); await key("Enter"); await wait(400);
check("parity: Enter in the Explain follow-up box sends the follow-up", (await ev(`window.__mock.explainLog.some((x) => x.path.endsWith("/ask") && x.body?.text === "parity follow-up")`)) === true);
await ev(`document.querySelector("#ex-close")?.click(), true`); await wait(200);
await ev(`document.querySelector("#reports tr.rep-row").focus(), true`); await key("Enter"); await wait(800);
check("parity: Enter on a report row opens the report", (await ev(`!!document.querySelector("#report-view")`)) === true);
await ev(`document.querySelector("#report-back")?.click(), true`); await wait(300);
});
// ⌘K / Ctrl-K (Atlas Task 6): handled by shell.js before the modifier guard, so it opens the palette from anywhere, a field included.
await t3section("parity: ⌘K / Ctrl-K", async () => {
	await go(`file://${MOCK}#theme=dark&tab=environment&dock=agent`, 4500);
	await blur(); await keyMod("k", 4); await wait(150);
	const cmd = { shown: await ev(`!document.querySelector("#palette")?.hidden`), focus: await ev(`document.activeElement?.id ?? null`), view: await viewNow() };
	await key("Escape"); await wait(150);
	await ev(`(document.querySelector("#fleet-q").focus(), true)`); await keyMod("k", 2); await wait(150);
	const ctrl = { shown: await ev(`!document.querySelector("#palette")?.hidden`), focus: await ev(`document.activeElement?.id ?? null`), q: await ev(`document.querySelector("#fleet-q").value`) };
	// (final review D5, A11Y-10: on a Mac, Ctrl-K inside a text field keeps its own meaning, delete to the end of the line, and
	// does not open the palette; off a Mac it does. ⌘K opens it from anywhere.)
	const mac = await ev(`/^(mac|iphone|ipad)/i.test(navigator.userAgentData?.platform || navigator.platform || "")`);
	if (ctrl.shown) { await key("Escape"); await wait(150); }
	check("parity: ⌘K and Ctrl-K open the command palette (Ctrl-K from the fleet search only off a Mac), nothing else moves; Esc closes it",
		cmd.shown === true && cmd.focus === "palette-q" && cmd.view === "environment" && ctrl.shown === !mac && (mac || ctrl.focus === "palette-q") && ctrl.q === ""
		&& (await ev(`document.querySelector("#palette").hidden`)) === true && (await ev(`document.activeElement?.id ?? null`)) === "fleet-q", JSON.stringify({ cmd, ctrl }));
	// Fix round 1 (review I1): the fleet table's own key handler (fleet.js tableKeys on #fleet-body) must let ⌘K / Ctrl-K through: with
	// the focus on a row, "k" with a modifier opens the palette and the cursor stays where it was (no cursor-up, no stopped event).
	await ev(`(document.querySelector("#fleet-q").blur(), true)`);
	const fromRow = [];
	for (const mod of [4, 2]) {
		await ev(`(() => { const r = document.querySelectorAll("#fleet-body tr.vrow")[2]; r.click(); r.focus(); return true; })()`); await wait(200);
		const before = await ev(`document.activeElement?.dataset?.vm ?? null`);
		await keyMod("k", mod); await wait(150);
		const st = { mod, before, shown: await ev(`!document.querySelector("#palette").hidden`), focus: await ev(`document.activeElement?.id ?? null`) };
		await key("Escape"); await wait(150);
		st.back = await ev(`document.activeElement?.dataset?.vm ?? null`);
		st.cursor = await ev(`document.querySelector("#fleet-body tr.vrow.is-cursor")?.dataset.vm ?? null`);
		fromRow.push(st);
	}
	check("parity: ⌘K and Ctrl-K open the palette from a focused fleet row (the cursor does not move); Esc returns the focus to the row",
		fromRow.every((s) => !!s.before && s.shown === true && s.focus === "palette-q" && s.back === s.before && s.cursor === s.before), JSON.stringify(fromRow));
});
// The source check: every key shell.js's VIEWS and KEYMAP handle is in this test's literal.
await t3section("parity: source check", async () => {
{
	const src = existsSync(join(DEV, "../web/shell.js")) ? readFileSync(join(DEV, "../web/shell.js"), "utf8") : "";
	const block = (name) => { const i = src.indexOf(`export const ${name}`); if (i < 0) return ""; const j = src.indexOf("\n];", i); return j < 0 ? "" : src.slice(i, j); };
	const keysIn = [...`${block("VIEWS")}\n${block("KEYMAP")}`.matchAll(/\bkey:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`));
	const missing = [...new Set(keysIn)].filter((k) => !T3_KEYS.includes(k));
	check("parity: every key in shell.js's VIEWS and KEYMAP is in this test's parity literal", keysIn.length >= 30 && missing.length === 0, `${keysIn.length} keys${missing.length ? `, missing: ${missing.map((k) => JSON.stringify(k)).join(" ")}` : ""}`);
}
});

// ---- Atlas phase 1 Task 4: one poll scheduler, the header chips, runtime evidence and the idle budget (spec §12, 001-07) ------
// The budget is measured on REAL 60 s windows (the brief allows it when virtual time is flaky: Emulation.setVirtualTimePolicy
// cannot be switched back to real time on a page, and the scene's WebGL frame loop runs on requestAnimationFrame). Every call the
// mock answers is in window.__mock.calls ({ path, method, at }); callCounts() counts them per path (no query string). The idle
// windows load with running=0 (no running host plan: each running plan's card reads its job lines every 5 s while it is on show,
// which is not an idle console) and settle until the scene has drawn and the scheduler's jobs have each run once.
const t4counts = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.callCounts())`));
const t4sum = (c) => Object.values(c).reduce((a, b) => a + b, 0);
const t4show = (c) => Object.entries(c).sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p.replace(/^\/api\/(view\/)?/, "")} ${n}`).join(", ");
/** Load a page and wait until it is settled: the scene drawn (a canvas and its caption) and the scheduler's jobs all run once. */
async function t4load(hashq) {
	await go(`file://${MOCK}#${hashq}`, 3000);
	let ok = false;
	for (let t0 = Date.now(); Date.now() - t0 < 15_000 && !ok; ) {
		// (final review 2, T9: the fleet job is deferred by design, its first run 60 s after start (app.js startJobs), so it can never
		// have run within 15 s: waiting on it made this loop a fixed 15 s wait that ended silently. Ready = the scene drawn and the
		// jobs that run at start (approvals, lock, scene) have run once.)
		ok = await ev(`(() => { const r = window.__mock.pollRuns?.() ?? {}; return !!document.querySelector("#s3-stage canvas") && (r.approvals ?? 0) >= 1 && (r.lock ?? 0) >= 1 && (r.scene ?? 0) >= 1; })()`);
		if (!ok) await wait(250);
	}
	// Final review 2 (T9 and T10, TRI-1 and TRI-2): a page that never became ready fails loudly here, with what tells a hidden page
	// (visibilityState) from a stalled scheduler (pollRuns), instead of carrying on into budget windows that then count nothing.
	if (!ok) check(`${hashq}: page polling within 15 s`, false, `visibilityState ${await ev(`document.visibilityState`)} · pollRuns ${await ev(`JSON.stringify(window.__mock.pollRuns?.() ?? null)`)}`);
	await wait(5000);
}
/** One real window of `ms`: empty the call log, wait (running `during` meanwhile, if given), count. */
async function t4window(ms = 60_000, during = null) {
	await ev(`(window.__mock.calls.length = 0, true)`);
	const t0 = Date.now();
	if (during) await during();
	await wait(Math.max(0, ms - (Date.now() - t0)));
	return t4counts();
}
// Each path's most in a 60 s window under the allocation (spec §12: approvals 10 s, delegations and lock 30 s, status 60 s, health,
// watch, host and srs 120 s, the conversation list 30 s while the Agent shows, the fleet model 60 s, availability 300 s, backups
// and patch status 60 s, vm-stats one per 10 s tick). A window can catch a job once more than its period gives (its phase).
const T4_CEIL = { "/api/approvals": 7, "/api/delegations": 3, "/api/status": 2, "/api/view/lock": 3, "/api/view/health": 1, "/api/watch": 1, "/api/view/host": 1, "/api/view/srs": 1,
	"/api/conversations/list": 3, "/api/view/vms": 2, "/api/view/inventory": 2, "/api/view/networks": 2, "/api/view/availability": 1, "/api/view/backups": 2, "/api/view/patch-status": 2, "/api/view/vm-stats": 7,
	// (Atlas phase 3 Task 3: the scene reads the hardware view for its tower host at most once a minute, as backups and patch-status)
	"/api/view/hardware": 2 };
const t4over = (c) => Object.entries(c).filter(([p, n]) => n > (T4_CEIL[p] ?? 0)).map(([p, n]) => `${p} ${n} > ${T4_CEIL[p] ?? 0}`);

await t3section("budget: Environment, band shown", async () => {
	await t4load("theme=atlas&tab=environment&dock=agent&running=0");
	const a = await t4window();
	check("budget: idle and visible on Environment, at most 30 requests in a 60 s window", t4sum(a) <= 30 && t4sum(a) >= 15 && t4over(a).length === 0, `${t4sum(a)} a minute: ${t4show(a)}${t4over(a).length ? ` · over: ${t4over(a).join(", ")}` : ""}`);
	// The motion switch (.) twice in a second window: pausing motion never pauses polling, and switching it reads nothing. Each
	// press is watched for 1.5 s: every call in that time must belong to a scheduler job that ran in it (pollRuns), never to the
	// press. (Comparing two windows' totals cannot show it: the 120 s jobs fall in every other window.)
	const T4_JOB_PATHS = { approvals: ["/api/approvals"], delegations: ["/api/delegations"], conversations: ["/api/conversations/list"], fleet: ["/api/view/vms", "/api/view/inventory", "/api/view/networks"],
		availability: ["/api/view/availability"], status: ["/api/status"], lock: ["/api/view/lock"], health: ["/api/view/health"], watch: ["/api/watch"], host: ["/api/view/host", "/api/view/srs"], scene: ["/api/view/backups", "/api/view/patch-status", "/api/view/vm-stats", "/api/view/hardware"] };
	const unowned = [];
	const press = async () => {
		const r0 = JSON.parse(await ev(`JSON.stringify(window.__mock.pollRuns())`)), n0 = await ev(`window.__mock.calls.length`);
		await key("."); await wait(1500);
		const r1 = JSON.parse(await ev(`JSON.stringify(window.__mock.pollRuns())`)), paths = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.slice(${n0}).map((c) => c.path.split("?")[0]))`));
		const ran = Object.keys(r1).filter((k) => (r1[k] ?? 0) > (r0[k] ?? 0));
		const ok = new Set(ran.flatMap((k) => T4_JOB_PATHS[k] ?? []));
		unowned.push(...paths.filter((p) => !ok.has(p)));
	};
	const b = await t4window(60_000, async () => { await wait(15_000); await blur(); await press(); await wait(15_000); await press(); });
	check("motion: . during the budget window does not change the request count", t4sum(b) <= 30 && unowned.length === 0 && t4over(b).length === 0 && (await ev(`document.documentElement.dataset.motion ?? "on"`)) !== "off",
		`${t4sum(b)} with . pressed twice (${t4sum(a)} in the window before); calls after a press not from a job: ${unowned.join(", ") || "none"} · ${t4show(b)}`);
	// Hidden for 60 s: nothing is asked, and the conversation stream stays open (an EventSource is not closed by a hidden tab).
	await ev(`window.__mock.setHidden(true)`); await wait(3000);
	const h = await t4window();
	const streams = JSON.parse(await ev(`JSON.stringify(window.__mock.streamStates())`));
	check("budget: 0 requests while hidden for 60 s, and the stream is not closed", t4sum(h) === 0 && streams.length >= 1 && streams.every((s) => s.readyState === 1), `${t4sum(h)} calls: ${t4show(h)} · streams ${JSON.stringify(streams)}`);
	// Visible again: every job re-reads once, at once (each path exactly once within 6 s).
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.setHidden(false)`); await wait(6000);
	const v = await t4counts();
	// (Availability is the exception, ruling T4-c: at most once in 5 minutes, so it is read on wake only when its last read is that old.)
	const want = ["/api/approvals", "/api/delegations", "/api/status", "/api/view/lock", "/api/view/health", "/api/watch", "/api/view/host", "/api/view/srs", "/api/conversations/list", "/api/view/vms", "/api/view/inventory", "/api/view/networks", "/api/view/backups", "/api/view/patch-status", "/api/view/vm-stats", "/api/view/hardware"];
	const off = want.filter((p) => v[p] !== 1).map((p) => `${p} ${v[p] ?? 0}`).concat(Object.keys(v).filter((p) => !want.includes(p) && !(p === "/api/view/availability" && v[p] <= 1)).map((p) => `${p} (extra) ${v[p]}`));
	check("budget: becoming visible re-reads each job exactly once", off.length === 0, off.length ? off.join(", ") : `${t4sum(v)} calls, one per path`);
});
await t3section("budget: hidden with running host plans and a new conversation", async () => {
	// Ruling T4-b: a running host plan's job lines are outside the idle budget, but go through the scheduler: none while hidden,
	// read again on becoming visible. Review I2: the wait for a new conversation is a scheduler job too (none while hidden).
	await t4load("theme=atlas&tab=environment&dock=agent");
	const running = await ev(`document.querySelectorAll("#approvals .plan.running").length`);
	await ev(`(document.querySelector("#conv-switch").click(), document.querySelector("#new-conv-name").value = "t4-new-conv", document.querySelector("#new-conv").requestSubmit(), true)`); await wait(2500);
	const waiting = await ev(`window.__mock.calls.slice(-8).some((c) => c.path === "/api/conversations")`);
	await ev(`window.__mock.setHidden(true)`); await wait(3000);
	const h = await t4window();
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.setHidden(false)`); await wait(6000);
	const v = await t4counts();
	check("budget: with the fixture's running host plans and a new conversation waiting, 0 requests while hidden for 60 s; the job lines and the wait resume when visible",
		running === 2 && waiting && t4sum(h) === 0 && (v["/api/plans/p-hm9run0001/job"] ?? 0) >= 1 && (v["/api/plans/p-hm9run0002/job"] ?? 0) >= 1 && (v["/api/conversations"] ?? 0) >= 1,
		`running cards ${running} · waiting ${waiting} · hidden ${t4sum(h)}: ${t4show(h)} · visible: ${t4show(v)}`);
	await ev(`document.querySelector('#conv-list button[data-conv="ops"]')?.click(), true`); await wait(300);
});
await t3section("budget: Environment, band full", async () => {
	await t4load("theme=atlas&tab=environment&dock=agent&running=0&band=full");
	const f = await t4window();
	check("budget: idle and visible on Environment with the band full, at most 30 requests in a 60 s window", (await bandNow()) === "full" && t4sum(f) <= 30 && t4sum(f) >= 15 && t4over(f).length === 0, `${t4sum(f)} a minute: ${t4show(f)}${t4over(f).length ? ` · over: ${t4over(f).join(", ")}` : ""}`);
});
await t3section("budget: 60 guests", async () => {
	await t4load("theme=atlas&tab=environment&dock=agent&running=0&vms=60");
	const s = await t4window();
	// (final review 2, T9: a lower bound too, as the other two budget checks have: a page that stopped polling reads 0 a minute)
	check("budget: with #vms=60 still at most 30 (and at least 15: the page polls)", (await rowNames()).length === 60 && t4sum(s) <= 30 && t4sum(s) >= 15 && t4over(s).length === 0, `${(await rowNames()).length} rows · ${t4sum(s)} a minute: ${t4show(s)}`);
});

// ---- Atlas phase 3 Task 6 (design §14 P3-4, §15 R9-B; global constraint "Budget"): the Layers reads inside the idle budget ------------
// Layers reads the metrics view for the pair (primary and comparison) once when it opens or the pair changes, then once a minute while
// it stays open on show; nothing while the page is hidden. Task 6 builds the reads (scene3d-layers-data.js and the scene's controller);
// Task 7 adds the button, key Y and the plates, so these checks open Layers through the scene's test hook (window.__mock.layersOpen).
// Two REAL 60 s windows (120 s) as the other budget checks: a pair change 20 s into the first, none in the second; then 65 s hidden.
// A last part delivers an old pair's reply AFTER the new pair's (the mock's layersDelay holds Layers reads in the order given, from
// the start of each request) and checks the late reply is refused: the controller keeps the newer pair's answer.
await t3section("budget: Layers open on Environment", async () => {
	const META = "/api/view/metrics";
	const lstate = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.layersState?.() ?? null)`));
	await t4load("theme=atlas&tab=environment&dock=agent&running=0");
	const ids = JSON.parse(await ev(`JSON.stringify((window.__mock.sceneStats()?.candidates ?? []).map((c) => c.id).filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)))`));
	const [A, B, C] = ids;
	await ev(`(window.__mock.calls.length = 0, true)`);
	const opened = await ev(`Boolean(window.__mock.layersOpen?.(${JSON.stringify({ a: A ?? null, b: null })}))`);
	await wait(2000);
	const s0 = await lstate(), atOpen = await t4counts();
	const q0 = new URLSearchParams(String((await ev(`window.__mock.metricsLog.at(-1) ?? ""`)) ?? "").slice(1));
	const six = ["cpu", "mem_used_mib", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps"].map((m) => `vm.${A}.${m}`).join(",");
	check("layers: Layers opens on a guest's uuid and reads the metrics view at once (one read), with the six series of that uuid and points=120",
		opened && ids.length >= 3 && (atOpen[META] ?? 0) === 1 && q0.get("series") === six && q0.get("points") === "120" && s0?.open === true && s0.pair?.a === A && s0.ok === true && s0.uuids?.join() === A,
		`opened ${opened} · ${ids.length} uuids · metrics at open ${atOpen[META] ?? 0} · query ${q0.toString().slice(0, 80)} · state ${JSON.stringify(s0)?.slice(0, 200)}`);
	if (!opened) return;
	// A pair change reads once, at once (outside the measured window below).
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersOpen(${JSON.stringify({ a: A, b: B })})`); await wait(3000);
	const pc = await t4counts(), s1 = await lstate();
	check("layers: a pair change reads the metrics view once, at once", (pc[META] ?? 0) === 1, `metrics in the 3 s after the change: ${pc[META] ?? 0}`);
	// (ruling T6-B, the lead's, and fix round 1 I2: the cap of 30 holds for ANY sliding 60 s window) 180 s with Layers open and NO pair
	// change; every call's time comes from the mock's log, and the most calls in any 60 s window starting at any moment of the three
	// minutes is asserted. The minute's Layers read stands in for the scene's next vm-stats read (T6-B), so Layers open adds nothing;
	// the base console alone already reaches 30 in its worst sliding window (Task 3's minute hardware read).
	await ev(`(window.__mock.calls.length = 0, true)`);
	const tw0 = Date.now();
	await wait(180_000);
	const wcalls = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.map((c) => [c.at, c.path.split("?")[0]]))`));
	// The sliding maximum: windows [s, s + 60 s) for s every 250 ms from the window's start to 60 s before its end, and at every
	// call's own time (so no peak between steps is missed).
	const tEnd = tw0 + 180_000, starts = [...Array.from({ length: Math.floor(120_000 / 250) + 1 }, (_, k) => tw0 + k * 250), ...wcalls.map(([t]) => t).filter((t) => t <= tEnd - 60_000)];
	let slideMax = 0, slideAt = 0;
	for (const s0 of starts) { const n = wcalls.filter(([t]) => t >= s0 && t < s0 + 60_000).length; if (n > slideMax) { slideMax = n; slideAt = s0 - tw0; } }
	const minute = (k) => { const c = {}; for (const [t, p] of wcalls) if (t >= tw0 + k * 60_000 && t < tw0 + (k + 1) * 60_000) c[p] = (c[p] ?? 0) + 1; return c; };
	const m = [0, 1, 2].map(minute);
	const rest = (c) => t4over(Object.fromEntries(Object.entries(c).filter(([p]) => p !== META)));
	check("layers: open on Environment for 180 s with no pair change: at most 30 requests in ANY sliding 60 s window (ruling T6-B), at most 1 metrics read a minute and the refresh runs (2 or 3 in 180 s), every other path within its ceiling",
		slideMax <= 30 && m.every((c) => t4sum(c) >= 15 && (c[META] ?? 0) <= 1) && m.reduce((n, c) => n + (c[META] ?? 0), 0) >= 2 && m.every((c) => rest(c).length === 0),
		`sliding 60 s maximum ${slideMax} (window from +${Math.round(slideAt / 1000)} s) · fixed minutes ${m.map((c) => `${t4sum(c)} (metrics ${c[META] ?? 0})`).join(", ")}${m.some((c) => rest(c).length) ? ` · over: ${m.flatMap(rest).join(", ")}` : ""}`);
	// T6-B's mechanism: the vm-stats reads either side of each minute's Layers read are one skipped tick apart (about 20 s, never 10 s).
	const tms = wcalls.filter(([, p]) => p === META).map(([t]) => t), vs = wcalls.filter(([, p]) => p === "/api/view/vm-stats").map(([t]) => t);
	const gaps = tms.map((tm) => { const before = vs.filter((t) => t <= tm).at(-1), after = vs.find((t) => t > tm); return before === undefined || after === undefined ? null : after - before; });
	check("layers (T6-B): each minute's Layers read displaces the scene's next vm-stats read: the vm-stats reads either side of it are about 20 s apart (one tick skipped), not 10 s",
		gaps.length >= 2 && gaps.every((g) => g === null || g >= 15_000) && gaps.some((g) => g !== null), `metrics refreshes at ${tms.map((t) => `+${Math.round((t - tw0) / 1000)} s`).join(", ") || "none"} · vm-stats either side ${gaps.map((g) => (g === null ? "missing (window edge)" : `${Math.round(g / 1000)} s`)).join(", ")} apart`);
	check("layers: after the pair change the controller holds the new pair's answer (both uuids, twelve series)", s1?.ok === true && s1.pair?.a === A && s1.pair?.b === B && s1.uuids?.join() === `${A},${B}`, JSON.stringify(s1)?.slice(0, 200));
	await ev(`window.__mock.setHidden(true)`); await wait(3000);
	const h = await t4window(65_000);
	check("layers: 0 requests while hidden for 65 s with Layers open (the minute's refresh included)", t4sum(h) === 0, `${t4sum(h)} calls: ${t4show(h)}`);
	await ev(`window.__mock.setHidden(false)`); await wait(3000);
	// Reverse-order delivery (review focus 2 at data level): the reply for {A, C} is held 12 s; the read for {A, B} goes out while it
	// is still held and is answered at once, so the late {A, C} reply arrives AFTER the newer read and must be refused while {A, B}'s
	// token is active. (Atlas phase 3 Task 7: a change of an open pair is read by ONE trailing read 400 ms after it and pair-change
	// reads are at most one every 10 s, fix round 1 I2; fix round 2 restores the order: {A, C}'s read leaves first, {A, B}'s 10 s
	// later, and {A, C}'s reply lands about 2 s after that.)
	const staleBefore = (await lstate())?.stale ?? 0;
	const rc0 = await ev(`window.__mock.calls.length`);
	await ev(`window.__mock.layersDelay?.([12_000, 0]) ?? false`);
	await ev(`(window.__mock.layersOpen(${JSON.stringify({ a: A, b: C })}), true)`); await wait(600);
	await ev(`(window.__mock.layersOpen(${JSON.stringify({ a: A, b: B })}), true)`);
	await wait(14_500);
	const s2 = await lstate();
	const rat = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.slice(${rc0}).filter((c) => c.path.startsWith("/api/view/metrics")).map((c) => c.at))`));
	const newerFirst = rat.length >= 2 && rat[1] < rat[0] + 12_000; // ({A, B}'s read went out before {A, C}'s reply was released)
	check("layers: an older pair's reply delivered after the newer pair's is refused: the controller keeps {A, B}'s answer and counts one stale reply",
		newerFirst && s2?.ok === true && s2.pair?.b === B && s2.uuids?.join() === `${A},${B}` && (s2.stale ?? 0) - staleBefore === 1, `reads at +${rat.map((t) => Math.round((t - rat[0]) / 1000)).join(" s, +")} s · stale ${staleBefore} → ${s2?.stale} · ${JSON.stringify(s2)?.slice(0, 200)}`);
	// The controller's failure path and the retry (R9-A: "not read · try again" keeps the last good plates), then the endings (R9-B)
	// through the fleet model: a rename keeps the pair, a failed fleet read leaves it unverified, a same-name replacement ends it.
	await ev(`(window.__mock.layersVariant.v = "error", true)`);
	const retried = await ev(`Boolean(window.__mock.layersRetry?.())`); await wait(1500);
	const s4 = await lstate();
	await ev(`(window.__mock.layersVariant.v = "staggered", true)`);
	check("layers: a failed read (the broker's { error }) through the retry: ok false, the last good answer kept with its read time, the pair unchanged",
		retried && s4?.ok === false && s4.lastGoodAt !== null && s4.lastGoodAt === s2?.at && s4.pair?.b === B, JSON.stringify(s4)?.slice(0, 220));
	const refreshFleet = async () => { await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(2000); };
	await ev(`window.__mock.renameVmUuid(${JSON.stringify(B)}, "t6-renamed-01")`); await refreshFleet();
	const sRen = await lstate();
	await ev(`window.__mock.failGet("/api/view/vms", 502)`); await refreshFleet();
	const sFail = await lstate();
	await ev(`window.__mock.failGet("/api/view/vms", 0)`);
	const nu = await ev(`window.__mock.replaceVm(${JSON.stringify(B)})`); await refreshFleet();
	const sGone = await lstate();
	check("layers (009-02): a rename with the same uuid keeps the pair (ok); a failed fleet read gives unverified; a same-name replacement (new uuid) ends the comparison: the pair is then exactly { A, null }, reading ok (never the new uuid)",
		// (Atlas phase 3 Task 7: the view now ACTS on "gone": it ends the comparison, keeping the primary alone with "Guest no longer in
		// current inventory" (R9-B), so the controller then holds exactly { A, null } and its own ending reads "ok"; never the new uuid)
		sRen?.ended === "ok" && sRen.pair?.b === B && sFail?.ended === "unverified" && typeof nu === "string" && nu !== B
		&& sGone?.open === true && sGone.pair?.a === A && sGone.pair.b === null && sGone.ended === "ok",
		`rename ${sRen?.ended} · fleet failed ${sFail?.ended} · replaced (${nu === B ? "same uuid" : "new uuid"}) ${sGone?.ended}, pair ${JSON.stringify(sGone?.pair)}`);
	// (fix round 1, M4) A direct read (the retry) stamps the scheduler's job: a hide and show within the wake floor (15 s) reads no Layers
	// again; and a bare "refresh everything" visibilitychange while a direct read is still in flight starts no second Layers read.
	await wait(2000);
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersRetry()`); await wait(2000);
	await ev(`window.__mock.setHidden(true)`); await wait(3000); await ev(`window.__mock.setHidden(false)`); await wait(3000);
	const m4a = await t4counts();
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersDelay([2500])`);
	await ev(`(window.__mock.layersRetry(), document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(4000);
	const m4b = await t4counts();
	check("layers (M4): after a direct read, a hide and show within 15 s reads no Layers again (1 metrics read in all); a bare refresh event while a direct read is in flight starts no second one (1)",
		(m4a[META] ?? 0) === 1 && (m4b[META] ?? 0) === 1, `hide/show: metrics ${m4a[META] ?? 0} · refresh event during a read: metrics ${m4b[META] ?? 0}`);
	// (fix round 1, M2) closing Layers right after its read clears the pending vm-stats yield: the next vm-stats tick is not skipped.
	await ev(`(window.__mock.calls.length = 0, true)`);
	// (integration: Layers is still open on { A, null } here, and since Task 7's fix round 1 (I2) a pair change of an open Layers is
	// coalesced into a trailing read 400 ms later, so it is closed first: the open is then a real opening, which reads at once.)
	await ev(`(window.__mock.layersClose(), window.__mock.layersOpen(${JSON.stringify({ a: A, b: C })}), window.__mock.layersClose(), true)`);
	const tc = Date.now(); await wait(25_000);
	const m2calls = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => c.path.startsWith("/api/view/vm-stats")).map((c) => c.at))`));
	const m2first = m2calls.find((t) => t > tc) ?? null;
	check("layers (M2): Layers opened and closed at once: the scene's next vm-stats tick is not given up (a vm-stats read within about 11 s)",
		m2first !== null && m2first - tc <= 11_500, `first vm-stats ${m2first === null ? "none" : `${Math.round((m2first - tc) / 100) / 10} s`} after the close`);
	// (fix round 1, M1) Layers opened while the scene is not on show (band collapsed) reads nothing and says it has not read (pending);
	// shown again, it reads within a couple of seconds (the job catches up), never ageing silently.
	await blur(); await key("v"); await wait(800);
	const collapsed = await bandNow();
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersOpen(${JSON.stringify({ a: A, b: null })})`); await wait(3000);
	const m1a = await t4counts(), sP = await lstate();
	await key("v"); await wait(3500);
	const m1b = await t4counts(), sQ = await lstate();
	check("layers (M1): opened with the band collapsed: no read and the state says pending (not read yet); shown again: one read within about 3 s and the answer taken",
		collapsed === "collapsed" && (m1a[META] ?? 0) === 0 && sP?.pending === true && sP.ok === null && (m1b[META] ?? 0) === 1 && sQ?.ok === true && sQ.pending === false,
		`band ${collapsed} · collapsed: metrics ${m1a[META] ?? 0}, pending ${sP?.pending}, ok ${sP?.ok} · shown: metrics ${m1b[META] ?? 0}, pending ${sQ?.pending}, ok ${sQ?.ok}`);
	await ev(`window.__mock.layersClose?.() ?? false`);
	const s3 = await lstate();
	check("layers: closing Layers stops its reads (state open false)", s3?.open === false, JSON.stringify(s3)?.slice(0, 120));
});

// ---- Atlas phase 3 Task 6 fix round 2: Layers opened before the scene has ever mounted, and while the page is hidden ------------------
// The mock-up loads with the band collapsed, so the scene does not mount (no canvas, no "layers" job yet). Opening Layers then marks it
// pending; showing the band mounts the scene, and the pending read must come at the first tick after the job is registered (one read
// within seconds), not a minute later. Then, with the scene on show, Layers opened while the page is hidden is pending too and reads
// once on becoming visible.
await t3section("layers: pending before mount and while hidden", async () => {
	const META = "/api/view/metrics";
	const lstate = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.layersState?.() ?? null)`));
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0&band=collapsed`, 3000);
	const uu = JSON.parse(await ev(`JSON.stringify(window.__mock.inventory.vms.map((v) => v.uuid).filter(Boolean))`));
	const canvas0 = await ev(`Boolean(document.querySelector("#s3-stage canvas"))`), band0 = await ev(`document.body.dataset.band ?? null`);
	await ev(`(window.__mock.calls.length = 0, true)`);
	const opened = await ev(`Boolean(window.__mock.layersOpen?.(${JSON.stringify({ a: uu[0] ?? null, b: null })}))`);
	await wait(3000);
	const sA = await lstate(), nA = (await t4counts())[META] ?? 0;
	await blur(); await key("v");
	let canvasAt = 0, readAt = 0;
	const t0 = Date.now();
	while (Date.now() - t0 < 20_000 && !readAt) {
		if (!canvasAt && await ev(`Boolean(document.querySelector("#s3-stage canvas"))`)) canvasAt = Date.now();
		if (((await t4counts())[META] ?? 0) > 0) readAt = Date.now();
		await wait(250);
	}
	await wait(1500);
	const sB = await lstate(), nB = (await t4counts())[META] ?? 0;
	check("layers (round 2): opened before the scene ever mounted (band collapsed): pending with no read; shown, the scene mounts and the pending read comes within seconds (exactly one), answer taken",
		band0 === "collapsed" && !canvas0 && opened && sA?.pending === true && nA === 0 && readAt > 0 && readAt - t0 <= 12_000 && nB === 1 && sB?.ok === true && sB.pending === false,
		`band ${band0} · canvas at load ${canvas0} · pending ${sA?.pending}, reads ${nA} · shown: canvas after ${canvasAt ? Math.round((canvasAt - t0) / 100) / 10 : "—"} s, read after ${readAt ? Math.round((readAt - t0) / 100) / 10 : "—"} s, reads ${nB}, ok ${sB?.ok}`);
	// hidden: open a new pair while the page is hidden
	await ev(`window.__mock.setHidden(true)`); await wait(1000);
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersOpen(${JSON.stringify({ a: uu[0] ?? null, b: uu[1] ?? null })})`); await wait(2000);
	const sH = await lstate(), nH = (await t4counts())[META] ?? 0;
	await ev(`window.__mock.setHidden(false)`); await wait(3000);
	const sV = await lstate(), nV = (await t4counts())[META] ?? 0;
	check("layers (round 2): opened while the page is hidden: pending with no read; visible again: exactly one read and the new pair's answer taken",
		sH?.pending === true && nH === 0 && nV === 1 && sV?.ok === true && sV.pending === false && sV.uuids?.length === 2,
		`hidden: pending ${sH?.pending}, reads ${nH} · visible: reads ${nV}, ok ${sV?.ok}, pending ${sV?.pending}, uuids ${sV?.uuids?.length}`);
	await ev(`window.__mock.layersClose?.() ?? false`);
});
await t3section("chips", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	const txt = (id) => ev(`document.querySelector("#${id}")?.textContent ?? null`);
	const shownEl = (id) => ev(`(() => { const e = document.querySelector("#${id}"); return !!e && e.getClientRects().length > 0 && !e.classList.contains("chip-off"); })()`);
	const got = { lock: await txt("chip-lock"), window: await txt("chip-window"), health: await txt("chip-health"), model: await txt("chip-model"), watch: await txt("watch-tag") };
	await key("z"); await wait(300);
	const focusWin = { focus: await ev(`document.body.classList.contains("focus-workspace")`), shown: await shownEl("chip-window") };
	await key("z"); await wait(300);
	check("chips: lock, delegated window (visible with the dock hidden), health, model and Watch count show their fixture values",
		got.lock === "lock · free" && got.window === "window · 1" /* final review A5: the count in full */ && got.health === "health · 5/5" && got.model === "model · local-llm" && got.watch === "watch · 1" && focusWin.focus === true && focusWin.shown === true,
		JSON.stringify({ ...got, focusWin }));
	// The stream chip: live; a transient drop says since when it reconnects; live again once the stream reopens.
	const conv = await ev(`document.querySelector("#conv-title")?.textContent ?? "ops"`);
	const s0 = await txt("chip-stream");
	await ev(`window.__mock.dropStream(${JSON.stringify(conv)}, "transient", 2500)`); await wait(200);
	const s1 = await txt("chip-stream"), s1t = await ev(`document.querySelector("#chip-stream").title`);
	await wait(3500);
	const s2 = await txt("chip-stream");
	// (final review A6: the chip's word is short, "since HH:MM" is in its title and the evidence panel)
	check("chips: stream reads live, then 'reconnecting' (since HH:MM in its title) after a drop, then live", s0 === "stream · live" && ["stream · reconnecting", "stream · ↻"].includes(s1) /* (↻: the shortened word, FR-A3) */ && /^reconnecting since \d\d:\d\d · /.test(s1t ?? "") && s2 === "stream · live", JSON.stringify([s0, s1, s1t, s2]));
	// The agent chip: unknown while no live event has arrived on the current stream (a closed stream forgets it), then idle.
	const a0 = await txt("chip-agent");
	await ev(`window.__mock.dropStream(${JSON.stringify(conv)}, "closed")`); await wait(200);
	const a1 = await txt("chip-agent"), r1 = await txt("run-state");
	await wait(4500);
	const a2 = await txt("chip-agent");
	// (Atlas Task 10: a stream that errored says why the state is unknown: the dock's #run-state in full; the header's agent chip
	// says "unknown" beside the stream chip, which names the reconnect (final review A6: room).)
	check("chips: agent reads unknown until a live event arrives, then idle", a0 === "agent · idle" && a1 === "agent · unknown" && r1 === "unknown (stream reconnecting)" && a2 === "agent · idle", JSON.stringify([a0, a1, r1, a2]));
});

await t3section("chips: header room at 1440 px (ruling T3-a)", async () => {
	// The longest realistic lock holder (a broker plan's holder text), a non-zero Watch count and the mock-up's own tag: every chip
	// on show fits the header without overlap or clipping, and chips that cannot fit are SUMMARISED (+N, which lists them), never
	// silently hidden. Checked at 2560 px (all fit: no +N), at 1440 px (either: the test window) and at 1180 px (summarised).
	const LONG = "broker-plan:p-t4lockholder000a1x host_maintenance reboot (guests down, XO last, Arc checked)";
	const room = (w) => ev(`(() => {
		const t = document.querySelector("#status-tags"), r = t.getBoundingClientRect();
		const all = [document.querySelector("#chip-agent"), ...t.querySelectorAll(".chip")].filter(Boolean);
		const on = all.filter((c) => c.getClientRects().length && !c.classList.contains("chip-off"));
		const boxes = on.map((c) => c.getBoundingClientRect());
		// (the agent chip sits in the runtime pair, left of the row: only the row's own chips are held to the row's edges)
		const clipped = on.filter((c, i) => (c.id !== "chip-agent" && (boxes[i].left < r.left - 0.5 || boxes[i].right > r.right + 0.5)) || c.scrollWidth > c.clientWidth + 1).map((c) => c.id || c.textContent);
		const overlap = boxes.some((b, i) => boxes.some((o, j) => j > i && b.left < o.right - 0.5 && o.left < b.right - 0.5));
		const off = all.filter((c) => c.classList.contains("chip-off")).map((c) => c.textContent);
		const offIds = all.filter((c) => c.classList.contains("chip-off")).map((c) => c.id || "extra");
		const safe = ["reviews-btn", "chip-window", "chip-lock"] /* ruling T5-a: #reviews-btn replaced #approval-tag */.filter((id) => { const c = document.querySelector("#" + id); return !c || c.classList.contains("chip-off") || !c.getClientRects().length; });
		const detail = document.querySelector("#chip-overflow .ov-detail")?.textContent ?? null;
		const more = document.querySelector("#chip-more"), moreOn = !!more && more.getClientRects().length > 0;
		const listed = [...document.querySelectorAll("#chip-overflow .ov-item")].map((e) => e.textContent);
		const hb = document.querySelector("header.top").getBoundingClientRect();
		const listedFor = [...document.querySelectorAll("#chip-overflow .ov-item")].map((e) => e.dataset.for || "extra");
		return { w: innerWidth, on: on.length, clipped, overlap, off, offIds, safeHidden: safe, detail, more: moreOn ? more.textContent : null, listed, listedFor, headerFits: document.querySelector("header.top").scrollWidth <= hb.width + 1, sw: t.scrollWidth, cw: t.clientWidth };
	})()`);
	// (+N names how many are folded and, final review A4, the most severe state among them: "+2" or "+2 · ▲ 1 warning"; its list
	// holds the folded chips by id, each with its whole words.)
	const ok = (x) => x.clipped.length === 0 && !x.overlap && x.headerFits && x.sw <= x.cw + 1
		&& (x.off.length === 0 ? x.more === null : (x.more === `+${x.off.length}` || (x.more ?? "").startsWith(`+${x.off.length} · `)) && x.listedFor.join("|") === x.offIds.join("|"));
	// Ruling FR-A3 (supersedes T4-a's order): at 1440 px at most 2 chips fold, only from the model, health and the mock-up's tag, in
	// that order of preference; never reviews, window, lock or the Watch problems; and since Task 22 (Codex 004-05) never the agent
	// chip, idle included.
	const fr3 = (x) => x.off.length <= 2 && x.safeHidden.length === 0 && !x.offIds.includes("watch-tag")
		&& x.offIds.every((id) => ["chip-model", "chip-health", "extra"].includes(id))
		&& (x.offIds.length === 0 || x.offIds.includes("chip-model"));
	// `zero` (Atlas Task 6): nothing pending, so #reviews-btn reads "reviews · 0" (it is always on show) beside the now-enabled ⌘K button.
	const at = async (w, zero = false) => {
		await send("Emulation.setDeviceMetricsOverride", { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
		await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
		if (zero) await ev(`(window.__mock.misc.approvals.pending = [], true)`);
		await ev(`(window.__mock.misc.lock = { held: true, info: { holder: ${JSON.stringify(LONG)} } }, document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1500);
		const lockT = await ev(`document.querySelector("#chip-lock")?.title ?? ""`);
		await ev(`document.querySelector("#runtime-btn").click(), true`); await wait(200);
		const evLock = await ev(`document.querySelector('#evidence [data-ev="lock"]')?.textContent ?? null`);
		await ev(`document.querySelector("#runtime-btn").click(), true`); await wait(100);
		return { ...(await room(w)), evLock, lockTitle: lockT === `lock held by ${LONG}`, watch: await ev(`document.querySelector("#watch-tag")?.textContent ?? null`), mock: await ev(`!!document.querySelector("#mock-tag")`),
			reviews: await ev(`document.querySelector("#reviews-btn")?.textContent ?? null`),
			// the ⌘K button (Task 6): on show, enabled, wholly inside the header
			palette: await ev(`(() => { const b = document.querySelector("#palette-btn"), r = b?.getBoundingClientRect(), hb = document.querySelector("header.top").getBoundingClientRect(); return !!b && !b.disabled && b.getClientRects().length > 0 && r.left >= hb.left - 0.5 && r.right <= hb.right + 0.5; })()`) };
	};
	const wide = await at(2560), mid = await at(1440), zero = await at(1440, true), narrow = await at(1180); // (zero: Atlas Task 6)
	check("chips: at 2560 px every chip fits (no +N), with the long lock holder, a Watch count and the mock-up tag", ok(wide) && wide.off.length === 0 && wide.more === null && wide.lockTitle && wide.watch === "watch · 1" && wide.mock, JSON.stringify(wide));
	check("chips: at 1440 px the chips on show fit without overlap or clipping, and any that cannot are summarised by +N", ok(mid) && mid.lockTitle && mid.mock, JSON.stringify(mid));
	// Ruling FR-A3 (was T4-a): at 1440 px in this setup at most 2 chips go under +N (the model first, then the idle agent chip), never
	// approvals, the window or the lock; the lock shows a shortened holder and its whole text is in the +N list and the evidence panel.
	check("chips: at 1440 px at most 2 chips are under +N (model first; never the agent chip: Task 22), and approvals, window, lock and Watch stay on show (ruling FR-A3)",
		fr3(mid), JSON.stringify({ off: mid.offIds, safeHidden: mid.safeHidden, more: mid.more }));
	// Atlas Task 6 (the lead's ruling T4-a, carried): the enabled ⌘K button pushes no safety chip under +N, with 1 review pending and
	// with 0 (#reviews-btn is always on show, reading "reviews · 0").
	const t4a = (x) => ok(x) && fr3(x) && x.palette === true;
	check("chips: at 1440 px with the ⌘K button enabled, at most 2 chips are under +N and approvals, window and lock stay on show, with 1 review pending and with 0 (ruling T4-a)",
		t4a(mid) && mid.reviews === "reviews · 1" && t4a(zero) && zero.reviews === "reviews · 0", JSON.stringify({ mid: { off: mid.off, safe: mid.safeHidden, reviews: mid.reviews, palette: mid.palette }, zero: { off: zero.off, safe: zero.safeHidden, reviews: zero.reviews, palette: zero.palette, fits: zero.headerFits } }));
	check("chips: the shortened lock holder's whole text is in the +N list and the evidence panel (ruling T4-a)",
		mid.detail === `lock held by ${LONG}` && mid.evLock?.includes(LONG) === true, JSON.stringify({ detail: mid.detail, evLock: mid.evLock }));
	check("chips: at 1180 px the overflow is summarised (+N lists the chips that do not fit, the model first; the stream chip stays)", ok(narrow) && narrow.off.length > 0
		&& narrow.offIds.includes("chip-model") && (await ev(`!document.querySelector("#chip-stream").classList.contains("chip-off")`)) === true, JSON.stringify(narrow));
	// +N opens the rest (a disclosure), Esc closes it.
	await ev(`document.querySelector("#chip-more")?.click(), true`); await wait(150);
	const opened = { exp: await ev(`document.querySelector("#chip-more")?.getAttribute("aria-expanded") ?? null`), shown: await ev(`!document.querySelector("#chip-overflow")?.hidden`) };
	await key("Escape"); await wait(150);
	check("chips: +N is a disclosure that shows the summarised chips, and Esc closes it", opened.exp === "true" && opened.shown === true && (await ev(`document.querySelector("#chip-overflow").hidden`)) === true, JSON.stringify(opened));
	await send("Emulation.clearDeviceMetricsOverride"); await wait(300);
});

await t3section("scene: stale vm-stats", async () => {
	// vm-stats failing for 4 minutes (simFailing through failView, then the page's clock moved on by 4 min: ages jump without a
	// real wait): the block whose figures are now 4 minutes old says so on its label, its traffic flow stops, and the caption
	// says the flow data is stale.
	await go(`file://${MOCK}#theme=dark&tab=environment&dock=agent`, 6000);
	for (let t0 = Date.now(); Date.now() - t0 < 15_000 && Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? 0`)) === 0; ) await wait(500);
	const before = { flows: Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? -1`)), cap: await ev(`document.querySelector("#s3-caption")?.textContent ?? ""`) };
	await ev(`window.__mock.failView("vm-stats", true)`); await wait(1500);
	await ev(`window.__mock.shiftClock(4 * 60_000 + 5000)`); await wait(2500);
	const after = { flows: Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? -1`)), cap: await ev(`document.querySelector("#s3-caption")?.textContent ?? ""`),
		ages: await ev(`[...document.querySelectorAll(".s3-lbl.vm .age")].map((e) => e.textContent).filter(Boolean).join("|")`) };
	await ev(`window.__mock.failView("vm-stats", false)`);
	check("scene: with vm-stats failing for 4 minutes (simFailing), a block's label reads '4 min old', its flow stops and the caption says 'flow data stale'",
		before.flows > 0 && !/flow data stale/.test(before.cap) && after.ages.split("|").includes("4 min old") && after.flows === 0 && /flow data stale/.test(after.cap), JSON.stringify({ before, after }));
});

await t3section("final review A2: scene ages past 3 minutes whatever the round, and missing readings (ruling T-fresh)", async () => {
	// With vm-stats reads WORKING, one guest per 10 s tick makes a 29-guest round several minutes long. A sample older than 3
	// minutes must say its age in words on its label and its card, whatever the round (the flow keeps moving within twice the
	// round, disclosed); the caption states the round. A reading the answer does not carry is "no sample", never 0.
	await go(`file://${MOCK}#theme=dark&tab=environment&dock=agent`, 6000);
	for (let t0 = Date.now(); Date.now() - t0 < 15_000 && Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? 0`)) === 0; ) await wait(500);
	const cap = await ev(`document.querySelector("#s3-caption")?.textContent ?? ""`);
	// A sampled guest: the first label whose card carries a cpu row.
	const cardOf = (name) => ev(`(() => { const b = [...document.querySelectorAll(".s3-lbl.vm")].find((x) => x.querySelector(".n")?.textContent === ${JSON.stringify(name)}); b?.click(); const t = document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""; return t; })()`);
	const sampled = await ev(`(() => { for (const b of document.querySelectorAll(".s3-lbl.vm")) { b.click(); const t = document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""; if (t.includes("cpu (1 min)")) return b.querySelector(".n")?.textContent ?? null; } return null; })()`);
	await key("Escape"); await wait(200);
	await ev(`window.__mock.shiftClock(200_000)`); await wait(2500);
	const aged = { ages: await ev(`[...document.querySelectorAll(".s3-lbl.vm .age")].map((e) => e.textContent).filter(Boolean)`), flows: Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? -1`)), card: sampled ? await cardOf(sampled) : "" };
	await key("Escape"); await wait(200);
	check("final review A2: the caption states the vm-stats round", /vm-stats: one guest every 10 s, \d+ s a round/.test(cap), cap);
	check("final review A2: with reads working, a sample older than 3 minutes says its age on its label and card, and its flow still moves within twice the round",
		sampled !== null && aged.ages.includes("3 min old") && aged.flows > 0 && /cpu \(1 min\).*sample 3 min old/.test(aged.card), JSON.stringify({ sampled, ...aged, card: aged.card.slice(0, 400) }));
	// Missing net readings: the next samples carry none.
	await ev(`(window.__mock.statsVariant.v = "nonet", true)`); await wait(12_500);
	const nonet = await ev(`(() => { for (const b of document.querySelectorAll(".s3-lbl.vm")) { b.click(); const t = document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""; if (/net ↑no sample/.test(t)) return t; } return null; })()`);
	await key("Escape"); await ev(`(window.__mock.statsVariant.v = "ok", true)`);
	check("final review A2: a reading the answer did not carry is 'no sample' on the card, never 0.00", typeof nonet === "string" && /net ↑no sample ↓no sample MiB\/s/.test(nonet) && !/↑0\.00 ↓0\.00/.test(nonet), String(nonet).slice(0, 300));
});
await t3section("evidence", async () => {
	// The runtime evidence: a disclosure under the stream and agent chips. Plans: one just executed (no inventory after it yet),
	// one with no end time at all, and the fixture's older ones (the inventory was collected after them).
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	const nowIso = await ev(`new Date().toISOString()`);
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: "p-t4justdone01", verb: "vm_clean_reboot", status: "done", summary: "T4 reboot web-03", created: ${JSON.stringify(nowIso)}, decision: { at: ${JSON.stringify(nowIso)} }, final_at: ${JSON.stringify(nowIso)} },
		{ id: "p-t4notime0001", verb: "snapshot_create", status: "done", summary: "T4 snapshot with no time", created: null }), document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2000);
	await ev(`document.querySelector("#runtime-btn")?.click(), true`); await wait(300);
	// (the approvals job may have been mid-read when the event came: wait for its next read, at most 12 s)
	for (let t0 = Date.now(); Date.now() - t0 < 12_000 && !(await ev(`/T4 snapshot with no time/.test(document.querySelector("#evidence")?.textContent ?? "")`)); ) await wait(500);
	const ev1 = await ev(`(() => { const e = document.querySelector("#evidence"); if (!e || e.hidden) return null; const row = (k) => e.querySelector('[data-ev="' + k + '"]')?.textContent ?? null;
		const plan = (s) => [...e.querySelectorAll(".ev-plan")].find((p) => p.textContent.includes(s))?.textContent ?? null;
		return { exp: document.querySelector("#runtime-btn").getAttribute("aria-expanded"), stream: row("stream"), agent: row("agent"), busy: row("busy"), model: row("model"), just: plan("T4 reboot web-03"), notime: plan("T4 snapshot with no time"), old: plan("Patch web-02") }; })()`);
	check("evidence: the panel lists stream state with last event time, agent state from live, busy from /api/status with its read time, the model, and recent executed plans with 'verification pending' until the inventory is newer than the execution",
		!!ev1 && ev1.exp === "true" && /live/.test(ev1.stream ?? "") && /last event \d\d:\d\d:\d\d/.test(ev1.stream ?? "") && /idle/.test(ev1.agent ?? "") && /no \(\/api\/status, read \d\d:\d\d:\d\d\)/.test(ev1.busy ?? "")
		&& /local-llm:27b/.test(ev1.model ?? "") && /verification pending/.test(ev1.just ?? "") && /verification time unknown/.test(ev1.notime ?? "") && /inventory read after it/.test(ev1.old ?? ""), JSON.stringify(ev1));
	// The inventory is collected after the plan: the next fleet read moves it from pending to read.
	await ev(`(window.__mock.inventory.generated_at = new Date(Date.now() + 1000).toISOString(), document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500);
	const just2 = await ev(`[...document.querySelectorAll("#evidence .ev-plan")].find((p) => p.textContent.includes("T4 reboot web-03"))?.textContent ?? null`);
	check("evidence: once the inventory is newer than the plan's end, the plan reads 'inventory read after it'", /inventory read after it/.test(just2 ?? ""), just2 ?? "no row");
	await key("Escape"); await wait(150);
	check("evidence: Esc closes the panel and focus returns to its button", (await ev(`document.querySelector("#evidence").hidden`)) === true && (await ev(`document.activeElement?.id ?? null`)) === "runtime-btn");
});

// ---- Atlas phase 1 Task 5: the reviews tray (spec §4.1 and §12, 001-05; ruling T5-a) ---------------------------------------------
// The header's #reviews-btn (it replaced Task 4's #approval-tag: one item, in the safety set that folds last) opens a non-modal
// popover #reviews-tray holding #approvals (the existing cards: deny, withdraw, revoke and Stop unchanged). The tray says how current
// it is; cards are keyed by plan id + digest; recent plans show decision, execution and verification on separate lines; the Agent
// dock has a one-line strip #review-strip (a reserved row: the transcript never moves) and a sleeping tool pulses the count once.
const T5_TRAY = `document.querySelector("#reviews-tray")`;
const t5open = async () => { if (await ev(`${T5_TRAY}?.hidden !== false`)) { await ev(`document.querySelector("#reviews-btn").click(), true`); await wait(200); } };
const t5wake = async (ms = 2000) => { await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(ms); };
await t3section("reviews: header and tray", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	const b0 = await ev(`(() => { const b = document.querySelector("#reviews-btn"); if (!b) return null; return { text: b.textContent, inRow: b.parentElement?.id === "status-tags", shown: b.getClientRects().length > 0 && !b.classList.contains("chip-off"), rank: b.dataset.rank, exp: b.getAttribute("aria-expanded"), ctl: b.getAttribute("aria-controls"), old: !!document.querySelector("#approval-tag") }; })()`);
	// With nothing pending the button stays (the tray still holds Stop, revoke and withdraw), and says 0.
	await ev(`(window.__t5pending = window.__mock.misc.approvals.pending, window.__mock.misc.approvals.pending = [], true)`); await t5wake();
	const b1 = await ev(`(() => { const b = document.querySelector("#reviews-btn"); return { text: b.textContent, shown: b.getClientRects().length > 0 && !b.classList.contains("chip-off") }; })()`);
	await ev(`(window.__mock.misc.approvals.pending = window.__t5pending, true)`); await t5wake();
	check("reviews: the header button shows the pending count and stays in the header",
		!!b0 && b0.text === "reviews · 1" && b0.inRow && b0.shown && b0.rank === "10" && b0.exp === "false" && b0.ctl === "reviews-tray" && !b0.old && b1.text === "reviews · 0" && b1.shown
		&& (await ev(`document.querySelector("#reviews-btn").textContent`)) === "reviews · 1", JSON.stringify({ b0, b1 }));
	// The tray: a non-modal popover (aria-expanded), opened by the button; Esc closes it and the focus returns to the button.
	await ev(`(document.querySelector("#reviews-btn").focus(), document.querySelector("#reviews-btn").click(), true)`); await wait(200);
	const o = await ev(`(() => { const t = ${T5_TRAY}; return { exp: document.querySelector("#reviews-btn").getAttribute("aria-expanded"), shown: !!t && !t.hidden && t.getClientRects().length > 0, holds: !!t?.querySelector("#approvals"), modal: t?.getAttribute("aria-modal") ?? null,
		card: (() => { const c = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); return !!c && c.getClientRects().length > 0 && [...c.querySelectorAll("button")].some((x) => x.textContent === "deny"); })() }; })()`);
	await key("Escape"); await wait(150);
	const s = { exp: await ev(`document.querySelector("#reviews-btn").getAttribute("aria-expanded")`), hidden: await ev(`${T5_TRAY}.hidden`), focus: await ev(`document.activeElement?.id ?? null`) };
	check("reviews: the button opens the tray (a non-modal popover holding #approvals with the cards on show); Esc closes it and focus returns to the button",
		o.exp === "true" && o.shown && o.holds && o.modal !== "true" && o.card && s.exp === "false" && s.hidden === true && s.focus === "reviews-btn", JSON.stringify({ o, s }));
});
await t3section("reviews: currency line", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await t5open();
	const c0 = await ev(`document.querySelector("#reviews-tray .reviews-currency")?.textContent ?? null`);
	await ev(`window.__mock.failApprovals(true)`); await t5wake(2500);
	const c1 = await ev(`document.querySelector("#reviews-tray .reviews-currency")?.textContent ?? null`);
	await ev(`window.__mock.failApprovals(false)`); await t5wake(2500);
	const c2 = await ev(`document.querySelector("#reviews-tray .reviews-currency")?.textContent ?? null`);
	const good = /^current broker record, read (\d\d:\d\d:\d\d)$/.exec(c0 ?? "");
	check("reviews: the tray says 'current broker record, read HH:MM:SS'; after a failed read it says when the last good read was",
		!!good && /^the broker record could not be read at \d\d:\d\d:\d\d; last good read \d\d:\d\d:\d\d$/.test(c1 ?? "") && (c1 ?? "").endsWith(`last good read ${good[1]}`) && /^current broker record, read \d\d:\d\d:\d\d$/.test(c2 ?? ""), JSON.stringify([c0, c1, c2]));
});
await t3section("reviews: cards keyed by plan id + digest", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await t5open();
	const card = `document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]')`;
	await ev(`(${card}.__t5 = 1, true)`); await t5wake();
	const same = await ev(`${card}?.__t5 === 1 && !${card}.querySelector(".changed-note")`);
	const NEW = "abcdef01" + "23".repeat(28);
	await ev(`window.__mock.setDigest("p-7f31aa00bb", ${JSON.stringify(NEW)})`); await t5wake();
	const after = await ev(`(() => { const c = ${card}; if (!c) return null; const d = [...c.querySelectorAll(".meta-row")].find((r) => r.querySelector("dt")?.textContent === "digest")?.querySelector("dd")?.textContent;
		return { fresh: c.__t5 !== 1, key: c.dataset.key, digest: d, note: c.querySelector(".changed-note")?.textContent ?? null, link: /abcdef01/.test(c.querySelector(".broker-link")?.textContent ?? ""), count: document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"]').length }; })()`);
	await t5wake();
	const sticky = await ev(`/changed since this page first read it/.test(${card}?.querySelector(".changed-note")?.textContent ?? "")`);
	check("reviews: a card is keyed by plan id + digest: a changed digest replaces the card with 'changed since this page first read it'",
		same === true && !!after && after.fresh && after.key === `p-7f31aa00bb:abcdef01` && after.digest === "abcdef01" && /changed since this page first read it/.test(after.note ?? "") && /5e0d2c7a/.test(after.note ?? "") && after.link && after.count === 1 && sticky,
		JSON.stringify({ same, after, sticky }));
});
await t3section("reviews: decision, execution and verification", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	const nowIso = await ev(`new Date().toISOString()`);
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: "p-t5justdone01", verb: "vm_clean_reboot", status: "done", summary: "T5 reboot web-03", created: ${JSON.stringify(nowIso)}, decision: { at: ${JSON.stringify(nowIso)} }, final_at: ${JSON.stringify(nowIso)} }), true)`);
	await t5wake(); await t5open();
	await ev(`(document.querySelector("#approvals .recent-plans").open = true, true)`); await wait(150);
	const lines = (id) => ev(`(() => { const r = document.querySelector('#approvals .recent-plans [data-plan="${id}"]'); if (!r) return null; const g = (c) => r.querySelector(c);
		const els = [g(".rv-decision"), g(".rv-exec"), g(".rv-verify")]; if (els.some((e) => !e)) return { missing: true };
		const tops = els.map((e) => Math.round(e.getBoundingClientRect().top));
		return { decision: els[0].textContent, exec: els[1].textContent, verify: els[2].textContent, separate: tops[0] < tops[1] && tops[1] < tops[2] }; })()`);
	const l0 = await lines("p-t5justdone01");
	await ev(`(window.__mock.inventory.generated_at = new Date(Date.now() + 1000).toISOString(), true)`); await t5wake(2500);
	const l1 = await lines("p-t5justdone01");
	check("reviews: decision, execution and verification are separate lines; an executed plan reads 'executed · verification pending' until the inventory is newer",
		!!l0 && l0.separate && /^approved \d\d:\d\d$/.test(l0.decision) && /^executed \d\d:\d\d$/.test(l0.exec) && l0.verify === "verification pending" && `${l0.exec.split(" ")[0]} · ${l0.verify}` === "executed · verification pending"
		&& !!l1 && /^inventory read after it \(\d\d:\d\d\)$/.test(l1.verify), JSON.stringify({ l0, l1 }));
});
await t3section("reviews: dock strip", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await ev(`(window.__t5pending = window.__mock.misc.approvals.pending, window.__mock.misc.approvals.pending = [], true)`); await t5wake();
	const top0 = await ev(`document.querySelector("#transcript").getBoundingClientRect().top`);
	const s0 = await ev(`document.querySelector("#review-strip")?.textContent ?? null`);
	await ev(`(window.__mock.misc.approvals.pending = window.__t5pending, true)`); await t5wake();
	const top1 = await ev(`document.querySelector("#transcript").getBoundingClientRect().top`);
	const s1 = await ev(`document.querySelector("#review-strip")?.textContent ?? null`);
	const above = await ev(`document.querySelector("#review-strip").getBoundingClientRect().bottom <= document.querySelector("#transcript").getBoundingClientRect().top + 0.5`);
	await ev(`document.querySelector("#review-strip button")?.click(), true`); await wait(200);
	const opened = await ev(`${T5_TRAY}.hidden === false && document.querySelector("#reviews-btn").getAttribute("aria-expanded") === "true"`);
	check("reviews: the dock strip reads '1 review waiting: <summary> → open' and the transcript's top does not move when it appears",
		s0 === "no reviews waiting" && /^1 review waiting: Reboot db-01 to finish the kernel update.* → open$/.test(s1 ?? "") && Math.abs(top1 - top0) < 0.5 && above && opened, JSON.stringify({ s0, s1, top0, top1, above, opened }));
});
await t3section("reviews: the count pulses once", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await ev(`(window.__t5anims = 0, document.querySelector("#reviews-btn").addEventListener("animationstart", () => { window.__t5anims++; }), true)`);
	const conv = await ev(`document.querySelector("#conv-title")?.textContent ?? "ops"`);
	const sleeping = { busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] };
	await ev(`window.__mock.streamRun(${JSON.stringify(conv)}, ${JSON.stringify([0, 2500, 5000, 7500].map((at) => ({ at, ...sleeping })))})`);
	await wait(10_500);
	const n = await ev(`window.__t5anims`), running = await ev(`document.querySelector("#reviews-btn").getAnimations().length`);
	await ev(`window.__mock.streamRun(${JSON.stringify(conv)}, [{ at: 0, busy: false }])`); await wait(500);
	check("reviews: a sleeping tool pulses the count once (one animation, none after 10 s)", n === 1 && running === 0, JSON.stringify({ animations: n, running }));
});
await t3section("reviews: links", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await ev(`(window.__mock.misc.approvals.pending.push({ ...window.__mock.misc.approvals.pending[0], id: "p-T5 bad/shape", summary: "T5 plan id of another shape" }), true)`);
	await t5wake(); await t5open();
	const l = await ev(`(() => { const zones = [document.querySelector("#reviews-tray"), document.querySelector("#review-strip"), document.querySelector("#reviews-btn")];
		const links = zones.flatMap((z) => [...z.querySelectorAll("a")]);
		const bad = links.filter((a) => { const m = /^http:\\/\\/localhost:8471\\/approve\\/(p-[a-z0-9]{10,40})$/.exec(a.getAttribute("href") ?? ""); return !m || a.closest("[data-plan]")?.dataset.plan !== m[1]; }).map((a) => a.getAttribute("href"));
		const approveBtn = zones.flatMap((z) => [...z.querySelectorAll("button")]).concat(zones[2]).filter((b) => /approve|touch id/i.test(b.textContent)).map((b) => b.textContent);
		const odd = document.querySelector('#approvals .plan[data-plan="p-T5 bad/shape"]');
		return { links: links.length, bad, approveBtn, odd: !!odd, oddLink: odd ? odd.querySelectorAll("a").length : -1 }; })()`);
	check("reviews: no approve button, the only link is the broker window for a PLAN_ID_RE id",
		l.links >= 1 && l.bad.length === 0 && l.approveBtn.length === 0 && l.odd && l.oddLink === 0, JSON.stringify(l));
});
await t3section("reviews: openReview", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await ev(`window.__mock.openReview("p-7f31aa00bb")`); await wait(1500);
	const a = await ev(`(() => { const c = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); const t = ${T5_TRAY}; return { open: !t.hidden, focused: document.activeElement === c, note: t.querySelector(".reviews-note")?.textContent ?? "" }; })()`);
	await ev(`(document.querySelector("#reviews-btn").click(), true)`); await wait(150);
	// (the fixture's own recent ids are short placeholders, not of the broker's shape: an invented one of the right shape)
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: "p-t5denied0001", verb: "vm_clean_shutdown", status: "denied", summary: "T5 shut down web-04", created: new Date().toISOString(), decision: { at: new Date().toISOString() } }), true)`);
	const denied = "p-t5denied0001";
	await ev(`window.__mock.openReview(${JSON.stringify(denied)})`); await wait(1500);
	const b = await ev(`${T5_TRAY}.querySelector(".reviews-note")?.textContent ?? ""`);
	await ev(`window.__mock.openReview("p-t5unknown0001")`); await wait(1500);
	const c = await ev(`${T5_TRAY}.querySelector(".reviews-note")?.textContent ?? ""`);
	await ev(`window.__mock.openReview("not a plan")`); await wait(800);
	const d = await ev(`${T5_TRAY}.querySelector(".reviews-note")?.textContent ?? ""`);
	check("reviews: openReview opens the tray at the card, or says the plan is no longer pending (with its status), or not in the current list",
		a.open && a.focused && a.note === "" && !!denied && new RegExp(`^${denied} is no longer pending \\(\\w+\\)$`).test(b) && c === "p-t5unknown0001 is not in the current list" && d === "not a plan id",
		JSON.stringify({ a, denied, b, c, d }));
});

// Task 5 fix round 1 (review I2): the existing deny flow, run again with the tray OPEN: the card kept (the same node, buttons
// disabled) across a refresh while the deny is in flight, the outcome on show in the open tray, then the plan under recent
// decisions with its decision line.
await t3section("reviews: deny with the tray open", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await t5open();
	const card = `document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]')`;
	await ev(`(${card}.__t5 = 1, window.__mock.postDelay(1500), true)`);
	await ev(`[...${card}.querySelectorAll("button")].find((b) => b.textContent === "deny").click(), true`); await wait(300);
	await t5wake(600); // a refresh while the deny is in flight
	const busy = await ev(`(() => { const c = ${card}; return !!c && c.__t5 === 1 && [...c.querySelectorAll("button")].every((b) => b.disabled) && c.getClientRects().length > 0; })()`);
	let outcome = "";
	for (let t0 = Date.now(); Date.now() - t0 < 5000 && !/Denied/.test(outcome); await wait(100)) outcome = await ev(`${card}?.querySelector(".outcome")?.textContent ?? ""`);
	const trayOpen = await ev(`${T5_TRAY}.hidden === false`);
	await ev(`window.__mock.postDelay(0)`); await wait(2500); // the card's own refresh 1.5 s after the answer
	await ev(`(document.querySelector("#approvals .recent-plans").open = true, true)`); await wait(150);
	const rec = await ev(`(() => { const r = [...document.querySelectorAll('#approvals .recent-plans .rv-plan')].find((x) => x.dataset.plan === "p-7f31aa00bb"); return r ? { text: r.querySelector(".rv-summary")?.textContent ?? "", decision: r.querySelector(".rv-decision")?.textContent ?? "", shown: r.getClientRects().length > 0 } : null; })()`);
	check("reviews: with the tray open, deny keeps its busy card across a refresh, reports the outcome, and the plan moves to recent decisions",
		busy && /Denied \(denied\)\. Nothing was changed\./.test(outcome) && trayOpen && !!rec && /Reboot db-01/.test(rec.text) && /^denied \d\d:\d\d$/.test(rec.decision) && rec.shown
		&& (await ev(`!${card}`)) === true, JSON.stringify({ busy, outcome, trayOpen, rec }));
});
// Task 5 fix round 1 (review I1): a failed Revoke or Withdraw gives its button back and says why, as deny and Stop do, even
// though reviews.js keeps the window card and the recent block while their contents are unchanged.
await t3section("reviews: a failed revoke or withdraw", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: "p-t5approved01", verb: "vm_clean_reboot", status: "approved", summary: "T5 approved, not started", created: new Date().toISOString(), decision: { at: new Date().toISOString() } }), true)`);
	await t5wake(); await t5open();
	await ev(`window.__mock.failPost("/api/delegations/", true)`);
	const rv = `[...document.querySelectorAll("#approvals article.plan.window button")].find((b) => b.textContent === "revoke now")`;
	await ev(`${rv}.click(), true`); await wait(1200);
	const r1 = await ev(`(() => { const b = ${rv}; return { enabled: !!b && !b.disabled, error: b?.closest("article")?.querySelector(".act-outcome")?.textContent ?? "" }; })()`);
	await t5wake();
	const r2 = await ev(`(() => { const b = ${rv}; return !!b && !b.disabled; })()`);
	await ev(`window.__mock.failPost("/api/delegations/", false)`);
	check("reviews: a failed revoke gives the button back and shows the error (also after a refresh that keeps the card)",
		r1.enabled && /^Not done: /.test(r1.error) && r2, JSON.stringify({ r1, r2 }));
	await ev(`(document.querySelector("#approvals .recent-plans").open = true, window.__mock.failPost("/api/approvals/", true), true)`); await wait(150);
	const wd = `[...document.querySelectorAll('#approvals .recent-plans .rv-plan')].find((x) => x.dataset.plan === "p-t5approved01")`;
	await ev(`[...${wd}.querySelectorAll("button")].find((b) => b.textContent === "withdraw").click(), true`); await wait(1200);
	const w1 = await ev(`(() => { const r = ${wd}; const b = r && [...r.querySelectorAll("button")].find((x) => x.textContent === "withdraw"); return { enabled: !!b && !b.disabled, error: r?.querySelector(".act-outcome")?.textContent ?? "" }; })()`);
	await t5wake();
	const w2 = await ev(`(() => { const r = ${wd}; const b = r && [...r.querySelectorAll("button")].find((x) => x.textContent === "withdraw"); return !!b && !b.disabled; })()`);
	await ev(`window.__mock.failPost("/api/approvals/", false)`);
	check("reviews: a failed withdraw gives the button back and shows the error (also after a refresh that keeps the block)",
		w1.enabled && /^Not done: /.test(w1.error) && w2, JSON.stringify({ w1, w2 }));
});

// ---- T6 BEGIN: Atlas phase 1 Task 6, the command palette (web/palette.js; spec §4.1, §9) --------------------------------------
// ⌘K / Ctrl-K (or the header's ⌘K button) opens a modal dialog #palette: a combobox field #palette-q over a listbox #palette-list
// whose options carry data-kind (view | action | guest | conversation) and the label as text (.pal-label). It lists views,
// actions, guests and conversations, never reviews or approvals, and links nowhere. Esc closes it and the focus goes back.
const T6_PAL = `document.querySelector("#palette")`;
const t6state = () => ev(`(() => { const p = ${T6_PAL}, d = p?.querySelector('[role="dialog"]'), q = document.querySelector("#palette-q");
	return { shown: !!p && !p.hidden && p.getClientRects().length > 0, modal: d?.getAttribute("aria-modal") ?? null, label: d?.getAttribute("aria-label") ?? null,
		focus: document.activeElement?.id ?? null, combo: q?.getAttribute("role") ?? null, ctl: q?.getAttribute("aria-controls") ?? null,
		listbox: document.querySelector("#palette-list")?.getAttribute("role") ?? null, active: q?.getAttribute("aria-activedescendant") ?? null }; })()`);
const t6opts = () => ev(`[...document.querySelectorAll('#palette-list [role="option"]')].map((o) => ({ kind: o.dataset.kind ?? null, label: o.querySelector(".pal-label")?.textContent ?? null, id: o.id, sel: o.getAttribute("aria-selected") }))`);
// Set the field's text as typing would (one input event); Input.insertText is used where the real typing path matters.
const t6type = async (q) => { await ev(`(() => { const i = document.querySelector("#palette-q"); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await wait(120); };
const t6openKey = async (mod = 4) => { await keyMod("k", mod); await wait(150); };
await t3section("palette: open and close", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(300); // a selection Esc must not clear
	await ev(`(document.querySelector("#focus-toggle").focus(), true)`);
	await t6openKey(4);
	const cmd = await t6state();
	await key("Tab"); await wait(100);
	const tabbed = await ev(`document.activeElement?.id ?? null`);
	await t6openKey(4); // ⌘K again while open: still open, the focus target is not re-recorded
	const again = await t6state();
	await key("Escape"); await wait(150);
	const shut = { ...(await t6state()), insp: await inspTitle() };
	await ev(`(document.querySelector("#prompt").focus(), true)`);
	const v0 = await ev(`document.querySelector("#prompt").value`);
	await t6openKey(2);
	const ctrl = await t6state();
	// (final review D5, A11Y-10: on a Mac, Ctrl-K in the composer's field is "delete to the end of the line" and opens nothing)
	const mac6 = await ev(`/^(mac|iphone|ipad)/i.test(navigator.userAgentData?.platform || navigator.platform || "")`);
	if (ctrl.shown) { await key("Escape"); await wait(150); }
	const shut2 = { ...(await t6state()), value: await ev(`document.querySelector("#prompt").value`) };
	check("palette: Cmd-K (and Ctrl-K, except in a Mac text field) open it with focus in the field; Esc closes and focus returns",
		cmd.shown && cmd.modal === "true" && cmd.label === "Command palette" && cmd.focus === "palette-q" && cmd.combo === "combobox" && cmd.ctl === "palette-list" && cmd.listbox === "listbox"
		&& tabbed === "palette-q" && again.shown && again.focus === "palette-q"
		&& !shut.shown && shut.focus === "focus-toggle" && shut.insp === "db-01"
		&& (mac6 ? !ctrl.shown && ctrl.focus === "prompt" : ctrl.shown && ctrl.focus === "palette-q") && !shut2.shown && shut2.focus === "prompt" && shut2.value === v0,
		JSON.stringify({ cmd, tabbed, again, shut, ctrl, shut2 }));
	// The header's ⌘K button opens it too (enabled, says what it opens).
	const btn = await ev(`(() => { const b = document.querySelector("#palette-btn"); return { disabled: b.disabled, label: b.getAttribute("aria-label"), pop: b.getAttribute("aria-haspopup"), text: b.textContent }; })()`);
	await ev(`(document.querySelector("#palette-btn").focus(), document.querySelector("#palette-btn").click(), true)`); await wait(150);
	const byBtn = await t6state();
	await key("Escape"); await wait(150);
	check("palette: the header's ⌘K button opens it (enabled, aria-haspopup dialog) and Esc gives the focus back to it",
		!btn.disabled && /command palette/i.test(btn.label ?? "") && btn.pop === "dialog" && btn.text === "⌘K" && byBtn.shown && byBtn.focus === "palette-q" && (await ev(`document.activeElement?.id ?? null`)) === "palette-btn",
		JSON.stringify({ btn, byBtn }));
});
await t3section("palette: views", async () => {
	await blur(); await t6openKey(4);
	await send("Input.insertText", { text: "host" }); await wait(150);
	const o = await t6opts(), st = await t6state();
	await key("Enter"); await wait(400);
	check("palette: 'host' lists the Host view; Enter opens it",
		o[0]?.kind === "view" && o[0]?.label === "Host" && o[0]?.sel === "true" && st.active === o[0]?.id && (await viewNow()) === "host" && !(await t6state()).shown,
		JSON.stringify({ first: o[0], active: st.active, view: await viewNow() }));
});
await t3section("palette: guests", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await blur(); await t6openKey(4); await t6type("db-02");
	const o = await t6opts();
	await key("Enter"); await wait(500);
	const after = { sel: await ev(`window.__mock.selection()?.name ?? null`), mode: await dockMode(), title: await inspTitle(), shown: (await t6state()).shown };
	// ↓ moves the active option (aria-activedescendant, aria-selected); Enter runs the one it points at.
	await t6openKey(4); await t6type("web-0");
	const o2 = await t6opts();
	await key("ArrowDown"); await wait(100);
	const st2 = await t6state(), o2b = await t6opts();
	await key("Enter"); await wait(500);
	check("palette: a guest name selects that VM and opens the Inspector",
		o[0]?.kind === "guest" && o[0]?.label === "db-02" && after.sel === "db-02" && after.mode === "inspector" && after.title === "db-02" && !after.shown
		&& o2.length >= 2 && st2.active === o2[1].id && o2b[1].sel === "true" && o2b[0].sel === "false" && (await ev(`window.__mock.selection()?.name ?? null`)) === o2[1].label,
		JSON.stringify({ first: o[0], after, o2: o2.map((x) => x.label), active: st2.active, picked: await ev(`window.__mock.selection()?.name ?? null`) }));
});
await t3section("palette: conversations", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=inspector`, 4500);
	await blur(); await t6openKey(4); await t6type("triage");
	const o = await t6opts();
	const before = await dockMode();
	await key("Enter"); await wait(800);
	check("palette: a conversation name opens it in the Agent dock",
		before === "inspector" && o[0]?.kind === "conversation" && o[0]?.label === "triage" && (await dockMode()) === "agent" && (await ev(`document.querySelector("#conv-title")?.textContent ?? null`)) === "triage",
		JSON.stringify({ first: o[0], before, mode: await dockMode(), title: await ev(`document.querySelector("#conv-title")?.textContent ?? null`) }));
});
await t3section("palette: actions", async () => {
	// Each action: open, type a query, the first option is the action, Enter runs it.
	const runAction = async (q) => { await blur(); await t6openKey(4); await t6type(q); const o = await t6opts(); await key("Enter"); await wait(300); return o[0] ?? null; };
	const got = {};
	got.insp = { o: await runAction("show the inspector"), mode: await dockMode() };
	got.agent = { o: await runAction("show the agent"), mode: await dockMode() };
	got.focusOn = { o: await runAction("focus mode"), hidden: await ev(`document.body.classList.contains("focus-workspace")`) };
	got.focusOff = { o: await runAction("focus mode"), hidden: await ev(`document.body.classList.contains("focus-workspace")`) };
	const th0 = await ev(`document.documentElement.dataset.theme`);
	got.theme = { o: await runAction("theme"), from: th0, to: await ev(`document.documentElement.dataset.theme`) };
	got.motionOff = { o: await runAction("motion"), m: await ev(`document.documentElement.dataset.motion`) };
	got.motionOn = { o: await runAction("motion"), m: await ev(`document.documentElement.dataset.motion`) };
	const kinds = Object.values(got).every((g) => g.o?.kind === "action");
	check("palette: actions (dock agent, dock inspector, focus mode, theme, motion) run",
		kinds && got.insp.mode === "inspector" && got.agent.mode === "agent" && got.focusOn.hidden === true && got.focusOff.hidden === false
		&& got.theme.from === "atlas" && got.theme.to === "light" && got.motionOff.m === "off" && got.motionOn.m === "on",
		JSON.stringify(got));
	await ev(`(document.documentElement.dataset.theme = "atlas", localStorage.setItem("vmh-theme", "atlas"), true)`);
});
await t3section("palette: never reviews", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&vms=60`, 5000);
	const planId = await ev(`window.__mock.misc.approvals.pending[0]?.id ?? null`);
	await blur(); await t6openKey(4);
	const res = {};
	for (const q of ["p-", "approve", "approval", "review", "reviews", "deny", planId]) {
		await t6type(q);
		res[q] = await ev(`(() => { const p = ${T6_PAL}; const opts = [...p.querySelectorAll('[role="option"]')];
			return { n: opts.length, kinds: [...new Set(opts.map((o) => o.dataset.kind))], planLike: opts.filter((o) => /^p-[a-z0-9]{10,40}$/.test(o.querySelector(".pal-label")?.textContent ?? "")).length,
				links: p.querySelectorAll("a, [href]").length, broker: /8471|localhost/.test(p.innerHTML) }; })()`);
	}
	await key("Escape"); await wait(150);
	const okKinds = (r) => r.kinds.every((k) => ["view", "action", "guest", "conversation"].includes(k));
	check("palette: never lists reviews or approvals: 'p-', 'approve', 'review' and a pending plan's id give no review item and no link to the broker origin",
		!!planId && Object.values(res).every((r) => okKinds(r) && r.planLike === 0 && r.links === 0 && !r.broker) && res[planId].n === 0
		&& !res["approve"].kinds.includes("review") && res["p-"].kinds.every((k) => k === "guest" || k === "conversation" || k === "view" || k === "action"),
		JSON.stringify({ planId, res }));
});
await t3section("palette: 60 guests", async () => {
	// (Still on the #vms=60 page.) Every guest is reachable by typing its name: its option is listed (the cap is 50 options).
	const names = await rowNames();
	await blur(); await t6openKey(4);
	const miss = await ev(`(() => { const names = ${JSON.stringify(names)}, i = document.querySelector("#palette-q"), miss = [];
		for (const n of names) { i.value = n; i.dispatchEvent(new Event("input", { bubbles: true }));
			const hit = [...document.querySelectorAll('#palette-list [role="option"][data-kind="guest"]')].some((o) => o.querySelector(".pal-label")?.textContent === n);
			if (!hit) miss.push(n); }
		i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true }));
		return miss; })()`);
	const capped = await ev(`document.querySelectorAll('#palette-list [role="option"]').length`);
	await key("Escape"); await wait(150);
	check("palette: with #vms=60 all 60 guests are reachable", names.length === 60 && miss.length === 0 && capped <= 50, `${names.length} names · missing: ${miss.join(",") || "none"} · empty query lists ${capped}`);
});
await t3section("palette: guests before the fleet was shown", async () => {
	// Started on Host, the fleet model may not be loaded yet: the palette loads it and lists the guests.
	await go(`file://${MOCK}#theme=atlas&tab=host&dock=agent`, 3500);
	const vms0 = await ev(`window.__mock.apiCount("/api/view/vms")`); // 0 here: nothing on Host reads the VM list at start
	await blur(); await t6openKey(4); await t6type("db-01"); await wait(1500); await t6type("db-01");
	const o = await t6opts(), vms1 = await ev(`window.__mock.apiCount("/api/view/vms")`);
	await key("Escape"); await wait(150);
	check("palette: guests are listed even when the console started on another view (the palette reads the fleet model itself)",
		vms0 === 0 && vms1 >= 1 && o.some((x) => x.kind === "guest" && x.label === "db-01"), JSON.stringify({ vms0, vms1, o: o.slice(0, 4) }));
});
// ---- T6 END -----------------------------------------------------------------------------------------------------------------
// ---- T9 BEGIN: the transcript (Atlas phase 2 Task 9) ------------------------------------------------------------------------
// One scroll container (#transcript) follows new entries only while the reader is within 48 px of its bottom; scrolled up, new
// entries leave it where it is and the "N new ↓" pill (#new-pill) counts them; the pill jumps to the bottom and leaves a return
// point (#return-point, "↑ back to #<id>") that takes the reader back to the same first visible entry. Each conversation keeps its
// scroll position across switches; a transient stream drop replays duplicates without moving anything or counting them; a closed
// stream backs off and reconnects with the current after; "load earlier" (#load-earlier, the old gap hint) prepends 100 older
// entries keeping the first visible one where it was; Home/End/PageUp/PageDown scroll it when it has focus; a 200-entry backlog is
// appended in one batch with one layout read; the switcher lists last active, a "new activity" dot and the open conversation's
// running dot. Read through window.__mock.chatStats() (chat.js's counters: batches, layout reads, duplicates dropped).
const T9 = `document.querySelector("#transcript")`;
const t9m = () => ev(`(() => { const t = ${T9}; return { top: t.scrollTop, ch: t.clientHeight, sh: t.scrollHeight }; })()`);
const t9atBottom = async () => { const m = await t9m(); return m.sh - m.ch - m.top <= 2; };
/** The first entry whose bottom is below the box's top edge, with its offset from that edge (px). */
const t9first = () => ev(`(() => { const t = ${T9}, top = t.getBoundingClientRect().top;
	for (const n of t.querySelectorAll("[data-id]")) { const r = n.getBoundingClientRect(); if (r.bottom > top + 1) return { id: Number(n.dataset.id), off: Math.round((r.top - top) * 10) / 10 }; }
	return null; })()`);
const t9pill = () => ev(`(() => { const p = document.querySelector("#new-pill"); return p && !p.hidden && p.getClientRects().length ? p.textContent : null; })()`);
const t9ret = () => ev(`(() => { const p = document.querySelector("#return-point"); return p && !p.hidden && p.getClientRects().length ? p.textContent : null; })()`);
const t9ids = () => ev(`[...document.querySelectorAll("#transcript [data-id]")].map((n) => Number(n.dataset.id))`);
const t9open = async (name, ms = 900) => { await ev(`(() => { const b = document.querySelector('#conv-list button.conv[data-conv="${name}"], #conv-archived-list button.conv[data-conv="${name}"]'); b.click(); return true; })()`); await wait(ms); };
const t9stats = () => ev(`window.__mock.chatStats()`);
/** A fresh page opens the conversation the last page left open (vmh-conv): put ops on show first. */
const t9ops = async () => { if ((await ev(`document.querySelector("#conv-title").textContent`)) !== "ops") { await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("ops", 1200); } };

await t3section("transcript: following, pill and return point", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	await ev(`window.__mock.appendEntries("ops", 40)`); await wait(700);
	check("transcript: at the bottom, new entries keep it at the bottom", await t9atBottom(), JSON.stringify(await t9m()));
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight - t.clientHeight - 300; return true; })()`); await wait(250);
	const s0 = (await t9m()).top;
	await ev(`window.__mock.appendEntries("ops", 5)`); await wait(700);
	const s1 = (await t9m()).top, p1 = await t9pill();
	check("transcript: scrolled up 300 px, 5 new entries leave scrollTop unchanged (±2) and the pill reads '5 new ↓'", Math.abs(s1 - s0) <= 2 && p1 === "5 new ↓", JSON.stringify({ s0, s1, p1 }));
	// Review Focus 1: the stream drops and EventSource reconnects with the ORIGINAL ?after= (0 here: ops was opened fresh), so the
	// server replays every entry; nothing may move, the pill may not count them and no entry may be drawn twice.
	const d0 = (await t9stats()).dups, n0 = (await t9ids()).length;
	await ev(`window.__mock.dropStream("ops", "transient", 800)`); await wait(2000);
	const s2 = (await t9m()).top, p2 = await t9pill(), ids = await t9ids(), d1 = (await t9stats()).dups;
	check("transcript: a transient drop replays duplicates: scrollTop unchanged, the pill count unchanged, no duplicate node",
		Math.abs(s2 - s0) <= 2 && p2 === "5 new ↓" && ids.length === n0 && new Set(ids).size === ids.length && d1 - d0 >= n0, JSON.stringify({ s0, s2, p2, n0, n: ids.length, dupsReplayed: d1 - d0 }));
	const fv = await t9first();
	await ev(`document.querySelector("#new-pill").click(), true`); await wait(500);
	check("transcript: the pill scrolls to the bottom and disappears, and the return point reads '↑ back to #<id>'",
		(await t9atBottom()) && (await t9pill()) === null && (await t9ret()) === `↑ back to #${fv?.id}`, JSON.stringify({ fv, ret: await t9ret(), pill: await t9pill(), m: await t9m() }));
	await ev(`document.querySelector("#return-point").click(), true`); await wait(400);
	const fv2 = await t9first();
	check("transcript: the return point takes the reader back to the same first visible entry", fv2?.id === fv?.id && Math.abs(fv2.off - fv.off) <= 2 && (await t9ret()) === null, JSON.stringify({ fv, fv2 }));
	// Scrolling back to the bottom by hand clears a pill too (following again).
	await ev(`(() => { const t = ${T9}; t.scrollTop = 0; return true; })()`); await wait(200);
	await ev(`window.__mock.appendEntries("ops", 2)`); await wait(600);
	const p3 = await t9pill();
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight; return true; })()`); await wait(300);
	check("transcript: reaching the bottom by hand clears the pill", p3 === "2 new ↓" && (await t9pill()) === null, JSON.stringify({ p3, after: await t9pill() }));
});

await t3section("transcript: keys", async () => {
	// (still on ops, Fleet on show: Home/End are the fleet's keys on the page, never while the transcript has focus)
	await ev(`(document.activeElement?.blur(), true)`); await key("j"); await key("j"); // a fleet cursor that Home/End would move
	const cur0 = await ev(`document.querySelector("tr.vrow.is-cursor")?.dataset.vm ?? null`);
	await ev(`(${T9}.focus(), true)`);
	await key("Home"); await wait(150); const home = (await t9m()).top;
	await key("PageDown"); await wait(150); const pd = await t9m();
	await key("End"); await wait(150); const end = await t9atBottom();
	await key("PageUp"); await wait(150); const pu = await t9m();
	const cur1 = await ev(`document.querySelector("tr.vrow.is-cursor")?.dataset.vm ?? null`);
	check("transcript: Home, End, PageUp and PageDown scroll it when it has focus",
		home === 0 && pd.top > pd.ch * 0.5 && pd.top <= pd.ch && end && pu.sh - pu.ch - pu.top >= pu.ch * 0.5 && cur0 !== null && cur1 === cur0 && (await ev(`document.activeElement?.id`)) === "transcript",
		JSON.stringify({ home, pd, end, pu, cur0, cur1 }));
});

await t3section("transcript: the dock hidden and the live box", async () => {
	// The ResizeObserver's two jobs: a reader scrolled up whose dock is hidden (Inspector shown) while entries arrive finds the same
	// first visible entry and the pill counting them when the Agent comes back; a reader at the bottom stays there when the live
	// box (a multi-line partial answer) takes room from the transcript and an entry follows.
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight - t.clientHeight - 300; return true; })()`); await wait(250);
	const f0 = await t9first();
	await ev(`(document.activeElement?.blur(), true)`); await key("i"); await wait(300);
	const hidden = (await t9m()).ch === 0;
	await ev(`window.__mock.appendEntries("ops", 3)`); await wait(600);
	await key("c"); await wait(500);
	const f1 = await t9first(), p1 = await t9pill();
	check("transcript: hidden behind the Inspector, new entries leave the reader's place and the pill counts them",
		hidden && f1?.id === f0?.id && Math.abs(f1.off - f0.off) <= 2 && p1 === "3 new ↓", JSON.stringify({ hidden, f0, f1, p1 }));
	await ev(`document.querySelector("#new-pill").click(), true`); await wait(300);
	await ev(`document.querySelector("#return-point").hidden || document.querySelector("#return-point").click(), true`); await wait(200);
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight; return true; })()`); await wait(300);
	const ch0 = (await t9m()).ch;
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "one\\ntwo\\nthree\\nfour\\nfive\\nsix" }, { at: 400, entries: [{ role: "assistant", text: "A reply while the live box shows." }] }])`); await wait(1000);
	const m = await t9m(), bottom = await t9atBottom();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(400);
	// (Atlas Task 10: the live box became the activity strip, whose row is reserved: the transcript keeps its height.)
	check("transcript: at the bottom, a run in the activity strip leaves the transcript's height alone and a new entry keeps it at the bottom", m.ch === ch0 && bottom, JSON.stringify({ ch0, m, bottom }));
});

await t3section("transcript: a closed stream", async () => {
	const last = Math.max(...(await t9ids()));
	await ev(`window.__mock.dropStream("ops", "closed")`); await wait(1500);
	const early = await ev(`window.__mock.streamStates().filter((s) => s.conv === "ops" && s.readyState !== 2).length`);
	await wait(3000);
	const st = await ev(`window.__mock.streamStates().filter((s) => s.conv === "ops")`);
	check("transcript: a closed stream backs off and reconnects with the current after",
		early === 0 && st.length === 1 && new URL(st[0].url, "http://x").searchParams.get("after") === String(last), JSON.stringify({ early, st, last }));
});

await t3section("transcript: switching keeps each conversation's place", async () => {
	// ops: somewhere in the middle; long-run: somewhere else; triage: at its bottom (short). Each comes back where it was.
	await ev(`(() => { const t = ${T9}; t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 3); return true; })()`); await wait(250);
	const fOps = await t9first();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("long-run", 1500);
	await ev(`(() => { const t = ${T9}; t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2) + 7; return true; })()`); await wait(250);
	const fLong = await t9first();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("triage");
	const triBottom = await t9atBottom();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("ops");
	const bOps = await t9first();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("long-run", 1200);
	const bLong = await t9first();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("triage");
	const bTri = await t9atBottom();
	check("transcript: each conversation keeps its scroll position across switches",
		fOps && fLong && bOps?.id === fOps.id && Math.abs(bOps.off - fOps.off) <= 2 && bLong?.id === fLong.id && Math.abs(bLong.off - fLong.off) <= 2 && triBottom && bTri,
		JSON.stringify({ fOps, bOps, fLong, bLong, triBottom, bTri }));
});

await t3section("transcript: load earlier and the backlog batch", async () => {
	// A fresh page; a MutationObserver records every batch of entry nodes the transcript receives while long-run opens.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await ev(`(() => { window.__t9batches = []; new MutationObserver((recs) => { for (const r of recs) { const n = [...r.addedNodes].filter((x) => x.dataset?.id).length; if (n) window.__t9batches.push(n); } }).observe(${T9}, { childList: true }); return true; })()`);
	const r0 = (await t9stats()).reads;
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("long-run", 1500);
	const batches = await ev(`window.__t9batches`), st = await t9stats();
	check("transcript: 200-entry backlog is appended in one batch (one layout read)",
		JSON.stringify(batches) === "[200]" && st.lastBatch?.size === 200 && st.lastBatch?.reads === 1, JSON.stringify({ batches, lastBatch: st.lastBatch, readsSinceOpen: st.reads - r0 }));
	const btn = () => ev(`(() => { const b = document.querySelector("#load-earlier"); return b && !b.hidden && b.getClientRects().length ? b.textContent : null; })()`);
	const label0 = await btn();
	await ev(`(() => { const t = ${T9}; t.scrollTop = 140; return true; })()`); await wait(250);
	const steps = [];
	for (let i = 0; i < 3; i++) {
		const f0 = await t9first(), n0 = (await t9ids()).length;
		await ev(`document.querySelector("#load-earlier").click(), true`); await wait(700);
		const f1 = await t9first(), ids = await t9ids();
		steps.push({ f0, f1, added: ids.length - n0, min: Math.min(...ids), sorted: ids.every((x, k) => !k || ids[k - 1] < x), shown: await btn() });
	}
	const okStep = (s) => s.f1?.id === s.f0?.id && Math.abs(s.f1.off - s.f0.off) <= 2 && s.sorted;
	check("load earlier: shown for the long conversation, prepends 100, keeps the first visible entry at the same offset (±2 px), and disappears when more is false",
		/before #251/.test(label0 ?? "") && steps.every(okStep) && steps[0].added === 100 && steps[0].min === 151 && steps[1].added === 100 && steps[1].min === 51 && steps[2].added === 50 && steps[2].min === 1
		&& steps[0].shown !== null && steps[1].shown !== null && steps[2].shown === null, JSON.stringify({ label0, steps }));
	// A short conversation never shows it.
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("triage");
	check("load earlier: not shown for a short conversation", (await btn()) === null);
});

await t3section("switcher", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(200);
	const rows0 = await ev(`[...document.querySelectorAll("#conv-list button.conv")].map((b) => ({ name: b.dataset.conv, ago: b.querySelector(".conv-ago")?.textContent ?? "", dot: !!b.querySelector(".conv-new"), run: !!b.querySelector(".conv-run") }))`);
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150);
	// Activity in a conversation this page is not showing: the next refresh (a wake runs the 30 s job at once) dots it.
	await ev(`window.__mock.post("triage", "Something happened elsewhere", "t9-dot-1")`); await wait(2400);
	await ev(`document.dispatchEvent(new Event("visibilitychange")), true`); await wait(800);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working" }])`); await wait(400);
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(200);
	const rows1 = await ev(`[...document.querySelectorAll("#conv-list button.conv")].map((b) => ({ name: b.dataset.conv, dot: !!b.querySelector(".conv-new"), run: !!b.querySelector(".conv-run") }))`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(400);
	const runOff = await ev(`!document.querySelector("#conv-list .conv-run")`);
	await t9open("triage");
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(200);
	const triDotAfter = await ev(`!!document.querySelector('#conv-list button.conv[data-conv="triage"] .conv-new')`);
	// Select, archive, restore and a new conversation still work (the full checks with their own names run earlier in part 1).
	await ev(`document.querySelector("#conv-select").click(), true`); await wait(100);
	const ticks = await ev(`document.querySelectorAll("#conv-list .conv-row input[type=checkbox]").length`);
	await ev(`document.querySelector('#conv-list .conv-row[data-conv="lab-03-setup"] input').click(), true`);
	await ev(`document.querySelector("#conv-archive").click(), true`); await wait(600);
	const archived = await ev(`!!document.querySelector('#conv-archived-list button.conv[data-conv="lab-03-setup"]')`);
	await ev(`document.querySelector('#conv-archived-list .conv-row[data-conv="lab-03-setup"] input').click(), true`);
	await ev(`document.querySelector("#conv-restore").click(), true`); await wait(600);
	const restored = await ev(`!!document.querySelector('#conv-list button.conv[data-conv="lab-03-setup"]')`);
	await ev(`document.querySelector("#conv-done").click(), true`); await wait(150);
	await ev(`(() => { const i = document.querySelector("#new-conv-name"); i.value = "t9-new"; document.querySelector("#new-conv").requestSubmit(); return true; })()`); await wait(300);
	const newTitle = await ev(`document.querySelector("#conv-title").textContent`);
	const r = (rows, n) => rows.find((x) => x.name === n) ?? {};
	check("switcher: lists conversations with last active; archive, restore, select and new conversation still work",
		rows0.length >= 4 && rows0.every((x) => /ago|never/.test(x.ago)) && rows0.every((x) => !x.dot) && !r(rows0, "ops").run
		&& r(rows1, "triage").dot && !r(rows1, "ops").dot && r(rows1, "ops").run && rows1.filter((x) => x.run).length === 1 && runOff && !triDotAfter
		&& ticks >= 3 && archived && restored && newTitle === "t9-new",
		JSON.stringify({ rows0, rows1, runOff, triDotAfter, ticks, archived, restored, newTitle }));
});
await t3section("transcript: fix round 1", async () => {
	// Review I1: a reader at the bottom who opens a tool result (content grows in place, no scroll event) is no longer at the
	// bottom: the next entry must leave them where they are and count in the pill.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	const big = JSON.stringify(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`vm-${i}`, { pending: i, kernel: "6.12.0" }])));
	await ev(`window.__mock.streamRun("ops", [{ at: 0, entries: [{ role: "toolResult", tool: "vm_inventory", text: ${JSON.stringify(big)} }] }])`); await wait(600);
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight; return true; })()`); await wait(300);
	const atB = await t9atBottom();
	await ev(`(() => { const d = [...document.querySelectorAll("#transcript details.result")].at(-1); d.open = true; return true; })()`); await wait(400);
	const s0 = (await t9m()).top;
	await ev(`window.__mock.appendEntries("ops", 1)`); await wait(700);
	const s1 = (await t9m()).top, p1 = await t9pill();
	check("transcript: opening a tool result at the bottom stops following: the next entry leaves scrollTop unchanged and the pill reads '1 new ↓'",
		atB && Math.abs(s1 - s0) <= 2 && p1 === "1 new ↓", JSON.stringify({ atB, s0, s1, p1 }));

	// Review Minor 2: a hole restart (more than 200 entries arrived while the stream was closed) while "load earlier" is in flight:
	// the stale older page must not be prepended onto the restarted view.
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("long-run", 1500);
	await ev(`window.__mock.entriesDelay(5000)`);
	await ev(`document.querySelector("#load-earlier").click(), true`); await wait(100);
	await ev(`window.__mock.dropStream("long-run", "closed")`);
	await ev(`window.__mock.appendEntries("long-run", 250)`); await wait(6500);
	await ev(`window.__mock.entriesDelay(0)`);
	const ids = await t9ids(), label = await ev(`(() => { const b = document.querySelector("#load-earlier"); return b && !b.hidden ? b.textContent : null; })()`);
	check("load earlier: a view restarted by a gap while older entries were loading drops the stale page (no hole, oldest kept)",
		ids.length === 200 && Math.min(...ids) >= 1000 && ids.every((x, k) => !k || ids[k - 1] < x) && label === `load earlier entries (before #${Math.min(...ids)})`,
		JSON.stringify({ n: ids.length, min: Math.min(...ids), max: Math.max(...ids), label }));

	// Review Minor 1: the agent not answering the list reads at start keeps the remembered conversation (here triage).
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await t9open("triage");
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&convfail=2`, 2500);
	const title = await ev(`document.querySelector("#conv-title").textContent`), stored = await ev(`localStorage.getItem("vmh-conv")`);
	check("switcher: a failed list read at start keeps the remembered conversation (not ops)", title === "triage" && stored === "triage", JSON.stringify({ title, stored }));
});
// ---- T9 END -----------------------------------------------------------------------------------------------------------------
// ---- T10 BEGIN: the activity strip (Atlas phase 2 Task 10) -------------------------------------------------------------------
// The run in progress lives in a transient strip above the composer (#activity), never in the transcript: labelled "agent
// working · not saved yet", the partial rendered as rich text (richtext.js, inert context) at most 4 times a second, the tools as
// rows that go running → finished with an "observed" duration, and the last durable entry ("last saved: agent · #<id> ·
// HH:MM:SS"). Its row is reserved, so the transcript's height never changes. The agent's state word (strip, #run-state and the
// header's agent chip) comes from the live events only: compacting, retrying, "stopped: <reason>", and "unknown (stream
// reconnecting)" after a drop. Read through window.__mock.activityStats() (activity.js's paint counter and times).
const T10S = `document.querySelector("#activity")`;
const t10text = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e && e.getClientRects().length ? e.textContent : null; })()`);
const t10stats = () => ev(`window.__mock.activityStats?.() ?? null`);
const t10chip = () => ev(`document.querySelector("#chip-agent")?.textContent ?? null`);
const t10run = () => ev(`document.querySelector("#run-state")?.textContent ?? null`);
const T10_SAVED_RE = /^last saved: agent · #(\d+) · \d\d:\d\d:\d\d$/;

await t3section("activity: a run in the strip", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	// Every node added to the transcript while the run streams (an entry carries data-id; anything else is a provisional node).
	await ev(`(() => { window.__t10adds = []; new MutationObserver((recs) => { for (const r of recs) for (const n of r.addedNodes) if (n.nodeType === 1) window.__t10adds.push(n.dataset?.id ? Number(n.dataset.id) : "no id: " + n.className); }).observe(${T9}, { childList: true }); return true; })()`);
	const msg0 = await ev(`document.querySelectorAll("#transcript .msg").length`), ch0 = (await t9m()).ch;
	const strip0 = await ev(`(() => { const s = ${T10S}; return s ? Math.round(s.getBoundingClientRect().height) : null; })()`);
	// 40 live events 50 ms apart (20 a second): a growing partial with **bold**; vm_inventory runs for the first second, then leaves
	// the list; a durable assistant entry lands at 1050 ms; busy ends at 2400 ms.
	const steps = Array.from({ length: 40 }, (_, i) => ({ at: i * 50, busy: true, partial: `**Patch levels** first: ${"checked ".repeat(i + 1)}`, tools: i < 20 ? [{ name: "vm_inventory", status: "running" }] : [] }));
	steps.push({ at: 1050, entries: [{ role: "assistant", text: "A durable answer mid-run." }] });
	steps.push({ at: 2400, busy: false });
	const p0 = (await t10stats())?.paints ?? 0;
	await ev(`window.__mock.streamRun("ops", ${JSON.stringify(steps)})`); await wait(600);
	const label = await t10text("#act-label"), strong = await ev(`document.querySelector("#act-partial strong")?.textContent ?? null`);
	const rowRun = await ev(`[...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.textContent)`);
	const ch1 = (await t9m()).ch;
	await wait(800); // 1400 ms: the tool has left the list, the durable entry has landed
	const rowFin = await ev(`[...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.textContent)`);
	const saved = await t10text("#act-saved");
	const lastAgent = await ev(`Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0)`);
	const once = await ev(`(() => { const id = Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0); return document.querySelectorAll('#transcript [data-id="' + id + '"]').length; })()`);
	const midText = await ev(`${T10S}.textContent`);
	await wait(1600); // 3000 ms: busy has ended
	const st = await t10stats(), ch2 = (await t9m()).ch;
	const paints = (st?.paints ?? 0) - p0, times = st?.times ?? [];
	let maxPerSecond = 0;
	for (const t of times) maxPerSecond = Math.max(maxPerSecond, times.filter((x) => x >= t && x < t + 1000).length);
	const endText = await ev(`(${T10S}?.innerText ?? "").trim()`), savedEnd = await t10text("#act-saved");
	const adds = await ev(`window.__t10adds`), msg1 = await ev(`document.querySelectorAll("#transcript .msg").length`);
	check("activity: the strip is labelled 'agent working · not saved yet', shows the partial as rendered markdown (a <strong> from **bold**), at most 4 renders a second",
		label === "agent working · not saved yet" && strong === "Patch levels" && paints >= 3 && maxPerSecond <= 4 && strip0 > 0 && ch1 === ch0 && ch2 === ch0,
		JSON.stringify({ label, strong, paints, maxPerSecond, strip0, ch0, ch1, ch2 }));
	check("activity: tool rows go running → finished with an observed duration",
		rowRun.length === 1 && /^vm_inventory · running · since \d\d:\d\d:\d\d$/.test(rowRun[0]) && rowFin.length === 1 && /^vm_inventory · finished · observed \d+\.\d s$/.test(rowFin[0]),
		JSON.stringify({ rowRun, rowFin }));
	const m = T10_SAVED_RE.exec(saved ?? "");
	check("activity: a durable assistant entry mid-run lands in the transcript once (by id) and the strip says 'last saved: agent · #<id> · HH:MM:SS'",
		!!m && Number(m[1]) === lastAgent && once === 1 && !/A durable answer mid-run/.test(midText ?? ""), JSON.stringify({ saved, lastAgent, once }));
	check("activity: the transcript never holds a provisional node: its .msg count changes only with durable entries",
		adds.length === 1 && adds[0] === lastAgent && msg1 === msg0 + 1, JSON.stringify({ adds, msg0, msg1 }));
	check("activity: when busy ends the strip shows only the last saved line",
		!!savedEnd && endText === savedEnd && T10_SAVED_RE.test(savedEnd), JSON.stringify({ endText, savedEnd }));
});

await t3section("activity: compacting, retry and stopped", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, compacting: "threshold, blocking" }])`); await wait(700);
	const c = { strip: await t10text("#act-state"), chip: await t10chip(), run: await t10run() };
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, retry: "model request timed out" }])`); await wait(700);
	const r = { strip: await t10text("#act-state"), chip: await t10chip(), run: await t10run() };
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false, failure: "aborted: stopped by the owner" }])`); await wait(700);
	const s = { strip: await t10text("#act-state"), chip: await t10chip(), run: await t10run(), saved: await t10text("#act-saved") };
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(700);
	const idle = { chip: await t10chip(), run: await t10run(), state: await t10text("#act-state") };
	check("activity: compacting, retry and 'stopped: <reason>' read as such; the agent chip says the same",
		c.strip === "compacting the conversation (threshold, blocking)" && c.chip === "agent · compacting" && c.run === "compacting"
		&& r.strip === "model request failed, retrying: model request timed out" && r.chip === "agent · retrying" && r.run === "retrying"
		// (the header chip may show its compact form, "agent · stopped", when the header has no room: ruling FR-A3; its title has the whole word)
		&& s.strip === "stopped: aborted: stopped by the owner" && ["agent · stopped: aborted: stopped by the owner", "agent · stopped"].includes(s.chip) && s.run === "stopped: aborted: stopped by the owner"
		&& idle.chip === "agent · idle" && idle.run === "idle" && idle.state === null,
		JSON.stringify({ c, r, s, idle }));
});

await t3section("activity: a stream drop", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Reading the backups", tools: [{ name: "backup_status", status: "running" }] }])`); await wait(700);
	const before = { chip: await t10chip(), run: await t10run() };
	await ev(`window.__mock.dropStream("ops", "transient", 2500)`); await wait(300);
	const during = { chip: await t10chip(), run: await t10run(), state: await t10text("#act-state"), partial: await t10text("#act-partial") };
	await wait(3500);
	const after = { chip: await t10chip(), run: await t10run() };
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(600);
	// (final review A6: the header chip says "unknown" beside the stream chip, which names the reconnect; #run-state says why)
	check("activity: after a stream drop the agent chip says unknown and #run-state 'unknown (stream reconnecting)', not the last state",
		before.chip === "agent · working" && during.chip === "agent · unknown" && during.run === "unknown (stream reconnecting)"
		&& during.state === "unknown until the stream reconnects" && !during.partial && after.chip === "agent · working",
		JSON.stringify({ before, during, after }));
});
await t3section("activity: header room in every agent state (ruling FR-A3; final review A3, A6)", async () => {
	// Ruling FR-A3 (supersedes T4-a's order): in the T4-a setup at 1440 px (the longest lock holder, a Watch count, the mock-up tag) at
	// most 2 chips go under +N, chosen from the model, the agent chip ONLY while idle, health and the mock-up's tag; reviews, window,
	// lock, the Watch problems and the agent chip while consequential (busy, waiting, stopped, unknown) stay on show; nothing on show
	// is clipped or overlaps. One check per state: idle, busy, waiting (a parked change tool), stopped, and stream reconnecting (A6:
	// the stream chip's word is short, so the cap holds here too; the exemption that let this state fold four chips is gone).
	const LONG = "broker-plan:p-t4lockholder000a1x host_maintenance reboot (guests down, XO last, Arc checked)";
	const room = () => ev(`(() => {
		const t = document.querySelector("#status-tags"), r = t.getBoundingClientRect();
		const all = [document.querySelector("#chip-agent"), ...t.querySelectorAll(".chip")].filter(Boolean);
		const on = all.filter((c) => c.getClientRects().length && !c.classList.contains("chip-off")), boxes = on.map((c) => c.getBoundingClientRect());
		const clipped = on.filter((c, i) => (c.id !== "chip-agent" && (boxes[i].left < r.left - 0.5 || boxes[i].right > r.right + 0.5)) || c.scrollWidth > c.clientWidth + 1).map((c) => c.id);
		const overlap = boxes.some((b, i) => boxes.some((o, j) => j > i && b.left < o.right - 0.5 && o.left < b.right - 0.5));
		const off = all.filter((c) => c.classList.contains("chip-off")).map((c) => c.id || "extra");
		const safeHidden = ["reviews-btn", "chip-window", "chip-lock", "watch-tag"].filter((id) => { const c = document.querySelector("#" + id); return !c || c.classList.contains("chip-off") || !c.getClientRects().length; });
		const hb = document.querySelector("header.top").getBoundingClientRect();
		return { off, safeHidden, clipped, overlap, headerFits: document.querySelector("header.top").scrollWidth <= hb.width + 1, agent: document.querySelector("#chip-agent").textContent, agentTitle: document.querySelector("#chip-agent").title, run: document.querySelector("#run-state").textContent, stream: document.querySelector("#chip-stream").textContent, more: document.querySelector("#chip-more").hidden ? null : document.querySelector("#chip-more").textContent };
	})()`);
	// (A consequential agent chip is never folded: when the header has no room for its whole word it shows the compact form,
	// "agent · approval" or "agent · stopped", with the whole word in its title and the dock's #run-state. The whole words at a
	// width with room are checked in "final review A3" at 2560 px.)
	// (Task 22, Codex 004-05: the agent chip never folds, idle included)
	const fine = (x) => x.off.length <= 2 && x.safeHidden.length === 0 && x.clipped.length === 0 && !x.overlap && x.headerFits
		&& x.off.every((id) => ["chip-model", "chip-health", "extra"].includes(id)) && (x.off.length === 0 || x.off.includes("chip-model"));
	await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
	try {
		await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
		await t9ops();
		await ev(`(window.__mock.misc.lock = { held: true, info: { holder: ${JSON.stringify(LONG)} } }, document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1500);
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(700);
		const idle = await room();
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working" }])`); await wait(700);
		const busy = await room();
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }])`); await wait(700);
		const waiting = await room();
		const reason = "max_turns: the run reached its limit of turns before the answer was finished";
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false, failure: ${JSON.stringify(reason)} }])`); await wait(700);
		const stopped = await room();
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working" }])`); await wait(500);
		await ev(`window.__mock.dropStream("ops", "transient", 2500)`); await wait(400);
		const down = await room();
		await wait(3500);
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(500);
		check("activity: at 1440 px with the agent idle at most 2 chips fold (never the agent chip: Task 22) and reviews, window, lock and Watch stay on show", fine(idle) && idle.agent === "agent · idle", JSON.stringify(idle));
		check("activity: at 1440 px with the agent busy the agent chip stays on show and at most 2 chips fold", fine(busy) && busy.agent === "agent · working", JSON.stringify(busy));
		check("activity: at 1440 px with the agent waiting for approval the agent chip stays on show (whole or compact, the whole word in its title and #run-state) and at most 2 chips fold",
			fine(waiting) && ["agent · waiting for approval", "agent · approval"].includes(waiting.agent) && waiting.agentTitle.startsWith("waiting for approval") && waiting.run === "waiting for approval", JSON.stringify(waiting));
		check("activity: at 1440 px a long 'stopped: <reason>' stays on show (cut at 48 characters, or compact) with at most 2 chips folded; #run-state has it cut at 48 and the title whole",
			fine(stopped) && [`agent · ${("stopped: " + reason).slice(0, 47)}…`, "agent · stopped"].includes(stopped.agent) && stopped.agentTitle.startsWith(`stopped: ${reason}`) && stopped.run === `${("stopped: " + reason).slice(0, 47)}…`, JSON.stringify(stopped));
		check("activity: at 1440 px while the stream reconnects at most 2 chips fold too (final review A6: no exemption), the agent chip says unknown and #run-state why",
			fine(down) && down.agent === "agent · unknown" && down.run === "unknown (stream reconnecting)" && /^stream · (reconnecting|↻)$/.test(down.stream), JSON.stringify(down));
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
});
// ---- Atlas final review, group A: authority and freshness (A1, A3-A7) -----------------------------------------------------------
await t3section("final review A1: a failed lock, windows or reviews read is never shown as current", async () => {
	// The broker stops answering the lock, the delegated windows and the plans list. No chip may keep its last answer in normal
	// colours: "lock · unknown", "window · unknown" (the window the last good read listed stays named, marked stale, and the chip does
	// not vanish), "reviews · unknown" (ruling P5-E: was "reviews · ?") and the strip "reviews not read since …"; a good EMPTY windows answer then hides the chip (distinct
	// from a failure). Then the out-of-order case (TRI-7): a newer failed read is not cleared by an older read answering after it.
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	const read = () => ev(`(() => { const t = (id) => { const c = document.querySelector("#" + id); return c ? { text: c.textContent, title: c.title, hidden: c.hidden, warn: c.classList.contains("warn") } : null; };
		return { lock: t("chip-lock"), window: t("chip-window"), reviews: t("reviews-btn"), strip: document.querySelector("#review-strip")?.textContent ?? null, currency: document.querySelector("#reviews-tray .reviews-currency")?.textContent ?? null }; })()`);
	const before = await read();
	await ev(`(window.__mock.failGet("/api/view/lock", 502), window.__mock.failGet("/api/delegations", 502), window.__mock.failApprovals(true), document.dispatchEvent(new Event("visibilitychange")), true)`);
	await wait(2000);
	const failed = await read();
	await ev(`document.querySelector("#chip-window").click(), true`); await wait(200);
	const detail = { exp: await ev(`document.querySelector("#chip-window").getAttribute("aria-expanded")`), text: await ev(`document.querySelector("#window-detail")?.hidden !== false ? null : document.querySelector("#window-detail").textContent`) };
	await key("Escape"); await wait(150);
	check("final review A1: failed lock, windows and reviews reads say so (unknown; P5-E), never the last answer as current",
		before.lock?.text === "lock · free" && before.window?.text === "window · 1" && before.reviews?.text === "reviews · 1"
		&& failed.lock?.text === "lock · unknown" && failed.lock.warn && /could not be read/.test(failed.lock.title) && /last good read \d\d:\d\d: free/.test(failed.lock.title)
		&& failed.window?.text === "window · unknown" && !failed.window.hidden && failed.window.warn && /1 open then/.test(failed.window.title)
		&& failed.reviews?.text === "reviews · unknown" && failed.reviews.warn && /could not be read/.test(failed.reviews.title)
		&& /reviews not read since \d\d:\d\d:\d\d \(1 waiting then\)/.test(failed.strip ?? "") && !/no reviews waiting/.test(failed.strip ?? "")
		&& /delegated windows not read since/.test(failed.currency ?? ""), JSON.stringify({ before, failed }));
	check("final review A1: an open window never vanishes because a read failed: the window chip's detail names the last confirmed window, marked stale",
		detail.exp === "true" && /could not be read/.test(detail.text ?? "") && /"lab-03-setup" may change web-01 without asking until \d\d:\d\d/.test(detail.text ?? ""), JSON.stringify(detail));
	await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.failGet("/api/delegations", 0), window.__mock.failApprovals(false), window.__mock.misc.delegations.forEach((w) => { w.ended = true; }), document.dispatchEvent(new Event("visibilitychange")), true)`);
	await wait(2000);
	const empty = await read();
	await ev(`(window.__mock.misc.delegations.forEach((w) => { delete w.ended; }), true)`);
	check("final review A1: good answers again clear the marks, and a good EMPTY windows answer hides the chip (not a failure)",
		empty.lock?.text === "lock · free" && !empty.lock.warn && empty.window?.hidden === true && empty.reviews?.text === "reviews · 1" && !/not read since/.test(empty.strip ?? ""), JSON.stringify(empty));
	// TRI-7 (out of order): read 1 is slow and succeeds; read 2 starts later and fails first. Read 1's late answer must not say current.
	// (with the page hidden, so no scheduler job lands a good read of its own in between: only these two reads run)
	await ev(`window.__mock.setHidden(true)`); await wait(300);
	await ev(`(window.__mock.delayGet("/api/approvals", 1500), window.__mock.reviewsRead({ windows: false }), true)`); await wait(350);
	await ev(`(window.__mock.delayGet("/api/approvals", 0), window.__mock.failApprovals(true), true)`);
	await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`);
	await ev(`(window.__mock.failApprovals(false), true)`); await wait(1800);
	const order = await read();
	await ev(`window.__mock.setHidden(false)`); await wait(500);
	check("final review A1 (TRI-7): an older read answering after a newer failed one does not clear the failure",
		/could not be read/.test(order.currency ?? "") && order.reviews?.text === "reviews · unknown", JSON.stringify(order));
	// openReview during a failed re-read: the note says the record could not be read; a cached card is not focused as current.
	const pid = await ev(`window.__mock.misc.approvals.pending[0].id`);
	await ev(`(window.__mock.failApprovals(true), true)`);
	await ev(`window.__mock.openReview(${JSON.stringify(pid)}).then(() => true)`); await wait(200);
	const opened = { note: await ev(`document.querySelector("#reviews-tray .reviews-note")?.textContent ?? null`), focus: await ev(`document.activeElement?.dataset?.plan ?? document.activeElement?.id ?? null`) };
	await ev(`window.__mock.openReview("p-zzzzzzzzzzzzzz").then(() => true)`); await wait(200);
	const unknown = await ev(`document.querySelector("#reviews-tray .reviews-note")?.textContent ?? null`);
	await ev(`(window.__mock.failApprovals(false), true)`); await key("Escape");
	check("final review A1 (TRI-7, Codex H3): a plan chip opened during a failed re-read says the broker record could not be read, never 'no longer pending' or 'not in the current list'",
		/could not be read/.test(opened.note ?? "") && /may have changed/.test(opened.note ?? "") && opened.focus !== pid
		&& /could not be read/.test(unknown ?? "") && /not known whether p-zzzzzzzzzzzzzz is pending/.test(unknown ?? "") && !/no longer pending|not in the current list/.test(`${opened.note} ${unknown}`), JSON.stringify({ opened, unknown }));
});
// ---- Atlas Task 19 (Codex 004-01, 004-02, hypotheses 1-2): one authority model for the lock and the plans --------------------
await t3section("Task 19: the lock and the plans say unknown everywhere after a failed read, never the last answer as current", async () => {
	// The header, the scene's broker and agent cards, the broker label and the control flow read ONE model: a failed lock read
	// (from free, from held), and a first-load failure, are "unknown" everywhere with the last good answer and its time, and the
	// control flow does not move. Recovery brings them back into agreement. The plans waiting follow the same rule.
	const card = async (k) => {
		await ev(`(document.querySelector('.s3-lbl[data-key="${k}"]')?.click(), true)`); await wait(450);
		const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? null`);
		await key("Escape"); await wait(150);
		return t;
	};
	const say = async () => {
		const flows = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.flows ?? null)`)) ?? [];
		const ctl = flows.find((f) => f.key === "flow:control") ?? null;
		return { chip: await ev(`document.querySelector("#chip-lock")?.textContent ?? null`), chipTitle: await ev(`document.querySelector("#chip-lock")?.title ?? null`), broker: await card("c:broker"), agent: await card("c:agent"),
			label: await ev(`document.querySelector('.s3-lbl[data-key="c:broker"]')?.getAttribute("aria-label") ?? null`),
			ctl: ctl ? { active: ctl.active, rows: ctl.rows ?? null } : null };
	};
	const rowsText = (s) => JSON.stringify(s.ctl?.rows ?? []);
	// (Re-read the shared sources directly and await them (each read has its own time limit, so this cannot hang), then give the
	// scene its redraw from the vmh:shared event. A bare visibilitychange was used first, but the scheduler skips a job whose run is
	// still in flight, so under load a re-read could silently not happen.)
	const reread = async () => { await ev(`window.__mock.readShared().then(() => true)`); await wait(700); };
	/** Wait (at most ms) until the page expression is true; → whether it became true (a false result fails the check, never hangs). */
	const until = async (expr, ms = 8000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(200)) if (await ev(expr)) return true; return false; };
	const HH = "\\d\\d:\\d\\d";
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 4500);
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await reread();
	const free = await say();
	await ev(`window.__mock.failGet("/api/view/lock", 502)`); await reread();
	const fromFree = await say();
	const unkFree = new RegExp(`unknown \\(last good: free, ${HH}\\)`);
	check("Task 19: start free, fail the lock read → header, broker card, agent card, broker label and control flow all say unknown (last good: free, HH:MM); the control flow does not move",
		free.chip === "lock · free" && /ops lockfree/.test(free.broker ?? "")
		&& fromFree.chip === "lock · unknown" && unkFree.test(fromFree.broker ?? "") && unkFree.test(fromFree.agent ?? "") && unkFree.test(fromFree.label ?? "")
		&& !/ops lockfree/.test(`${fromFree.broker}${fromFree.agent}`) && fromFree.ctl?.active === false && unkFree.test(rowsText(fromFree)) && /unknown/.test(JSON.stringify(fromFree.ctl?.rows?.[0] ?? "")),
		JSON.stringify({ free, fromFree }));
	await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.misc.lock = { held: true, info: { holder: "t19 patch web-01" } }, true)`); await reread();
	const held = await say();
	await ev(`window.__mock.failGet("/api/view/lock", 502)`); await reread();
	const fromHeld = await say();
	const unkHeld = new RegExp(`unknown \\(last good: held by t19 patch web-01, ${HH}\\)`);
	check("Task 19: start held, fail the lock read → all say unknown (last good: held by …, HH:MM) and the control flow stops",
		held.chip === "lock · t19 patch web-01" && held.ctl?.active === true && /held · t19 patch web-01/.test(held.broker ?? "")
		&& fromHeld.chip === "lock · unknown" && unkHeld.test(fromHeld.broker ?? "") && unkHeld.test(fromHeld.agent ?? "") && unkHeld.test(fromHeld.label ?? "")
		&& fromHeld.ctl?.active === false && unkHeld.test(rowsText(fromHeld)),
		JSON.stringify({ held, fromHeld }));
	await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.misc.lock = { held: false }, true)`); await reread();
	const back = await say();
	check("Task 19: recovery restores agreement (header, cards, label and flow all free, no 'unknown')",
		back.chip === "lock · free" && /ops lockfree/.test(back.broker ?? "") && /ops lockfree/.test(back.agent ?? "") && /ops lock free/.test(back.label ?? "")
		&& back.ctl?.active === false && !/unknown/.test(`${back.broker}${back.agent}${back.label}${rowsText(back)}`), JSON.stringify(back));
	// The plans waiting: a failed list read → "unknown, last good N at HH:MM" on the broker card and the control flow's card.
	const n = await ev(`window.__mock.misc.approvals.pending.length`);
	await ev(`window.__mock.failApprovals(true)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(600);
	const plans = await say();
	await ev(`window.__mock.failApprovals(false)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(600);
	const plansBack = await say();
	const unkPlans = new RegExp(`plans waitingunknown, last good ${n} at ${HH}`);
	check("Task 19: a failed plans read says 'unknown, last good N at HH:MM' on the broker card and the flow's card; a good read brings the count back",
		unkPlans.test(plans.broker ?? "") && new RegExp(`unknown, last good ${n} at ${HH}`).test(rowsText(plans)) && /plans waiting/.test(plans.label ?? "") && /unknown/.test(plans.label ?? "")
		&& new RegExp(`plans waiting${n}`).test(plansBack.broker ?? "") && !/unknown/.test(plansBack.broker ?? ""), JSON.stringify({ n, plans, plansBack }));
	// A first-load failure (no good read yet): "unknown (never read)", never "free".
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0&lockfail=1`, 4500);
	const firstRead = await until(`/could not be read/.test(document.querySelector("#chip-lock")?.title ?? "")`); await wait(700);
	const never = await say();
	await ev(`window.__mock.failGet("/api/view/lock", 0)`);
	check("Task 19: a first-load lock failure is 'unknown (never read)' in the header's title, both cards, the label and the flow; never 'free'",
		firstRead && never.chip === "lock · unknown" /* (Task 22, carried from Task 19's review: exactly, never the shortened "…") */ && /no good read yet/.test(never.chipTitle ?? "") && /unknown \(never read\)/.test(never.broker ?? "") && /unknown \(never read\)/.test(never.agent ?? "") && /unknown \(never read\)/.test(never.label ?? "")
		&& never.ctl?.active === false && !/ops lockfree/.test(`${never.broker}${never.agent}`), JSON.stringify(never));
});
await t3section("Task 19: the reviews tray says 'Nothing waits' only after good reads; window reads are ordered; a 404 is a failed read", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 4500);
	const box = () => ev(`document.querySelector("#approvals")?.textContent ?? ""`);
	const read = (o = {}) => ev(`window.__mock.reviewsRead(${JSON.stringify(o)}).then(() => true)`);
	const NOTHING = /Nothing waits for you/, HH = "\\d\\d:\\d\\d";
	// From an empty list: nothing pending, running or recent, no window open.
	await ev(`(window.__t19a = { ...window.__mock.misc.approvals }, window.__mock.misc.approvals.pending = [], window.__mock.misc.approvals.recent = [], window.__mock.misc.approvals.running = [], window.__mock.misc.delegations.forEach((w) => { w.ended = true; }), true)`);
	await read(); await wait(200);
	const empty = await box();
	await ev(`window.__mock.failApprovals(true)`); await read(); await wait(200);
	const apprOnly = await box();
	await read({ list: false }); await wait(200); // (the 30 s windows-only job draws while the list read is failed)
	const apprWinJob = await box();
	await ev(`(window.__mock.failApprovals(false), window.__mock.failGet("/api/delegations", 502), true)`); await read(); await wait(200);
	const delegOnly = await box();
	await ev(`window.__mock.failApprovals(true)`); await read(); await wait(200);
	const both = await box();
	await ev(`(window.__mock.failApprovals(false), window.__mock.failGet("/api/delegations", 0), true)`); await read(); await wait(200);
	const again = await box();
	check("Task 19: from an empty list, 'Nothing waits for you' only while both sources read well",
		NOTHING.test(empty) && NOTHING.test(again), JSON.stringify({ empty, again }));
	check("Task 19: approvals failed alone (also on the windows-only job) → no 'Nothing waits', 'Could not read approvals · last good HH:MM'",
		!NOTHING.test(apprOnly) && new RegExp(`Could not read approvals · last good ${HH}`).test(apprOnly) && !NOTHING.test(apprWinJob) && /Could not read approvals/.test(apprWinJob), JSON.stringify({ apprOnly, apprWinJob }));
	check("Task 19: delegations failed alone → no 'Nothing waits', 'Could not read delegations · last good HH:MM'",
		!NOTHING.test(delegOnly) && new RegExp(`Could not read delegations · last good ${HH}`).test(delegOnly) && !/Could not read approvals/.test(delegOnly), delegOnly);
	check("Task 19: both failed → no 'Nothing waits', both sources named", !NOTHING.test(both) && /Could not read approvals/.test(both) && /Could not read delegations/.test(both), both);
	// A window card from a cached read: "open at the last good read HH:MM", never plain "open".
	await ev(`(window.__mock.misc.delegations.forEach((w) => { delete w.ended; }), true)`); await read(); await wait(200);
	const winGood = await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`);
	await ev(`window.__mock.failGet("/api/delegations", 502)`); await read({ list: false }); await wait(200);
	const winCached = await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`);
	await ev(`window.__mock.failGet("/api/delegations", 0)`); await read({ list: false }); await wait(200);
	const winBack = await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`);
	check("Task 19: a window card from a cached read says 'open at the last good read HH:MM' (and plain 'open' again after a good read)",
		winGood === "| delegated window open" && new RegExp(`^\\| delegated window open at the last good read ${HH}$`).test(winCached ?? "") && winBack === "| delegated window open", JSON.stringify({ winGood, winCached, winBack }));
	// Ordered window reads (hypothesis 1): an older success answering after a newer failure leaves the failure shown.
	await ev(`window.__mock.setHidden(true)`); await wait(300);
	await ev(`(window.__mock.delegationsDelay.ms = 1500, window.__mock.reviewsRead({ list: false }), true)`); await wait(350);
	await ev(`(window.__mock.delegationsDelay.ms = 0, window.__mock.failGet("/api/delegations", 502), true)`); await read({ list: false });
	await ev(`window.__mock.failGet("/api/delegations", 0)`); await wait(1800);
	const order = { chip: await ev(`document.querySelector("#chip-window")?.textContent ?? null`), box: await box(), card: await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`) };
	await ev(`window.__mock.setHidden(false)`); await wait(300);
	check("Task 19: a delayed older delegations success after a newer failure leaves the failure shown (chip unknown, tray line, cached label)",
		order.chip === "window · unknown" && /Could not read delegations/.test(order.box) && /open at the last good read/.test(order.card ?? ""), JSON.stringify(order));
	await read({ list: false }); await wait(200);
	// A 404 is a failed read ("windows: route not found"), never "none open".
	await ev(`window.__mock.failGet("/api/delegations", 404)`); await read(); await wait(300);
	const nf = { chip: await ev(`(() => { const c = document.querySelector("#chip-window"); return c ? { text: c.textContent, hidden: c.hidden, title: c.title } : null; })()`), box: await box() };
	await ev(`(window.__mock.failGet("/api/delegations", 0), Object.assign(window.__mock.misc.approvals, window.__t19a), true)`); await read(); await wait(200);
	check("Task 19: a delegations 404 is a failed read: 'windows: route not found', the window chip unknown (not hidden), no 'Nothing waits'",
		nf.chip?.text === "window · unknown" && nf.chip.hidden === false && /windows: route not found/.test(nf.chip.title) && /Could not read delegations \(windows: route not found\)/.test(nf.box) && !NOTHING.test(nf.box), JSON.stringify(nf));
});
// ---- TASK 23 START: authority answers you can trust (Codex 005-01, 005-02, 005-06, hypothesis 3) -------------------------------
// Shared helpers of the Task 23 sections (each section navigates afresh and restores the seams it set).
const t23 = {
	until: async (expr, ms = 8000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(150)) if (await ev(expr)) return true; return false; },
	/** The lock as each surface says it: the header chip and its title, the evidence row (opened, read, closed), the scene's broker
	 *  label and whether the control flow moves. */
	lockSay: async () => {
		await ev(`(document.querySelector("#evidence").hidden && document.querySelector("#runtime-btn").click(), true)`); await wait(150);
		const evid = await ev(`document.querySelector('#evidence [data-ev="lock"] .ev-val')?.textContent ?? null`);
		await ev(`(document.querySelector("#evidence").hidden || document.querySelector("#runtime-btn").click(), true)`);
		const flows = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.flows ?? null)`)) ?? [];
		return { chip: await ev(`document.querySelector("#chip-lock")?.textContent ?? null`), title: await ev(`document.querySelector("#chip-lock")?.title ?? null`), evid,
			label: await ev(`document.querySelector('.s3-lbl[data-key="c:broker"]')?.getAttribute("aria-label") ?? null`),
			flow: flows.find((f) => f.key === "flow:control")?.active ?? null, pad: await ev(`window.__mock.sceneStats?.()?.brokerLock?.state ?? null`) };
	},
	/** The scene's broker card as the owner opens it (clicked, read, closed: Task 19's pattern). */
	brokerCard: async () => {
		await ev(`(document.querySelector('.s3-lbl[data-key="c:broker"]')?.click(), true)`); await wait(450);
		const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? null`);
		await key("Escape"); await wait(150);
		return t;
	},
	trayText: () => ev(`document.querySelector("#reviews-tray")?.textContent ?? ""`),
	revSay: async () => ({ btn: await ev(`document.querySelector("#reviews-btn")?.textContent ?? null`), unread: await ev(`document.querySelector("#approvals > .reviews-unread")?.textContent ?? null`),
		empty: await ev(`!!document.querySelector("#approvals .reviews-empty")`), cards: await ev(`[...document.querySelectorAll("#approvals > article.plan:not(.running):not(.window)")].map((c) => c.dataset.plan + "|" + (c.querySelector(".label")?.textContent ?? ""))`),
		strip: await ev(`document.querySelector("#review-strip")?.textContent ?? null`) }),
	winSay: async () => ({ chip: await ev(`document.querySelector("#chip-window")?.textContent ?? null`), hidden: await ev(`document.querySelector("#chip-window")?.hidden ?? null`), title: await ev(`document.querySelector("#chip-window")?.title ?? null`),
		card: await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`), unread: await ev(`document.querySelector("#approvals > .reviews-unread")?.textContent ?? null`), empty: await ev(`!!document.querySelector("#approvals .reviews-empty")`) }),
};
await t3section("Task 23: an answer of the wrong shape is a failed read on every surface (005-01)", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 4500);
	const HH = "\\d\\d:\\d\\d";
	// A held lock, one pending plan and one open window, all read well.
	await ev(`(window.__mock.misc.lock = { held: true, patch_run: false, info: { holder: "t23 holder" } }, true)`);
	await ev(`window.__mock.readShared().then(() => true)`); await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(700);
	const base = { lock: await t23.lockSay(), rev: await t23.revSay(), win: await t23.winSay() };
	check("Task 23: the starting state is read well (lock held by t23 holder, one plan waiting, one window open)",
		base.lock.chip === "lock · t23 holder" && base.lock.flow === true && base.rev.btn === "reviews · 1" && base.rev.cards.length === 1 && base.win.chip === "window · 1", JSON.stringify(base));
	// The lock fed each bad shape: unknown everywhere (last good held), never free, with the reason.
	for (const [name, body] of [["{}", {}], ["null", null], ["held as a string", { held: "false", patch_run: false }], ["held missing", { patch_run: false }]]) {
		await ev(`window.__mock.bodyGet("/api/view/lock", ${JSON.stringify(body)})`); await ev(`window.__mock.readShared().then(() => true)`); await wait(700);
		const s = { ...(await t23.lockSay()), card: await t23.brokerCard() };
		await ev(`window.__mock.bodyGet("/api/view/lock")`); await ev(`window.__mock.readShared().then(() => true)`); await wait(500);
		const unk = new RegExp(`unknown \\(last good: held by t23 holder, ${HH}\\)`);
		check(`Task 23: a lock answer of ${name} → header 'lock · unknown' (reason 'unreadable answer'), evidence unknown, scene label and broker card unknown (last good held), padlock unknown, the control flow stops; never free`,
			s.chip === "lock · unknown" && /unreadable answer/.test(s.title ?? "") && /^unknown/.test(s.evid ?? "") && /unreadable answer/.test(s.evid ?? "") && unk.test(s.label ?? "") && unk.test(s.card ?? "") && !/ops lockfree/.test(s.card ?? "") && s.pad === "unknown" && s.flow === false
			&& !/free/.test(`${s.chip}${s.evid}`), JSON.stringify(s));
	}
	// The approvals list fed each bad shape: unknown, the card kept (marked from the last good read), never 0 or "Nothing waits".
	for (const [name, body] of [["{}", {}], ["null", null], ["pending as an object", { pending: {}, recent: [], running: [] }], ["pending null", { pending: null, recent: [], running: [] }]]) {
		const p0 = problems.length;
		await ev(`window.__mock.bodyGet("/api/approvals", ${JSON.stringify(body)})`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(400);
		const s = await t23.revSay(), tray = await t23.trayText();
		const scene = { label: await ev(`document.querySelector('.s3-lbl[data-key="c:broker"]')?.getAttribute("aria-label") ?? null`), card: await t23.brokerCard() };
		await ev(`window.__mock.bodyGet("/api/approvals")`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(300);
		check(`Task 23: an approvals answer of ${name} → 'reviews · unknown', 'Could not read approvals (unreadable answer)', the card kept and marked from the last good read, no 'Nothing waits', no exception`,
			s.btn === "reviews · unknown" && /Could not read approvals \(unreadable answer\)/.test(s.unread ?? "") && !s.empty && s.cards.length === 1 && new RegExp(`last good read ${HH}`).test(s.cards[0])
			&& !/Nothing waits|reviews · 0|undefined/.test(`${tray}${s.btn}${s.strip}`) && problems.length === p0
			// (the scene's plans waiting: unknown with the last good count on the broker label and card, never 0)
			&& new RegExp(`plans waiting for your approval: unknown, last good 1 at ${HH}`).test(scene.label ?? "") && new RegExp(`plans waitingunknown, last good 1 at ${HH}`).test(scene.card ?? ""), JSON.stringify({ s, scene, errs: problems.slice(p0) }));
	}
	// The delegations fed each bad shape: unknown, the window card kept (cached), never "none open".
	for (const [name, body] of [["{}", {}], ["null", null], ["a wrapped list", { windows: [] }], ["a string", "none"]]) {
		await ev(`window.__mock.bodyGet("/api/delegations", ${JSON.stringify(body)})`); await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(400);
		const s = await t23.winSay();
		await ev(`window.__mock.bodyGet("/api/delegations")`); await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(300);
		check(`Task 23: a delegations answer of ${name} → 'window · unknown' (unreadable answer), the window card kept from the last good read, no 'Nothing waits'`,
			s.chip === "window · unknown" && s.hidden === false && /unreadable answer/.test(s.title ?? "") && new RegExp(`open at the last good read ${HH}`).test(s.card ?? "")
			&& /Could not read delegations \(unreadable answer\)/.test(s.unread ?? "") && !s.empty, JSON.stringify(s));
	}
	const back = { lock: await t23.lockSay(), rev: await t23.revSay(), win: await t23.winSay() };
	await ev(`(window.__mock.misc.lock = { held: false }, true)`);
	check("Task 23: after good reads again every surface is current (held, one plan with no marker, one window)",
		back.lock.chip === "lock · t23 holder" && back.rev.btn === "reviews · 1" && back.rev.cards.length === 1 && !/last good/.test(back.rev.cards[0]) && back.win.chip === "window · 1" && !/last good/.test(back.win.card ?? ""), JSON.stringify(back));
});
await t3section("Task 23: a cold start fed an answer of the wrong shape never says free, 0 or none (005-01)", async () => {
	for (const [src, pre, body] of [["lock", "/api/view/lock", {}], ["approvals", "/api/approvals", { pending: null }], ["delegations", "/api/delegations", {}]]) {
		await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0&getbody=${encodeURIComponent(JSON.stringify({ [pre]: body }))}`, 4500);
		const sel = src === "lock" ? "#chip-lock" : src === "approvals" ? "#reviews-btn" : "#chip-window";
		const read = await t23.until(`/unknown/.test(document.querySelector("${sel}")?.textContent ?? "")`, 10000);
		const s = { lock: await t23.lockSay(), rev: await t23.revSay(), win: await t23.winSay(), tray: await t23.trayText() };
		await ev(`window.__mock.bodyGet(${JSON.stringify(pre)})`);
		const ok = src === "lock" ? s.lock.chip === "lock · unknown" && /no good read yet/.test(s.lock.title ?? "") && /unknown \(never read\)/.test(s.lock.label ?? "") && !/free/.test(`${s.lock.evid}${s.lock.label}`) && s.lock.flow === false
			: src === "approvals" ? s.rev.btn === "reviews · unknown" && /Could not read approvals \(unreadable answer\) · never read/.test(s.rev.unread ?? "") && !s.rev.empty && !/reviews · 0|no reviews waiting/.test(`${s.rev.btn}${s.rev.strip}`)
			: s.win.chip === "window · unknown" && s.win.hidden === false && /Could not read delegations \(unreadable answer\) · never read/.test(s.win.unread ?? "") && !s.win.empty;
		check(`Task 23: cold start with ${src} answering ${JSON.stringify(body)} → unknown (never read), never free, 0 or none; no 'Nothing waits'`, read && ok && !/Nothing waits/.test(s.tray), JSON.stringify(s));
	}
});
await t3section("Task 23: lock reads are ordered: an older answer never overwrites a newer one (005-02)", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 4500);
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await ev(`window.__mock.readShared().then(() => true)`); await wait(500);
	// Read A (older) is held for 1.5 s; read B (newer) answers at once; then A lands. The 30 s lock job must not take a scripted
	// entry meanwhile: the run is repeated (at most 3 times) when the job's run count moved during it.
	const race = async (older, newer) => {
		for (let i = 0; i < 3; i++) {
			const runs0 = await ev(`window.__mock.pollRuns()?.lock ?? 0`);
			await ev(`window.__mock.scriptGet("/api/view/lock", ${JSON.stringify([{ ms: 1500, ...older }, { ms: 0, ...newer }])})`);
			await ev(`(window.__t23race = window.__mock.readShared(), true)`); await wait(250);
			await ev(`window.__mock.readShared().then(() => true)`); await wait(150);
			const mid = await ev(`document.querySelector("#chip-lock")?.textContent ?? null`);
			await ev(`window.__t23race.then(() => true)`); await wait(700);
			const runs1 = await ev(`window.__mock.pollRuns()?.lock ?? 0`), left = await ev(`window.__mock.scriptLeft("/api/view/lock")`);
			await ev(`window.__mock.scriptGet("/api/view/lock", [])`);
			if (runs1 === runs0 && left === 0) return { mid, ...(await t23.lockSay()) };
		}
		return { mid: null, chip: "the lock job kept interfering" };
	};
	const a = await race({ body: { held: false, patch_run: false } }, { body: { held: true, patch_run: false, info: { holder: "t23 newer" } } });
	check("Task 23: older free lands after newer held → header, evidence, scene label stay held by 't23 newer' and the control flow moves",
		a.mid === "lock · t23 newer" && a.chip === "lock · t23 newer" && /held by t23 newer/.test(a.evid ?? "") && /t23 newer/.test(a.label ?? "") && a.flow === true, JSON.stringify(a));
	const b = await race({ body: { held: true, patch_run: false, info: { holder: "t23 older" } } }, { body: { held: false, patch_run: false } });
	check("Task 23: older held lands after newer free → every surface stays free and the control flow does not move",
		b.chip === "lock · free" && /^free/.test(b.evid ?? "") && !/t23 older/.test(`${b.label}${b.title}`) && b.flow === false, JSON.stringify(b));
	const c = await race({ body: { held: false, patch_run: false } }, { status: 502 });
	check("Task 23: older free lands after a newer failure → every surface stays unknown (never free)",
		c.chip === "lock · unknown" && /^unknown/.test(c.evid ?? "") && /unknown/.test(c.label ?? "") && !/^free/.test(c.evid ?? ""), JSON.stringify(c));
	const d = await race({ status: 502 }, { body: { held: true, patch_run: false, info: { holder: "t23 after fail" } } });
	check("Task 23: an older failure lands after a newer held answer → every surface stays held (the failure is dropped)",
		d.chip === "lock · t23 after fail" && /held by t23 after fail/.test(d.evid ?? "") && d.flow === true, JSON.stringify(d));
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await ev(`window.__mock.readShared().then(() => true)`);
});
await t3section("Task 23: the tray never keeps 'Nothing waits' or an old list while the delegations read is out (005-06)", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 4500);
	await ev(`(window.__t23a = { ...window.__mock.misc.approvals }, window.__mock.misc.approvals.pending = [], window.__mock.misc.approvals.recent = [], window.__mock.misc.approvals.running = [], window.__mock.misc.delegations.forEach((w) => { w.ended = true; }), true)`);
	await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(200);
	await ev(`(document.querySelector("#reviews-btn").click(), true)`); await wait(300);
	const before = { empty: await ev(`!!document.querySelector("#approvals .reviews-empty")`), open: await ev(`!document.querySelector("#reviews-tray").hidden`) };
	// The approvals read fails at once; the delegations read is held 3 s. Within the hold the assurance must already be gone.
	await ev(`(window.__mock.failGet("/api/approvals", 502), window.__mock.delayGet("/api/delegations", 3000), window.__t23o = window.__mock.openReview("p-abcdefghij12"), true)`);
	const gone = await t23.until(`!document.querySelector("#approvals .reviews-empty") && /Could not read approvals/.test(document.querySelector("#approvals > .reviews-unread")?.textContent ?? "")`, 1500);
	const during = { tray: await t23.trayText(), a11y: await ev(`[...document.querySelectorAll("#reviews-tray *")].filter((e) => e.checkVisibility?.() ?? true).map((e) => e.getAttribute("aria-label") ?? "").join(" ")`), unread: await ev(`document.querySelector("#approvals > .reviews-unread")?.getAttribute("role") ?? null`) };
	await ev(`window.__t23o.then(() => true)`);
	check("Task 23: approvals failing at once with delegations held → the tray drops 'Nothing waits for you' within the hold (text and accessible names), and says approvals could not be read",
		before.empty && before.open && gone && !/Nothing waits/.test(`${during.tray} ${during.a11y}`) && during.unread === "status", JSON.stringify({ before, gone, during }));
	// The success twin: a new plan is drawn as soon as the list answers, not after the delegations read.
	await ev(`(window.__mock.failGet("/api/approvals", 0), window.__mock.delayGet("/api/delegations", 0), true)`); await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(200);
	const emptyAgain = await ev(`!!document.querySelector("#approvals .reviews-empty")`);
	const pid = await ev(`window.__t23a.pending[0].id`);
	await ev(`(window.__mock.misc.approvals.pending = [window.__t23a.pending[0]], window.__mock.delayGet("/api/delegations", 3000), window.__t23r = window.__mock.reviewsRead(), true)`);
	const drawn = await t23.until(`!!document.querySelector('#approvals > article.plan[data-plan="${pid}"]') && document.querySelector("#reviews-btn").textContent === "reviews · 1" && !document.querySelector("#approvals .reviews-empty")`, 1500);
	await ev(`window.__t23r.then(() => true)`);
	await ev(`(window.__mock.delayGet("/api/delegations", 0), window.__mock.misc.delegations.forEach((w) => { delete w.ended; }), Object.assign(window.__mock.misc.approvals, window.__t23a), true)`);
	await ev(`window.__mock.reviewsRead().then(() => true)`); await key("Escape");
	check("Task 23: a new plan is drawn (card, 'reviews · 1', no 'Nothing waits') while the delegations read is still held", emptyAgain && drawn, JSON.stringify({ emptyAgain, drawn }));
});
await t3section("Task 23: at 720 x 460 every cached plan card says it is from the last good read (hypothesis 3, ruling R5-C)", async () => {
	await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 460, deviceScaleFactor: 1, mobile: false });
	try {
		await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 4500);
		await ev(`(window.__t23h = { ...window.__mock.misc.approvals }, window.__mock.misc.approvals.pending = ["p-t23aaaaaaaaa1", "p-t23aaaaaaaaa2", "p-t23aaaaaaaaa3"].map((id, i) => ({ ...window.__t23h.pending[0], id, summary: "t23 plan " + (i + 1) })), true)`);
		await ev(`window.__mock.addRunning("p-t23run000001", "t23 job line")`);
		await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(200);
		await ev(`(document.querySelector("#reviews-btn").click(), true)`); await wait(300);
		await ev(`([...document.querySelectorAll("#approvals > article.plan:not(.window)")].forEach((c) => { c.__t23 = 1; }), true)`);
		await ev(`window.__mock.failApprovals(true)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(300);
		await ev(`(document.querySelector("#reviews-tray").scrollTop = 1e6, true)`); await wait(200);
		const seen = JSON.parse(await ev(`JSON.stringify((() => { const tray = document.querySelector("#reviews-tray").getBoundingClientRect(); return [...document.querySelectorAll("#approvals > article.plan:not(.window)")].map((c) => { const r = c.getBoundingClientRect(); const lab = c.querySelector(".label"); const lr = lab.getBoundingClientRect(); const nr = c.querySelector(".cached-note")?.getBoundingClientRect(); return { id: c.dataset.plan, running: c.classList.contains("running"), job: c.querySelector(".job-lines")?.textContent ?? null, kept: c.__t23 === 1, inView: r.bottom > tray.top && r.top < tray.bottom, labelInView: lr.bottom > tray.top && lr.top < tray.bottom, noteInView: !!nr && nr.bottom > tray.top && nr.top < tray.bottom, label: lab.textContent, name: c.getAttribute("aria-label") ?? "", note: c.querySelector(".cached-note")?.textContent ?? null }; }); })())`));
		const headInView = await ev(`(() => { const t = document.querySelector("#reviews-tray").getBoundingClientRect(), h = document.querySelector("#reviews-tray .reviews-currency").getBoundingClientRect(); return h.bottom > t.top && h.top < t.bottom; })()`);
		await ev(`window.__mock.failApprovals(false)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(300);
		const after = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#approvals > article.plan:not(.window)")].map((c) => ({ running: c.classList.contains("running"), kept: c.__t23 === 1, label: c.querySelector(".label").textContent, name: c.getAttribute("aria-label"), note: !!c.querySelector(".cached-note") })))`));
		const HH = /last good read \d\d:\d\d/;
		const visible = seen.filter((c) => c.inView);
		check("Task 23: with the tray scrolled past its warning, every plan card names the last good read HH:MM in its label, its note and its accessible name, and each card in view shows the label or the note on screen; the cards are kept (not rebuilt)",
			// (on screen: every card in view shows its label or its note, the note sitting just above the card's controls)
			!headInView && visible.length >= 1 && visible.every((c) => c.labelInView || c.noteInView) && seen.filter((c) => !c.running).length === 3 && seen.every((c) => c.kept && HH.test(c.label) && HH.test(c.name) && HH.test(c.note ?? "")) && !seen.some((c) => c.label === "| approval needed"), JSON.stringify({ headInView, seen }));
		const run = seen.find((c) => c.running);
		check("Task 23: a running card from the cached read says '| running at the last good read HH:MM' (label, note, accessible name), is the same node and keeps its job lines",
			!!run && /^\| running at the last good read \d\d:\d\d$/.test(run.label) && HH.test(run.name) && HH.test(run.note ?? "") && run.kept && /t23 job line/.test(run.job ?? ""), JSON.stringify(run));
		check("Task 23: a good read takes the marker off again (label, note and accessible name), pending and running, on the same nodes",
			after.length === 4 && after.every((c) => c.kept && c.label === (c.running ? "| running" : "| approval needed") && c.name === null && !c.note), JSON.stringify(after));
		await ev(`(Object.assign(window.__mock.misc.approvals, window.__t23h), true)`); await ev(`window.__mock.reviewsRead().then(() => true)`); await key("Escape");
	} finally { await send("Emulation.clearDeviceMetricsOverride"); }
});
// ---- TASK 23 END --------------------------------------------------------------------------------------------------------------------
await t3section("final review A3/A5/A7: the agent's waits, the window chip and a new stream's state", async () => {
	// (At 2560 px the header has room for the agent chip's whole words; at 1440 px it may show the compact form: see "activity:
	// header room in every agent state".)
	await send("Emulation.setDeviceMetricsOverride", { width: 2560, height: 900, deviceScaleFactor: 1, mobile: false });
	try {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	const agent = () => ev(`({ chip: document.querySelector("#chip-agent").textContent, run: document.querySelector("#run-state").textContent, rows: [...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.className + " | " + r.textContent) })`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }])`); await wait(700);
	const sleeping = await agent();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "spawn_tasks", status: "waiting" }] }])`); await wait(700);
	const children = await agent();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(500);
	check("final review A3 (PAR-1): a parked change tool makes the agent chip and #run-state say 'waiting for approval'",
		sleeping.chip === "agent · waiting for approval" && sleeping.run === "waiting for approval", JSON.stringify(sleeping));
	check("final review A3 (TST-6): a tool waiting on its child tasks reads 'waiting' (chip) and 'waiting on its sub-tasks' (strip), never running",
		children.chip === "agent · waiting" && children.rows.some((r) => /act-tool children/.test(r) && /spawn_tasks · waiting on its sub-tasks · since/.test(r)) && !children.rows.some((r) => /spawn_tasks · running/.test(r)), JSON.stringify(children));
	// A5: the window chip reads "window · 1", is a button the keyboard reaches, and its disclosure names conversation, guests and
	// the end in local time.
	const end = await ev(`new Date(window.__mock.misc.delegations[0].end).toLocaleTimeString("en-GB").slice(0, 5)`);
	await ev(`document.querySelector("#chip-window").focus(), true`);
	const focused = await ev(`document.activeElement?.id ?? null`);
	await key("Enter"); await wait(200);
	const win = { text: await ev(`document.querySelector("#chip-window").textContent`), tag: await ev(`document.querySelector("#chip-window").tagName`), exp: await ev(`document.querySelector("#chip-window").getAttribute("aria-expanded")`), detail: await ev(`document.querySelector("#window-detail")?.textContent ?? ""`), title: await ev(`document.querySelector("#chip-window").title`) };
	await key("Escape"); await wait(150);
	check("final review A5: the window chip reads 'window · 1' in full, is a keyboard control, and its disclosure names conversation, guests and the local end time (TRI-5)",
		win.text === "window · 1" && win.tag === "BUTTON" && focused === "chip-window" && win.exp === "true" && win.detail.includes(`"lab-03-setup" may change web-01 without asking until ${end}`) && win.title.includes(`until ${end}`)
		&& (await ev(`document.activeElement?.id ?? null`)) === "chip-window", JSON.stringify({ win, focused, end }));
	// A7: a conversation just opened never keeps the previous stream's "live"; a new name has no stream.
	const opened = await ev(`(() => { const b = document.querySelector('#conv-list button[data-conv="watch"]') ?? document.querySelector('#conv-list button:not(.active)'); b.click(); return document.querySelector("#chip-stream").textContent; })()`);
	await wait(800);
	const later = await ev(`document.querySelector("#chip-stream").textContent`);
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(100);
	await ev(`(document.querySelector("#new-conv-name").value = "fresh-a7", document.querySelector("#new-conv").requestSubmit(), true)`); await wait(200);
	const fresh = await ev(`document.querySelector("#chip-stream").textContent`);
	check("final review A7 (ST-8): a newly opened conversation's stream chip says connecting, not the old stream's live; a new name says none",
		opened === "stream · connecting" && later === "stream · live" && fresh === "stream · none", JSON.stringify({ opened, later, fresh }));
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
});
await t3section("final review A4: +N shows the most severe state it hides, and keeps the keyboard focus across a relayout", async () => {
	await send("Emulation.setDeviceMetricsOverride", { width: 1180, height: 900, deviceScaleFactor: 1, mobile: false });
	try {
		await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
		// (pre-005, ruling P5-B: +N now names EVERY folded kind that is not plain status, worst first, not only the worst; `kinds` is
		// each folded chip's kind, as runtime.js severity() judges it, and a4want() the label the rule gives for them: the words, or
		// glyph and count only ("compact") when the words would push the header past its width)
		const more = () => ev(`({ text: document.querySelector("#chip-more").textContent, cls: document.querySelector("#chip-more").className, label: document.querySelector("#chip-more").getAttribute("aria-label"), off: [...document.querySelectorAll(".chip-off")].map((c) => c.id || "extra"),
			kinds: [...document.querySelectorAll(".chip-off")].map((c) => c.classList.contains("bad") ? "alert" : c.classList.contains("warn") ? "warning" : c.classList.contains("live") || (c.id === "chip-window" && !c.hasAttribute("data-auth-unknown")) ? "active" : "plain") })`);
		const a4want = (m) => {
			const parts = [["alert", "✕", "alerts"], ["warning", "▲", "warnings"], ["active", "●", "active"]].map(([k, g, pl]) => { const n = m.kinds.filter((x) => x === k).length; return n ? { g, n, w: `${n} ${n > 1 ? pl : k}` } : null; }).filter(Boolean);
			return { full: [`+${m.off.length}`, ...parts.map((x) => `${x.g} ${x.w}`)].join(" · "), compact: parts.length > 1 ? [`+${m.off.length}`, ...parts.map((x) => `${x.g} ${x.n}`)].join(" · ") : null,
				label: `${m.off.length} more status chips${parts.map((x) => `, ${x.w}`).join("")}` };
		};
		const a4ok = (m) => { const w = a4want(m); return (m.text === w.full || m.text === w.compact) && m.label === w.label; };
		const m0 = await more();
		// Open +N and put the focus on its first entry; an unchanged refresh must not rebuild it (the same element keeps the focus).
		await ev(`document.querySelector("#chip-more").click(), true`); await wait(150);
		const first = await ev(`(() => { const b = document.querySelector("#chip-overflow .ov-item"); b.__mark = 1; b.focus(); return b.dataset.for; })()`);
		await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1800);
		const kept = await ev(`document.activeElement?.__mark === 1`);
		// A folded chip turns bad (health unknown): +N says so; the list is rebuilt and the focus goes back to the same chip's entry.
		await ev(`(window.__mock.failGet("/api/view/health", 502), document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1800);
		const m1 = await more();
		const refocus = await ev(`({ for: document.activeElement?.dataset?.for ?? null, inList: !!document.activeElement?.closest?.("#chip-overflow") })`);
		await ev(`(window.__mock.failGet("/api/view/health", 0), true)`); await key("Escape");
		// (At 1180 px the Watch chip, bad with one duty not ok, is folded too: +N already names one alert.)
		check("final review A4 (P5-B): +N names how many are folded and the most severe state first (the folded Watch problem: one alert), then every other folded kind",
			m0.off.includes("watch-tag") && m0.text.startsWith(`+${m0.off.length} · ✕ 1`) && /\bbad\b/.test(m0.cls) && a4ok(m0) && m0.label.startsWith(`${m0.off.length} more status chips, 1 alert`), JSON.stringify({ m0, want: a4want(m0) }));
		check("final review A4 (P5-B): another folded chip in fault (health unknown) is counted: glyph and count, bad colour, spoken name",
			m1.off.includes("chip-health") && m1.text.startsWith(`+${m1.off.length} · ✕ 2`) && /\bbad\b/.test(m1.cls) && a4ok(m1) && m1.label.startsWith(`${m1.off.length} more status chips, 2 alerts`), JSON.stringify({ m1, want: a4want(m1) }));
		check("final review A4 (Codex H4): keyboard focus inside the +N list survives a relayout (unchanged: the same element; changed: the same chip's entry)",
			kept === true && refocus.inList && refocus.for === first, JSON.stringify({ first, kept, refocus }));
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
});
// ---- Atlas final review, group B: identity (B1) ------------------------------------------------------------------------------------
await t3section("final review B1: a uuid that no longer resolves is never looked up by name", async () => {
	// Guest A (web-03, uuid U1) is selected; A is destroyed and another guest (web-04's uuid) is renamed web-03. A later selection
	// event or explicit open for U1 must say "removed / not found", never show the other guest as if it were the selected one.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=inspector`, 2500);
	const u1 = await ev(`window.__mock.inventory.vms.find((x) => x.vm === "web-03").uuid`);
	await ev(`window.__mock.select({ uuid: ${JSON.stringify(u1)}, name: "web-03" })`); await wait(400);
	const before = await inspTitle();
	await ev(`(window.__mock.select(null), window.__mock.removeVm("web-03"), window.__mock.renameVm("web-04", "web-03"), document.dispatchEvent(new Event("visibilitychange")), true)`);
	for (let t0 = Date.now(); Date.now() - t0 < 5000;) { if ((await rowNames()).filter((n) => n === "web-03").length === 1 && !(await rowNames()).includes("web-04")) break; await wait(150); }
	await ev(`window.__mock.select({ uuid: ${JSON.stringify(u1)}, name: "web-03" })`); await wait(400);
	const sel = { title: await inspTitle(), text: await ev(`document.querySelector("#insp-dock #inspector")?.textContent ?? ""`) };
	await ev(`(window.__mock.select(null), true)`); await wait(200);
	await ev(`window.__mock.openInspector({ uuid: ${JSON.stringify(u1)}, name: "web-03" })`); await wait(400);
	const open = { title: await inspTitle(), notice: await ev(`document.querySelector("#panel-notice")?.textContent ?? ""`), sel: await ev(`JSON.stringify(window.__mock.selection())`) };
	check("final review B1: a selection event for a uuid that is gone says 'removed / not found' and shows no other guest of that name",
		before === "web-03" && sel.title === null && /web-03: removed \/ not found/.test(sel.text), JSON.stringify({ before, sel }));
	check("final review B1: an explicit open of a gone uuid opens nothing and says 'removed / not found'",
		open.title === null && /web-03: removed \/ not found/.test(open.notice) && open.sel === "null", JSON.stringify(open));
});
// ---- T16 BEGIN: guest identity by uuid and the carried fixes (Atlas Task 16) -----------------------------------------------------
// ---- Task 16 carry (lead's ruling FR-RR): ST-5's remainder and the reviews tray's stale failure --------------------------------------
// The scheduler jobs view (the tabs' 60 s refresh), bios-run and inspector-stats read with the opt-in time limit (READ_TIMEOUT_MS):
// mock-api.js logs `limited` for a call that came with core.js api()'s abort signal, which exists only when a limit was given. The
// 90 s limit itself is api()'s (final review C1's checks); here: that each of these jobs' GET reads asks for it.
const t16unlimited = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => c.method === "GET" && !c.limited).map((c) => c.path.split("?")[0]))`));
await t3section("Task 16 carry: the view, BIOS and inspector-stats jobs read with a time limit", async () => {
	const views = {};
	for (const v of ["host", "watch", "backups", "digest", "audit", "memory"]) {
		await go(`file://${MOCK}#theme=atlas&tab=${v}&dock=agent`, 2500);
		await ev(`(window.__mock.calls.length = 0, document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500); // the view job runs once
		views[v] = { runs: (await t4counts()), unlimited: await t16unlimited() };
	}
	const viewOk = Object.values(views).every((x) => x.unlimited.length === 0 && Object.keys(x.runs).some((p) => p.startsWith("/api/view/") || p === "/api/watch"));
	check("Task 16 carry (ST-5): every GET of the tabs' 60 s refresh (host, watch, backups, digest, audit, memory) carries the read time limit",
		viewOk, JSON.stringify(Object.fromEntries(Object.entries(views).map(([k, x]) => [k, x.unlimited]))));
	// bios-run: the running card's job re-reads the BIOS block once REFRESH_MS (30 s) has passed since its last read (the clock shifted).
	await ev(`(window.__mock.biosVariant.v = "cycle", true)`);
	await go(`file://${MOCK}#theme=atlas&tab=host&dock=agent`, 3000);
	const card = await ev(`!!document.querySelector("#bx-run")`);
	// (a bare visibilitychange runs every active job once: the view job's renderHost reads the BIOS block, and bios-run reads it
	// again; so at least 2 reads, the job's own included)
	await ev(`(window.__mock.calls.length = 0, window.__mock.shiftClock(31_000), document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500);
	const biosCalls = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => c.path.startsWith("/api/view/bios")).map((c) => c.limited))`));
	await ev(`(window.__mock.biosVariant.v = "ok", true)`);
	check("Task 16 carry (ST-5): the running BIOS card's job reads the BIOS block with the time limit", card && biosCalls.length >= 2 && biosCalls.every(Boolean), JSON.stringify({ card, biosCalls }));
	// inspector-stats: the performance section's 10 s job (the inspector on show).
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=inspector`, 2500);
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(500); await blur(); await key("4"); await wait(800);
	await ev(`(window.__mock.calls.length = 0, true)`); await wait(11_000);
	const stats = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => c.path.startsWith("/api/view/vm-stats")).map((c) => c.limited))`));
	check("Task 16 carry (ST-5): the inspector's performance job reads vm-stats with the time limit", stats.length >= 1 && stats.every(Boolean), JSON.stringify(stats));
});
await t3section("Task 16 carry: an older failed reviews read is not reported once a newer read is good", async () => {
	// openReview's own re-read (A) is slow and FAILS after a newer read (B) answered well: the list on show is B's, current; the tray
	// must not say "could not be read" (with a 01:00:00 epoch stamp) and must focus the card.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await ev(`window.__mock.setHidden(true)`); await wait(300); // (no scheduler read in between: only A and B run)
	const pid = await ev(`window.__mock.misc.approvals.pending[0].id`);
	await ev(`(window.__mock.delayGet("/api/approvals", 1500), window.__d16open = window.__mock.openReview(${JSON.stringify(pid)}), true)`); await wait(300);
	await ev(`(window.__mock.delayGet("/api/approvals", 0), true)`);
	await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`);
	await ev(`(window.__mock.failGet("/api/approvals", 502), true)`);
	await ev(`window.__d16open.then(() => true)`); await wait(200);
	const r = { note: await ev(`document.querySelector("#reviews-tray .reviews-note")?.textContent ?? null`), focus: await ev(`document.activeElement?.dataset?.plan ?? null`) };
	await ev(`(window.__mock.failGet("/api/approvals", 0), true)`);
	await ev(`window.__mock.setHidden(false)`); await wait(300); await key("Escape");
	check("Task 16 carry: an older reviews read failing after a newer good one is not reported; the card is focused as current",
		!/could not be read/.test(r.note ?? "") && r.focus === pid, JSON.stringify({ ...r, pid }));
});
// ---- Task 16: guest identity by uuid (Codex 003-02; spec §12 001-01 "find, not identity", 001-03 "four independent identities") ------
// #dup=web-01 (mock-sim.js) adds a second guest named web-01 with its own uuid and identical data, so every check reads uuids:
// the rows' data-uuid, the workspace selection (__mock.selection()), the inspector's data-uuid. __mock.renameVmUuid and replaceVm
// (mock-api.js) address a guest by uuid (the older renameVm and removeVm take the first name match).
const t16rows = async () => JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => ({ name: r.dataset.vm, uuid: r.dataset.uuid ?? null, ticked: r.getAttribute("aria-selected") === "true", cursor: r.classList.contains("is-cursor"), open: r.classList.contains("is-open"), box: r.querySelector("input")?.checked ?? null })))`));
const t16row = (u) => `document.querySelector('#fleet-body tr.vrow[data-uuid="${u}"]')`;
const t16sel = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.selection())`));
const t16insp = () => ev(`document.querySelector("#insp-dock #inspector")?.dataset.uuid ?? null`);
const t16wake = async (until, ms = 6000) => { await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); for (let t0 = Date.now(); Date.now() - t0 < ms; await wait(150)) if (await until()) return true; return false; };
await t3section("Task 16: two guests named web-01 are two rows, each selected, ticked and opened by its own uuid", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&dup=web-01`, 2500);
	const want = JSON.parse(await ev(`JSON.stringify(window.__mock.inventory.vms.filter((e) => e.vm === "web-01").map((e) => e.uuid))`));
	const all = await t16rows(), dups = all.filter((r) => r.name === "web-01");
	check("Task 16: #dup=web-01 renders both rows (30 in all), each carrying its own uuid", all.length === 30 && dups.length === 2 && want.length === 2 && dups.every((r) => want.includes(r.uuid)) && dups[0].uuid !== dups[1].uuid, JSON.stringify({ n: all.length, dups, want }));
	const [u0, u1] = dups.map((r) => r.uuid);
	// Pointer: a click selects THAT row's uuid (and moves the cursor onto that row only).
	await ev(`${t16row(u0)}.click(), true`); await wait(300);
	const p0 = { sel: (await t16sel())?.uuid, cur: (await t16rows()).filter((r) => r.cursor).map((r) => r.uuid) };
	await ev(`${t16row(u1)}.click(), true`); await wait(300);
	const p1 = { sel: (await t16sel())?.uuid, cur: (await t16rows()).filter((r) => r.cursor).map((r) => r.uuid) };
	check("Task 16: a click selects that row's own uuid, and the cursor sits on that row alone", p0.sel === u0 && p0.cur.join() === u0 && p1.sel === u1 && p1.cur.join() === u1, JSON.stringify({ p0, p1, u0, u1 }));
	// Keyboard: Enter on the cursor row opens THAT guest (the dock switches to the Inspector on its uuid); k/j move between the two.
	await ev(`${t16row(u1)}.focus(), true`); await key("Enter"); await wait(600);
	const e1 = { sel: (await t16sel())?.uuid, insp: await t16insp(), dock: await dockMode(), open: (await t16rows()).filter((r) => r.open).map((r) => r.uuid) };
	await ev(`${t16row(u1)}.focus(), true`); await key("k"); await wait(200); await key("Enter"); await wait(600);
	const e0 = { sel: (await t16sel())?.uuid, insp: await t16insp(), cur: (await t16rows()).filter((r) => r.cursor).map((r) => r.uuid), open: (await t16rows()).filter((r) => r.open).map((r) => r.uuid) };
	check("Task 16: Enter on a row opens that row's guest (selection, inspector and the open row on its uuid); k then Enter opens the other",
		e1.sel === u1 && e1.insp === u1 && e1.dock === "inspector" && e1.open.join() === u1 && e0.sel === u0 && e0.insp === u0 && e0.cur.join() === u0 && e0.open.join() === u0, JSON.stringify({ e1, e0, u0, u1 }));
	// Ticks: ticking one ticks one (the other web-01 stays unticked; the bar counts one).
	await ev(`(${t16row(u0)}.querySelector("input").click(), true)`); await wait(300);
	const t = { rows: (await t16rows()).filter((r) => r.ticked || r.box).map((r) => r.uuid), count: await ev(`document.querySelector("#fleet-selcount")?.textContent ?? null`) };
	check("Task 16: ticking one web-01 ticks that row alone", t.rows.join() === u0 && t.count === "1 selected", JSON.stringify({ t, u0 }));
	// Independence: select the OTHER one; the tick stays on u0, the inspector follows the selection; Ask takes the ticked rows (by uuid since Task 20)
	// and changes neither the selection nor the inspector.
	await ev(`${t16row(u1)}.click(), true`); await wait(400);
	await ev(`([...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent)).click(), true)`); await wait(400);
	const ind = { sel: (await t16sel())?.uuid, insp: await t16insp(), ticked: (await t16rows()).filter((r) => r.ticked).map((r) => r.uuid), chips: await ctxChips() };
	await clearComposer();
	check("Task 16: the selection, the ticks and the Ask context stay independent (select u1 with u0 ticked; Ask names the ticked guest)",
		ind.sel === u1 && ind.insp === u1 && ind.ticked.join() === u0 && JSON.stringify(ind.chips) === JSON.stringify(["web-01"]), JSON.stringify({ ind, u0, u1 }));
	// Rename: tick u1 too, select it, then rename it in Xen Orchestra: the row, its tick, the selection and the inspector follow its uuid.
	await ev(`(${t16row(u1)}.querySelector("input").click(), true)`); await wait(200);
	await ev(`window.__mock.renameVmUuid(${JSON.stringify(u1)}, "web-01b")`);
	const renamed = await t16wake(async () => (await t16rows()).some((r) => r.uuid === u1 && r.name === "web-01b"));
	const rn = { rows: (await t16rows()).filter((r) => r.uuid === u0 || r.uuid === u1), sel: await t16sel(), insp: await t16insp(), title: await inspTitle() };
	check("Task 16: renaming one guest: its row, its tick, the selection and the inspector follow its uuid (the other keeps its own)",
		renamed && rn.rows.find((r) => r.uuid === u1)?.name === "web-01b" && rn.rows.find((r) => r.uuid === u1)?.ticked && rn.rows.find((r) => r.uuid === u0)?.ticked
		&& rn.rows.find((r) => r.uuid === u0)?.name === "web-01" && rn.sel?.uuid === u1 && rn.sel?.name === "web-01b" && rn.insp === u1 && rn.title === "web-01b", JSON.stringify({ renamed, rn }));
	// Replace: the renamed guest is destroyed and a NEW one is built under its name: it inherits no selection, tick, cursor or inspector.
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`);
	const replaced = await t16wake(async () => (await t16rows()).some((r) => r.uuid === u2) && !(await t16rows()).some((r) => r.uuid === u1));
	await wait(400);
	const rp = { row: (await t16rows()).find((r) => r.uuid === u2), sel: await t16sel(), insp: await t16insp(), count: await ev(`document.querySelector("#fleet-selcount")?.textContent ?? null`) };
	check("Task 16: a new guest built under the old name inherits no selection, tick, cursor, open row or inspector",
		replaced && typeof u2 === "string" && u2 !== u1 && rp.row?.name === "web-01b" && !rp.row.ticked && !rp.row.box && !rp.row.cursor && !rp.row.open
		&& rp.sel?.uuid !== u2 && rp.insp !== u2 && rp.count === "1 selected", JSON.stringify({ replaced, u2, rp }));
});
await t3section("Task 16: a bare name opens a guest only when it is unique; otherwise nothing, and the reason", async () => {
	// The mock-up's &vm= is the one name-only open (mock-shim.js): unique opens, shared opens nothing and says why.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&dup=web-01&vm=web-01`, 2500);
	const shared = { sel: await t16sel(), insp: await t16insp(), notice: await ev(`document.querySelector("#panel-notice")?.textContent ?? ""`) };
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&dup=web-01&vm=db-01`, 2500);
	const uniq = { sel: await t16sel(), title: await inspTitle() };
	check("Task 16: &vm=<shared name> selects and opens nothing, and the notice line says '2 guests named web-01'",
		shared.sel === null && shared.insp === null && /2 guests named web-01/.test(shared.notice), JSON.stringify(shared));
	check("Task 16: &vm=<unique name> still opens that guest", uniq.sel?.name === "db-01" && typeof uniq.sel?.uuid === "string" && uniq.title === "db-01", JSON.stringify(uniq));
	// A network chip opens by uuid (netmap.js): the second web-01's chip opens the second web-01.
	await go(`file://${MOCK}#theme=atlas&tab=network&dock=agent&dup=web-01`, 2500);
	const want = JSON.parse(await ev(`JSON.stringify(window.__mock.inventory.vms.filter((e) => e.vm === "web-01").map((e) => e.uuid))`));
	const chips = await ev(`[...document.querySelectorAll("#tab-network .vm-chip")].filter((b) => b.textContent.replace("⇄", "") === "web-01").length`);
	await ev(`([...document.querySelectorAll("#tab-network .vm-chip")].filter((b) => b.textContent.replace("⇄", "") === "web-01").at(-1).click(), true)`); await wait(800);
	const net = { sel: (await t16sel())?.uuid ?? null, insp: await t16insp() };
	check("Task 16: a network chip of a shared name opens a guest of that name by its uuid (never by the name)", chips >= 2 && want.includes(net.sel) && net.insp === net.sel, JSON.stringify({ chips, net, want }));
	// The inspector's name-keyed sections (the broker reads vm-stats, vm and vm-activity BY NAME and answers 409 for a shared name):
	// for a guest whose name is shared they say why and ask nothing.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=inspector&dup=web-01`, 2500);
	const u = await ev(`document.querySelector('#fleet-body tr.vrow[data-vm="web-01"]').dataset.uuid ?? ""`);
	await ev(`(window.__mock.calls.length = 0, ${t16row(u)}?.click(), true)`); await wait(500); await blur(); await key("4"); await wait(900);
	const perf = { body: await ev(`document.querySelector("#insp-body")?.textContent ?? ""`), asked: JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => /^\\/api\\/view\\/(vm-stats|vm|vm-activity)\\?name=web-01/.test(c.path)).length)`)) };
	check("Task 16: the inspector's performance section of a shared name asks nothing by that name and says '2 guests named web-01'", u && perf.asked === 0 && /2 guests named web-01/.test(perf.body), JSON.stringify({ u, perf }));
});
await t3section("Task 16: the scene's per-guest stats are keyed by uuid", async () => {
	// A shared name is never asked for (the broker answers 409 for it; the figures could belong to either guest): the scene's
	// round robin (hooks.sceneStats, the test view of scene3d.js's candidates and cache keys) leaves both web-01 out.
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&dup=web-01`, 4500);
	const st = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.() ?? null)`));
	check("Task 16: the scene's stats round never asks by the shared name web-01 (its candidates are other running guests, by uuid)",
		!!st && st.candidates.length >= 1 && !st.candidates.some((c) => c.name === "web-01") && st.candidates.every((c) => typeof c.id === "string" && c.id !== c.name), JSON.stringify(st));
	// A guest replaced by a new one of the same name shows no sample until its own read. To get db-01's own figures quickly, every
	// other guest leaves the fleet (the round robin then has db-01 alone); then the reads fail, so only a cached figure could show.
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4500);
	await ev(`(window.__mock.inventory.vms.map((e) => e.vm).filter((n) => n !== "db-01").forEach((n) => window.__mock.removeVm(n)), true)`);
	await t16wake(async () => (await ev(`document.querySelectorAll(".s3-lbl.vm").length`)) === 1, 8000);
	const card = async () => { await ev(`([...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "db-01")?.click(), true)`); await wait(400); const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""`); await key("Escape"); await wait(150); return t; };
	let before = "";
	for (let t0 = Date.now(); Date.now() - t0 < 30_000; await wait(2000)) { before = await card(); if (/cpu \(1 min\)/.test(before)) break; }
	const u1 = await ev(`window.__mock.inventory.vms.find((e) => e.vm === "db-01").uuid`);
	await ev(`window.__mock.failGet("/api/view/vm-stats", 502)`);
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`);
	await t16wake(async () => (await ev(`[...document.querySelectorAll(".s3-lbl.vm")].length`)) === 1 && !!(await ev(`(() => { const s = window.__mock.sceneStats?.(); return !s || s.rows.includes(${JSON.stringify(u2)}); })()`)), 8000);
	await wait(1500);
	const after = await card();
	await ev(`window.__mock.failGet("/api/view/vm-stats", 0)`);
	check("Task 16: a new guest under an old name shows no sample until its own read (the stats cache is keyed by uuid)",
		/cpu \(1 min\)/.test(before) && /no stats yet/.test(after) && !/cpu \(1 min\)/.test(after), JSON.stringify({ u1, u2, before: before.slice(0, 200), after: after.slice(0, 300) }));
});
// ---- T16 END ----------------------------------------------------------------------------------------------------------------
await t3section("activity: a saved partial does not come back (review F1)", async () => {
	// pi-durable may keep the committed message in the live summary after the durable entry lands: the SAME text then keeps arriving
	// and must stay hidden (it is saved, not "not saved yet"); a NEW partial (the next model message) shows.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	const same = "The **first** answer, complete.";
	const steps = [{ at: 0, busy: true, partial: same }, { at: 300, entries: [{ role: "assistant", text: same }] }];
	for (const at of [400, 600, 800, 1000, 1200]) steps.push({ at, busy: true, partial: same, tools: [] });
	steps.push({ at: 1900, busy: true, partial: "A **second** message starts" });
	steps.push({ at: 2900, busy: false });
	await ev(`window.__mock.streamRun("ops", ${JSON.stringify(steps)})`); await wait(200);
	const before = await t10text("#act-partial");
	await wait(1500); // 1700 ms: the same partial was re-sent five times after the entry
	const sameAfter = await t10text("#act-partial"), label = await t10text("#act-label");
	await wait(600); // 2300 ms: a new partial
	const fresh = await t10text("#act-partial"), freshStrong = await ev(`document.querySelector("#act-partial strong")?.textContent ?? null`);
	await wait(1000);
	check("activity: the SAME partial re-sent after its durable entry stays hidden; a NEW partial shows",
		/first answer/.test(before ?? "") && !sameAfter && label === "agent working · not saved yet" && /second message starts/.test(fresh ?? "") && freshStrong === "second",
		JSON.stringify({ before, sameAfter, label, fresh, freshStrong }));
});
// ---- T10 END ----------------------------------------------------------------------------------------------------------------
// ---- T11 BEGIN: drafts and sends (Atlas phase 2 Task 11) ---------------------------------------------------------------------
// The composer (composer.js) keeps a draft per conversation (text and context chips) in localStorage ("vmh-drafts", drafts.js),
// saved 300 ms after input and restored on a reload or a switch. Since Task 22 a send clears the field to the next draft at once and
// shows the submitted text read-only above it (#sent-box) until it settles; a network failure leaves it "Delivery unknown · check
// status" with Check (reads the send's own request record) and Retry (the SAME request id and stored text). The state, Check and Retry belong to the conversation the
// message was sent to (Review Focus 4); storage that throws only says "draft not saved" (Review Focus 3).
const t11 = () => ev(`(() => { const q = (s) => document.querySelector(s), shown = (s) => { const e = q(s); return !!e && !e.hidden && e.getClientRects().length > 0; };
	return { value: q("#prompt").value, send: q("#composer").dataset.send ?? null, line: shown("#send-line") ? q("#send-line").textContent : null, check: shown("#send-check"), retry: shown("#send-retry"),
		draft: shown("#draft-line") ? q("#draft-line").textContent : null, conv: q("#conv-title").textContent, errors: document.querySelectorAll("#transcript .callout.error").length,
		// (Task 22: the submitted message, read-only above the field: its text and state word; null when not shown)
		sent: shown("#sent-box") ? q("#sent-text").value : null, sentState: shown("#sent-box") ? q("#sent-state").textContent : null, again: shown("#send-again") }; })()`);
const t11type = async (text) => { await ev(`(document.querySelector("#prompt").focus(), true)`); await send("Input.insertText", { text }); };
const t11submit = () => ev(`(document.querySelector("#composer").requestSubmit(), true)`);
const t11users = (text) => ev(`[...document.querySelectorAll("#transcript .msg.user .body")].filter((b) => b.textContent === ${JSON.stringify(text)}).length`);
const t11sends = (text) => ev(`window.__mock.sendLog.filter((x) => x.text === ${JSON.stringify(text)}).map((x) => ({ conv: x.conv, request_id: x.request_id, mode: x.mode }))`);
const t11page = async () => { await ev(`(localStorage.removeItem("vmh-drafts"), true)`); await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500); await t9ops(); await clearComposer(); };

await t3section("drafts: per conversation, across a reload", async () => {
	await t11page();
	await t11type("a draft to keep"); await wait(500);
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500); await t9ops();
	const kept = await t11();
	check("drafts: a typed draft survives a reload", kept.value === "a draft to keep", JSON.stringify(kept));
	await t9open("triage");
	const triage0 = (await t11()).value;
	await t11type("the triage draft"); await wait(100); // switched away before the 300 ms save: the switch saves it
	await t9open("ops"); const ops1 = (await t11()).value;
	await t9open("triage"); const triage1 = (await t11()).value;
	check("drafts: each conversation keeps its own draft", triage0 === "" && ops1 === "a draft to keep" && triage1 === "the triage draft", JSON.stringify({ triage0, ops1, triage1 }));
	await clearComposer();
});

await t3section("drafts: storage failing (Review Focus 3)", async () => {
	await t11page();
	await ev(`window.__mock.storageFail(true)`);
	try {
		await t11type("words that cannot be stored"); await wait(500);
		const s1 = await t11(), n0 = await ev(`window.__mock.sendLog.length`);
		await t11submit(); await wait(900);
		const s2 = await t11(), sent = await t11sends("words that cannot be stored");
		check("drafts: storage failing shows 'draft not saved' and sending still works",
			s1.draft === "draft not saved" && s1.value === "words that cannot be stored" && (await ev(`window.__mock.sendLog.length`)) === n0 + 1 && sent.length === 1 && s2.send === "accepted" && s2.value === "",
			JSON.stringify({ s1, s2, sent }));
	} finally { await ev(`window.__mock.storageFail(false)`); }
	await clearComposer();
});

await t3section("send: sending, accepted, unknown, Check and Retry", async () => {
	await t11page();
	// sending → accepted (Task 22): the field clears at once; the submitted text shows read-only above it while the POST is out.
	await ev(`window.__mock.sendMode("slow")`);
	await t11type("a slow message"); await t11submit(); await wait(500);
	const s1 = await t11(); await wait(3500); const s2 = await t11();
	check("send: at Send the field clears and the submitted text shows read-only ('sending', 'Sending…') until the POST succeeds; then 'Added to conversation'",
		s1.value === "" && s1.sent === "a slow message" && s1.sentState === "sending" && s1.send === "sending" && s1.line === "Sending…" && !s1.check && !s1.retry
		&& s2.value === "" && s2.send === "accepted" && s2.sent === null && s2.line === "Added to conversation",
		JSON.stringify({ s1, s2 }));
	// Text typed while the send is out is the next draft, untouched when the send is accepted.
	await t11type("first part"); await t11submit(); await wait(400);
	await t11type("next thoughts"); await wait(3600);
	const e1 = await t11(), firstSent = await t11sends("first part");
	await ev(`window.__mock.sendMode("ok")`);
	check("send: edits typed during an outstanding send are kept as the next draft", e1.value === "next thoughts" && e1.send === "accepted" && firstSent.length === 1, JSON.stringify({ e1, firstSent }));
	await clearComposer();
	// A network failure: unknown, with Check and Retry; the text stays.
	await ev(`window.__mock.sendMode("network")`);
	await t11type("lost in the network"); await t11submit(); await wait(600);
	const u1 = await t11();
	check("send: a network failure shows 'Delivery unknown · check status' with Check and Retry; the text stays as the submitted line",
		u1.send === "unknown" && u1.line === "Delivery unknown · check status" && u1.check && u1.retry && u1.value === "" && u1.sent === "lost in the network" && u1.sentState === "unknown" && u1.errors === 0, JSON.stringify(u1));
	// The same request then arrives (posted by the mock with the SAME id): the stream's user entry settles it by itself.
	await ev(`window.__mock.sendMode("ok")`);
	const rid = (await t11sends("lost in the network"))[0]?.request_id ?? "";
	await ev(`window.__mock.post("ops", "lost in the network", ${JSON.stringify(rid)})`); await wait(900);
	const u2 = await t11();
	check("send: the stream delivering the user entry turns unknown into accepted by itself",
		/^[0-9a-f-]{36}$/.test(rid) && u2.send === "accepted" && u2.value === "" && !u2.check && !u2.retry && (await t11users("lost in the network")) === 1, JSON.stringify({ rid, u2 }));
	// A lost reply with the stream down: Check reads the entries after the send and finds the user entry.
	await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200);
	await ev(`window.__mock.sendMode("lost-reply")`);
	await ev(`(window.__mock.calls.length = 0, true)`);
	await t11type("check this one"); await t11submit(); await wait(700);
	const c1 = await t11();
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const c2 = await t11(), read = await ev(`window.__mock.calls.some((c) => /^\\/api\\/conversations\\/ops\\/requests\\/[0-9a-f-]{36}$/.test(c.path))`);
	check("send: Check asks the agent for the send's own request id (GET …/requests/<id>) after a lost reply and marks it accepted", c1.send === "unknown" && c1.check && read && c2.send === "accepted" && c2.value === "" && !c2.check && !c2.retry, JSON.stringify({ c1, c2, read }));
	await wait(5500); // the stream comes back (and replays)
	// Retry: a lost reply again, then Retry with the SAME request id; the agent records one entry.
	await ev(`window.__mock.dropStream("ops", "transient", 4000)`); await wait(200);
	await ev(`window.__mock.sendMode("lost-reply")`);
	await t11type("retry me"); await t11submit(); await wait(700);
	const r1 = await t11();
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(900);
	const r2 = await t11(); await wait(4500);
	const sends = await t11sends("retry me"), users = await t11users("retry me");
	check("send: Retry sends the SAME request_id (sendLog) and the conversation holds one user entry",
		r1.send === "unknown" && r1.retry && r2.send === "accepted" && r2.value === "" && sends.length === 2 && sends[0].request_id && sends[0].request_id === sends[1].request_id && users === 1,
		JSON.stringify({ r1, r2, sends, users }));
});

await t3section("send: switching conversation while unknown (Review Focus 4)", async () => {
	await t11page();
	await t9open("triage"); await t11type("triage words"); await t9open("ops");
	// The failure arrives AFTER the switch to triage (the POST is held 1.2 s): it belongs to ops, never to the view on show.
	await ev(`(window.__mock.postDelay(1200), window.__mock.sendMode("network"), true)`);
	await t11type("sent from ops"); await t11submit(); await wait(200);
	await t9open("triage", 300); await wait(1600);
	const onTriage = await t11();
	await ev(`(window.__mock.postDelay(0), window.__mock.sendMode("ok"), true)`);
	await t9open("ops");
	const onOps = await t11();
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(900);
	const done = await t11(), sends = await t11sends("sent from ops");
	check("send: switching conversation while unknown keeps Check and Retry with the conversation it was sent to",
		onTriage.conv === "triage" && onTriage.send === "idle" && !onTriage.check && !onTriage.retry && onTriage.value === "triage words" && onTriage.sent === null && onTriage.errors === 0
		&& onOps.send === "unknown" && onOps.check && onOps.retry && onOps.value === "" && onOps.sent === "sent from ops" && done.send === "accepted" && sends.length === 2 && sends.every((x) => x.conv === "ops" && x.request_id === sends[0].request_id),
		JSON.stringify({ onTriage, onOps, done, sends }));
	// Up in the empty field recalls the last message sent in this conversation.
	await clearComposer();
	await ev(`(document.querySelector("#prompt").focus(), true)`); await key("ArrowUp");
	const up = await t11();
	check("composer: Up recalls the last sent message in an empty field", up.value === "sent from ops" && up.conv === "ops", JSON.stringify(up));
	await clearComposer();
	// A read-only conversation: the field and the button are disabled, with its line; no send state of its own.
	await t9open("incident-guard-web-01-1");
	const ro = await t11();
	check("composer: a read-only conversation disables the field with its line",
		(await ev(`document.querySelector("#prompt").disabled && document.querySelector("#send").disabled`)) === true && /read-only/.test(await ev(`document.querySelector("#prompt").placeholder`)) && ro.send === "idle" && !ro.check && !ro.retry,
		JSON.stringify(ro));
	await t9open("ops");
});

// Fix round 1 (review Important 1), and since Task 18 by request id alone: an earlier message with the same text never settles a
// send, and two sends of the same text each need their own entry.
await t3section("send: an earlier identical message never settles a send", async () => {
	await t11page();
	// (a) An older "continue" is already in lab-03-setup; the composer has seen nothing of that conversation yet when it sends (the
	// open, the text and the submit happen in one go, before the stream's backlog arrives), and the POST is lost.
	await ev(`window.__mock.post("lab-03-setup", "continue", "t11-older-continue")`); await wait(300);
	await ev(`window.__mock.sendMode("network")`);
	await ev(`(() => { document.querySelector('#conv-list button.conv[data-conv="lab-03-setup"], #conv-archived-list button.conv[data-conv="lab-03-setup"]').click(); const p = document.querySelector("#prompt"); p.value = "continue"; document.querySelector("#composer").requestSubmit(); return true; })()`);
	await wait(1500); // the backlog (with the older "continue") has arrived
	const a1 = await t11();
	await ev(`(document.querySelector("#send-check")?.click(), true)`); await wait(900);
	const a2 = await t11();
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-retry")?.click(), true)`); await wait(900);
	const a3 = await t11();
	check("send: an older identical message present before the send does not settle a lost send",
		a1.conv === "lab-03-setup" && a1.send === "unknown" && a1.sent === "continue" && a2.send === "unknown" && /^Not found/.test(a2.line ?? "") && a3.send === "accepted" && (await t11users("continue")) === 2,
		JSON.stringify({ a1, a2, a3, users: await t11users("continue") }));
	await t9open("ops"); await clearComposer();
	// (b) The first "yes again" is accepted by its 2xx while the stream is down (its entry not yet seen here); the second, the same
	// text, is lost. When the stream comes back with the first one's entry, that entry must not settle the second send.
	await ev(`window.__mock.dropStream("ops", "transient", 3500)`); await wait(200);
	await t11type("yes again"); await t11submit(); await wait(700);
	const b1 = await t11();
	await ev(`window.__mock.sendMode("network")`);
	await t11type("yes again"); await t11submit(); await wait(700);
	const b2 = await t11();
	await wait(3500); // the stream is back and has delivered the first entry
	const b3 = await t11();
	await ev(`(document.querySelector("#send-check")?.click(), true)`); await wait(900);
	const b4 = await t11();
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-retry")?.click(), true)`); await wait(1200);
	const b5 = await t11(), sends = await t11sends("yes again");
	check("send: two sends of the same text each need their own entry",
		b1.send === "accepted" && b2.send === "unknown" && b3.send === "unknown" && b3.sent === "yes again" && b4.send === "unknown" && /^Not found/.test(b4.line ?? "")
		&& b5.send === "accepted" && sends.length === 3 && sends[0].request_id !== sends[1].request_id && sends[1].request_id === sends[2].request_id && (await t11users("yes again")) === 2,
		JSON.stringify({ b1, b2, b3, b4, b5, sends, users: await t11users("yes again") }));
	await clearComposer();
});

// ---- Task 18 (Codex H1, ST-7): a send settles ONLY on the entry its own request id maps to ------------------------------------
// The agent answers GET /api/conversations/<name>/requests/<id> from pi-durable's submission record ({ state, entry? }); the POST's
// reply carries the same. Another client's identical text has another request id and settles nothing; a queued send (admitted, not
// yet placed) shows "Queued by agent · awaiting placement" (Task 22's wording) with Check until its OWN entry arrives.
const t18uuid = () => ev(`crypto.randomUUID()`);
await t3section("Task 18: another client's identical message never settles this send (by request id, not text)", async () => {
	await t11page();
	// Client A's send of "check again" is lost before the agent has it (nothing recorded): unknown.
	await ev(`window.__mock.sendMode("network")`);
	await t11type("check again"); await t11submit(); await wait(700);
	const a1 = await t11();
	await ev(`window.__mock.sendMode("ok")`);
	// Client B (another tab, the CLI, MCP agent_ask) sends the same words with its own request id; its entry reaches A's stream.
	const bId = await t18uuid();
	await ev(`window.__mock.post("ops", "check again", ${JSON.stringify(bId)})`); await wait(1200);
	const a2 = await t11();
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const a3 = await t11();
	// A's Retry (the SAME request id) is A's own send: it settles A.
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200);
	const a4 = await t11(), sends = await t11sends("check again");
	check("Task 18: client A's lost send is NOT settled by client B's identical text (different request id); Check says not found; A's Retry with the same id settles A",
		a1.send === "unknown" && a2.send === "unknown" && a2.sent === "check again" && a2.check && a2.retry
		&& a3.send === "unknown" && /^Not found/.test(a3.line ?? "") && a4.send === "accepted" && a4.value === "" && a4.sent === null
		&& sends.length === 3 && sends[0].request_id === sends[2].request_id && sends[1].request_id === bId && sends[0].request_id !== bId && (await t11users("check again")) === 2,
		JSON.stringify({ a1, a2, a3, a4, sends }));
	await clearComposer();
});
await t3section("Task 18: a queued send stays queued until its own entry arrives", async () => {
	await t11page();
	// The agent admits the send but the conversation is busy: queued, no entry yet.
	await ev(`window.__mock.sendMode("queued")`);
	await t11type("queued words"); await t11submit(); await wait(800);
	const q1 = await t11(), q1dis = await ev(`document.querySelector("#send").disabled`);
	await ev(`window.__mock.sendMode("ok")`);
	// Another client's identical text is placed at once; it must not settle the queued send.
	await ev(`window.__mock.post("ops", "queued words", ${JSON.stringify(await t18uuid())})`); await wait(1200);
	const q2 = await t11();
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const q3 = await t11();
	// The busy run ends and the queued send is placed: its OWN entry arrives on the stream and settles it.
	await ev(`window.__mock.placeQueued("ops")`); await wait(1200);
	const q5 = await t11();
	check("Task 18: a queued send shows 'Queued by agent · awaiting placement' with Check (no Retry, Send off); another client's identical entry leaves it queued; Check says still queued; its own later entry settles it",
		q1.send === "queued" && q1.line === "Queued by agent · awaiting placement" && q1.check && !q1.retry && q1dis === true && q1.value === "" && q1.sent === "queued words" && q1.sentState === "queued"
		&& q2.send === "queued" && q2.sent === "queued words" && q3.send === "queued" && q3.line === "Still queued by agent · awaiting placement"
		&& q5.send === "accepted" && q5.value === "" && q5.sent === null && (await t11users("queued words")) === 2,
		JSON.stringify({ q1, q1dis, q2, q3, q5 }));
	await clearComposer();
	// Withdrawn: a queued send that ended before it was placed; the text is kept read-only and Send again is offered (Task 22).
	await ev(`window.__mock.sendMode("queued")`);
	await t11type("withdrawn words"); await t11submit(); await wait(800);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.withdrawQueued("ops")`);
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const w = await t11(), wdis = await ev(`document.querySelector("#send").disabled`);
	check("Task 18: a withdrawn send (ended before it was placed) reads 'Withdrawn before delivery · draft kept', keeps its text read-only and offers Restore to draft (Send itself off: T22-K)",
		w.send === "withdrawn" && w.line === "Withdrawn before delivery · draft kept" && w.sent === "withdrawn words" && w.sentState === "withdrawn" && w.again && w.value === "" && !w.check && !w.retry && wdis === true /* (ruling T22-K: Send is off while a message is kept) */, JSON.stringify({ w, wdis }));
	await ev(`(document.querySelector("#send-again").click(), true)`); await wait(200);
	await clearComposer();
	// A reload keeps a queued send as queued (its request id and Check; never a new Send). (The mock-up's agent restarts with the
	// page, so this send is never placed: the next section's t11page clears the stored drafts.)
	await ev(`window.__mock.sendMode("queued")`);
	await t11type("queued across a reload"); await t11submit(); await wait(800);
	await ev(`window.__mock.sendMode("ok")`);
	const rid = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500); await t9ops();
	const r = await t11(), rid2 = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	check("Task 18: a reload keeps a queued send queued, with the same request id and Check, Send off",
		r.send === "queued" && r.value === "" && r.sent === "queued across a reload" && r.check && !r.retry && rid !== null && rid2 === rid && (await ev(`document.querySelector("#send").disabled`)) === true, JSON.stringify({ r, rid, rid2 }));
	// The mock-up's agent restarted with the page, so it no longer has this send (as after a reset agent volume): Check's "unknown"
	// makes the queued send unknown with Retry, and Retry (the same request id) settles it. Never a queued send with no way out.
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const k = await t11();
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200);
	const k2 = await t11(), ksends = await t11sends("queued across a reload");
	check("Task 18 follow-up: Check finding no record of a queued send makes it unknown with Retry; Retry with the same id settles it",
		k.send === "unknown" && /^Not found/.test(k.line ?? "") && k.check && k.retry && k2.send === "accepted" && k2.value === ""
		&& ksends.length === 1 && ksends[0].request_id === rid, JSON.stringify({ k, k2, ksends })); // (the send log restarted with the page: only the Retry)
});

await t3section("composer: auto-grow", async () => {
	// (final review C5: the field never takes more than a quarter of the window's height, so the 3-to-12 lines are checked on a
	// window tall enough for 12; the cap itself is checked in "final review C5".)
	await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1300, deviceScaleFactor: 1, mobile: false });
	try {
	await t11page();
	const fill = (n) => ev(`(() => { const p = document.querySelector("#prompt"); p.value = Array.from({ length: ${n} }, (_, i) => "line " + i).join("\\n"); p.dispatchEvent(new Event("input")); return Math.round(p.getBoundingClientRect().height); })()`);
	await ev(`window.__mock.appendEntries("ops", 30)`); await wait(700);
	const h0 = await fill(0), h6 = await fill(6), h12 = await fill(12), h30 = await fill(30); await wait(300);
	const strip = await ev(`Math.round(document.querySelector("#activity").getBoundingClientRect().height)`), bottom = await t9atBottom();
	const lh = await ev(`parseFloat(getComputedStyle(document.querySelector("#prompt")).lineHeight)`);
	check("composer: the field grows from 3 to 12 lines and no further; the activity strip stays 96 px and a following transcript stays at the bottom",
		h6 > h0 && h12 > h6 && h30 === h12 && Math.abs((h12 - h0) - 9 * lh) <= 4 && strip === 96 && bottom, JSON.stringify({ h0, h6, h12, h30, lh, strip, bottom }));
	await fill(0); await clearComposer();
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
});
// ---- Atlas final review, group C: sends and drafts (C1, C3, C5) -------------------------------------------------------------------
await t3section("final review C1: no send stays 'sending' or 'checking' for good (client time limits on the send path)", async () => {
	// The agent accepts the connection but never answers (the mock's delay seams). A POST past its 30 s limit: "unknown" with Check and Retry (Retry then settles it with the same
	// request id). A Check past its 15 s limit: "check failed: timed out…" and Check offered again.
	await t11page();
	// (Task 18: the floor read is gone: a send no longer reads the conversation before its POST, so there is nothing to hang there.)
	await t11type("no floor read");
	await ev(`(window.__mock.calls.length = 0, true)`);
	await t11submit(); await wait(900);
	const f2 = await t11(), floorReads = await ev(`window.__mock.calls.filter((c) => /\\/entries\\?before=/.test(c.path)).length`);
	check("Task 18: a send makes no floor read before its POST (it settles by its own request id)", f2.send === "accepted" && floorReads === 0, JSON.stringify({ f2, floorReads }));
	await clearComposer();
	// Check: the send is unknown (a network failure); its request read hangs past 15 s.
	await ev(`window.__mock.sendMode("network")`);
	await t11type("check that hangs"); await t11submit(); await wait(1200);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.delayGet("/api/conversations/ops/requests", 25000)`);
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(800);
	const c1 = await t11();
	await wait(15500);
	const c2 = await t11(), c2dis = await ev(`document.querySelector("#send-check").disabled`);
	await ev(`window.__mock.delayGet("/api/conversations/ops/requests", 0)`);
	// (5d, pre-005: the outcome leads the line and the failed Check follows it)
	check("final review C1: a Check that never answers ends after its limit as 'Delivery unknown · check status · Check failed: timed out…' with Check offered again",
		/^Checking this send's request record/.test(c1.line ?? "") && /^Delivery unknown · check status · Check failed: timed out after 15 s/.test(c2.line ?? "") && c2.check && c2dis === false
		&& (await ev(`document.querySelector("#send-check").getAttribute("aria-disabled")`)) === "false", JSON.stringify({ c1, c2, c2dis }));
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(2500);
	await clearComposer();
	// POST: the agent never answers the POST (it lands in the mock only after 60 s, past this section).
	await t11type("post that hangs");
	await ev(`window.__mock.postDelay(60000)`);
	await t11submit(); await wait(1500);
	const p1 = await t11();
	await wait(30000);
	const p2 = await t11();
	const rid = await ev(`(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}"); return all.ops?.pending?.request_id ?? null; })()`);
	await ev(`window.__mock.postDelay(0)`);
	check("final review C1: a POST that never answers ends after its limit as 'unknown' with Check and Retry, never a permanent 'sending'",
		p1.send === "sending" && p2.send === "unknown" && p2.line === "Delivery unknown · check status" && p2.check && p2.retry, JSON.stringify({ p1, p2 }));
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(2500);
	const r = await t11(), ids = (await t11sends("post that hangs")).map((x) => x.request_id);
	check("final review C1: after a timed-out POST, Retry sends the SAME request id and the send settles as accepted",
		r.send === "accepted" && rid !== null && ids.length >= 1 && ids.every((x) => x === rid), JSON.stringify({ r, ids, rid }));
	await clearComposer();
});
await t3section("final review C3: another tab's sign-out and accepted send reach this tab (storage events, synthetic)", async () => {
	// Storage events fire only in OTHER tabs, so this test dispatches the StorageEvent another tab's write would cause (synthetic).
	await t11page();
	// (1) ST-9: this tab holds ops' send as unknown; the other tab's send was accepted and it stored ops without the pending send.
	await ev(`window.__mock.sendMode("network")`);
	await t11type("two tabs, one send"); await t11submit(); await wait(1200);
	const u = await t11();
	await ev(`window.__mock.sendMode("ok")`);
	const wrote = await ev(`(() => { const raw = localStorage.getItem("vmh-drafts"); const all = JSON.parse(raw); const map = all.drafts ?? all; const d = map.ops; delete d.pending; d.text = ""; const nv = JSON.stringify(all); localStorage.setItem("vmh-drafts", nv); dispatchEvent(new StorageEvent("storage", { key: "vmh-drafts", oldValue: raw, newValue: nv, storageArea: localStorage })); return true; })()`);
	await wait(300);
	const after = await t11();
	await t9open("triage"); await t9open("ops");
	const stored = await ev(`(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts") ?? "null"); const map = all?.drafts ?? all ?? {}; return map.ops ? { pending: !!map.ops.pending } : null; })()`);
	check("final review C3 (ST-9): another tab's accepted send clears this tab's stale pending send, and this tab never writes it back",
		u.send === "unknown" && wrote && after.send === "idle" && !after.check && after.value === "" && after.sent === null && (stored === null || stored.pending === false), JSON.stringify({ u, after, stored }));
	await clearComposer();
	// (2) TRI-6/SEC-1: the other tab signs out (its marker); this tab then writes no draft at all.
	// (Task 18 carry: the marker is a JSON stamp { at, id } as composer.js clearDrafts writes it; a junk value is ignored.)
	await ev(`(() => { const m = JSON.stringify({ at: Date.now(), id: crypto.randomUUID() }); localStorage.setItem("vmh-signed-out", m); dispatchEvent(new StorageEvent("storage", { key: "vmh-signed-out", newValue: m, storageArea: localStorage })); localStorage.removeItem("vmh-drafts"); dispatchEvent(new StorageEvent("storage", { key: "vmh-drafts", newValue: null, storageArea: localStorage })); return true; })()`);
	await t11type("typed after the other tab signed out"); await wait(600);
	await t9open("triage"); await wait(200);
	const after2 = await ev(`localStorage.getItem("vmh-drafts")`);
	await ev(`(localStorage.removeItem("vmh-signed-out"), true)`);
	check("final review C3 (TRI-6, SEC-1): after a sign-out in another tab this tab writes no draft (typing, a switch)", after2 === null, String(after2).slice(0, 200));
});
// ---- Task 18 carry (final re-review, ruling FR-RR) --------------------------------------------------------------------------------
const t18storage = (raw) => ev(`(() => { const nv = ${raw === undefined ? `localStorage.getItem("vmh-drafts")` : JSON.stringify(raw)}; dispatchEvent(new StorageEvent("storage", { key: "vmh-drafts", newValue: nv, storageArea: localStorage })); return true; })()`);
const t18stored = (text) => ev(`(localStorage.getItem("vmh-drafts") ?? "").includes(${JSON.stringify(text)})`);
await t3section("Task 18 carry: a pending send that lives only in memory survives other tabs' storage writes", async () => {
	await t11page();
	await ev(`window.__mock.storageFail(true)`);
	try {
		// Open conversation: the send is lost (unknown) and could not be stored ("draft not saved"); another tab then writes drafts.
		await ev(`window.__mock.sendMode("network")`);
		await t11type("memory only, open"); await t11submit(); await wait(800);
		const u1 = await t11();
		await t18storage(JSON.stringify({ "other-tab": { text: "theirs", ctx: [], at: Date.now() } })); await wait(300);
		const u2 = await t11(), u2dis = await ev(`document.querySelector("#send").disabled`);
		// Not the open conversation: the same, after switching away (the switch's save fails too).
		await t9open("triage");
		await t11type("memory only, away"); await t11submit(); await wait(800);
		await t9open("ops"); await t18storage(JSON.stringify({ "other-tab": { text: "theirs again", ctx: [], at: Date.now() } })); await wait(300);
		await t9open("triage");
		const a2 = await t11();
		check("Task 18 carry: while storage refuses writes, an unknown send held only in memory keeps Check, Retry and its request id after another tab's storage write (open and other conversation); Send stays off",
			u1.send === "unknown" && u1.draft === "draft not saved" && u2.send === "unknown" && u2.check && u2.retry && u2.sent === "memory only, open" && u2dis === true
			&& a2.conv === "triage" && a2.send === "unknown" && a2.check && a2.retry && a2.sent === "memory only, away", JSON.stringify({ u1, u2, u2dis, a2 }));
	} finally { await ev(`window.__mock.storageFail(false)`); await ev(`window.__mock.sendMode("ok")`); }
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200);
	const t = await t11(), tsends = await t11sends("memory only, away");
	await t9open("ops"); await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200);
	const o = await t11(), osends = await t11sends("memory only, open");
	check("Task 18 carry: once storage works again, each Retry uses the send's ORIGINAL request id and settles it",
		t.send === "accepted" && o.send === "accepted" && tsends.length === 2 && tsends[0].request_id === tsends[1].request_id && osends.length === 2 && osends[0].request_id === osends[1].request_id,
		JSON.stringify({ t, o, tsends, osends }));
	await clearComposer();
});
await t3section("Task 18 carry: a junk or stale sign-out marker never stops drafts or wipes a pending send", async () => {
	await t11page();
	// A junk marker from another tab (not the stamp clearDrafts writes): an unknown send keeps Check and Retry, and drafts are written.
	await ev(`window.__mock.sendMode("network")`);
	await t11type("junk marker send"); await t11submit(); await wait(800);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(localStorage.setItem("vmh-signed-out", "junk"), dispatchEvent(new StorageEvent("storage", { key: "vmh-signed-out", newValue: "junk", storageArea: localStorage })), true)`); await wait(200);
	const j = await t11();
	await t9open("triage"); await t11type("written after junk"); await wait(600);
	const jStored = await t18stored("written after junk");
	await t9open("ops");
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200);
	const j2 = await t11();
	check("Task 18 carry: a junk sign-out marker leaves the unknown send's Check and Retry, and drafts are still written",
		j.send === "unknown" && j.check && j.retry && j.sent === "junk marker send" && jStored === true && j2.send === "accepted", JSON.stringify({ j, jStored, j2 }));
	await t9open("triage"); await clearComposer(); await t9open("ops");
	// A stale marker from an earlier session, stamped by a clock that later stepped back (an hour ahead of now), present when a new
	// page starts: the new session writes drafts, and its first authenticated read (sign-in) clears the marker.
	await ev(`(localStorage.setItem("vmh-signed-out", String(Date.now() + 3_600_000)), localStorage.removeItem("vmh-drafts"), true)`);
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500); await t9ops();
	await t11type("a new session's draft"); await wait(600);
	const sStored = await t18stored("a new session's draft"), marker = await ev(`localStorage.getItem("vmh-signed-out")`);
	check("Task 18 carry: a stale sign-out marker (a backwards clock step) does not stop a new session's drafts, and sign-in clears it",
		sStored === true && marker === null, JSON.stringify({ sStored, marker }));
	await clearComposer();
	// A real sign-out after this page started still stops it (the stamp clearDrafts writes, from another tab).
	await ev(`(() => { const m = JSON.stringify({ at: Date.now() - 3_600_000, id: crypto.randomUUID() }); localStorage.setItem("vmh-signed-out", m); return true; })()`);
	await t11type("after a real sign-out"); await wait(600);
	const rStored = await t18stored("after a real sign-out");
	await ev(`(localStorage.removeItem("vmh-signed-out"), localStorage.removeItem("vmh-drafts"), true)`);
	check("Task 18 carry: a real sign-out stamp written after this page started stops its draft writes, whatever its clock says (no storage event needed)",
		rStored === false, JSON.stringify({ rStored }));
});
await t3section("final review C5: one composer height across its lines; the field's growth is capped by the window", async () => {
	// A11Y-4 (T11-c): the composer's height is the same with the hint, "sending…", "unknown" with Check and Retry, and "draft not
	// saved", at the default dock (480 px at 1440) and at its narrowest (360 px). A11Y-12: on a short window a long draft leaves
	// the transcript room (the field takes at most a quarter of the window's height).
	const h = () => ev(`Math.round(document.querySelector("#composer").getBoundingClientRect().height)`);
	const heights = {};
	for (const w of [480, 360]) {
		await ev(`(localStorage.removeItem("vmh-drafts"), true)`); await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&dw=${w}`, 2500); await t9ops(); await clearComposer();
		const dock = await ev(`Math.round(document.querySelector("#dock")?.getBoundingClientRect().width ?? 0)`);
		const hint = await h();
		await ev(`window.__mock.postDelay(3000)`); await t11type("height check"); await t11submit(); await wait(600);
		const sending = await h();
		await wait(3000); await ev(`window.__mock.postDelay(0)`);
		await clearComposer(); await ev(`window.__mock.sendMode("network")`); await t11type("height check two"); await t11submit(); await wait(1000);
		const unknown = await h(); await ev(`window.__mock.sendMode("ok")`);
		await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1500); await clearComposer();
		await ev(`window.__mock.storageFail(true)`); await t11type("x"); await wait(600);
		const notSaved = await h(), dl = (await t11()).draft;
		await ev(`window.__mock.storageFail(false)`); await clearComposer();
		heights[w] = { dock, hint, sending, unknown, notSaved, dl };
	}
	const same = (x) => x.hint > 0 && [x.sending, x.unknown, x.notSaved].every((v) => Math.abs(v - x.hint) <= 1) && x.dl === "draft not saved";
	check("final review C5 (A11Y-4): the composer keeps one height across the hint, sending, unknown and 'draft not saved', at 480 px and 360 px", same(heights[480]) && same(heights[360]), JSON.stringify(heights));
	await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 560, deviceScaleFactor: 1, mobile: false });
	try {
		await t11page();
		await ev(`(() => { const p = document.querySelector("#prompt"); p.focus(); p.value = Array.from({ length: 30 }, (_, i) => "line " + (i + 1)).join("\\n"); p.dispatchEvent(new Event("input")); return true; })()`); await wait(300);
		const g = await ev(`({ rows: document.querySelector("#prompt").rows, field: Math.round(document.querySelector("#prompt").getBoundingClientRect().height), box: document.querySelector("#transcript").clientHeight, inner: innerHeight })`);
		// (Measured: 3641bb7 grew the field to 12 rows, 278 px, and left the transcript 32 px; capped, 5 rows, 131 px, 84 px.)
		check("final review C5 (A11Y-12): on a 560 px window a 30-line draft takes at most a quarter of the window, and the transcript keeps room", g.field <= g.inner * 0.25 + 2 && g.rows >= 3 && g.box >= 80, JSON.stringify(g));
		await clearComposer();
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
});
// ---- T11 END ----------------------------------------------------------------------------------------------------------------

// ---- final review D BEGIN: transcript, accessibility, themes ----------------------------------------------------------------------
await t3section("final review D1: the transcript never scrolls sideways (rich and charts fixtures, default 480 px dock at 1440)", async () => {
	// The default agent dock (480 px) at a 1440-wide window: every entry stays inside the transcript;
	// long code lines scroll inside their own code body, long tool summaries are cut inside their own card.
	const res = [];
	for (const conv of ["rich", "charts"]) {
		await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
		await ev(`(localStorage.removeItem("vmh-dock-w-agent"), localStorage.removeItem("vmh-dock-mode"), true)`);
		await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=${conv}`, 3000);
		await ev(`(async () => { for (const d of document.querySelectorAll("#transcript details")) d.open = true; await new Promise((r) => setTimeout(r, 400)); return true; })()`);
		const m = await ev(`(() => { const t = document.querySelector("#transcript"); const d = document.querySelector("#dock").getBoundingClientRect(); const tr = { right: Math.min(d.right, t.getBoundingClientRect().right) }; const tR = Math.round(t.getBoundingClientRect().right - d.right);
			const over = [...t.querySelectorAll(".msg, .msg .body, .calls, details.call, .rt-code, .chartblock")]
				.filter((e) => e.getBoundingClientRect().right > tr.right + 1).map((e) => e.className + ":" + Math.round(e.getBoundingClientRect().right - tr.right));
			return JSON.stringify({ tR, dock: Math.round(document.querySelector("#dock").getBoundingClientRect().width), sw: t.scrollWidth, cw: t.clientWidth, over: over.slice(0, 6), n: over.length }); })()`);
		res.push([conv, JSON.parse(m)]);
	}
	await send("Emulation.clearDeviceMetricsOverride"); await wait(300);
	check("final review D1: rich and charts fixtures: the transcript stays inside the dock, its scrollWidth <= clientWidth, and no entry, body, tool card, code or chart block past its right edge",
		res.every(([, m]) => m.tR <= 0 && m.sw <= m.cw + 1 && m.n === 0), JSON.stringify(res));
});
// ---- Atlas final review, group D: D2 live regions announce only real changes (A11Y-2, TRI-8) -------------------------------------
await t3section("final review D2: live regions are written only when their text changes", async () => {
	// A MutationObserver counts text and child changes (an inserted or rewritten text is what a screen reader announces) in each
	// live region while nothing changes: two full refreshes (a bare visibilitychange re-reads everything), a 'draft not saved'
	// state across several pauses in typing, and four paints of one compaction.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 3000);
	const attrs = await ev(`JSON.stringify({ tags: document.querySelector("#status-tags").getAttribute("aria-live"), cur: document.querySelector("#reviews-tray .reviews-currency").getAttribute("role") })`);
	check("final review D2: the header row is not a live region and the tray's currency line (a clock time) is not a status", attrs === JSON.stringify({ tags: null, cur: null }), attrs);
	await ev(`(() => { window.__d2 = {}; for (const sel of ["#status-tags", "#review-strip", "#act-state", "#send-line", "#draft-line"]) { const el = document.querySelector(sel); window.__d2[sel] = 0;
		new MutationObserver((ms) => { window.__d2[sel] += ms.filter((m) => m.type !== "attributes").length; }).observe(el, { childList: true, characterData: true, subtree: true }); } return true; })()`);
	await ev(`(document.querySelector("#review-strip .rs-open, #review-strip button")?.focus(), true)`);
	const f0 = await ev(`document.activeElement?.closest("#review-strip") ? document.activeElement.className : "none"`);
	for (let i = 0; i < 2; i++) { await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(3000); }
	const f1 = await ev(`document.activeElement?.closest("#review-strip") ? document.activeElement.className : "none"`);
	const polls = JSON.parse(await ev(`JSON.stringify(window.__d2)`));
	check("final review D2 (TRI-8): two full refreshes with nothing changed write no text into the header row or the review strip, and focus on the strip's button stays",
		polls["#status-tags"] === 0 && polls["#review-strip"] === 0 && f0 !== "none" && f1 === f0, JSON.stringify({ polls, f0, f1 }));
	try {
		await ev(`window.__mock.storageFail(true)`);
		for (const w of ["one", " two", " three"]) { await t11type(w); await wait(900); }
		const dl = JSON.parse(await ev(`JSON.stringify({ n: window.__d2["#draft-line"], s: window.__d2["#send-line"], shown: !document.querySelector("#draft-line").hidden })`));
		check("final review D2: 'draft not saved' across three pauses in typing is never rewritten (the line shown, no text mutation)", dl.shown && dl.n === 0 && dl.s === 0, JSON.stringify(dl));
	} finally { await ev(`window.__mock.storageFail(false)`); await clearComposer(); }
	await ev(`window.__mock.streamRun("ops", [0, 250, 500, 750].map((at, i) => ({ at, busy: true, compacting: "threshold, blocking", partial: "part " + i })))`); await wait(1500);
	const ac = JSON.parse(await ev(`JSON.stringify({ n: window.__d2["#act-state"], t: document.querySelector("#act-state").textContent })`));
	check("final review D2: four paints of one compaction write #act-state once", ac.n === 1 && /compacting the conversation/.test(ac.t), JSON.stringify(ac));
	await wait(1500);
});
// ---- Atlas final review, group D: D3 a visible focus ring in Intersect light (A11Y-3, A11Y-11) -----------------------------------
// Each control is focused from the keyboard (a Tab press first, so :focus-visible applies to a programmatic focus); its computed
// outline colour is compared with the background behind it (the first opaque ancestor background, WCAG 2 relative luminance).
const D3_FN = `const px = (c) => { const p = document.createElement("canvas").getContext("2d"); p.clearRect(0, 0, 1, 1); p.fillStyle = "#000"; p.fillStyle = c; p.fillRect(0, 0, 1, 1); const d = [...p.getImageData(0, 0, 1, 1).data]; return [...d.slice(0, 3), d[3] / 255]; };
	const D3_BG = (e) => { const layers = []; for (; e; e = e.parentElement) { const c = px(getComputedStyle(e).backgroundColor); if (c[3] > 0) layers.push(c); if (c[3] === 1) break; }
		let out = [255, 255, 255]; for (const c of layers.reverse()) out = out.map((v, i) => c[i] * c[3] + v * (1 - c[3])); return out; };
	const L = (c) => { const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
	const ratio = (f, b) => { const x = L(f), y = L(b); return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100; };`;
const D3_RING = `(sel) => { ${D3_FN} const el = document.querySelector(sel); if (!el) return { sel, missing: true }; if (el.tabIndex < 0 && !el.hasAttribute("tabindex")) el.tabIndex = -1; el.focus();
	const cs = getComputedStyle(el);
	const bg = D3_BG(el.parentElement), fg = px(cs.outlineColor);
	return { sel, fv: el.matches(":focus-visible"), style: cs.outlineStyle, ratio: ratio(fg, bg) }; }`;
await t3section("final review D3: focus rings of 3:1 or more in Intersect light, and the context chip's ×", async () => {
	const out = [];
	await go(`file://${MOCK}#theme=light&tab=fleet&dock=agent&conv=ops`, 2600);
	await key("Tab"); out.push(await ev(`(${D3_RING})("#prompt")`), await ev(`(${D3_RING})(".chip-pair")`));
	await ev(`(document.querySelector('tr.vrow[data-vm="web-03"] input').click(), [...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent)).click(), true)`); await wait(300);
	await key("Tab"); out.push(await ev(`(${D3_RING})("#composer-ctx .ctx-x")`));
	const x = await ev(`(() => { ${D3_FN} const b = document.querySelector("#composer-ctx .ctx-x"); return { color: getComputedStyle(b).color, ratio: ratio(px(getComputedStyle(b).color), D3_BG(b)) }; })()`);
	await ev(`(document.querySelector("#composer-ctx .ctx-x").click(), true)`); await wait(200);
	await ev(`(document.querySelector("#reviews-btn").click(), true)`); await wait(500);
	await key("Tab"); out.push(await ev(`(${D3_RING})("#reviews-tray .plan")`));
	await key("Escape"); await wait(200);
	await ev(`(document.querySelector("#palette-btn").click(), true)`); await wait(400);
	await key("Tab"); out.push(await ev(`(${D3_RING})(".palette-q")`));
	await key("Escape"); await wait(200);
	check("final review D3 (A11Y-3): in Intersect light the field, a header chip pair, the context chip's ×, a tray plan and the palette field each show a solid focus ring of 3:1 or more",
		out.every((o) => !o.missing && o.style !== "none" && o.ratio >= 3), JSON.stringify(out));
	check("final review D3 (A11Y-11): the context chip's × is 4.5:1 or more on its chip in light", x.ratio >= 4.5, JSON.stringify(x));
});
// ---- Atlas final review, group D: D4 the first fleet read keeps the reader's place (TRI-3, T13-M1) --------------------------------
await t3section("final review D4: bodies drawn before the first fleet read gain their find buttons and the reader keeps their place", async () => {
	// fleetdelay holds the fleet's first read, so long-run's backlog is drawn with no names known; the reader scrolls up into it;
	// then the fleet lands: the early bodies gain "find <name>" buttons and the same entry stays first on show at the same offset.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=long-run&fleetdelay=5000`, 1800);
	const FV = `(() => { const T = document.querySelector("#transcript"); const top = T.scrollTop; const n = [...T.querySelectorAll(":scope > [data-id]")].find((x) => x.offsetTop + x.offsetHeight > top + 1); return n ? { id: n.dataset.id, off: n.offsetTop - top } : null; })()`;
	const early = await ev(`document.querySelectorAll("#transcript .body[data-rich-early]").length`);
	const finds0 = await ev(`document.querySelectorAll("#transcript .rt-find").length`);
	await ev(`(() => { const T = document.querySelector("#transcript"); T.scrollTop = Math.round(T.scrollHeight * 0.4); T.dispatchEvent(new Event("scroll")); return true; })()`); await wait(400);
	const before = await ev(FV), h0 = await ev(`document.querySelector("#transcript").scrollHeight`);
	for (let t0 = Date.now(); Date.now() - t0 < 9000;) { if ((await ev(`document.querySelectorAll("#transcript .rt-find").length`)) > 0) break; await wait(200); }
	await wait(600);
	const after = await ev(FV), h1 = await ev(`document.querySelector("#transcript").scrollHeight`);
	const finds1 = await ev(`document.querySelectorAll("#transcript .rt-find").length`), left = await ev(`document.querySelectorAll("#transcript .body[data-rich-early]").length`);
	const r = { early, finds0, finds1, left, before, after, grew: h1 - h0 };
	check("final review D4: entries drawn before the first fleet read gain their find buttons once the fleet lands", early > 0 && finds0 === 0 && finds1 > 0 && left === 0, JSON.stringify(r));
	check("final review D4: a reader scrolled up keeps the same first visible entry at the same offset across that redraw", before && after && after.id === before.id && Math.abs(after.off - before.off) <= 2, JSON.stringify(r));
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 1500); // (later sections start on ops)
});
// ---- Atlas final review, group D: D5 focus hand-offs, head room, bulk inserts, names, the palette key (A11Y-5, 7, 8, 9, 10) ------
const d5act = () => ev(`(() => { const a = document.activeElement; return a === document.body || !a ? "body" : a.id ? "#" + a.id : a.className; })()`);
await t3section("final review D5 (A11Y-5): focus goes to a sensible control when the focused one or its pane hides", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	const r = {};
	// The pill: scrolled up, new entries, the pill pressed from the keyboard; it hides and the transcript takes the focus.
	await ev(`window.__mock.appendEntries("ops", 40)`); await wait(700);
	await ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = t.scrollHeight - t.clientHeight - 400; t.dispatchEvent(new Event("scroll")); return true; })()`); await wait(250);
	await ev(`window.__mock.appendEntries("ops", 3)`); await wait(700);
	r.pillShown = await ev(`!document.querySelector("#new-pill").hidden`);
	await ev(`(document.querySelector("#new-pill").focus(), true)`); r.pillFocus = await d5act();
	await ev(`(document.querySelector("#new-pill").click(), true)`); await wait(300);
	r.pill = await d5act();
	await ev(`(document.querySelector("#return-point").focus(), document.querySelector("#return-point").click(), true)`); await wait(300);
	r.ret = await d5act();
	// A conversation picked in the switcher: the composer's field.
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(200);
	await ev(`(() => { const b = document.querySelector('#conv-list button.conv[data-conv="rich"]'); b.focus(); b.click(); return true; })()`); await wait(900);
	r.pick = await d5act();
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(200);
	await ev(`(() => { const b = document.querySelector('#conv-list button.conv[data-conv="ops"]'); b.focus(); b.click(); return true; })()`); await wait(900);
	// The dock switched to the Inspector (I) with the transcript focused: the focus goes into the shown pane, never the body.
	await ev(`(document.querySelector("#transcript").focus(), true)`); await key("i"); await wait(400);
	r.dockI = await d5act();
	await ev(`(document.querySelector("#dock-agent-btn").click(), true)`); await wait(300);
	await ev(`(document.querySelector("#transcript").focus(), true)`); await key("z"); await wait(400);
	r.dockZ = await d5act();
	await key("z"); await wait(300);
	// Retry pressed from the keyboard and the send accepted: Check and Retry hide; the field takes the focus.
	// SUPERSEDED (review Minor 3) by the section "final review D5 (A11Y-5), held stream" below: here the stream's lookup has usually
	// settled the send within the 800 ms wait, so Retry is already hidden and the press proves nothing (it passed while the real
	// keyboard press dropped the focus to <body>). Kept, name and assertion unchanged, as a check that nothing else moved the focus.
	await ev(`window.__mock.sendMode("lost-reply")`);
	await t11type("d5 retry"); await t11submit(); await wait(800);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-retry").focus(), document.querySelector("#send-retry").click(), true)`); await wait(1200);
	r.retry = await d5act();
	await wait(1500); await clearComposer();
	check("final review D5 (A11Y-5): the pill and the return point give the focus to the transcript, a switcher pick to the field, I to the Inspector, Z to the focus button, an accepted Retry to the field; never the body",
		r.pill === "#transcript" && r.ret === "#transcript" && r.pick === "#prompt" && (r.dockI === "#insp-title" || r.dockI === "#dock-insp-btn") && r.dockZ === "#focus-toggle" && r.retry === "#prompt", JSON.stringify(r));
});
// ---- final review D5 (A11Y-5), held stream (fix/atlas-d5-retry-focus) -------------------------------------------------------------
// The D5 check above presses Retry 800 ms after a lost reply; by then the stream's lookup has usually settled the send, so Retry is
// already hidden and its press proves nothing (the check passed while focus fell to <body> at every real press). Here the stream is
// HELD (dropStream), so the send really is unknown when Retry or Check is pressed from the keyboard. A sampler in the page records
// document.activeElement every 10 ms, and just after every focusout with no new target, from the press on: the focus must never rest
// on <body>, and it must end where the owner can carry on. Each case starts from a fresh page (the held stream goes with it).
const d5hold = async (text, mode = "lost-reply") => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 1500); // (a page of the mock-up first: t11page clears its storage)
	await t11page();
	await ev(`window.__mock.dropStream("ops", "transient", 15000)`); await wait(200);
	await ev(`window.__mock.sendMode(${JSON.stringify(mode)})`);
	await t11type(text); await t11submit(); await wait(700);
	return t11();
};
// The sampler: started before the press, read after it ({ body: samples on <body>, n: samples, seen: the distinct places in order }).
const d5sample = () => ev(`(() => { const s = window.__d5s = { body: 0, n: 0, seen: [], stop: null }; const at = () => { const a = document.activeElement; return !a || a === document.body ? "body" : a.id ? "#" + a.id : a.tagName; };
	const note = () => { const w = at(); s.n++; if (w === "body") s.body++; if (s.seen.at(-1) !== w) s.seen.push(w); };
	const fo = (e) => { if (!e.relatedTarget) setTimeout(note, 0); }; document.addEventListener("focusout", fo, true);
	const iv = setInterval(note, 10); s.stop = () => { clearInterval(iv); document.removeEventListener("focusout", fo, true); }; note(); return true; })()`);
const d5read = async () => JSON.parse(await ev(`(() => { const s = window.__d5s; s.stop(); return JSON.stringify({ body: s.body, n: s.n, seen: s.seen.slice(0, 12) }); })()`));
const d5until = async (want, ms = 4000) => { for (let t = 0; t < ms; t += 100) { if ((await ev(`document.querySelector("#composer").dataset.send`)) === want) return true; await wait(100); } return false; };
const d5press = async (sel) => { await ev(`(document.querySelector(${JSON.stringify(sel)}).focus(), true)`); const at = await d5act(); await d5sample(); await key("Enter"); return at; };
await t3section("final review D5 (A11Y-5), held stream: Retry and Check pressed from the keyboard while the send is really unknown", async () => {
	// 1. An accepted Retry: the field takes the focus; the focus never rests on <body>, at the press or after the accept.
	const a0 = await d5hold("d5 held retry");
	await ev(`window.__mock.sendMode("ok")`);
	const aAt = await d5press("#send-retry");
	const aOk = await d5until("accepted"); await wait(600);
	const aSeen = await d5read(), aEnd = await d5act();
	check("final review D5 (A11Y-5), held stream: Retry is pressed from the keyboard while the send is unknown (shown and focused at the press)",
		a0.send === "unknown" && a0.retry && aAt === "#send-retry", JSON.stringify({ a0, aAt }));
	check("final review D5 (A11Y-5), held stream: an accepted Retry gives the focus to the field and never leaves it on the body (at the press or after the accept)",
		aOk && aEnd === "#prompt" && aSeen.body === 0, JSON.stringify({ aOk, aEnd, aSeen }));
	// 2. A Retry answered 401 (ruling R5-A: the sign-in; the send stays unknown): the focus ends on Retry or Check, never the body.
	const b0 = await d5hold("d5 held signin");
	await ev(`window.__mock.sendMode("unauthorised")`);
	const bAt = await d5press("#send-retry"); await wait(1500);
	const bSeen = await d5read(), bEnd = await d5act(), b1 = await t11();
	// (the sign-in line proves the Retry was really sent and answered 401: a press that did nothing would leave "check status")
	check("final review D5 (A11Y-5, R5-A), held stream: a Retry answered 401 leaves the send unknown and the focus on Retry or Check, never on the body",
		b0.send === "unknown" && b0.retry && bAt === "#send-retry" && b1.send === "unknown" && b1.line === "Delivery unknown · sign in, then Check" && b1.retry
		&& (bEnd === "#send-retry" || bEnd === "#send-check") && bSeen.body === 0, JSON.stringify({ b0, bAt, b1, bEnd, bSeen }));
	// 2b. The same with the POST held 1.2 s, so the Retry is really out for a while (Check and Retry hidden: "Sending…"): the field
	// holds the focus meanwhile, and Retry gets it back when the 401 leaves the send unknown again.
	await ev(`window.__mock.postDelay(1200)`);
	const cAt = await d5press("#send-retry"); await wait(500);
	const cMid = await d5act(), cMidState = await ev(`document.querySelector("#composer").dataset.send`);
	await wait(1600);
	const cSeen = await d5read(), cEnd = await d5act(), c1 = await t11();
	check("final review D5 (A11Y-5, R5-A), held stream: while a Retry's POST is out the field holds the focus; the 401 gives it back to Retry; never the body",
		cAt === "#send-retry" && cMidState === "sending" && cMid === "#prompt" && c1.send === "unknown" && cEnd === "#send-retry" && cSeen.body === 0, JSON.stringify({ cAt, cMidState, cMid, c1, cEnd, cSeen }));
	// 2c. Typing in the field while that Retry is out: the 401 leaves the focus in the field (the owner is writing; nothing pulls it away).
	const dAt = await d5press("#send-retry"); await wait(400);
	await send("Input.insertText", { text: "x" }); await wait(1800);
	const dSeen = await d5read(), dEnd = await d5act(), dVal = await ev(`document.querySelector("#prompt").value`), dState = await ev(`document.querySelector("#composer").dataset.send`);
	check("final review D5 (A11Y-5), held stream: typing in the field while a Retry is out keeps the focus in the field when the 401 comes back",
		dAt === "#send-retry" && dState === "unknown" && dEnd === "#prompt" && dVal === "x" && dSeen.body === 0, JSON.stringify({ dAt, dState, dEnd, dVal, dSeen }));
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = ""; p.dispatchEvent(new Event("input")); return true; })()`);
	// 2d. (review Minor 1) Clicking in the field, or moving in it with a key, while that Retry is out: the owner has taken the field,
	// so the 401 leaves the focus there even though its text did not change. A real mouse click (CDP) and a real ArrowLeft.
	for (const how of ["click", "key"]) {
		const hAt = await d5press("#send-retry"); await wait(400);
		if (how === "click") {
			const r = JSON.parse(await ev(`JSON.stringify(document.querySelector("#prompt").getBoundingClientRect())`));
			const x = r.x + r.width / 2, y = r.y + r.height / 2;
			await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
			await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
		} else await key("ArrowLeft");
		await wait(1600);
		const hSeen = await d5read(), hEnd = await d5act(), hState = await ev(`document.querySelector("#composer").dataset.send`), hVal = await ev(`document.querySelector("#prompt").value`);
		check(`final review D5 (A11Y-5, review Minor 1), held stream: a ${how === "click" ? "click" : "key press"} in the field while a Retry is out keeps the focus in the field when the 401 comes back`,
			hAt === "#send-retry" && hState === "unknown" && hVal === "" && hEnd === "#prompt" && hSeen.body === 0, JSON.stringify({ how, hAt, hState, hVal, hEnd, hSeen }));
		await ev(`(document.querySelector("#send-retry").focus(), true)`); // (each pass starts from Retry again)
	}
	await ev(`(window.__mock.postDelay(0), window.__mock.sendMode("ok"), true)`);
	// 3. Check pressed from the keyboard (its own page and held stream, so the send is unknown at the press whatever the run's pace);
	// its answer settles the send (accepted), so Check and Retry hide: the field, never the body.
	const e0 = await d5hold("d5 held check");
	await ev(`window.__mock.sendMode("ok")`);
	const eAt = await d5press("#send-check");
	const eOk = await d5until("accepted"); await wait(600);
	const eSeen = await d5read(), eEnd = await d5act();
	check("final review D5 (A11Y-5), held stream: Check pressed from the keyboard and then hidden (the send accepted) gives the focus to the field, never the body",
		e0.send === "unknown" && e0.check && eAt === "#send-check" && eOk && eEnd === "#prompt" && eSeen.body === 0, JSON.stringify({ e0, eAt, eOk, eEnd, eSeen }));
	// 4. The owner moves on while a Retry is out (to the conversation switcher): the accept does not pull the focus back to the field.
	const f0 = await d5hold("d5 held moved on");
	await ev(`(window.__mock.postDelay(1200), window.__mock.sendMode("ok"), true)`);
	const fAt = await d5press("#send-retry"); await wait(400);
	await ev(`(document.querySelector("#conv-switch").focus(), true)`);
	const fOk = await d5until("accepted"); await wait(600);
	const fSeen = await d5read(), fEnd = await d5act();
	await ev(`(window.__mock.postDelay(0), true)`);
	check("final review D5 (A11Y-5), held stream: focus moved elsewhere while a Retry is out stays there when the send is accepted",
		f0.send === "unknown" && fAt === "#send-retry" && fOk && fEnd === "#conv-switch" && fSeen.body === 0, JSON.stringify({ f0, fAt, fOk, fEnd, fSeen }));
	// 5. A Retry the agent answers "queued" (a busy conversation): Retry hides and Check stays, so the focus goes to Check (the next
	// control on show), never the body. The first attempt fails on the network (nothing recorded), so the Retry is a new admission.
	// (Last: it leaves a queued send behind; the next section loads a fresh page.)
	const g0 = await d5hold("d5 held queued", "network");
	await ev(`window.__mock.sendMode("queued")`);
	const gAt = await d5press("#send-retry");
	const gOk = await d5until("queued"); await wait(600);
	const gSeen = await d5read(), gEnd = await d5act(), g1 = await t11();
	await ev(`(window.__mock.sendMode("ok"), true)`);
	check("final review D5 (A11Y-5), held stream: a Retry answered 'queued' hides Retry and gives the focus to Check, never the body",
		g0.send === "unknown" && gAt === "#send-retry" && gOk && g1.check && !g1.retry && gEnd === "#send-check" && gSeen.body === 0, JSON.stringify({ g0, gAt, gOk, g1, gEnd, gSeen }));
	await clearComposer();
});
await t3section("final review D5 (A11Y-5, A11Y-8): load earlier keeps its focus; bulk inserts are made under aria-busy", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	// Every childList change of the transcript that adds more than one entry is checked for aria-busy="true" at that moment.
	await ev(`(() => { window.__d5 = { bulk: 0, busy: 0, sizes: [] }; const T = document.querySelector("#transcript");
		new MutationObserver((ms) => { for (const m of ms) { const n = [...m.addedNodes].filter((x) => x.nodeType === 1 && x.dataset?.id).length; if (n > 1) { window.__d5.bulk++; window.__d5.sizes.push(n); if (T.getAttribute("aria-busy") === "true") window.__d5.busy++; } } })
			.observe(T, { childList: true }); return true; })()`);
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(200);
	await ev(`(document.querySelector('#conv-list button.conv[data-conv="long-run"]').click(), true)`); await wait(2500); // its backlog of 200
	await ev(`window.__mock.entriesDelay(900)`);
	await ev(`(() => { const b = document.querySelector("#load-earlier"); b.scrollIntoView(); b.focus(); b.click(); return true; })()`); await wait(300);
	const during = await ev(`JSON.stringify({ dis: document.querySelector("#load-earlier").disabled, aria: document.querySelector("#load-earlier").getAttribute("aria-disabled"), focus: document.activeElement?.id })`);
	await wait(1500); await ev(`window.__mock.entriesDelay(0)`);
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(200);
	await ev(`(document.querySelector('#conv-list button.conv[data-conv="ops"]').click(), true)`); await wait(1200); // a re-attached kept view
	const d5 = JSON.parse(await ev(`JSON.stringify(window.__d5)`)), after = await ev(`document.querySelector("#transcript").getAttribute("aria-busy")`);
	check("final review D5 (A11Y-5): during an earlier read the button is aria-disabled (not disabled) and keeps the focus", JSON.parse(during).dis === false && JSON.parse(during).aria === "true" && JSON.parse(during).focus === "load-earlier", during);
	check("final review D5 (A11Y-8): the backlog, the earlier page and the re-attached view are each inserted while the log is aria-busy, cleared afterwards",
		d5.bulk >= 3 && d5.busy === d5.bulk && after === null, JSON.stringify({ ...d5, after }));
});
await t3section("final review D5 (A11Y-7, A11Y-9, A11Y-10): head room, names and the palette key", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false, failure: "max_turns: the run reached its limit of turns for this request" }])`); await wait(900);
	const head = await ev(`JSON.stringify((() => { const t = document.querySelector("#conv-switch").getBoundingClientRect(), s = document.querySelector("#run-state"), h = document.querySelector(".agent-dock .chat-head").getBoundingClientRect(); const r = s.getBoundingClientRect();
		const ct = document.querySelector("#conv-title"); return { title: Math.round(t.width), titleCut: ct.scrollWidth > ct.clientWidth, state: Math.round(r.width), head: Math.round(h.width), inside: r.right <= h.right + 1, cut: s.scrollWidth > s.clientWidth, tip: s.title.length > 0 }; })())`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(600);
	const h = JSON.parse(head);
	check("final review D5 (A11Y-7): a long state word takes at most 45 % of the dock head, is cut with its whole text in the title, and the conversation's name is not cut",
		h.state <= h.head * 0.45 + 1 && h.inside && h.cut && h.tip && !h.titleCut, head);
	await ev(`(document.querySelector('tr.vrow[data-vm="web-03"] input').click(), [...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent)).click(), true)`); await wait(300);
	const titles = await ev(`JSON.stringify({ ctx: document.querySelector("#composer-ctx .ctx-name")?.title, seg: document.querySelector("#dock-insp-btn").title === document.querySelector("#dock-insp-btn").textContent })`);
	await ev(`(async () => { for (const b of [...document.querySelectorAll("#composer-ctx .ctx-x")]) { b.click(); await new Promise((r) => setTimeout(r, 50)); } return true; })()`); await wait(300);
	check("final review D5 (A11Y-7): the context chip's name and the Inspector segment carry their whole text as a title", titles === JSON.stringify({ ctx: "web-03", seg: true }), titles);
	const t0 = await ev(`document.querySelector("#theme").getAttribute("aria-label")`);
	await ev(`(document.querySelector("#theme").click(), true)`); await wait(200);
	const t1 = await ev(`document.querySelector("#theme").getAttribute("aria-label")`);
	await ev(`(document.querySelector("#theme").click(), document.querySelector("#theme").click(), true)`); await wait(200);
	const fz = await ev(`document.querySelector("#focus-toggle").getAttribute("aria-label")`);
	check("final review D5 (A11Y-9): the theme button names the theme on show and the next, and the focus button has a real name",
		t0 === "Theme: atlas, next light" && t1 === "Theme: light, next dark" && fz === "Focus mode: hide the dock (Z)", JSON.stringify({ t0, t1, fz }));
	const pk = await ev(`(() => { const mac = /^(mac|iphone|ipad)/i.test(navigator.userAgentData?.platform || navigator.platform || ""); const open = () => !document.querySelector("#palette")?.hidden && Boolean(document.querySelector("#palette")?.getClientRects().length);
		const fire = (el, o) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true, ...o }));
		const p = document.querySelector("#prompt"); p.focus(); fire(p, { ctrlKey: true }); const ctrlField = open(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		return JSON.stringify({ mac, ctrlField }); })()`);
	await wait(300); await key("Escape"); await wait(200);
	const pk2 = await ev(`(() => { const open = () => !document.querySelector("#palette")?.hidden && Boolean(document.querySelector("#palette")?.getClientRects().length);
		const p = document.querySelector("#prompt"); p.focus(); p.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true })); return open(); })()`);
	await wait(300); await key("Escape"); await wait(300);
	const P = JSON.parse(pk);
	check("final review D5 (A11Y-10): Ctrl-K in the composer's field opens the palette only off a Mac (on a Mac it keeps 'delete to end of line'); ⌘K opens it from the field",
		P.ctrlField === !P.mac && pk2 === true, JSON.stringify({ ...P, metaField: pk2 }));
});
// ---- Atlas final review, group D: D6 the follow cue, the host name, the BIOS card's pointer, bidi escapes (PAR-2, 3, 4, SEC-3) ---
await t3section("final review D6: the 'not following' cue, the header's host name, the BIOS card names the reviews tray, bidi escaped", async () => {
	await send("Emulation.setDeviceMetricsOverride", { width: 1700, height: 900, deviceScaleFactor: 1, mobile: false }); // (the host name shows from 1600 px)
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	const cue = () => ev(`(() => { const c = document.querySelector("#follow-cue"); return c && !c.hidden && c.getClientRects().length ? c.textContent : null; })()`);
	await ev(`window.__mock.appendEntries("ops", 30)`); await wait(700);
	const c0 = await cue();
	await ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = t.scrollHeight - t.clientHeight - 400; return true; })()`); await wait(400);
	const c1 = await cue();
	await ev(`window.__mock.appendEntries("ops", 2)`); await wait(700);
	const c2 = await cue(), pill = await ev(`!document.querySelector("#new-pill").hidden`);
	await ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = t.scrollHeight; return true; })()`); await wait(400);
	const c3 = await cue();
	check("final review D6 (PAR-2): following shows no cue; scrolled up with nothing new, 'not following · End to resume'; the pill replaces it; back at the bottom it goes",
		c0 === null && c1 === "not following · End to resume" && c2 === null && pill && c3 === null, JSON.stringify({ c0, c1, c2, pill, c3 }));
	const hn = await ev(`JSON.stringify({ text: document.querySelector("#host-name").textContent, shown: document.querySelector("#host-name").getClientRects().length > 0 })`);
	check("final review D6 (PAR-3): the header's host name is the broker's host read (as text), not the placeholder", hn === JSON.stringify({ text: "lab-host-01", shown: true }), hn);
	await ev(`(window.__mock.biosVariant.v = "cycle", document.querySelector('.tabs [data-tab="host"]').click(), true)`); await wait(1500);
	const bx = await ev(`document.querySelector("#bx-run")?.textContent ?? ""`);
	await ev(`(window.__mock.biosVariant.v = "ok", true)`);
	check("final review D6 (PAR-4): the BIOS running card sends the owner to the reviews tray, never to '(approvals)'", /running card in the reviews tray/.test(bx) && !/\(approvals\)/.test(bx), bx.slice(0, 300));
	// SEC-3: a pending plan whose summary carries U+202E and U+2066: the strip shows visible escapes, never the raw controls.
	await ev(`(() => { const p = window.__mock.misc.approvals.pending; window.__d6keep = p.slice(); p.splice(0, p.length, { ...window.__d6keep[0], id: "p-d6bidi000001", summary: "EMERGENCY PAUSE of web-01: \\u202Egnp.exe\\u2066 reason" }); return true; })()`);
	await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500);
	const strip = await ev(`(() => { const s = document.querySelector("#review-strip .rs-summary"); return s ? JSON.stringify({ text: s.textContent, title: s.title }) : "none"; })()`);
	await ev(`(() => { const p = window.__mock.misc.approvals.pending; p.splice(0, p.length, ...window.__d6keep); return true; })()`);
	await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1500);
	await send("Emulation.clearDeviceMetricsOverride"); await wait(300);
	const S = strip === "none" ? {} : JSON.parse(strip), raw = /[‪-‮⁦-⁩]/;
	check("final review D6 (SEC-3): the review strip shows a summary's bidi controls as visible escapes (text and title), never raw",
		typeof S.text === "string" && !raw.test(S.text) && !raw.test(S.title) && /U\+202E/.test(S.text) && /U\+2066/.test(S.text), strip);
});
// ---- Atlas final review, group D: D7 the header's paint rate, parked re-reads, chart frames, the chart head and caption -----------
await t3section("final review D7: header repaints, parked re-reads, discarded chart frames, the chart head and caption", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	// ST-3: 12 live events in ~1.2 s, all "working": the header row is rewritten at most a few times (write on change, 250 ms).
	// (the observer starts once the first event has made the chip "working": what is counted is the same state repeated)
	await ev(`window.__mock.streamRun("ops", Array.from({ length: 14 }, (_, i) => ({ at: i * 100, busy: true, partial: "streaming " + i })))`); await wait(450);
	await ev(`(() => { window.__d7 = 0; new MutationObserver((ms) => { window.__d7 += ms.length; }).observe(document.querySelector("#status-tags"), { subtree: true, childList: true, characterData: true, attributes: true }); return true; })()`);
	await wait(1500);
	const hdr = await ev(`window.__d7`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(800);
	check("final review D7 (ST-3): ten more live events of one 'working' state leave the header row untouched", hdr === 0, `${hdr} mutations`);
	// ST-4: a parked tool re-reads the plans once, on the change into sleeping (not at every live event), and not while hidden.
	const a0 = await ev(`window.__mock.apiCount("/api/approvals")`);
	await ev(`window.__mock.streamRun("ops", Array.from({ length: 6 }, (_, i) => ({ at: i * 200, busy: true, partial: "p" + i, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] })))`); await wait(1700);
	const a1 = await ev(`window.__mock.apiCount("/api/approvals")`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(600);
	await ev(`window.__mock.setHidden(true)`); await wait(300);
	const a2 = await ev(`window.__mock.apiCount("/api/approvals")`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }, { at: 300, busy: false }])`); await wait(900);
	const a3 = await ev(`window.__mock.apiCount("/api/approvals")`);
	await ev(`window.__mock.setHidden(false)`); await wait(1500);
	check("final review D7 (ST-4): six live events of one parked tool read the plans at most twice (the change into sleeping, perhaps the 10 s job); none while hidden",
		a1 - a0 >= 1 && a1 - a0 <= 2 && a3 === a2, JSON.stringify({ parked: a1 - a0, hidden: a3 - a2 }));
	// ST-6: the "charts" view's frames are watched while it is kept; evicted (eight newer views), none of its frames stays watched.
	const w0 = await ev(`window.__mock.chatStats().watched`);
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(150);
	await ev(`(document.querySelector('#conv-list button.conv[data-conv="charts"]').click(), true)`); await wait(2500);
	const w1 = await ev(`window.__mock.chatStats().watched`);
	const fig = await ev(`(() => { const f = document.querySelector("#transcript figure.chartblock[data-chart=drawn]"); if (!f) return null; const head = f.querySelector(".chartblock-head").textContent; const cap = f.lastElementChild;
		return JSON.stringify({ head, capTag: cap.tagName, capClass: cap.className, inFoot: !!f.querySelector(".chartblock-foot figcaption") }); })()`);
	for (let i = 1; i <= 8; i++) {
		await ev(`(document.querySelector("#conv-switch").click(), document.querySelector("#new-conv-name").value = "d7-evict-${i}", document.querySelector("#new-conv").requestSubmit(), true)`); await wait(500);
	}
	const w2 = await ev(`window.__mock.chatStats().watched`);
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 1500);
	check("final review D7 (ST-6): an evicted view's chart frames are no longer watched (the ResizeObserver keeps none of them alive)", w1 > w0 && w2 === w0, JSON.stringify({ w0, w1, w2 }));
	// TRI-9: autofill's keydown events carry no key (a plain Event): the page's key handler must not throw on them.
	const e9 = await ev(`(() => { let n = 0; const on = () => { n++; }; window.addEventListener("error", on); for (const sel of ["#fleet-q", "#prompt"]) document.querySelector(sel)?.dispatchEvent(new Event("keydown", { bubbles: true })); window.removeEventListener("error", on); return n; })()`);
	check("final review D7 (TRI-9): a keydown with no key (autofill) raises no error in the page's key handler", e9 === 0, `${e9} errors`);
	const F = fig ? JSON.parse(fig) : {};
	check("final review D7 (TRI-12): the chart head reads 'BROKER METRICS · requested by the agent' and the caption is the figure's own last-child figcaption",
		F.head === "BROKER METRICS · requested by the agent" && F.capTag === "FIGCAPTION" && /chartblock-caption/.test(F.capClass) && F.inFoot === false, fig);
});
// ---- Atlas final review, group E: E1 a transient drop on a conversation over 200 entries (TST-1) --------------------------------
await t3section("final review E1: a transient drop on long-run (over 200 entries) replays with a gap and leaves the view as it was", async () => {
	// The server answers a reconnect with the ORIGINAL ?after= (0) with the newest 200 AND a gap event; onGap must take its
	// "replay" branch (before <= lastId + 1): no restart, no duplicate, the load-earlier history, the place and the pill kept.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=long-run`, 3000);
	const ids = () => ev(`[...document.querySelectorAll("#transcript [data-id]")].map((n) => Number(n.dataset.id))`);
	const lbl = () => ev(`(() => { const b = document.querySelector("#load-earlier"); return b && !b.hidden ? b.textContent : null; })()`);
	await ev(`(document.querySelector("#load-earlier").click(), true)`); await wait(1500);
	await ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = Math.round(t.scrollHeight * 0.5); t.dispatchEvent(new Event("scroll")); return true; })()`); await wait(400);
	await ev(`window.__mock.appendEntries("long-run", 3)`); await wait(800);
	const pill = () => ev(`(() => { const p = document.querySelector("#new-pill"); return p && !p.hidden ? p.textContent : null; })()`);
	const b = { ids: await ids(), lbl: await lbl(), top: await ev(`document.querySelector("#transcript").scrollTop`), pill: await pill(), dups: (await ev(`window.__mock.chatStats()`)).dups };
	await ev(`window.__mock.dropStream("long-run", "transient", 800)`); await wait(2500);
	const a = { ids: await ids(), lbl: await lbl(), top: await ev(`document.querySelector("#transcript").scrollTop`), pill: await pill(), dups: (await ev(`window.__mock.chatStats()`)).dups };
	const r = { n: [b.ids.length, a.ids.length], first: [b.ids[0], a.ids[0]], lbl: [b.lbl, a.lbl], top: [b.top, a.top], pill: [b.pill, a.pill], dups: a.dups - b.dups };
	check("final review E1 (TST-1): after one load-earlier, a transient drop's replay (with its gap) restarts nothing: the same entries, no duplicate, the same load-earlier label, scrollTop and pill; at least 200 replayed entries dropped as duplicates",
		b.ids.length > 300 && JSON.stringify(a.ids) === JSON.stringify(b.ids) && new Set(a.ids).size === a.ids.length && a.lbl === b.lbl && /before #\d+/.test(a.lbl ?? "") && Math.abs(a.top - b.top) <= 2 && a.pill === b.pill && b.pill !== null && a.dups - b.dups >= 200, JSON.stringify(r));
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 1500);
});
// ---- Atlas final review, group E: E4 the host tab's time axis stays browser-local (TRI-14, ruling T14-a) -------------------------
await t3section("final review E4 (TRI-14): in a browser whose zone is not UTC, the host tab's Trends axis is local time, the chat's charts UTC", async () => {
	// The chat blocks pass a UTC formatter to metrics.js chart(); the host tab passes none. Its first x tick is the range's start, so
	// it must read as that instant's LOCAL HH:MM (Asia/Kolkata is UTC+05:30: never equal to the UTC reading).
	await send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Kolkata" });
	try {
		await ev(`(window.__mock.metricsLog.length = 0, true)`);
		await go(`file://${MOCK}#theme=atlas&tab=host`, 3500);
		const r = await ev(`JSON.stringify((() => { const q = window.__mock.metricsLog.map((s) => new URLSearchParams(s)).filter((p) => /points=300/.test(p.toString()) || p.get("points") === "300");
			const p = q.at(-1); const from = p ? Date.parse(p.get("from")) : NaN; const pad = (n) => String(n).padStart(2, "0"); const d = new Date(from);
			return { tick0: document.querySelector("#hw-trends .ch-tick.ch-x")?.textContent ?? null, local: pad(d.getHours()) + ":" + pad(d.getMinutes()), utc: pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes()), tz: d.getTimezoneOffset(), reqs: q.length }; })())`);
		const R = JSON.parse(r);
		check("final review E4 (TRI-14): the host tab's first time tick is the range start in browser-local time (Asia/Kolkata), not UTC", R.tz === -330 && R.tick0 === R.local && R.tick0 !== R.utc, r);
	} finally { await send("Emulation.setTimezoneOverride", { timezoneId: "" }); }
});
// ---- Atlas final review, group E: E3 the dock's remembered width survives a clamp (TST-3, Review Focus 2) -------------------------
await t3section("final review E3 (TST-3): a stored dock width the window cannot hold is clamped when drawn, never stored, and drawn again when room returns", async () => {
	// The Inspector stored at 1100 px; at 1900 px it fits (max 1900 - 640 = 1260); at 1500 px it is clamped to 860 when drawn; at
	// 1900 again it must be 1100 again, and the stored value must stay 1100 throughout.
	await send("Emulation.setDeviceMetricsOverride", { width: 1900, height: 900, deviceScaleFactor: 1, mobile: false });
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=inspector&dw=1100&vm=db-01`, 2500);
	const w = () => ev(`Math.round(document.querySelector("#dock").getBoundingClientRect().width)`);
	const stored = () => ev(`localStorage.getItem("vmh-dock-w-insp")`);
	const a = { w: await w(), s: await stored() };
	await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false }); await wait(500);
	const b = { w: await w(), s: await stored() };
	await send("Emulation.setDeviceMetricsOverride", { width: 1900, height: 900, deviceScaleFactor: 1, mobile: false }); await wait(500);
	const c = { w: await w(), s: await stored() };
	await send("Emulation.clearDeviceMetricsOverride"); await wait(300);
	check("final review E3 (TST-3): stored 1100 is drawn 1100 at 1900 px, clamped (about 860) at 1500 px, 1100 again at 1900 px; storage says 1100 throughout",
		Math.abs(a.w - 1100) <= 2 && b.w < 1100 && Math.abs(b.w - 860) <= 2 && Math.abs(c.w - 1100) <= 2 && [a.s, b.s, c.s].every((x) => x === "1100"), JSON.stringify({ a, b, c }));
});
// ---- final review D END ----------------------------------------------------------------------------------------------------------

// ---- Task 13: immutable-id chips and "find <name>" (spec §12, review 001-01: find, not identity) ---------------------------------
// An agent entry's p-… and m… ids are chips (the reviews tray on the CURRENT broker record; the Memory tab on that entry); a fleet
// name is followed once per entry by a labelled "find <name>" button that only types the name into the fleet search. Entries are
// injected with the mock's streamRun (a durable assistant entry, as a run would save it).
const T13_DONE = "p-t13done00001";
const t13body = (id) => `document.querySelector('#transcript [data-id="' + ${id} + '"] .body')`;
/** Add one assistant entry to ops and return its id (the newest agent entry once it lands). */
const t13entry = async (text) => {
	await ev(`window.__mock.streamRun("ops", ${JSON.stringify([{ at: 0, entries: [{ role: "assistant", text }] }])})`); await wait(700);
	return ev(`Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0)`);
};
const T13_TEXT = `Reboot db-01 under p-7f31aa00bb; the earlier ${T13_DONE} has finished. See m4 for the pattern. db-01 is named twice, web-03 once, and \`p-7f31aa00bb\` in code is not a chip.`;
await t3section("chips: plan chips", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: ${JSON.stringify(T13_DONE)}, verb: "snapshot_create", status: "done", summary: "T13 snapshot web-02", created: new Date().toISOString(), decision: { at: new Date().toISOString() } }), true)`);
	const id = await t13entry(T13_TEXT);
	const chips = await ev(`[...${t13body(id)}.querySelectorAll(".rt-chip")].map((b) => b.tagName + ":" + b.dataset.kind + ":" + b.textContent).join()`);
	check("chips: the entry's ids are chip buttons (code spans excluded)", chips === `BUTTON:plan:p-7f31aa00bb,BUTTON:plan:${T13_DONE},BUTTON:memory:m4`, chips);
	await ev(`${t13body(id)}.querySelector('.rt-chip[data-kind="plan"]').click(), true`); await wait(1500);
	const a = await ev(`(() => { const t = ${T5_TRAY}; const c = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); return { open: !t.hidden, focused: !!c && document.activeElement === c, note: t.querySelector(".reviews-note")?.textContent ?? "" }; })()`);
	await key("Escape"); await wait(150);
	await ev(`[...${t13body(id)}.querySelectorAll('.rt-chip[data-kind="plan"]')][1].click(), true`); await wait(1500);
	const b = await ev(`(() => { const t = ${T5_TRAY}; return { open: !t.hidden, note: t.querySelector(".reviews-note")?.textContent ?? "" }; })()`);
	check("chips: a pending plan chip opens the tray on its card; a finished plan's chip says it is no longer pending with its status",
		a.open && a.focused && a.note === "" && b.open && b.note === `${T13_DONE} is no longer pending (done)`, JSON.stringify({ a, b }));
	await key("Escape"); await wait(150);
});
await t3section("chips: memory chips", async () => {
	const id = await ev(`Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0)`);
	await ev(`${t13body(id)}.querySelector('.rt-chip[data-kind="memory"]').click(), true`); await wait(1500);
	const m = await ev(`(() => ({ tab: document.body.dataset.tab, focus: document.activeElement?.dataset?.id ?? null, marked: document.querySelector('#memory .mem-entry.is-focus')?.dataset.id ?? null }))()`);
	check("chips: a memory chip opens the Memory tab on that entry", m.tab === "memory" && m.focus === "m4" && m.marked === "m4", JSON.stringify(m));
});
await t3section("find: the fleet search", async () => {
	// From another view, with a guest selected and another ticked, the dock on the Agent: find changes the search and the view only.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	await t9ops();
	await ev(`document.querySelector('tr.vrow[data-vm="web-01"]').click(), true`); await wait(300);
	await ev(`document.querySelector('tr.vrow[data-vm="web-02"] input[type=checkbox]')?.click(), true`); await wait(200);
	await ev(`document.querySelector("#dock-agent-btn")?.click(), true`); await wait(200);
	await ev(`(window.__t13open = window.__mock.selection()?.name ?? null, true)`);
	await ev(`(document.activeElement?.blur(), true)`); await key("w"); await wait(600);
	const id = await t13entry(T13_TEXT);
	const before = await ev(`({ sel: window.__mock.selection()?.name ?? null, dock: document.body.dataset.dockMode, ticks: [...document.querySelectorAll("#fleet-body tr.vrow[aria-selected=true]")].map((r) => r.dataset.vm).join(), open: document.querySelector("#fleet-body tr.vrow.is-open")?.dataset.vm ?? null, tab: document.body.dataset.tab })`);
	const finds = await ev(`[...${t13body(id)}.querySelectorAll(".rt-find")].map((b) => b.textContent + "|" + b.getAttribute("aria-label")).join()`);
	await ev(`${t13body(id)}.querySelector('.rt-find[data-name="db-01"]').click(), true`); await wait(1200);
	const after = await ev(`({ sel: window.__mock.selection()?.name ?? null, dock: document.body.dataset.dockMode, ticks: [...document.querySelectorAll("#fleet-body tr.vrow[aria-selected=true]")].map((r) => r.dataset.vm).join(), open: document.querySelector("#fleet-body tr.vrow.is-open")?.dataset.vm ?? null, tab: document.body.dataset.tab, q: document.querySelector("#fleet-q")?.value ?? null, rows: [...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm).join() })`);
	check("find: one labelled button per fleet name per entry ('find db-01', 'find web-03'), none for the second db-01",
		finds === "find db-01|find db-01 in the fleet search,find web-03|find web-03 in the fleet search", finds);
	// (ticks and the open row are read again once the search is cleared: the filtered table does not show web-01 or web-02)
	await ev(`(() => { const q = document.querySelector("#fleet-q"); q.value = ""; q.dispatchEvent(new Event("input")); return true; })()`); await wait(300);
	const cleared = await ev(`({ ticks: [...document.querySelectorAll("#fleet-body tr.vrow[aria-selected=true]")].map((r) => r.dataset.vm).join(), open: document.querySelector("#fleet-body tr.vrow.is-open")?.dataset.vm ?? null })`);
	check("find: 'find db-01' types db-01 into the fleet search and selects nothing",
		before.tab === "watch" && after.q === "db-01" && /^db-01(,|$)/.test(after.rows) && (after.tab === "fleet" || after.tab === "environment")
		&& after.sel === before.sel && after.sel === "web-01" && after.dock === before.dock && cleared.ticks === before.ticks && before.ticks.includes("web-02") && cleared.open === before.open,
		JSON.stringify({ before, after, cleared }));
	// a VM name is never a selecting chip: no chip carries a VM name, the name's own text is no control, every name control says "find"
	const v = await ev(`(() => { const b = ${t13body(id)}; const names = ["db-01", "web-03"];
		const chipNames = [...b.querySelectorAll(".rt-chip")].filter((c) => names.includes(c.textContent)).length;
		const ctl = [...b.querySelectorAll("button, a, [role=button], [tabindex]")].filter((c) => names.some((n) => c.textContent.includes(n)));
		return { chipNames, odd: ctl.filter((c) => !c.classList.contains("rt-find") || !/^find /.test(c.textContent)).map((c) => c.outerHTML.slice(0, 80)) }; })()`);
	check("find: a VM name never becomes a selecting chip", v.chipNames === 0 && v.odd.length === 0, JSON.stringify(v));
	await ev(`(() => { const q = document.querySelector("#fleet-q"); q.value = ""; q.dispatchEvent(new Event("input")); return true; })()`); await wait(200);
});
await t3section("find: a name gone from the fleet", async () => {
	const id = await ev(`Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0)`);
	const had = await ev(`!!${t13body(id)}.querySelector('.rt-find[data-name="web-03"]')`);
	await ev(`window.__mock.removeVm("web-03")`); await t5wake(2500);
	const gone = await ev(`(() => { const b = ${t13body(id)}; return { btn: !!b.querySelector('.rt-find[data-name="web-03"]'), text: b.textContent.includes("web-03"), db: !!b.querySelector('.rt-find[data-name="db-01"]') }; })()`);
	const id2 = await t13entry("A newer answer still names web-03 and db-01.");
	const fresh = await ev(`[...${t13body(id2)}.querySelectorAll(".rt-find")].map((b) => b.dataset.name).join()`);
	check("find: a name no longer in the fleet stays plain text after a refresh", had && !gone.btn && gone.text && gone.db && fresh === "db-01", JSON.stringify({ had, gone, fresh }));
});
await t3section("chips: the activity strip stays inert", async () => {
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working on db-01 under p-7f31aa00bb, see m4" }])`); await wait(600);
	const s = await ev(`(() => { const p = document.querySelector("#act-partial"); return { text: p?.textContent ?? "", controls: p ? p.querySelectorAll("button, a").length : -1 }; })()`);
	check("chips: the activity strip's partial has no chips and no find buttons", s.text.includes("p-7f31aa00bb") && s.text.includes("db-01") && s.controls === 0, JSON.stringify(s));
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(400);
});
// ---- T13 END ----------------------------------------------------------------------------------------------------------------
// ---- T15 BEGIN: rich entries, tool cards, chart blocks and motion in the transcript (Atlas phase 2 Task 15) ----------------------
// The fixture conversations (mock-api.js): "rich" (Task 12's RICH_EVERY and RICH_HOSTILE, a 20-line code block, a tool call whose
// arguments run past 120 characters, its JSON result and an owner line full of markdown characters), "charts" (Task 14's absolute,
// relative and unknown blocks and a paragraph that only CLAIMS the console's provenance) and "charts-seven" (seven blocks in one
// entry). Task 12's seven richtext checks and Task 14's transcript checks run here against the real chat.js; the page tests
// (richtext-page-test.mjs, chartblock-page-test.mjs) keep the renderer-level checks.
const { RICH_HOSTILE_KEEP } = await import("./richtext-fixtures.js");
const T15_U1 = "00000011-0000-4000-8000-000000000011", T15_U2 = "00000012-0000-4000-8000-000000000012"; // chart-fixtures.js's uuids
const t15entry = (id) => `document.querySelector('#transcript [data-id="${id}"]')`;
/** Open a fixture conversation through the switcher (as t9open, the switcher shown first). */
const t15open = async (name, ms = 1500) => { await ev(`document.querySelector("#conv-switch").click(), true`); await wait(200); await t9open(name, ms); };
/** The chart frames and fallbacks of the transcript on show, in order: their data-chart states. */
const t15states = () => ev(`[...document.querySelectorAll("#transcript figure.chartblock, #transcript [data-chart=fallback]")].map((f) => f.dataset.chart)`);

await t3section("richtext: the rich conversation", async () => {
	const d0 = dialogs.length;
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=rich`, 3000);
	check("richtext: the fixture conversation 'rich' is open", (await ev(`document.querySelector("#conv-title").textContent`)) === "rich");
	const every = await ev(`(() => { const r = ${t15entry(2)}.querySelector(".body.rich"); const q = (s) => r.querySelectorAll(s).length;
		return { h3: q("h3"), h4: q("h4"), nestedUl: q("ol li ul li ul"), ol: q("ol"), done: q("li > input.task.done[type=checkbox][disabled]:checked"),
			open: q("li > input.task.open[type=checkbox][disabled]:not(:checked)"), th: [...r.querySelectorAll("thead th")].map((t) => t.className).join(),
			td: [...r.querySelectorAll("tbody tr:first-child td")].map((t) => t.className).join(), quote: q("blockquote p"), del: q("p del"), strong: q("p strong"), em: q("p em"),
			icode: q("p code"), pre: q("pre code"), hr: q("hr") }; })()`);
	const src = ["richtext.js", "chat.js"].map((f) => readFileSync(join(DEV, "../web", f), "utf8").replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ""));
	const noHtml = src.every((t) => !/innerHTML|\bhtml:/.test(t));
	check("richtext: headings, nested lists, table alignment, task boxes (.task.done/.task.open kept), quote, strikethrough and code render; no innerHTML used",
		every.h3 === 2 && every.h4 === 1 && every.nestedUl === 1 && every.ol === 1 && every.done === 1 && every.open === 1 && every.th === "al-left,al-center,al-right"
		&& every.td === "al-left,al-center,al-right" && every.quote === 1 && every.del === 1 && every.strong === 1 && every.em === 1 && every.icode === 1 && every.pre === 8 && every.hr === 1 && noHtml,
		JSON.stringify({ ...every, noHtml }));
	const link = await ev(`(() => { const p = [...${t15entry(2)}.querySelectorAll(".rich p")].find((x) => x.textContent.startsWith("See ")); const as = [...p.querySelectorAll("a")];
		return { text: p.textContent, links: as.map((a) => ({ text: a.textContent, href: a.getAttribute("href"), target: a.target, rel: a.rel })) }; })()`);
	check("richtext: a [label](url) shows the label as text and the full URL as the link, new tab, noopener noreferrer",
		link.text.startsWith("See the release notes https://example.org/notes_(v2) or https://example.org/a_(b).") && link.links.length === 2
		&& link.links.every((a) => a.text === a.href && a.target === "_blank" && a.rel === "noopener noreferrer") && link.links[0].href === "https://example.org/notes_(v2)", JSON.stringify(link));
	const hostile = await ev(`(() => { const e = ${t15entry(3)}, r = e.querySelector(".body.rich"), text = r.textContent;
		return { xss: window.__xss, imgs: e.querySelectorAll("img, script, iframe, object, embed, style, link").length, links: [...r.querySelectorAll("a")].map((a) => a.getAttribute("href")),
			missing: ${JSON.stringify(RICH_HOSTILE_KEEP)}.filter((k) => !text.includes(k)) }; })()`);
	const privateHost = /^https?:\/\/(?:[^/]*@|localhost|[^/]*\.localhost|127\.|\[|0\.|10\.|169\.254\.|172\.16\.|192\.168\.|[^/.]+\/|[^/]*\.(?:local|lan|internal|home\.arpa)\/)/i;
	check("richtext: the hostile entry makes no link to a private, loopback or broker host, no img, no script ran (window.__xss unset), and its text is all still there",
		hostile.xss === undefined && hostile.imgs === 0 && hostile.links.every((x) => !privateHost.test(x) && !x.includes(":8471")) && hostile.missing.length === 0 && dialogs.length === d0,
		JSON.stringify(hostile).slice(0, 400));
	// The 20-line block of entry 4: language label, line numbers, wrap toggle, copy (headless Chrome needs focus emulation for the
	// Clipboard API; a refusal must say "copy failed", never stay silent).
	await send("Emulation.setFocusEmulationEnabled", { enabled: true });
	await send("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] }).catch(() => {});
	const code = await ev(`(async () => { const b = ${t15entry(4)}.querySelector(".rt-code"); const pre = b.querySelector("pre"), wrap = b.querySelector("button.rt-wrap"), copy = b.querySelector("button.rt-copy");
		const nums = b.querySelector(".rt-lines")?.textContent ?? ""; const spansOk = [...b.querySelectorAll("span[class^=hl-]")].every((s) => s.childNodes.length === 1 && s.firstChild.nodeType === 3);
		const classes = [...new Set([...b.querySelectorAll("span[class^=hl-]")].map((s) => s.className))];
		const w0 = pre.classList.contains("wrap") + ":" + wrap.getAttribute("aria-pressed"); wrap.click(); const w1 = pre.classList.contains("wrap") + ":" + wrap.getAttribute("aria-pressed"); wrap.click();
		copy.click(); await new Promise((x) => setTimeout(x, 300));
		return { label: b.querySelector(".rt-code-lang")?.textContent, nums: nums.split("\\n").length, last: nums.split("\\n").at(-1), spansOk, classes, w0, w1, copied: copy.textContent }; })()`);
	check("code: label, copy, wrap toggle and line numbers on a long block; highlighted spans are text nodes only",
		code.label === "bash" && code.nums === 20 && code.last === "20" && code.spansOk && ["hl-com", "hl-kw", "hl-str"].every((c) => code.classes.includes(c)) && code.w0 === "false:false" && code.w1 === "true:true"
		&& ["copied", "copy failed"].includes(code.copied), JSON.stringify(code));
	await send("Emulation.setFocusEmulationEnabled", { enabled: false });
	const call = await ev(`(async () => { const d = ${t15entry(4)}.querySelector(".calls details.call"); const sum = d.querySelector("summary"), args = sum.querySelector(".call-args").textContent;
		const closed = !d.open, before = d.querySelectorAll("pre span").length; sum.click();
		await new Promise((x) => setTimeout(x, 150)); // ("toggle" fires after the click's task)
		const pre = d.querySelector("pre"); const spans = [...pre.querySelectorAll("span[class^=hl-]")];
		return { closed, before, name: sum.querySelector(".name").textContent, args, len: args.length, open: d.open, keys: spans.filter((s) => s.className === "hl-key").length, strs: spans.filter((s) => s.className === "hl-str").length,
			textOnly: spans.every((s) => s.childNodes.length === 1 && s.firstChild.nodeType === 3), full: pre.textContent }; })()`);
	let pretty = false; try { pretty = JSON.stringify(JSON.parse(call.full), null, 2) === call.full && call.full.includes("journalctl -u nginx"); } catch {}
	const res = await ev(`(async () => { const d = ${t15entry(5)}; const before = d.querySelectorAll("pre span").length; d.querySelector("summary").click(); await new Promise((x) => setTimeout(x, 150));
		return { tag: d.tagName, before, size: / · \\d+\\.\\d KB$/.test(d.querySelector("summary").textContent), spans: d.querySelectorAll("pre span[class^=hl-]").length }; })()`);
	check("tool calls: collapsed card with a 120-character summary; expand shows highlighted JSON",
		call.closed && call.before === 0 && call.name === "vm_exec" && call.len === 120 && call.args.endsWith("…") && call.open && call.keys >= 4 && call.strs >= 4 && call.textOnly && pretty
		&& res.tag === "DETAILS" && res.before === 0 && res.size && res.spans > 0, JSON.stringify({ ...call, full: call.full.length, res }));
	const user = await ev(`(() => { const b = ${t15entry(6)}.querySelector(".body"); return { text: b.textContent, els: b.querySelectorAll("*").length, rich: b.classList.contains("rich") }; })()`);
	check("user entries stay plain text (markdown characters shown as typed)", user.text === "**not bold** `not code` # not a heading [not](https://example.org/) <b>x</b>" && user.els === 0 && !user.rich, JSON.stringify(user));
	if (process.env.UI_SHOT_DIR) { const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(process.env.UI_SHOT_DIR, "t15-rich-atlas.png"), Buffer.from(r.result.data, "base64")); }
});
await t3section("compaction: folded card", async () => {
	await t15open("ops");
	const c = await ev(`(() => { const d = document.querySelector("#transcript .msg.compaction"); return { tag: d?.tagName, open: d?.open, label: d?.querySelector("summary.label")?.textContent ?? "" }; })()`);
	check("compaction: folded card", c.tag === "DETAILS" && c.open === false && /^earlier conversation compacted/.test(c.label), JSON.stringify(c));
});

// ---- chart blocks in the transcript (Task 14's checks through the real chat.js; ruling T9-e) ----------------------------------------
await t3section("chart: the charts conversation", async () => {
	// (a fresh page: window.__mock.metricsLog holds this page's metrics reads only, the list read included)
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=charts`, 2500);
	// Every block of this short conversation is on show, so all of them load; scroll each into view to be sure.
	for (const id of [2, 3, 4]) { await ev(`(${t15entry(id)}?.scrollIntoView({ block: "center" }), true)`); await wait(500); }
	await wait(1500);
	const abs = await ev(`(() => { const f = ${t15entry(2)}.querySelector("figure.chartblock[data-console-chart]"); return f ? { state: f.dataset.chart, svg: !!f.querySelector(".chartblock-plot svg"), cap: f.querySelector(".chartblock-caption")?.textContent ?? "", legend: f.querySelectorAll(".chartblock-legend li").length } : null; })()`);
	const log = await ev(`window.__mock.metricsLog.slice()`);
	const want = `series=${encodeURIComponent(`vm.${T15_U1}.cpu,vm.${T15_U2}.cpu`)}&from=${encodeURIComponent("2026-12-14T12:00:00.000Z")}&to=${encodeURIComponent("2026-12-14T18:00:00.000Z")}`;
	check("chart: drawn inside the console's own frame with the provenance caption; the data came from the metrics route (metricsLog), not the text",
		abs?.state === "drawn" && abs.svg && abs.legend === 2 && abs.cap === `drawn by the console from broker data · vm.${T15_U1}.cpu, vm.${T15_U2}.cpu · 2026.12.14 12:00–18:00 UTC`
		&& log.some((q) => q.includes(want)) && log.filter((q) => q.includes("list=1")).length === 1, JSON.stringify({ abs, log }).slice(0, 600));
	const rel = await ev(`(() => { const f = ${t15entry(3)}.querySelector("figure.chartblock"); return f ? { state: f.dataset.chart, cap: f.querySelector(".chartblock-caption")?.textContent ?? "", meta: f.querySelector(".chartblock-meta")?.textContent ?? "" } : null; })()`);
	check("chart: a relative block says it is a live window drawn now", rel?.state === "drawn" && /· live window, drawn now \d\d:\d\d UTC$/.test(rel.cap) && /^last 6h/.test(rel.meta), JSON.stringify(rel));
	const unk = await ev(`(() => { const e = ${t15entry(4)}; return { frames: e.querySelectorAll("figure.chartblock").length, fb: e.querySelector("[data-chart=fallback] .chartblock-why")?.textContent ?? "", code: e.querySelector("[data-chart=fallback] pre code")?.textContent ?? "" }; })()`);
	check("chart: an unknown series falls back to the JSON as code", unk.frames === 0 && unk.fb === `not drawn: unknown series vm.${T15_U1}.gpu_temp` && unk.code.includes("gpu_temp"), JSON.stringify(unk));
	const claim = await ev(`(() => { const e = ${t15entry(5)}; return { frames: e.querySelectorAll("figure, [data-console-chart], .chartblock-caption").length, text: e.querySelector(".body").textContent }; })()`);
	check("chart: model text claiming 'drawn by the console' in a paragraph has no frame", claim.frames === 0 && claim.text.startsWith("drawn by the console from broker data"), JSON.stringify(claim));
	if (process.env.UI_SHOT_DIR) { await ev(`(${t15entry(2)}.scrollIntoView({ block: "start" }), true)`); await wait(300); const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(process.env.UI_SHOT_DIR, "t15-charts-atlas.png"), Buffer.from(r.result.data, "base64")); }
});
await t3section("chart: seven in one view", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=charts-seven`, 2500); // (a fresh page: a fresh metricsLog)
	// Opened at the bottom: the first block is out of view and waits. Switch away and back (the view is kept): it must still draw once
	// it comes into view (the scope is kept with the view, not reset on every open).
	const first0 = await ev(`document.querySelector("#transcript figure.chartblock")?.dataset.chart ?? null`);
	await t15open("ops", 1200); await t15open("charts-seven", 1200);
	await ev(`(document.querySelector("#transcript figure.chartblock").scrollIntoView({ block: "center" }), true)`); await wait(1800);
	const first1 = await ev(`document.querySelector("#transcript figure.chartblock")?.dataset.chart ?? null`);
	check("chart: a kept view's waiting block still draws after switching away and back", first0 === "waiting" && first1 === "drawn", `${first0} → ${first1}`);
	for (let i = 0; i < 7; i++) { await ev(`([...document.querySelectorAll("#transcript figure.chartblock")][${i}]?.scrollIntoView({ block: "center" }), true)`); await wait(450); }
	await wait(1200);
	const st = await t15states(), reads = (await ev(`window.__mock.metricsLog.slice()`)).filter((q) => q.includes("series=")).length;
	check("chart: at most 6 fetched in one view; the 7th offers draw", st.length === 7 && st.slice(0, 6).every((s) => s === "drawn") && st[6] === "capped" && reads === 6
		&& (await ev(`!![...document.querySelectorAll("#transcript figure.chartblock")][6].querySelector("button.chartblock-draw")`)), `${st.join()} · ${reads} reads · ${(await ev(`window.__mock.metricsLog.filter((q) => q.includes("series=")).map((q) => decodeURIComponent(q.split("&")[0]))`)).join(" ")}`);
	await ev(`[...document.querySelectorAll("#transcript figure.chartblock")][6].querySelector("button.chartblock-draw").click(), true`); await wait(1500);
	check("chart: 'draw' fetches the 7th on the owner's click", (await t15states())[6] === "drawn" && (await ev(`window.__mock.metricsLog.filter((q) => q.includes("series=")).length`)) === 7);
});
await t3section("chart: growth in place (ruling T9-e)", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=charts`, 2500);
	await ev(`(${T9}.scrollTop = ${T9}.scrollHeight, true)`); await wait(800);
	// A reader at the bottom: a new entry with a relative block arrives, loads while it is on show and grows when its data lands.
	await ev(`window.__mock.metricsDelay(1500)`);
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: "The controller now:\\n\\n\`\`\`chart\\n{\\"series\\": [\\"hw.ctrl\\"], \\"range\\": \\"1h\\"}\\n\`\`\`" }] }])`);
	await wait(700);
	const mid = { bottom: await t9atBottom(), state: await ev(`[...document.querySelectorAll("#transcript figure.chartblock")].at(-1)?.dataset.chart ?? null`) };
	await wait(2200);
	const end = { bottom: await t9atBottom(), state: await ev(`[...document.querySelectorAll("#transcript figure.chartblock")].at(-1)?.dataset.chart ?? null`) };
	check("chart: a block that grows when its data lands keeps a reader at the bottom at the bottom", mid.state === "loading" && mid.bottom && end.state === "drawn" && end.bottom, JSON.stringify({ mid, end }));
	// A reader scrolled up: a block starts loading at the bottom, a long answer pushes it up out of view, the reader scrolls up a little
	// (still below the block), and the block's growth above them must not move what they read.
	await ev(`window.__mock.metricsDelay(2500)`);
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: "The inlet now:\\n\\n\`\`\`chart\\n{\\"series\\": [\\"hw.inlet\\"], \\"range\\": \\"1h\\"}\\n\`\`\`" }] }])`);
	await wait(700);
	const long = Array.from({ length: 70 }, (_, i) => `Line ${i + 1} of a long answer about the inlet.`).join("\n\n");
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(long)} }] }])`);
	await wait(700);
	await ev(`(${T9}.scrollTop = ${T9}.scrollTop - 160, true)`); await wait(400);
	const ref = () => ev(`(() => { const t = ${T9}, top = t.getBoundingClientRect().top; const ps = [...([...t.querySelectorAll(".msg.agent")].at(-1)?.querySelectorAll(".body p") ?? [])];
		const p = ps.find((x) => x.getBoundingClientRect().top >= top); const fig = [...t.querySelectorAll("figure.chartblock")].at(-1);
		return { text: p?.textContent ?? null, off: p ? Math.round(p.getBoundingClientRect().top - top) : null, figAbove: fig ? fig.getBoundingClientRect().bottom < top : null, state: fig?.dataset.chart ?? null }; })()`);
	const r0 = await ref();
	await wait(2800);
	const r1 = await ref();
	await ev(`window.__mock.metricsDelay(0)`);
	check("chart: a block growing above a reader who scrolled up leaves the line they read where it was",
		r0.state === "loading" && r0.figAbove === true && r1.state === "drawn" && r0.text !== null && r1.text === r0.text && Math.abs(r1.off - r0.off) <= 2 && !(await t9atBottom()), JSON.stringify({ r0, r1 }));
});
await t3section("chart: the activity strip stays inert", async () => {
	await ev(`window.__mock.streamRun("charts", [{ at: 0, busy: true, partial: "Drawing:\\n\\n\`\`\`chart\\n{\\"series\\": [\\"hw.inlet\\"], \\"range\\": \\"1h\\"}\\n\`\`\`\\n" }])`); await wait(600);
	const s = await ev(`(() => { const p = document.querySelector("#act-partial"); return { frames: p ? p.querySelectorAll("figure, [data-console-chart]").length : -1, code: p?.querySelector("pre code")?.textContent ?? "" }; })()`);
	check("chart: the activity strip's partial keeps a closed chart fence as code", s.frames === 0 && s.code.includes("hw.inlet"), JSON.stringify(s));
	await ev(`window.__mock.streamRun("charts", [{ at: 0, busy: false }])`); await wait(400);
});

// ---- motion (spec §5.4): an arriving entry fades and rises over 160 ms; nothing under the switch or reduced motion -----------------
await t3section("motion: entries", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	// A MutationObserver reads each added entry's transition at the moment it is inserted (the "enter" class lasts 400 ms).
	await ev(`(() => { window.__t15enter = []; new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1 && n.dataset.id) { const rec = { cls: n.className, td: getComputedStyle(n).transitionDuration, op: getComputedStyle(n).opacity, op1: null }; window.__t15enter.push(rec); requestAnimationFrame(() => requestAnimationFrame(() => { rec.op1 = Number(getComputedStyle(n).opacity); })); } }).observe(${T9}, { childList: true }); return true; })()`);
	const add = async (text) => { await ev(`(window.__t15enter.length = 0, window.__mock.streamRun("ops", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(text)} }] }]))`); await wait(900); return ev(`window.__t15enter.slice()`); };
	const on = await add("Motion on.");
	await blur(); await key("."); const off = await add("Motion off."); await key(".");
	await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }); await wait(200);
	const reduced = await add("Reduced motion.");
	await send("Emulation.setEmulatedMedia", { features: [] }); await wait(200);
	const later = await ev(`[...${T9}.querySelectorAll("[data-id]")].at(-1).className`);
	const zero = (x) => /^0s(, 0s)*$/.test(x?.[0]?.td ?? "");
	check("motion: a new entry animates (transition-duration 160ms) and not under prefers-reduced-motion or with the switch off (0s)",
		on.length === 1 && /\benter\b/.test(on[0].cls) && /^0\.16s(, 0\.16s)*$/.test(on[0].td) && zero(off) && zero(reduced) && !/\benter\b/.test(later)
		// (final review E3, TST-9: the EFFECT too: two frames in, the new entry is still fading in (opacity below 1), and with the
		// switch off or reduced motion it is already fully shown)
		&& on[0].op1 !== null && on[0].op1 < 1 && off[0]?.op1 === 1 && reduced[0]?.op1 === 1, JSON.stringify({ on, off, reduced, later }));
	// The backlog of a conversation opened afresh never animates.
	await ev(`(window.__t15enter.length = 0, true)`); await t15open("triage", 1200);
	const backlog = await ev(`window.__t15enter.filter((x) => /\\benter\\b/.test(x.cls)).length`);
	check("motion: a conversation's backlog does not animate when it opens", backlog === 0, String(backlog));
	// The "N new" pill slides in (a transition on opacity and transform), and not with the switch off.
	await t15open("ops", 1200);
	const pill = await ev(`(() => { const p = document.querySelector("#new-pill"); p.hidden = false; const a = getComputedStyle(p).transitionDuration; p.hidden = true; return a; })()`);
	await blur(); await key("."); const pillOff = await ev(`(() => { const p = document.querySelector("#new-pill"); p.hidden = false; const a = getComputedStyle(p).transitionDuration; p.hidden = true; return a; })()`); await key(".");
	// (final review E3, T15 M6: and the slide's start really differs from its end: the @starting-style rule for the pill exists and
	// starts it transparent)
	const pillStart = await ev(`(() => { const out = []; const walk = (rules) => { for (const r of rules) { if (r.constructor?.name === "CSSStartingStyleRule") for (const c of r.cssRules) if (/new-pill/.test(c.selectorText ?? "")) out.push(c.style.opacity); if (r.cssRules) walk(r.cssRules); } }; for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch {} } return out.join(","); })()`);
	check("motion: the new-entries pill slides in (160 ms, from transparent), and not with the switch off", /^0\.16s(, 0\.16s)*$/.test(pill) && /^0s(, 0s)*$/.test(pillOff) && pillStart.split(",").includes("0"), `${pill} / ${pillOff} · starting opacity ${pillStart || "none"}`);
});

// ---- parity: the spec's parity table (§9, with §12 001-06), one check per row, each asserting presence plus one action ---------------
await t3section("parity table", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&conv=ops`, 4500);
	await blur();
	// Tabs: every view by its key (the keyboard parity above presses each); N B L D A M also sit under More, and an item there opens its view.
	await ev(`document.querySelector("#more-btn").click(), true`); await wait(200);
	const more = await ev(`[...document.querySelectorAll("#more-menu button.nav-item")].map((b) => b.dataset.tab).join()`);
	await ev(`document.querySelector('#more-menu button[data-tab="backups"]').click(), true`); await wait(500);
	const viaMore = await viewNow(); await blur(); await key("m"); await wait(400);
	check("parity table: tabs keep their keys; N B L D A M sit under More, which opens them too", more === "network,backups,log,digest,audit,memory" && viaMore === "backups" && (await viewNow()) === "memory", `${more} · ${viaMore}`);
	// The conversation rail's actions in the switcher: list, archived list, select, new conversation; opening a row switches.
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(300);
	const sw = await ev(`(() => ({ rows: document.querySelectorAll("#conv-list button.conv").length, archived: !!document.querySelector("#conv-archived summary"), select: [...document.querySelectorAll("#conv-tools button")].some((b) => /select/.test(b.textContent)), form: !!document.querySelector("#new-conv #new-conv-name") }))()`);
	await t9open("triage", 1000);
	check("parity table: the switcher holds the rail's actions (list, archived, select, new) and opens a conversation", sw.rows >= 4 && sw.archived && sw.select && sw.form && (await ev(`document.querySelector("#conv-title").textContent`)) === "triage", JSON.stringify(sw));
	await t15open("ops", 1000);
	// Approvals: the reviews tray holds the same cards and actions (deny on the card, approval only on the broker's page).
	await ev(`document.querySelector("#reviews-btn").click(), true`); await wait(400);
	const tray = await ev(`(() => { const c = document.querySelector('#reviews-tray #approvals .plan[data-plan="p-7f31aa00bb"]'); return { card: !!c, deny: !!c && [...c.querySelectorAll("button")].some((b) => b.textContent === "deny"), broker: !!c && [...c.querySelectorAll("a")].some((a) => /^http:\\/\\/localhost:8471\\/approve\\/p-7f31aa00bb$/.test(a.getAttribute("href") ?? "")), strip: !!document.querySelector("#review-strip") }; })()`);
	await key("Escape"); await wait(200);
	check("parity table: approvals are cards in the reviews tray (deny on the card, approval on the broker page) plus the dock's one-line strip", tray.card && tray.deny && tray.broker && tray.strip, JSON.stringify(tray));
	// The inspector: in the dock, the same sections, keys 1-8 and [ ].
	await blur(); await key("f"); await wait(500);
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(400); await blur(); await key("i"); await wait(300);
	const secs = await ev(`document.querySelectorAll("#insp-dock [role=tab][id^=itab-]").length`);
	await key("3"); await wait(300); const third = await ev(`document.querySelector("#insp-dock [role=tab][aria-selected=true]")?.id ?? null`);
	const thirdWant = await ev(`document.querySelectorAll("#insp-dock [role=tab]")[2]?.id ?? "none"`); // (final review E3, T15 M5)
	const order = await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm)`);
	const nextWant = order[order.indexOf("db-01") + 1] ?? null; // (T15 M5: the row after db-01 in the fleet's own order)
	await key("]"); await wait(400); const next = await inspTitle();
	check("parity table: the inspector sits in the dock with its eight sections; 3 picks the third, ] the next guest", secs === 8 && third === thirdWant && thirdWant !== "none" && !!nextWant && next === nextWant && (await dockMode()) === "inspector", `${secs} ${third}/${thirdWant} ${next}/${nextWant}`);
	// Focus mode: Z hides the dock.
	await blur(); await key("z"); const zOff = await paneShown("dock"); await key("z");
	check("parity table: Z hides the dock and brings it back", zOff === false && (await paneShown("dock")) === true);
	// Theme cycles three; density unchanged (the account menu's switch).
	const themes = [await ev(`document.documentElement.dataset.theme`)];
	for (let i = 0; i < 3; i++) { await ev(`document.querySelector("#theme").click(), true`); await wait(150); themes.push(await ev(`document.documentElement.dataset.theme`)); }
	await ev(`document.querySelector("#account-btn").click(), true`); await wait(150);
	await ev(`document.querySelector('#account-menu .seg-opt[data-density="default"]').click(), true`); await wait(150); const dens = await ev(`document.documentElement.dataset.density`);
	await ev(`document.querySelector('#account-menu .seg-opt[data-density="compact"]').click(), true`); await wait(150);
	await key("Escape"); await wait(150);
	check("parity table: the theme cycles atlas → light → dark → atlas; density switches default and back", themes.join() === "atlas,light,dark,atlas" && dens === "default" && (await ev(`document.documentElement.dataset.density`)) === "compact", `${themes.join()} · ${dens}`);
	// Host: the header's health and lock chips; H opens the Host view with its hardware section.
	const chips = await ev(`({ health: document.querySelector("#chip-health")?.textContent ?? "", lock: document.querySelector("#chip-lock")?.textContent ?? "" })`);
	await blur(); await key("h"); await wait(1500);
	check("parity table: health and lock chips in the header; H opens the Host view", /^health · \d+\/\d+$/.test(chips.health) && /^lock · /.test(chips.lock) && (await viewNow()) === "host" && (await ev(`document.querySelectorAll("#tab-host #hw .hw-sensor").length`)) > 0, JSON.stringify(chips));
	// The views whose content is unchanged, restyled: one check each, content present.
	await blur(); await key("w"); await wait(1200);
	await ev(`[...document.querySelectorAll("#tab-watch .log-entry .ex-q")][0]?.click(), true`); await wait(1200);
	check("parity table: Explain this: the Watch feed's [?] opens the explanation panel", (await ev(`document.querySelectorAll("#tab-watch .ex-q").length`)) > 0 && (await ev(`!!document.querySelector("#ex-panel")`)) === true);
	await key("Escape"); await blur(); await key("d"); await wait(1500);
	check("parity table: Digest shows its sections", (await viewNow()) === "digest" && (await ev(`document.querySelectorAll("#tab-digest .dg-sec").length`)) > 0);
	await blur(); await key("a"); await wait(1500);
	check("parity table: Audit shows the verification and the records", (await viewNow()) === "audit" && (await ev(`!!document.querySelector("#au-verify")`)) && (await ev(`document.querySelectorAll("#audit tr.au-row").length`)) > 0);
	await blur(); await key("m"); await wait(1500);
	check("parity table: Memory shows the confirmed entries", (await viewNow()) === "memory" && (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) > 0);
	await blur(); await key("b"); await wait(1500);
	check("parity table: Backups shows its jobs, runs and restore proofs", (await viewNow()) === "backups" && (await ev(`document.querySelectorAll("#tab-backups #restores .rp-card").length`)) > 0);
	await blur(); await key("l"); await wait(1500);
	check("parity table: Log shows LOG.md's entries", (await viewNow()) === "log" && (await ev(`(document.querySelector("#tab-log")?.textContent ?? "").length`)) > 200);
	// Environment: E opens the view with the 3D map.
	await blur(); await key("e"); await wait(2500);
	check("parity table: E opens Environment with the 3D map", (await viewNow()) === "environment" && (await ev(`!!document.querySelector("#s3-stage canvas")`)) === true);
});
await t3section("chart: detached while loading", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	await ev(`window.__mock.metricsDelay(1500)`);
	await t15open("charts", 600);
	const s0 = await t15states();
	await t15open("ops", 400); await wait(2000); await t15open("charts", 1200);
	for (const id of [2, 3]) { await ev(`(${t15entry(id)}?.scrollIntoView({ block: "center" }), true)`); await wait(300); }
	await wait(2200);
	const s1 = await t15states();
	await ev(`window.__mock.metricsDelay(0)`);
	check("chart: a block whose data lands while its conversation is switched away draws once it is on show again", s0.includes("loading") && s1.slice(0, 2).every((x) => x === "drawn"), `${s0.join()} → ${s1.join()}`);
});
// ---- Task 15 fix round 1 (ruling T15-b): a tool row changes status IN PLACE, so its transition runs -----------------------------
await t3section("activity: tool rows in place", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	/** One run: a tool runs, then leaves the list while the run goes on. → the row before and after, read in the page. */
	const run = async (tool) => {
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: ${JSON.stringify(tool)}, status: "running" }] }, { at: 700, busy: true, tools: [] }])`); await wait(350);
		await ev(`(() => { const r = document.querySelector("#act-tools .act-tool"); window.__t15row = r; window.__t15runs = 0; r?.addEventListener("transitionrun", () => window.__t15runs++); return true; })()`);
		const before = await ev(`window.__t15row ? window.__t15row.className + "|" + window.__t15row.textContent.split(" · ")[1] : null`);
		await wait(900);
		const after = await ev(`(() => { const r = document.querySelector("#act-tools .act-tool"); return { same: r === window.__t15row, cls: r?.className ?? null, td: r ? getComputedStyle(r).transitionDuration : null, runs: window.__t15runs }; })()`);
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(500);
		return { before, ...after };
	};
	const on = await run("vm_inventory");
	await blur(); await key("."); const off = await run("vm_status"); await key(".");
	await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }); await wait(200);
	const reduced = await run("vm_list");
	await send("Emulation.setEmulatedMedia", { features: [] }); await wait(200);
	const zero = (x) => /^0s(, 0s)*$/.test(x.td ?? "");
	check("activity: a running → finished change keeps the SAME row element and its transition runs (non-zero with motion on; 0s with the switch off or under prefers-reduced-motion)",
		/act-tool running\|running/.test(on.before ?? "") && on.same && /\bfinished\b/.test(on.cls) && !zero(on) && on.runs > 0
		&& off.same && /\bfinished\b/.test(off.cls) && zero(off) && reduced.same && /\bfinished\b/.test(reduced.cls) && zero(reduced), JSON.stringify({ on, off, reduced }));
});

// ---- fix round 1 (ruling T15-c b): a chart's data lands while the Agent pane is hidden: no double correction on re-show -------------
await t3section("chart: growth while the pane is hidden", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=charts`, 2500);
	await ev(`(${T9}.scrollTop = ${T9}.scrollHeight, true)`); await wait(600);
	const fence = (s) => `The ${s} now:\n\n\`\`\`chart\n{"series": ["${s}"], "range": "1h"}\n\`\`\``;
	const hide = async () => { await blur(); await key("z"); await wait(300); };
	// A reader at the bottom: the block loads, the pane is hidden, the data lands, the pane comes back.
	await ev(`window.__mock.metricsDelay(1500)`);
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(fence("hw.cpu1"))} }] }])`); await wait(600);
	const b0 = await ev(`[...document.querySelectorAll("#transcript figure.chartblock")].at(-1)?.dataset.chart ?? null`);
	await hide(); const hidden = await paneShown("dock"); await wait(1800); await hide(); await wait(600);
	const b1 = { bottom: await t9atBottom(), state: await ev(`[...document.querySelectorAll("#transcript figure.chartblock")].at(-1)?.dataset.chart ?? null`) };
	check("chart: data landing while the pane is hidden leaves a reader at the bottom at the bottom once it is shown", b0 === "loading" && hidden === false && b1.state === "drawn" && b1.bottom, JSON.stringify({ b0, hidden, b1 }));
	// A reader scrolled up above whom the block grows while the pane is hidden.
	await ev(`window.__mock.metricsDelay(2500)`);
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(fence("hw.cpu2"))} }] }])`); await wait(600);
	const long = Array.from({ length: 70 }, (_, i) => `Line ${i + 1} of a long answer about the CPUs.`).join("\n\n");
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(long)} }] }])`); await wait(600);
	await ev(`(${T9}.scrollTop = ${T9}.scrollTop - 160, true)`); await wait(400);
	const ref = () => ev(`(() => { const t = ${T9}, top = t.getBoundingClientRect().top; const ps = [...([...t.querySelectorAll(".msg.agent")].at(-1)?.querySelectorAll(".body p") ?? [])];
		const p = ps.find((x) => x.getBoundingClientRect().top >= top); const fig = [...t.querySelectorAll("figure.chartblock")].at(-1);
		return { text: p?.textContent ?? null, off: p ? Math.round(p.getBoundingClientRect().top - top) : null, figAbove: fig ? fig.getBoundingClientRect().bottom < top : null, state: fig?.dataset.chart ?? null }; })()`);
	const r0 = await ref();
	await hide(); await wait(3000); await hide(); await wait(700);
	const r1 = await ref();
	await ev(`window.__mock.metricsDelay(0)`);
	check("chart: data landing above a scrolled-up reader while the pane is hidden leaves the line they read where it was once it is shown",
		r0.state === "loading" && r0.figAbove === true && r1.state === "drawn" && r0.text !== null && r1.text === r0.text && Math.abs(r1.off - r0.off) <= 2 && !(await t9atBottom()), JSON.stringify({ r0, r1 }));
});
// ---- T15 END --------------------------------------------------------------------------------------------------------------------

// ---- PRE-004 BEGIN: the fix wave before Codex review 004 (brief fix-pre004-brief.md, 2026-12-17) ------------------------------
// Faults seen while capturing the review's evidence that no check caught: the composer wider than the dock at 1440 x 920, a
// 32 px transcript at 200 % (a 720 x 460 CSS viewport), the page overflowing sideways at 720 px, focus falling to <body> on a
// refresh or a removal, a removal notice that names only the name, no skip link, and a pending tool shown as running.
// The 200 % stand-in here is a device-metrics override of 720 x 460 CSS px (the evidence used real page zoom, which gives the
// same CSS viewport: innerWidth 720, innerHeight 460); deviceScaleFactor 2 as the zoomed page reports.
/** The composer's and the agent pane's geometry, rounded to whole CSS px (the dock's states are measured by p4dockStates). */
const p4geo = () => ev(`(() => { const q = (s) => document.querySelector(s), box = (s) => { const e = q(s); if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom) }; };
	const se = document.scrollingElement;
	// every element on show in the composer's bar (hint or send line, Check, Retry, draft line, Send)
	const bar = [...q("#composer .composer-bar").children].filter((c) => c.getClientRects().length && !c.classList.contains("grow")).map((c) => ({ id: c.id || c.className, ...box("#" + (c.id || "nope")) }));
	return { iw: innerWidth, ih: innerHeight, sw: se.scrollWidth, sl: se.scrollLeft, bsl: document.body.scrollLeft, top: Math.round(q("header.top").getBoundingClientRect().left),
		dock: box("#dock"), pane: box("#agent-dock"), prompt: box("#prompt"), send: box("#send"), bar, strip: box("#review-strip") ?? box(".review-strip"), tr: box("#transcript"),
		trH: q("#transcript").clientHeight, act: box("#activity"), comp: box("#composer"), state: q("#composer").dataset.send ?? null }; })()`);
/** The composer lies wholly inside the dock and the viewport, nothing on the page is wider than the viewport, and the page
 *  has not moved sideways. */
const p4fits = (g) => !!g.dock && !!g.prompt && !!g.send && g.sw <= g.iw && g.sl === 0 && g.bsl === 0 && g.top === 0
	&& g.prompt.l >= g.dock.l && g.prompt.r <= g.dock.r && g.send.l >= g.dock.l && g.send.r <= g.dock.r && g.dock.r <= g.iw
	&& g.bar.every((c) => c.l >= g.dock.l && c.r <= g.dock.r);
/** The transcript keeps at least 120 px and the strips and the composer are stacked around it, never layered over it. */
const p4stacked = (g) => !!g.tr && g.trH >= 120 && (!g.strip || g.strip.b <= g.tr.t) && !!g.act && g.tr.b <= g.act.t && g.act.b <= g.comp.t && g.comp.b <= g.pane.b
	&& g.sw <= g.iw && (g.dock.b - g.dock.t) <= g.ih;
const P4_LONG = ["Reboot db-01 once the backup has finished, then check that the replication on web-02 has caught up before anything else.",
	"If the backup is still running at 21:00, leave it and tell me in the morning instead of rebooting.",
	"Also list every guest whose running kernel is older than the installed one, with how long each has been up.",
	"Nothing else should change tonight."].join("\n\n");
/** Walk the dock's states on a fresh page (stored drafts cleared, conversation ops): idle, streaming (a running and a pending
 *  tool), a send of unknown fate (Check and Retry), a queued send with a long edited next draft (focus in the field), and the
 *  queued send placed (the next draft kept). `measure(name)` runs in each. */
async function p4dockStates(hash, measure) {
	// (the page first: storage is not readable on about:blank; then a fresh load with no stored drafts)
	await go(`file://${MOCK}#${hash}`, 600); await ev(`(localStorage.removeItem("vmh-drafts"), true)`); await go(`file://${MOCK}#${hash}`, 2500); await t9ops(); await clearComposer();
	await measure("idle");
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Reading the backups…", tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "pending" }] }])`); await wait(900);
	await measure("streaming");
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(600);
	await ev(`window.__mock.sendMode("network")`); await t11type("Which guests need a reboot after patching?"); await t11submit(); await wait(1000);
	await measure("unknown");
	await ev(`window.__mock.sendMode("ok")`); await ev(`(document.querySelector("#send-retry")?.click(), true)`); await wait(1500); await clearComposer();
	await ev(`window.__mock.sendMode("queued")`); await t11type("Reboot db-01 after the backup finishes."); await t11submit(); await wait(800);
	await t11type(P4_LONG); await wait(400);
	await measure("queued");
	await ev(`window.__mock.placeQueued("ops")`); await wait(2500);
	await measure("placed");
	await ev(`window.__mock.sendMode("ok")`); await clearComposer();
}
await t3section("pre-004 R1: the composer fits the dock at 1440 x 920 in every dock state (and 1920 split)", async () => {
	const res = {};
	try {
		await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
		for (const [k, hash] of [["fleet", "theme=atlas&tab=fleet&dock=agent"], ["env", "theme=atlas&tab=environment&dock=agent"], ["narrow", "theme=atlas&tab=fleet&dock=agent&dw=360"]])
			await p4dockStates(hash, async (s) => { res[`${k}:${s}`] = await p4geo(); });
		await send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 920, deviceScaleFactor: 1, mobile: false });
		await p4dockStates("theme=atlas&tab=fleet&dock=agent&split=1", async (s) => { res[`split:${s}`] = await p4geo(); });
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	const bad = Object.entries(res).filter(([, g]) => !p4fits(g));
	check("pre-004 R1: #prompt, Send and the bar's line lie wholly inside the dock and the viewport, nothing is wider than the viewport and the page never moves sideways (idle, streaming, unknown, queued with a long draft in focus, placed; 480 px and 360 px docks, Environment, 1920 split)",
		Object.keys(res).length === 20 && bad.length === 0, JSON.stringify(bad.slice(0, 3)));
	check("pre-004 R1: the states were really reached (streaming shows the tools, unknown shows Check and Retry, queued keeps the long draft)",
		res["fleet:unknown"]?.bar.some((c) => c.id === "send-retry") && res["fleet:queued"]?.state === "queued", JSON.stringify({ unknown: res["fleet:unknown"]?.bar.map((c) => c.id), queued: res["fleet:queued"]?.state }));
});
await t3section("pre-004 R2: the transcript stays readable at 200 % (720 x 460 CSS) in every dock state", async () => {
	const res = {};
	try {
		await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 460, deviceScaleFactor: 2, mobile: false });
		await p4dockStates("theme=atlas&tab=fleet&dock=agent", async (s) => { await ev(`(document.querySelector("#composer").scrollIntoView({ block: "end" }), true)`); await wait(200); res[s] = await p4geo(); });
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	const bad = Object.entries(res).filter(([, g]) => !p4stacked(g));
	check("pre-004 R2: at 720 x 460 the transcript is at least 120 px tall, the reviews strip, the activity strip and the composer are stacked around it (never over it), and the dock fits the window",
		Object.keys(res).length === 5 && bad.length === 0, JSON.stringify(bad.length ? bad.map(([k, g]) => ({ k, trH: g.trH, strip: g.strip, tr: g.tr, act: g.act, comp: g.comp, pane: g.pane, dockH: g.dock.b - g.dock.t })).slice(0, 3) : Object.fromEntries(Object.entries(res).map(([k, g]) => [k, g.trH]))));
	check("pre-004 R2: at 720 x 460 the composer still fits the dock (Send on show) in every state", Object.values(res).every((g) => p4fits({ ...g, top: 0 })), JSON.stringify(Object.entries(res).filter(([, g]) => !p4fits({ ...g, top: 0 })).slice(0, 2)));
});
await t3section("pre-004 R3: no sideways page overflow at 720 CSS px", async () => {
	const res = {};
	try {
		await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 460, deviceScaleFactor: 2, mobile: false });
		for (const tab of ["fleet", "environment", "signals"]) {
			await go(`file://${MOCK}#theme=atlas&tab=${tab}&dock=agent`, 3000);
			res[tab] = await ev(`(() => { const se = document.scrollingElement, hb = document.querySelector("header.top"), more = document.querySelector("#chip-more");
				const fs = document.querySelector(".fleet-scroll"); const fr = fs?.getClientRects().length ? Math.round(fs.getBoundingClientRect().right) : null;
				const out = [...hb.querySelectorAll("*")].filter((e) => e.getClientRects().length && !e.closest(".menu") && e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.id || e.className).slice(0, 5);
				return { iw: innerWidth, sw: se.scrollWidth, hw: hb.scrollWidth, fleetRight: fr, out, more: more && more.getClientRects().length ? more.textContent : null }; })()`);
		}
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	check("pre-004 R3: at 720 px no page scrolls sideways: the fleet table scrolls in its own box and the header's controls stay inside the window (+N names the folded chips)",
		Object.values(res).every((x) => x.sw <= x.iw && x.out.length === 0 && (x.fleetRight === null || x.fleetRight <= x.iw)) && !!res.fleet.more, JSON.stringify(res));
});
await t3section("pre-004 R4a: a refresh that re-folds the header chips keeps the keyboard focus", async () => {
	const focusId = () => ev(`document.activeElement?.id || document.activeElement?.tagName || null`);
	let r = {};
	try {
		await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
		await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4000);
		await ev(`(window.__mock.misc.lock = { held: true, info: { holder: "broker-plan:p-c004demo vm_clean_reboot web-02" } }, document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1500);
		r.moreBefore = await ev(`document.querySelector("#chip-more")?.textContent ?? null`);
		await ev(`(document.querySelector("#chip-more").focus(), true)`);
		r.before = await focusId();
		await ev(`(window.__mock.misc.lock = { held: true, info: { holder: "broker-plan:p-c004demo2 host_maintenance reboot (guests down, XO last; reboot; guests up, XO first; health, addresses, Arc)" } }, document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500);
		r.after = await focusId(); r.moreAfter = await ev(`document.querySelector("#chip-more")?.textContent ?? null`);
		// A focused chip that folds into +N on a narrower window: the focus goes to +N.
		await ev(`(document.querySelector("#watch-tag").focus(), true)`); r.chipBefore = await focusId();
		await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 920, deviceScaleFactor: 1, mobile: false }); await wait(800);
		r.chipFolded = await ev(`document.querySelector("#watch-tag").classList.contains("chip-off")`); r.chipAfter = await focusId();
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	check("pre-004 R4a: +N keeps the focus when a refresh re-folds the chips (it still exists)", r.before === "chip-more" && r.after === "chip-more" && !!r.moreAfter, JSON.stringify(r));
	check("pre-004 R4a: a focused chip that moves into +N hands the focus to +N, never to <body>", r.chipBefore === "watch-tag" && r.chipFolded === true && r.chipAfter === "chip-more", JSON.stringify(r));
});
await t3section("pre-004 R4b and R5: removal keeps the focus and the notice names the selected guest", async () => {
	const act = () => ev(`(() => { const a = document.activeElement; return { tag: a?.tagName ?? null, id: a?.id || null, cls: a?.className || null, text: (a?.textContent ?? "").slice(0, 80), tabindex: a?.getAttribute?.("tabindex") ?? null }; })()`);
	const notice = () => ev(`document.querySelector("#panel-notice")?.textContent ?? ""`);
	const wake = async () => { await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500); };
	const r = {};
	try {
		await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
		// (a) The Inspector on show, the second web-01 open (focus on its title), then replaced by a new guest of the same name.
		await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=inspector&dup=web-01`, 3000);
		await ev(`(() => { const rows = [...document.querySelectorAll('tr.vrow[data-vm="web-01"]')]; rows.at(-1).click(); return true; })()`); await wait(400);
		const u1 = await ev(`window.__mock.selection()?.uuid ?? null`);
		await key("Enter"); await wait(400);
		r.aBefore = await act();
		await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`); await wake();
		r.aAfter = await act(); r.aNotice = await notice();
		// The operator selects another guest: the stale notice goes.
		await ev(`(() => { const rows = [...document.querySelectorAll('tr.vrow[data-vm="db-01"]')]; rows[0].click(); return true; })()`); await wait(400);
		r.aNoticeAfterSelect = await notice();
		// (b) The Agent on show: a selected row with the focus, then its guest removed → the fleet search.
		await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 3000);
		await ev(`(() => { const row = document.querySelector('tr.vrow[data-vm="cache-01"]'); row.click(); row.focus(); return true; })()`); await wait(400);
		r.bBefore = await act();
		await ev(`window.__mock.removeVm("cache-01")`); await wake();
		r.bAfter = await act(); r.bNotice = await notice();
		// (c) Focus in the composer: a removal never takes it away.
		await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 3000);
		await ev(`document.querySelector('tr.vrow[data-vm="web-02"]').click(), true`); await wait(300);
		await ev(`(document.querySelector("#prompt").focus(), true)`);
		await ev(`window.__mock.removeVm("web-02")`); await wake();
		r.cAfter = await act();
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	check("pre-004 R4b: the selected guest replaced while the Inspector shows: focus goes to the Inspector's 'no longer in Xen Orchestra' line (tabindex -1), never <body>",
		r.aBefore.id === "insp-title" && r.aAfter.tabindex === "-1" && /web-01/.test(r.aAfter.text) && /no longer in Xen Orchestra|removed/.test(r.aAfter.text) && r.aAfter.tag !== "BODY", JSON.stringify({ before: r.aBefore, after: r.aAfter }));
	check("pre-004 R4b: the selected guest removed while the Agent shows: focus goes to the fleet search", r.bAfter.id === "fleet-q", JSON.stringify({ before: r.bBefore, after: r.bAfter, notice: r.bNotice }));
	check("pre-004 R4b: a removal leaves the focus in the composer when it was there", r.cAfter.id === "prompt", JSON.stringify(r.cAfter));
	check("pre-004 R5: the notice says the selected web-01 is gone and that another guest named web-01 is still listed",
		/web-01 \(the one you had selected\) is no longer in Xen Orchestra/.test(r.aNotice) && /another guest named web-01 is still listed/.test(r.aNotice), r.aNotice);
	check("pre-004 R5: the removal notice clears when the operator selects a different guest", !/no longer in Xen Orchestra/.test(r.aNoticeAfterSelect), r.aNoticeAfterSelect);
	check("pre-004 R5: with no other guest of that name the notice keeps its words", /cache-01 is no longer in Xen Orchestra/.test(r.bNotice) && !/still listed/.test(r.bNotice), r.bNotice);
});
await t3section("pre-004 R6: a skip link is the first Tab stop", async () => {
	const act = () => ev(`(() => { const a = document.activeElement, b = a?.getBoundingClientRect(); return { tag: a?.tagName ?? null, id: a?.id || null, text: (a?.textContent ?? "").trim().slice(0, 40), w: b ? Math.round(b.width) : 0, h: b ? Math.round(b.height) : 0, inView: b ? b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight : false }; })()`);
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=inspector`, 3000);
	const hiddenBefore = await ev(`(() => { const a = document.querySelector(".skip-link"); if (!a) return null; const b = a.getBoundingClientRect(); return b.width <= 1 && b.height <= 1; })()`);
	await ev(`(document.activeElement?.blur(), window.focus(), true)`);
	await key("Tab"); const first = await act();
	await key("Tab"); const second = await act();
	// Enter on the first: the dock shows the Agent and the focus is in it.
	await ev(`(document.querySelector(".skip-link").focus(), true)`); await key("Enter"); await wait(300);
	const afterAgent = { mode: await dockMode(), inAgent: await ev(`!!document.activeElement?.closest("#agent-dock")`), id: await ev(`document.activeElement?.id || null`) };
	await ev(`(document.querySelectorAll(".skip-link")[1]?.focus(), true)`); await key("Enter"); await wait(300);
	const afterSearch = await ev(`document.activeElement?.id || null`);
	check("pre-004 R6: the first Tab stop is a 'Skip to agent' link, hidden until it has the focus and then on show; the second is 'Skip to fleet search'",
		hiddenBefore === true && first.tag === "A" && /^skip to agent$/i.test(first.text) && first.inView && first.w > 20 && /^skip to fleet search$/i.test(second.text), JSON.stringify({ hiddenBefore, first, second }));
	check("pre-004 R6: 'Skip to agent' shows the Agent and puts the focus in it; 'Skip to fleet search' focuses the search", afterAgent.mode === "agent" && afterAgent.inAgent && afterSearch === "fleet-q", JSON.stringify({ afterAgent, afterSearch }));
});
await t3section("pre-004 R7: a pending tool is not shown as running", async () => {
	await t11page();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "", tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "pending" }] }])`); await wait(900);
	const rows = await ev(`[...document.querySelectorAll("#act-tools .act-tool")].map((e) => e.textContent)`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "", tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "running" }] }])`); await wait(900);
	const later = await ev(`[...document.querySelectorAll("#act-tools .act-tool")].map((e) => e.textContent)`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(400);
	const inv = rows.find((t) => t.startsWith("vm_inventory")) ?? "", inv2 = later.find((t) => t.startsWith("vm_inventory")) ?? "";
	check("pre-004 R7: a tool with status 'pending' reads 'waiting to start', never 'running'; once it runs it reads 'running'",
		/waiting to start/.test(inv) && !/running/.test(inv) && rows.some((t) => /^backup_status · running/.test(t)) && /running/.test(inv2), JSON.stringify({ rows, later }));
});
await t3section("pre-004 follow-up: a vanished focused row that is not the selected guest hands the focus to its neighbour", async () => {
	// Lead's ruling (2026-12-17): a keyboard user must never land in the search box by accident. Nothing selected, the focus on
	// cache-01's row (third in the default order), its guest removed and the fleet refreshed: the focus goes to the row now at
	// that position, never to the search.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 3000);
	const before = await ev(`(() => { const rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; const i = rows.findIndex((r) => r.dataset.vm === "cache-01"); rows[i].focus(); return { i, next: rows[i + 1]?.dataset.vm ?? null, sel: window.__mock.selection(), focus: document.activeElement.dataset.vm ?? null }; })()`);
	await ev(`window.__mock.removeVm("cache-01")`); await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500);
	const after = await ev(`(() => { const a = document.activeElement, rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; return { id: a?.id || null, vm: a?.dataset?.vm ?? null, at: rows.indexOf(a), cursor: a?.classList?.contains("is-cursor") ?? false, tabindex: a?.tabIndex ?? null }; })()`);
	check("pre-004 follow-up: a focused, unselected row removed by a refresh hands the focus to the row now at its position (not the fleet search), and the cursor follows",
		before.focus === "cache-01" && before.sel === null && after.vm === before.next && after.at === before.i && after.cursor && after.tabindex === 0 && after.id !== "fleet-q", JSON.stringify({ before, after }));
	// Fix round 1 (review Minor 2): the last row removed → the new last row; the only row left removed → the search.
	const lastBefore = await ev(`(() => { const rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; const r = rows.at(-1); r.focus(); return { vm: r.dataset.vm, prev: rows.at(-2)?.dataset.vm ?? null, n: rows.length }; })()`);
	await ev(`window.__mock.removeVm(${JSON.stringify(lastBefore.vm)})`); await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500);
	const lastAfter = await ev(`(() => { const a = document.activeElement, rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; return { vm: a?.dataset?.vm ?? null, id: a?.id || null, last: rows.at(-1)?.dataset.vm ?? null, n: rows.length }; })()`);
	check("pre-004 follow-up: the focused last row removed hands the focus to the new last row",
		lastAfter.vm === lastBefore.prev && lastAfter.last === lastBefore.prev && lastAfter.n === lastBefore.n - 1, JSON.stringify({ lastBefore, lastAfter }));
	await ev(`(() => { const q = document.querySelector("#fleet-q"); q.value = "dns-01"; q.dispatchEvent(new Event("input")); return true; })()`); await wait(300);
	const oneBefore = await ev(`(() => { const rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; rows[0]?.focus(); return { n: rows.length, vm: rows[0]?.dataset.vm ?? null, focus: document.activeElement?.dataset?.vm ?? null }; })()`);
	await ev(`window.__mock.removeVm("dns-01")`); await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500);
	const oneAfter = await ev(`({ id: document.activeElement?.id || null, n: document.querySelectorAll("#fleet-body tr.vrow").length })`);
	await ev(`(() => { const q = document.querySelector("#fleet-q"); q.value = ""; q.dispatchEvent(new Event("input")); q.blur(); return true; })()`);
	check("pre-004 follow-up: the only row on show removed (the list now empty) hands the focus to the fleet search",
		oneBefore.n === 1 && oneBefore.focus === "dns-01" && oneAfter.n === 0 && oneAfter.id === "fleet-q", JSON.stringify({ oneBefore, oneAfter }));
});
await t3section("pre-004 fix round 1: the focus rules apply only to guest rows (group buttons and row checkboxes keep their focus)", async () => {
	// Review Important 1: a focused group button or row checkbox in the table body is not a guest row.
	const cur = () => ev(`document.querySelector("#fleet-body tr.vrow.is-cursor")?.dataset.vm ?? null`);
	const act = () => ev(`(() => { const a = document.activeElement; return { tag: a?.tagName ?? null, id: a?.id || null, cls: a?.className || null, group: a?.closest?.("tr.grp")?.dataset.group ?? null, vm: a?.closest?.("tr.vrow")?.dataset.vm ?? null }; })()`);
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&group=network`, 3000);
	await ev(`(document.querySelectorAll("#fleet-body tr.vrow")[1].focus(), true)`); await key("ArrowDown"); await wait(150);
	const cursor0 = await cur();
	const groups = await ev(`[...document.querySelectorAll("#fleet-body tr.grp")].map((r) => r.dataset.group ?? r.textContent)`);
	const steps = [];
	for (let i = 0; i < groups.length; i++) {
		await ev(`(document.querySelectorAll("#fleet-body tr.grp .grp-btn")[${i}].focus(), true)`); const before = await act();
		await key("Enter"); await wait(200);
		steps.push({ before, after: await act(), expanded: await ev(`document.activeElement?.getAttribute?.("aria-expanded") ?? null`), cursor: await cur() });
	}
	const allCollapsed = await ev(`[...document.querySelectorAll("#fleet-body tr.grp .grp-btn")].every((b) => b.getAttribute("aria-expanded") === "false")`);
	check("pre-004 fix round 1: collapsing a group by keyboard keeps the focus on that group's rebuilt button (never <body> or the search), the last open group included, and the cursor is not moved",
		groups.length >= 2 && allCollapsed && steps.every((x) => x.before.group !== null && x.after.cls === "grp-btn" && x.after.group === x.before.group && x.expanded === "false")
		&& steps.slice(0, -1).every((x) => x.cursor === cursor0 || x.cursor === null), JSON.stringify({ groups, cursor0, steps: steps.map((x) => ({ b: x.before.group, a: x.after, c: x.cursor })) }));
	// A refresh that rebuilds a row (its guest renamed) while its checkbox has the focus: the focus stays on that row's checkbox and
	// the cursor stays where it was.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 3000);
	await ev(`(document.querySelectorAll("#fleet-body tr.vrow")[0].focus(), true)`); await key("ArrowDown"); await wait(150);
	const c1 = await cur();
	await ev(`(document.querySelector('#fleet-body tr.vrow[data-vm="web-02"] input').focus(), true)`); const boxBefore = await act();
	await ev(`window.__mock.renameVm("web-02", "web-02b")`); await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`);
	for (let t0 = Date.now(); Date.now() - t0 < 5000 && !(await ev(`!!document.querySelector('#fleet-body tr.vrow[data-vm="web-02b"]')`)); ) await wait(100);
	await wait(300);
	const boxAfter = await act(), c2 = await cur();
	check("pre-004 fix round 1: a row rebuilt by a refresh while its checkbox has the focus keeps the focus on that row's checkbox, and the cursor does not move",
		boxBefore.tag === "INPUT" && boxBefore.vm === "web-02" && boxAfter.tag === "INPUT" && boxAfter.vm === "web-02b" && c1 !== null && c2 === c1, JSON.stringify({ c1, c2, boxBefore, boxAfter }));
});
// ---- PRE-004 END ----------------------------------------------------------------------------------------------------------------
// ---- Task 20: Ask keeps guest identity (Codex 004-03) -----------------------------------------------------------------------------
// The context chips are keyed by uuid end to end: the About line names each guest with its full uuid, two guests of one name are both
// kept (each chip says the name is shared), a chip whose guest was replaced says "removed" and blocks Send with the reason as text
// (never re-pointed to the new guest of that name), and past the cap of 20 the chips' omission line names the guests left out
// (pre-005 ruling P5-D: "Not included: a, b, c and N more"; it said "+N not included" before) and Send's line counts them.
// Every outgoing text is read from the mock's send log (window.__mock.sendLog). Times on the log lines show a stall.
const t20log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] t20: ${m}`);
const t20chips = async () => JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#composer-ctx .ctx-chip")].map((c) => ({ name: c.querySelector(".ctx-name")?.textContent ?? null, uuid: c.dataset.uuid ?? null, vis: c.textContent.replace("×", "") })))`));
const t20line = () => ev(`(() => { const l = document.querySelector("#send-line"); return l && !l.hidden ? l.textContent : null; })()`);
const t20more = () => ev(`document.querySelector("#composer-ctx .ctx-more")?.textContent ?? null`);
/** The omission line's words for the left-out guests `names` (ruling P5-D, as drafts.js omittedWords: three names, then "and N more"). */
const t20omit = (names) => `Not included: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;
const t20ask = `[...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent))`;
const t20tick = (u) => ev(`(document.querySelector('#fleet-body tr.vrow[data-uuid="${u}"] input').click(), true)`);
const t20untickAll = () => ev(`([...document.querySelectorAll("#fleet-selbar button")].find((b) => b.textContent === "clear")?.click(), true)`);
/** Type `text` and submit; → the new send-log entry's text, or null when nothing was sent within `ms` (bounded: never hangs). */
async function t20send(text, ms = 4000) {
	const n0 = await ev(`window.__mock.sendLog.length`);
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = ${JSON.stringify(text)}; p.dispatchEvent(new Event("input")); document.querySelector("#composer").requestSubmit(); return true; })()`);
	for (let t0 = Date.now(); Date.now() - t0 < ms; await wait(150)) if ((await ev(`window.__mock.sendLog.length`)) > n0) { await wait(500); return ev(`window.__mock.sendLog.at(-1).text`); }
	return null;
}
await t3section("Task 20: two guests of one name are two chips, each marked shared, both named by uuid in the About line", async () => {
	t20log("duplicates");
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops&dup=web-01`, 2500);
	await clearComposer(); await wait(200);
	const [u0, u1] = (await t16rows()).filter((r) => r.name === "web-01").map((r) => r.uuid);
	// Separately: tick u0, Ask; untick it, tick u1, Ask: two chips (no dedupe by name).
	await t20tick(u0); await wait(200); await ev(`${t20ask}.click(), true`); await wait(300);
	await t20tick(u0); await wait(200); await t20tick(u1); await wait(200); await ev(`${t20ask}.click(), true`); await wait(300);
	const sep = await t20chips();
	const sentSep = await t20send("which one is slower?");
	check("Task 20: ticking each web-01 separately and asking gives two chips, each 'web-01 · name shared by 2 guests', with distinct uuids",
		sep.length === 2 && sep[0].uuid === u0 && sep[1].uuid === u1 && u0 !== u1 && sep.every((c) => c.name === "web-01" && c.vis === "web-01 · name shared by 2 guests"), JSON.stringify({ sep, u0, u1 }));
	check("Task 20: the outgoing request's text names both guests by uuid: 'About: \"web-01\" (uuid u0), \"web-01\" (uuid u1)'",
		sentSep === `About: "web-01" (uuid ${u0}), "web-01" (uuid ${u1})\nwhich one is slower?`, JSON.stringify({ sentSep }));
	// Together: u1 is still ticked; tick u0 too and Ask once.
	await t20tick(u0); await wait(200); await ev(`${t20ask}.click(), true`); await wait(300);
	const tog = await t20chips();
	const sentTog = await t20send("compare them");
	check("Task 20: ticking both together and asking once gives both chips and both uuids in the request (tick order)",
		tog.length === 2 && tog.map((c) => c.uuid).join() === `${u1},${u0}` && sentTog === `About: "web-01" (uuid ${u1}), "web-01" (uuid ${u0})\ncompare them`, JSON.stringify({ tog, sentTog }));
	await t20untickAll(); await clearComposer();
	// Inspector Ask: select u1 (a click on its row; the Inspector follows the selection), "ask the agent" there: the chip carries u1.
	t20log("inspector ask");
	await ev(`${t16row(u1)}.click(), true`); await wait(600);
	const inspOn = await t16insp();
	await ev(`([...document.querySelectorAll("#insp-dock #inspector .insp-actions button")].find((b) => b.textContent === "ask the agent")?.click(), true)`); await wait(400);
	const insp = await t20chips();
	await clearComposer();
	check("Task 20: Ask from the Inspector of the second web-01 carries its uuid", inspOn === u1 && insp.length === 1 && insp[0].uuid === u1 && insp[0].name === "web-01", JSON.stringify({ inspOn, insp, u1 }));
	// Scene card Ask: the second web-01's label opens its card; "ask the agent" there carries its uuid.
	t20log("scene card ask");
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&conv=ops&dup=web-01`, 3000);
	await clearComposer(); await wait(200);
	await ev(`(document.querySelector('.s3-lbl[data-key="vm:${u1}"]')?.click(), true)`); await wait(400);
	const cardOpen = await ev(`!document.querySelector("#s3-card").hidden`);
	await ev(`([...document.querySelectorAll("#s3-card .s3-acts button")].find((b) => b.textContent === "ask the agent")?.click(), true)`); await wait(400);
	const scene = await t20chips();
	await clearComposer();
	check("Task 20: Ask from the scene card of the second web-01 carries its uuid", cardOpen && scene.length === 1 && scene[0].uuid === u1, JSON.stringify({ cardOpen, scene, u1 }));
});
await t3section("Task 20: a chip whose guest was replaced says 'removed', is never re-pointed, and blocks Send with the reason as text", async () => {
	t20log("replace");
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops&dup=web-01`, 2500);
	await clearComposer(); await wait(200);
	const [u0, u1] = (await t16rows()).filter((r) => r.name === "web-01").map((r) => r.uuid);
	await t20tick(u1); await wait(200); await ev(`${t20ask}.click(), true`); await wait(300);
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "is it patched?"; p.dispatchEvent(new Event("input")); return true; })()`); await wait(400);
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`);
	const replaced = await t16wake(async () => (await t16rows()).some((r) => r.uuid === u2) && !(await t16rows()).some((r) => r.uuid === u1));
	await wait(500);
	const chips = await t20chips();
	const st = JSON.parse(await ev(`JSON.stringify((() => { const l = document.querySelector("#send-line"); return { disabled: document.querySelector("#send").disabled, line: l.hidden ? null : l.textContent, cut: l.scrollWidth > l.clientWidth + 1, shown: l.getClientRects().length > 0 }; })())`));
	check("Task 20: replacing the target while the draft is open marks its chip 'removed' (the old uuid; no chip for the new guest of that name)",
		replaced && typeof u2 === "string" && chips.length === 1 && chips[0].uuid === u1 && chips[0].vis === "web-01 · removed" && !chips.some((c) => c.uuid === u2 || c.uuid === u0), JSON.stringify({ replaced, chips, u1, u2 }));
	check("Task 20: Send is off and its line says why, in visible uncut text ('remove the chip marked removed to send')",
		st.disabled === true && st.line === "remove the chip marked removed to send" && st.shown && !st.cut, JSON.stringify(st));
	const n0 = await ev(`window.__mock.sendLog.length`);
	await ev(`(document.querySelector("#prompt").focus(), true)`); await key("Enter"); await wait(900);
	const n1 = await ev(`window.__mock.sendLog.length`);
	check("Task 20: Enter in the field sends nothing while the removed chip is there", n1 === n0, JSON.stringify({ n0, n1 }));
	await ev(`(document.querySelector('#composer-ctx .ctx-chip[data-uuid="${u1}"] .ctx-x').click(), true)`); await wait(300);
	const after = { chips: await t20chips(), disabled: await ev(`document.querySelector("#send").disabled`), line: await t20line() };
	check("Task 20: once the removed chip is removed, Send is on again and no chip took its place", after.chips.length === 0 && after.disabled === false && after.line === null, JSON.stringify(after));
	await clearComposer(); await t20untickAll();
});
await t3section("Task 20: a draft stored before Task 20 (chips by name) loads as name-only chips marked 'identity unknown'", async () => {
	t20log("old draft");
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "an old question", ctx: ["web-01"], at: Date.now() } })), true)`);
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	const chips = await t20chips();
	const sent = await t20send("an old question");
	check("Task 20: an old name-only chip shows 'web-01 · identity unknown' (no uuid) and is sent by its name alone",
		chips.length === 1 && chips[0].uuid === null && chips[0].vis === "web-01 · identity unknown" && sent === 'About: "web-01"\nan old question', JSON.stringify({ chips, sent }));
	await clearComposer();
});
await t3section("Task 20: past the cap of 20, the chips' omission line names the guests left out and Send's line counts them", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	for (const n of [21, 23]) {
		t20log(`cap ${n}`);
		await clearComposer(); await t20untickAll(); await wait(200);
		const rows = (await t16rows()).slice(0, n), us = rows.map((r) => r.uuid), leftNames = rows.slice(20).map((r) => r.name);
		for (const u of us) await t20tick(u);
		await wait(200); await ev(`${t20ask}.click(), true`); await wait(400);
		const chips = await t20chips(), more = await t20more(), line = await t20line();
		check(`Task 20: ${n} ticked guests → 20 chips, the omission line naming the ${n - 20} left out ('${t20omit(leftNames)}') and the line '20 of ${n} guests included'`,
			chips.length === 20 && chips.every((c, i) => c.uuid === us[i]) && more === t20omit(leftNames) && line === `20 of ${n} guests included`, JSON.stringify({ n: chips.length, more, line }));
		// (Task 20 fix) Ask again with the same ticks: the same guests are left out, counted once.
		await ev(`${t20ask}.click(), true`); await wait(400);
		const again = { n: (await t20chips()).length, more: await t20more(), line: await t20line() };
		check(`Task 20: asking again about the same ${n} keeps the same omission line and '20 of ${n} guests included' (never counted twice)`,
			again.n === 20 && again.more === t20omit(leftNames) && again.line === `20 of ${n} guests included`, JSON.stringify(again));
		if (n === 21) {
			// (Task 20 fix) Remove the first chip and untick its guest, Ask again: the guest left out now fits, and the note goes.
			await ev(`(document.querySelector('#composer-ctx .ctx-chip[data-uuid="${us[0]}"] .ctx-x').click(), true)`); await wait(200);
			await t20tick(us[0]); await wait(200); await ev(`${t20ask}.click(), true`); await wait(400);
			const fit = { chips: (await t20chips()).map((c) => c.uuid), more: await t20more(), line: await t20line() };
			check("Task 20: once there is room, asking again brings the left-out guest in and the '+N' note and the omission line go",
				fit.chips.length === 20 && fit.chips.includes(us[20]) && !fit.chips.includes(us[0]) && fit.more === null && fit.line === null, JSON.stringify({ ...fit, chips: fit.chips.length }));
			await clearComposer(); await t20untickAll(); await wait(200);
			for (const u of us) await t20tick(u);
			await wait(200); await ev(`${t20ask}.click(), true`); await wait(400);
			// A fleet read that changes nothing on show keeps a keyboard focus on a chip's × (the chips are not rebuilt under it).
			await ev(`(window.__t20f = 0, document.addEventListener("vmh:fleet", () => { window.__t20f++; }), document.querySelector("#composer-ctx .ctx-chip .ctx-x").focus(), true)`);
			let reads = 0;
			for (let t0 = Date.now(); Date.now() - t0 < 6000 && !reads; await wait(150)) { await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); reads = await ev(`window.__t20f`); }
			await wait(300);
			const foc = await ev(`document.activeElement?.closest?.(".ctx-chip")?.dataset.uuid ?? document.activeElement?.id ?? null`);
			check("Task 20: a fleet read keeps the keyboard focus on a chip's ×", reads > 0 && foc === us[0], JSON.stringify({ reads, foc }));
			const sent = await t20send("what do these share?");
			const about = (sent ?? "").split("\n")[0];
			check("Task 20: the request sent with 21 ticked names the 20 included guests by uuid", (about.match(/\(uuid [^)]+\)/g) ?? []).length === 20 && us.slice(0, 20).every((u) => about.includes(`(uuid ${u})`)) && !about.includes(us[20]), about.slice(0, 120));
		}
	}
	// Fix round 1: a later Ask about other guests keeps the earlier left-out guests counted (23 asked: 3 left out; one more: 4).
	t20log("cap: later asks");
	const allRows = await t16rows(), all = allRows.map((r) => r.uuid), left4 = allRows.slice(20, 24).map((r) => r.name);
	await t20untickAll(); await wait(200); await t20tick(all[23]); await wait(200); await ev(`${t20ask}.click(), true`); await wait(400);
	const more1 = { n: (await t20chips()).length, more: await t20more(), line: await t20line() };
	check("Task 20 fix round 1: an Ask about one more guest after 23 keeps all left out counted (the omission line: three names 'and 1 more'; '20 of 24 guests included')",
		more1.n === 20 && more1.more === t20omit(left4) && more1.line === "20 of 24 guests included", JSON.stringify(more1));
	// Remove a chip, then Ask about one other guest: it fits, and the note still names the four left out.
	await ev(`(document.querySelector('#composer-ctx .ctx-chip[data-uuid="${all[0]}"] .ctx-x').click(), true)`); await wait(200);
	await t20untickAll(); await wait(200); await t20tick(all[24]); await wait(200); await ev(`${t20ask}.click(), true`); await wait(400);
	const more2 = { chips: (await t20chips()).map((c) => c.uuid), more: await t20more(), line: await t20line() };
	check("Task 20 fix round 1: remove a chip then Ask about one guest: it fits and the note still names the four left out",
		more2.chips.length === 20 && more2.chips.includes(all[24]) && more2.more === t20omit(left4) && more2.line === "20 of 24 guests included", JSON.stringify({ ...more2, chips: more2.chips.length }));
	// A removed chip and an omission at once: the send line wraps (two lines at most) and nothing of it is clipped.
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(all[1])})`);
	await t16wake(async () => (await t20chips()).some((c) => c.uuid === all[1] && /removed/.test(c.vis)));
	await wait(300);
	const wrap = JSON.parse(await ev(`JSON.stringify((() => { const l = document.querySelector("#send-line"); const lh = parseFloat(getComputedStyle(l).lineHeight) || 18; return { text: l.hidden ? null : l.textContent, clipX: l.scrollWidth > l.clientWidth + 1, clipY: l.scrollHeight > l.clientHeight + 1, lines: Math.round(l.getBoundingClientRect().height / lh) }; })())`));
	check("Task 20 fix round 1: with a removed chip and an omission the send line reads both, wrapped within two lines, unclipped",
		typeof u2 === "string" && wrap.text === "remove the chip marked removed to send · 20 of 24 guests included" && !wrap.clipX && !wrap.clipY && wrap.lines <= 2, JSON.stringify(wrap));
	await clearComposer(); await t20untickAll();
});

// ---- Task 22: the dock (Codex 004-05, 004-06, 004-07, hypotheses 4-5; Task 19 and Task 21 review carries) ---------------------------
// The agent chip never folds; on a short window the one-line activity strip discloses its detail by keyboard; the send line leads
// with the latest outcome in the review's wording; the field clears at Send and the submitted text is kept apart, read-only; the
// review strip's "→ open" keeps the keyboard focus across its rebuilds. Waits are bounded (t22until); log lines carry the time.
const t22log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] t22: ${m}`);
/** Poll `fn` (async → a value or null/false) every 150 ms for at most `ms`; → its first truthy value, or null (never hangs). */
const t22until = async (fn, ms = 5000) => { for (let t0 = Date.now(); Date.now() - t0 < ms; await wait(150)) { const v = await fn(); if (v) return v; } return null; };
/** The agent chip as the header shows it: its text, whether it is folded, and whether it lies wholly inside the header and the
 *  window, unclipped. */
const t22agent = () => ev(`(() => { const c = document.querySelector("#chip-agent"), r = c.getBoundingClientRect(), hb = document.querySelector("header.top").getBoundingClientRect();
	return { text: c.textContent, title: c.title, off: c.classList.contains("chip-off"), shown: c.getClientRects().length > 0 && r.width > 0,
		inside: r.left >= hb.left - 0.5 && r.right <= hb.right + 0.5 && r.top >= hb.top - 0.5 && r.bottom <= hb.bottom + 0.5 && r.left >= -0.5 && r.right <= innerWidth + 0.5,
		clipped: c.scrollWidth > c.clientWidth + 1, overflowList: [...document.querySelectorAll("#chip-overflow .ov-item")].map((e) => e.dataset.for), dock: document.body.dataset.dock }; })()`);
await t3section("Task 22: the agent chip never folds into +N; at 720 x 460 with the Inspector selected every state is on the header", async () => {
	t22log("runtime chip");
	await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 460, deviceScaleFactor: 1, mobile: false });
	try {
		await go(`file://${MOCK}#theme=atlas&tab=environment&dock=inspector`, 4500);
		const LONG = "broker-plan:p-t4lockholder000a1x host_maintenance reboot (guests down, XO last, Arc checked)";
		await ev(`(window.__mock.misc.lock = { held: true, info: { holder: ${JSON.stringify(LONG)} } }, document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1500);
		const states = [
			["idle", [{ at: 0, busy: false }], /^(agent · idle|idle)$/],
			["working", [{ at: 0, busy: true, partial: "Working" }], /^(agent · working|working)$/],
			["waiting", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }], /^(agent · waiting for approval|agent · approval|waiting)$/],
			["retrying", [{ at: 0, busy: true, retry: "the model did not answer" }], /^(agent · retrying|retrying)$/],
			["failing", [{ at: 0, busy: false, failure: "max_turns: the run reached its limit of turns" }], /^(agent · stopped.*|failing)$/],
		];
		const seen = {};
		for (const [name, script, want] of states) {
			await ev(`window.__mock.streamRun("ops", ${JSON.stringify(script)})`); await wait(800);
			const a = await t22agent();
			seen[name] = a;
			check(`Task 22: at 720 x 460 with the Inspector selected the agent state '${name}' is on the header (never folded, inside the header, unclipped)`,
				a.dock === "inspector" && !a.off && a.shown && a.inside && !a.clipped && want.test(a.text) && !a.overflowList.includes("chip-agent"), JSON.stringify(a));
		}
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working" }])`); await wait(500);
		await ev(`window.__mock.dropStream("ops", "transient", 2500)`); await wait(500);
		const down = await t22agent();
		check("Task 22: at 720 x 460 with the Inspector selected an unknown agent (stream reconnecting) is on the header",
			!down.off && down.shown && down.inside && !down.clipped && /^(agent · unknown|unknown)$/.test(down.text), JSON.stringify(down));
		await wait(3500);
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(500);
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
});
await t3section("Task 22: on a short window the one-line activity strip discloses the tool rows and the last saved line by keyboard", async () => {
	t22log("activity detail");
	await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 460, deviceScaleFactor: 1, mobile: false });
	try {
		await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 3000); await t9ops();
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Reading the backups…", tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "pending" }] }])`); await wait(900);
		const vis = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || !e.getClientRects().length) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top >= -0.5 && r.bottom <= innerHeight + 0.5; })()`;
		const st = async () => ({ exp: await ev(`document.querySelector("#act-toggle")?.getAttribute("aria-expanded") ?? null`), tools: await ev(vis("#act-tools .act-tool")), saved: await ev(vis("#act-saved")),
			btn: await ev(`(() => { const b = document.querySelector("#act-toggle"); return !!b && b.tagName === "BUTTON" && b.getClientRects().length > 0 && b.getAttribute("aria-controls") === "act-detail"; })()`),
			focus: await ev(`document.activeElement?.id ?? null`), stripH: await ev(`Math.round(document.querySelector("#activity").getBoundingClientRect().height)`), trH: await ev(`document.querySelector("#transcript").clientHeight`) });
		const closed = await st();
		// Reach the button with a real Tab key press from the tab stop before it in document order (final review 2, T11, Task 22
		// Minor 6: .focus() proved a proxy, not keyboard reach), then Enter.
		// (the stop before it: the nearest earlier element in document order that really takes the focus, e.g. the transcript's last
		// disclosure summary; candidates that refuse the focus are skipped)
		const prevStop = await ev(`(() => { const b = document.querySelector("#act-toggle"); const all = [...document.querySelectorAll('a[href], button, input, textarea, select, summary, [tabindex]')].filter((e) => e.tabIndex >= 0 && !e.disabled && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden");
			const i = all.indexOf(b); for (let k = i - 1; k >= 0 && k >= i - 12; k--) { all[k].focus(); if (document.activeElement === all[k]) return all[k].id || all[k].className || all[k].tagName; } return null; })()`);
		await key("Tab");
		const focusedBy = await ev(`document.activeElement?.id ?? null`);
		await key("Enter"); await wait(300);
		const open = await st();
		await key("Escape"); await wait(200);
		const shut = await st();
		check("Task 22: at 720 x 460 the strip is one line with a 'detail' button (aria-expanded false, aria-controls act-detail); the tool rows are not shown",
			closed.btn && closed.exp === "false" && !closed.tools && closed.stripH <= 30, JSON.stringify(closed));
		check("Task 22: Tab from the stop before it reaches the button, and Enter opens the detail: the tool rows and the last saved line are on screen; the strip's row keeps its height and the transcript does not move",
			prevStop !== null && focusedBy === "act-toggle" && open.exp === "true" && open.tools && open.saved && open.stripH === closed.stripH && open.trH === closed.trH, JSON.stringify({ prevStop, focusedBy, open, closed }));
		check("Task 22: Esc closes the detail and the focus stays on the button", shut.exp === "false" && !shut.tools && shut.focus === "act-toggle", JSON.stringify(shut));
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(600);
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	// A taller window shows the detail always: the button is not displayed (no tab stop).
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	const tall = await ev(`({ btn: document.querySelector("#act-toggle")?.getClientRects().length ?? -1, saved: document.querySelector("#act-saved")?.getClientRects().length ?? 0 })`);
	check("Task 22: at 1440 x 900 the detail always shows and the button takes no room and no tab stop", tall.btn === 0 && tall.saved > 0, JSON.stringify(tall));
});
/** The send line: its text, whether its first `n` characters are drawn inside its box (not under the ellipsis), and what has the focus.
 *  (12: the outcome's opening words, "Not found: i", "Check failed", "Still queued". At the default 480 px dock the bar leaves the
 *  line about 160 px beside Check, Retry and Send, some 20 characters; the whole text is its title and Check's description.) */
const t22lead = (n = 12) => ev(`(() => { const l = document.querySelector("#send-line"); if (!l || l.hidden || !l.firstChild) return { text: null };
	const k = Math.min(${n}, l.firstChild.length), rg = document.createRange(); rg.setStart(l.firstChild, 0); rg.setEnd(l.firstChild, k);
	const a = rg.getBoundingClientRect(), b = l.getBoundingClientRect();
	return { text: l.textContent, title: l.title, leadShown: a.width > 0 && a.right <= b.right + 0.5 && a.left >= b.left - 0.5, lead: [Math.round(a.left), Math.round(a.right)], box: [Math.round(b.left), Math.round(b.right)], focus: document.activeElement?.id ?? null,
		describes: document.querySelector("#send-check").getAttribute("aria-describedby") }; })()`);
await t3section("Task 22: a Check result leads the send line, visible, with Check keeping the focus (unknown, a failed Check, queued)", async () => {
	t22log("check results");
	await t11page();
	// unknown → Check (by keyboard) → not found
	await ev(`window.__mock.sendMode("network")`); await t11type("t22 unknown then check"); await t11submit(); await wait(900);
	await ev(`window.__mock.sendMode("ok")`);
	const u0 = await t22lead();
	await ev(`(document.querySelector("#send-check").focus(), true)`); await key("Enter"); await wait(1000);
	const u1 = await t22lead();
	check("Task 22: unknown → Check: 'Not found: …' leads the line, its start drawn (not under the ellipsis), Check still focused and described by the line",
		u0.text === "Delivery unknown · check status" && /^Not found: it has not arrived/.test(u1.text ?? "") && u1.leadShown && u1.focus === "send-check" && u1.describes === "send-line" && u1.title === u1.text, JSON.stringify({ u0, u1 }));
	// a Check whose request read fails (transport failure)
	await ev(`window.__mock.failGet("/api/conversations/ops/requests", 502)`);
	await ev(`(document.querySelector("#send-check").focus(), true)`); await key("Enter"); await wait(1000);
	const f1 = await t22lead();
	await ev(`window.__mock.failGet("/api/conversations/ops/requests", 0)`);
	// (5d, pre-005: a FAILED Check no longer leads: the outcome does, and the raw error follows it)
	check("Task 22: a failed Check: the line reads 'Delivery unknown · check status · Check failed: …' (replacing the earlier words), its start visible, Check still focused",
		/^Delivery unknown · check status · Check failed: /.test(f1.text ?? "") && !/Not found/.test(f1.text ?? "") && f1.leadShown && f1.focus === "send-check", JSON.stringify(f1));
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200); await clearComposer();
	// queued → Check → still queued
	await ev(`window.__mock.sendMode("queued")`); await t11type("t22 queued then check"); await t11submit(); await wait(900);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-check").focus(), true)`); await key("Enter"); await wait(1000);
	const q1 = await t22lead();
	check("Task 22: queued → Check: 'Still queued by agent · awaiting placement' leads the line, visible, Check still focused",
		q1.text === "Still queued by agent · awaiting placement" && q1.leadShown && q1.focus === "send-check", JSON.stringify(q1));
	await ev(`window.__mock.placeQueued("ops")`); await wait(1200); await clearComposer();
});
await t3section("Task 22: the review's wording for the five send states, and Check's title", async () => {
	t22log("wording");
	await t11page();
	const line = async () => (await t11()).line;
	await ev(`window.__mock.sendMode("slow")`); await t11type("t22 words a"); await t11submit(); await wait(500);
	const sending = await line(); await wait(3500);
	const added = await line();
	await ev(`window.__mock.sendMode("queued")`); await t11type("t22 words b"); await t11submit(); await wait(900);
	const queued = await line();
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	const withdrawn = await line();
	await ev(`(document.querySelector("#send-again").click(), true)`); await clearComposer();
	await ev(`window.__mock.sendMode("network")`); await t11type("t22 words c"); await t11submit(); await wait(900);
	const unknown = await line();
	await ev(`window.__mock.sendMode("ok")`); await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200);
	const title = await ev(`document.querySelector("#send-check").title`);
	check("Task 22: the send line reads 'Sending…', 'Added to conversation', 'Queued by agent · awaiting placement', 'Withdrawn before delivery · draft kept', 'Delivery unknown · check status'",
		sending === "Sending…" && added === "Added to conversation" && queued === "Queued by agent · awaiting placement" && withdrawn === "Withdrawn before delivery · draft kept" && unknown === "Delivery unknown · check status",
		JSON.stringify({ sending, added, queued, withdrawn, unknown }));
	check("Task 22: Check's title says it reads this send's own request record", /this send's own request record/.test(title ?? ""), title);
	await clearComposer();
});
await t3section("Task 22: the field clears at Send; the submitted text is kept apart and Retry resends exactly it with the same id", async () => {
	t22log("submitted text");
	await t11page();
	await ev(`window.__mock.sendMode("network")`); await t11type("t22 the submitted words"); await t11submit(); await wait(900);
	await ev(`window.__mock.sendMode("ok")`);
	const a = await t11();
	// The next draft, typed while the send is unknown; the stored pending send is what Retry must send.
	await t11type("t22 a next draft, not sent yet"); await wait(500);
	const stored = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending ?? null`);
	const n0 = await ev(`window.__mock.sendLog.length`);
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200);
	const last = await ev(`window.__mock.sendLog.at(-1)`), n1 = await ev(`window.__mock.sendLog.length`), b = await t11();
	check("Task 22: at Send the field is empty and the submitted text shows read-only above it (state 'unknown')",
		a.value === "" && a.sent === "t22 the submitted words" && a.sentState === "unknown" && (await ev(`document.querySelector("#sent-text").readOnly`)) === true, JSON.stringify(a));
	check("Task 22: Retry's body is exactly the stored submitted text with the same request id; the next draft is not in it and stays in the field",
		n1 === n0 + 1 && stored?.text === "t22 the submitted words" && last?.text === stored.text && last?.request_id === stored.request_id && !/next draft/.test(last?.text ?? "")
		&& b.send === "accepted" && b.value === "t22 a next draft, not sent yet" && b.sent === null, JSON.stringify({ stored, last, b }));
	// Hypothesis 4: a queued send, a next draft that starts with the same words, then the placement: the next draft is untouched,
	// and its own Send carries only the next draft.
	await clearComposer();
	await ev(`window.__mock.sendMode("queued")`); await t11type("restart nginx on web-01"); await t11submit(); await wait(900);
	await ev(`window.__mock.sendMode("ok")`);
	// (the field is SET to the next draft, as an owner who selected all and retyped it: a next draft that starts with the sent words)
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "restart nginx on web-01 and then web-02"; p.dispatchEvent(new Event("input")); return true; })()`); await wait(300);
	await ev(`window.__mock.placeQueued("ops")`); await wait(1200);
	const h4 = await t11();
	await t11submit(); await wait(1000);
	const h4sent = await ev(`window.__mock.sendLog.at(-1)?.text ?? null`);
	check("Task 22 (hypothesis 4): a next draft typed while a send is queued is left whole when the send is placed, and its Send carries only itself",
		h4.send === "accepted" && h4.value === "restart nginx on web-01 and then web-02" && h4sent === "restart nginx on web-01 and then web-02", JSON.stringify({ h4, h4sent }));
	await clearComposer();
});
await t3section("Task 22: a withdrawn send offers 'Restore to draft' (Task 24's name for Send again), which fills the field on click only; Send then makes a NEW request id", async () => {
	t22log("send again");
	await t11page();
	await ev(`window.__mock.sendMode("queued")`); await t11type("t22 withdrawn then again"); await t11submit(); await wait(900);
	await ev(`window.__mock.sendMode("ok")`);
	const id1 = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	const w = await t11();
	// A reload keeps the withdrawn message and its Send again. (The mock's send log restarts with the page.)
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500); await t9ops();
	const w2 = await t11(), n0 = await ev(`window.__mock.sendLog.length`);
	await ev(`(document.querySelector("#send-again").focus(), true)`); await key("Enter"); await wait(400);
	const g = await t11(), n1 = await ev(`window.__mock.sendLog.length`), focus = await ev(`document.activeElement?.id ?? null`);
	await t11submit(); await wait(1200);
	const last = await ev(`window.__mock.sendLog.at(-1)`), done = await t11();
	check("Task 22: a withdrawn send is kept read-only ('withdrawn') with Restore to draft, also after a reload; the field stays empty until the click",
		w.send === "withdrawn" && w.sent === "t22 withdrawn then again" && w.again && w.value === "" && w2.send === "withdrawn" && w2.sent === "t22 withdrawn then again" && w2.again, JSON.stringify({ w, w2 }));
	check("Task 22: Restore to draft puts the text in the field (nothing is sent by the click; the focus goes to the field), and Send then posts it with a NEW request id",
		g.value === "t22 withdrawn then again" && g.sent === null && !g.again && n1 === n0 && focus === "prompt"
		&& last?.text === "t22 withdrawn then again" && typeof id1 === "string" && typeof last?.request_id === "string" && last.request_id !== id1 && done.send === "accepted", JSON.stringify({ g, id1, last, done }));
	await clearComposer();
});
await t3section("Task 22: the review strip's '→ open' keeps the keyboard focus across its rebuilds, or hands it to the strip with the reason", async () => {
	t22log("strip focus");
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&running=0`, 3000);
	const read = () => ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`);
	const where = () => ev(`({ id: document.activeElement?.id || null, open: document.activeElement?.classList?.contains("rs-open") ?? false, strip: document.querySelector("#review-strip").textContent })`);
	await ev(`(window.__t22a = JSON.parse(JSON.stringify(window.__mock.misc.approvals.pending)), true)`);
	await read(); await wait(200);
	await ev(`(document.querySelector("#review-strip .rs-open").focus(), true)`);
	const f0 = await where();
	await ev(`(window.__mock.misc.approvals.pending[0].summary = "t22 a changed summary", true)`); await read(); await wait(200);
	const f1 = await where();
	await ev(`(window.__mock.misc.approvals.pending.push({ ...window.__mock.misc.approvals.pending[0], id: "p-t22secondplan00", summary: "t22 a second proposal" }), true)`); await read(); await wait(200);
	const f2 = await where();
	await ev(`window.__mock.failApprovals(true)`); await read(); await wait(200);
	const f3 = await where();
	await ev(`(window.__mock.failApprovals(false), window.__mock.misc.approvals.pending = [], true)`); await read(); await wait(200);
	const f4 = await where();
	await ev(`(window.__mock.misc.approvals.pending = window.__t22a, true)`); await read(); await wait(200);
	const f5 = await where();
	check("Task 22: '→ open' keeps the focus when the first summary changes, when a second proposal arrives and after a failed list read",
		f0.open && f1.open && /t22 a changed summary/.test(f1.strip) && f2.open && /2 reviews waiting/.test(f2.strip) && f3.open && /not read since/.test(f3.strip), JSON.stringify({ f0, f1, f2, f3 }));
	check("Task 22: when every review has left the list the focus moves to the strip (tabindex -1) and the strip says why; a new review gives it back to '→ open'",
		f4.id === "review-strip" && /no reviews waiting: the review that was here has left the list/.test(f4.strip) && (await ev(`document.querySelector("#review-strip").tabIndex`)) === -1 && f5.open,
		JSON.stringify({ f4, f5 }));
});
await t3section("Task 22 (hypothesis 5): after a review-strip change at 720 x 460 the first transcript line is wholly visible at the top", async () => {
	t22log("first line");
	await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 460, deviceScaleFactor: 1, mobile: false });
	try {
		await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&running=0`, 3000); await t9ops(); await wait(800);
		const look = () => ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = 0; const first = [...t.children].find((c) => c.matches("[data-id]") && c.getClientRects().length);
			const s = document.querySelector("#review-strip").getBoundingClientRect(), tr = t.getBoundingClientRect(), f = first?.getBoundingClientRect();
			// (its first line: the entry's first text line, measured with a range over its first characters)
			const tw = first ? document.createTreeWalker(first, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) }) : null;
			const n = tw?.nextNode(); let line = null; if (n) { const rg = document.createRange(); rg.setStart(n, 0); rg.setEnd(n, Math.min(1, n.length)); line = rg.getBoundingClientRect(); }
			return { has: !!first, stripB: s.bottom, trT: tr.top, firstT: f?.top ?? null, lineT: line?.top ?? null, lineB: line?.bottom ?? null, trB: tr.bottom }; })()`);
		const before = await look();
		await ev(`(window.__t22h = JSON.parse(JSON.stringify(window.__mock.misc.approvals.pending)), window.__mock.misc.approvals.pending.push({ ...window.__mock.misc.approvals.pending[0], id: "p-t22hypothesis5", summary: "t22 a much longer summary for the strip so that it would wrap if it could wrap at all on a narrow dock" }), true)`);
		await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(400);
		const after = await look();
		await ev(`(window.__mock.misc.approvals.pending = [], true)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(400);
		const empty = await look();
		await ev(`(window.__mock.misc.approvals.pending = window.__t22h, true)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(200);
		const ok = (x) => x.has && x.lineT !== null && x.lineT >= x.stripB - 0.5 && x.lineT >= x.trT - 0.5 && x.lineB <= x.trB + 0.5;
		check("Task 22 (hypothesis 5): at 720 x 460, scrolled to the top, the first transcript line lies wholly below the review strip, before and after the strip changes (two waiting, none)",
			ok(before) && ok(after) && ok(empty), JSON.stringify({ before, after, empty }));
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
});
await t3section("Task 22 (Task 19 carry): a source never read is named in the tray, also beside a failed one; the header says 'reviews · …' until the first list read", async () => {
	t22log("not read yet");
	// The first list read is held 8 s; meanwhile the windows-only job runs and its read fails (both seams from the page's start).
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&running=0&apprdelay=8000&delegfail=1`, 1200);
	const first = { btn: await ev(`document.querySelector("#reviews-btn")?.textContent ?? null`), box: await ev(`document.querySelector("#approvals")?.textContent ?? ""`), strip: await ev(`document.querySelector("#review-strip")?.textContent ?? ""`) };
	await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(300);
	const early = { btn: await ev(`document.querySelector("#reviews-btn")?.textContent ?? null`), box: await ev(`document.querySelector("#approvals")?.textContent ?? ""`) };
	const later = await t22until(async () => { const b = await ev(`document.querySelector("#reviews-btn")?.textContent ?? ""`); return /^reviews · \d+$/.test(b) ? { btn: b, box: await ev(`document.querySelector("#approvals")?.textContent ?? ""`) } : null; }, 12000);
	await ev(`(window.__mock.failGet("/api/delegations", 0), window.__mock.delayGet("/api/approvals", 0), true)`);
	check("Task 22: before any read answers, the header says 'reviews · …' (never 0), the tray 'Not read yet: approvals, delegations' and the strip claims nothing",
		first.btn === "reviews · …" && /Not read yet: approvals, delegations/.test(first.box) && !/no reviews waiting/.test(first.strip), JSON.stringify(first));
	check("Task 22: with the list still unread and the windows read failed, the tray names 'Not read yet: approvals' beside 'Could not read delegations'",
		early.btn === "reviews · …" && /Not read yet: approvals(?!,)/.test(early.box) && /Could not read delegations/.test(early.box) && !/Nothing waits/.test(early.box), JSON.stringify(early));
	check("Task 22: once the list read answers the header shows the count and 'Not read yet' goes", !!later && !/Not read yet/.test(later.box), JSON.stringify(later));
});

// ---- Task 22 fix round 1 (ruling T22-K): a kept message is never dropped implicitly ----------------------------------------------
await t3section("Task 22 fix round 1 (T22-K): a kept message blocks Send with a visible reason; Edit, Discard; Enter on the submitted line sends nothing", async () => {
	t22log("kept message (T22-K)");
	await t11page();
	const lineBox = () => ev(`(() => { const l = document.querySelector("#send-line"); return { text: l.hidden ? null : l.textContent, shown: l.getClientRects().length > 0, cutX: l.scrollWidth > l.clientWidth + 1, cutY: l.scrollHeight > l.clientHeight + 1 }; })()`);
	const editState = () => ev(`(() => { const b = document.querySelector("#sent-edit"), id = b?.getAttribute("aria-describedby"); return { shown: !!b && b.getClientRects().length > 0, off: b?.getAttribute("aria-disabled") === "true" || b?.disabled === true, why: id ? (document.getElementById(id)?.textContent ?? "") : "" }; })()`);
	const sends = () => ev(`window.__mock.sendLog.length`);
	// A withdrawn send, then a new draft typed beside it.
	await ev(`window.__mock.sendMode("queued")`); await t11type("t22k the kept words"); await t11submit(); await wait(900);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	await t11type("t22k a new draft"); await wait(400);
	const n0 = await sends();
	const a = { ...(await t11()), dis: await ev(`document.querySelector("#send").disabled`), lb: await lineBox() };
	await t11submit(); await wait(600);
	await ev(`(document.querySelector("#prompt").focus(), true)`); await key("Enter"); await wait(600);
	const n1 = await sends(), a2 = await t11();
	check("T22-K: typing a new draft while a message is kept: Send is off and the line names the two ways out, 'Clear the field, or discard the kept one' (final review 2, A3), in visible uncut text",
		a.send === "withdrawn" && a.sent === "t22k the kept words" && a.sentState === "withdrawn" && a.dis === true && a.lb.text === "Clear the field, or discard the kept one" && a.lb.shown && !a.lb.cutX && !a.lb.cutY, JSON.stringify(a));
	check("T22-K: submitting the form or Enter in the field sends nothing and keeps the kept message", n1 === n0 && a2.sent === "t22k the kept words" && a2.value === "t22k a new draft", JSON.stringify({ n0, n1, a2 }));
	// Edit is off while the field holds text, and says why; a click changes nothing.
	const e0 = await editState();
	await ev(`(document.querySelector("#sent-edit").click(), true)`); await wait(300);
	const e1 = await t11();
	check("T22-K: Edit is off while the draft holds text, its description says why, and a click changes nothing",
		e0.shown && e0.off && /draft holds text/.test(e0.why) && e1.value === "t22k a new draft" && e1.sent === "t22k the kept words", JSON.stringify({ e0, e1 }));
	// Enter on the read-only submitted line never sends.
	await ev(`(document.querySelector("#sent-text").focus(), true)`); await key("Enter"); await wait(800);
	const n2 = await sends(), en = await t11();
	check("T22-K: Enter on the read-only submitted line sends nothing (the mock records no request) and keeps the kept message", n2 === n0 && en.sent === "t22k the kept words", JSON.stringify({ n0, n2, en }));
	// The kept message (and the draft beside it) survive a reload.
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500); await t9ops();
	const r = await t11();
	check("T22-K: the kept message survives a reload (still kept, Send still off), and so does the next draft",
		r.send === "withdrawn" && r.sent === "t22k the kept words" && r.value === "t22k a new draft" && (await ev(`document.querySelector("#send").disabled`)) === true, JSON.stringify(r));
	// Discard: gone, with the notice; nothing sent.
	const n3 = await sends();
	await ev(`(document.querySelector("#sent-discard").focus(), true)`); await key("Enter"); await wait(400);
	const d = { ...(await t11()), n: await sends(), dis: await ev(`document.querySelector("#send").disabled`), stored: await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.kept ?? null`) };
	check("T22-K: Discard removes the kept message (also from storage), the line says 'Kept message discarded', nothing is sent, and Send is on again for the draft",
		d.sent === null && d.line === "Kept message discarded" && d.n === n3 && d.stored === null && d.dis === false && d.value === "t22k a new draft", JSON.stringify(d));
	await clearComposer(); await wait(600); // (the clear's own 300 ms save lands first, so it cannot overwrite the seeded draft)
	// Edit with an empty field: a stored kept message with a guest chip comes back into the field, chip included.
	const u = (await t16rows()).find((x) => x.name === "web-01")?.uuid ?? null;
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: Date.now(), kept: { text: 'About: "web-01" (uuid ${u})\\nreboot it tonight', ctx: [{ uuid: ${JSON.stringify(u)}, name: "web-01" }], why: "withdrawn" } } })), true)`);
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500); await t9ops();
	const k0 = { ...(await t11()), edit: await editState() };
	await ev(`(document.querySelector("#sent-edit").focus(), true)`); await key("Enter"); await wait(400);
	const k1 = { ...(await t11()), chips: await ctxChips(), uuid: await ev(`document.querySelector("#composer-ctx .ctx-chip")?.dataset.uuid ?? null`), dis: await ev(`document.querySelector("#send").disabled`), focus: await ev(`document.activeElement?.id ?? null`) };
	check("T22-K: Edit with an empty field restores the kept text and its chip into the field, ends the kept state (Send on), sends nothing",
		typeof u === "string" && k0.sent === "reboot it tonight" && !k0.edit.off && k1.value === "reboot it tonight" && k1.chips.join() === "web-01" && k1.uuid === u && k1.sent === null && k1.dis === false && k1.focus === "prompt",
		JSON.stringify({ u, k0, k1 }));
	await clearComposer();
});

// ---- PRE-005 BEGIN: the fix wave before Codex review 005 (brief fix-pre005-brief.md, 2026-12-18) ------------------------------
// Faults the 005 evidence capture exposed (review/005-build/evidence.md, Observations 1-9): a header popover cut off at 200 %
// (P5-A), failed authority chips folded away at 200 % behind a +N label that names only the worst kind (P5-B), "Send again"
// merging a kept message into a typed draft (P5-C), the 21-guest cap not naming the guest left out (P5-D), the lock chip cut at
// 1440 (5a), "reviews · ?" beside "<name> · unknown" (P5-E), the window chip hidden while its source has not answered (P5-F), a
// failed Check leading with the raw error (5d) and Send without a description when a removed chip disables it (5e).
// The 200 % stand-in is the device-metrics override of 720 x 460 CSS px at deviceScaleFactor 2, as in PRE-004. Log lines carry
// the time, so a stall shows; every wait is bounded.
const p5log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] p5: ${m}`);
const P5_NARROW = { width: 720, height: 460, deviceScaleFactor: 2, mobile: false };
const P5_WIDE = { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false };
/** Fail the lock, delegations and approvals reads (or clear the failures) and re-read them all, awaited. */
const p5fail = async (on) => {
	await ev(`(window.__mock.failGet("/api/view/lock", ${on ? 502 : 0}), window.__mock.failGet("/api/delegations", ${on ? 502 : 0}), window.__mock.failApprovals(${on ? "true" : "false"}), true)`);
	await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(600);
};
/** The header's authority chips and the agent chip as drawn: text, folded, on show, inside the header and the window, cut; the
 *  +N button's text and spoken name; the folded chips with their kind (the +N rule's kinds); the page's sideways overflow.
 *  `clip` (pre-005 fix round 1): the first ancestor that clips its overflow (overflow not visible: #status-tags is overflow
 *  hidden) whose box the chip does not lie wholly inside, as "id:left-right", else null. The header's box and the chip's own
 *  scrollWidth could not see this: a chip pushed past the row's edge is drawn nowhere yet lies inside the header. */
const p5chips = () => ev(`(() => { const hb = document.querySelector("header.top").getBoundingClientRect();
	const one = (id) => { const c = document.getElementById(id); if (!c) return null; const r = c.getBoundingClientRect(), t = c.querySelector(".chip-t") ?? c;
		return { text: c.textContent, title: c.title, off: c.classList.contains("chip-off"), hidden: c.hidden, shown: c.getClientRects().length > 0 && r.width > 0,
			inside: r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.top >= hb.top - 0.5 && r.bottom <= hb.bottom + 0.5, cut: t.scrollWidth > t.clientWidth + 1 || c.scrollWidth > c.clientWidth + 1,
			clip: (() => { for (let a = c.parentElement; a; a = a.parentElement) { const cs = getComputedStyle(a); if (cs.overflowX === "visible" && cs.overflowY === "visible") continue; const q = a.getBoundingClientRect();
				if (r.left < q.left - 0.5 || r.right > q.right + 0.5 || r.top < q.top - 0.5 || r.bottom > q.bottom + 0.5) return (a.id || a.className || a.tagName) + ":" + Math.round(q.left) + "-" + Math.round(q.right); } return null; })() }; };
	const kind = (c) => c.classList.contains("bad") ? "alert" : c.classList.contains("warn") ? "warning" : c.classList.contains("live") || (c.id === "chip-window" && /· \\d+$/.test(c.textContent)) ? "active" : "plain";
	const more = document.querySelector("#chip-more");
	return { lock: one("chip-lock"), window: one("chip-window"), reviews: one("reviews-btn"), agent: one("chip-agent"),
		more: more.hidden ? null : { text: more.textContent, label: more.getAttribute("aria-label") },
		off: [...document.querySelectorAll(".top .chip-off")].map((c) => ({ id: c.id || "extra", kind: kind(c) })), sw: document.scrollingElement.scrollWidth, iw: innerWidth }; })()`);
/** The +N label the rule expects for the folded chips `off`: "+N", then each kind that is not plain status, worst first, with
 *  its glyph and count ("+6 · ✕ 1 alert · ▲ 2 warnings"); the spoken name "6 more status chips, 1 alert, 2 warnings". */
const p5moreWant = (off) => {
	const kinds = [["alert", "✕", "alerts"], ["warning", "▲", "warnings"], ["active", "●", "active"]].map(([k, g, pl]) => { const n = off.filter((o) => o.kind === k).length; return n ? { g, w: `${n} ${n > 1 ? pl : k}` } : null; }).filter(Boolean);
	return { text: [`+${off.length}`, ...kinds.map((x) => `${x.g} ${x.w}`)].join(" · "), label: `${off.length} more status chip${off.length === 1 ? "" : "s"}${kinds.map((x) => `, ${x.w}`).join("")}` };
};
/** One header popover's box against the window (page scrolled to the top): no part off-screen, at most the window less 16 px
 *  wide, its left edge at 8 px or more. null when it is not on show. */
const p5box = (id) => ev(`(() => { const e = document.getElementById(${JSON.stringify(id)}); if (!e || e.hidden || !e.getClientRects().length) return null;
	const r = e.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = innerHeight;
	return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width), vw, vh,
		ok: r.left >= 7.5 && r.right <= vw + 0.5 && r.width <= vw - 16 + 0.5 && r.top >= -0.5 && r.bottom <= vh + 0.5 }; })()`);
/** Open the header popover `panel` through its control `btn` (a folded chip: through its +N entry), measure it, close it (Esc). */
async function p5open(btn, panel) {
	await ev(`(scrollTo(0, 0), document.scrollingElement.scrollTop = 0, true)`);
	const how = await ev(`(() => { const b = document.getElementById(${JSON.stringify(btn)}); if (!b) return "missing";
		if (b.getClientRects().length && !b.classList.contains("chip-off")) { b.click(); return "direct"; }
		const m = document.querySelector("#chip-more"); if (!m || m.hidden) return "not on show";
		m.click(); const it = document.querySelector('#chip-overflow .ov-item[data-for="${btn}"]'); if (!it) return "not listed"; it.click(); return "via +N"; })()`);
	await wait(250);
	const box = await p5box(panel);
	await key("Escape"); await wait(150);
	return { how, ...(box ?? { box: null }) };
}
/** Every header popover at the current size and state. */
async function p5popovers() {
	const out = {};
	for (const [btn, panel] of [["more-btn", "more-menu"], ["runtime-btn", "evidence"], ["reviews-btn", "reviews-tray"], ["chip-window", "window-detail"], ["chip-more", "chip-overflow"], ["account-btn", "account-menu"]]) out[panel] = await p5open(btn, panel);
	return out;
}

await t3section("pre-005 P5-A: every header popover lies inside the window at 720 x 460 and 1440 x 920 (good and failed reads)", async () => {
	const res = {};
	try {
		for (const [name, size] of [["720", P5_NARROW], ["1440", P5_WIDE]]) {
			p5log(`popovers ${name}`);
			await send("Emulation.setDeviceMetricsOverride", size);
			await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent`, 4000);
			res[`${name} good`] = await p5popovers();
			await p5fail(true);
			res[`${name} failed`] = await p5popovers();
			await p5fail(false);
		}
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	for (const [k, v] of Object.entries(res)) {
		const bad = Object.entries(v).filter(([p, b]) => !(b.ok || (p === "chip-overflow" && b.how === "not on show") || (p === "window-detail" && b.how === "not on show" && /good/.test(k))));
		check(`pre-005 P5-A: at ${k} every header popover (More, evidence, reviews tray, window detail, +N list, account) opens wholly inside the window, left edge at 8 px or more, at most the window less 16 px wide`,
			bad.length === 0 && v["reviews-tray"].ok === true, JSON.stringify(bad.length ? Object.fromEntries(bad) : Object.fromEntries(Object.entries(v).map(([p, b]) => [p, [b.how, b.l, b.r, b.b]]))));
	}
});

await t3section("pre-005 P5-A: at 720 x 460 the reviews tray opened from the dock's review strip (the page scrolled to the dock) opens inside the window", async () => {
	p5log("tray from the strip");
	let r = null;
	try {
		await send("Emulation.setDeviceMetricsOverride", P5_NARROW);
		await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 4000);
		await ev(`(document.querySelector("#review-strip").scrollIntoView({ block: "start" }), true)`); await wait(300);
		await ev(`(document.querySelector("#review-strip .rs-open")?.click(), true)`); await wait(300);
		r = { ...(await p5box("reviews-tray")), scrollY: await ev(`Math.round(scrollY)`) };
		await key("Escape"); await wait(150);
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	check("pre-005 P5-A: the tray opened by the strip's '→ open' with the header a window or more above lies wholly inside the window (not opened out of sight)",
		!!r && r.scrollY > 460 && r.ok === true, JSON.stringify(r));
});
await t3section("pre-005 P5-B, 5a, P5-E: a failed lock, window or reviews read is never folded, never cut, and says '<name> · unknown'; +N counts what it hides by kind", async () => {
	let narrow = null, wide = null, mixed = null;
	try {
		p5log("unknown chips 720");
		await send("Emulation.setDeviceMetricsOverride", P5_NARROW);
		await go(`file://${MOCK}#theme=atlas&tab=environment&dock=inspector`, 4000);
		await p5fail(true);
		narrow = await p5chips();
		p5log("unknown chips 1440");
		await send("Emulation.setDeviceMetricsOverride", P5_WIDE); await wait(600);
		wide = await p5chips();
		await p5fail(false);
		// Mixed kinds folded at once (a narrower window still: everything that may fold has folded): an alert (Watch), a warning
		// (reviews waiting) and active chips (the held lock, the open window).
		p5log("mixed +N 560");
		await send("Emulation.setDeviceMetricsOverride", { width: 560, height: 460, deviceScaleFactor: 2, mobile: false });
		await ev(`(window.__mock.misc.lock = { held: true, info: { holder: "broker-plan:p-c005demo vm_clean_reboot web-02" } }, true)`);
		await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(800);
		mixed = await p5chips();
		await ev(`(window.__mock.misc.lock = { held: false }, true)`);
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	const whole = (c, text) => !!c && c.text === text && !c.off && !c.hidden && c.shown && c.inside && !c.cut && !c.clip;
	check("pre-005 P5-B: at 720 x 460 with every authority read failed, 'lock · unknown', 'window · unknown' and 'reviews · unknown' are on the header (never folded, inside it and every clipping ancestor, uncut), the agent chip too, and the page does not scroll sideways",
		whole(narrow?.lock, "lock · unknown") && whole(narrow?.window, "window · unknown") && whole(narrow?.reviews, "reviews · unknown") && !!narrow.agent && !narrow.agent.off && narrow.agent.shown && narrow.sw <= narrow.iw, JSON.stringify(narrow));
	const w720 = narrow?.more ? p5moreWant(narrow.off) : null;
	check("pre-005 P5-B: at 720 x 460 the +N button's text and spoken name count what it hides by kind (here an alert among plain status)",
		!!narrow?.more && narrow.more.text === w720.text && narrow.more.label === w720.label, JSON.stringify({ more: narrow?.more, off: narrow?.off, want: w720 }));
	// (and ruling FR-A3 still holds for the Watch problem: the wider unknown chips must not push it under +N at 1440; runtime.js's
	// back pass brings it back once the agent chip's state word alone has made the room)
	check("pre-005 5a, P5-E: at 1440 x 920 the failed chips show their whole text ('lock · unknown' uncut, 'window · unknown', 'reviews · unknown'), none folded, and the Watch problem stays on show (FR-A3)",
		whole(wide?.lock, "lock · unknown") && whole(wide?.window, "window · unknown") && whole(wide?.reviews, "reviews · unknown") && !wide.off.some((o) => o.id === "watch-tag"), JSON.stringify(wide));
	const wm = mixed?.more ? p5moreWant(mixed.off) : null, kinds = new Set((mixed?.off ?? []).map((o) => o.kind).filter((k) => k !== "plain"));
	check("pre-005 P5-B: with an alert, a warning and active chips folded at once, +N names each kind with its count (never only the worst), in its text and spoken name",
		kinds.size >= 2 && !!mixed.more && mixed.more.text === wm.text && mixed.more.label === wm.label, JSON.stringify({ more: mixed?.more, off: mixed?.off, want: wm }));
});

await t3section("pre-005 P5-F: a chip whose source has not answered says '<name> · …' (window included), whatever order the reads run in; never folded", async () => {
	const res = {};
	try {
		for (const [name, size] of [["1440", P5_WIDE], ["720", P5_NARROW]]) {
			p5log(`reading ${name}`);
			await send("Emulation.setDeviceMetricsOverride", size);
			// (the approvals read is held 60 s from the page's start; the windows are read after it, or by the 30 s windows job)
			await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&apprdelay=60000`, 3000);
			const c = await p5chips();
			await ev(`(document.querySelector("#chip-window")?.click(), true)`); await wait(200);
			const detail = await ev(`(() => { const d = document.querySelector("#window-detail"); return d && !d.hidden ? d.textContent : null; })()`);
			await key("Escape"); await wait(150);
			res[name] = { window: c.window, reviews: c.reviews, detail };
			await ev(`(window.__mock.delayGet("/api/approvals", 0), true)`);
		}
		await ev(`window.__mock.reviewsRead({}).then(() => true)`); await wait(500);
		res.after = (await p5chips()).window;
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	const reading = (x) => !!x?.window && x.window.text === "window · …" && !x.window.hidden && !x.window.off && x.window.shown && !x.window.cut && !x.window.clip && /not been read yet/.test(x.window.title)
		&& x.reviews?.text === "reviews · …" && !x.reviews.off && x.reviews.shown && !x.reviews.clip && /not been read yet/.test(x.detail ?? "") && !/no delegated window open/.test(x.detail ?? "");
	check("pre-005 P5-F: while the approvals read hangs (windows not read yet) the window chip says 'window · …' (title: not read yet; its detail says so, never 'no delegated window open'), at 1440 and at 720, not folded",
		reading(res["1440"]) && reading(res["720"]) && res.after?.text === "window · 1", JSON.stringify(res));
});

// Pre-005 fix round 1 (the evidence recapture on 2e7d945, "Found while recapturing" item 1): at 720 CSS px the unknown chips were
// "on show and not folded" yet drawn past #status-tags' clipping edge (the lock not seen at all, the window cut). Each authority
// chip must lie inside every clipping ancestor, in the states the recapture shot: held then failed, free then failed, the first
// load with the lock and windows failing and the plans list held, and at 1440 the same failed state.
await t3section("pre-005 fix round 1: every authority chip lies inside every clipping ancestor at 720 x 460 and 1440 x 920 (failed and first-load states)", async () => {
	const res = {};
	const auth = async () => { const c = await p5chips(); return { lock: c.lock, window: c.window, reviews: c.reviews, more: c.more, off: c.off.map((o) => o.id), sw: c.sw, iw: c.iw }; };
	try {
		for (const [name, size] of [["720", P5_NARROW], ["1440", P5_WIDE]]) {
			p5log(`clip ${name}`);
			await send("Emulation.setDeviceMetricsOverride", size);
			for (const held of [true, false]) {
				await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 4000);
				await ev(`(window.__mock.misc.lock = ${held ? `{ held: true, info: { holder: "plan p-c005demo vm_clean_reboot web-02" } }` : `{ held: false }`}, true)`);
				await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(600);
				await p5fail(true);
				res[`${name} ${held ? "held" : "free"} then failed`] = await auth();
				await p5fail(false);
			}
			await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0&lockfail=1&delegfail=1&apprdelay=60000`, 4000);
			res[`${name} first load`] = await auth();
			await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.failGet("/api/delegations", 0), window.__mock.delayGet("/api/approvals", 0), true)`);
			await ev(`(window.__mock.misc.lock = { held: false }, true)`);
		}
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	for (const [k, v] of Object.entries(res)) {
		const bad = ["lock", "window", "reviews"].filter((id) => { const c = v[id]; return !c || c.hidden || c.off || !c.shown || c.cut || !!c.clip || !/· (unknown|…)$/.test(c.text); });
		check(`pre-005 fix round 1: ${k}: the lock, window and reviews chips are on show, unknown or reading, and wholly inside every clipping ancestor (none under +N), the page not wider than the window`,
			bad.length === 0 && v.sw <= v.iw && !v.off.some((id) => ["chip-lock", "chip-window", "reviews-btn"].includes(id)), JSON.stringify({ bad, ...v }));
	}
});
// Pre-005 fix round 2 (ruling P5-J: every width from 720 up is supported, not only the two tested): the three failure states swept
// across widths, at each one every authority chip inside every clipping ancestor, no sideways page overflow, and +N holding only
// chips P5-B lets fold (its count equal to the folded chips).
// (fix round 3: 901, 930 and 959 added, the edges of the narrow layout's breakpoint and of the first wrapped width)
const P5_SWEEP = [[720, 460], [800, 920], [900, 920], [901, 920], [930, 920], [959, 920], [960, 920], [1024, 920], [1100, 920], [1180, 920], [1280, 920], [1366, 920], [1440, 920]];
await t3section("pre-005 fix round 2: the failure states across widths 720-1440: no authority chip clipped, no sideways overflow, +N only foldable chips", async () => {
	const res = {};
	const auth = async () => { const c = await p5chips(); return { lock: c.lock, window: c.window, reviews: c.reviews, more: c.more, off: c.off.map((o) => o.id), sw: c.sw, iw: c.iw,
		hdr: await ev(`Math.round(document.querySelector("header.top").getBoundingClientRect().height)`) }; };
	try {
		for (const [w, hgt] of P5_SWEEP) {
			p5log(`sweep ${w}`);
			await send("Emulation.setDeviceMetricsOverride", { width: w, height: hgt, deviceScaleFactor: w === 720 ? 2 : 1, mobile: false });
			for (const held of [true, false]) {
				await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 3500);
				await ev(`(window.__mock.misc.lock = ${held ? `{ held: true, info: { holder: "plan p-c005demo vm_clean_reboot web-02" } }` : `{ held: false }`}, true)`);
				await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(500);
				await p5fail(true);
				res[`${w} ${held ? "held" : "free"} then failed`] = await auth();
				await p5fail(false);
			}
			await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0&lockfail=1&delegfail=1&apprdelay=60000`, 3500);
			res[`${w} first load`] = await auth();
			await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.failGet("/api/delegations", 0), window.__mock.delayGet("/api/approvals", 0), window.__mock.misc.lock = { held: false }, true)`);
		}
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	const AUTH = ["chip-lock", "chip-window", "reviews-btn"];
	const bad = Object.entries(res).filter(([, v]) => {
		const chip = ["lock", "window", "reviews"].some((id) => { const c = v[id]; return !c || c.hidden || c.off || !c.shown || c.cut || !!c.clip || !/· (unknown|…)$/.test(c.text); });
		const more = v.off.length ? !!v.more && v.more.text.startsWith(`+${v.off.length}`) : v.more === null;
		return chip || v.sw > v.iw || v.off.some((id) => AUTH.includes(id)) || !more;
	});
	p5log(`sweep: ${Object.entries(res).map(([k, v]) => `${k}: hdr ${v.hdr}, +N ${v.more?.text ?? "none"}, clip ${["lock", "window", "reviews"].map((id) => v[id]?.clip ? id : "").filter(Boolean).join("/") || "none"}`).join(" | ")}`);
	check("pre-005 fix round 2: at every swept width (720-1440) in the three failure states the lock, window and reviews chips are whole inside every clipping ancestor, the page does not scroll sideways, and +N holds only foldable chips",
		Object.keys(res).length === P5_SWEEP.length * 3 && bad.length === 0, JSON.stringify(bad.slice(0, 4).map(([k, v]) => ({ k, lock: v.lock?.clip, window: v.window?.clip, reviews: v.reviews?.clip, off: v.off, more: v.more?.text, sw: v.sw, iw: v.iw }))) + ` · ${bad.length} of ${Object.keys(res).length} bad: ${bad.map(([k]) => k).join(", ")}`);
});
// Pre-005 fix round 3 (ruling P5-J in every state, good reads included; the recapture on af37af3 found the page 1075 px wide in a
// 960 px window with good reads, ⌘K, theme and account past the edge): the good-read states across the same widths. At each width
// the page is no wider than the window, every header control (+N when on show, ⌘K, theme, account) lies inside the window and
// inside every clipping ancestor, and the authority chips on show are whole.
/** Each header control's box against the window and its clipping ancestors (null when not on show). */
const p5ctrls = () => ev(`(() => { const out = {}; for (const id of ["chip-more", "palette-btn", "theme", "account-btn"]) { const c = document.getElementById(id); if (!c || c.hidden || !c.getClientRects().length) { out[id] = null; continue; }
	const r = c.getBoundingClientRect(); let clip = null;
	for (let a = c.parentElement; a && !clip; a = a.parentElement) { const cs = getComputedStyle(a); if (cs.overflowX === "visible" && cs.overflowY === "visible") continue; const q = a.getBoundingClientRect(); if (r.left < q.left - 0.5 || r.right > q.right + 0.5 || r.top < q.top - 0.5 || r.bottom > q.bottom + 0.5) clip = a.id || a.className || a.tagName; }
	out[id] = { l: Math.round(r.left), r: Math.round(r.right), inWin: r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.top >= -0.5, clip }; } return out; })()`);
await t3section("pre-005 fix round 3: the good-read states across widths 720-1440: no sideways overflow, every header control inside the window and its clipping ancestors, the authority chips whole", async () => {
	const res = {};
	try {
		for (const [w, hgt] of P5_SWEEP) {
			p5log(`good sweep ${w}`);
			await send("Emulation.setDeviceMetricsOverride", { width: w, height: hgt, deviceScaleFactor: w === 720 ? 2 : 1, mobile: false });
			for (const held of [true, false]) {
				await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 3500);
				await ev(`(window.__mock.misc.lock = ${held ? `{ held: true, info: { holder: "plan p-c005demo vm_clean_reboot web-02" } }` : `{ held: false }`}, true)`);
				await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(600);
				res[`${w} ${held ? "held" : "free"} good`] = { ...(await p5chips()), ctrls: await p5ctrls() };
			}
			// all good after a first load whose reads were held or failed (the chips then go from unknown and reading to their answers)
			await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0&lockfail=1&delegfail=1&apprdelay=60000`, 2500);
			await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.failGet("/api/delegations", 0), window.__mock.delayGet("/api/approvals", 0), window.__mock.misc.lock = { held: false }, true)`);
			await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(600);
			res[`${w} good after first load`] = { ...(await p5chips()), ctrls: await p5ctrls() };
		}
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
	const bad = Object.entries(res).filter(([, v]) => v.sw > v.iw
		|| ["palette-btn", "theme", "account-btn"].some((id) => !v.ctrls[id] || !v.ctrls[id].inWin || v.ctrls[id].clip)
		|| (v.ctrls["chip-more"] && (!v.ctrls["chip-more"].inWin || v.ctrls["chip-more"].clip))
		// (a held lock's long holder is cut by its ellipsis on purpose, ruling T4-a: "whole" here is never clipped by an ancestor, and
		// uncut only for the unknown and reading words)
		|| ["lock", "window", "reviews"].some((id) => { const c = v[id]; return !!c && !c.hidden && !c.off && c.shown && (!!c.clip || (c.cut && /· (unknown|…)$/.test(c.text))); }));
	p5log(`good sweep: ${Object.entries(res).map(([k, v]) => `${k}: sw ${v.sw}/${v.iw}`).join(" | ")}`);
	check("pre-005 fix round 3: at every swept width (720-1440, with 901, 930, 959) in the three good-read states the page does not scroll sideways, +N, ⌘K, theme and account lie inside the window and every clipping ancestor, and the authority chips on show are whole",
		Object.keys(res).length === P5_SWEEP.length * 3 && bad.length === 0, JSON.stringify(bad.slice(0, 3).map(([k, v]) => ({ k, sw: v.sw, iw: v.iw, ctrls: v.ctrls, clip: ["lock", "window", "reviews"].map((id) => v[id]?.clip ?? null) }))) + ` · ${bad.length} of ${Object.keys(res).length} bad: ${bad.map(([k]) => k).join(", ")}`);
});
await t3section("pre-005 P5-C: 'Restore to draft' (Send again until Task 24) is off while the field holds text (like Edit, with the reason); with an empty field it puts the kept message back", async () => {
	p5log("send again");
	await t11page();
	const again = () => ev(`(() => { const b = document.querySelector("#send-again"), ids = (b?.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean);
		return { shown: !!b && b.getClientRects().length > 0, off: b?.getAttribute("aria-disabled") === "true" || b?.disabled === true, desc: ids.map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim(), title: b?.title ?? "" }; })()`);
	await ev(`window.__mock.sendMode("queued")`); await t11type("p5c the kept words"); await t11submit(); await wait(900);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	await t11type("p5c a new draft"); await wait(400);
	const n0 = await ev(`window.__mock.sendLog.length`);
	const a0 = await again();
	await ev(`(document.querySelector("#send-again").focus(), true)`); await key("Enter"); await wait(400);
	await ev(`(document.querySelector("#send-again").click(), true)`); await wait(400);
	const a1 = { ...(await t11()), n: await ev(`window.__mock.sendLog.length`) };
	check("pre-005 P5-C: with a draft in the field, Restore to draft is off (aria-disabled, like Edit) and its description says why ('… while the draft holds text …', Task 24's one reason)",
		a0.shown && a0.off && /draft holds text/.test(a0.desc), JSON.stringify(a0));
	check("pre-005 P5-C: Enter and a click on the disabled Restore to draft change nothing: the field keeps only the draft, the message stays kept, nothing is sent",
		a1.value === "p5c a new draft" && a1.sent === "p5c the kept words" && a1.n === n0, JSON.stringify({ a1, n0 }));
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = ""; p.dispatchEvent(new Event("input")); return true; })()`); await wait(400);
	const e0 = await again();
	await ev(`(document.querySelector("#send-again").focus(), true)`); await key("Enter"); await wait(400);
	const e1 = { ...(await t11()), n: await ev(`window.__mock.sendLog.length`) };
	check("pre-005 P5-C: with an empty field Restore to draft is on, described 'Put the kept message back into the field; press Send to send it as a new request', and puts the kept text back (nothing sent)",
		e0.shown && !e0.off && e0.desc === "Put the kept message back into the field; press Send to send it as a new request" && e1.value === "p5c the kept words" && e1.sent === null && e1.n === n0, JSON.stringify({ e0, e1 }));
	await clearComposer();
});

await t3section("pre-005 P5-D: past the cap the omission line names the guests left out on screen, the full list by keyboard", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500);
	const omit = () => ev(`(() => { const e = document.querySelector("#composer-ctx .ctx-more"); if (!e) return null; const ids = (e.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean);
		return { text: e.textContent, tab: e.tabIndex, shown: e.getClientRects().length > 0, desc: ids.map((i) => document.getElementById(i)?.textContent ?? "").join(" ") }; })()`);
	const res = {};
	for (const n of [21, 25]) {
		p5log(`omission ${n}`);
		await clearComposer(); await t20untickAll(); await wait(200);
		const rows = (await t16rows()).slice(0, n);
		for (const r of rows) await t20tick(r.uuid);
		await wait(200); await ev(`${t20ask}.click(), true`); await wait(400);
		const left = rows.slice(20).map((r) => r.name);
		// A real Tab from the last chip's × reaches the line (no hover).
		await ev(`([...document.querySelectorAll("#composer-ctx .ctx-x")].at(-1)?.focus(), true)`); await key("Tab");
		res[n] = { left, o: await omit(), focus: await ev(`document.activeElement?.classList?.contains("ctx-more") ?? false`) };
	}
	await clearComposer(); await t20untickAll();
	const r21 = res[21], r25 = res[25];
	check("pre-005 P5-D: 21 ticked guests: the line reads 'Not included: <the 21st guest>' on screen, reachable by Tab, its description naming it",
		!!r21.o && r21.o.text === `Not included: ${r21.left[0]}` && r21.o.shown && r21.o.tab === 0 && r21.focus === true && r21.o.desc.includes(r21.left[0]), JSON.stringify(r21));
	check("pre-005 P5-D: 25 ticked guests: the first 3 names then 'and 2 more' on screen; the description names all 5",
		!!r25.o && r25.o.text === `Not included: ${r25.left.slice(0, 3).join(", ")} and 2 more` && r25.focus === true && r25.left.every((x) => r25.o.desc.includes(x)), JSON.stringify(r25));
});

await t3section("pre-005 5d, 5e: a failed Check leads with the outcome; Send disabled by a removed chip is described", async () => {
	p5log("check failed");
	await t11page();
	await ev(`window.__mock.sendMode("network")`); await t11type("p5d unknown then a failed check"); await t11submit(); await wait(900);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.failGet("/api/conversations/ops/requests", 502)`);
	await ev(`(document.querySelector("#send-check").focus(), true)`); await key("Enter"); await wait(1000);
	const f = await t22lead(16);
	await ev(`window.__mock.failGet("/api/conversations/ops/requests", 0)`);
	check("pre-005 5d: a failed Check: the line leads with 'Delivery unknown · check status' (its start drawn), the raw error follows and is in Check's description",
		/^Delivery unknown · check status · Check failed: /.test(f.text ?? "") && /failing on purpose/.test(f.text ?? "") && f.leadShown && f.describes === "send-line" && f.focus === "send-check", JSON.stringify(f));
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1500); await clearComposer();
	p5log("removed chip");
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops&dup=web-01`, 2500);
	await clearComposer(); await wait(200);
	const [, u1] = (await t16rows()).filter((r) => r.name === "web-01").map((r) => r.uuid);
	await t20tick(u1); await wait(200); await ev(`${t20ask}.click(), true`); await wait(300);
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "is it patched?"; p.dispatchEvent(new Event("input")); return true; })()`); await wait(400);
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`);
	await t16wake(async () => (await t16rows()).some((r) => r.uuid === u2)); await wait(500);
	const s = await ev(`(() => { const b = document.querySelector("#send"), ids = (b.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean); return { disabled: b.disabled, desc: ids.map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim() }; })()`);
	check("pre-005 5e: Send disabled by a removed chip carries an accessible description saying why", s.disabled === true && /remove the chip marked removed/.test(s.desc), JSON.stringify(s));
	await clearComposer(); await t20untickAll();
});
// ---- PRE-005 END ----------------------------------------------------------------------------------------------------------------
// ---- TASK 24 START: guest context in the composer that cannot be smuggled or merged (Codex 005-03, 005-04, hypothesis 2, the
// rename "Send again" → "Restore to draft"; brief task-24-brief.md, rulings R5-D and R5-B) ----------------------------------------
const t24log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] t24: ${m}`);
/** The composer as the owner meets it: the field, each chip (name, uuid, mark, its visible words and its ×'s accessible name), the
 *  omission line, Send (off, its description), the send line, the kept message, and Edit and Restore to draft (on show, off, their
 *  description, title and label). */
const t24state = () => ev(`(() => { const q = (s) => document.querySelector(s), desc = (b) => (b?.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean).map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim();
	const btn = (s) => { const b = q(s); return { shown: !!b && b.getClientRects().length > 0, off: b?.getAttribute("aria-disabled") === "true" || b?.disabled === true, desc: desc(b), title: b?.title ?? "", text: b?.textContent ?? "" }; };
	const chips = [...document.querySelectorAll("#composer-ctx .ctx-chip")].map((c) => ({ name: c.querySelector(".ctx-name")?.textContent ?? null, uuid: c.dataset.uuid ?? null, mark: c.dataset.mark ?? null, vis: c.textContent.replace("×", ""), x: c.querySelector(".ctx-x")?.getAttribute("aria-label") ?? "" }));
	return { value: q("#prompt").value, chips, more: q("#composer-ctx .ctx-more")?.textContent ?? null, sendOff: q("#send").disabled, sendWhy: desc(q("#send")), line: q("#send-line").hidden ? null : q("#send-line").textContent,
		sent: q("#sent-box").hidden ? null : q("#sent-text").value, edit: btn("#sent-edit"), again: btn("#send-again") }; })()`);
const t24sends = () => ev(`window.__mock.sendLog.length`);
const t24last = () => ev(`window.__mock.sendLog.at(-1)?.text ?? null`);
const t24up = async () => { await ev(`(document.querySelector("#prompt").focus(), true)`); await key("ArrowUp"); await wait(300); };
const t24enter = async () => { await ev(`(document.querySelector("#prompt").focus(), true)`); await key("Enter"); await wait(700); };
/** Ask about these guests from the fleet's ticks (no typing), then untick. */
const t24ask = async (uuids) => { await t20untickAll(); for (const u of uuids) await t20tick(u); await wait(200); await ev(`${t20ask}.click(), true`); await wait(400); await t20untickAll(); };
/** Empty the draft by hand (each chip's ×, the field), leaving storage to the composer (a kept message stays kept). */
const t24empty = async () => { await ev(`(() => { for (const b of [...document.querySelectorAll("#composer-ctx .ctx-x")]) b.click(); const p = document.querySelector("#prompt"); p.value = ""; p.dispatchEvent(new Event("input")); return true; })()`); await wait(400); };
/** The one reason Edit and Restore to draft give while the draft is occupied (ruling R5-D, P5-C extended). */
// (final review 2, A3: the reason names the two real ways out; "the field" for text alone, "the draft" once chips occupy it)
const T24_WHY = (what) => `Edit and Restore to draft are off while the draft holds ${what}: clear the ${what === "text" ? "field" : "draft"}, or discard the kept message`;
const T24_WHAT = "Put the kept message back into the field; press Send to send it as a new request";

await t3section("Task 24 (005-03): Up never recalls a generated About line; this console's own send comes back with its chip, judged like any chip", async () => {
	t24log("recall");
	await t11page();
	await ev(`window.__mock.sendMode("ok")`);
	const u = (await t16rows()).find((x) => x.name === "web-01")?.uuid ?? null;
	await t24ask([u]);
	const sentText = await t20send("t24 recall me");
	await wait(800);
	// The guest is replaced by a new one under the same name, and a fleet read lands.
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u)})`);
	await t16wake(async () => (await t16rows()).some((r) => r.uuid === u2)); await wait(400);
	// (a) Up into the empty draft, then Enter.
	await t24empty(); await t24up();
	const a = await t24state(), n0 = await t24sends();
	await t24enter();
	const n1 = await t24sends();
	check("Task 24 (005-03 a): Up after the guest was replaced recalls the typed text alone (no 'About:', no uuid) and rebuilds the send's chip by its uuid, marked removed; Send is off",
		typeof sentText === "string" && sentText.startsWith(`About: "web-01" (uuid ${u})\n`) && a.value === "t24 recall me" && !a.value.includes("About:") && !a.value.includes(u)
		&& a.chips.length === 1 && a.chips[0].uuid === u && a.chips[0].mark === "removed" && a.sendOff === true, JSON.stringify({ sentText, a, u }));
	check("Task 24 (005-03 a): Enter then sends nothing (the removed chip blocks it)", n1 === n0, JSON.stringify({ n0, n1 }));
	// (b) The new web-01 chipped through Ask first (no typing), then Up: the draft is occupied, so Up recalls nothing into it.
	await t24empty(); await t24ask([u2]); await t24up();
	const b = await t24state();
	await t24enter();
	const n2 = await t24sends(), twoAbout = await ev(`window.__mock.sendLog.some((x) => (x.text.match(/^About: /gm) ?? []).length > 1)`);
	check("Task 24 (005-03 b): with the new web-01 already chipped through Ask, Up leaves the occupied draft alone (field empty, the new guest's chip alone); Enter sends nothing and no send ever carried two About lines",
		b.value === "" && b.chips.length === 1 && b.chips[0].uuid === u2 && n2 === n1 && twoAbout === false, JSON.stringify({ b, n1, n2, twoAbout }));
	// (c) No chips on the draft: Up, remove the recalled (removed) chip, Enter: exactly the typed text goes out.
	await t24empty(); await t24up();
	const c0 = await t24state();
	await ev(`(document.querySelector("#composer-ctx .ctx-chip .ctx-x")?.click(), true)`); await wait(300);
	await t24enter();
	const c1 = { n: await t24sends(), last: await t24last() };
	check("Task 24 (005-03 c): with no chips on the draft, Up then removing the recalled removed chip sends exactly the typed text (no About line, no obsolete uuid)",
		c0.chips.length === 1 && c0.chips[0].mark === "removed" && c1.n === n2 + 1 && c1.last === "t24 recall me", JSON.stringify({ c0, c1 }));
	// (d) A message from another client (the CLI, MCP) arrives on the stream carrying an About line: Up recalls its text only.
	await wait(2000); await t24empty();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, entries: [{ role: "user", text: ${JSON.stringify(`About: "web-01" (uuid ${u})\nt24 from the cli`)} }] }])`); await wait(900);
	await t24up();
	const d = await t24state();
	await t24enter();
	const d1 = await t24last();
	check("Task 24 (005-03 d): a CLI or MCP message's About line is never recalled: Up gives its text alone, with no chip, and Enter sends that text alone",
		d.value === "t24 from the cli" && d.chips.length === 0 && d1 === "t24 from the cli", JSON.stringify({ d, d1 }));
	// (e) As after a reload: recall seeded from a fresh view's backlog (a conversation this page has not opened yet, whose last owner
	// message carries an About line naming the replaced guest's uuid).
	await wait(2000); await t24empty();
	await ev(`window.__mock.streamRun("triage", [{ at: 0, entries: [{ role: "user", text: ${JSON.stringify(`About: "web-01" (uuid ${u})\nt24 from the backlog`)} }] }])`); await wait(400);
	await t9open("triage", 1500); await t24empty(); await t24up();
	const e = await t24state();
	await t24enter();
	const e1 = await ev(`window.__mock.sendLog.at(-1) ?? null`);
	check("Task 24 (005-03 e): recall seeded from a fresh view's backlog (as after a reload) is the text alone: no About line, no chip; Enter sends no obsolete uuid",
		e.value === "t24 from the backlog" && e.chips.length === 0 && e1?.conv === "triage" && e1?.text === "t24 from the backlog", JSON.stringify({ e, e1 }));
	await wait(2000); await t24empty(); await t9ops(); await clearComposer();
});

await t3section("Task 24 (005-04, rename): Edit and Restore to draft are off while the draft holds text or guests (one reason); on an empty draft each restores the kept message's own text and chip alone", async () => {
	t24log("occupied");
	await t11page();
	const rows = await t16rows();
	const u = rows.find((x) => x.name === "web-01")?.uuid ?? null, w2 = rows.find((x) => x.name === "web-02")?.uuid ?? null;
	const seed = async () => {
		await wait(600); // (a save still due from the last edit lands first: the page's pagehide would write it over the seed)
		await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: Date.now(), kept: { text: 'About: "web-01" (uuid ${u})\\nt24 reboot it tonight', ctx: [{ uuid: ${JSON.stringify(u)}, name: "web-01" }], why: "withdrawn" } } })), true)`);
		await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&conv=ops`, 2500); await t9ops();
	};
	const press = async (sel) => { await ev(`(document.querySelector("${sel}").focus(), true)`); await key("Enter"); await wait(300); await ev(`(document.querySelector("${sel}").click(), true)`); await wait(300); };
	const res = {};
	for (const [name, sel] of [["edit", "#sent-edit"], ["restore", "#send-again"]]) {
		t24log(`occupied: ${name}`);
		await seed();
		const e0 = await t24state();
		await t24ask([w2]);
		const g = await t24state();
		await press(sel);
		const g1 = await t24state();
		await t11type("t24 typed"); await wait(400);
		const tg = await t24state();
		await t24empty();
		await ev(`(document.querySelector("${sel}").focus(), true)`); await key("Enter"); await wait(400);
		res[name] = { e0, g, g1, tg, r: await t24state() };
		await t24empty();
	}
	for (const [name, x] of Object.entries(res)) {
		check(`Task 24 (005-04 ${name}): with a guest chipped through Ask (no text), Edit and Restore to draft are both off, each described '${T24_WHY("guests")}'`,
			x.g.edit.off && x.g.again.off && x.g.edit.desc === T24_WHY("guests") && x.g.again.desc === T24_WHY("guests"), JSON.stringify(x.g));
		check(`Task 24 (005-04 ${name}): pressing it then (Enter and a click) changes nothing: the draft keeps the new guest's chip alone, the message stays kept`,
			x.g1.chips.length === 1 && x.g1.chips[0].uuid === w2 && x.g1.value === "" && x.g1.sent === "t24 reboot it tonight", JSON.stringify(x.g1));
		check(`Task 24 (005-04 ${name}): with text and a guest, both say '${T24_WHY("text and guests")}'`,
			x.tg.edit.off && x.tg.again.off && x.tg.edit.desc === T24_WHY("text and guests") && x.tg.again.desc === T24_WHY("text and guests"), JSON.stringify(x.tg));
		check(`Task 24 (005-04 ${name}): once the draft is cleared, it restores the kept message's own text and its own chip alone (never merged), and the kept message ends`,
			x.r.value === "t24 reboot it tonight" && x.r.chips.length === 1 && x.r.chips[0].uuid === u && x.r.more === null && x.r.sent === null, JSON.stringify(x.r));
	}
	const e0 = res.restore?.e0;
	check("Task 24 (rename): the button reads 'restore to draft'; on an empty draft it is on, its title and description 'Put the kept message back into the field; press Send to send it as a new request'",
		!!e0 && e0.again.shown && !e0.again.off && e0.again.text === "restore to draft" && e0.again.title === T24_WHAT && e0.again.desc === T24_WHAT && !e0.edit.off, JSON.stringify(e0));
	// At the cap: 20 other guests chipped; the kept guest must never land among the guests left out.
	t24log("occupied: 20 chips");
	await seed();
	const twenty = (await t16rows()).filter((x) => x.name !== "web-01").slice(0, 20).map((x) => x.uuid);
	await t24ask(twenty);
	const f0 = await t24state();
	await press("#sent-edit"); await press("#send-again");
	const f1 = await t24state();
	check("Task 24 (005-04, 20 chips): with 20 guests chipped, Edit and Restore to draft are off with the reason, and pressing them leaves the 20 chips, no guest left out (no 'Not included: web-01'), the message kept",
		f0.chips.length === 20 && f0.edit.off && f0.again.off && f0.again.desc === T24_WHY("guests") && f1.chips.length === 20 && !f1.chips.some((c) => c.uuid === u) && f1.more === null && f1.sent === "t24 reboot it tonight",
		JSON.stringify({ f0: { n: f0.chips.length, edit: f0.edit, again: f0.again }, f1: { n: f1.chips.length, more: f1.more, sent: f1.sent } }));
	await t24empty();
	await ev(`(document.querySelector("#send-again").focus(), true)`); await key("Enter"); await wait(400);
	const f2 = await t24state();
	check("Task 24 (005-04, 20 chips): cleared, Restore to draft brings back the kept guest alone (one chip, nothing left out)",
		f2.value === "t24 reboot it tonight" && f2.chips.length === 1 && f2.chips[0].uuid === u && f2.more === null, JSON.stringify(f2));
	await clearComposer();
});

await t3section("Task 24 (hypothesis 2): a stored guest draft on a view that reads no fleet asks for its own read: 'checking guests…' while it is out, then removed; 'not checked' when it fails", async () => {
	const rnd = crypto.randomUUID(); // (a guest the fixtures do not hold: destroyed since the draft was stored)
	const seedH2 = `(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "t24 h2 words", ctx: [{ name: "web-01", uuid: ${JSON.stringify(rnd)} }], at: Date.now() } })), true)`;
	t24log("h2: read held");
	await wait(600); await ev(seedH2); // (after the last section's due save, which pagehide would write over the seed)
	await go(`file://${MOCK}#theme=atlas&tab=host&dock=agent&conv=ops&fleetdelay=4000`, 1500);
	const h0 = await t24state(), n0 = await t24sends();
	await t24enter();
	const n1 = await t24sends();
	await wait(4200);
	const h1 = { ...(await t24state()), reads: await ev(`window.__mock.apiCount("/api/view/vms")`) };
	check("Task 24 (H2): opened on the host view with a stored chip, the composer's own fleet read is out: Send is off, described 'Send is off: checking guests…', and the line says 'checking guests…'",
		h0.value === "t24 h2 words" && h0.chips.length === 1 && h0.chips[0].uuid === rnd && h0.sendOff === true && h0.sendWhy === "Send is off: checking guests…" && /checking guests…/.test(h0.line ?? ""), JSON.stringify(h0));
	check("Task 24 (H2): Enter while the guests are being checked sends nothing", n1 === n0, JSON.stringify({ n0, n1 }));
	check("Task 24 (H2): once that one read answers, the chip says removed and blocks Send as today (one fleet read, none issued twice)",
		h1.chips[0]?.mark === "removed" && h1.sendOff === true && /remove the chip marked removed/.test(h1.sendWhy) && h1.reads === 1, JSON.stringify(h1));
	t24log("h2: read failed");
	await ev(seedH2);
	await go(`file://${MOCK}#theme=atlas&tab=host&dock=agent&conv=ops&fleetdelay=3000`, 800);
	await ev(`window.__mock.failGet("/api/view/vms", 502)`);
	await wait(3600);
	const f = await t24state();
	check("Task 24 (H2): when the read fails the chip says 'not checked' (on screen and in its ×'s accessible name), Send stays on and its description says the guests could not be checked",
		f.chips.length === 1 && f.chips[0].mark === "not checked" && / · not checked$/.test(f.chips[0].vis) && /not checked/.test(f.chips[0].x) && f.sendOff === false && /could not be checked/.test(f.sendWhy), JSON.stringify(f));
	// (final review 2, T2 and Task 24 Minor 4: the line itself, which names the failed read only because one failed)
	check("Task 24 (H2): with the read failed the send line says 'guests not checked: the fleet read failed', and Send's description names the failed read",
		/guests not checked: the fleet read failed/.test(f.line ?? "") && /\(the fleet read failed\)/.test(f.sendWhy), JSON.stringify({ line: f.line, why: f.sendWhy }));
	await t24enter(); await wait(300);
	const sentF = await t24last();
	check("Task 24 (H2): sent unchecked, the guest's uuid still travels in the About line", sentF === `About: "web-01" (uuid ${rnd})\nt24 h2 words`, JSON.stringify(sentF));
	await ev(`window.__mock.failGet("/api/view/vms", 0)`);
	await wait(1500); await clearComposer();
});
// ---- TASK 24 END ----------------------------------------------------------------------------------------------------------------

// ---- TASK 25 START: kept messages and settlement across tabs and retries (Codex 005-05 and hypothesis 1; rulings R5-E, R5-A) -----
// Each kept message has its own id; storage holds the conversation's kept SET and the ids already ended, and every save merges with
// it, so another tab's save never drops a kept message and never brings back one already discarded or restored. A tab shows what
// another tab settled, withdrew, refused or ended (the storage event), and Send says why. Two REAL tabs in one Chrome profile share
// the file:// origin's localStorage, so the storage events are the browser's own (the evidence capture's e17-e20 technique: a second
// page through /json/new and its own CDP socket). Each tab runs its own copy of the mock, so tab B learns outcomes from storage only.
// Hypothesis 1 (R5-A): a Retry after an ambiguous delivery that answers 401 (the session ended) leaves the send unknown with a sign-in
// note; Check then settles it from the agent's record; a 400 on that Retry (or any 4xx on a first attempt) is "not sent".
const t25log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] t25: ${m}`);
/** The composer's state as both tabs read it (the t11 fields plus Send's state and its description). */
const T25_STATE = `(() => { const q = (s) => document.querySelector(s), shown = (s) => { const e = q(s); return !!e && !e.hidden && e.getClientRects().length > 0; };
	return { value: q("#prompt").value, send: q("#composer").dataset.send ?? null, line: shown("#send-line") ? q("#send-line").textContent : null, check: shown("#send-check"), retry: shown("#send-retry"),
		sent: shown("#sent-box") ? q("#sent-text").value : null, sentState: shown("#sent-box") ? q("#sent-state").textContent : null, again: shown("#send-again"), edit: shown("#sent-edit"),
		sendOff: q("#send").disabled, sendWhy: q("#send-why")?.textContent ?? "", conv: q("#conv-title").textContent }; })()`;
const T25_KEPT = `(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}"); const k = all.ops?.kept; return Array.isArray(k) ? k.map((x) => x.text) : k ? [k.text] : []; })()`;
const T25_WHY = "Send is off: Edit or discard the kept message first";
/** Final review 2 (A3): Send's reason while a message is kept AND the field holds text (Edit is off then, so it is not named). */
const T25_WHY_TEXT = "Send is off: clear the field, or discard the kept message";
/** Send's reason for a tab's state: the field empty or holding text. */
const t25why = (x) => (x.value ? T25_WHY_TEXT : T25_WHY);
/** A second tab (tab B) in the SAME profile: its own CDP socket; its exceptions and console errors count as the page's problems. */
async function t25tab() {
	const tgt = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
	const bws = new WebSocket(tgt.webSocketDebuggerUrl);
	await new Promise((r) => bws.addEventListener("open", r));
	let bseq = 0; const bpend = new Map();
	bws.addEventListener("message", (m) => {
		const msg = JSON.parse(m.data);
		if (msg.id && bpend.has(msg.id)) { bpend.get(msg.id)(msg); bpend.delete(msg.id); return; }
		if (msg.method === "Runtime.exceptionThrown") problems.push(`tab B exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`.slice(0, 300));
		if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") problems.push(`tab B console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`.slice(0, 300));
	});
	const bsend = (method, params = {}) => new Promise((r) => { const id = ++bseq; bpend.set(id, r); bws.send(JSON.stringify({ id, method, params })); });
	const bev = async (expression) => { const r = await bsend("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(`tab B: ${expression.slice(0, 80)}: ${r.result.exceptionDetails.exception?.description}`); return r.result?.result?.value; };
	await bsend("Runtime.enable"); await bsend("Page.enable");
	return {
		ev: bev, send: bsend,
		async go(url, settle = 2500) { const u = new URL(url); u.searchParams.set("nav", String(++navN)); await bsend("Page.navigate", { url: u.href }); await wait(settle); },
		close: async () => { try { bws.close(); } catch {} try { await fetch(`http://127.0.0.1:${port}/json/close/${tgt.id}`); } catch {} },
	};
}
/** Bring a tab to the front (its timers run at full rate: the 300 ms draft save) and focus its field. `x` null = the main tab. */
const t25front = async (x) => { await (x ? x.send("Page.bringToFront") : send("Page.bringToFront")); await wait(150); };
/** Type into a tab's field (the browser's own input events). */
const t25type = async (x, text) => { await t25front(x); await (x ? x.ev : ev)(`(document.querySelector("#prompt").focus(), true)`); await (x ? x.send : send)("Input.insertText", { text }); };
/** Open ops in a tab (as t9ops does). */
const t25ops = async (x) => { const e = x ? x.ev : ev; if ((await e(`document.querySelector("#conv-title").textContent`)) !== "ops") { await e(`document.querySelector("#conv-switch").click(), true`); await wait(150); await e(`document.querySelector('#conv-list button.conv[data-conv="ops"]').click(), true`); await wait(1200); } };
const T25_URL = `file://${MOCK}#theme=atlas&tab=fleet&dock=agent`;
/** Reload both tabs (A first) and open ops in each. */
const t25reload = async (b) => { await t25front(null); await go(T25_URL, 2500); await t25ops(null); await t25front(b); await b.go(T25_URL); await t25ops(b); };
/** End a case: discard what A still keeps, then empty storage and both pages' memory (a fresh load). B is closed by the caller. */
const t25end = async (b) => {
	try { if (b) await b.close(); } catch {}
	await t25front(null);
	for (let i = 0; i < 3 && (await ev(`!!document.querySelector("#sent-discard") && !document.querySelector("#sent-discard").hidden`)); i++) { await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(300); }
	await ev(`window.__mock.sendMode("ok")`); await t11page();
};

await t3section("Task 25 (H1, R5-A): a Retry that answers 401 leaves the send unknown with a sign-in note; Check settles it from the record; a 400 on Retry, or a 4xx on a first attempt, is 'not sent'", async () => {
	t25log("hypothesis 1");
	await t11page();
	// (a) The first POST is recorded but its answer is lost (unknown; the stream is held off, so no lookup settles it first).
	await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200);
	await ev(`window.__mock.sendMode("lost-reply")`);
	await t11type("t25 h1 words"); await t11submit(); await wait(700);
	const u0 = await ev(T25_STATE), rid0 = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	// The session ends before Retry: the Retry answers 401 (before the request store).
	await ev(`window.__mock.sendMode("unauthorised")`);
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(700);
	const u1 = await ev(T25_STATE), st1 = await ev(`(() => { const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? {}; return { rid: o.pending?.request_id ?? null, kept: o.kept ?? null }; })()`);
	check("Task 25 (H1): a Retry answering 401 after a lost reply leaves 'Delivery unknown · check status' with a sign-in note, Check and Retry on, the same stored request id and no kept message (never 'not sent')",
		u0.send === "unknown" && u1.send === "unknown" && u1.line === "Delivery unknown · sign in, then Check" /* (final review 2, C3: the action leads after the outcome) */ && u1.check && u1.retry && u1.sentState === "unknown" && !u1.again
		&& rid0 !== null && st1.rid === rid0 && st1.kept === null, JSON.stringify({ u0, u1, rid0, st1 }));
	// Signed in again: Check reads the send's own record and settles it (the first POST was recorded).
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const u2 = await ev(T25_STATE), sends = await t11sends("t25 h1 words");
	check("Task 25 (H1): after sign-in Check settles it from the record ('Added to conversation'); the two attempts carried ONE request id and nothing was sent with a new one",
		u2.send === "accepted" && u2.line === "Added to conversation" && sends.length === 2 && sends.every((x) => x.request_id === rid0) && sends[1].mode === "unauthorised", JSON.stringify({ u2, sends }));
	await wait(5500); await clearComposer();
	// (b) A first attempt that failed without an answer (a network failure: final review 2, T11, Task 25 Minor 3, so the fixture is
	// one production can reach: the agent never recorded it), then a Retry that answers 400: the message is not sent (kept, "Not sent").
	await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200);
	await ev(`window.__mock.sendMode("network")`);
	await t11type("t25 h1 bad words"); await t11submit(); await wait(700);
	await ev(`window.__mock.sendMode("bad-request")`);
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(700);
	const b1 = await ev(T25_STATE);
	check("Task 25 (H1): after a network failure, a Retry answering 400 is 'Not sent: text is required · draft kept' (kept, Restore to draft offered)",
		b1.send === "refused" && b1.line === "Not sent: text is required · draft kept" && b1.sentState === "not sent" && b1.sent === "t25 h1 bad words" && b1.again && !b1.check && !b1.retry, JSON.stringify(b1));
	await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(5500); await clearComposer();
	// (c) A 401 on a FIRST attempt is still a refusal (definitely not recorded).
	await ev(`window.__mock.sendMode("unauthorised")`);
	await t11type("t25 h1 first words"); await t11submit(); await wait(700);
	const f1 = await ev(T25_STATE);
	check("Task 25 (H1): a 401 on the first attempt is 'Not sent: … · draft kept'",
		f1.send === "refused" && /^Not sent: not signed in .* · draft kept$/.test(f1.line ?? "") && f1.sent === "t25 h1 first words", JSON.stringify(f1));
	await t25end(null);
});

await t3section("Task 25 (005-05): withdrawal in tab A while tab B shows the same pending send: B shows the kept message and why Send is off; B's typing and a reload of both keep it", async () => {
	t25log("withdrawal across tabs");
	await t11page();
	await ev(`window.__mock.sendMode("queued")`);
	await t11type("t25 withdraw words"); await t11submit(); await wait(900);
	const b = await t25tab();
	try {
		await b.go(T25_URL); await t25ops(b);
		const b0 = await b.ev(T25_STATE);
		await t25front(null);
		await ev(`window.__mock.withdrawQueued("ops")`);
		await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1200);
		const a1 = await ev(T25_STATE);
		await wait(400);
		const b1 = await b.ev(T25_STATE);
		check("Task 25 (005-05): tab B, open on A's pending send, shows A's withdrawal: the kept message ('withdrawn', its text), Restore to draft, Send off with its reason",
			b0.send === "queued" && b0.sent === "t25 withdraw words" && a1.send === "withdrawn" && b1.send === "withdrawn" && b1.sentState === "withdrawn" && b1.sent === "t25 withdraw words" && b1.again && b1.sendOff && b1.sendWhy === T25_WHY,
			JSON.stringify({ b0, a1, b1 }));
		await t25type(b, "t25 b's words"); await wait(1500);
		const kept1 = await b.ev(T25_KEPT), b2 = await b.ev(T25_STATE);
		check("Task 25 (005-05): B types and autosaves: the kept message stays in storage; B's line leads with the kept reason",
			kept1.join() === "t25 withdraw words" && b2.value === "t25 b's words" && b2.line === "Clear the field, or discard the kept one" && b2.sendOff && b2.sendWhy === T25_WHY_TEXT, JSON.stringify({ kept1, b2 }));
		await t25reload(b);
		const a3 = await ev(T25_STATE), b3 = await b.ev(T25_STATE);
		check("Task 25 (005-05): after reloading both tabs the kept instruction is recoverable in both (Restore to draft) and Send says why it is off",
			[a3, b3].every((x) => x.send === "withdrawn" && x.sent === "t25 withdraw words" && x.again && x.sendOff && (x.value ? x.line === "Clear the field, or discard the kept one" : x.line === "Withdrawn before delivery · draft kept") && x.sendWhy === t25why(x)),
			JSON.stringify({ a3, b3 }));
	} finally { await t25end(b); }
});

await t3section("Task 25 (005-05): a refusal in tab A (a Retry answering 400) reaches tab B on the same pending send; B's typing and a reload keep it", async () => {
	t25log("refusal across tabs");
	await t11page();
	await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200);
	await ev(`window.__mock.sendMode("network")`);
	await t11type("t25 refuse words"); await t11submit(); await wait(700);
	const b = await t25tab();
	try {
		await b.go(T25_URL); await t25ops(b);
		const b0 = await b.ev(T25_STATE);
		await t25front(null);
		await ev(`window.__mock.sendMode("bad-request")`);
		await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(900);
		const b1 = await b.ev(T25_STATE);
		check("Task 25 (005-05): tab B, open on A's unknown send, shows A's refusal ('not sent', the reason, its text), Send off with its reason",
			b0.send === "unknown" && b1.send === "refused" && b1.sentState === "not sent" && b1.line === "Not sent: text is required · draft kept" && b1.sent === "t25 refuse words" && b1.again && b1.sendOff && b1.sendWhy === T25_WHY,
			JSON.stringify({ b0, b1 }));
		await t25type(b, "t25 b types"); await wait(1500);
		const kept1 = await b.ev(T25_KEPT);
		await t25reload(b);
		const a3 = await ev(T25_STATE), b3 = await b.ev(T25_STATE);
		check("Task 25 (005-05): after B's save and a reload of both, the refused instruction is still kept in both, with Send's reason",
			kept1.join() === "t25 refuse words" && [a3, b3].every((x) => x.send === "refused" && x.sent === "t25 refuse words" && x.again && x.sendOff && x.sendWhy === t25why(x)), JSON.stringify({ kept1, a3, b3 }));
	} finally { await t25end(b); }
});

await t3section("Task 25 (005-05): an idle tab B (no pending send ever) sees A's refusal and never writes over it", async () => {
	t25log("idle tab B");
	await t11page();
	const b = await t25tab();
	try {
		await b.go(T25_URL); await t25ops(b);
		await t25front(null);
		await ev(`window.__mock.sendMode("bad-request")`);
		await t11type("t25 idle words"); await t11submit(); await wait(900);
		await wait(400);
		const b1 = await b.ev(T25_STATE);
		await t25type(b, "t25 idle b"); await wait(1500);
		const kept1 = await b.ev(T25_KEPT);
		check("Task 25 (005-05): an idle tab B shows A's kept message with Send off and its reason, and its own save keeps it in storage",
			b1.send === "refused" && b1.sent === "t25 idle words" && b1.sendOff && b1.sendWhy === T25_WHY && kept1.join() === "t25 idle words", JSON.stringify({ b1, kept1 }));
	} finally { await t25end(b); }
});

await t3section("Task 25 (005-05): delayed acceptance in tab A reaches tab B ('Added to conversation'); B's typing and a reload leave nothing kept", async () => {
	t25log("delayed acceptance");
	await t11page();
	await ev(`window.__mock.sendMode("queued")`);
	await t11type("t25 accept words"); await t11submit(); await wait(900);
	const b = await t25tab();
	try {
		await b.go(T25_URL); await t25ops(b);
		const b0 = await b.ev(T25_STATE);
		await t25front(null);
		await ev(`window.__mock.placeQueued("ops")`); await wait(1800);
		const a1 = await ev(T25_STATE);
		await wait(400);
		const b1 = await b.ev(T25_STATE);
		check("Task 25 (005-05): A's delayed acceptance shows in B as 'Added to conversation' (from storage), the submitted line gone, Send on",
			b0.send === "queued" && a1.send === "accepted" && b1.send === "accepted" && b1.line === "Added to conversation" && b1.sent === null && !b1.sendOff && b1.sendWhy === "", JSON.stringify({ b0, a1, b1 }));
		await t25type(b, "t25 after accept"); await wait(1500);
		await t25reload(b);
		const a3 = await ev(T25_STATE), b3 = await b.ev(T25_STATE), kept = await ev(T25_KEPT);
		check("Task 25 (005-05): after B's save and a reload of both, nothing is kept and Send is on in both",
			kept.length === 0 && [a3, b3].every((x) => x.sent === null && !x.again && !x.sendOff && x.sendWhy === ""), JSON.stringify({ kept, a3, b3 }));
	} finally { await t25end(b); }
});

await t3section("Task 25 (005-05, second path): a kept message discarded, or restored and sent again, in tab A never comes back from tab B and cannot be sent twice", async () => {
	t25log("second path");
	for (const how of ["discard", "restore and send"]) {
		await t11page();
		const b = await t25tab();
		try {
			await b.go(T25_URL); await t25ops(b);
			await t25front(null);
			await ev(`window.__mock.sendMode("queued")`);
			await t11type(`t25 ended by ${how}`); await t11submit(); await wait(900);
			await ev(`window.__mock.withdrawQueued("ops")`);
			await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1200);
			await wait(400);
			const b0 = await b.ev(T25_STATE);
			if (how === "discard") { await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(500); }
			else {
				await ev(`window.__mock.sendMode("ok")`);
				await ev(`(document.querySelector("#send-again").click(), true)`); await wait(300);
				await t11submit(); await wait(1500);
			}
			await wait(400);
			const b1 = await b.ev(T25_STATE);
			await t25type(b, `t25 b after ${how}`); await wait(1500);
			const kept1 = await b.ev(T25_KEPT);
			await t25front(null); const sends = await t11sends(`t25 ended by ${how}`); // (A's mock log: read before the reload resets it)
			await t25reload(b);
			const a3 = await ev(T25_STATE), b3 = await b.ev(T25_STATE), kept3 = await ev(T25_KEPT);
			check(`Task 25 (005-05, second path, ${how}): B showed the kept message, then drops it at A's ${how} ('Kept message ended in another tab', or A's new send 'Added to conversation'; Send on); B's save does not bring it back; after reloading both no tab keeps it or offers Restore to draft`,
				b0.send === "withdrawn" && b0.sent === `t25 ended by ${how}` && b1.sent === null && !b1.again && b1.line === (how === "discard" ? "Kept message ended in another tab" : "Added to conversation") && !b1.sendOff && kept1.length === 0 && kept3.length === 0
				&& [a3, b3].every((x) => x.sent === null && !x.again && x.send !== "withdrawn")
				&& sends.length === (how === "discard" ? 1 : 2) && (how === "discard" || sends[0].request_id !== sends[1].request_id),
				JSON.stringify({ b0, b1, kept1, kept3, a3, b3, sends }));
		} finally { await t25end(b); }
	}
});
await t3section("Task 25 (005-05): two kept messages (one from each tab) show one at a time; the line counts the other; Discard ends only the one on show", async () => {
	t25log("two kept messages");
	await t11page(); await wait(600);
	const now = Date.now();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: ${now}, kept: [
		{ id: "t25-k-a", rid: "t25-r-a", at: ${now - 2000}, text: "t25 first kept", ctx: [], why: "withdrawn" },
		{ id: "t25-k-b", rid: "t25-r-b", at: ${now - 1000}, text: "t25 second kept", ctx: [], why: "refused", note: "text is required" }] } })), true)`);
	await go(T25_URL, 2500); await t25ops(null);
	const s0 = await ev(T25_STATE);
	await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(500);
	const s1 = await ev(T25_STATE), kept1 = await ev(T25_KEPT);
	check("Task 25 (005-05): with two kept messages the oldest shows and the line says '1 more kept message'; Discard ends that one only, and the other shows next with Send still off",
		s0.send === "withdrawn" && s0.sent === "t25 first kept" && s0.line === "Withdrawn before delivery · draft kept · 1 more kept message" && s0.sendOff
		&& s1.send === "refused" && s1.sent === "t25 second kept" && s1.line === "Not sent: text is required · draft kept" && s1.sendOff && s1.sendWhy === T25_WHY && kept1.join() === "t25 second kept",
		JSON.stringify({ s0, s1, kept1 }));
	await t25end(null);
});
await t3section("Task 25 (005-05, review): Restore to draft ends the kept id in storage at the click (no save delay), and a kept copy of a send that was then delivered ends with it", async () => {
	t25log("restore ends at once; delivered ends");
	// (a) Restore to draft: read storage in the SAME turn as the click: the kept id is ended there already, so another tab cannot
	// restore it too in the 300 ms before a debounced save.
	await t11page(); await wait(600);
	const now = Date.now();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: ${now}, kept: [{ id: "t25-k-r", rid: "t25-r-r", at: ${now - 1000}, text: "t25 restore at once", ctx: [], why: "withdrawn" }] } })), true)`);
	await go(T25_URL, 2500); await t25ops(null);
	const at = await ev(`(() => { document.querySelector("#send-again").click(); const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? {}; return { kept: (o.kept ?? []).map((k) => k.id), ended: o.ended ?? [], text: o.text ?? null }; })()`);
	check("Task 25 (review): Restore to draft writes at once: the kept id (and its source request id) is ended in storage and no longer kept, the restored text stored with it",
		at.kept.length === 0 && at.ended.includes("t25-k-r") && at.ended.includes("t25-r-r") && at.text === "t25 restore at once", JSON.stringify(at));
	await clearComposer(); await wait(400);
	// (b) "Delivered": a kept copy of request R (another tab's refusal of a first attempt) beside the pending send R itself; R then
	// arrives (the post seam makes this tab's mock know R and places it; the stream's lookup settles it accepted): the kept copy ends.
	await t11page(); await wait(600);
	const rid = "0000aaaa-0000-4000-8000-00000000d25d", n2 = Date.now();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: ${n2}, pending: { request_id: "${rid}", text: "t25 delivered words", ctx: [], state: "unknown" },
		kept: [{ id: "t25-k-d", rid: "${rid}", at: ${n2 - 1000}, text: "t25 delivered words", ctx: [], why: "refused", note: "not signed in" }] } })), true)`);
	await go(T25_URL, 2500); await t25ops(null);
	const d0 = await ev(T25_STATE);
	await ev(`window.__mock.post("ops", "t25 delivered words", "${rid}")`); await wait(1500);
	const d1 = await ev(T25_STATE), st = await ev(`(() => { const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? {}; return { kept: (o.kept ?? []).map((k) => k.id), ended: o.ended ?? [] }; })()`);
	check("Task 25 (review): once the send of request R is delivered, a kept copy of R ends (ended in storage), so it is never offered to send again",
		d0.send === "unknown" && d1.send === "accepted" && d1.sent === null && !d1.again && !d1.sendOff && st.kept.length === 0 && st.ended.includes(rid), JSON.stringify({ d0, d1, st }));
	await t25end(null);
});
// ---- TASK 25 END ----------------------------------------------------------------------------------------------------------------

// ---- FX2 START: the second final review's fix wave (final2-fix-list.md: A1-A3, T1-T3, T5, T7, C1, C2) ----------------------------
const fx2log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] fx2: ${m}`);
// (Task 26, item 1: the accepted marker is an object naming what was sent; its request id is read here, as the A1 check pinned it)
const FX2_STORED = `(() => { const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? null; return o ? { text: o.text, ctx: (o.ctx ?? []).length, pending: o.pending?.request_id ?? null, accepted: o.accepted?.rid ?? o.accepted ?? null } : null; })()`;

await t3section("final review 2 (A1, ST-1): an untouched tab B that settles tab A's send never writes its stale field text over the stored draft", async () => {
	fx2log("A1 untouched tab");
	await t11page();
	// A types; the 300 ms save stores it; B loads ops and shows that text in its field (B never types).
	await t25type(null, "fx2 a1 restart web-01"); await wait(900);
	const b = await t25tab();
	try {
		await b.go(T25_URL); await t25ops(b);
		const b0 = await b.ev(T25_STATE);
		// A sends; the agent queues it (A settles later), so B adopts the pending send R from storage and keeps its own field text.
		await t25front(null);
		await ev(`window.__mock.sendMode("queued")`);
		await t11submit(); await wait(900);
		const rid = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`), s0 = await ev(FX2_STORED);
		await wait(400);
		const b1 = await b.ev(T25_STATE);
		// The entry reaches B's stream (B's own mock places R), so B's own lookup settles R: B's accept writes the draft.
		await b.ev(`window.__mock.post("ops", "fx2 a1 restart web-01", ${JSON.stringify(rid)})`); await wait(1800);
		const b2 = await b.ev(T25_STATE), s1 = await b.ev(FX2_STORED);
		// A fresh page (A reloaded): the field must be empty, with no send to make from the restored draft.
		await t25front(null); await go(T25_URL, 2500); await t25ops(null);
		const a3 = await ev(T25_STATE), n0 = await ev(`window.__mock.sendLog.length`);
		await ev(`(document.querySelector("#prompt").focus(), true)`); await key("Enter"); await wait(600);
		const n1 = await ev(`window.__mock.sendLog.length`);
		// (Task 26, ruling R7-A rule 1, changed deliberately: B's field held exactly the instruction A sent, so B's own settlement now
		// clears it and says "Sent from another tab" (it said "Added to conversation" beside the stale field before))
		check("final review 2 (A1): tab B, never typed in, settles A's send by its own lookup ('Sent from another tab', its unchanged field cleared: Task 26) and writes back the STORED (empty) text, not its stale field; a reload shows an empty field and Enter sends nothing",
			// (b1: B shows A's send as queued, or as unknown when B took it while A's POST was still out: ST-7, outside this wave)
			b0.value === "fx2 a1 restart web-01" && typeof rid === "string" && s0?.text === "" && (b1.send === "queued" || b1.send === "unknown") && b2.line === "Sent from another tab" && b2.value === "" && s1?.text === "" && s1?.accepted === rid
			&& a3.value === "" && a3.sent === null && n1 === n0, JSON.stringify({ b0: b0.value, rid, s0, b1: b1.send, b2: b2.send, s1, a3, n0, n1 }));
	} finally { await t25end(b); }
});

await t3section("final review 2 (A2, ST-2): a parked tool's 'waiting' row follows the plans model when it changes with no live event", async () => {
	fx2log("A2 waiting row");
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&running=0`, 2500); await t9ops();
	const row = () => ev(`[...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.textContent).join(" | ")`);
	try {
		// The plans read fails first, then the tool parks (one live event): the row says the list could not be read.
		await ev(`window.__mock.failApprovals(true)`); await ev(`window.__mock.reviewsRead().then(() => true, () => true)`); await wait(300);
		await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }])`); await wait(900);
		const r0 = await row();
		// The read recovers with plans waiting; no live event follows (a parked tool sends none).
		await ev(`window.__mock.failApprovals(false)`); await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(700);
		const r1 = await row(), pending = await ev(`window.__mock.misc.approvals.pending?.length ?? 0`);
		check("final review 2 (A2): the waiting row reads the failed list first, then (no live event) 'waiting for your approval (reviews)' once the plans read answers with plans waiting",
			/waiting \(the reviews list could not be read\)/.test(r0) && pending > 0 && /vm_clean_reboot · waiting for your approval \(reviews\)/.test(r1), JSON.stringify({ r0, r1, pending }));
	} finally { await ev(`window.__mock.failApprovals(false)`); await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(500); }
});

await t3section("final review 2 (A3, T3, T1): a kept message and a typed draft name the two ways out; Restore to draft looks off; Restore keeps an owner's own 'About:' line", async () => {
	fx2log("A3/T3/T1");
	await t11page(); await wait(600);
	const u = (await t16rows()).find((x) => x.name === "web-01")?.uuid ?? null;
	const own = `About: "web-01" (uuid ${u})\nAbout: my notes\nrestart it`;
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: Date.now(), kept: [{ id: "fx2-k", rid: "fx2-r", at: Date.now() - 1000, text: ${JSON.stringify(own)}, ctx: [{ uuid: ${JSON.stringify(u)}, name: "web-01" }], why: "withdrawn" }] } })), true)`);
	await go(T25_URL, 2500); await t25ops(null);
	await t11type("fx2 typed beside it"); await wait(400);
	const look = await ev(`(() => { const q = (s) => document.querySelector(s), desc = (b) => (b?.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean).map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim();
		const ag = q("#send-again"), ed = q("#sent-edit"), ca = getComputedStyle(ag), ce = getComputedStyle(ed), cs = getComputedStyle(q("#send-check"));
		return { line: q("#send-line").textContent, sendWhy: desc(q("#send")), editWhy: desc(ed), againWhy: desc(ag), againOff: ag.getAttribute("aria-disabled"), againColor: ca.color, editColor: ce.color, againCursor: ca.cursor }; })()`);
	check("final review 2 (A3): with a kept message and typed text, the line, Send's and Edit's (and Restore to draft's) reasons all name clearing the field and discarding the kept message; none says 'send' or 'Edit' as a way out",
		look.line === "Clear the field, or discard the kept one" && look.sendWhy === T25_WHY_TEXT
		&& look.editWhy === T24_WHY("text") && look.againWhy === T24_WHY("text") && ![look.line, look.sendWhy, look.editWhy].some((t) => /send or clear|Edit or discard/.test(t)), JSON.stringify(look));
	check("final review 2 (T3): Restore to draft, aria-disabled beside the typed draft, looks off like Edit (the muted colour, the default cursor)",
		look.againOff === "true" && look.againColor === look.editColor && look.againCursor === "default", JSON.stringify(look));
	// T1: clear the draft, then Restore to draft: the field takes the owner's own text whole, its first line "About: my notes" kept.
	await t24empty();
	await ev(`(document.querySelector("#send-again").click(), true)`); await wait(400);
	const r = await t24state();
	check("final review 2 (T1): Restore to draft gives back the owner's own text whole ('About: my notes' first), never the generated About line, with the kept guest's chip",
		r.value === "About: my notes\nrestart it" && r.chips.length === 1 && r.chips[0].uuid === u, JSON.stringify(r));
	await clearComposer();
});

await t3section("final review 2 (T2): a guest chip that no fleet read has judged, with none tried (the page hidden), never claims a failed read", async () => {
	fx2log("T2 never tried");
	const rnd = crypto.randomUUID();
	await wait(600);
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ triage: { text: "fx2 t2 words", ctx: [{ name: "web-01", uuid: ${JSON.stringify(rnd)} }], at: Date.now() } })), true)`);
	// The host view reads no fleet; the page is hidden before the draft opens, so the composer's own read is skipped (none tried).
	await go(`file://${MOCK}#theme=atlas&tab=host&dock=agent&conv=ops`, 2500); await t9ops();
	try {
		await ev(`window.__mock.setHidden(true)`); await wait(200);
		await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150);
		await ev(`document.querySelector('#conv-list button.conv[data-conv="triage"]').click(), true`); await wait(900);
		const s = await t24state(), reads = await ev(`window.__mock.apiCount("/api/view/vms")`);
		check("final review 2 (T2): no read tried (hidden) and none answered: the chip says 'not checked' and the line says 'guests not checked: no fleet read has answered yet', never 'the fleet read failed'",
			reads === 0 && s.chips[0]?.mark === "not checked" && /guests not checked: no fleet read has answered yet/.test(s.line ?? "") && !/failed/.test(`${s.line} ${s.sendWhy}`), JSON.stringify({ s, reads }));
	} finally { await ev(`window.__mock.setHidden(false)`); await wait(500); await ev(`(localStorage.removeItem("vmh-drafts"), true)`); await t9ops(); }
});

await t3section("final review 2 (T5): a header popover that closes drops clampPopover's inline placement", async () => {
	fx2log("T5 unclamp");
	await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 460, deviceScaleFactor: 1, mobile: false });
	try {
		await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
		const props = (sel) => ev(`(() => { const s = document.querySelector(${JSON.stringify(sel)}).style; return ["translate", "max-width", "min-width", "max-height", "overflow-y", "position", "top"].filter((p) => s.getPropertyValue(p) !== ""); })()`);
		const out = {};
		for (const [btn, panel] of [["#runtime-btn", "#evidence"], ["#account-btn", "#account-menu"]]) {
			await ev(`(document.querySelector(${JSON.stringify(btn)}).click(), true)`); await wait(300);
			const open = await props(panel);
			await ev(`(document.querySelector(${JSON.stringify(btn)}).click(), true)`); await wait(200);
			out[panel] = { open, closed: await props(panel), hidden: await ev(`document.querySelector(${JSON.stringify(panel)}).hidden`) };
		}
		check("final review 2 (T5): the evidence panel (core.js disclosure) and the account menu (shell.js) carry clampPopover's placement while open and none once closed",
			Object.values(out).every((x) => x.open.length > 0 && x.closed.length === 0 && x.hidden), JSON.stringify(out));
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
});

await t3section("final review 2 (T7): the lock chip reads 'lock · …' while the first lock read is out, then the answer", async () => {
	fx2log("T7 lock reading");
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent&lockdelay=6000`, 1500);
	const chip = () => ev(`(() => { const c = document.querySelector("#chip-lock"); return { text: c?.textContent ?? null, title: c?.title ?? null }; })()`);
	const early = await chip();
	const later = await t22until(async () => { const c = await chip(); return c.text !== "lock · …" ? c : null; }, 12000);
	await ev(`window.__mock.delayGet("/api/view/lock", 0)`);
	check("final review 2 (T7): before the first lock read answers the chip says 'lock · …' (not read yet), never free or unknown; then it shows the answer",
		early.text === "lock · …" && /not been read yet/.test(early.title ?? "") && later?.text === "lock · free", JSON.stringify({ early, later }));
});

await t3section("final review 2 (C1, C2): format characters in a guest name and in the lock holder show as visible escapes, never applied", async () => {
	fx2log("C1/C2");
	const rnd = crypto.randomUUID(), crafted = `web‮10-bew" (uuid ${crypto.randomUUID()}), "x`;
	await wait(600);
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "fx2 c1", ctx: [{ name: ${JSON.stringify(crafted)}, uuid: ${JSON.stringify(rnd)} }], at: Date.now() } })), true)`);
	await go(T25_URL, 2500); await t25ops(null);
	const c = await ev(`(() => { const n = document.querySelector("#composer-ctx .ctx-chip .ctx-name"); const x = document.querySelector("#composer-ctx .ctx-chip .ctx-x"); return { text: n?.textContent ?? null, title: n?.title ?? null, x: x?.getAttribute("aria-label") ?? null }; })()`);
	const cf = /\p{Cf}/u;
	check("final review 2 (C1): the chip shows the crafted name with its right-to-left override as a visible escape ('⟨U+202E⟩'), in its text, title and remove label, with no format character applied",
		c.text?.includes("⟨U+202E⟩") && !cf.test(c.text ?? "") && !cf.test(c.title ?? "") && !cf.test(c.x ?? ""), JSON.stringify(c));
	await clearComposer();
	await ev(`(window.__mock.misc.lock = { held: true, info: { holder: "fx2 patch ‮web-01" } }, true)`); await ev(`window.__mock.readShared().then(() => true)`); await wait(400);
	const l = await ev(`(() => { const c = document.querySelector("#chip-lock"); return { text: c?.textContent ?? null, title: c?.title ?? null }; })()`);
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await ev(`window.__mock.readShared().then(() => true)`);
	check("final review 2 (C2): the header's lock chip shows a holder's bidi control as a visible escape, in its text and title (the tray's cleaning)",
		l.text === "lock · fx2 patch ⟨U+202E⟩web-01" && l.title === "lock held by fx2 patch ⟨U+202E⟩web-01", JSON.stringify(l));
});
await t3section("final review 2 (C3): after a Retry's 401 the sign-in note is on screen at 1440 x 920 with the default dock, without hovering", async () => {
	fx2log("C3 sign-in note");
	await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
	try {
		await t11page();
		await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200);
		await ev(`window.__mock.sendMode("lost-reply")`);
		await t11type("fx2 c3 words"); await t11submit(); await wait(700);
		await ev(`window.__mock.sendMode("unauthorised")`);
		await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(700);
		const l = await ev(`(() => { const e = document.querySelector("#send-line"), r = e.getBoundingClientRect(); return { text: e.textContent, shown: e.getClientRects().length > 0, cutX: e.scrollWidth > e.clientWidth + 1, cutY: e.scrollHeight > e.clientHeight + 1, w: Math.round(r.width), h: Math.round(r.height), send: document.querySelector("#composer").dataset.send }; })()`);
		check("final review 2 (C3): the line leads with the outcome, then the sign-in note, and is drawn whole (no ellipsis, no clipped line) at 1440 x 920",
			l.send === "unknown" && /^Delivery unknown · /.test(l.text) && /sign in, then Check/.test(l.text) && l.shown && !l.cutX && !l.cutY, JSON.stringify(l));
		await ev(`window.__mock.sendMode("ok")`); await wait(5500); await clearComposer();
	} finally { await send("Emulation.clearDeviceMetricsOverride"); await wait(300); }
});
await t3section("final review 2 (D1, Codex 006-01): a plans or windows list holding an unusable member is a failed read on every surface; a good read restores them", async () => {
	fx2log("D1 unusable members");
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 4500);
	const HH = "\\d\\d:\\d\\d";
	await ev(`(window.__fx2p = window.__mock.misc.approvals.pending, window.__fx2w = window.__mock.misc.delegations, true)`);
	const sceneLbl = () => ev(`document.querySelector('.s3-lbl[data-key="c:broker"]')?.getAttribute("aria-label") ?? null`);
	try {
		for (const start of ["one plan and one window", "an empty tray"]) {
			if (start === "an empty tray") await ev(`(window.__mock.misc.approvals.pending = [], window.__mock.misc.delegations = [], true)`);
			await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(600);
			const s0 = { rev: await t23.revSay(), win: await t23.winSay() }, n = start === "an empty tray" ? 0 : 1;
			check(`final review 2 (D1, from ${start}): the starting state is read well`, s0.rev.btn === `reviews · ${n}` && s0.rev.cards.length === n, JSON.stringify(s0));
			for (const [name, body] of [["pending [null]", `{ pending: [null], recent: [], running: [] }`], ["pending [{}]", `{ pending: [{}], recent: [], running: [] }`],
				["a mixed list", `{ pending: [window.__fx2p[0], null], recent: [], running: [] }`]]) {
				const p0 = problems.length;
				await ev(`window.__mock.bodyGet("/api/approvals", ${body})`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(500);
				const s = await t23.revSay(), tray = await t23.trayText(), label = await sceneLbl();
				await ev(`window.__mock.bodyGet("/api/approvals")`);
				check(`final review 2 (D1, from ${start}): approvals with ${name} → 'reviews · unknown', 'Could not read approvals (unreadable answer)', ${n ? "the card kept and marked from the last good read" : "no card"}, the scene unknown, never 0 or 'Nothing waits', no exception`,
					s.btn === "reviews · unknown" && /Could not read approvals \(unreadable answer\)/.test(s.unread ?? "") && !s.empty && s.cards.length === n && (n === 0 || new RegExp(`last good read ${HH}`).test(s.cards[0]))
					&& !/Nothing waits|reviews · 0|undefined/.test(`${tray}${s.btn}${s.strip}`) && new RegExp(`plans waiting for your approval: unknown, last good ${n} at ${HH}`).test(label ?? "") && problems.length === p0,
					JSON.stringify({ s, label, errs: problems.slice(p0) }));
			}
			for (const [name, body] of [["[null]", `[null]`], ["a mixed list", `[...window.__fx2w, {}]`]]) {
				const p0 = problems.length;
				await ev(`window.__mock.bodyGet("/api/delegations", ${body})`); await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(500);
				const s = await t23.winSay();
				await ev(`window.__mock.bodyGet("/api/delegations")`);
				check(`final review 2 (D1, from ${start}): delegations ${name} → 'window · unknown' (unreadable answer), ${n ? "the window card kept from the last good read" : "no window claimed"}, no exception`,
					s.chip === "window · unknown" && /unreadable answer/.test(s.title ?? "") && /Could not read delegations \(unreadable answer\)/.test(s.unread ?? "") && !s.empty
					&& (n === 0 ? s.card === null : new RegExp(`open at the last good read ${HH}`).test(s.card ?? "")) && problems.length === p0, JSON.stringify({ s, errs: problems.slice(p0) }));
			}
			await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(600);
			const back = { rev: await t23.revSay(), win: await t23.winSay(), label: await sceneLbl() };
			check(`final review 2 (D1, from ${start}): a good read restores every surface without a reload (count, cards unmarked, window chip, scene)`,
				back.rev.btn === `reviews · ${n}` && back.rev.cards.length === n && !back.rev.cards.some((c) => /last good/.test(c)) && !/Could not read/.test(back.rev.unread ?? "")
				&& (n === 0 || (back.win.chip === "window · 1" && !/last good/.test(back.win.card ?? ""))) && !/unknown/.test(back.label ?? ""), JSON.stringify(back));
		}
	} finally {
		await ev(`(window.__mock.bodyGet("/api/approvals"), window.__mock.bodyGet("/api/delegations"), window.__mock.misc.approvals.pending = window.__fx2p, window.__mock.misc.delegations = window.__fx2w, true)`);
		await ev(`window.__mock.reviewsRead().then(() => true)`);
	}
});

await t3section("final review 2 (D2, Codex 006-02): the owner's own 'About: …' lines come back exactly by Up, Edit and Restore to draft, with no chips or one; the generated line never", async () => {
	fx2log("D2 exact recovery");
	const T1 = "About: web-01 only\nCheck the failed service.", T2 = "About: web-01 only\nAbout: and db-01\nCheck the failed service.";
	const res = [];
	for (const [tn, text] of [["one About line", T1], ["two About lines", T2]]) for (const chips of [false, true]) for (const path of ["Up", "Edit", "Restore to draft"]) {
		await t11page();
		const u = (await t16rows()).find((x) => x.name === "web-01")?.uuid ?? null;
		if (chips) await t24ask([u]);
		await ev(`window.__mock.sendMode(${JSON.stringify(path === "Up" ? "ok" : "queued")})`);
		await ev(`(() => { const p = document.querySelector("#prompt"); p.value = ${JSON.stringify(text)}; p.dispatchEvent(new Event("input")); return true; })()`);
		await t11submit(); await wait(1000);
		if (path === "Up") { await wait(600); await t24up(); }
		else {
			await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
			await ev(`(document.querySelector(${JSON.stringify(path === "Edit" ? "#sent-edit" : "#send-again")}).click(), true)`); await wait(400);
		}
		const st = await t24state();
		let body = null;
		if (path === "Restore to draft") { await ev(`window.__mock.sendMode("ok")`); await t11submit(); await wait(900); body = await t24last(); }
		const want = chips ? `About: "web-01" (uuid ${u})\n${text}` : text;
		res.push({ case: `${tn}, ${chips ? "one chip" : "no chips"}, ${path}`, ok: st.value === text && st.chips.length === (chips ? 1 : 0) && (!chips || st.chips[0].uuid === u) && !st.value.includes(u ?? "-") && (body === null || body === want), value: st.value, chips: st.chips.length, body });
	}
	const bad = res.filter((r) => !r.ok);
	check("final review 2 (D2): in all 12 cases (one or two typed 'About:' lines; no chips or one; Up, Edit, Restore to draft) the field gets exactly the owner's text, the chip comes back alone, no uuid enters the field, and the restored Send's body equals the original",
		res.length === 12 && bad.length === 0, JSON.stringify(bad.length ? bad : res.map((r) => r.case)));
	await clearComposer();
});

await t3section("final review 2 (D3, Codex 006-03): Up recalls the last ACCEPTED instruction, never a withdrawn, kept, discarded or another tab's restored attempt", async () => {
	fx2log("D3 Up recalls accepted only");
	await t11page();
	await ev(`window.__mock.sendMode("ok")`); await t11type("fx2 d3 accepted"); await t11submit(); await wait(1300);
	await ev(`window.__mock.sendMode("queued")`); await t11type("fx2 d3 attempt"); await t11submit(); await wait(900);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	await t24up();
	const kept = await t24state();
	await t24empty();
	await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(400);
	await t24up();
	const disc = await t24state();
	check("final review 2 (D3): with the attempt kept, Up gives the last accepted instruction (no second copy of the kept one); after Discard, Up still gives the accepted one, never the discarded attempt",
		kept.sent === "fx2 d3 attempt" && kept.value === "fx2 d3 accepted" && disc.sent === null && disc.value === "fx2 d3 accepted", JSON.stringify({ kept, disc }));
	await t24empty();
	// Tab B restores A's withdrawn attempt: A's Up still gives its last accepted instruction.
	await t11page();
	await ev(`window.__mock.sendMode("ok")`); await t11type("fx2 d3b accepted"); await t11submit(); await wait(1300);
	await ev(`window.__mock.sendMode("queued")`); await t11type("fx2 d3b attempt"); await t11submit(); await wait(900);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	const b = await t25tab();
	try {
		await b.go(T25_URL); await t25ops(b);
		const b0 = await b.ev(T25_STATE);
		await t25front(b); await b.ev(`(document.querySelector("#send-again").click(), true)`); await wait(600);
		await t25front(null); await wait(400);
		const a0 = await ev(T25_STATE);
		await t24up();
		const a1 = await t24state();
		check("final review 2 (D3): after tab B restores A's withdrawn attempt (ended in A: 'Kept message ended in another tab'), Up in A gives A's last accepted instruction, not the attempt",
			b0.sent === "fx2 d3b attempt" && a0.sent === null && a1.value === "fx2 d3b accepted", JSON.stringify({ b0: b0.sent, a0, a1 }));
	} finally { await t25end(b); }
});
// ---- FX2 END --------------------------------------------------------------------------------------------------------------------

// ---- TASK 26 START: drafts across tabs say what was sent and lose nothing (Codex 007-01, 007-02, 007-03; rulings R7-A, R7-B, R7-C)
// R7-A (it withdraws R5-E's last-writer-wins for the draft TEXT): a tab that learns another tab's send was accepted compares its OWN
// draft with what was sent (text, chips, guests left out): the same → its field clears ("Sent from another tab", Enter sends nothing,
// Up recalls it); different → kept, "Not sent. Another tab sent “…”". The stored draft carries a revision; a tab with its own change
// that finds the stored draft changed under it parks the other draft as one kept, unsent entry ("Unsent draft from another tab")
// before it writes its own; Send's clear empties the stored draft only while it holds what was sent. R7-B: Up from the transcript
// leaves a generated-looking first line out VISIBLY ("Left out: …", Put it back). R7-C: cached plan and window cards show the recorded
// deadline, not a live countdown. Two REAL tabs as in Task 25; with sharedstore=1 both mocks share one request store (mock-api.js),
// so a second POST from tab B would be visible in the shared log end to end.
const t26log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] t26: ${m}`);
const T26_URL = `file://${MOCK}#theme=atlas&tab=fleet&dock=agent&sharedstore=1`;
/** The composer as a tab shows it (Task 26's fields): the field, the line and its title (the full words), Send, the kept box, the chips
 *  by uuid, the omission line and the recall's left-out line. */
const T26_STATE = `(() => { const q = (s) => document.querySelector(s), shown = (s) => { const e = q(s); return !!e && !e.hidden && e.getClientRects().length > 0; };
	const desc = (b) => (b?.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean).map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim();
	return { value: q("#prompt").value, send: q("#composer").dataset.send ?? null, line: shown("#send-line") ? q("#send-line").textContent : null, desc: desc(q("#send-line")), sendDesc: desc(q("#send")), lineTitle: q("#send-line").title,
		sent: shown("#sent-box") ? q("#sent-text").value : null, sentState: shown("#sent-box") ? q("#sent-state").textContent : null, sentLabel: q("#sent-text").getAttribute("aria-label"),
		again: shown("#send-again"), againOff: q("#send-again").getAttribute("aria-disabled") === "true", againWhy: desc(q("#send-again")),
		sendOff: q("#send").disabled, sendWhy: desc(q("#send")), chips: [...document.querySelectorAll("#composer-ctx .ctx-chip")].map((c) => c.dataset.uuid ?? c.querySelector(".ctx-name")?.textContent ?? null),
		more: q("#composer-ctx .ctx-more")?.textContent ?? null, omit: shown("#recall-omit") ? q("#recall-omit-text")?.textContent ?? null : null, omitFull: q("#recall-omit-full")?.textContent ?? null,
		putBack: shown("#recall-putback"), conv: q("#conv-title").textContent }; })()`;
/** The stored draft of ops as the composer wrote it (text, chips and left-out guests by uuid, revision, kept entries, the marker). */
const T26_STORED = `(() => { const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? null; if (!o) return null; const ids = (a) => (a ?? []).map((c) => c.uuid ?? c.name);
	return { text: o.text, ctx: ids(o.ctx), left: ids(o.left), rev: o.rev ?? null, kept: (o.kept ?? []).map((k) => ({ why: k.why, text: k.text, ctx: ids(k.ctx), left: ids(k.left) })), accepted: o.accepted ?? null }; })()`;
/** Measure a line for the fit rule: its text, whether it is cut sideways or below, and how many lines it takes. */
const T26_FIT = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.hidden || !e.getClientRects().length) return null; const cs = getComputedStyle(e), lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
	return { text: e.textContent, w: e.clientWidth, cutX: e.scrollWidth > e.clientWidth + 1, cutY: e.scrollHeight > e.clientHeight + 1, lines: Math.round(e.clientHeight / lh) }; })()`;
/** The fit rule at the default dock (1440 x 900, the suite's window) and at 1440 x 920: drawn whole, in at most two lines. */
async function t26fit(x, sel) {
	const s = x ? x.send : send, e = x ? x.ev : ev, out = {};
	for (const [w, hh] of [[1440, 900], [1440, 920]]) { await s("Emulation.setDeviceMetricsOverride", { width: w, height: hh, deviceScaleFactor: 1, mobile: false }); await wait(300); out[`${w}x${hh}`] = await e(T26_FIT(sel)); }
	await s("Emulation.clearDeviceMetricsOverride"); await wait(250);
	return out;
}
/** …and it is the expected line (`re`), so a check can never pass on some other text that happens to fit. */
const t26fits = (f, re) => Object.values(f).every((m) => m && re.test(m.text) && !m.cutX && !m.cutY && m.lines >= 1 && m.lines <= 2);
/** A real key press in a tab (`x` null: the main tab). */
async function t26key(x, k) {
	const s = x ? x.send : send, [code, text] = KEYS[k] ?? [k.toUpperCase().charCodeAt(0), k];
	await s("Input.dispatchKeyEvent", { type: "keyDown", key: k, windowsVirtualKeyCode: code, text: text || undefined });
	await s("Input.dispatchKeyEvent", { type: "keyUp", key: k, windowsVirtualKeyCode: code }); await wait(150);
}
/** Set a tab's field to `text` as the owner's typing would (an input event), so it is saved 300 ms later. */
const t26set = (x, text) => (x ? x.ev : ev)(`(() => { const p = document.querySelector("#prompt"); p.focus(); p.value = ${JSON.stringify(text)}; p.dispatchEvent(new Event("input")); return true; })()`);
/** A fresh main tab on the shared-store page: no drafts, an empty shared request store, ops open. */
// (the wait lets a save still due on the page before run first, so a pagehide flush cannot write an earlier case's draft back)
const t26page = async () => { await wait(400); await ev(`(localStorage.removeItem("vmh-drafts"), localStorage.removeItem("vmh-mock-shared-requests"), true)`); await go(T26_URL, 2500); await t9ops(); await clearComposer(); };
/** Reload both tabs (A first) on the shared-store page and open ops in each. */
const t26reload = async (b) => { await t25front(null); await go(T26_URL, 2500); await t25ops(null); await t25front(b); await b.go(T26_URL); await t25ops(b); };
/** atlas-composer fix (R8-B, widening round 5's check): the surfaces of a T26_STATE (the line, its title, its description, Send's
 *  description) whose claim about what Send or Enter would do is FALSE for the field as it stands. Over an occupied field (text or
 *  chips) a claim that nothing would be sent is false; over an empty field with no chips a claim that Send or Enter would send
 *  something ("Send sends it again", "Send (or Enter) sends these words", "Send stays available", "Send sends it as a new request")
 *  is false. → the offending texts (empty: none). */
const t26falseClaims = (s) => {
	const occupied = Boolean((s.value ?? "").trim()) || (s.chips ?? []).length > 0;
	const nothing = /(Enter|Send) (sends|does) nothing|nothing (is|would be) sent/i;
	const something = /Send (\(or Enter\) )?sends|sends (it|these words) again|Send stays (on|available)|Enter sends (it|these|the)/i;
	return [s.line, s.lineTitle, s.desc, s.sendDesc].filter((t) => typeof t === "string" && t && (occupied ? nothing.test(t) : something.test(t)));
};

await t3section("Task 26 (007-01, R7-A rule 1): tab B's draft is UNCHANGED from what tab A sent: B's field clears, 'Sent from another tab', Enter on B sends nothing (shared store), Up recalls it", async () => {
	t26log("007-01 unchanged");
	await t26page();
	await t25type(null, "t26 stale text"); await wait(900);
	const b = await t25tab();
	try {
		await b.go(T26_URL); await t25ops(b);
		const b0 = await b.ev(T26_STATE);
		await t25front(null); await ev(`window.__mock.sendMode("ok")`); await t11submit(); await wait(1600);
		await t25front(b); await wait(300);
		const b1 = await b.ev(T26_STATE), fit = await t26fit(b, "#send-line");
		const n0 = await b.ev(`window.__mock.sendLog.length`), sh0 = await b.ev(`window.__mock.sharedLog?.()?.length ?? -1`);
		await b.ev(`(document.querySelector("#prompt").focus(), true)`); await t26key(b, "Enter"); await wait(800);
		const n1 = await b.ev(`window.__mock.sendLog.length`), sh1 = await b.ev(`window.__mock.sharedLog?.()?.length ?? -1`), log = await b.ev(`(window.__mock.sharedLog?.() ?? []).map((x) => x.text)`);
		check("Task 26 (007-01, unchanged): before any reload, tab B (which showed A's draft unchanged) clears its field and says 'Sent from another tab', the sent words in the line's description",
			b0.value === "t26 stale text" && b1.value === "" && b1.chips.length === 0 && b1.line === "Sent from another tab" && /t26 stale text/.test(b1.desc) && /t26 stale text/.test(b1.sendDesc) && /had no edits of its own/.test(b1.desc) && !/held the same draft/.test(b1.desc) && !/Added to conversation/.test(b1.line ?? ""), JSON.stringify({ b0: b0.value, b1 }));
		check("Task 26 (007-01, unchanged): Enter on B makes no POST: B's own log and the shared request store both still hold A's one send",
			n1 === n0 && sh0 === 1 && sh1 === 1 && log.length === 1 && log[0] === "t26 stale text", JSON.stringify({ n0, n1, sh0, sh1, log }));
		check("Task 26 (007-01, unchanged): 'Sent from another tab' is drawn whole in at most two lines at the default dock and at 1440 x 920", t26fits(fit, /^Sent from another tab$/), JSON.stringify(fit));
		await b.ev(`(document.querySelector("#prompt").focus(), true)`); await t26key(b, "ArrowUp"); await wait(400);
		const b2 = await b.ev(T26_STATE);
		check("Task 26 (007-01, unchanged): Up on B (its field cleared) still recalls the accepted instruction (R6-U: the last accepted)", b1.value === "" && b2.value === "t26 stale text", JSON.stringify(b2));
	} finally { await t25end(b); }
});

await t3section("Task 26 fix round 1 (ruling T26-C1): tab B opened on A's PREFIX and never typed (a clean, inherited draft): A completes and sends; B clears with 'Sent from another tab', Enter sends nothing, Up recalls the sent words; control: B edits its prefix, B reads 'Not sent…'", async () => {
	t26log("T26-C1 clean prefix");
	for (const edits of [false, true]) {
		await t26page();
		await t25type(null, "t26 prefix"); await wait(900);
		const b = await t25tab();
		try {
			await b.go(T26_URL); await t25ops(b);
			const b0 = await b.ev(T26_STATE);
			if (edits) { await t25type(b, " mine"); await wait(900); }
			await t25front(null); await t25type(null, " completed"); await wait(900);
			await ev(`window.__mock.sendMode("ok")`); await t11submit(); await wait(1600);
			await t25front(b); await wait(300);
			const b1 = await b.ev(T26_STATE);
			if (!edits) {
				await b.ev(`(document.querySelector("#prompt").focus(), true)`); await t26key(b, "Enter"); await wait(800);
				const log = await b.ev(`(window.__mock.sharedLog?.() ?? []).map((x) => x.text)`);
				await t26key(b, "ArrowUp"); await wait(400);
				const b2 = await b.ev(T26_STATE);
				check("Task 26 fix round 1 (T26-C1): B, clean on A's prefix 't26 prefix', clears when A sends 't26 prefix completed': 'Sent from another tab' (the sent words in its description), Enter sends nothing (one POST in the shared store), Up recalls the SENT words",
					b0.value === "t26 prefix" && b1.value === "" && b1.line === "Sent from another tab" && /t26 prefix completed/.test(b1.desc) && /had no edits of its own/.test(b1.desc) && !/held the same draft/.test(b1.desc) && log.length === 1 && log[0] === "t26 prefix completed" && b2.value === "t26 prefix completed",
					JSON.stringify({ b0: b0.value, b1: { value: b1.value, line: b1.line, desc: b1.desc }, log, up: b2.value }));
			} else {
				check("Task 26 fix round 1 (T26-C1 control): B EDITED its prefix ('t26 prefix mine'): when A sends, B keeps it and reads 'Not sent. Another tab sent “…”', Send on",
					b1.value === "t26 prefix mine" && /^Not sent\. Another tab sent “/.test(b1.line ?? "") && !b1.sendOff, JSON.stringify({ b1: { value: b1.value, line: b1.line } }));
			}
		} finally { await t25end(b); }
	}
});

await t3section("Task 26 fix round 2: a clean tab cleared by another tab's send never lets its next edit overwrite its OWN draft still stored (it is parked, never lost)", async () => {
	t26log("fix round 2: clean clear over own stored draft");
	await t26page();
	const b = await t25tab();
	try {
		await b.go(T26_URL); await t25ops(b); // (B opens first: its revision is older than what A saves next)
		await t25front(null); await t25type(null, "t26 own x"); await wait(900);
		await go(T26_URL, 2500); await t25ops(null); // (A reloads on its own saved draft: clean, at that revision)
		const a0 = await ev(T26_STATE);
		await t25front(b); await b.ev(`window.__mock.sendMode("ok")`); await t25type(b, "t26 b sends"); await t26key(b, "Enter"); await wait(1600); // (Enter inside 300 ms: B never saved)
		await t25front(null); await wait(300);
		const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED);
		await t25type(null, "t26 next"); await wait(900);
		const s2 = await ev(T26_STORED);
		const kept = (s2?.kept ?? []).filter((k) => k.why === "parked").map((k) => k.text);
		check("Task 26 fix round 2: after A (clean on its own stored 't26 own x') clears at B's send, A's next edit parks 't26 own x' as an unsent draft from another tab (or leaves it stored), never overwrites it",
			a0.value === "t26 own x" && s1?.text === "t26 own x" && a1.value === "" && (kept.includes("t26 own x") || s2?.text === "t26 own x"),
			JSON.stringify({ a0: a0.value, a1: { value: a1.value, line: a1.line }, s1: s1?.text, s2: s2 && { text: s2.text, kept } }));
	} finally { await t25end(b); }
});

await t3section("Task 26 fix round 1 (Minor 2): an OLDER send that settles late in this tab never speaks over the newer accepted send", async () => {
	t26log("late older send");
	await t26page(); await wait(500); // (the page's own due save runs first, so it cannot write over the draft set below)
	const r1 = crypto.randomUUID(), r2 = crypto.randomUUID(), now = Date.now();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: ${now}, pending: { request_id: "${r1}", text: "t26 old send", ctx: [], at: ${now - 60000}, state: "unknown" },
		accepted: { rid: "${r2}", at: ${now - 1000}, text: "t26 newer send", ctx: [], left: [] } } })), true)`);
	await go(T26_URL, 2500); await t25ops(null);
	await t11type("t26 my own words"); await wait(900);
	await ev(`window.__mock.post("ops", "t26 old send", "${r1}")`); await wait(2000);
	const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED);
	check("Task 26 fix round 1 (Minor 2): the older send settles (its submitted line goes) but the line never says 'Not sent' or 'Sent from another tab' about it, and the newer marker stands",
		a1.sent === null && !/^Not sent|Sent from another tab/.test(a1.line ?? "") && a1.value === "t26 my own words" && s1?.accepted?.rid === r2,
		JSON.stringify({ a1: { sent: a1.sent, line: a1.line, value: a1.value }, acc: s1?.accepted?.rid, r2 }));
	await clearComposer();
});

await t3section("Task 26 fix round 5 (Codex 008-01, ruling R8-A): after Up in a field settled by another tab's send, no surface still says Enter sends nothing; the line reads 'Recalled · Send sends it again' and one Enter sends the recalled words once, with a new request id", async () => {
	t26log("R8-A recall after settlement");
	for (const kind of ["t1a (unchanged draft)", "t5a (clean stale prefix)"]) {
		await t26page();
		const words = kind.startsWith("t1a") ? "t26 r5 words" : "t26 r5 prefix fully typed";
		await t25type(null, kind.startsWith("t1a") ? words : "t26 r5 prefix"); await wait(900);
		const b = await t25tab();
		try {
			await b.go(T26_URL); await t25ops(b);
			if (!kind.startsWith("t1a")) { await t25front(null); await t25type(null, " fully typed"); await wait(900); }
			await t25front(null); await ev(`window.__mock.sendMode("ok")`); await t11submit(); await wait(1600);
			await t25front(b); await wait(300);
			const s0 = await b.ev(T26_STATE);
			await b.ev(`(document.querySelector("#prompt").focus(), true)`); await t26key(b, "Enter"); await wait(800);
			const log0 = await b.ev(`window.__mock.sharedLog?.() ?? []`);
			check(`Task 26 fix round 5 (control, ${kind}): before Up the settled field keeps its guidance ('Sent from another tab', Enter sends nothing) and Enter makes no POST`,
				s0.value === "" && s0.line === "Sent from another tab" && /Enter sends nothing/.test(s0.desc) && log0.length === 1, JSON.stringify({ s0: { value: s0.value, line: s0.line, desc: s0.desc }, n: log0.length }));
			await t26key(b, "ArrowUp"); await wait(500);
			const s1 = await b.ev(T26_STATE);
			// (atlas-composer fix: widened from the old wording alone to any surface whose claim about what Send or Enter would do is
			// false for the field as it stands, t26falseClaims)
			const claims = t26falseClaims(s1);
			check(`Task 26 fix round 5 (${kind}): after Up the field holds the sent words, the line reads 'Recalled · Send sends it again', and none of the line, its title, its description or Send's description makes a false claim about what Send or Enter would do`,
				s1.value === words && s1.line === "Recalled · Send sends it again" && /send/i.test(s1.desc) && claims.length === 0 && !s1.sendOff, JSON.stringify({ s1: { value: s1.value, line: s1.line, title: s1.lineTitle, desc: s1.desc, sendDesc: s1.sendDesc }, claims }));
			await t26key(b, "Enter"); await wait(1500);
			const log1 = await b.ev(`window.__mock.sharedLog?.() ?? []`);
			check(`Task 26 fix round 5 (${kind}): one Enter after Up sends the recalled words exactly once, with a request id different from A's`,
				log1.length === 2 && log1[1].text === words && log1[1].request_id !== log1[0].request_id && log1[0].text === words, JSON.stringify(log1.map((x) => ({ text: x.text, rid: x.request_id }))));
		} finally { await t25end(b); }
	}
});

// ---- ATLAS COMPOSER FIX START (ruling R8-B, and Up after this tab's own accepted send) ------------------------------------------
// R8-B: a storage event drops a non-open conversation's in-memory draft (it is read from storage again on return) but used to keep
// its outcome, so after Up, a switch away, another tab clearing the stored draft and a switch back, an EMPTY field still read
// "Recalled · Send sends it again" (or "Sent from another tab" over a field that now holds another tab's words). The outcome now goes
// with the draft, and the line never claims Send or Enter sends something over an empty field with no chips. Second fix: Up after
// this tab's OWN accepted send ("Added to conversation") turns the outcome into "recalled", exactly as R8-A does for "elsewhere".
/** Another tab (`x`) rewrites ops's stored draft text as `text` (empty: cleared), chips and left-out guests emptied, a new revision;
 *  the rest of the entry (kept messages, the accepted marker) stays. Fires a storage event in every other tab. */
const p2fixStore = (x, text) => x.ev(`(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}"); const o = all.ops ?? {};
	all.ops = { ...o, text: ${JSON.stringify(text)}, ctx: [], left: [], rev: "p2fix-" + Date.now(), at: Date.now() }; localStorage.setItem("vmh-drafts", JSON.stringify(all)); return true; })()`);
/** Open a conversation in the main tab through the switcher. */
const p2fixOpen = async (name) => { await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(150); await t9open(name, 1200); };

await t3section("atlas-composer fix (R8-B): Up, switch away, another tab clears or rewrites the stored draft, switch back: no stale outcome stands over the field and no surface makes a false claim about what Send or Enter would do", async () => {
	t26log("R8-B stale line after a storage event");
	for (const kind of ["other tab's send, then Up", "own send, then Up", "other tab's send, no Up, then another tab types"]) {
		await t26page();
		const words = `p2fix r8b ${kind.startsWith("own") ? "own" : kind.endsWith("types") ? "typed" : "other"}`;
		let b = null;
		try {
			if (kind.startsWith("own")) {
				await t25front(null); await ev(`window.__mock.sendMode("ok")`); await t25type(null, words); await t11submit(); await wait(1600);
				b = await t25tab(); await b.go(T26_URL); await t25ops(b);
			} else {
				await t25type(null, words); await wait(900);
				b = await t25tab(); await b.go(T26_URL); await t25ops(b);
				await t25front(b); await b.ev(`window.__mock.sendMode("ok")`); await b.ev(`(document.querySelector("#composer").requestSubmit(), true)`); await wait(1600);
			}
			await t25front(null); await wait(300);
			const upped = !kind.endsWith("types");
			if (upped) { await t24up(); await wait(900); } // (the recalled draft is saved 300 ms later)
			const a0 = await ev(T26_STATE);
			await p2fixOpen("long-run");
			await t25front(b); await p2fixStore(b, upped ? "" : "p2fix r8b b typed after"); await wait(500);
			await t25front(null); await t25ops(null); await wait(400);
			const a1 = await ev(T26_STATE), bad = t26falseClaims(a1);
			const want = upped ? "" : "p2fix r8b b typed after";
			check(`atlas-composer fix (R8-B, ${kind}): switching back shows the stored field (${upped ? "empty" : "another tab's words"}), no stale outcome line ('Recalled', 'Sent from another tab', 'Not sent', 'Added'), and no surface claims what Send or Enter would do falsely`,
				(upped ? a0.value === words && a0.line === "Recalled · Send sends it again" : a0.line === "Sent from another tab") && a1.value === want && a1.chips.length === 0
				&& !/Recalled|Sent from another tab|Not sent|Added to conversation/.test(a1.line ?? "") && bad.length === 0,
				JSON.stringify({ a0: { value: a0.value, line: a0.line }, a1: { value: a1.value, line: a1.line, title: a1.lineTitle, desc: a1.desc, sendDesc: a1.sendDesc }, bad }));
		} finally { await t25end(b); }
	}
});

await t3section("atlas-composer fix: Up after this tab's OWN accepted send reads 'Recalled · Send sends it again' on every surface (never 'Added to conversation'), one Enter sends once with a new request id; a plain send with no Up still reads 'Added to conversation'", async () => {
	t26log("Up after own send");
	await t26page();
	await t25front(null); await ev(`window.__mock.sendMode("ok")`);
	await t25type(null, "p2fix own plain"); await t11submit(); await wait(1600);
	const p0 = await ev(T26_STATE);
	check("atlas-composer fix (d): a plain send with no Up reads 'Added to conversation' (line and title) over the emptied field",
		p0.value === "" && p0.line === "Added to conversation" && p0.lineTitle === "Added to conversation" && t26falseClaims(p0).length === 0, JSON.stringify(p0));
	await t25type(null, "p2fix own recall"); await t11submit(); await wait(1600);
	const s0 = await ev(T26_STATE), log0 = await ev(`window.__mock.sharedLog?.() ?? []`);
	await t24up(); await wait(400);
	const s1 = await ev(T26_STATE), surfaces = [s1.line, s1.lineTitle, s1.desc, s1.sendDesc];
	const full = "Recalled into this field: Send (or Enter) sends these words again as a new message, with a new request";
	check("atlas-composer fix (b): after this tab's own send, Up brings the words back and the line reads 'Recalled · Send sends it again'; its title, the line's description and Send's description carry the recalled wording; none says 'Added to conversation'",
		s0.line === "Added to conversation" && s1.value === "p2fix own recall" && s1.line === "Recalled · Send sends it again" && s1.lineTitle === full && s1.desc.includes(full) && s1.sendDesc.includes(full)
		&& !surfaces.some((t) => /Added to conversation/.test(t ?? "")) && t26falseClaims(s1).length === 0 && !s1.sendOff,
		JSON.stringify({ s0: s0.line, s1: { value: s1.value, line: s1.line, title: s1.lineTitle, desc: s1.desc, sendDesc: s1.sendDesc, sendOff: s1.sendOff } }));
	await ev(`(document.querySelector("#prompt").focus(), true)`); await t26key(null, "Enter"); await wait(1500);
	const log1 = await ev(`window.__mock.sharedLog?.() ?? []`), s2 = await ev(T26_STATE);
	check("atlas-composer fix (c): one Enter after that Up sends the recalled words exactly once, with a request id different from the first send's; the line then reads 'Added to conversation'",
		log0.length === 2 && log1.length === 3 && log1[2].text === "p2fix own recall" && log1[2].request_id !== log1[1].request_id && log1[1].text === "p2fix own recall" && s2.line === "Added to conversation",
		JSON.stringify({ log: log1.map((x) => ({ text: x.text, rid: x.request_id })), line: s2.line }));
	await clearComposer();
});
// ---- ATLAS COMPOSER FIX END -------------------------------------------------------------------------------------------------------

await t3section("Task 26 (007-01 and 007-02, t4c): tab B EDITED the draft before A sent: B keeps it, 'Not sent. Another tab sent “…”' (never 'Added'), Send on; after both reload B's edit is still the draft; only B's deliberate send sends it", async () => {
	t26log("007-01/02 edited (t4c)");
	await t26page();
	await t25type(null, "t26 shared base"); await wait(900);
	const b = await t25tab();
	try {
		await b.go(T26_URL); await t25ops(b);
		await t25type(b, " plus B's own edit"); await wait(900);
		const s0 = await ev(T26_STORED);
		await t25front(null); await ev(`window.__mock.sendMode("ok")`); await t11submit(); await wait(1600);
		const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED);
		await t25front(b); await wait(300);
		const b1 = await b.ev(T26_STATE), fit = await t26fit(b, "#send-line");
		check("Task 26 (007-01, edited): before any reload, B keeps its edited draft and says 'Not sent. Another tab sent “…”' (the accepted words in full in its description), never 'Added to conversation'; Send stays on",
			s0?.text === "t26 shared base plus B's own edit" && b1.value === "t26 shared base plus B's own edit" && /^Not sent\. Another tab sent “/.test(b1.line ?? "") && /t26 shared base/.test(b1.desc) && /t26 shared base/.test(b1.sendDesc)
			&& !/Added to conversation/.test(`${b1.line} ${b1.desc}`) && b1.sendOff === false, JSON.stringify({ s0: s0?.text, b1 }));
		check("Task 26 (007-02, edited): A's send did not clear the stored draft, which held B's different edit (A's field is empty, A's line 'Added to conversation')",
			s1?.text === "t26 shared base plus B's own edit" && a1.value === "" && a1.line === "Added to conversation", JSON.stringify({ s1, a1 }));
		check("Task 26 (007-01, edited): the 'Not sent' line is drawn whole in at most two lines at the default dock and at 1440 x 920", t26fits(fit, /^Not sent\. Another tab sent “/), JSON.stringify(fit));
		await t26reload(b);
		const a2 = await ev(T26_STATE), b2 = await b.ev(T26_STATE);
		check("Task 26 (007-02, t4c): after both tabs reload, B's edit is the draft in both (nothing lost)", a2.value === "t26 shared base plus B's own edit" && b2.value === "t26 shared base plus B's own edit", JSON.stringify({ a2: a2.value, b2: b2.value }));
		await t25front(b); await b.ev(`(document.querySelector("#prompt").focus(), true)`); await t26key(b, "Enter"); await wait(1500);
		const log = await b.ev(`(window.__mock.sharedLog?.() ?? []).map((x) => x.text)`);
		check("Task 26 (007-01, edited): only B's deliberate send sends the extra words; the shared request store holds A's send and B's, once each",
			log.length === 2 && log[0] === "t26 shared base" && log[1] === "t26 shared base plus B's own edit", JSON.stringify(log));
	} finally { await t25end(b); }
});

await t3section("Task 26 (007-01 and 007-02): identical text with DIFFERENT chips is a different draft ('Not sent'); B's chips and guests left out survive A's send and both reloads", async () => {
	t26log("different chips, same text");
	await t26page();
	const g = (await t16rows()).filter((r) => r.uuid).slice(0, 23).map((r) => ({ uuid: r.uuid, name: r.name }));
	const ctx = g.slice(0, 20), left = g.slice(20);
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "t26 same words", ctx: ${JSON.stringify(ctx)}, left: ${JSON.stringify(left)}, at: Date.now(), rev: "t26-r0" } })), true)`);
	await go(T26_URL, 2500); await t25ops(null);
	const b = await t25tab();
	try {
		await b.go(T26_URL); await t25ops(b);
		await t25front(b); await b.ev(`(document.querySelector("#composer-ctx .ctx-chip .ctx-x").click(), true)`); await wait(900);
		const s0 = await ev(T26_STORED);
		await t25front(null); await ev(`window.__mock.sendMode("ok")`); await t11submit(); await wait(1800);
		await t25front(b); await wait(300);
		const b1 = await b.ev(T26_STATE);
		check("Task 26 (007-01): B's draft has the same text but one chip fewer: B says 'Not sent. Another tab sent “t26 same words”', keeps its 19 chips and the guests left out, Send on",
			s0?.ctx.length === 19 && b1.value === "t26 same words" && /^Not sent\. Another tab sent “/.test(b1.line ?? "") && !/Added/.test(b1.line ?? "") && b1.chips.length === 19 && /^Not included: /.test(b1.more ?? "") && !b1.sendOff,
			JSON.stringify({ s0: s0 && { ctx: s0.ctx.length, left: s0.left.length }, b1: { ...b1, chips: b1.chips.length } }));
		const fitC = await t26fit(b, "#send-line");
		check("Task 26 (007-01): 'Not sent…' with the draft's omission ('· 19 of 22 guests included') is drawn whole in at most two lines at the default dock and at 1440 x 920",
			t26fits(fitC, /^Not sent\. Another tab sent “.*” · 19 of 22 guests included$/), JSON.stringify(fitC));
		await t26reload(b);
		const a2 = await ev(T26_STATE), b2 = await b.ev(T26_STATE), s2 = await ev(T26_STORED);
		check("Task 26 (007-02): after both reload, B's draft is recoverable with its own chips (19, by uuid) and its omission state (3 guests left out)",
			b2.value === "t26 same words" && b2.chips.join() === ctx.slice(1).map((c) => c.uuid).join() && /^Not included: /.test(b2.more ?? "") && s2?.left.join() === left.map((c) => c.uuid).join() && a2.chips.length === 19,
			JSON.stringify({ b2: { value: b2.value, chips: b2.chips.length, more: b2.more }, s2: s2 && { ctx: s2.ctx.length, left: s2.left.length } }));
	} finally { await t25end(b); }
});

await t3section("Task 26 (007-02, t3b): A's Up over the draft B just restored parks B's restored text as 'Unsent draft from another tab'; after both reload it comes back with Restore to draft", async () => {
	t26log("t3b");
	await t26page();
	await ev(`window.__mock.sendMode("ok")`); await t11type("t26 accepted baseline"); await t11submit(); await wait(1300);
	await ev(`window.__mock.sendMode("queued")`); await t11type("t26 restore me"); await t11submit(); await wait(900);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	const b = await t25tab();
	try {
		await b.go(T26_URL); await t25ops(b);
		await t25front(b); await b.ev(`(document.querySelector("#send-again").click(), true)`); await wait(700);
		const b0 = await b.ev(T26_STATE);
		await t25front(null); await wait(300);
		await ev(`(document.querySelector("#prompt").focus(), true)`); await key("ArrowUp"); await wait(1000);
		const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED), fit = await t26fit(null, "#send-line");
		check("Task 26 (007-02, t3b): A's Up writes its recall, and B's restored text is kept as one parked entry (not lost); A says 'Another tab's draft kept as unsent'",
			b0.value === "t26 restore me" && a1.value === "t26 accepted baseline" && s1?.text === "t26 accepted baseline" && s1.kept.filter((k) => k.why === "parked").length === 1
			&& s1.kept.find((k) => k.why === "parked")?.text === "t26 restore me" && a1.line === "Another tab's draft kept as unsent" && a1.sent === "t26 restore me" && a1.sentState === "other tab",
			JSON.stringify({ b0: b0.value, a1, s1 }));
		check("Task 26 (007-02): the parked-entry notice is drawn whole in at most two lines at the default dock and at 1440 x 920", t26fits(fit, /^Another tab's draft kept as unsent$/), JSON.stringify(fit));
		check("Task 26 (007-02): beside A's own draft the parked entry holds nothing off: Send is on; Restore to draft is off and says to send or clear this draft first (a real way out for this kind)",
			a1.sendOff === false && a1.againOff === true && /send or clear it first/.test(a1.againWhy), JSON.stringify(a1));
		await t26reload(b);
		const b2 = await b.ev(T26_STATE), fitO = await t26fit(b, "#send-line");
		await t25front(b); await t26set(b, ""); await wait(500);
		const fitI = await t26fit(b, "#send-line");
		check("Task 26 (007-02): beside a parked draft, 'Send or clear yours to restore it' (a draft here) and 'Unsent draft from another tab kept' (none) are each drawn whole in at most two lines at the default dock and at 1440 x 920",
			t26fits(fitO, /^Send or clear yours to restore it$/) && t26fits(fitI, /^Unsent draft from another tab kept$/), JSON.stringify({ fitO, fitI }));
		await b.ev(`(document.querySelector("#send-again").click(), true)`); await wait(700);
		const b3 = await b.ev(T26_STATE);
		check("Task 26 (007-02, t3b): after both reload, B shows the parked draft ('other tab'); with B's field cleared, Restore to draft brings 't26 restore me' back",
			b2.value === "t26 accepted baseline" && b2.sent === "t26 restore me" && b2.sentState === "other tab" && /Unsent draft from another tab/.test(b2.sentLabel ?? "") && b3.value === "t26 restore me" && b3.sent === null,
			JSON.stringify({ b2, b3 }));
	} finally { await t25end(b); }
});

await t3section("Task 26 (R7-A): this tab's own queued send, settled by another tab's lookup, still reads 'Added to conversation' here before any reload, and Up recalls it", async () => {
	t26log("own send settled elsewhere");
	await t11page(); // (each tab its own mock: tab B's post seam places the send in B's mock, so B's own lookup settles it)
	await ev(`window.__mock.sendMode("queued")`); await t11type("t26 queued own"); await t11submit(); await wait(900);
	const rid = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	const b = await t25tab();
	try {
		await b.go(T25_URL); await t25ops(b);
		const b0 = await b.ev(T26_STATE);
		await t25front(b); await b.ev(`window.__mock.post("ops", "t26 queued own", ${JSON.stringify(rid)})`); await wait(2000);
		await t25front(null); await wait(300);
		const a1 = await ev(T26_STATE);
		await ev(`(document.querySelector("#prompt").focus(), true)`); await key("ArrowUp"); await wait(400);
		const a2 = await ev(T26_STATE);
		check("Task 26 (R7-A): A's own send, settled by B (B's lookup), reads 'Added to conversation' in A (its submitted line gone), never a blank line; Up in A recalls it",
			typeof rid === "string" && (b0.send === "queued" || b0.send === "unknown") && a1.sent === null && a1.line === "Added to conversation" && a2.value === "t26 queued own", JSON.stringify({ rid, b0: b0.send, a1, a2: a2.value }));
	} finally { await t25end(b); }
});

await t3section("Task 26 (R7-A): 'Not sent. Another tab sent “…”' beside a parked draft (Restore to draft on show) still fits its two lines", async () => {
	t26log("not sent beside restore");
	await t26page();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "t26 base words", ctx: [], at: Date.now(), rev: "t26-rn", kept: [{ id: "t26-pk-n", at: Date.now() - 5000, text: "t26 an older draft", ctx: [], why: "parked" }] } })), true)`);
	await go(T26_URL, 2500); await t25ops(null);
	const b = await t25tab();
	try {
		await b.go(T26_URL); await t25ops(b);
		await t25type(b, " plus mine"); await wait(900);
		await t25front(null); await ev(`window.__mock.sendMode("ok")`); await t11submit(); await wait(1600);
		await t25front(b); await wait(300);
		const b1 = await b.ev(T26_STATE), fit = await t26fit(b, "#send-line");
		check("Task 26 (R7-A): with Restore to draft on show beside it, 'Not sent. Another tab sent “…”' is drawn whole in at most two lines at the default dock and at 1440 x 920",
			b1.again && b1.value === "t26 base words plus mine" && t26fits(fit, /^Not sent\. Another tab sent “/), JSON.stringify({ b1: { line: b1.line, again: b1.again }, fit }));
	} finally { await t25end(b); }
});

await t3section("Task 26 (007-02): alternating saves in both tabs (7 saves) park each displaced draft exactly once; the kept cap is unharmed", async () => {
	t26log("alternating");
	await t26page();
	await t25type(null, "t26 draft X"); await wait(900);
	const b = await t25tab();
	try {
		await b.go(T26_URL); await t25ops(b);
		await t25front(null); await t25type(null, " two"); await wait(900); // (A changes the stored draft; B still shows the old one)
		await t25front(b); await t26set(b, "t26 draft Y"); await wait(900); // (B, stale: a conflict; X two is parked, Y written)
		const toggle = (x) => (x ? x.ev : ev)(`(() => { const p = document.querySelector("#prompt"); p.focus(); p.value += "!"; p.dispatchEvent(new Event("input")); p.value = p.value.slice(0, -1); p.dispatchEvent(new Event("input")); return true; })()`);
		for (let i = 0; i < 3; i++) { await t25front(null); await toggle(null); await wait(800); await t25front(b); await toggle(b); await wait(800); }
		const s = await ev(T26_STORED), parked = (s?.kept ?? []).filter((k) => k.why === "parked").map((k) => k.text);
		check("Task 26 (007-02): after 7 alternating saves of the same two drafts, exactly two parked entries: 't26 draft X two' and 't26 draft Y' (one per distinct displaced draft), nothing else kept",
			parked.length === 2 && parked.includes("t26 draft X two") && parked.includes("t26 draft Y") && s.kept.length === 2 && s.text === "t26 draft Y", JSON.stringify(s));
		// B sends its draft "t26 draft Y": the parked copy of that same instruction ends in every tab (never offered again: Restore
		// and Send would deliver it twice); the other parked draft stays.
		await t25front(b); await b.ev(`window.__mock.sendMode("ok")`); await b.ev(`(document.querySelector("#prompt").focus(), true)`); await t26key(b, "Enter"); await wait(1600);
		await t25front(null); await wait(300);
		const s2 = await ev(T26_STORED), a2 = await ev(T26_STATE), parked2 = (s2?.kept ?? []).filter((k) => k.why === "parked").map((k) => k.text);
		check("Task 26 (007-02): once B sends 't26 draft Y', its parked copy ends (stored and in tab A); 't26 draft X two' stays kept",
			parked2.length === 1 && parked2[0] === "t26 draft X two" && a2.sent === "t26 draft X two", JSON.stringify({ parked2, a2: { sent: a2.sent, line: a2.line } }));
	} finally { await t25end(b); }
});

await t3section("Task 26 (007-02): at the parking cap nothing is overwritten: 'Draft not saved: another tab changed it'; after a discard the next change parks and saves", async () => {
	t26log("cap");
	await t26page();
	const parked = Array.from({ length: 10 }, (_, i) => ({ id: `t26-pk-${i}`, at: Date.now() - 10000 + i, text: `t26 parked ${i}`, ctx: [], why: "parked" }));
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "t26 mine", ctx: [], at: Date.now(), rev: "t26-ra", kept: ${JSON.stringify(parked)} } })), true)`);
	await go(T26_URL, 2500); await t25ops(null);
	// Another tab's write, as storage would hold it (same page: no storage event): the stored draft and its revision moved.
	await ev(`(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts")); all.ops.text = "t26 moved by another tab"; all.ops.rev = "t26-rb"; localStorage.setItem("vmh-drafts", JSON.stringify(all)); return true; })()`);
	await t11type(" more"); await wait(900);
	const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED), fit = await t26fit(null, "#send-line");
	check("Task 26 (007-02, cap): with 10 drafts already parked, this tab does not overwrite the other tab's draft: the stored draft is unchanged, nothing more is parked, the line says 'Draft not saved: another tab changed it'",
		s1?.text === "t26 moved by another tab" && s1.kept.length === 10 && a1.line === "Draft not saved: another tab changed it" && /discard a kept one/.test(a1.desc) && a1.value === "t26 mine more", JSON.stringify({ a1, s1: s1 && { text: s1.text, kept: s1.kept.length } }));
	check("Task 26 (007-02, cap): the conflict line is drawn whole in at most two lines at the default dock and at 1440 x 920", t26fits(fit, /^Draft not saved: another tab changed it$/), JSON.stringify(fit));
	await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(400);
	await t11type("!"); await wait(900);
	const s2 = await ev(T26_STORED);
	check("Task 26 (007-02, cap): after one kept draft is discarded the next change parks the other tab's draft and saves this one (10 parked again)",
		s2?.text === "t26 mine more!" && s2.kept.length === 10 && s2.kept.some((k) => k.text === "t26 moved by another tab"), JSON.stringify(s2 && { text: s2.text, kept: s2.kept.map((k) => k.text) }));
	// (the ten parked entries end here, so no later case starts with them: discard each, then empty the field and storage)
	for (let i = 0; i < 12 && (await ev(`!!document.querySelector("#sent-discard") && !document.querySelector("#sent-discard").hidden`)); i++) { await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(150); }
	await clearComposer(); await wait(500); await ev(`(localStorage.removeItem("vmh-drafts"), true)`);
});

await t3section("Task 26 (007-03, R7-B): Up from the transcript leaves a generated-looking first line out VISIBLY ('Left out: …', Put it back as plain text); structured recall is unchanged", async () => {
	t26log("007-03");
	await t26page();
	const u = (await t16rows()).find((x) => x.name === "web-01")?.uuid ?? null;
	const cases = [["authored quoted line", 'About: "db-01"\nCheck it.', "Check it.", 'About: "db-01"'],
		["real generated line", `About: "web-01" (uuid ${u})\nrestart it`, "restart it", `About: "web-01" (uuid ${u})`],
		["authored uuid-bearing line", `About: web-01 (uuid ${u}) only\nhi`, "hi", `About: web-01 (uuid ${u}) only`],
		["two successive authored lines", 'About: "a"\nAbout: "b"\nthe words', 'About: "b"\nthe words', 'About: "a"']];
	const res = [];
	let n = 0, fit = null;
	for (const [name, text, typed, line] of cases) {
		await t24empty();
		await ev(`window.__mock.post("ops", ${JSON.stringify(text)}, "t26-tr-${++n}")`); await wait(2500);
		await ev(`(document.querySelector("#prompt").focus(), true)`); await key("ArrowUp"); await wait(400);
		const s0 = await ev(T26_STATE);
		if (!fit) fit = await t26fit(null, "#recall-omit-text");
		await ev(`(document.querySelector("#recall-putback")?.click(), true)`); await wait(400);
		const s1 = await ev(T26_STATE);
		res.push({ name, ok: s0.value === typed && s0.chips.length === 0 && s0.omit?.startsWith("Left out: “") && s0.omitFull?.includes(line) && /the console may have written it/.test(s0.omitFull ?? "") && s0.putBack
			&& s1.value === `${line}\n${typed}` && s1.chips.length === 0 && s1.omit === null, s0: { value: s0.value, omit: s0.omit, full: s0.omitFull }, s1: { value: s1.value, chips: s1.chips.length } });
	}
	const bad = res.filter((r) => !r.ok);
	check("Task 26 (007-03): an authored quoted line, a real generated line, an authored uuid-bearing line and the first of two authored lines are each left out VISIBLY ('Left out: “…”', the whole line and 'the console may have written it' in its description); Put it back inserts the line as plain text at the top, no chip",
		res.length === 4 && bad.length === 0, JSON.stringify(bad.length ? bad : res.map((r) => r.name)));
	check("Task 26 (007-03): the left-out line is drawn whole in at most two lines at the default dock and at 1440 x 920", fit !== null && t26fits(fit, /^Left out: “About: /), JSON.stringify(fit));
	// Structured provenance (this page's own send with a chip): unchanged since b921373: nothing is named as left out.
	await t24empty(); await ev(`window.__mock.sendMode("ok")`);
	await t11type("t26 own words"); await t11submit(); await wait(1500);
	await ev(`(document.querySelector("#prompt").focus(), true)`); await key("ArrowUp"); await wait(400);
	const own = await ev(T26_STATE);
	check("Task 26 (007-03): Up of this page's own send (structured recall) names nothing as left out", own.value === "t26 own words" && own.omit === null, JSON.stringify(own));
	await clearComposer();
});

await t3section("Task 26 (R7-C): while approvals or delegations are unknown, cached plan and window cards show 'deadline recorded HH:MM' (no live countdown) and the plan footer is past tense; a good read puts both back", async () => {
	t26log("R7-C cached cards");
	await go(`file://${MOCK}#theme=atlas&tab=environment&dock=agent&running=0`, 4500);
	await ev(`(window.__t26p = window.__mock.misc.approvals.pending, window.__t26w = window.__mock.misc.delegations, true)`);
	// (the words a card shows: hidden parts left out)
	const vis = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const walk = (n) => n.nodeType === 3 ? n.textContent : n.nodeType === 1 && !n.hidden ? [...n.childNodes].map(walk).join("") : ""; return walk(e); })()`);
	const PLAN = "#approvals > article.plan:not(.running):not(.window) > .row .hint", WIN = "#approvals article.plan.window > .row .hint";
	try {
		await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(700);
		const p0 = await vis(PLAN), w0 = await vis(WIN);
		await ev(`window.__mock.bodyGet("/api/approvals", { pending: [window.__t26p[0], null], recent: [], running: [] })`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(700);
		const p1 = await vis(PLAN);
		await ev(`window.__mock.bodyGet("/api/delegations", [...window.__t26w, {}])`); await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(700);
		const w1 = await vis(WIN);
		await wait(1300);
		const p1b = await vis(PLAN), w1b = await vis(WIN);
		check("Task 26 (R7-C): a cached plan card shows 'deadline recorded HH:MM' and 'was waiting for your decision at the last good read', no live countdown and no present tense; it does not tick",
			/expires in/.test(p0 ?? "") && /deadline recorded \d\d:\d\d/.test(p1 ?? "") && /was waiting for your decision at the last good read/.test(p1 ?? "") && !/expires in|waits until you decide/.test(p1 ?? "") && p1b === p1,
			JSON.stringify({ p0, p1, p1b }));
		check("Task 26 (R7-C): a cached window card shows 'deadline recorded HH:MM' instead of 'ends in …', and it does not tick",
			/ends in/.test(w0 ?? "") && /deadline recorded \d\d:\d\d/.test(w1 ?? "") && !/ends in/.test(w1 ?? "") && w1b === w1, JSON.stringify({ w0, w1, w1b }));
		await ev(`window.__mock.bodyGet("/api/approvals")`); await ev(`window.__mock.bodyGet("/api/delegations")`); await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(800);
		const p2 = await vis(PLAN), w2 = await vis(WIN);
		check("Task 26 (R7-C): a good read puts the live countdowns and the present-tense footer back", /expires in/.test(p2 ?? "") && /waits until you decide/.test(p2 ?? "") && !/deadline recorded/.test(p2 ?? "") && /ends in/.test(w2 ?? ""), JSON.stringify({ p2, w2 }));
	} finally {
		await ev(`(window.__mock.bodyGet("/api/approvals"), window.__mock.bodyGet("/api/delegations"), window.__mock.misc.approvals.pending = window.__t26p, window.__mock.misc.delegations = window.__t26w, true)`);
		await ev(`window.__mock.reviewsRead().then(() => true)`);
	}
});

await t3section("Task 26 (item 6): the shared request store is opt-in: without sharedstore=1 the mock keeps no shared log", async () => {
	await go(`file://${MOCK}#theme=atlas&tab=fleet&dock=agent`, 2500);
	check("Task 26 (item 6): without the flag sharedLog() is null (every existing check runs against its own mock as before)", (await ev(`window.__mock.sharedLog?.()`)) === null);
});
// ---- TASK 26 END ----------------------------------------------------------------------------------------------------------------

// ---- ROUND 4 START: the activity strip's throttle holds when its timer fires early -------------------------------------------
// activity.js paints the strip at most once per 250 ms with one timer. A timer can fire a fraction of a millisecond early measured
// by performance.now(); the callback must check the time again and wait for the rest, or a fifth paint lands inside one second (the
// full run at eb8fb1e: "at most 4 renders a second" saw 5). Deterministic: performance.now() is stubbed inside the page to read
// 300 ms early while the throttle's timer is due, so the timer fires "early"; no paint may happen then, and once the clock is true
// again the newest state is painted, once.
await t3section("round 4: the activity strip's throttle timer, firing early by performance.now(), waits for the rest instead of painting; the newest state is still painted, once", async () => {
	await go(T25_URL, 2500); await t25ops(null); await wait(800);
	const r = await ev(`(async () => {
		const st = () => window.__mock.activityStats()?.paints ?? -1, real = performance.now.bind(performance), pause = (ms) => new Promise((res) => setTimeout(res, ms));
		let lag = 0;
		performance.now = () => real() - lag;
		try {
			window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "r4 one" }, { at: 40, busy: true, partial: "r4 two" }, { at: 1400, busy: false }]);
			await pause(120);
			const p1 = st(); lag = 300; // (the first event painted at once; the second waits on the timer, due about 250 ms after that paint)
			await pause(330);
			const p2 = st(); lag = 0; // (the timer fired while the clock read 300 ms early: no paint)
			await pause(500);
			return { p1, p2, p3: st(), text: document.querySelector("#act-partial")?.textContent ?? "" };
		} finally { delete performance.now; }
	})()`);
	await wait(1200);
	check("round 4: an early-firing throttle timer paints nothing; once the clock reaches the throttle's time the newest partial ('r4 two') is painted exactly once",
		r.p1 > 0 && r.p2 === r.p1 && r.p3 === r.p1 + 1 && /r4 two/.test(r.text), JSON.stringify(r));
});
// ---- ROUND 4 END ----------------------------------------------------------------------------------------------------------------

check("mock-up: no exceptions or console errors", problems.length === 0, problems.join(" | "));

// ==== part 2: the real modules under the production CSP ===============================================================
problems.length = 0;
// The dev server listens on an ephemeral loopback port (port 0) unless UI_TEST_SERVE_PORT names one, so two runs (two worktrees, two
// shards) never meet on a fixed port; its ready line names the port it got.
const server = spawn(process.execPath, [join(DEV, "serve-dev.mjs"), process.env.UI_TEST_SERVE_PORT ?? "0"], { stdio: ["ignore", "pipe", "inherit"] });
const SERVED = await new Promise((res, rej) => {
	let buf = "";
	server.stdout.on("data", (d) => { buf += d; const m = buf.match(/dev console on (http:\/\/127\.0\.0\.1:\d+)/); if (m) res(m[1]); });
	server.once("exit", (c) => rej(new Error(`serve-dev exited (${c}) before it was ready`)));
});
await go(`${SERVED}/`, 2500);
check("served: the fleet loads 29 rows", (await rowNames()).length === 29);
check("served: the transcript arrived over the real EventSource", (await ev(`document.querySelectorAll("#transcript .msg").length`)) >= 4);
await ev(`document.querySelector('tr.vrow[data-vm="web-03"]').click(), true`); await wait(700);
check("served: the inspector opens", (await inspTitle()) === "web-03");
await key("3"); await wait(400);
check("served: processes section renders", (await ev(`document.querySelectorAll("#insp-body tbody tr").length`)) > 3);
await key("n"); await wait(800);
check("served: network tab renders", (await ev(`document.querySelectorAll("#tab-network .vm-chip").length`)) > 29);
// The 3D tab on the real modules (three.js from /vendor/ under the CSP; software WebGL in this headless Chrome).
await key("e"); await wait(3500);
check("served: Environment draws the scene above the fleet (canvas, a button per VM, no failure message, the band over the table)", (await ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden && document.querySelectorAll(".s3-lbl.vm").length === 29 && document.body.dataset.tab === "environment" && document.querySelector("#tab-3d").getBoundingClientRect().bottom <= document.querySelector("#fleet-scroll").getBoundingClientRect().top + 1 && document.querySelectorAll("#fleet-body tr.vrow").length === 29`)) === true,
	await ev(`document.querySelector("#s3-msg")?.textContent ?? "no stage"`));
await ev(`[...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "db-01").click(), true`); await wait(500);
check("served: a 3D card unfurls", (await ev(`document.querySelector("#s3-card:not([hidden]) #s3-card-title")?.textContent ?? null`)) === "db-01");
await key("Escape");
for (const k of ["h", "b", "l", "w", "f"]) { await key(k); await wait(500); }
check("served: host, backups, log and watch tabs render", (await ev(`["host","backups","log","watch"].every((t) => document.querySelector("#tab-" + t).textContent.length > 40)`)) === true);
// W0.6: the Watch tab shows a pending duty as "pending" (not ok, not counted as attention) and a triage report with its lines.
await key("w"); await wait(600);
check("served: a pending duty reads 'pending' in the Watch tab", (await ev(`[...document.querySelectorAll("#tab-watch tbody tr")].find((r) => r.firstChild?.textContent === "firmware")?.querySelector(".status")?.textContent ?? null`)) === "pending");
check("served: a triage report keeps its lines (text with real newlines, white-space pre-wrap, no markup)", (await ev(`(() => { const e = document.querySelector("#tab-watch .feed-lines"); return !!e && e.textContent.split("\\n").length === 4 && getComputedStyle(e).whiteSpace === "pre-wrap" && e.children.length === 0; })()`)) === true);
// Task 4b: the Incidents block (fixture: four windows) between the duties and the reports, every cell plain text.
check("served: the Watch tab shows the Incidents block with its mode and four windows", (await ev(`document.querySelector("#incidents-label")?.textContent ?? null`)) === "incidents · observe · 4" && (await ev(`document.querySelectorAll("#incidents tr.inc-row").length`)) === 4);
check("served: an incident row has window, scope, why, from, to, folded, mode and outcome", (await ev(`[...document.querySelectorAll("#incidents thead th")].map((t) => t.textContent).join()`)) === "window,scope,why,from,to,folded,mode,outcome"
	&& (await ev(`[...document.querySelectorAll("#incidents tr.inc-row")[0].children].map((c) => c.textContent).slice(4).join("|")`)) === "open|1|observe|would have folded (observe); check after the window");
check("served: outcomes read all clear / re-investigated, and the folded duties are the row's title", (await ev(`[...document.querySelectorAll("#incidents tr.inc-row .status")].map((s) => s.textContent).slice(2).join("|")`)) === "re-investigated (1)|all clear"
	&& (await ev(`document.querySelectorAll("#incidents tr.inc-row")[3].title`)) === "health 3, backups 1");
check("served: an incident's why is shown as text, never as markup", (await ev(`(() => { const c = document.querySelectorAll("#incidents tr.inc-row")[2].children[2]; return c.textContent === "<b>kernel</b> work" && c.querySelector("b") === null; })()`)) === true);
// Incon item 7: failing lock/plan reads show as one plain-text line in the block (not a row, not a section label).
check("served: failing lock/plan reads show as 'lock/plan reads failing since HH:MM UTC (N)', plain text", (await ev(`(() => { const e = document.querySelector("#incidents #incidents-reads"); return !!e && /^lock\\/plan reads failing since \\d\\d:\\d\\d UTC \\(15\\)$/.test(e.textContent) && e.children.length === 0 && !e.classList.contains("section-label"); })()`)) === true);
check("served: the Incidents block, then the incident reports, sit between the standing duties and the feed", (await ev(`(() => { const labels = [...document.querySelectorAll("#tab-watch .section-label")].map((l) => l.textContent.split(" ·")[0]); return labels.join(); })()`)) === "standing duties,incidents,reports,feed");
// Incident reports Task 6: the report view and its timeline (web/timeline.js, served as a root module) under the CSP.
await ev(`document.querySelector('#reports tr.rep-row[data-id="r-mio0a1b20"]').click(), true`); await wait(900);
check("served: the report view draws its timeline under the CSP (host plus two VM rows, the hatch painted by the pattern)",
	(await ev(`document.querySelectorAll("#report-view svg.rep-tl .tl-row").length`)) === 3 && (await ev(`!!document.querySelector("#report-view svg.rep-tl pattern path")`)) === true);
await ev(`document.querySelector("#report-back").click(), true`); await wait(500);
// Digest Task 5: the Digest tab on the real modules under the CSP (tiles, sections, the capacity tables with sparklines).
await key("d"); await wait(1500);
check("served: the Digest tab draws under the CSP (five tiles, eleven sections, the storage table, four sparklines and the two unusual ones)",
	(await ev(`document.querySelectorAll("#dg-tiles .stat").length`)) === 5 && (await ev(`document.querySelectorAll("#dg-view .dg-sec[data-key]").length`)) === 11 && (await ev(`document.querySelectorAll("#dg-unusual svg.spark path.spark-line").length`)) === 2
	&& (await ev(`document.querySelectorAll("#dg-storage tbody tr").length`)) === 2 && (await ev(`document.querySelectorAll("#dg-temps svg.spark").length`)) === 4,
	await ev(`document.querySelector("#tab-digest")?.textContent.slice(0, 200) ?? "no tab"`));
// Roadmap 3.2: the Audit tab on the real modules under the CSP (key A; the served mock answers the same fixture).
await key("a"); await wait(1200);
check("served: the Audit tab draws under the CSP (head, the broker's check, ten records: two of them memory writes since the final review's I3)",
	(await ev(`document.querySelector("#au-head")?.textContent`)) === "seq 41 · 9c9c9c9c9c9c9c9c" && (await ev(`document.querySelectorAll("#audit tr.au-row").length`)) === 10 && (await ev(`!!document.querySelector("#au-verify")`)) === true,
	await ev(`document.querySelector("#tab-audit")?.textContent.slice(0, 200) ?? "no tab"`));
// Roadmap 3.3: the Memory tab on the real modules under the CSP (key M; the served mock answers the same fixture).
await key("m"); await wait(1200);
check("served: the Memory tab draws under the CSP (three entries, the drafts' count, the broker link)",
	(await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 3 && (await ev(`document.querySelector("#mem-drafts")?.textContent`)) === "2" && (await ev(`document.querySelector("#mem-approve")?.getAttribute("href")`)) === "http://localhost:8471/approve/memory",
	await ev(`document.querySelector("#tab-memory")?.textContent.slice(0, 200) ?? "no tab"`));
// Final review I4: the history disclosure under the CSP (the toggle listener and the history route on the real modules).
await ev(`(() => { const d = document.querySelector('#memory .mem-entry[data-id="m4"] details.mem-hist'); if (d) d.open = true; return true; })()`); await wait(800);
check("served: an entry's history opens under the CSP (m1, then m4 superseding it)",
	(await ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m4"] .mem-hist-row')].map((r) => r.dataset.id).join()`)) === "m1,m4",
	await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] details.mem-hist')?.textContent ?? "none"`));
await key("h"); await wait(700);
check("served: the hardware section renders with its controller bar under the CSP", (await ev(`document.querySelector("#hw .hw-ctrl-bar i")?.style.width`)) === "56.25%" && (await ev(`document.querySelectorAll("#hw .hw-fan").length`)) === 7);
check("served: the Trends chart's bands, the rise marker and their [?] draw under the CSP", (await ev(`document.querySelectorAll("#hw-trends rect.ch-band").length`)) === 2 && (await ev(`document.querySelectorAll("#hw-trends .ch-ex").length`)) === 3);
await key("w"); await wait(1200);
await ev(`[...document.querySelectorAll("#tab-watch .log-entry")].find((r) => r.querySelector(".feed-text")?.textContent.startsWith("sbx-alpha-03 probed")).querySelector(".ex-tag").click(), true`); await wait(1200);
check("served: the Watch feed's explain controls and a kept answer's panel work under the CSP (fetch branch, real modules)", (await ev(`document.querySelectorAll("#tab-watch .ex-q, #tab-watch .ex-tag").length`)) === 4 && (await ev(`document.querySelector("#ex-panel .ex-verdict")?.textContent ?? null`)) === "ACT");
await ev(`document.querySelector("#ex-close")?.click(), true`);
await key("h"); await wait(900);
check("served: sparklines and the trends chart draw under the CSP (SVG with class styling only)", (await ev(`document.querySelectorAll("#hw .hw-spark svg.spark").length`)) >= 11 && (await ev(`document.querySelectorAll("#hw-trends path.ch-line").length`)) === 4 && (await ev(`getComputedStyle(document.querySelector("#hw-trends path.ch-line")).stroke`)) !== "none");
// Task 7: the fonts must really LOAD from /fonts/ under the CSP (a computed font-family names the family even when the
// file never arrived, and the Google Fonts @import of the upstream bundle would be refused by the CSP), on the console
// and on the two pages served without a session. Those pages ship in the atlas theme (Atlas phase 1 Task 1), so they are audited as shipped.
const fontsLoaded = () => ev(`document.fonts.ready.then(() => [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/"/g, "")).sort().join(","))`);
check("style: served: Instrument Sans and JetBrains Mono load from the console's own /fonts/", /Instrument Sans/.test(await fontsLoaded()) && /JetBrains Mono/.test(await fontsLoaded()), await fontsLoaded());
// Roadmap 3.2: the passkeys page links to the broker's own passkey page (new tab, no opener, no referrer).
await go(`${SERVED}/passkeys`, 1500); // (the agent serves passkeys.html at /passkeys only: final review E3, TST-2)
check("served: passkeys.html links to the broker's passkey page (http://localhost:8471/approve/passkeys), target _blank, rel noopener noreferrer",
	(await ev(`(() => { const a = document.querySelector("#broker-passkeys-link"); return !!a && a.getAttribute("href") === "http://localhost:8471/approve/passkeys" && a.target === "_blank" && a.rel === "noopener noreferrer"; })()`)) === true);
check("served (3.2 stage 2): the console's passkeys page registers and tests nothing: no register or test button, no label field, only the read-only list",
	(await ev(`!document.querySelector("#register") && !document.querySelector("#test") && !document.querySelector("#label") && !!document.querySelector("#list") && [...document.querySelectorAll("button")].length === 0`)) === true,
	await ev(`[...document.querySelectorAll("button, input")].map((x) => x.id || x.textContent).join("|")`));
for (const pg of ["login.html", "passkeys.html"]) {
	await go(`${SERVED}/${pg === "passkeys.html" ? "passkeys" : pg}`, 1500); // (passkeys.html is served at /passkeys only)
	await ev(STYLE_AUDIT);
	const bad = [];
	for (const r of STYLE_RULES) { const list = await ev(`window.__style.${r}()`); if (r === "accent" ? list.length > 1 : list.length) bad.push(`${r}: ${list.slice(0, 4).join(", ")}`); }
	const fl = await fontsLoaded();
	check(`style: served: ${pg} passes the style audit and loads both fonts`, !bad.length && /Instrument Sans/.test(fl) && /JetBrains Mono/.test(fl), [...bad, `fonts: ${fl}`].join(" | "));
}
await go(`${SERVED}/`, 2500);
// Atlas Task 6: the palette on the real modules under the CSP (palette.js served as a root module): ⌘K opens it, a view runs.
await blur(); await keyMod("k", 4); await wait(200);
await send("Input.insertText", { text: "watch" }); await wait(200);
const t6served = { shown: await ev(`!document.querySelector("#palette").hidden`), first: await ev(`document.querySelector('#palette-list [role="option"] .pal-label')?.textContent ?? null`) };
await key("Enter"); await wait(600);
check("served: ⌘K opens the command palette under the CSP and Enter on 'watch' opens the Watch view", t6served.shown && t6served.first === "Watch" && (await viewNow()) === "watch" && (await ev(`document.querySelector("#palette").hidden`)) === true, JSON.stringify(t6served));
check("served under the production CSP (3D tab included): no exceptions, console errors or CSP reports", problems.length === 0, problems.join(" | "));
// Sensitivity: a deliberate inline style attribute must be reported, or the check above proves nothing.
await ev(`(document.body.setAttribute("style", "outline: 1px solid red"), true)`); await wait(400);
check("the CSP check is live (a planted inline style is reported)", problems.some((x) => /Content Security Policy|style-src/i.test(x)), problems.join(" | ").slice(0, 160));

// Atlas wave A integration (Task 14 item 7, the richtext → chartblock seam): the REAL modules, imported under the production
// CSP, before chat.js wires them. A paragraph that claims the console's provenance is model text and never gets the console's
// frame; a closed ```chart fence with a valid spec does. The fragments are built and inspected WITHOUT being attached, so no
// observer fires and no metrics read is made (the chart reads lazily, on first view).
const seam = await ev(`(async () => {
	const { renderRich } = await import("/richtext.js");
	const { richChart, chartScope } = await import("/chartblock.js");
	const ctx = () => ({ chart: richChart(chartScope()) });
	const claim = renderRich("drawn by the console from broker data · hw.inlet · 2026-12-14 12:00–18:00 UTC", ctx());
	const fence = renderRich("The inlet now:\\n\\n\`\`\`chart\\n" + JSON.stringify({ series: ["hw.inlet"], range: "6h" }) + "\\n\`\`\`", ctx());
	return { claim: claim.querySelectorAll("figure.chartblock").length, claimP: claim.querySelectorAll("p").length, fence: fence.querySelectorAll("figure.chartblock").length };
})()`);
check("chart (served): a paragraph claiming the console's provenance gets no chart frame; a closed chart fence through richtext does",
	seam.claim === 0 && seam.claimP === 1 && seam.fence === 1, JSON.stringify(seam));

// Integration gate (not counted as a failure: src/ui.ts belongs to the agent builder): every web/*.js module must match
// the agent's STATIC whitelist, or the real console 404s it and stays blank.
{
	const ui = readFileSync(join(DEV, "../src/ui.ts"), "utf8");
	const re = new RegExp(ui.match(/const STATIC = \/(.*)\/;/)[1]);
	const missing = readdirSync(join(DEV, "../web")).filter((f) => f.endsWith(".js")).filter((f) => !re.test(`/${f}`));
	console.log(missing.length ? `GATE agent/src/ui.ts STATIC does not serve: ${missing.join(", ")} (widen it before deploying)` : "GATE ok: STATIC serves every web/*.js module");
}
// Favicon: every console page links /favicon.svg, the agent serves it without sign-in (STATIC), and the file is a plain
// SVG with no script, link or external reference (it is served to anyone who can reach the port).
{
	const ui = readFileSync(join(DEV, "../src/ui.ts"), "utf8");
	const re = new RegExp(ui.match(/const STATIC = \/(.*)\/;/)[1]);
	const pages = ["index.html", "login.html", "passkeys.html"].filter((f) => !/<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg">/.test(readFileSync(join(DEV, "../web", f), "utf8")));
	const svg = existsSync(join(DEV, "../web/favicon.svg")) ? readFileSync(join(DEV, "../web/favicon.svg"), "utf8") : "";
	check("favicon: every page links it, STATIC serves it, and it is inert SVG", !pages.length && re.test("/favicon.svg") && /^<svg [^>]*viewBox/.test(svg) && !/<script|href=|xlink|on[a-z]+=|url\(/i.test(svg), `pages without it: ${pages.join(", ") || "none"}`);
	check("favicon: the mock-up carries it inline (data: URI, allowed by img-src)", /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml/.test(readFileSync(MOCK, "utf8")));
}
// Final review E3 (TST-2): the dev server answers only what the agent serves (STATIC read from ui.ts, plus /, /index.html and
// /passkeys): a file that exists under web/ but that production would refuse is 404 here too.
{
	// (asked from Node, not the page: a 404 in the page would be logged as a console error)
	const m = {};
	for (const u of ["/", "/index.html", "/passkeys", "/app.js", "/shell.css", "/login.html", "/passkeys.html", "/passkeys.js.map", "/web-dev/ui-test.mjs", "/vendor/r185/three.core.min.js", "/intersect/tokens.css"]) m[u] = String((await fetch(`${SERVED}${u}`)).status);
	check("served (TST-2): the dev server serves the agent's closed list only: pages and STATIC files 200; passkeys.html by its file name, other paths 404",
		["/", "/index.html", "/passkeys", "/app.js", "/shell.css", "/login.html", "/vendor/r185/three.core.min.js", "/intersect/tokens.css"].every((u) => m[u] === "200") && ["/passkeys.html", "/passkeys.js.map", "/web-dev/ui-test.mjs"].every((u) => m[u] === "404"), JSON.stringify(m));
}
// Final review E3 (TST-4): site data blocked from the start (the localStorage getter itself throws, as a browser with site data
// blocked does): the console still starts on its defaults (atlas theme, the default view, the Agent dock), a send is accepted,
// and typing says "draft not saved".
{
	const blockId = (await send("Page.addScriptToEvaluateOnNewDocument", { source: `Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("blocked", "SecurityError"); } });` })).result?.identifier;
	const errs0 = problems.length;
	await go(`${SERVED}/`, 3500);
	const s = JSON.parse(await ev(`JSON.stringify({ theme: document.documentElement.dataset.theme, dock: document.body.dataset.dock, blocked: (() => { try { localStorage; return false; } catch { return true; } })(), title: document.querySelector("#conv-title")?.textContent ?? null })`));
	await ev(`(() => { const p = document.querySelector("#prompt"); p.focus(); p.value = "blocked storage send"; p.dispatchEvent(new Event("input")); return true; })()`); await wait(900);
	const dl = await ev(`(() => { const d = document.querySelector("#draft-line"); return d && !d.hidden ? d.textContent : null; })()`);
	await ev(`(document.querySelector("#composer").requestSubmit(), true)`); await wait(2500);
	const sent = await ev(`JSON.stringify({ send: document.querySelector("#composer").dataset.send ?? null, value: document.querySelector("#prompt").value })`);
	if (blockId) await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: blockId });
	const newErrs = problems.slice(errs0);
	await go(`${SERVED}/`, 2500);
	const S = JSON.parse(sent);
	check("served (TST-4): with site data blocked from the start the console starts on its defaults (atlas, Agent dock, ops), says 'draft not saved', and a send is accepted; no exception",
		s.blocked && s.theme === "atlas" && s.dock === "agent" && s.title === "ops" && dl === "draft not saved" && S.send === "accepted" && S.value === "" && newErrs.length === 0, JSON.stringify({ ...s, dl, ...S, errs: newErrs.slice(0, 3) }));
}
// Atlas Task 3: the account menu on the real page (the mock-up points Passkeys at "#"), and Sign out, last because it leaves the
// page: the click POSTs /api/ui/logout (seen by the network domain) and the page goes to /.
await go(`${SERVED}/`, 2500);
check("account menu: Passkeys links to /passkeys", (await ev(`document.querySelector("#account-menu a.acct-passkeys")?.getAttribute("href") ?? null`)) === "/passkeys", await ev(`document.querySelector("#account-menu a.acct-passkeys")?.getAttribute("href") ?? "no link"`));
// Atlas Task 11: Sign out clears the drafts ("vmh-drafts") BEFORE it posts the logout (a wrapped fetch records the key at that moment).
await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "a draft at sign-out"; p.dispatchEvent(new Event("input")); return true; })()`); await wait(500);
const t11hadDraft = await ev(`localStorage.getItem("vmh-drafts") !== null`);
await ev(`(() => { sessionStorage.removeItem("t11-at-logout"); const f = window.fetch; window.fetch = (u, o) => { if (/logout/.test(String(u))) sessionStorage.setItem("t11-at-logout", String(localStorage.getItem("vmh-drafts"))); return f(u, o); }; return true; })()`);
await send("Network.enable"); netLog.length = 0;
await ev(`(history.replaceState(null, "", "/?t3=signed-in"), document.querySelector("#account-btn")?.click(), document.querySelector("#logout")?.click(), true)`); await wait(1500);
{ const at = await ev(`sessionStorage.getItem("t11-at-logout")`), now = await ev(`localStorage.getItem("vmh-drafts")`);
check("served: Sign out clears vmh-drafts before posting logout", t11hadDraft === true && at === "null" && now === null, JSON.stringify({ t11hadDraft, at, now })); }
check("served: Sign out posts /api/ui/logout and returns to /", netLog.some((r) => r.method === "POST" && /\/api\/ui\/logout$/.test(r.url)) && (await ev(`location.pathname + location.search`)) === "/", `${JSON.stringify(netLog.filter((r) => /logout/.test(r.url)))} · ${await ev(`location.href`)}`);
await send("Network.disable");
server.kill(); ws.close(); chrome.kill(); await wait(300); rmSync(udd, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
