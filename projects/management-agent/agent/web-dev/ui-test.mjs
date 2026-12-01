// ui-test.mjs: DEV ONLY. Interaction test of the phase 9 console in headless Chrome over the DevTools protocol (no
// Puppeteer or Playwright needed: Node's built-in WebSocket speaks CDP).
//
//   node projects/management-agent/agent/web-dev/ui-test.mjs [mockup.html]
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
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DEV = dirname(fileURLToPath(import.meta.url));
const MOCK = process.argv[2] ?? "/private/tmp/claude-501/-Users-zombie-pilot-Development-AI-xcp-ng-manager/1a8d3ddd-7079-49be-84db-73db75c1b8ed/scratchpad/ui-mockup.html";
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };

// ---- a minimal CDP client ------------------------------------------------------------------------------------------
const udd = mkdtempSync(join(tmpdir(), "ui-test-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${udd}`, "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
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
	if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") problems.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`.slice(0, 300));
	if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error" && !/favicon/.test(msg.params.entry.url ?? "")) problems.push(`log: ${msg.params.entry.text}`.slice(0, 300));
});
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${r.result.exceptionDetails.exception?.description}`); return r.result?.result?.value; };
const KEYS = { Enter: [13, "\r"], Escape: [27, ""], ArrowDown: [40, ""], ArrowUp: [38, ""] };
async function key(k) {
	const [code, text] = KEYS[k] ?? [k.toUpperCase().charCodeAt(0), k];
	await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, windowsVirtualKeyCode: code, text: text || undefined });
	await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, windowsVirtualKeyCode: code });
	await wait(120);
}
await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
async function go(url, settle = 1800) { await send("Page.navigate", { url }); await wait(settle); }
const rowNames = () => ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm)`);
const inspTitle = () => ev(`document.querySelector("#inspector:not([hidden]) #insp-title")?.textContent ?? null`);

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
await ev(`document.querySelectorAll("#fleet-body tr.vrow").forEach((r) => { r.__keep = 1; }), true`);
const before = await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]').textContent`);
await ev(`window.__mock.setPending("web-02", 99)`);
await ev(`document.dispatchEvent(new Event("visibilitychange")), true`); await wait(1500);
const after = await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]').textContent`);
check("refresh applies the changed figure", after.startsWith("99") && !before.startsWith("99"), `${before} → ${after}`);
check("only the changed row was rebuilt", (await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].filter((r) => !r.__keep).map((r) => r.dataset.vm).join(",")`)) === "web-02");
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
await ev(`[...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent)).click(), true`);
const prompt = await ev(`document.querySelector("#prompt").value`);
check("ask the agent pre-fills the composer", /web-01, web-03/.test(prompt) && (await ev(`document.activeElement?.id`)) === "prompt", prompt);
await ev(`(document.querySelector("#prompt").value = "", document.activeElement.blur(), true)`);

await key("z"); check("Z turns focus mode on", (await ev(`document.body.classList.contains("focus-panel")`)) === true);
await key("z"); check("Z turns it off", (await ev(`document.body.classList.contains("focus-panel")`)) === false);

// Inspector sections that fetch.
await key("4"); await wait(700);
check("performance section draws bars", (await ev(`document.querySelectorAll("#insp-body .perf-row").length`)) >= 5);
await key("6"); await wait(700);
check("activity section draws a timeline", (await ev(`document.querySelectorAll("#insp-body .tl-item").length`)) >= 3);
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

check("mock-up: no exceptions or console errors", problems.length === 0, problems.join(" | "));

// ==== part 2: the real modules under the production CSP ===============================================================
problems.length = 0;
const server = spawn(process.execPath, [join(DEV, "serve-dev.mjs"), "8479"], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
await go("http://127.0.0.1:8479/", 2500);
check("served: the fleet loads 29 rows", (await rowNames()).length === 29);
await ev(`document.querySelector('tr.vrow[data-vm="web-03"]').click(), true`); await wait(700);
check("served: the inspector opens", (await inspTitle()) === "web-03");
await key("3"); await wait(400);
check("served: processes section renders", (await ev(`document.querySelectorAll("#insp-body tbody tr").length`)) > 3);
await key("n"); await wait(800);
check("served: network tab renders", (await ev(`document.querySelectorAll("#tab-network .vm-chip").length`)) > 29);
for (const k of ["h", "b", "l", "w", "f"]) { await key(k); await wait(500); }
check("served: host, backups, log and watch tabs render", (await ev(`["host","backups","log","watch"].every((t) => document.querySelector("#tab-" + t).textContent.length > 40)`)) === true);
check("served under the production CSP: no exceptions, console errors or CSP reports", problems.length === 0, problems.join(" | "));
// Sensitivity: a deliberate inline style attribute must be reported, or the check above proves nothing.
await ev(`(document.body.setAttribute("style", "outline: 1px solid red"), true)`); await wait(400);
check("the CSP check is live (a planted inline style is reported)", problems.some((x) => /Content Security Policy|style-src/i.test(x)), problems.join(" | ").slice(0, 160));

server.kill(); ws.close(); chrome.kill(); await wait(300); rmSync(udd, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
