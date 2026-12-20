// scene3d-test.mjs: DEV ONLY. Test and screenshots of the console's 3D tab in Chrome over the DevTools protocol (the same
// minimal CDP client as ui-test.mjs; no Puppeteer).
//
//   node projects/management-agent/agent/web-dev/scene3d-test.mjs <mockup-3d.html> <screenshot-dir> [--gpu]
//   node projects/management-agent/agent/web-dev/scene3d-test.mjs <dir>/index.html <screenshot-dir>   (a build-mockup --folder build)
//
// Final review E4 (TRI-11, ruling T9-d): a --folder build (<dir>/index.html with <dir>/vendor/ beside it) is served over http from
// an ephemeral port on the loopback (a small static server for that folder only), because Chrome refuses the module import of
// ./vendor/r…/three.module.min.js from a file:// page; the single-file build is opened from file:// as before.
//
// Part 1 drives the single-file mock-up (web-dev/build-mockup.mjs output): the scene starts and draws, labels and the
// text alternative exist, dark/light and focus mode, a click on a label unfurls a card and its button opens the
// inspector, a click on the CANVAS picks the VM under the pointer, Tab/Enter/Esc work, the simulated activity changes
// the scene (a new sandbox grows in, a VM halts) without moving the camera, reduced motion draws no particles, and a
// 60-VM fleet keeps a reasonable frame time (fps and the WebGL renderer string are printed: a software renderer's
// figure is NOT the owner's Mac).
// Part 2 serves the REAL modules under the production CSP (serve-dev.mjs on an ephemeral port; SCENE3D_SERVE_PORT names a fixed one) and checks that three.js is NOT
// requested on Fleet (and the other views), nor on Environment while its scene band is collapsed, then that showing the band
// loads it from /vendor/ and draws with no exception, console error or CSP report. Atlas phase 3 Task 1: no add-on is asked for
// on another view, with the band collapsed or by drawing; loadAddons(THREE_DIR) then loads the nine /vendor/r185a/addons/ files
// under the CSP with no report, and they share the scene's THREE (part 1 checks the same on the mock-up's blob or folder copies).
// (Atlas Task 3: the 3D tab became the Environment view's scene band; #tab=environment, and the old #tab=3d still maps to it.
// The simulated activity runs only with #sim=1.)
// Screenshots go to <screenshot-dir>/scene3d-*.png. Exit code = number of failures.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename, normalize, extname } from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const DEV = dirname(fileURLToPath(import.meta.url));
const [MOCK, SHOTS] = process.argv.slice(2);
const GPU = process.argv.includes("--gpu");
if (!MOCK || !SHOTS) throw new Error("usage: scene3d-test.mjs <mockup-3d.html> <screenshot-dir> [--gpu]");
mkdirSync(SHOTS, { recursive: true });
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };

const udd = mkdtempSync(join(tmpdir(), "scene3d-test-chrome-"));
const flags = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${udd}`, "--window-size=1440,900", "--hide-scrollbars", ...(GPU ? ["--enable-gpu", "--use-angle=metal", "--ignore-gpu-blocklist"] : ["--enable-unsafe-swiftshader"]), "about:blank"];
const chrome = spawn(CHROME, flags, { stdio: "ignore" });
let port = null;
for (let i = 0; i < 100 && !port; i++) { await wait(100); const f = join(udd, "DevToolsActivePort"); if (existsSync(f)) port = Number(readFileSync(f, "utf8").split("\n")[0]); }
if (!port) throw new Error("Chrome did not start");
const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 0; const pending = new Map(); const problems = []; const requests = [];
ws.addEventListener("message", (m) => {
	const msg = JSON.parse(m.data);
	if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
	if (msg.method === "Runtime.exceptionThrown") problems.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`.slice(0, 300));
	if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") problems.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`.slice(0, 300));
	if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error" && !/favicon/.test(msg.params.entry.url ?? "")) problems.push(`log: ${msg.params.entry.text}`.slice(0, 300));
	if (msg.method === "Network.requestWillBeSent") requests.push(msg.params.request.url);
});
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${r.result.exceptionDetails.exception?.description}`); return r.result?.result?.value; };
async function key(k, mods = 0) {
	const codes = { Enter: 13, Escape: 27, Tab: 9, ArrowLeft: 37, ArrowRight: 39 };
	await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, modifiers: mods, windowsVirtualKeyCode: codes[k] ?? k.toUpperCase().charCodeAt(0), text: k.length === 1 ? k : k === "Enter" ? "\r" : undefined });
	await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, modifiers: mods, windowsVirtualKeyCode: codes[k] ?? k.toUpperCase().charCodeAt(0) });
	await wait(150);
}
async function click(x, y) { for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }); await wait(250); }
async function shot(name) { const r = await send("Page.captureScreenshot", { format: "png" }); const f = join(SHOTS, `scene3d-${name}.png`); writeFileSync(f, Buffer.from(r.result.data, "base64")); console.log(`     screenshot ${f}`); }
await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable"); await send("Network.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
// A hash-only change is a same-document navigation (no reload): a query string that changes every time forces a real load.
let loads = 0;
async function go(url, settle = 3500) { const u = url.startsWith("file:") || (folderServer && url.startsWith(base)) ? url.replace("#", `?load=${++loads}#`) : url; await send("Page.navigate", { url: u }); await wait(settle); }
// [data-stats] is written by the render loop (at most once a second), so a read straight after a navigation can come before the
// first frame (Task 16: one run in 8 read null). stats() polls for it, bounded (Atlas Task 17, item 7); statsOnce() is the
// single read, kept for the check that shows why the poll is needed.
const statsOnce = async () => JSON.parse((await ev(`document.querySelector("#s3-stage")?.dataset.stats ?? "null"`)) ?? "null");
async function stats(maxMs = 8000) {
	for (const t0 = Date.now(); ; await wait(200)) { const st = await statsOnce(); if (st !== null || Date.now() - t0 >= maxMs) return st; }
}
// Task 17: the scene's flows of its last draw (the read-only test view of scene3d.js, through the mock-up's window.__mock).
const sceneFlows = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.flows ?? null)`));
const cardTitle = () => ev(`document.querySelector("#s3-card:not([hidden]) #s3-card-title")?.textContent ?? null`);
// Atlas phase 3 Task 2: labels sit to the RIGHT of their block (the label column), so a point under a label is no longer on its block.
// blockAt(name) reads the block's own projected centre from the scene's read-only test view (sceneStats().blocks[].at, stage
// pixels) and returns it in page pixels, or null when the guest has no block on screen. Another guest's label or a "+N" group may lie
// over part of a block, so the first point (the centre, then points nearer its middle first) where the canvas itself is under the
// pointer is chosen.
async function blockAt(name) {
	return JSON.parse(await ev(`(() => { const b = (window.__mock.sceneStats?.()?.blocks ?? []).find((x) => x.name === ${JSON.stringify(name)}), r = document.querySelector("#s3-stage").getBoundingClientRect();
		if (!b?.at) return "null";
		const c = document.querySelector("#s3-stage canvas"), pts = [[b.at.x, b.at.y]];
		if (b.rect) for (const fy of [0.5, 0.4, 0.6, 0.3, 0.7]) for (const fx of [0.5, 0.4, 0.6, 0.3, 0.7]) pts.push([b.rect.x0 + (b.rect.x1 - b.rect.x0) * fx, b.rect.y0 + (b.rect.y1 - b.rect.y0) * fy]);
		const p = pts.find(([x, y]) => document.elementFromPoint(r.left + x, r.top + y) === c) ?? pts[0];
		return JSON.stringify({ x: r.left + p[0], y: r.top + p[1] }); })()`));
}

// ==== part 1: the mock-up ===========================================================================================
// (E4: a folder build is served over http from an ephemeral loopback port; the single file stays on file://)
const FOLDER_DIR = basename(MOCK) === "index.html" && existsSync(join(dirname(MOCK), "vendor")) ? dirname(MOCK) : null;
let folderServer = null, base = `file://${MOCK}`;
if (FOLDER_DIR) {
	const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };
	folderServer = createServer((req, res) => {
		const rel = normalize(decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname).slice(1) || "index.html");
		const file = join(FOLDER_DIR, rel);
		if (rel.startsWith("..") || !file.startsWith(FOLDER_DIR) || !existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
		res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
		res.end(readFileSync(file));
	});
	await new Promise((r) => folderServer.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${folderServer.address().port}/index.html`;
	console.log(`     folder build served at ${base}`);
}
// (sim=1: the particles below come from the simulated activity, which starts only on request since Atlas Task 3.)
await go(`${base}#theme=dark&tab=environment&sim=1`, 4500);
console.log(`     webgl renderer: ${await ev(`document.querySelector("#s3-stage")?.dataset.renderer ?? "none"`)}`);
check("the scene starts (canvas, no failure message)", (await ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden`)) === true, await ev(`document.querySelector("#s3-msg")?.textContent`));
check("a label per VM and component", (await ev(`document.querySelectorAll("#s3-labels .s3-lbl.vm").length`)) === 29 && (await ev(`!!document.querySelector('.s3-lbl[data-key="c:host"]')`)) === true);
check("the text alternative describes the scene", /29 VMs/.test(await ev(`document.querySelector("#s3-summary").textContent`)), (await ev(`document.querySelector("#s3-summary").textContent`)).slice(0, 160));
check("the gateway (gw-01) and Xen Orchestra (orch-01) come from the agent's role field (Task 17)", /sandbox gateway is gw-01/.test(await ev(`document.querySelector("#s3-summary").textContent`)) && /Xen Orchestra: orch-01/.test(await ev(`document.querySelector("#s3-summary").textContent`)), await ev(`document.querySelector("#s3-summary").textContent`));
let st = await stats();
check("frames are drawn and particles move", st && st.fps > 0 && st.particles > 0, JSON.stringify(st));
// Task 17 item 7: straight after a navigation the stats are read through the bounded poll, never a single early read.
await go(`${base}#theme=dark&tab=environment`, 0);
{ const early = await statsOnce(), polled = await stats(); console.log(`     [data-stats] straight after navigation: ${JSON.stringify(early)} (a single read; the old helper's)`); check("[data-stats] is read after the first rendered frame (bounded poll), not straight after navigation", polled !== null, JSON.stringify({ early, polled })); }
await go(`${base}#theme=dark&tab=environment&sim=1`, 4500);
await shot("dark-normal");
// Task 2 fix round 1 (review Important 1 and 2): measured on the rendered labels at the default Angle view (29 guests, the band with
// the dock open): the label column must hold most labels, folding only real label collisions, and no urgent (fault) guest may be folded.
// Threshold: more than half the guests' labels shown (c26d1b9 showed 7 of 29). Faults: the guests whose label is lvl-fault.
const labelCensus = () => ev(`JSON.stringify((() => {
	const vm = [...document.querySelectorAll("#s3-labels .s3-lbl.vm")];
	const folded = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((g) => !g.hidden).flatMap((g) => (g.dataset.keys ?? "").split(" ").filter(Boolean));
	const faults = vm.filter((b) => b.classList.contains("lvl-fault")).map((b) => b.dataset.key);
	return { total: vm.length, shown: vm.filter((b) => !b.classList.contains("hid")).length, folded: folded.length, faults: faults.length, faultsFolded: faults.filter((k) => folded.includes(k)), faultsHidden: faults.filter((k) => document.querySelector(\`.s3-lbl[data-key="\${k}"]\`)?.classList.contains("hid")) };
})())`).then(JSON.parse);
{
	const c = await labelCensus();
	console.log(`     label census at the default Angle view: ${JSON.stringify(c)}`);
	check("P3 T2 fix 1: at the default Angle view most guests' labels show in the label column (more than half of 29)", c.total === 29 && c.shown > 14, JSON.stringify(c));
	check("P3 T2 fix 1 (R9-C): no fault guest's label is folded or hidden at the default view", c.faults > 0 && c.faultsFolded.length === 0 && c.faultsHidden.length === 0, JSON.stringify(c));
}
const camBefore = await ev(`document.querySelector('.s3-lbl[data-key="c:host"]').style.transform`);

// Unfurl a card from a label, then open the inspector from it.
await ev(`[...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "db-01").click(), true`); await wait(600);
check("clicking a label unfurls its card", (await cardTitle()) === "db-01");
check("the card shows status and figures", /reboot/.test(await ev(`document.querySelector("#s3-card").textContent`)) && /open in inspector/.test(await ev(`document.querySelector("#s3-card").textContent`)));
await shot("dark-card");
await ev(`[...document.querySelectorAll("#s3-card button")].find((b) => /open in inspector/.test(b.textContent)).click(), true`); await wait(800);
check("the card's button opens the inspector on that VM", (await ev(`document.querySelector("#inspector:not([hidden]) #insp-title")?.textContent ?? null`)) === "db-01");
await shot("dark-inspector");
await key("Escape"); await wait(300);

// Pick on the canvas: click just below a VM's label (on its block).
await ev(`document.activeElement?.blur(), true`);
const pos = (await blockAt("web-02")) ?? { x: -1, y: -1 };
await click(pos.x, pos.y);
check("a click on the canvas picks the VM under the pointer", (await cardTitle()) === "web-02", `clicked ${Math.round(pos.x)},${Math.round(pos.y)} → ${await cardTitle()}`);
await key("Escape");
check("Esc closes the card", (await cardTitle()) === null);

// Keyboard: Tab from the stage reaches the host's button, Enter unfurls, Esc closes and gives focus back.
await ev(`document.querySelector("#s3-stage").focus(), true`);
await key("Tab");
check("Tab reaches the first component (host)", (await ev(`document.activeElement?.dataset?.key`)) === "c:host");
await key("Enter"); await wait(400);
check("Enter unfurls the focused component", (await cardTitle()) === "lab-host-01");
await key("Escape");
check("Esc gives focus back to the component's button", (await ev(`document.activeElement?.dataset?.key`)) === "c:host" && (await cardTitle()) === null);
await ev(`document.querySelector("#s3-stage").focus(), true`);
await key("ArrowLeft"); await key("ArrowLeft"); await wait(800);
check("arrow keys orbit the camera", (await ev(`document.querySelector('.s3-lbl[data-key="c:host"]').style.transform`)) !== camBefore);
await key("0"); await wait(1500);

// Pointer: a drag orbits, a shift-drag pans, the wheel zooms (over the canvas and over a label), hovering a block shows
// its tooltip. Every check compares the host label's screen position (it moves only when the camera does).
const hostT = () => ev(`document.querySelector('.s3-lbl[data-key="c:host"]').style.transform`);
async function drag(x0, y0, x1, y1, modifiers = 0) {
	await send("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y: y0, button: "left", buttons: 1, clickCount: 1, modifiers });
	for (let i = 1; i <= 8; i++) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + ((x1 - x0) * i) / 8, y: y0 + ((y1 - y0) * i) / 8, button: "left", buttons: 1, modifiers });
	await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x1, y: y1, button: "left", buttons: 0, clickCount: 1, modifiers }); await wait(900);
}
const R = JSON.parse(await ev(`JSON.stringify(document.querySelector("#s3-stage").getBoundingClientRect())`));
// Empty floor under the toolbar: the first point of a short scan where the canvas itself is under the pointer (Atlas phase 3 Task 2:
// labels and "+N" groups now sit beside the blocks, and one may be at the stage's middle).
// (fix round 1: read again before each drag: the previous drag moved the labels, and one may now cover the old point)
const canvasPt = async () => JSON.parse(await ev(`(() => { const c = document.querySelector("#s3-stage canvas"), R = ${JSON.stringify(R)};
	for (const dy of [70, 60, 80, 50, 90, 110, 130, 150]) for (const fx of [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9, 0.05, 0.95]) { const x = R.left + R.width * fx, y = R.top + dy; if (document.elementFromPoint(x, y) === c) return JSON.stringify([x, y]); }
	return JSON.stringify([R.left + R.width * 0.5, R.top + 70]); })()`));
let [ex, ey] = await canvasPt();
let before = await hostT(); await drag(ex, ey, ex + 120, ey + 30);
check("a mouse drag orbits", (await hostT()) !== before);
[ex, ey] = await canvasPt(); before = await hostT(); await drag(ex, ey, ex - 80, ey + 10, 8);
check("a shift-drag pans", (await hostT()) !== before);
before = await hostT(); await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: ex, y: ey, deltaX: 0, deltaY: 240 }); await wait(900);
check("the wheel zooms", (await hostT()) !== before);
await ev(`document.querySelector("#s3-stage").focus(), true`); await key("0"); await wait(1500); // back home, so the label is on the stage
const lb = JSON.parse(await ev(`JSON.stringify(document.querySelector('.s3-lbl[data-key="c:host"]').getBoundingClientRect())`));
before = await hostT(); await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: lb.left + 4, y: lb.top + 4, deltaX: 0, deltaY: -240 }); await wait(900);
check("the wheel zooms over a label too", (await hostT()) !== before, `label at ${Math.round(lb.left)},${Math.round(lb.top)}`);
await key("0"); await wait(1500);
const hv = (await blockAt("web-02")) ?? { x: -1, y: -1 };
await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hv.x, y: hv.y }); await wait(700);
check("hovering a block shows its tooltip", /web-02/.test(await ev(`document.querySelector("#s3-tip").hidden ? "" : document.querySelector("#s3-tip").textContent`)), await ev(`document.querySelector("#s3-tip").textContent`));
await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: ex, y: ey }); await wait(300);

// A failing engine load says what failed and offers a retry that really retries (nothing cached).
await go(`${base}#theme=dark&tab=fleet`, 2500);
await ev(`(() => { globalThis.__realLoad = globalThis.__vmhLoadThree; globalThis.__vmhLoadThree = () => Promise.reject(new Error("blocked for the test")); return true; })()`);
await ev(`document.activeElement?.blur(), true`); await key("e"); await wait(1500);
const failText = await ev(`document.querySelector("#s3-msg").hidden ? "" : document.querySelector("#s3-msg").textContent`);
check("a failed three.js load names the engine, not WebGL, and offers a retry", /engine \(three\.js/.test(failText) && /blocked for the test/.test(failText) && /try again/.test(failText), failText.slice(0, 160));
await ev(`(() => { globalThis.__vmhLoadThree = globalThis.__realLoad; return true; })()`);
await ev(`[...document.querySelectorAll("#s3-msg button")].find((b) => /try again/.test(b.textContent)).click(), true`); await wait(3000);
check("try again starts the scene", (await ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden`)) === true);

// Focus mode and themes.
await go(`${base}#theme=dark&tab=environment&focus=1`, 4500); await shot("dark-focus");
await go(`${base}#theme=light&tab=environment&focus=1`, 4500); await shot("light-focus");
// (sim=1: frames are drawn while particles fly, so the battery checks below can see the loop stop; fix round 1.)
await go(`${base}#theme=light&tab=environment&sim=1`, 4500); await shot("light-normal");
// A theme switch recolours in place (no reload): the scene keeps running.
await ev(`document.querySelector("#theme").click(), true`); await wait(800);
await shot("theme-switched");
check("theme switch keeps the scene", (await ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden`)) === true);
// Battery: on another tab the loop stops (the stats, refreshed once a second while drawing, stay the same), and resumes.
// Fix round 1: before leaving, the loop is drawing (the stats change) and the scene polls vm-stats; away, neither happens.
await ev(`document.activeElement?.blur(), true`);
const vmStats = () => ev(`window.__mock.apiCount("/api/view/vm-stats")`);
const on0 = await ev(`document.querySelector("#s3-stage").dataset.stats`), p0 = await vmStats(); await wait(12_000);
const on1 = await ev(`document.querySelector("#s3-stage").dataset.stats`), p1 = await vmStats();
check("on show: the 3D loop draws and the scene polls vm-stats (the checks below can fail)", on0 !== on1 && p1 > p0, JSON.stringify({ drawing: on0 !== on1, polled: p1 - p0 }));
await key("f"); await wait(1500);
const hid1 = await ev(`document.querySelector("#s3-stage").dataset.stats`), q0 = await vmStats(); await wait(2500);
check("another tab on show: the 3D loop is stopped", (await ev(`document.querySelector("#s3-stage").dataset.stats`)) === hid1);
await wait(9500);
check("another tab on show: the scene asks for no vm-stats", (await vmStats()) === q0, String((await vmStats()) - q0));
await key("e"); await wait(2500);
check("back on the 3D tab: it draws again", (await ev(`document.querySelector("#s3-stage").dataset.stats`)) !== hid1);

// Name clash: guests called "host" and "broker" are VMs of their own; the components keep their own buttons and cards.
await go(`${base}#theme=dark&tab=environment&extra=host,broker`, 4500);
check("a VM named like a component gets its own button", (await ev(`!![...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "host") && !![...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "broker") && !!document.querySelector('.s3-lbl[data-key="c:host"]') && !!document.querySelector('.s3-lbl[data-key="c:broker"]')`)) === true);
await ev(`[...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "host").click(), true`); await wait(500);
check("…and its own VM card", (await cardTitle()) === "host" && /open in inspector/.test(await ev(`document.querySelector("#s3-card").textContent`)));
await ev(`document.querySelector('.s3-lbl[data-key="c:broker"]').click(), true`); await wait(500);
check("…while the broker component keeps its card", (await cardTitle()) === "broker" && /credentials/.test(await ev(`document.querySelector("#s3-card").textContent`)));

// Duplicate names, a failing source, a removed VM with its card open, and a VM that comes back mid-removal.
const L = (n) => `[...document.querySelectorAll(".s3-lbl.vm")].filter((b) => b.querySelector(".n")?.textContent === "${n}")`;
await go(`${base}#theme=dark&tab=environment&dup=web-01`, 4500);
check("two VMs with the same name are two blocks (keyed by uuid)", (await ev(`(() => { const t = ${L("web-01")}; return t.length === 2 && t[0].dataset.key !== t[1].dataset.key; })()`)) === true);
// Task 17 item 6: a shared name says WHY there are no figures (vm-stats is read by name), never "no stats yet".
{ await ev(`${L("web-01")}[0].click(), true`); await wait(500); const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""`); await key("Escape");
	check("a shared-name guest's card says why it has no figures (2 guests named web-01: vm-stats is read by name)", /2 guests named web-01: vm-stats is read by name/.test(t) && !/no stats yet/.test(t), t.slice(0, 300)); }
await ev(`window.__mock.failView("vms", true)`); await wait(2500);
const capFail = await ev(`document.querySelector("#s3-caption").textContent`);
check("a failing VM list: the scene stays, the caption says how old the data is", /data from \d\d:\d\d \(could not refresh\)/.test(capFail) && (await ev(`document.querySelectorAll(".s3-lbl.vm").length`)) === 30 && (await ev(`document.querySelector("#s3-msg").hidden`)) === true, capFail);
await ev(`window.__mock.failView("vms", false)`); await wait(2500);
check("…and recovers when the VM list answers again", !/could not refresh/.test(await ev(`document.querySelector("#s3-caption").textContent`)));
await ev(`${L("web-03")}[0].click(), true`); await wait(500);
check("card open on web-03", (await cardTitle()) === "web-03");
await ev(`window.__mock.remove("web-03")`); await wait(2500);
check("a removed VM's open card says it is no longer present", (await cardTitle()) === "no longer present" && (await ev(`${L("web-03")}.length`)) === 0);
await key("Escape");
await ev(`window.__mock.flicker("web-02", 400)`); await wait(3000);
check("a VM back mid-removal has its button again", (await ev(`${L("web-02")}.length`)) === 1);
await ev(`document.activeElement?.blur(), true`);
const fp = (await blockAt("web-02")) ?? { x: -1, y: -1 };
await click(fp.x, fp.y);
check("…and is pickable on the canvas again", (await cardTitle()) === "web-02", `clicked ${Math.round(fp.x)},${Math.round(fp.y)} → ${await cardTitle()}`);
await key("Escape");

// Live updates from the simulation (it starts when the 3D tab opens): a sandbox appears at 40 s, ci-runner-03 halts at 20 s.
// (Atlas Task 3: the simulation starts only with #sim=1; Environment is the default view and must not change by itself.)
await go(`${base}#theme=dark&tab=environment&focus=1&sim=1`, 3000);
await shot("before-change");
const t0 = await ev(`document.querySelector('.s3-lbl[data-key="c:host"]').style.transform`);
await wait(43_000);
check("a new sandbox appears in the scene", (await ev(`!![...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "sbx-alpha-04")`)) === true);
check("a VM's state change reaches the scene", /ci-runner-03/.test(await ev(`document.querySelector("#s3-changes").textContent`)), await ev(`document.querySelector("#s3-changes").textContent`));
check("updates keep the camera where it was", (await ev(`document.querySelector('.s3-lbl[data-key="c:host"]').style.transform`)) === t0);
st = await stats();
// (Atlas Task 4: the scene reads one guest's vm-stats per 10 s tick, not three, so fewer measured-traffic flows exist after 43 s;
// the check names the activity itself, from the scene's text summary: at 43 s the simulated backup run is going, the lock window
// 10-40 s has just closed.)
const active = await ev(`document.querySelector("#s3-summary")?.textContent.match(/Active now: [^.]*/)?.[0] ?? ""`);
// (Task 17: HEAD 9248d61 counted 28 flow objects here: 1 control, 4 per-guest backup flows, 3 sandbox egress lines and about 20
// net flows. The backup run is now ONE flow and egress is gone, so about 22 remain; the floor moves from 20 to 15 to keep the
// same margin over the sampled guests' net flows.)
const FLOWS_AT_43 = 15;
check("activity flows run (the simulated backup run is going; the lock window has closed by now: final review E5)", st && st.flows > FLOWS_AT_43 && /backup run/.test(active), `${active} · ${JSON.stringify(st)}`);
{ const fl = await sceneFlows() ?? [], bk = fl.filter((f) => f.kind === "backup");
	check("Task 17: the backup run is ONE job-level flow (host to backups) naming no guest, and nothing is drawn as egress",
		bk.length === 1 && bk[0].vm === null && !bk[0].route.some((x) => /^(vm|bus|spine|sbxbus):/.test(x)) && !fl.some((f) => f.kind === "egress" || f.route.includes("out")), JSON.stringify(bk)); }
await shot("after-change");
await wait(60_000);
// The simulation pauses off the 3D tab: on the fleet tab the row count stays put for 25 s.
await ev(`document.activeElement?.blur(), true`); await key("f"); await wait(1500);
const rows0 = await ev(`document.querySelectorAll("#fleet-body tr.vrow").length`); await wait(25_000);
check("mock: the simulation is paused while the 3D tab is not shown", (await ev(`document.querySelectorAll("#fleet-body tr.vrow").length`)) === rows0 && rows0 > 0, String(rows0));
await key("e"); await wait(1500);
check("the sandbox is destroyed later", (await ev(`!![...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "sbx-alpha-04")`)) === false);

// Task 17: traffic from evidence. Two guests only (a sandbox and an ordinary one), so both are sampled within a few 10 s ticks;
// every vm-stats answer carries send only, then receive only, then zero (window.__mock.statsVariant, mock-api.js).
{
	await go(`${base}#theme=dark&tab=environment&focus=1&dup=sbx-alpha-02`, 3000);
	// item 6 for a sandbox: its traffic row says why it has no figures when its name is shared.
	await ev(`${L("sbx-alpha-02")}[0].click(), true`); await wait(500);
	const sc = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""`); await key("Escape");
	check("Task 17: a shared-name sandbox's traffic row says why it has no figures", /traffic2 guests named sbx-alpha-02: vm-stats is read by name/.test(sc), sc.slice(0, 400));
	await go(`${base}#theme=dark&tab=environment&focus=1`, 3000);
	await ev(`(window.__mock.statsVariant.v = "txonly", window.__mock.inventory.vms.map((e) => e.vm).filter((n) => n !== "sbx-alpha-01" && n !== "web-02").forEach((n) => window.__mock.remove(n)), true)`);
	const net = async () => (await sceneFlows() ?? []).filter((f) => f.kind === "net");
	const both = async (pred) => { let fl = []; for (const t0 = Date.now(); Date.now() - t0 < 30_000; await wait(1000)) { fl = await net(); if (pred(fl)) break; } return fl; };
	const sampled = (fl) => ["sbx-alpha-01", "web-02"].every((n) => fl.some((f) => f.vm === n));
	let fl = await both(sampled);
	check("Task 17: send only (receive measured 0): each guest has a send flow and no receive; the sandbox's is its own send, not egress",
		sampled(fl) && fl.every((f) => f.dir === "send" && f.active) && fl.find((f) => f.vm === "sbx-alpha-01")?.route.join() === fl.find((f) => f.vm === "sbx-alpha-01")?.route.filter((x) => /^(vm|bus):/.test(x)).join() && !(await sceneFlows()).some((f) => f.kind === "egress"), JSON.stringify(fl));
	await ev(`(window.__mock.statsVariant.v = "rxonly", true)`);
	fl = await both((x) => sampled(x) && x.every((f) => f.dir === "receive"));
	check("Task 17: receive only: only receive flows", sampled(fl) && fl.every((f) => f.dir === "receive"), JSON.stringify(fl));
	await ev(`(window.__mock.statsVariant.v = "zero", true)`);
	fl = await both((x) => x.length === 0);
	// (no particles at all: nothing else moves here, the lock is free and no run is going; bounded wait for any in flight to land)
	let parts = null; for (const t0 = Date.now(); Date.now() - t0 < 6000; await wait(500)) { parts = (await stats())?.particles ?? null; if (parts === 0) break; }
	check("Task 17: zero rates: no traffic flow, data-net-flows 0 and no particles", fl.length === 0 && (await ev(`document.querySelector("#s3-stage").dataset.netFlows`)) === "0" && parts === 0, JSON.stringify({ fl, parts }));
	await ev(`(window.__mock.statsVariant.v = "ok", true)`);
}

// ---- Atlas Task 21 (Codex 004-04, Q4, hypothesis 3; Task 19 review item 8) ------------------------------------------------------
/** Wait (at most ms) until the async predicate holds; → its last value (a falsy result fails the check, never hangs). */
const until21 = async (fn, ms = 30_000, step = 1000) => { let v; for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(step)) { v = await fn(); if (v) return v; } return v; };
/** The card of the VM label named n (clicked, read, closed). */
const card21 = async (n) => { await ev(`(${L(n)}[0]?.click(), true)`); await wait(350); const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""`); await key("Escape"); await wait(100); return t; };
{
	// The whole fleet (29 guests on screen): the vm-stats round is about 290 s, so a sample can be older than 3 min and still
	// within the adaptive limit (max(3 min, 2 x the round)): the aged window exists only here, never with two guests.
	await go(`${base}#theme=dark&tab=environment&focus=1`, 3000);
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, window.__mock.misc.lock = { held: false }, true)`);
	const net = async () => ((await sceneFlows()) ?? []).filter((f) => f.kind === "net");
	const first = await until21(async () => (await net()).find((f) => f.mib > 0.05) ?? null, 20_000);
	const vm = first?.vm ?? null, mine = async () => (await net()).filter((f) => f.vm === vm);
	const fresh = await mine();
	await ev(`window.__mock.shiftClock(200_000)`);
	const aged = await until21(async () => { const x = await mine(); return x.length && x.every((f) => f.aged) ? x : null; }, 6000, 300) ?? await mine();
	const same = (a) => fresh.find((f) => f.key === a.key);
	check("Task 21: past 3 min (within the adaptive limit) a guest's traffic is drawn aged: still moving, slower (a lower particle rate) and its flow states the age",
		Boolean(vm) && fresh.length > 0 && fresh.every((f) => !f.aged) && aged.length === fresh.length && aged.every((f) => f.aged && f.active && same(f) && f.rate < same(f).rate && /3 min old/.test(f.title)),
		JSON.stringify({ vm, fresh, aged }));
	const agedParts = await until21(async () => (await stats())?.aged ?? 0, 6000, 300);
	check("Task 21: the renderer draws the aged guest's particles dimmed (its frame statistics count aged particles)", agedParts > 0, JSON.stringify(await stats()));
	check("Task 21: the legend says what dim motion means", /dim.*over 3 min/i.test(await ev(`document.querySelector("#s3-legend")?.textContent ?? ""`)), await ev(`document.querySelector(".s3-leg-note")?.textContent ?? ""`));
	const vcard = await card21(vm);
	check("Task 21: the aged guest's card states the age and that its motion is dimmed", /sample 3 min old/.test(vcard) && /dimmed/.test(vcard), vcard.slice(0, 500));
	// Task 22 (Task 21 review item 9): with motion off (the console's switch, key .) nothing moves, so nothing says "dimmed and
	// slowed": the card and the label's accessible name keep the age only. Motion back on: the words come back.
	const ariaOf = (n) => ev(`${L(n)}[0]?.getAttribute("aria-label") ?? ""`);
	await ev(`(document.activeElement?.blur(), true)`); await key("."); await wait(600);
	const offMotion = await ev(`document.documentElement.dataset.motion ?? ""`), offCard = await card21(vm), offAria = await ariaOf(vm);
	await ev(`(document.activeElement?.blur(), true)`); await key("."); await wait(1500);
	const onMotion = await ev(`document.documentElement.dataset.motion ?? ""`), onAria = await ariaOf(vm);
	check("Task 22: with motion off the aged guest's card and accessible name give the sample's age without 'dimmed and slowed'; with motion on they say it",
		offMotion === "off" && /sample 3 min old/.test(offCard) && !/dimmed/.test(offCard) && /3 min old/.test(offAria) && !/dimmed/.test(offAria) && /dimmed and slowed/.test(onAria),
		JSON.stringify({ offMotion, onMotion, offCard: offCard.slice(0, 400), offAria, onAria }));
	// A CPU-only sample draws no traffic, so past 3 min it says its age without "dimmed": the next guest the round robin reads after
	// the switch to CPU-only answers (its vm-stats call is seen in the mock's log), then the clock moves 200 s on.
	const calls0 = await ev(`window.__mock.calls.length`);
	await ev(`(window.__mock.statsVariant.v = "cpuonly", true)`);
	const cpuVm = await until21(async () => { const p = await ev(`window.__mock.calls.slice(${calls0}).map((c) => c.path).find((x) => x.startsWith("/api/view/vm-stats?name=")) ?? null`); return p ? decodeURIComponent(p.split("name=")[1]) : null; }, 25_000, 500);
	await wait(1500);
	await ev(`window.__mock.shiftClock(200_000)`); await wait(1500);
	const cpuAria = cpuVm ? await ariaOf(cpuVm) : "";
	await ev(`(window.__mock.shiftClock(-200_000), window.__mock.statsVariant.v = "ok", true)`);
	check("Task 22: an aged CPU-only sample (no traffic drawn) gives its age without 'dimmed and slowed'",
		Boolean(cpuVm) && /3 min old/.test(cpuAria) && !/dimmed/.test(cpuAria), JSON.stringify({ cpuVm, cpuAria }));
	// Labels off: no label carries the age, so the block's hover tooltip must.
	for (let i = 0; i < 3 && !/off/.test(await ev(`document.querySelector("#s3-labels-btn").textContent`)); i++) await ev(`(document.querySelector("#s3-labels-btn").click(), true)`);
	// (closing the card gave the label focus, and a focused label always shows, over its block: blur it so labels are really off)
	await ev(`(document.activeElement?.blur(), true)`); await wait(600);
	// (Atlas P3 Task 2: the block's own centre, since the label sits beside it)
	const at = await (async () => { const p = await blockAt(vm); return p ? { ...p, hid: await ev(`${L(vm)}[0]?.classList.contains("hid") ?? null`) } : null; })();
	if (at) { await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y }); await wait(800); }
	const tip = await ev(`document.querySelector("#s3-tip").hidden ? "" : document.querySelector("#s3-tip").textContent`);
	check("Task 21: with labels off, hovering the aged guest's block shows a tooltip with its name and the sample's age",
		Boolean(at) && at.hid === true && tip.includes(vm) && /3 min old/.test(tip) && /dimmed/.test(tip), JSON.stringify({ at, tip }));
	await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 }); await wait(200);
	await ev(`(document.querySelector("#s3-labels-btn").click(), true)`); // (off → auto)
	// Past the adaptive limit (about 580 s for 29 guests) the motion stops.
	await ev(`window.__mock.shiftClock(420_000)`);
	const gone = await until21(async () => ((await mine()).length === 0 ? [] : null), 6000, 300);
	check("Task 21: past the adaptive limit the aged guest's motion stops", Array.isArray(gone) && gone.length === 0, JSON.stringify(await mine()));
	await ev(`window.__mock.shiftClock(-620_000)`);

	// Hypothesis 3: an inventory collection is ONE aggregate flow (broker → the guests as a whole), never a flow per guest.
	const invOf = async () => ((await sceneFlows()) ?? []).filter((f) => f.kind === "inventory");
	const before = await invOf();
	await ev(`(window.__mock.collect(30_000), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const inv = await until21(async () => { const x = await invOf(); return x.length ? x : null; }, 10_000, 500) ?? [];
	check("Task 21: inventory running → exactly one inventory flow, from the broker, naming no guest",
		before.length === 0 && inv.length === 1 && inv[0].vm === null && inv[0].active && inv[0].route[0] === "broker" && !inv[0].route.some((s) => /^(vm|vmtop|bus|spine|sbxbus):/.test(s)) && /one flow for the whole job/.test(JSON.stringify(inv[0].rows)),
		JSON.stringify({ before, inv }));
	// Task 22 (Task 21 review item 10): the flow goes when the job ends, and when the inventory read fails (no answer is no evidence
	// that a collection is going).
	await ev(`(window.__mock.collectEnd(), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const ended = await until21(async () => ((await invOf()).length === 0 ? "gone" : null), 10_000, 500);
	await ev(`(window.__mock.collect(30_000), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const again = await until21(async () => ((await invOf()).length === 1 ? "back" : null), 10_000, 500);
	await ev(`(window.__mock.failGet("/api/view/inventory", 502), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const failed = await until21(async () => ((await invOf()).length === 0 ? "gone" : null), 10_000, 500);
	await ev(`(window.__mock.failGet("/api/view/inventory", 0), window.__mock.collectEnd(), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	check("Task 22: the inventory flow disappears when the collection ends and when the inventory read fails",
		ended === "gone" && again === "back" && failed === "gone", JSON.stringify({ ended, again, failed, now: await invOf() }));

	// Task 19 review item 8: the broker's padlock never looks free while the lock is unknown.
	const look = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.brokerLock ?? null)`));
	const reread = async () => { await ev(`window.__mock.readShared().then(() => true)`); await wait(700); };
	await reread();
	const lfree = await until21(look, 5000, 300);
	await ev(`window.__mock.failGet("/api/view/lock", 502)`); await reread();
	const lunk = await until21(async () => { const l = await look(); return l?.state === "unknown" ? l : null; }, 5000, 300) ?? await look();
	await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.misc.lock = { held: true, info: { holder: "t21 test" } }, true)`); await reread();
	const lheld = await until21(async () => { const l = await look(); return l?.state === "held" ? l : null; }, 5000, 300) ?? await look();
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await reread();
	const sig = (l) => JSON.stringify([l?.shackle, l?.body, l?.open]);
	check("Task 21 (Task 19 item 8): the broker padlock has its own look for an unknown lock (warning shackle, ambiguous open glyph), distinct from free AND from held",
		lfree?.state === "free" && lunk?.state === "unknown" && lheld?.state === "held" && lunk.shackle === "warning" && lunk.open === "ajar"
		&& sig(lunk) !== sig(lfree) && sig(lunk) !== sig(lheld) && sig(lfree) !== sig(lheld), JSON.stringify({ lfree, lunk, lheld }));
}
{
	// Codex 004-04: two guests (each sampled every 20 s). An empty successful answer (the broker's "not running: no stats")
	// clears the old figures and stops that guest's motion at once; the other guest keeps moving.
	await go(`${base}#theme=dark&tab=environment&focus=1`, 3000);
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, window.__mock.misc.lock = { held: false }, window.__mock.inventory.vms.map((e) => e.vm).filter((n) => n !== "sbx-alpha-01" && n !== "web-02").forEach((n) => window.__mock.remove(n)), true)`);
	const net = async () => ((await sceneFlows()) ?? []).filter((f) => f.kind === "net");
	const dirsOf = (fl, n) => fl.filter((f) => f.vm === n).map((f) => f.dir).sort().join(",");
	const seeded = await until21(async () => { const fl = await net(); return dirsOf(fl, "web-02") === "receive,send" && dirsOf(fl, "sbx-alpha-01") === "receive,send" ? fl : null; });
	await ev(`(window.__mock.statsVariant.by = { "web-02": "empty" }, true)`);
	const HM = /no sample \d\d:\d\d/;
	const emptyCard = await until21(async () => { const t = await card21("web-02"); return HM.test(t) ? t : null; }) ?? await card21("web-02");
	const fl = await net();
	check("Task 21: after positive send and receive, an empty successful answer → no flow for that guest, its card says 'no sample HH:MM' with no figures; the other guest still moves",
		Boolean(seeded) && HM.test(emptyCard) && !/↑\d/.test(emptyCard) && dirsOf(fl, "web-02") === "" && dirsOf(fl, "sbx-alpha-01") !== "", JSON.stringify({ fl, card: emptyCard.slice(0, 400) }));
	// Task 22 (Task 21 review item 9): a "no sample" guest draws NO memory strip from the inventory's figure (as if it were current);
	// its card's memory row says it is the inventory's, with its age. The other guest keeps its strip.
	const memOf = async (n) => (JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.mem ?? [])`)).find((x) => x.vm === n) ?? {}).mem;
	const memNone = await memOf("web-02"), memOther = await memOf("sbx-alpha-01");
	check("Task 22: a 'no sample' guest draws no memory strip; the other guest keeps its strip; the card's memory row is labelled 'memory from the inventory, <age>'",
		memNone === null && typeof memOther === "number" && /memory from the inventory, .+ ago/.test(emptyCard), JSON.stringify({ memNone, memOther, card: emptyCard.slice(0, 600) }));
	await ev(`(window.__mock.statsVariant.by = { "web-02": "cpuonly" }, true)`);
	const cpuCard = await until21(async () => { const t = await card21("web-02"); return /cpu \(1 min\)\d+\.\d %/.test(t) && /net ↑no sample ↓no sample/.test(t) ? t : null; }) ?? await card21("web-02");
	check("Task 21: a CPU-only answer shows the CPU figure, 'no sample' for send and receive, and draws no traffic",
		/net ↑no sample ↓no sample/.test(cpuCard) && !HM.test(cpuCard) && dirsOf(await net(), "web-02") === "", cpuCard.slice(0, 400));
	await ev(`(window.__mock.statsVariant.by = { "web-02": "rxfig" }, true)`);
	const rxFl = await until21(async () => { const x = await net(); return dirsOf(x, "web-02") === "receive" ? x : null; }) ?? await net();
	const rxCard = await card21("web-02");
	check("Task 21: an RX-only answer draws a receive flow alone; CPU and send say 'no sample'",
		dirsOf(rxFl, "web-02") === "receive" && /cpu \(1 min\)no sample/.test(rxCard) && /net ↑no sample ↓\d/.test(rxCard), JSON.stringify({ rx: rxFl.filter((f) => f.vm === "web-02"), card: rxCard.slice(0, 400) }));
	await ev(`(window.__mock.statsVariant.by = { "web-02": "zero" }, true)`);
	const zCard = await until21(async () => { const t = await card21("web-02"); return /↑0\.00 ↓0\.00/.test(t) ? t : null; }) ?? "";
	check("Task 21: zero vs no sample: a measured zero shows 0.00 (not 'no sample') and draws nothing",
		/↑0\.00 ↓0\.00/.test(zCard) && !/no sample/.test(zCard) && dirsOf(await net(), "web-02") === "", zCard.slice(0, 400));
	await ev(`(window.__mock.statsVariant.by = {}, window.__mock.statsVariant.v = "ok", true)`);
}

// ---- Atlas phase 3 Task 2 (P3-1, R9-D): glass blocks, composed states, the metric chooser, trays and the label column -------------
// #states=1 (mock-sim.js) cuts the fleet to six guests that carry every block state at once: web-01 a measured CPU of 0, web-04 the
// top of the domain, dns-01 no sample (its every answer empty), legacy-app-01 halted, cache-01 a fault (redis down) with a figure,
// web-03 no sample AND a fault (nginx down). The scene's read-only test view gives each block's composed state and its look as
// built by scene3d-gfx.js (sceneStats().blocks[].look).
{
	const P2 = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.blocks ?? null)`));
	const byN = (bs, n) => (bs ?? []).find((b) => b.name === n);
	await ev(`(localStorage.removeItem("atlas.scene.metric"), true)`);
	await go(`${base}#theme=dark&tab=environment&focus=1&states=1`, 3500);
	// (five running guests, one vm-stats read per 10 s tick: the three with figures are all read within about a minute)
	let bs = null;
	for (const t0 = Date.now(); Date.now() - t0 < 80_000; await wait(1000)) {
		bs = await P2();
		if (bs && ["web-01", "web-04", "cache-01"].every((n) => typeof byN(bs, n)?.fill === "number")) break;
	}
	const s = (n) => byN(bs, n) ?? {};
	console.log(`     states fixture: ${JSON.stringify((bs ?? []).map((b) => [b.name, b.fill, b.missing, b.halted, b.fault, b.look]))}`);
	check("P3 T2: the states fixture draws six blocks with the composed states (zero, max, missing, halted, fault, missing+fault)",
		bs?.length === 6 && s("web-01").fill === 0 && s("web-01").missing === false && s("web-04").fill === 1 && s("dns-01").missing === true && s("dns-01").fill === null
		&& s("legacy-app-01").halted === true && s("legacy-app-01").fill === null && s("cache-01").fault === "service down" && typeof s("cache-01").fill === "number"
		&& s("web-03").missing === true && s("web-03").fault === "service down", JSON.stringify(bs));
	const lk = (n) => s(n).look ?? {};
	check("P3 T2: as built: glass shells; a measured 0 has NO fill (empty, never a hatch); the top of the domain is a full fill",
		lk("web-01").shell === "glass" && lk("web-01").fillH === 0 && lk("web-01").hatch === false && lk("web-04").shell === "glass" && lk("web-04").fillH > 0.9 && lk("web-04").hatch === false,
		JSON.stringify([lk("web-01"), lk("web-04")]));
	check("P3 T2: as built: no sample is a full-height hatch on a neutral shell (no fill); halted is a dashed ghost with no shell, fill or hatch, still pickable",
		lk("dns-01").hatch === true && lk("dns-01").fillH === 0 && lk("dns-01").shellRole === "muted" && lk("legacy-app-01").shell === "ghost" && lk("legacy-app-01").fillH === 0
		&& lk("legacy-app-01").hatch === false && lk("legacy-app-01").pickable === true, JSON.stringify([lk("dns-01"), lk("legacy-app-01")]));
	check("P3 T2: as built: a fault is a coral shell and coral edges; missing + fault keeps the hatch AND the coral",
		lk("cache-01").shellRole === "error" && lk("cache-01").edgeRole === "error" && lk("web-03").hatch === true && lk("web-03").shellRole === "error" && lk("web-03").edgeRole === "error",
		JSON.stringify([lk("cache-01"), lk("web-03")]));
	// Each label carries its state word on line 2 (DOM text), whatever the metric value.
	const lineOf = (n) => ev(`${L(n)}[0]?.querySelector(".m")?.textContent ?? null`);
	const lines = Object.fromEntries(await Promise.all(["web-01", "web-04", "dns-01", "legacy-app-01", "cache-01", "web-03"].map(async (n) => [n, await lineOf(n)])));
	check("P3 T2: each block's label carries its state word: 0 %, 100 %, no sample, halted, the fault's glyph and word, both for missing + fault",
		/cpu 0 %/.test(lines["web-01"] ?? "") && /cpu 100 %/.test(lines["web-04"] ?? "") && /no sample/.test(lines["dns-01"] ?? "") && /halted/.test(lines["legacy-app-01"] ?? "")
		&& /▼ service down/.test(lines["cache-01"] ?? "") && /no sample/.test(lines["web-03"] ?? "") && /▼ service down/.test(lines["web-03"] ?? ""), JSON.stringify(lines));
	const summary = await ev(`document.querySelector("#s3-summary").textContent`);
	check("P3 T2: the text alternative (#s3-summary) names every state (metric and domain, 0 %, 100 %, no sample, halted, the fault words)",
		/CPU/.test(summary) && /web-01 0 %/.test(summary) && /web-04 100 %/.test(summary) && /no sample: [^.;]*dns-01/.test(summary) && /halted: legacy-app-01/.test(summary) && /cache-01 ▼ service down/.test(summary) && /web-03 ▼ service down/.test(summary), summary);
	// Top and Front (the camera poses Task 4 puts on buttons; here through the test hook): every state's block is on the stage together.
	for (const pose of ["top", "front"]) {
		await ev(`(window.__mock.scenePreset?.(${JSON.stringify(pose)}), true)`); await wait(1200);
		const on = JSON.parse(await ev(`(() => { const r = document.querySelector("#s3-stage").getBoundingClientRect(); return JSON.stringify((window.__mock.sceneStats?.()?.blocks ?? []).map((b) => [b.name, !!b.at && b.at.x > 0 && b.at.x < r.width && b.at.y > 0 && b.at.y < r.height])); })()`));
		check(`P3 T2: at ${pose}, all six state blocks are on the stage together`, on.length === 6 && on.every(([, ok]) => ok), JSON.stringify(on));
		await shot(`p3t2-states-${pose}`);
	}
	await ev(`(window.__mock.scenePreset?.("angle"), true)`); await wait(800);
	await shot("p3t2-states-angle");
	{ // (Task 2 fix round 1: with only six guests every label fits its column: none folded at Angle)
		const c = await labelCensus();
		check("P3 T2 fix 1: the six-guest states fixture at Angle shows all six labels, none folded", c.total === 6 && c.shown === 6 && c.folded === 0, JSON.stringify(c));
	}
	// The metric chooser: memory fills differ from CPU fills (web-01's CPU is 0 but its memory is in use); it is remembered.
	const btnText = () => ev(`document.querySelector("#s3-metric")?.textContent ?? null`);
	const cpuFill = s("web-01").fill;
	await ev(`(document.querySelector("#s3-metric")?.click(), true)`); await wait(800);
	const memBs = await P2();
	check("P3 T2: the metric chooser switches the fills (metric · memory: web-01 now shows memory used, not its CPU of 0) and every label's metric word",
		/metric · memory/.test(await btnText() ?? "") && cpuFill === 0 && byN(memBs, "web-01")?.metric === "mem" && byN(memBs, "web-01")?.fill > 0 && byN(memBs, "web-01")?.look?.fillH > 0 && /mem \d+ MiB/.test(await lineOf("web-01") ?? ""),
		JSON.stringify({ btn: await btnText(), w1: byN(memBs, "web-01"), line: await lineOf("web-01") }));
	await go(`${base}#theme=dark&tab=environment&focus=1&states=1`, 3500);
	check("P3 T2: the chosen metric is remembered across a reload (localStorage atlas.scene.metric)",
		/metric · memory/.test(await btnText() ?? "") && JSON.parse(await ev(`localStorage.getItem("atlas.scene.metric")`) ?? "null") === "mem", String(await btnText()));
	for (let i = 0; i < 4 && !/metric · CPU/.test(await btnText() ?? ""); i++) await ev(`(document.querySelector("#s3-metric")?.click(), true)`);
	await ev(`(localStorage.removeItem("atlas.scene.metric"), true)`);
}

// ---- Atlas phase 3 Task 3 (P3-2, R9-E): the schematic tower host -----------------------------------------------------------------
// The host is a procedural TOWER (no rack unit), labelled "schematic" on a DOM plate (#s3-host-plate). Its drive cage holds exactly
// the disks the hardware view lists (one slab each, in reported order; no slot grid); a failed read draws a HATCHED cage and says
// "disks not read" with the last-read time, a good read with no disks a clear cage and "no disks reported"; fans are listed by name on
// the plate, never drawn; the inlet, CPU 1 and CPU 2 zones are tinted only from a reading (the fixture has no CPU 2 sensor). The
// scene's read-only test view gives the model and the look as built (sceneStats().host). Variants: window.__mock.hwVariant.v "ok",
// "error" (502), "empty" (disks []), "noctrl" (the controller not read: ctrl null on a good answer); vmh:refresh re-reads now.
{
	const H = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.host ?? null)`));
	const plate = () => ev(`document.querySelector("#s3-host-plate")?.textContent ?? null`);
	const plateShown = () => ev(`(() => { const p = document.querySelector("#s3-host-plate"); if (!p || p.hidden || p.classList.contains("hid")) return false; const r = p.getBoundingClientRect(), s = document.querySelector("#s3-stage").getBoundingClientRect(); return r.width > 0 && r.left >= s.left - 1 && r.right <= s.right + 1 && r.top >= s.top - 1 && r.bottom <= s.bottom + 1; })()`);
	const reread = (v) => ev(`(window.__mock.hwVariant.v = ${JSON.stringify(v)}, document.dispatchEvent(new Event("vmh:refresh")), true)`);
	// (waits for the model AND the look as built: the tower is rebuilt on the draw after the read, a moment later)
	const until = async (pred, ms = 8000) => { let v = null; for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(250)) { v = await H(); if (v && pred(v)) return v; } return v; };
	await ev(`(window.__mock.hwVariant.v = "ok", true)`);
	await go(`${base}#theme=dark&tab=environment&focus=1`, 4000);
	let hs = await until((v) => v.cage === "listed" && v.look?.cage === "listed");
	const J3 = (x) => JSON.stringify(x);
	console.log(`     host (ok): ${J3(hs)}`);
	check("P3 T3: the host plate reads schematic (shown, inside the stage)", /schematic/i.test((await plate()) ?? "") && (await plateShown()), String(await plate()));
	check("P3 T3: as built the host is a tower (no rack unit), its cage one slab per reported disk in reported order, no slot geometry",
		hs?.look?.kind === "tower" && hs.look.cage === "listed" && hs.look.hatched === false && J3((hs.look.slabs ?? []).map((s) => s.bay)) === J3(["1I:1:1", "1I:1:2", "1I:1:3", "1I:1:4"]) && hs.look.slots === 0, J3(hs?.look));
	check("P3 T3: a failed disk shows its bay id and 'Failed' in words (plate), and its slab is drawn failed",
		/1I:1:4\s*✕?\s*Failed/.test((await plate()) ?? "") && hs?.look?.slabs?.[3]?.ok === false && hs.look.slabs.slice(0, 3).every((s) => s.ok === true), String(await plate()));
	const pOk = (await plate()) ?? "";
	check("P3 T3: fans are listed by name on the host plate, none drawn on the body",
		["Fan 1", "Fan 2", "Fan 3", "Fan 4", "Fan 5", "Fan 6"].every((f) => pOk.includes(f)) && hs?.look?.fans === 0, pOk);
	check("P3 T3: zones tinted only from a reading: inlet and CPU 1 tinted, CPU 2 (no sensor in the fixture) untinted and 'no reading'",
		typeof hs?.look?.zones?.inlet === "string" && typeof hs.look.zones.cpu1 === "string" && hs.look.zones.cpu2 === null && /CPU 2 no reading/.test((await plate()) ?? ""), J3(hs?.look?.zones));
	const c3 = await labelCensus();
	check("P3 T3: with the tower and its plate the default Angle view still shows most guests' labels (more than half of 29), no fault folded",
		c3.total === 29 && c3.shown > 14 && c3.faultsFolded.length === 0 && c3.faultsHidden.length === 0, J3(c3));
	await shot("p3t3-host-angle");
	for (const pose of ["front", "top"]) { await ev(`(window.__mock.scenePreset?.(${J3(pose)}), true)`); await wait(1200); check(`P3 T3: at ${pose} the host plate is shown inside the stage`, await plateShown()); await shot(`p3t3-host-${pose}`); }
	await ev(`(window.__mock.scenePreset?.("angle"), true)`); await wait(800);
	// The budget: no second hardware read within 60 s of the last (the tick reads it at most once a minute).
	const n0 = await ev(`window.__mock.apiCount("/api/view/hardware")`); await wait(12_000);
	check("P3 T3: the scene reads the hardware view at most once a minute (none in 12 s after a read)", n0 >= 1 && (await ev(`window.__mock.apiCount("/api/view/hardware")`)) === n0, `${n0}`);
	// Review focus 5: the hardware read failing AFTER a good read: hatched cage, no slab, "disks not read" with the last-read time.
	await reread("error");
	hs = await until((v) => v.cage === "not-read" && v.look?.cage === "not-read");
	console.log(`     host (error after ok): ${J3(hs)}`);
	const pf = (await plate()) ?? "";
	check("P3 T3: a failed hardware read shows a hatched cage and 'disks not read' (no slab drawn, never the stale disks as current)",
		hs?.cage === "not-read" && hs.look?.cage === "not-read" && hs.look.hatched === true && (hs.look.slabs ?? []).length === 0 && /disks not read/.test(pf) && /last read/.test(pf), `${J3(hs?.look)} · ${pf}`);
	check("P3 T3: after a failed read no zone is tinted", hs?.look?.zones && Object.values(hs.look.zones).every((z) => z === null), J3(hs?.look?.zones));
	await shot("p3t3-host-notread");
	await ev(`(window.__mock.shiftClock(5 * 60_000), true)`); await wait(2200);
	check("P3 T3: the last-read time ages in words (5 min later)", /last read [56] min ago/.test((await plate()) ?? ""), String(await plate()));
	await ev(`(window.__mock.shiftClock(-5 * 60_000), true)`);
	await reread("ok");
	hs = await until((v) => v.cage === "listed" && v.look?.cage === "listed");
	check("P3 T3: a good read after the failure lists the disks again", hs?.look?.cage === "listed" && hs.look.slabs.length === 4 && hs.look.hatched === false, J3(hs?.look));
	await reread("empty");
	hs = await until((v) => v.cage === "empty" && v.look?.cage === "empty");
	check("P3 T3: a good empty read says 'no disks reported' (a clear cage, no hatch, no slab)",
		hs?.look?.cage === "empty" && hs.look.hatched === false && hs.look.slabs.length === 0 && /no disks reported/.test((await plate()) ?? "") && !/disks not read/.test((await plate()) ?? ""), `${J3(hs?.look)} · ${await plate()}`);
	await shot("p3t3-host-empty");
	await reread("noctrl");
	hs = await until((v) => v.cage === "not-read" && v.look?.cage === "not-read");
	check("P3 T3: a good answer whose controller was not read (ctrl null) is 'disks not read', never empty", hs?.look?.hatched === true && /disks not read/.test((await plate()) ?? ""), `${J3(hs?.look)} · ${await plate()}`);
	// Task 3 fix round 1 (review Important 1): the broker still serves its last reading while the monitor is switched off or its tick
	// stalls; a good FETCH of such a reading must not draw it as current.
	await reread("off");
	// (the step before, noctrl, is not-read too: wait for this variant's own words and an untinted look)
	hs = await until((v) => v.cage === "not-read" && v.look?.cage === "not-read" && /monitor switched off/.test(v.plate ?? "") && Object.values(v.look?.zones ?? {}).every((z) => z === null));
	const pOff = (await plate()) ?? "";
	check("P3 T3 fix 1: monitor switched off (an old reading still served): hatched cage, no slab, no tint, 'monitor switched off' in words",
		hs?.look?.hatched === true && (hs.look.slabs ?? []).length === 0 && Object.values(hs.look.zones ?? {}).every((z) => z === null) && /monitor switched off/.test(pOff), `${J3(hs?.look)} · ${pOff}`);
	await shot("p3t3-host-monitor-off");
	await reread("stale");
	hs = await until((v) => v.cage === "not-read" && v.look?.cage === "not-read" && /10 min/.test(v.plate ?? ""));
	const pSt = (await plate()) ?? "";
	check("P3 T3 fix 1: a reading 10 min old (good fetch): hatched cage, no tint, its age from the reading in words",
		hs?.look?.hatched === true && Object.values(hs.look.zones ?? {}).every((z) => z === null) && /last read 10 min ago/.test(pSt), `${J3(hs?.look)} · ${pSt}`);
	// (review Important 2) the fixture's CPU 1 (51 of 70 C) is under the watch line: no level mark; a zone level is never colour alone
	await reread("ok"); hs = await until((v) => v.cage === "listed" && v.look?.cage === "listed");
	check("P3 T3 fix 2: a normal zone carries no level mark; the card's zones row has the same words as the plate",
		/CPU 1 51 °C/.test((await plate()) ?? "") && !/▲/.test((await plate()) ?? ""), String(await plate()));
	await reread("hot"); hs = await until((v) => v.look?.zones?.cpu1 === "fault");
	const pHot = (await plate()) ?? "", kinds = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#s3-host-plate .pp")].filter((e) => /^(inlet|CPU)/.test(e.textContent)).map((e) => [e.textContent, e.className]))`));
	const card = await ev(`(document.querySelector('.s3-lbl[data-key="c:host"]').click(), new Promise((r) => setTimeout(() => r(document.querySelector("#s3-card")?.textContent ?? ""), 500)))`);
	const summ = await ev(`document.querySelector("#s3-summary").textContent`);
	check("P3 T3 fix 2: zone levels in words and a glyph with their own tone (inlet ▲ attention, CPU 1 ▲ fault), on the plate, the card and the summary, tints as built",
		/inlet 33 °C ▲ attention/.test(pHot) && /CPU 1 64 °C ▲ fault/.test(pHot) && kinds.some(([t, c]) => /^inlet/.test(t) && /zone-attention/.test(c)) && kinds.some(([t, c]) => /^CPU 1/.test(t) && /zone-fault/.test(c))
		&& /CPU 1 64 °C ▲ fault/.test(card) && /CPU 1 64 °C ▲ fault/.test(summ) && hs?.look?.zones?.inlet === "attention", `${pHot} · ${J3(kinds)} · ${J3(hs?.look?.zones)}`);
	await shot("p3t3-host-hot");
	await key("Escape");
	await reread("ok"); await until((v) => v.cage === "listed" && v.look?.cage === "listed");
}

// ---- Atlas phase 3 Task 4 (design §14 P3-3, §15; ruling P3-K): presets, the hover outline and tooltip, the settling ring, the list,
// the WebGL-failure callout. The scene's read-only test view (sceneStats) gives the camera (its pose and its matrix), the last preset
// (name, ms and, from the page's own performance.now(), when the tween started and ended), the hover outline as built, each block's
// pose (y and scale) and the selection ring. Every read is guarded (?. and ?? null), so a missing hook FAILS a check, never throws.
{
	const T4 = async () => JSON.parse(await ev(`JSON.stringify((() => { const s = window.__mock.sceneStats?.(); return s ? { camera: s.camera ?? null, preset: s.preset ?? null, hover: s.hover ?? null, ring: s.ring ?? null, blocks: s.blocks ?? [] } : null; })())`));
	const J4 = (x) => JSON.stringify(x);
	const blk = (t, n) => (t?.blocks ?? []).find((b) => b.name === n) ?? null;
	// A pose's distance from another (angles in radians, the radius relative): 0 = the same pose.
	const dPose = (a, b) => (a && b ? Math.abs(a.theta - b.theta) + Math.abs(a.phi - b.phi) + Math.abs(a.radius - b.radius) / Math.max(1, b.radius) + Math.hypot(...a.target.map((v, i) => v - b.target[i])) / Math.max(1, b.radius) : Infinity);
	const mv = async (x, y, ms = 0) => { await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }); if (ms) await wait(ms); };
	await ev(`(localStorage.removeItem("atlas.scene.metric"), localStorage.setItem("vmh-3d-labels", JSON.stringify("auto")), true)`);
	await go(`${base}#theme=dark&tab=environment&focus=1&states=1`, 3500);
	await mv(5, 5);
	// (the fixture's guests with figures are read within about a minute: one vm-stats read per 10 s tick)
	for (const t0 = Date.now(); Date.now() - t0 < 80_000; await wait(1000)) { const t = await T4(); if (["web-01", "web-04", "cache-01"].every((n) => typeof blk(t, n)?.fill === "number")) break; }
	// -- presets: the toolbar's Front, Angle and Top; a 620 ms tween on the motion easing; Angle is the framed default (home) ----------
	// In the page: click the button, then sample the camera on every animation frame for 1.4 s (the page's own clock).
	const runPreset = async (name) => JSON.parse(await ev(`(async () => { const S = () => window.__mock.sceneStats?.() ?? {}; const out = []; const t0 = performance.now();
		document.querySelector("#s3-preset-${name}")?.click();
		while (performance.now() - t0 < 1400) { await new Promise((r) => requestAnimationFrame(r)); out.push({ t: performance.now() - t0, c: S().camera ?? null }); }
		return JSON.stringify({ out, preset: S().preset ?? null, pressed: [...document.querySelectorAll("[data-preset]")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.preset) }); })()`));
	const home = (await T4())?.camera ?? null;
	const btns = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#tab-3d [data-preset]")].map((b) => [b.dataset.preset, b.textContent, b.getAttribute("aria-pressed")]))`));
	check("P3 T4: the toolbar names each preset (Front, Angle, Top); Angle, the default, is pressed", J4(btns.map((b) => b[1])) === J4(["Front", "Angle", "Top"]) && btns.find((b) => b[0] === "angle")?.[2] === "true", J4(btns));
	const fr = await runPreset("front"); await shot("p3t4-preset-front");
	const tp = await runPreset("top"); await shot("p3t4-preset-top");
	const an = await runPreset("angle"); await shot("p3t4-preset-angle");
	const endOf = (r) => r.out.at(-1)?.c ?? null;
	const mid = (r, from, to) => r.out.some((s) => s.t > 60 && s.t < 560 && dPose(s.c, from) > 0.01 && dPose(s.c, to) > 0.01);
	const took = (r) => (typeof r.preset?.last?.doneAt === "number" && typeof r.preset?.last?.t0 === "number" ? r.preset.last.doneAt - r.preset.last.t0 : null);
	const okRun = (r, name) => r.preset?.last?.name === name && r.preset.last.ms === 620 && took(r) >= 615 && took(r) <= 800 && J4(r.pressed) === J4([name]);
	check("P3 T4: presets move the camera to three distinct poses in 620 ms and back with Angle",
		okRun(fr, "front") && okRun(tp, "top") && okRun(an, "angle") && mid(fr, home, endOf(fr)) && mid(tp, endOf(fr), endOf(tp)) && mid(an, endOf(tp), endOf(an))
		&& dPose(endOf(fr), home) > 0.05 && dPose(endOf(tp), home) > 0.05 && dPose(endOf(fr), endOf(tp)) > 0.05 && dPose(endOf(an), home) < 1e-3,
		J4({ took: [took(fr), took(tp), took(an)], last: [fr.preset?.last, tp.preset?.last, an.preset?.last], pressed: [fr.pressed, tp.pressed, an.pressed], home, front: endOf(fr), top: endOf(tp), angle: endOf(an) }));
	// -- a data tick never moves the camera: the matrix before and after a re-read of everything (the mock's clock moved on a minute) -
	const m0 = (await T4())?.camera?.matrix ?? null;
	await ev(`(window.__mock.shiftClock(60_000), document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(2500);
	const m1 = (await T4())?.camera?.matrix ?? null;
	await ev(`(window.__mock.shiftClock(-60_000), true)`);
	check("P3 T4: a data tick never changes the camera matrix", Array.isArray(m0) && m0.length === 16 && J4(m0) === J4(m1), J4({ m0, m1 }));
	// -- keys (ruling P3-K): P cycles Front -> Angle -> Top on the map region (a toolbar button focused counts); T toggles the list ----
	await ev(`(document.querySelector("#s3-metric")?.focus(), true)`);
	const cyc = [];
	for (let i = 0; i < 3; i++) { await key("p"); await wait(900); cyc.push((await T4())?.preset?.current ?? null); }
	check("P3 T4: key P (focus on the map's toolbar) cycles the presets Angle -> Top -> Front -> Angle", J4(cyc) === J4(["top", "front", "angle"]), J4(cyc));
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("ArrowLeft"); await wait(400);
	const orbited = await T4();
	check("P3 T4: orbiting away leaves no preset pressed", orbited?.preset?.current === null && (await ev(`document.querySelectorAll("#tab-3d [data-preset][aria-pressed='true']").length`)) === 0, J4(orbited?.preset));
	await ev(`(document.querySelector("#s3-preset-angle")?.click(), true)`); await wait(900);
	// -- under reduced motion (the system's preference) a preset is applied in one frame -----------------------------------------------
	await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }); await wait(300);
	const rm = JSON.parse(await ev(`(async () => { document.querySelector("#s3-preset-top")?.click(); await new Promise((r) => requestAnimationFrame(r)); await new Promise((r) => requestAnimationFrame(r));
		return JSON.stringify({ c: window.__mock.sceneStats?.()?.camera ?? null, p: window.__mock.sceneStats?.()?.preset ?? null }); })()`));
	check("P3 T4: under reduced motion the preset is applied in one frame", rm.p?.last?.name === "top" && rm.p.last.ms === 0 && dPose(rm.c, endOf(tp)) < 1e-3, J4({ rm, top: endOf(tp) }));
	await ev(`(document.querySelector("#s3-preset-angle")?.click(), true)`); await wait(300);
	await send("Emulation.setEmulatedMedia", { features: [] }); await wait(600);
	// -- hover: an outline (an EdgesGeometry overlay in ink), never a lift; the fault keeps its coral edges -------------------------------
	const before = blk(await T4(), "cache-01");
	const hc = (await blockAt("cache-01")) ?? { x: -1, y: -1 };
	await mv(hc.x, hc.y, 900);
	const hv = await T4(), during = blk(hv, "cache-01");
	check("P3 T4: hover draws an outline and the block's y does not change",
		hv?.hover?.key === `vm:${before?.key}` && hv.hover.outline === true && hv.hover.geometry === "EdgesGeometry" && before?.pose && J4(during?.pose) === J4(before.pose) && during.pose.y === 0 && during.pose.sy === 1 && during?.look?.edgeRole === "error",
		J4({ hover: hv?.hover, before: before?.pose, during: during?.pose, edge: during?.look?.edgeRole }));
	const tip4 = JSON.parse(await ev(`JSON.stringify((() => { const t = document.querySelector("#s3-tip"); const q = (c) => t?.querySelector(c)?.textContent ?? null; return { hidden: t?.hidden ?? null, name: q(".tn"), power: q(".tp"), metric: q(".tm"), issue: q(".ti") }; })())`));
	check("P3 T4: the hover tooltip shows name, power, metric with its age, and issue",
		tip4.hidden === false && tip4.name === "cache-01" && tip4.power === "running" && /^cpu \d[\d.]* % · \d+ (s|min) old$/.test(tip4.metric ?? "") && tip4.issue === "▼ service down", J4(tip4));
	await shot("p3t4-hover");
	await mv(5, 5, 400);
	check("P3 T4: the outline goes when the pointer leaves", (await T4())?.hover?.outline === false, J4((await T4())?.hover));
	// (C-3) one hover state: the pointer passes over a guest's label, then onto its block: the block's tooltip shows (at d8e01e2 the
	// label set the renderer's hover alone, so the block's pick matched it and the scene never heard of the hover)
	const lr = JSON.parse(await ev(`JSON.stringify((() => { const b = ${L("web-01")}[0]; if (!b || b.classList.contains("hid")) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })())`));
	const wb = await blockAt("web-01");
	if (lr) await mv(lr.x, lr.y, 400);
	if (wb) await mv(wb.x, wb.y, 900);
	const tipW = await ev(`document.querySelector("#s3-tip")?.hidden ? "" : document.querySelector("#s3-tip")?.textContent ?? ""`);
	check("P3 T4 (C-3): after the pointer passes over a guest's label, moving onto its block shows the block's tooltip (one hover state)", Boolean(lr && wb) && /web-01/.test(tipW), J4({ lr, wb, tipW }));
	await mv(5, 5, 400);
	// -- select: one settling mint ring (750 ms), once; reduced motion: the final ring at once, no animation ---------------------------
	const r0 = (await T4())?.ring ?? null;
	const w4 = (await blockAt("web-04")) ?? { x: -1, y: -1 };
	// (the click is a real pointer click; the in-page sampler runs right after it)
	await send("Input.dispatchMouseEvent", { type: "mousePressed", x: w4.x, y: w4.y, button: "left", clickCount: 1 });
	await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: w4.x, y: w4.y, button: "left", clickCount: 1 });
	const rs = JSON.parse(await ev(`(async () => { const S = () => window.__mock.sceneStats?.()?.ring ?? null; const out = []; const t0 = performance.now();
		while (performance.now() - t0 < 1100) { await new Promise((r) => requestAnimationFrame(r)); out.push({ t: performance.now() - t0, r: S() }); }
		return JSON.stringify(out); })()`));
	await shot("p3t4-ring-settled");
	const wKey = `vm:${blk(await T4(), "web-04")?.key}`;
	const early = rs.find((s) => s.t < 300)?.r ?? null, last = rs.at(-1)?.r ?? null;
	await ev(`(window.__mock.shiftClock(30_000), document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(2000);
	await key("Escape"); await wait(300);
	const afterTick = (await T4())?.ring ?? null;
	await ev(`(window.__mock.shiftClock(-30_000), true)`);
	check("P3 T4: select shows the ring once (it settles in 750 ms; a data tick or closing the card does not play it again)",
		last?.key === wKey && early?.animating === true && early.scale > 1.05 && last.animating === false && last.visible === true && Math.abs(last.scale - 1) < 1e-6 && last.plays === (r0?.plays ?? 0) + 1
		&& afterTick?.plays === last.plays && afterTick.key === wKey && afterTick.visible === true, J4({ r0, early, last, afterTick }));
	await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }); await wait(300);
	const d4 = (await blockAt("cache-01")) ?? { x: -1, y: -1 };
	await send("Input.dispatchMouseEvent", { type: "mousePressed", x: d4.x, y: d4.y, button: "left", clickCount: 1 });
	await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: d4.x, y: d4.y, button: "left", clickCount: 1 });
	const rr = JSON.parse(await ev(`(async () => { await new Promise((r) => requestAnimationFrame(r)); return JSON.stringify(window.__mock.sceneStats?.()?.ring ?? null); })()`));
	const cKey = `vm:${blk(await T4(), "cache-01")?.key}`;
	check("P3 T4: under reduced motion the ring has no animation (the final ring at once, no play)", rr?.key === cKey && rr.animating === false && rr.visible === true && Math.abs(rr.scale - 1) < 1e-6 && rr.plays === last?.plays, J4({ rr, last }));
	await key("Escape"); await wait(300);
	// (review of the build) the tooltip's age follows the clock with no frame drawn: under reduced motion nothing else draws, and a
	// still tooltip must not keep saying "4 s old" (the 1 s clock repaints it; no frame is drawn for it, so true idle holds)
	const ct = (await blockAt("cache-01")) ?? { x: -1, y: -1 };
	await mv(ct.x, ct.y, 900);
	// A window counts only if NO frame was drawn in it (the scene's frame counter, sceneStats().drawn, is unchanged): a vm-stats read
	// lands every 10 s and redraws, which would repaint the tooltip anyway; up to four windows of 1.3 s are tried.
	const ta = JSON.parse(await ev(`(async () => { const tm = () => document.querySelector("#s3-tip:not([hidden]) .tm")?.textContent ?? null; let r = null;
		for (let i = 0; i < 4; i++) {
			// (the tooltip first shows the unshifted time: the 1 s clock repaints it within 1.1 s, so a paint left from a shifted window is gone)
			await new Promise((res) => setTimeout(res, 1100));
			const n0 = window.__mock.sceneStats?.()?.drawn;
			const a = tm(); window.__mock.shiftClock(20_000); await new Promise((res) => setTimeout(res, 1300)); const b = tm(); window.__mock.shiftClock(-20_000);
			const n1 = window.__mock.sceneStats?.()?.drawn, drew = typeof n0 !== "number" || n1 !== n0;
			r = { tmA: a, tmB: b, drew, frames: [n0 ?? null, n1 ?? null], attempt: i + 1 };
			if (!drew) break;
			await new Promise((res) => setTimeout(res, 300));
		}
		return JSON.stringify(r); })()`));
	// (an age past a minute is said in whole minutes, rounded down: its upper bound is the minute plus 59 s)
	const ageOf = (t, top = false) => { const m = /· (\d+) (s|min) old$/.exec(t ?? ""); return m ? Number(m[1]) * (m[2] === "min" ? 60 : 1) + (top && m[2] === "min" ? 59 : 0) : null; };
	check("P3 T4: under reduced motion a still tooltip's age follows the clock with no frame drawn (20 s later it says so)", ta?.drew === false && ageOf(ta.tmA) !== null && ageOf(ta.tmB) !== null && ta.tmB !== ta.tmA && ageOf(ta.tmB, true) - ageOf(ta.tmA) >= 19, J4(ta));
	await mv(5, 5, 300);
	await send("Emulation.setEmulatedMedia", { features: [] }); await wait(400);
	// (review of the build) the ring plays once per selection CHANGE: a component's card (it takes the scene's accent while open) and
	// closing it again leave the selected guest as it was, so no second play
	const pr0 = (await T4())?.ring ?? null;
	await ev(`(document.querySelector('.s3-lbl[data-key="c:host"]')?.click(), true)`); await wait(500);
	await ev(`(document.querySelector("#s3-card-title")?.focus(), true)`); await key("Escape"); await wait(900);
	const pr1 = (await T4())?.ring ?? null;
	check("P3 T4: a component's card opened and closed over a selected guest does not play the ring again (motion on)", pr0?.key === cKey && pr1?.key === cKey && pr1.plays === pr0.plays && pr1.visible === true, J4({ pr0, pr1 }));
	// -- the list: a searchable text equivalent; every guest with its state words; Enter on a row selects that uuid in the table ----------
	await ev(`(document.querySelector("#s3-list-btn")?.click(), true)`); await wait(500);
	const listNow = () => ev(`JSON.stringify((() => { const l = document.querySelector("#s3-list"); if (!l || l.hidden) return null; return { search: !!l.querySelector("input[type=search]"), table: !!l.querySelector("table"),
		rows: [...l.querySelectorAll("tbody tr[data-uuid]")].filter((r) => !r.hidden).map((r) => ({ uuid: r.dataset.uuid, cells: [...r.cells].map((c) => c.textContent) })) }; })())`).then(JSON.parse);
	const l0 = await listNow();
	const lrow = (n) => l0?.rows.find((r) => r.cells[0] === n) ?? null;
	await shot("p3t4-list");
	const all6 = ["web-01", "web-04", "dns-01", "legacy-app-01", "cache-01", "web-03"];
	const inp = await ev(`(() => { const i = document.querySelector("#s3-list input[type=search]"); if (!i) return false; i.focus(); return document.activeElement === i; })()`);
	if (inp) await send("Input.insertText", { text: "web" });
	await wait(400);
	const l1 = await listNow();
	const wantU = blk(await T4(), "web-04")?.uuid ?? null;
	const rowFocused = await ev(`(() => { const r = document.querySelector('#s3-list tbody tr[data-uuid="${wantU}"]'); if (!r) return false; r.focus(); return document.activeElement === r; })()`);
	if (rowFocused) await key("Enter");
	await wait(600);
	const sel = await ev(`JSON.stringify(window.__mock.selection?.() ?? null)`).then(JSON.parse);
	// (the workspace selection, by uuid: the list's row says so, and the map's ring moves to that guest's block)
	const listSel = await ev(`document.querySelector('#s3-list tbody tr[data-uuid="${wantU}"]')?.getAttribute("aria-selected") ?? null`);
	const ringSel = (await T4())?.ring?.key ?? null, wantKey = `vm:${blk(await T4(), "web-04")?.key}`;
	check("P3 T4: the list toggle shows every guest with state words; typing filters; Enter on a row selects that uuid in the table",
		l0?.search === true && l0.table === true && l0.rows.length === 6 && all6.every((n) => lrow(n)) && l0.rows.every((r) => r.cells.length === 4)
		&& /halted/.test(lrow("legacy-app-01")?.cells.join(" ") ?? "") && /no sample/.test(lrow("dns-01")?.cells[2] ?? "") && lrow("cache-01")?.cells[3] === "▼ service down" && lrow("cache-01")?.cells[1] === "running"
		&& J4((l1?.rows ?? []).map((r) => r.cells[0]).sort()) === J4(["web-01", "web-03", "web-04"]) && rowFocused === true && sel?.uuid === wantU && listSel === "true" && ringSel === wantKey,
		J4({ l0, l1: l1?.rows.map((r) => r.cells[0]), sel, wantU, listSel, ringSel }));
	// T toggles the list from the map region, but typing P or T in its search field only types (the keys stay with the field)
	await ev(`(document.querySelector("#s3-list input[type=search]")?.focus(), true)`);
	const pre0 = (await T4())?.preset?.current ?? null;
	await key("t"); await key("p"); await wait(300);
	const typed = { value: await ev(`document.querySelector("#s3-list input[type=search]")?.value ?? null`), open: await ev(`document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null`), preset: (await T4())?.preset?.current ?? null };
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("t"); await wait(300);
	const closedByT = await ev(`document.querySelector("#s3-list")?.hidden ?? null`);
	await key("t"); await wait(300);
	const openByT = await ev(`document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null`);
	await key("t"); await wait(200);
	check("P3 T4: key T toggles the list on the map region; P and T typed in its search field only type", typed.value === "webtp" && typed.open === true && typed.preset === pre0 && closedByT === true && openByT === true, J4({ typed, pre0, closedByT, openByT }));
	{ // (the lead's Esc ruling) one ordered chain, innermost first: with the list open and a card open, Esc closes the card only (the focus
		// back on its label, in the stage); the next Esc closes the list; the camera matrix and the preset never change
		await ev(`(document.querySelector("#s3-list-btn")?.getAttribute("aria-expanded") === "true" || document.querySelector("#s3-list-btn")?.click(), true)`); await wait(300);
		await ev(`(${L("cache-01")}[0]?.click(), true)`); await wait(500);
		const st = () => ev(`JSON.stringify({ card: !document.querySelector("#s3-card")?.hidden, list: document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null, m: window.__mock.sceneStats?.()?.camera?.matrix ?? null, p: window.__mock.sceneStats?.()?.preset?.current ?? null })`).then(JSON.parse);
		const e0 = await st(); await key("Escape"); await wait(300); const e1 = await st(); await key("Escape"); await wait(300); const e2 = await st();
		check("P3 T4: Esc is one chain, innermost first: the card, then the list; the camera and the preset never move",
			e0.card === true && e0.list === true && e1.card === false && e1.list === true && e2.card === false && e2.list === false && Array.isArray(e0.m) && J4(e0.m) === J4(e2.m) && e0.p === e2.p,
			J4({ e0: { card: e0.card, list: e0.list, p: e0.p }, e1: { card: e1.card, list: e1.list }, e2: { card: e2.card, list: e2.list, p: e2.p, same: J4(e0.m) === J4(e2.m) } }));
		if (e2.card) { await ev(`(document.querySelector("#s3-card-title")?.focus(), true)`); await key("Escape"); }
		if (e2.list) await ev(`(document.querySelector("#s3-list-btn")?.click(), true)`);
		await wait(200);
	}
	{ // (Task 4 fix round 1, review I1, ruling T4-K) Esc from the map region itself (the stage, a toolbar button) with only the list open
		// closes the list, and the event does not go on to the shell's Escape row: the workspace selection stays as it was
		const out = [];
		for (const where of ["#s3-stage", "#s3-metric"]) {
			await ev(`(document.querySelector("#s3-list-btn")?.getAttribute("aria-expanded") === "true" || document.querySelector("#s3-list-btn")?.click(), true)`); await wait(300);
			// (a selection to keep: a fleet row's click selects its guest by uuid)
			await ev(`(document.querySelector("#fleet-body tr.vrow")?.click(), document.querySelector(${JSON.stringify(where)})?.focus(), true)`); await wait(200);
			const sel0 = await ev(`JSON.stringify(window.__mock.selection?.() ?? null)`);
			await key("Escape"); await wait(300);
			out.push({ where, sel0, sel1: await ev(`JSON.stringify(window.__mock.selection?.() ?? null)`), list: await ev(`document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null`) });
			if (out.at(-1).list) await ev(`(document.querySelector("#s3-list-btn")?.click(), true)`);
		}
		check("P3 T4 fix 1 (I1): Esc from the stage and from a toolbar button closes the open list and leaves the selection as it was",
			out.every((o) => o.list === false && o.sel0 !== "null" && o.sel1 === o.sel0), J4(out));
	}
	// -- (C-3, second form) a redraw never shows a hidden label, not even until the next frame: each draw re-set every label's class list,
	// which dropped "hid" until the next frame put it back (a flicker on every data draw; Task 21's labels-off check once read the aged
	// guest's label as shown). Labels off, then a redraw (the metric chooser) while a MutationObserver watches every label's class.
	for (let i = 0; i < 3 && !/off/.test(await ev(`document.querySelector("#s3-labels-btn")?.textContent ?? "off"`)); i++) await ev(`(document.querySelector("#s3-labels-btn")?.click(), true)`);
	await ev(`(document.activeElement?.blur(), true)`); await wait(600);
	const flick = JSON.parse(await ev(`(async () => { const lost = new Set(); let n = 0;
		const mo = new MutationObserver((ms) => { for (const m of ms) { n++; if ((m.oldValue ?? "").split(" ").includes("hid") && !m.target.classList.contains("hid")) lost.add(m.target.dataset.key); } });
		mo.observe(document.querySelector("#s3-labels"), { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
		const hidden = document.querySelectorAll("#s3-labels .s3-lbl.hid").length;
		document.querySelector("#s3-metric")?.click();
		await new Promise((r) => setTimeout(r, 1500)); mo.disconnect();
		return JSON.stringify({ hidden, mutations: n, lost: [...lost].slice(0, 6), lostN: lost.size }); })()`));
	for (let i = 0; i < 3; i++) await ev(`(document.querySelector("#s3-metric")?.click(), true)`); // (memory, net rx, disk write, back to CPU)
	await ev(`(document.querySelector("#s3-labels-btn")?.click(), true)`); await wait(400); // (off -> auto)
	check("P3 T4 (C-3): a redraw never un-hides a hidden label, even for a frame (labels off, a metric change)", flick.hidden > 0 && flick.mutations > 0 && flick.lostN === 0, J4(flick));
	// -- a forced WebGL failure (getContext answers null for webgl and webgl2; the 2D canvases still work): the callout, and the table ---
	// (with the band at full height the fleet table has stepped aside: the failure gives it back, so "the table below" is true)
	await go(`${base}#theme=dark&tab=fleet`, 2500);
	await ev(`(localStorage.setItem("vmh-env-band", JSON.stringify("full")), true)`);
	await go(`${base}#theme=dark&tab=fleet`, 2500);
	const pBefore = problems.length;
	await ev(`(() => { const real = HTMLCanvasElement.prototype.getContext; globalThis.__realGetContext = real; HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return /webgl/i.test(String(kind)) ? null : real.call(this, kind, ...rest); }; return true; })()`);
	await ev(`(document.activeElement?.blur(), true)`); await key("e"); await wait(2500);
	const wf = JSON.parse(await ev(`JSON.stringify({ msg: document.querySelector("#s3-msg")?.hidden ? null : document.querySelector("#s3-msg .s3-msg-text")?.textContent ?? document.querySelector("#s3-msg")?.textContent ?? null, band: document.body.dataset.band ?? null,
		rows: document.querySelectorAll("#fleet-body tr.vrow").length, fleetShown: (() => { const e = document.querySelector("#fleet-body"); return !!e && e.getClientRects().length > 0; })() })`));
	await shot("p3t4-webgl-callout");
	// the list needs no WebGL: T's panel still lists every guest of the table (no figures are read without the map: "no sample")
	await ev(`(document.querySelector("#s3-list-btn")?.click(), true)`); await wait(500);
	const wl = JSON.parse(await ev(`JSON.stringify({ open: document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null, rows: document.querySelectorAll("#s3-list tbody tr[data-uuid]").length, table: document.querySelectorAll("#fleet-body tr.vrow").length })`));
	// three.js reports the failed context with console.error before it throws: those lines are the forced failure itself, not a fault
	for (let i = problems.length - 1; i >= pBefore; i--) if (/WebGL/i.test(problems[i])) problems.splice(i, 1);
	await ev(`(HTMLCanvasElement.prototype.getContext = globalThis.__realGetContext, localStorage.removeItem("vmh-env-band"), true)`);
	check("P3 T4: a forced WebGL failure shows the callout 'map unavailable: <reason> · the table below has every guest'",
		/^map unavailable: .*WebGL.* · the table below has every guest$/.test(wf.msg ?? "") && wf.band !== "full" && wf.rows > 0 && wf.fleetShown === true, J4(wf));
	check("P3 T4: after a WebGL failure the list still holds every guest the table has", wl.open === true && wl.rows > 0 && wl.rows === wl.table, J4(wl));
}

// Reduced motion: static flows, no particles.
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
await go(`${base}#theme=dark&tab=environment&focus=1`, 4500);
st = await stats();
check("reduced motion: no particles", st && st.particles === 0, JSON.stringify(st));
// True idle: with nothing moving, no frame is drawn (the stats, refreshed only while drawing, stay the same).
await wait(2500); const idle1 = await ev(`document.querySelector("#s3-stage").dataset.stats`); await wait(3000);
check("true idle: no frames while nothing moves", (await ev(`document.querySelector("#s3-stage").dataset.stats`)) === idle1);
await shot("reduced-motion");
await send("Emulation.setEmulatedMedia", { features: [] });

// ---- Atlas phase 3 Task 5 (design §14 P3-3, §15 R9-C; review 009-03 retest): focus modes and the urgent disclosure ------------------
// Filter the fleet to one network (dmz), Show connections on a multi-NIC guest (vpn-01: dmz and lan), then inject a fault on an unrelated
// network (db-01: backend and storage). The urgent block is NOT dimmed and its label stays; the chip "1 urgent outside focus" is a real
// button in the band's header whose list names the guest and its issue; choosing it shows the guest (a locate ring) without clearing the
// focus or changing the selection. Repeated with the band collapsed (V: a second fault appears while it is collapsed) and with no fleet
// filter; clearing the focus restores the previous working state. The fixture's own faults (log-01, cache-01) are cleared first, so the
// count is the injected fault's alone (web-03's fault stays: it is IN focus, on dmz, and must not count).
{
	const J5 = (x) => JSON.stringify(x);
	const T5 = async () => JSON.parse(await ev(`JSON.stringify((() => { const s = window.__mock.sceneStats?.() ?? {};
		const chip = document.querySelector("#env-urgent"), list = document.querySelector("#env-urgent-list");
		const st = document.querySelector("#s3-stage"), W = st?.clientWidth ?? 0, H = st?.clientHeight ?? 0;
		const blocks = Object.fromEntries((s.blocks ?? []).map((b) => [b.name, { key: b.key, dim: b.look?.dim ?? null, shell: b.look?.shellRole ?? null, inView: Boolean(b.at && b.at.x > 0 && b.at.x < W && b.at.y > 0 && b.at.y < H) }]));
		const labels = Object.fromEntries([...document.querySelectorAll("#s3-labels .s3-lbl.vm")].map((b) => [b.querySelector(".n")?.textContent ?? "", { dim: b.classList.contains("dim"), hid: b.classList.contains("hid"), key: b.dataset.key }]));
		const folded = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((g) => !g.hidden).flatMap((g) => (g.dataset.keys ?? "").split(" ").filter(Boolean));
		return { focus: s.focus ?? null, locate: s.locate ?? null, ring: s.ring ?? null, camera: s.camera?.matrix ?? null, preset: s.preset?.current ?? null, sel: window.__mock.selection?.() ?? null,
			band: document.body.dataset.band, q: document.querySelector("#fleet-q")?.value ?? null, canvas: !!document.querySelector("#s3-stage canvas"),
			chip: chip ? { tag: chip.tagName, type: chip.getAttribute("type"), text: chip.textContent, hidden: chip.hidden || !chip.offsetParent, inStrip: !!chip.closest("#env-strip"), inBar: !!chip.closest("#tab-3d"), expanded: chip.getAttribute("aria-expanded") } : null,
			list: list && !list.hidden ? [...list.querySelectorAll("button[data-id]")].map((b) => ({ id: b.dataset.id, text: b.textContent })) : null,
			blocks, labels, folded }; })())`));
	const inv = (n) => `window.__mock.inventory.vms.find((e) => e.vm === ${JSON.stringify(n)})`;
	const reread = async (ms = 2500) => { await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(ms); };
	// -- (review focus 3, the cold path) a fresh load with the band collapsed and a stored fleet search: the scene is never mounted, yet the
	// strip's chip counts the fixture's urgent guests outside the filter (log-01 on lan and storage, cache-01 on backend); choosing one
	// mounts and draws the scene, shows the band and locates that guest, in view and undimmed
	await go(`${base}#theme=dark&tab=environment&band=collapsed&q=dmz`, 4000); // (the mock-up's hash stores the band and the fleet search)
	const c0 = await T5();
	check("P3 T5 (review focus 3, cold): band collapsed from the start with a stored search: no scene mounted, and the strip's chip reads '2 urgent outside focus'",
		c0.band === "collapsed" && (await ev(`!document.querySelector("#s3-stage")`)) === true && c0.chip?.inStrip === true && c0.chip.hidden === false && c0.chip.text === "2 urgent outside focus", J5({ band: c0.band, chip: c0.chip }));
	await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400);
	const callsC0 = await ev(`window.__mock.calls.length`);
	await ev(`([...document.querySelectorAll("#env-urgent-list button[data-id]")].find((b) => /cache-01/.test(b.textContent))?.click(), true)`); await wait(5000);
	const c1 = await T5();
	{ // (fix round 1, M3) one chip choice from the collapsed band draws the scene ONCE: each of the scene's reads is asked for at most once
		const paths = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.slice(${callsC0}).map((c) => c.path.split("?")[0]))`));
		const SRC = ["/api/view/vms", "/api/view/inventory", "/api/view/networks", "/api/view/hardware", "/api/view/backups", "/api/view/patch-status"];
		const twice = SRC.filter((p) => paths.filter((x) => x === p).length > 1);
		check("P3 T5 fix 1 (M3): a chip choice with the band collapsed reads each of the scene's sources at most once (one render, not two)",
			twice.length === 0 && paths.includes("/api/view/hardware"), J5({ twice, counts: Object.fromEntries(SRC.map((p) => [p, paths.filter((x) => x === p).length])) }));
	}
	check("P3 T5 (review focus 3, cold): choosing cache-01 mounts the scene, shows the band and locates it, in view and not dimmed",
		c1.band === "shown" && c1.canvas && c1.locate?.plays === 1 && c1.locate?.key === `vm:${c1.blocks["cache-01"]?.key}` && c1.blocks["cache-01"]?.inView === true && c1.blocks["cache-01"]?.dim === false && c1.q === "dmz",
		J5({ band: c1.band, canvas: c1.canvas, locate: c1.locate, cache: c1.blocks["cache-01"], q: c1.q }));
	await ev(`(localStorage.removeItem("vmh-fleet"), localStorage.removeItem("vmh-env-band"), localStorage.setItem("vmh-3d-labels", JSON.stringify("auto")), true)`);
	await go(`${base}#theme=dark&tab=environment`, 4000);
	// a clean baseline: log-01 read fine again, cache-01's watched unit active again
	await ev(`(${inv("log-01")}.status = "ok", ${inv("cache-01")}.units.watched.forEach((u) => (u.active = "active", u.sub = "running")), true)`);
	await reread();
	const t0 = await T5();
	check("P3 T5: no focus: no chip, no block dimmed", (t0.chip === null || t0.chip.hidden) && Object.values(t0.blocks).every((b) => b.dim === false) && t0.focus?.active === false, J5({ chip: t0.chip, focus: t0.focus, dims: Object.entries(t0.blocks).filter(([, b]) => b.dim !== false).map(([n]) => n) }));
	// filter the fleet table to one network (its search matches network names), then Show connections on vpn-01 from its card
	await ev(`(() => { const f = document.querySelector("#fleet-q"); f.value = "dmz"; f.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await wait(800);
	await ev(`(${L("vpn-01")}[0]?.click(), true)`); await wait(600);
	const connBtn = JSON.parse(await ev(`JSON.stringify((() => { const b = [...document.querySelectorAll("#s3-card:not([hidden]) button")].find((x) => /connections/i.test(x.textContent)); return b ? { text: b.textContent, pressed: b.getAttribute("aria-pressed") } : null; })())`));
	check("P3 T5: a guest's card has a Show connections button (not pressed)", connBtn?.pressed === "false" && /show connections/i.test(connBtn.text), J5(connBtn));
	await ev(`([...document.querySelectorAll("#s3-card:not([hidden]) button")].find((x) => /connections/i.test(x.textContent))?.click(), true)`); await wait(800);
	const t1 = await T5();
	const pressed1 = await ev(`[...document.querySelectorAll("#s3-card:not([hidden]) button")].find((x) => /connections/i.test(x.textContent))?.getAttribute("aria-pressed") ?? null`);
	check("P3 T5: filter dmz + connections on vpn-01: mon-01 (lan, filtered out) and db-01 (backend) dimmed, vpn-01 and mail-01 not, web-03 (a fault in focus) not",
		pressed1 === "true" && t1.focus?.active === true && t1.blocks["mon-01"]?.dim === true && t1.blocks["db-01"]?.dim === true && t1.blocks["vpn-01"]?.dim === false && t1.blocks["mail-01"]?.dim === false && t1.blocks["web-03"]?.dim === false
		&& t1.labels["db-01"]?.dim === true && t1.labels["vpn-01"]?.dim === false, J5({ pressed1, focus: t1.focus, b: ["mon-01", "db-01", "vpn-01", "mail-01", "web-03"].map((n) => [n, t1.blocks[n]?.dim, t1.labels[n]?.dim]) }));
	check("P3 T5: with no urgent guest outside focus there is no chip (web-03's fault is in focus)", t1.chip === null || t1.chip.hidden, J5(t1.chip));
	// Esc in the card closes the card only (the chain's innermost step); Show connections stays
	await key("Escape"); await wait(500);
	const t1b = await T5();
	check("P3 T5: Esc closes the card first; Show connections stays on (one step per Esc)", (await ev(`document.querySelector("#s3-card")?.hidden`)) === true && t1b.focus?.active === true && t1b.focus?.conn === t1.focus?.conn, J5(t1b.focus));
	await shot("p3t5-focus-before-fault");
	const sel1 = t1.sel, ringPlays1 = t1.ring?.plays ?? null, cam1 = t1.camera;
	// inject the fault on an unrelated network
	await ev(`(${inv("db-01")}.status = "unreachable", ${inv("db-01")}.detail = "ssh: connect timed out after 8 s", true)`);
	await reread(3000);
	const t2 = await T5();
	check("P3 T5 (009-03): the urgent block outside focus is NOT dimmed (coral shell) and its label stays (not dimmed, hidden or folded)",
		t2.blocks["db-01"]?.dim === false && t2.blocks["db-01"]?.shell === "error" && t2.labels["db-01"]?.dim === false && t2.labels["db-01"]?.hid === false && !t2.folded.includes(t2.labels["db-01"]?.key) && t2.blocks["mon-01"]?.dim === true,
		J5({ db: t2.blocks["db-01"], lbl: t2.labels["db-01"], folded: t2.folded.includes(t2.labels["db-01"]?.key), mon: t2.blocks["mon-01"] }));
	{ // (fix round 1) M5: a disclosure (aria-expanded + aria-controls, no aria-haspopup); M2: the focus line is not a live region (setConnections
		// announces through #s3-live); M1 (ruling T5-M1): the focus line's rule is ink (--ink-2), never mint (mint is selection and keyboard focus)
		const a = JSON.parse(await ev(`JSON.stringify((() => { const c = document.querySelector("#env-urgent"), f = document.querySelector("#s3-focus");
			const probe = document.body.appendChild(document.createElement("span")); probe.style.color = "var(--ink-2)"; const ink2 = getComputedStyle(probe).color; probe.remove();
			return { popup: c?.getAttribute("aria-haspopup") ?? null, controls: c?.getAttribute("aria-controls") ?? null, expanded: c?.getAttribute("aria-expanded") ?? null, role: f?.getAttribute("role") ?? null, live: f?.getAttribute("aria-live") ?? null,
				rule: f ? getComputedStyle(f).borderLeftColor : null, ink2 }; })())`));
		check("P3 T5 fix 1 (M5, M2, M1): the chip is a plain disclosure (no aria-haspopup), the focus line is no live region, and its rule is ink (--ink-2), not mint",
			a.popup === null && a.controls === "env-urgent-list" && a.expanded === "false" && a.role === null && a.live === null && a.rule === a.ink2, J5(a));
	}
	check("P3 T5 (009-03): the chip reads '1 urgent outside focus', is a real button, in the band's header",
		t2.chip?.tag === "BUTTON" && t2.chip.type === "button" && t2.chip.text === "1 urgent outside focus" && t2.chip.hidden === false && t2.chip.inBar === true && t2.chip.expanded === "false", J5(t2.chip));
	{ // the band header keeps every toolbar button inside the bar while the focus line and the chip show (the chip in its own row)
		const fit = JSON.parse(await ev(`JSON.stringify((() => { const bar = document.querySelector("#tab-3d .s3-bar"), br = bar.getBoundingClientRect();
			const out = [...bar.querySelectorAll("button")].filter((b) => !b.hidden && b.offsetParent && !b.closest(".s3-focusrow")).map((b) => { const r = b.getBoundingClientRect(); return { id: b.id || b.textContent, ok: r.right <= br.right + 0.5 && r.left >= br.left - 0.5 && r.width > 0 }; });
			const chip = document.querySelector("#env-urgent").getBoundingClientRect(), stage = document.querySelector("#s3-stage").getBoundingClientRect();
			return { n: out.length, bad: out.filter((x) => !x.ok).map((x) => x.id), chipIn: chip.right <= stage.right && chip.left >= stage.left && chip.width > 0, legend: !!document.querySelector("#s3-legend-btn")?.offsetParent }; })())`));
		check("P3 T5: with the focus line and the chip showing, every toolbar button (legend included) stays inside the bar, and the chip inside the stage",
			fit.n >= 9 && fit.bad.length === 0 && fit.chipIn && fit.legend, J5(fit));
	}
	await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400);
	const t3 = await T5();
	const names5 = JSON.parse(await ev(`JSON.stringify({ chip: document.querySelector("#env-urgent")?.getAttribute("aria-label") ?? null, item: document.querySelector("#env-urgent-list button[data-id]")?.getAttribute("aria-label") ?? null, title: document.querySelector("#env-urgent-list button[data-id]")?.title ?? null })`));
	check("P3 T5 (ruling T5-C b): the chip's accessible name and each entry's name and title say what happens (show it on the map)",
		/^1 urgent outside focus/.test(names5.chip ?? "") && /show one on the map/i.test(names5.chip ?? "") && /^Show db-01 on the map/.test(names5.item ?? "") && names5.title === "Show db-01 on the map", J5(names5));
	check("P3 T5: the chip's list names the guest and its issue", t3.chip?.expanded === "true" && t3.list?.length === 1 && /db-01/.test(t3.list[0].text) && /unreachable/.test(t3.list[0].text), J5(t3.list));
	await shot("p3t5-chip-list");
	const loc0 = t3.locate?.plays ?? null;
	await ev(`(document.querySelector("#env-urgent-list button[data-id]")?.click(), true)`); await wait(1000);
	const t4 = await T5();
	check("P3 T5: choosing it shows the guest (a locate ring on db-01) without clearing the focus or changing the selection, the selection ring or the camera",
		typeof loc0 === "number" && t4.locate?.plays === loc0 + 1 && t4.blocks["db-01"]?.inView === true && t4.locate?.key === `vm:${t2.blocks["db-01"]?.key}` && t4.focus?.active === true && t4.focus?.conn === t1.focus?.conn && t4.q === "dmz"
		&& J5(t4.sel) === J5(sel1) && t4.ring?.plays === ringPlays1 && J5(t4.camera) === J5(cam1) && t4.list === null,
		J5({ loc0, locate: t4.locate, focus: t4.focus, q: t4.q, sel: [t4.sel, sel1], ring: [t4.ring?.plays, ringPlays1], cam: J5(t4.camera) === J5(cam1), list: t4.list }));
	// -- (ruling T5-C a) a guest off the stage after the owner moved the camera: choosing it eases to the framed Angle preset, so it is in view
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`);
	for (let i = 0; i < 24 && (await T5()).blocks["db-01"]?.inView; i++) { await key("ArrowLeft", 8); await wait(120); } // (Shift: pan)
	const off = await T5();
	await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400);
	await ev(`(document.querySelector("#env-urgent-list button[data-id]")?.click(), true)`); await wait(1600);
	const back = await T5();
	check("P3 T5 (ruling T5-C a): db-01 panned off the stage; choosing it brings the camera to Angle and db-01 into view, focus and selection unchanged",
		off.blocks["db-01"]?.inView === false && back.blocks["db-01"]?.inView === true && back.preset === "angle" && back.locate?.key === `vm:${t2.blocks["db-01"]?.key}` && back.focus?.active === true && J5(back.sel) === J5(sel1),
		J5({ offView: off.blocks["db-01"]?.inView, inView: back.blocks["db-01"]?.inView, preset: back.preset, locate: back.locate, sel: back.sel }));
	// -- under reduced motion the locate ring shows at rest and is gone from the drawn picture once it ends
	await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }); await wait(300);
	await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400);
	await ev(`(document.querySelector("#env-urgent-list button[data-id]")?.click(), true)`); await wait(300);
	const rm1 = (await T5()).locate; await wait(2200);
	const rm2 = (await T5()).locate;
	check("P3 T5: reduced motion: the locate ring is drawn at once, and the last drawn frame no longer shows it after it ends",
		rm1?.playing === true && rm1?.drawnVisible === true && rm2?.playing === false && rm2?.drawnVisible === false, J5({ rm1, rm2 }));
	await send("Emulation.setEmulatedMedia", { features: [] }); await wait(300);
	// -- the band collapsed (V): the chip moves to the strip; a SECOND fault appears while collapsed and the chip counts it ------------------
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("v"); await wait(800);
	await ev(`(${inv("db-02")}.status = "unreachable", true)`);
	await ev(`(window.__mock.setHidden(false), true)`); await wait(2500); // (a visibilitychange while visible runs the fleet job at once)
	const t5 = await T5();
	check("P3 T5 (review focus 3): band collapsed: the chip stays visible in the strip, a button, and counts the fault that appeared while collapsed",
		t5.band === "collapsed" && t5.chip?.tag === "BUTTON" && t5.chip.hidden === false && t5.chip.inStrip === true && t5.chip.text === "2 urgent outside focus", J5({ band: t5.band, chip: t5.chip }));
	await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400);
	const t6 = await T5();
	check("P3 T5: band collapsed: the list names both guests and their issues", t6.list?.length === 2 && t6.list.some((e) => /db-01/.test(e.text)) && t6.list.some((e) => /db-02/.test(e.text) && /unreachable/.test(e.text)), J5(t6.list));
	await shot("p3t5-collapsed-chip");
	const loc1 = t6.locate?.plays ?? null;
	await ev(`([...document.querySelectorAll("#env-urgent-list button[data-id]")].find((b) => /db-02/.test(b.textContent))?.click(), true)`); await wait(3500);
	const t7 = await T5();
	check("P3 T5: band collapsed: choosing db-02 shows the band again and locates it, with the focus and the selection unchanged",
		t7.band === "shown" && t7.canvas && t7.blocks["db-02"]?.inView === true && typeof loc1 === "number" && t7.locate?.plays === loc1 + 1 && t7.locate?.key === `vm:${t7.blocks["db-02"]?.key}` && t7.focus?.active === true && t7.q === "dmz" && J5(t7.sel) === J5(sel1)
		&& t7.blocks["db-02"]?.dim === false && t7.blocks["mon-01"]?.dim === true, J5({ band: t7.band, locate: t7.locate, loc1, focus: t7.focus, sel: t7.sel, db02: t7.blocks["db-02"] }));
	// -- no fleet filter: Show connections alone (dmz and lan); both faults (backend, storage) are outside it --------------------------------
	await ev(`(() => { const f = document.querySelector("#fleet-q"); f.value = ""; f.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await wait(1000);
	const t8 = await T5();
	check("P3 T5: no fleet filter, connections only: mon-01 (lan) is in focus now, db-01 and db-02 are not dimmed and the chip reads 2",
		t8.focus?.active === true && t8.blocks["mon-01"]?.dim === false && t8.blocks["cache-01"]?.dim === true && t8.blocks["db-01"]?.dim === false && t8.blocks["db-02"]?.dim === false && t8.chip?.text === "2 urgent outside focus" && t8.chip.hidden === false,
		J5({ focus: t8.focus, chip: t8.chip, b: ["mon-01", "cache-01", "db-01", "db-02"].map((n) => [n, t8.blocks[n]?.dim]) }));
	await shot("p3t5-connections-only");
	// -- clearing the focus (Esc on the map: one step of the ordered chain) restores the previous working state ---------------------------------
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("Escape"); await wait(800);
	const t9 = await T5();
	check("P3 T5: Esc on the map clears Show connections (one step of the chain): nothing dimmed, no chip, the selection kept (vpn-01), the preset and the fleet search as they were",
		t9.focus?.active === false && Object.values(t9.blocks).every((b) => b.dim === false) && Object.values(t9.labels).every((b) => b.dim === false) && (t9.chip === null || t9.chip.hidden)
		&& J5(t9.sel) === J5(sel1) && t9.preset === t1.preset && t9.q === "" && t9.band === "shown",
		J5({ focus: t9.focus, chip: t9.chip, sel: t9.sel, preset: [t9.preset, t1.preset], q: t9.q, dims: Object.entries(t9.blocks).filter(([, b]) => b.dim !== false).map(([n]) => n) }));
	// -- key O (ruling P3-K): on the selected guest, from the map; not while typing in a field --------------------------------------------------
	await key("o"); await wait(600);
	const t10 = await T5();
	await ev(`(document.querySelector("#s3-list-btn")?.click(), document.querySelector("#s3-list-q")?.focus(), true)`); await wait(300); await key("o"); await wait(400);
	const t11 = await T5();
	await key("Escape"); await wait(300); // (closes the list, the chain's innermost open step)
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("o"); await wait(600);
	const t12 = await T5();
	check("P3 T5: key O on the map shows the selected guest's connections, is ignored while typing in a field, and toggles off",
		t10.focus?.active === true && t10.focus?.conn === t1.focus?.conn && t11.focus?.active === true && t12.focus?.active === false, J5([t10.focus, t11.focus, t12.focus]));
	await ev(`(${inv("db-01")}.status = "ok", ${inv("db-02")}.status = "ok", true)`);
	// -- (fix round 1, M4) a guest fully visible at the top LEFT, under the toolbar but beside the focus row (which hangs only under the
	// toolbar's right end): choosing it leaves the camera exactly where it is. The camera is dragged (right button: pan) until db-01's
	// block lies wholly below the toolbar, left of the focus row, with its centre above the row's bottom edge.
	{
		await go(`${base}#theme=dark&tab=environment&q=dmz`, 4000);
		await ev(`(${inv("db-01")}.status = "unreachable", document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(3000);
		const geo = async () => JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect();
			const rel = (e) => { if (!e || e.hidden) return null; const r = e.getBoundingClientRect(); return { x0: r.left - st.left, x1: r.right - st.left, y0: r.top - st.top, y1: r.bottom - st.top }; };
			const b = (window.__mock.sceneStats?.()?.blocks ?? []).find((x) => x.name === "db-01");
			const c = document.querySelector("#s3-stage canvas"); let free = null;
			for (let y = st.height - 12; y > st.height * 0.5 && !free; y -= 10) for (let x = st.width * 0.5; x < st.width - 10 && !free; x += 12) if (document.elementFromPoint(st.left + x, st.top + y) === c) free = { x: st.left + x, y: st.top + y };
			return { rect: b?.rect ?? null, bar: rel(document.querySelector("#tab-3d .s3-bar")), row: rel(document.querySelector("#s3-focusrow")), free }; })())`));
		const fits = (g) => g.rect && g.bar && g.row && g.rect.y0 > g.bar.y1 + 1 && g.rect.x1 < g.row.x0 - 2 && g.rect.x0 > 2 && (g.rect.y0 + g.rect.y1) / 2 < g.row.y1;
		let g = await geo();
		for (let i = 0; i < 12 && g.rect && !fits(g); i++) {
			const h2 = (g.rect.y1 - g.rect.y0) / 2, tx = Math.min(g.row.x0 / 2, g.row.x0 - 8 - (g.rect.x1 - g.rect.x0) / 2), ty = g.bar.y1 + h2 + Math.max(2, (g.row.y1 - g.bar.y1 - h2) / 2);
			const dx = tx - (g.rect.x0 + g.rect.x1) / 2, dy = ty - (g.rect.y0 + g.rect.y1) / 2, p = g.free;
			if (!p) break;
			await send("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "right", clickCount: 1 });
			for (const f of [0.5, 1]) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x + dx * f, y: p.y + dy * f, button: "right" });
			await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x + dx, y: p.y + dy, button: "right", clickCount: 1 });
			await wait(900); g = await geo();
		}
		const m0 = (await T5()).camera;
		await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400);
		await ev(`([...document.querySelectorAll("#env-urgent-list button[data-id]")].find((b) => /db-01/.test(b.textContent))?.click(), true)`); await wait(1500);
		const m1 = await T5();
		check("P3 T5 fix 1 (M4): db-01 fully visible at the top left, beside the focus row: choosing it plays the ring and leaves the camera matrix as it was",
			fits(g) && Array.isArray(m0) && J5(m1.camera) === J5(m0) && m1.locate?.key === `vm:${m1.blocks["db-01"]?.key}` && m1.locate?.plays >= 1, J5({ fits: fits(g), g, same: J5(m1.camera) === J5(m0), locate: m1.locate }));
		await ev(`(${inv("db-01")}.status = "ok", true)`);
	}
	// -- (fix round 1, I1) the chip is reachable while the map cannot draw: a forced WebGL failure, then three.js still loading; both with a
	// fleet search (q=dmz) whose filter leaves the fixture's urgent guests (log-01, cache-01) outside focus
	for (const mode of ["webgl-failed", "loading"]) {
		await go(`${base}#theme=dark&tab=fleet&q=dmz`, 2500);
		if (mode === "webgl-failed") await ev(`(() => { const real = HTMLCanvasElement.prototype.getContext; globalThis.__realGetContext = real; HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return /webgl/i.test(String(kind)) ? null : real.call(this, kind, ...rest); }; return true; })()`);
		else await ev(`(globalThis.__vmhLoadThree = () => new Promise(() => {}), true)`); // (never resolves: the loading window, held open)
		const pB = problems.length;
		await ev(`(document.activeElement?.blur(), true)`); await key("e"); await wait(3000);
		const before = await T5();
		await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400);
		const after = await T5();
		for (let i = problems.length - 1; i >= pB; i--) if (/WebGL/i.test(problems[i])) problems.splice(i, 1); // (the forced failure's own report)
		check(`P3 T5 fix 1 (I1, ${mode}): with the map not drawn and a fleet search on, the chip is visible in the band header and its list reaches the urgent guests`,
			before.band === "shown" && before.chip?.hidden === false && before.chip.text === "2 urgent outside focus" && after.list?.length === 2 && after.list.some((e) => /cache-01/.test(e.text) && /service down/.test(e.text)) && after.list.some((e) => /log-01/.test(e.text)),
			J5({ band: before.band, chip: before.chip, list: after.list, canvas: before.canvas }));
		if (mode === "webgl-failed") await ev(`(HTMLCanvasElement.prototype.getContext = globalThis.__realGetContext, true)`);
	}
}

// ---- Atlas phase 3 Task 7 (design §14 P3-4, §15 R9-A, R9-B, R9-F; review 009-01, 009-02 and 009-06 retests): Layers and Compare -----
// Layers opens with key Y on the selected guest (by uuid); four plates separate above the host over 620 ms (reduced motion: at once);
// each plate's reading has its value, "N of 60 min", its time and age, and "plate: HH:MM · map: HH:MM" only when the map's reading is
// from another minute; "history not collected", "no samples in this window" and "not read · try again" are worded apart and a
// measured 0 reads "0"; "Compare with…" then a fleet table click picks the comparison and changes nothing else (selection, Inspector,
// camera, table scroll, Agent draft); identity is the uuid (same names, a rename); a failed fleet read keeps the plates "unverified";
// a removal on a good read ends the comparison; an older pair's late reply is ignored; the primary trace is solid and the comparison
// dashed; blocks and camera never move; the narrow fallback (1120x768 with the dock, 200 % zoom) and the WebGL-failure path give the
// same readings as a keyboard-reachable table; Compare adds no request to the idle minute; the comparison blue is a role of its own.
{
	const J7 = (x) => JSON.stringify(x);
	// CIEDE2000 between two sRGB colours (ruling T7-C's measure), and "rgb(r, g, b)" from getComputedStyle as [r, g, b]
	const rgbOf = (str) => (String(str).match(/[0-9.]+/g) ?? []).slice(0, 3).map(Number);
	const ciede2000 = (p, q) => {
		const lab = ([R, G, B]) => { const li = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; const [r, g, b] = [R, G, B].map(li);
			const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
			const X = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047), Y = f(0.2126 * r + 0.7152 * g + 0.0722 * b), Z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
			return [116 * Y - 16, 500 * (X - Y), 200 * (Y - Z)]; };
		const [L1, a1, b1] = lab(p), [L2, a2, b2] = lab(q), rad = Math.PI / 180;
		const Cm = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2, G = 0.5 * (1 - Math.sqrt(Cm ** 7 / (Cm ** 7 + 25 ** 7)));
		const a1p = a1 * (1 + G), a2p = a2 * (1 + G), C1 = Math.hypot(a1p, b1), C2 = Math.hypot(a2p, b2);
		const h1 = (Math.atan2(b1, a1p) / rad + 360) % 360, h2 = (Math.atan2(b2, a2p) / rad + 360) % 360;
		let dh = h2 - h1; if (C1 * C2 === 0) dh = 0; else if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
		const dL = L2 - L1, dC = C2 - C1, dH = 2 * Math.sqrt(C1 * C2) * Math.sin(dh * rad / 2), Lm = (L1 + L2) / 2, Cmp = (C1 + C2) / 2;
		let hm = h1 + h2; if (C1 * C2 !== 0) hm = Math.abs(h1 - h2) <= 180 ? hm / 2 : h1 + h2 < 360 ? (hm + 360) / 2 : (hm - 360) / 2;
		const T = 1 - 0.17 * Math.cos((hm - 30) * rad) + 0.24 * Math.cos(2 * hm * rad) + 0.32 * Math.cos((3 * hm + 6) * rad) - 0.2 * Math.cos((4 * hm - 63) * rad);
		const SL = 1 + 0.015 * (Lm - 50) ** 2 / Math.sqrt(20 + (Lm - 50) ** 2), SC = 1 + 0.045 * Cmp, SH = 1 + 0.015 * Cmp * T;
		const RT = -2 * Math.sqrt(Cmp ** 7 / (Cmp ** 7 + 25 ** 7)) * Math.sin(60 * Math.exp(-(((hm - 275) / 25) ** 2)) * rad);
		return Math.sqrt((dL / SL) ** 2 + (dC / SC) ** 2 + (dH / SH) ** 2 + RT * (dC / SC) * (dH / SH)); };
	const LS = async () => JSON.parse(await ev(`JSON.stringify((() => { const s = window.__mock.sceneStats?.() ?? {}, p = document.querySelector("#s3-layers");
		const rd = (sel) => [...document.querySelectorAll(sel)].map((e) => ({ plate: e.closest("[data-plate]")?.dataset.plate ?? null, uuid: e.dataset.uuid, role: e.dataset.role, state: e.dataset.state, at: e.dataset.at, mapAt: e.dataset.mapAt, text: e.dataset.reading,
			times: e.querySelector(".times") && !e.querySelector(".times").hidden ? e.querySelector(".times").textContent : "" }));
		return { L: s.layers ?? null, camera: s.camera?.matrix ?? null, blocks: (s.blocks ?? []).map((b) => [b.key, b.pose, b.at]), drawn: s.drawn ?? null, sel: window.__mock.selection?.() ?? null, st: window.__mock.layersState?.() ?? null,
			panel: p ? { hidden: p.hidden, mode: p.dataset.mode ?? null, title: p.querySelector("#s3-layers-title")?.textContent ?? null, note: p.querySelector(".s3-lnote")?.textContent ?? null, status: [...p.querySelectorAll("#s3-layers-status li")].map((l) => l.textContent),
				platesHidden: p.querySelector("#s3-layers-plates")?.hidden ?? null, tableHidden: p.querySelector("#s3-layers-table")?.hidden ?? null, retry: p.querySelector("#s3-layers-retry") ? !p.querySelector("#s3-layers-retry").hidden : null } : null,
			plates: rd("#s3-layers-plates .s3-lr"), table: rd("#s3-layers-table .s3-lr"), btn: document.querySelector("#s3-layers-btn")?.getAttribute("aria-pressed") ?? null }; })())`));
	const hm = (ms) => new Date(Number(ms)).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
	const uuidOf = async (n) => ev(`(window.__mock.sceneStats?.()?.blocks ?? []).find((b) => b.name === ${J7(n)})?.uuid ?? null`);
	const variant = (u, v) => ev(`(${v === null ? `delete window.__mock.layersVariant.by[${J7(u)}]` : `window.__mock.layersVariant.by[${J7(u)}] = ${J7(v)}`}, true)`);
	const retry = async (ms = 1800) => { await ev(`window.__mock.layersRetry()`); await wait(ms); };
	const reread = async (ms = 2500) => { await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(ms); };
	const inspT = () => ev(`document.querySelector("#insp-dock #inspector #insp-title")?.textContent ?? null`);
	const rowAt = async (skip) => JSON.parse(await ev(`JSON.stringify((() => { const sc = document.querySelector("#fleet-scroll")?.getBoundingClientRect(); const skip = ${J7(skip)};
		const tr = [...document.querySelectorAll("#fleet-body tr.vrow")].find((t) => { const r = t.getBoundingClientRect(); return t.dataset.uuid && !skip.includes(t.dataset.uuid) && sc && r.top >= sc.top + 30 && r.bottom <= sc.bottom - 4 && r.height > 0; });
		if (!tr) return null; const r = tr.querySelector("td:nth-child(3)")?.getBoundingClientRect() ?? tr.getBoundingClientRect(); return { uuid: tr.dataset.uuid, name: tr.dataset.vm, x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 }; })())`));
	// (fix round 1, I2: pair changes are coalesced into one trailing read, at most one every 10 s, so a check waits for the read of the
	// pair now open instead of a fixed time) → true once the open pair's answer (or its failure) is in, false after `max` ms
	const settle = async (max = 14_000) => { const t0 = Date.now(); while (Date.now() - t0 < max) {
		if (await ev(`(() => { const s = window.__mock.layersState?.(); if (!s?.open || !s.pair) return true; return s.token !== null && (s.ok === false || (s.uuids.includes(s.pair.a) && (!s.pair.b || s.uuids.includes(s.pair.b)))); })()`)) return true;
		await wait(250); } return false; };
	const pickRow = async (skip, o = {}) => { await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250); const r = await rowAt(skip); if (r) await click(r.x, r.y); if (o.settle !== false) await settle(); return r; };
	const rowRect = (u) => ev(`(() => { const t = document.querySelector(\`#fleet-body tr.vrow[data-uuid="${u}"] td:nth-child(3)\`)?.getBoundingClientRect(); return t ? { x: t.left + Math.min(40, t.width / 2), y: t.top + t.height / 2 } : null; })()`);
	// (a fresh load; the fixture's state as the earlier sections left it is not relied on)
	await go(`${base}#theme=dark&tab=environment`, 1500);
	await ev(`(localStorage.removeItem("vmh-fleet"), localStorage.removeItem("vmh-env-band"), true)`);
	await go(`${base}#theme=dark&tab=environment`, 4500);
	// (fix round 2, Important 1: ruling T7-E's listener lifetime, proved) a spy on document.add/removeEventListener counts the two pick
	// handlers by name, capture phase only: added when a pick starts, removed when it ends by any route, so the count returns to zero
	await ev(`(() => { const c = window.__lspy = { adds: 0, pickCapture: 0, pickKeyCapture: 0 }; const add = document.addEventListener, rem = document.removeEventListener;
		const cap = (o) => o === true || Boolean(o && o.capture);
		document.addEventListener = function (t, f, o) { if (f && f.name in c && f.name !== "adds" && cap(o)) { c[f.name]++; c.adds++; } return add.call(this, t, f, o); };
		document.removeEventListener = function (t, f, o) { if (f && f.name in c && f.name !== "adds" && cap(o)) c[f.name]--; return rem.call(this, t, f, o); };
		return true; })()`);
	const spy = async () => JSON.parse(await ev(`JSON.stringify(window.__lspy ?? null)`));
	// The primary: the first running guest the map has read vm-stats for (one guest per 10 s tick), so its plates can be checked
	// against the map's own reading ("plate: HH:MM · map: HH:MM"); web-01 when none was read within 40 s.
	let A = null;
	for (let i = 0; i < 40 && !A; i++) { A = await ev(`(() => { const s = window.__mock.sceneStats?.() ?? {}; const b = (s.blocks ?? []).find((x) => x.uuid && (s.cached ?? []).includes(x.key) && !/^sbx-/.test(x.name)); return b?.uuid ?? null; })()`); if (!A) await wait(1000); }
	A ??= await uuidOf("web-01");
	const nameA = await ev(`(window.__mock.sceneStats?.()?.blocks ?? []).find((b) => b.uuid === ${J7(A)})?.name ?? null`);
	await ev(`(window.__mock.select({ uuid: ${J7(A)}, name: ${J7(nameA)} }), true)`); await wait(400);
	await ev(`(document.querySelector("#s3-full")?.click(), true)`); await wait(1800);
	const before = await LS();
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("y"); await wait(1600);
	const o1 = await LS();
	check("P3 T7: key Y on the map opens Layers on the selected guest by its uuid: four plates, drawn (plates mode at full height, 1440x900), the button pressed, 'an abstraction, not physical placement'",
		o1.L?.open === true && o1.L.pair?.a === A && o1.L.pair?.b === null && o1.L.mode === "plates" && o1.L.look?.shown === true && o1.L.look?.keys?.length === 4 && o1.panel?.hidden === false && o1.panel.platesHidden === false && o1.panel.tableHidden === true
		&& o1.panel.note === "an abstraction, not physical placement" && o1.btn === "true" && o1.L.rects?.every((r) => r && r.x1 - r.x0 >= 140), J7({ L: o1.L && { ...o1.L, traces: undefined }, panel: o1.panel, btn: o1.btn }));
	check("P3 T7 (P3-4): the plates separate over 620 ms on the motion easing, once, and then stand still",
		o1.L?.look?.plays === 1 && o1.L.look.lastMs >= 600 && o1.L.look.lastMs <= 1300 && o1.L.look.animating === false && o1.L.look.k === 1, J7(o1.L?.look));
	{
		const pr = o1.plates.filter((r) => r.role === "primary");
		const fmt = /^.+ · \d+ of 60 min · \d\d:\d\d, (under 1|\d+) min old/;
		const timesOk = pr.every((r) => (r.mapAt && hm(r.mapAt) !== hm(r.at) ? r.times === `plate: ${hm(r.at)} · map: ${hm(r.mapAt)}` : r.times === ""));
		check("P3 T7 (009-01): each plate shows its reading, 'N of 60 min' and its time and age; 'plate: HH:MM · map: HH:MM' exactly when the map's reading is from another minute",
			pr.length === 4 && J7(pr.map((r) => r.plate)) === J7(["cpu", "mem", "net", "disk"]) && pr.every((r) => r.uuid === A && r.state === "ok" && fmt.test(r.text)) && timesOk, J7(pr.map((r) => [r.plate, r.text, r.times, r.mapAt ? hm(r.mapAt) : null])));
	}
	{ // the map's own reading from another minute: the clock moved on two minutes, the plates read again (their newest sample is now),
		// while the map's vm-stats sample keeps its time: the plate says both times, and neither is substituted for the other
		await ev(`window.__mock.shiftClock(125000)`); await retry();
		const t2 = await LS(), pr = t2.plates.filter((r) => r.role === "primary");
		check("P3 T7 (009-01): with the map's reading from another minute, every plate says 'plate: HH:MM · map: HH:MM' (each its own time)",
			pr.length === 4 && pr.every((r) => r.mapAt && hm(r.mapAt) !== hm(r.at) && r.times === `plate: ${hm(r.at)} · map: ${hm(r.mapAt)}` && r.text.endsWith(r.times)), J7(pr.map((r) => [r.plate, r.times, r.mapAt ? hm(r.mapAt) : null])));
		await ev(`window.__mock.shiftClock(-125000)`); await retry();
	}
	check("P3 T7 (R9-F): opening Layers moved no guest and not the camera (block positions and the camera matrix equal)", J7(before.blocks) === J7(o1.blocks) && J7(before.camera) === J7(o1.camera) && Array.isArray(o1.camera), J7({ blocks: J7(before.blocks) === J7(o1.blocks), cam: J7(before.camera) === J7(o1.camera) }));
	{ // (R9-C) Layers dims nothing and hides no urgent guest: with the plates and their readings on the stage, every fault guest's label shows
		const c = await labelCensus();
		check("P3 T7 (R9-C): with Layers open no block is dimmed and no fault guest's label is folded or hidden", c.faults > 0 && c.faultsFolded.length === 0 && c.faultsHidden.length === 0
			&& (await ev(`(window.__mock.sceneStats()?.blocks ?? []).every((b) => !b.look?.dim)`)) === true, J7(c));
	}
	await shot("p3t7-layers-plates");
	{ // at rest: the separation done, the plates draw no frame of their own: the 1 s clock that refreshes their ages draws nothing (under
		// reduced motion, no particles; the map's own data redraws, a vm-stats answer or a guard sweep, may add one or two in 5 s)
		await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }); await wait(1200);
		// (fix round 1, M6: the same 5 s window with Layers CLOSED is the baseline; open may draw at most one frame more)
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("y"); await wait(1500);
		const c0d = (await LS()).drawn; await wait(5000); const c1d = (await LS()).drawn;
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("y"); await wait(1500);
		const d0 = (await LS()).drawn; await wait(5000); const d1 = (await LS()).drawn;
		check("P3 T7 (fix round 1, M6): Layers open at rest draws no frame of its own: over 5 s under reduced motion, open draws at most one frame more than the same window with Layers closed",
			typeof d0 === "number" && typeof c0d === "number" && (await LS()).L?.open === true && d1 - d0 <= c1d - c0d + 1, J7({ closed: c1d - c0d, open: d1 - d0 }));
		await send("Emulation.setEmulatedMedia", { features: [] }); await wait(300);
	}
	// -- the states worded apart (009-01): a measured 0, a failed read, an empty series on a running guest and on a sandbox ------------
	await variant(A, "zero"); await retry();
	const z = await LS();
	const zc = z.plates.find((r) => r.plate === "cpu" && r.role === "primary"), zn = z.plates.find((r) => r.plate === "net" && r.role === "primary");
	check("P3 T7 (009-01): a measured 0 shows '0' with its unit (CPU '0 %', network 'rx 0 B/s · tx 0 B/s'), never 'no samples' or 'not read'",
		/^0 % · 60 of 60 min/.test(zc?.text ?? "") && /^rx 0 B\/s · tx 0 B\/s · 60 of 60 min/.test(zn?.text ?? "") && zc?.state === "ok", J7([zc?.text, zn?.text]));
	await variant(A, null); await retry();
	const lastGoodAt = (await LS()).st?.lastGoodAt ?? null;
	await variant(A, "error"); await retry();
	const e1 = await LS();
	const ec = e1.plates.find((r) => r.plate === "cpu" && r.role === "primary");
	check("P3 T7 (009-01): a failed read says 'not read · try again · last read HH:MM' with a try-again button, and keeps the last good readings (never empty or 0)",
		e1.panel?.status.includes(`not read · try again · last read ${hm(lastGoodAt)}`) && e1.panel.retry === true && ec?.state === "ok" && /last read \d\d:\d\d/.test(ec?.text ?? ""), J7({ status: e1.panel?.status, retry: e1.panel?.retry, cpu: ec }));
	await variant(A, null);
	const reads0 = e1.st?.reads ?? 0;
	await ev(`(document.querySelector("#s3-layers-retry")?.click(), true)`); await wait(1800);
	const e2 = await LS();
	check("P3 T7: 'try again' reads the plates again at once and the readings come back", (e2.st?.reads ?? 0) === reads0 + 1 && !e2.panel?.status.some((t) => /not read/.test(t)) && e2.panel?.retry === false, J7({ reads: [reads0, e2.st?.reads], status: e2.panel?.status }));
	await variant(A, "uncollected"); await retry();
	const u1 = await LS();
	const uc = u1.plates.find((r) => r.plate === "cpu" && r.role === "primary");
	await variant(A, null);
	const S1 = await uuidOf("sbx-alpha-01");
	await variant(S1, "uncollected");
	await ev(`(window.__mock.select({ uuid: ${J7(S1)}, name: "sbx-alpha-01" }), true)`); await wait(1800);
	const u2 = await LS();
	const sc = u2.plates.find((r) => r.plate === "cpu" && r.role === "primary");
	await variant(S1, null);
	check("P3 T7 (009-01, ruling T6-N): an empty series reads 'no samples in this window' on a running guest and 'history not collected' on a sandbox (the collector skips it); worded apart from 'not read · try again'",
		uc?.state === "empty" && uc.text === "no samples in this window" && u2.L?.pair?.a === S1 && sc?.state === "empty" && sc.text === "history not collected" && ec?.text !== uc?.text, J7({ running: uc, sandbox: sc, pair: u2.L?.pair }));
	// -- Compare (009-02): the pick from the fleet table changes nothing else --------------------------------------------------------
	await ev(`(window.__mock.select({ uuid: ${J7(A)}, name: ${J7(nameA)} }), true)`); await wait(600);
	await ev(`(document.querySelector("#s3-full")?.click(), true)`); await wait(1800); // (the band back above the fleet table)
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "a draft the pick must not touch"; p.dispatchEvent(new Event("input", { bubbles: true })); const s = document.querySelector("#fleet-scroll"); s.scrollTop = 40; return true; })()`); await wait(400);
	const c0 = await LS(); const insp0 = await inspT(), draft0 = await ev(`document.querySelector("#prompt")?.value`), scroll0 = await ev(`document.querySelector("#fleet-scroll")?.scrollTop`);
	await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(300);
	const pk = await LS();
	const X = await rowAt([A]);
	if (X) await click(X.x, X.y);
	await wait(1800); await settle();
	const c1 = await LS(); const insp1 = await inspT(), draft1 = await ev(`document.querySelector("#prompt")?.value`), scroll1 = await ev(`document.querySelector("#fleet-scroll")?.scrollTop`);
	check("P3 T7 (009-02): 'Compare with…' starts a pick (the button pressed, the words say how and that Esc cancels)", pk.L?.pick === true && pk.panel?.status.some((t) => /pick a guest to compare with.*Esc cancels/.test(t)), J7(pk.panel?.status));
	check("P3 T7 (009-02): 'Compare with…' then a fleet table click: that guest is the comparison (by uuid), and the selection, Inspector, camera, table scroll and Agent draft are unchanged",
		X !== null && c1.L?.pair?.a === A && c1.L.pair.b === X.uuid && c1.L.pick === false && J7(c1.sel) === J7(c0.sel) && insp1 === insp0 && J7(c1.camera) === J7(c0.camera) && scroll1 === scroll0 && draft1 === draft0 && draft0 === "a draft the pick must not touch"
		&& c1.table.some((r) => r.role === "comparison" && r.uuid === X.uuid),
		J7({ X, pair: c1.L?.pair, sel: [c0.sel, c1.sel], insp: [insp0, insp1], cam: J7(c1.camera) === J7(c0.camera), scroll: [scroll0, scroll1], draft: [draft0, draft1] }));
	check("P3 T7 (R9-F): the primary trace is solid and the comparison dashed on every plate (as painted)",
		c1.L?.traces?.length === 4 && c1.L.traces.every((p) => p.traces.find((t) => t.role === "primary")?.dash.length === 0 && (p.traces.find((t) => t.role === "comparison")?.dash.length ?? 0) > 0), J7(c1.L?.traces?.map((p) => p.traces.map((t) => [t.role, t.dash]))));
	check("P3 T7 (R9-F): opening Compare moved no guest and not the camera", J7(c0.blocks) === J7(c1.blocks) && J7(c0.camera) === J7(c1.camera));
	await shot("p3t7-compare-table");
	if (X) { // fix round 1, M4: picking the guest that is already the comparison changes nothing and announces nothing
		await ev(`(document.querySelector("#s3-live").textContent = "", document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
		const xr = await rowRect(X.uuid); if (xr) await click(xr.x, xr.y); await wait(600);
		const m4 = { live: await ev(`document.querySelector("#s3-live")?.textContent ?? ""`), L: (await LS()).L };
		check("P3 T7 (fix round 1, M4): picking the guest that is already the comparison leaves the pair as it was and announces no 'Comparing …'",
			xr !== null && m4.L?.pair?.b === X.uuid && m4.L.pick === false && !/^Comparing/.test(m4.live), J7({ live: m4.live, pair: m4.L?.pair }));
	}
	{ // Esc cancels a pending pick, even with the focus in the fleet table; the selection is not cleared and Layers stays
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(200);
		await ev(`(document.querySelector("#fleet-body tr.vrow")?.focus(), true)`); await key("Escape"); await wait(400);
		const k1 = await LS();
		check("P3 T7 (R9-B): Esc cancels the pick (the chain's first step) even from the fleet table: no pick, the pair and the selection kept", k1.L?.pick === false && k1.L.open === true && J7(k1.L.pair) === J7(c1.L.pair) && J7(k1.sel) === J7(c0.sel), J7({ pick: k1.L?.pick, pair: k1.L?.pair, sel: k1.sel }));
	}
	{ // fix round 1, M2: Esc inside the command palette closes the palette and leaves the pending pick alone (the capture-phase Esc runs
		// the chain only outside the palette, an open dialog and the composer, and never stops the key there)
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(200);
		await ev(`(document.querySelector("#palette-btn")?.click(), true)`); await wait(400);
		const pal0 = await ev(`document.querySelector("#palette") ? !document.querySelector("#palette").hidden : null`), inPal = await ev(`Boolean(document.activeElement?.closest?.("#palette"))`);
		await key("Escape"); await wait(400);
		const pal1 = await ev(`document.querySelector("#palette") ? !document.querySelector("#palette").hidden : null`), m2 = (await LS()).L;
		check("P3 T7 (fix round 1, M2): with a pick pending, Esc in the command palette closes the palette and the pick stays pending",
			pal0 === true && inPal === true && pal1 === false && m2?.pick === true, J7({ open: [pal0, pal1], inPal, pick: m2?.pick }));
		// …and Esc in the composer (the Agent dock's field) is the composer's own too: the pick stays pending
		await ev(`(document.querySelector("#prompt")?.focus(), true)`); await key("Escape"); await wait(300);
		const m2c = (await LS()).L;
		check("P3 T7 (fix round 1, M2): with a pick pending, Esc in the composer is the composer's: the chain does not run and the pick stays pending",
			m2c?.pick === true, J7({ pick: m2c?.pick }));
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
	}
	{ // a pick by keyboard: with a pick pending, j moves the fleet table's cursor and Enter picks that row; nothing else changes
		const q0 = await LS(), ins0 = await inspT();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), document.activeElement?.blur?.(), true)`); await wait(250);
		let cur = null;
		for (let i = 0; i < 8; i++) { await key("j"); await wait(150); cur = await ev(`document.querySelector("#fleet-body tr.vrow.is-cursor")?.dataset.uuid ?? null`); if (cur && cur !== A && cur !== q0.L?.pair?.b) break; }
		await ev(`(document.activeElement?.blur?.(), true)`); await key("Enter"); await wait(1500); await settle();
		const q1 = await LS();
		check("P3 T7 (009-02): with a pick pending, j then Enter picks the fleet table's cursor row by keyboard (by uuid); the selection and the Inspector unchanged",
			q1.L?.pick === false && q1.L.pair?.a === A && q1.L.pair.b === cur && cur !== null && J7(q1.sel) === J7(q0.sel) && (await inspT()) === ins0, J7({ cur, pair: q1.L?.pair, sel: [q0.sel, q1.sel] }));
	}
	{ // a pending pick ends when the band collapses (V): the pick is meaningless with no map; the pair stays
		const v0 = await LS();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), document.activeElement?.blur?.(), true)`); await wait(250);
		const v1 = await LS();
		await key("v"); await wait(800);
		const v2 = { L: (await LS()).L, band: await ev(`document.body.dataset.band ?? null`), attr: await ev(`document.body.hasAttribute("data-compare-pick")`) };
		await key("v"); await wait(2500);
		check("P3 T7 (R9-B): a pending pick ends when the band collapses (no pick mode left on the page), the pair kept",
			v1.L?.pick === true && v2.band === "collapsed" && v2.attr === false && (await LS()).L?.pick === false && J7((await LS()).L?.pair) === J7(v0.L?.pair), J7({ pick: v1.L?.pick, band: v2.band, attr: v2.attr }));
	}
	// -- replies for an older pair delivered after the new pair's are ignored (review focus 2) ------------------------------------------
	{
		const stale0 = (await LS()).st?.stale ?? 0;
		// (fix round 2, Minor 2: the reply for the OLDER pair must arrive AFTER the newer pair's read has gone out, so it is refused
		// because a newer token is active, not merely because the pair change cleared the token) P1's read leaves first, 10 s after
		// the last pair-change read, and its reply is held 12 s; P2's read follows 10 s after P1's (fix round 1's spacing) and is
		// answered at once; P1's reply then lands about 2 s after P2's read went out
		await wait(10_500);
		const m0 = await ev(`window.__mock.calls.length`);
		await ev(`window.__mock.layersDelay([12_000, 0])`);
		const P1 = await pickRow([A, X?.uuid], { settle: false }); await wait(800);
		const P2 = await pickRow([A, X?.uuid, P1?.uuid], { settle: false }); await settle(); await wait(3500);
		const mt = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.slice(${m0}).filter((c) => c.path.startsWith("/api/view/metrics")).map((c) => c.at))`));
		const order = mt.length >= 2 && mt[1] < mt[0] + 12_000; // (the newer read went out before the older reply was released)
		const r1 = await LS();
		check("P3 T7 (review focus 2): a reply for the older pair arriving after the newer pair's is ignored: the plates hold the newer comparison's readings",
			P1 && P2 && order && r1.L?.pair?.b === P2.uuid && (r1.st?.stale ?? 0) >= stale0 + 1 && r1.table.filter((r) => r.role === "comparison").every((r) => r.uuid === P2.uuid) && r1.table.some((r) => r.role === "comparison" && r.state === "ok"),
			J7({ P1: P1?.name, P2: P2?.name, order, metricsAt: mt.map((t) => t - (mt[0] ?? 0)), pair: r1.L?.pair, stale: [stale0, r1.st?.stale], cmp: r1.table.filter((r) => r.role === "comparison").map((r) => [r.uuid?.slice(0, 8), r.state]) }));
		globalThis.__p3t7B = P2;
	}
	const B = globalThis.__p3t7B;
	// -- identity is the uuid: two guests with the same name; a rename keeps the pair --------------------------------------------------
	if (B) {
		await ev(`(window.__mock.renameVmUuid(${J7(B.uuid)}, ${J7(nameA)}), true)`); await reread();
		const n1 = await LS();
		check("P3 T7 (009-02): two guests named alike are compared by uuid: the pair holds both uuids, each reading carries its own, and the title tells them apart by uuid",
			n1.L?.pair?.a === A && n1.L.pair.b === B.uuid && n1.table.some((r) => r.uuid === A && r.role === "primary") && n1.table.some((r) => r.uuid === B.uuid && r.role === "comparison")
			&& (n1.panel?.title ?? "").includes(A.slice(0, 8)) && (n1.panel?.title ?? "").includes(B.uuid.slice(0, 8)), J7({ pair: n1.L?.pair, title: n1.panel?.title }));
		await ev(`(window.__mock.renameVmUuid(${J7(B.uuid)}, "renamed-t7"), true)`); await reread();
		const n2 = await LS();
		check("P3 T7 (R9-B): a rename with the same uuid keeps the pair and shows the new name", n2.L?.pair?.b === B.uuid && /renamed-t7/.test(n2.panel?.title ?? "") && n2.table.some((r) => r.uuid === B.uuid), J7({ pair: n2.L?.pair, title: n2.panel?.title }));
		// a failed fleet read: unverified, plates kept
		await ev(`window.__mock.failGet("/api/view/vms", 502)`); await reread(3000);
		const f1 = await LS();
		check("P3 T7 (R9-B): a failed fleet read shows 'inventory not read · comparison unverified' and keeps the plates and the pair",
			f1.panel?.status.includes("inventory not read · comparison unverified") && f1.L?.pair?.b === B.uuid && f1.table.some((r) => r.uuid === B.uuid && r.role === "comparison"), J7({ status: f1.panel?.status, pair: f1.L?.pair }));
		await ev(`window.__mock.failGet("/api/view/vms", 0)`);
		// a removal on a good read ends the comparison
		await ev(`(window.__mock.removeVm("renamed-t7"), true)`); await reread(3000);
		const g1 = await LS();
		check("P3 T7 (R9-B): a guest removed on a GOOD fleet read ends the comparison: 'Guest no longer in current inventory', the primary alone",
			g1.L?.open === true && g1.L.pair?.a === A && g1.L.pair.b === null && g1.panel?.status.includes("renamed-t7: Guest no longer in current inventory") && !g1.panel.status.some((t) => /unverified/.test(t)), J7({ pair: g1.L?.pair, status: g1.panel?.status }));
	} else check("P3 T7: a comparison guest was picked for the identity checks", false);
	// -- the narrow fallback (R9-F, 009-06): 1120x768 with the dock open, and 200 % zoom ----------------------------------------------------
	if (X) { await pickRow([A]); await wait(1500); }
	// (first at full height on the wide window, where the plates are drawn, so the narrow checks below see a real change of mode)
	await ev(`(document.body.dataset.band === "full" || document.querySelector("#s3-full")?.click(), true)`); await wait(2000);
	const wide = await LS();
	const pickC = async (r) => ev(`(() => { const c = document.querySelector("#s3-stage canvas")?.getBoundingClientRect(); return c ? window.__mock.scenePickAt(c.left + ${(r.x0 + r.x1) / 2}, c.top + ${(r.y0 + r.y1) / 2}) : "no canvas"; })()`);
	const wideHits = []; for (const r of wide.L?.rects ?? []) if (r) wideHits.push(await pickC(r));
	check("P3 T7 (009-06): before the narrow checks, at 1440x900 full height, Layers is in plates mode (so the fallback below is a change of mode) and a click on a shown plate picks it (the control for the hidden-plate check)",
		wide.L?.open === true && wide.L.mode === "plates" && wide.L.look?.shown === true && wide.panel?.platesHidden === false && wideHits.length === 4 && wideHits.every((k) => /^layers:/.test(k ?? "")),
		J7({ mode: wide.L?.mode, rects: wide.L?.rects?.map((r) => r && r.x1 - r.x0), wideHits }));
	{ // fix round 1, M3: at full height the fleet table is not on show, so Enter on the bare page picks no cursor row
		const m30 = (await LS()).L;
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), document.activeElement?.blur?.(), true)`); await wait(250);
		await key("Enter"); await wait(600);
		const m31 = (await LS()).L;
		check("P3 T7 (fix round 1, M3): with the fleet table not shown (full height), Enter on the page picks nothing: the pick stays pending and the pair is unchanged",
			m31?.pick === true && J7(m31.pair) === J7(m30?.pair), J7({ pick: m31?.pick, pair: [m30?.pair, m31?.pair] }));
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
	}
	// (fix round 1, M1: the focus on a plate's reading is handed to the same plate's table row when the plates give way, below)
	await ev(`(document.querySelector('#s3-layers-plates .s3-lp[data-plate="net"]')?.focus(), true)`);
	const focus0 = await ev(`document.activeElement?.dataset?.plate ?? document.activeElement?.closest?.("[data-plate]")?.dataset.plate ?? null`);
	// Each size twice: at full height (where the wide window drew plates, so the table is a change of mode) and in the shown band (the
	// default view, where the stage is shortest): every row of the table, focused in turn, lies whole inside the box and the stage (the
	// box scrolls; a row taken by Tab is scrolled into view)
	for (const band of ["full", "shown"]) for (const [w0, hh, dsf, what0] of [[1120, 768, 1, "1120x768 with the dock open"], [720, 450, 2, "200 % zoom (1440x900 at a device scale of 2)"], ...(band === "shown" ? [[1440, 900, 1, "1440x900"]] : [])]) {
		const w = `${w0}-${band}`, what = `${what0} (${band === "full" ? "full height" : "the band shown"})`;
		if (band === "shown") await ev(`(document.body.dataset.band === "full" && document.querySelector("#s3-full")?.click(), true)`);
		await send("Emulation.setDeviceMetricsOverride", { width: w0, height: hh, deviceScaleFactor: dsf, mobile: false }); await wait(2000);
		if (band === "full" && w0 === 1120) {
			const f1 = await ev(`(() => { const a = document.activeElement; return { plate: a?.closest?.("[data-plate]")?.dataset.plate ?? null, row: Boolean(a?.closest?.("#s3-layers-table tr[data-plate]")) }; })()`);
			check("P3 T7 (fix round 1, M1): when the plates give way to the table, the focus on a plate's reading moves to that plate's table row (not lost to the page)",
				focus0 === "net" && f1?.plate === "net" && f1.row === true, J7({ focus0, f1 }));
		}
		const t1 = await LS();
		const same = t1.plates.length === t1.table.length && t1.plates.every((r) => t1.table.some((q) => q.plate === r.plate && q.uuid === r.uuid && q.text === r.text));
		let reached = false;
		await ev(`(document.querySelector("#s3-layers-compare")?.focus(), true)`);
		for (let i = 0; i < 12 && !reached; i++) { await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", windowsVirtualKeyCode: 9 }); await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", windowsVirtualKeyCode: 9 }); reached = await ev(`!!document.activeElement?.closest?.("#s3-layers-table tr[data-plate]")`); }
		check(`P3 T7 (009-06): at ${what} the plates give way to the text table, with the same readings, keyboard-reachable (the dock on show)`,
			t1.L?.mode === "table" && t1.panel?.tableHidden === false && t1.panel.platesHidden === true && t1.L.look?.shown === false && t1.table.length >= 4 && same && reached && (await ev(`document.body.dataset.dock ?? ""`)) !== "",
			J7({ mode: t1.L?.mode, table: t1.table.length, same, reached, rects: t1.L?.rects?.map((r) => r && r.x1 - r.x0) }));
		const inView = JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage")?.getBoundingClientRect(), bx = document.querySelector("#s3-layers .s3-lbox");
			return [...document.querySelectorAll("#s3-layers-table tr[data-plate]")].map((r) => { r.focus(); const q = r.getBoundingClientRect(), b = bx.getBoundingClientRect();
				return q.height > 0 && q.top >= b.top - 1 && q.bottom <= b.bottom + 1 && q.top >= st.top - 1 && q.bottom <= st.bottom + 1; }); })())`));
		check(`P3 T7 (009-06): at ${what} each of the table's four rows, focused, is whole on screen inside the Layers box and the stage`,
			(await ev(`document.body.dataset.band`)) === band && inView.length === 4 && inView.every(Boolean), J7({ band: await ev(`document.body.dataset.band`), inView }));
		// hidden plates take no click: nothing at the centre of a plate's (final) screen rectangle picks a "layers:" key
		const hits = [];
		for (const r of t1.L?.rects ?? []) if (r) hits.push(await pickC(r));
		check(`P3 T7 (R9-F): at ${what} the hidden plates take no click or hover (no pick lands on a "layers:" key)`,
			(t1.L?.rects ?? []).length === 4 && !hits.some((k) => /^layers:|^no canvas$/.test(k ?? "")), J7(hits));
		await shot(`p3t7-narrow-${w}`);
	}
	await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); await wait(1500);
	{ // fix round 1, I4 (R9-C): an urgent guest's label is never covered by the Layers box. In the default band (1440x900, the table),
		// the box is moved over a fault guest's label and block (CSSOM, the test's own placement); the placer must then put the label
		// outside the box (with its leader), not hidden, and the label must be what is on top at its own centre.
		const u0 = JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect();
			const l = [...document.querySelectorAll("#s3-labels .s3-lbl.vm.lvl-fault")].filter((e) => !e.classList.contains("hid")).map((e) => ({ key: e.dataset.key, r: e.getBoundingClientRect() }))
				.find((x) => x.r.width > 0 && x.r.left > st.left + 120 && x.r.right < st.right - 40 && x.r.top > st.top + 60 && x.r.bottom < st.bottom - 20);
			if (!l) return null;
			const box = document.querySelector("#s3-layers .s3-lbox"); const bw = Math.min(340, st.width - 40);
			const left = Math.max(4, Math.min(st.width - bw - 4, l.r.left - st.left - 60)), top = Math.max(44, Math.min(st.height - 80, l.r.top - st.top - 24));
			Object.assign(box.style, { left: left + "px", top: top + "px", right: "auto", bottom: "auto", width: bw + "px", maxHeight: Math.max(60, st.height - top - 4) + "px" });
			window.dispatchEvent(new Event("resize"));
			return { key: l.key, before: [l.r.left, l.r.top, l.r.right, l.r.bottom].map(Math.round) }; })())`));
		await wait(900);
		const u1 = u0 && JSON.parse(await ev(`JSON.stringify((() => { const e = document.querySelector(\`#s3-labels .s3-lbl[data-key="${u0.key}"]\`), b = document.querySelector("#s3-layers .s3-lbox");
			const r = e.getBoundingClientRect(), q = b.getBoundingClientRect(), hit = r.left < q.right && r.right > q.left && r.top < q.bottom && r.bottom > q.top;
			const top = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
			const coveredBefore = ${J7(u0?.before ?? [0, 0, 0, 0])}; const was = coveredBefore[0] < q.right && coveredBefore[2] > q.left && coveredBefore[1] < q.bottom && coveredBefore[3] > q.top;
			// (fix round 2: the leader must be THIS label's: a segment of the leaders path ending at the label, in stage px)
			const st = document.querySelector("#s3-stage").getBoundingClientRect(), d = document.querySelector("#s3-leaders path")?.getAttribute("d") ?? "";
			const ends = [...d.matchAll(/L(-?[0-9.]+) (-?[0-9.]+)/g)].map((m) => [Number(m[1]) + st.left, Number(m[2]) + st.top]);
			const leader = ends.filter(([x, y]) => x >= r.left - 10 && x <= r.right + 10 && y >= r.top - 10 && y <= r.bottom + 10).length;
			return { hid: e.classList.contains("hid"), hit, onTop: Boolean(top && e.contains(top)), was, leader,
				label: [r.left, r.top, r.right, r.bottom].map(Math.round), box: [q.left, q.top, q.right, q.bottom].map(Math.round) }; })())`));
		check("P3 T7 (fix round 1, I4, R9-C): with the Layers box over an urgent guest's label and block (default band), the label is placed outside the box, shown, on top at its centre, with a leader",
			u0 !== null && u1 && u1.was === true && u1.hid === false && u1.hit === false && u1.onTop === true && u1.leader > 0, J7({ u0, u1 }));
		await shot("p3t7-urgent-outside-box");
		await ev(`(document.querySelector("#s3-layers .s3-lbox")?.removeAttribute("style"), window.dispatchEvent(new Event("resize")), true)`); await wait(600);
	}
	{ // (fix round 2, Minors 3 and 4) statsYield is a COUNT (each Layers read displaces one vm-stats tick), CAPPED at 3: ten "try again"
		// presses inside one tick leave at most 3 ticks to give way (never ten, nor a boolean's one)
		await ev(`(() => { for (let i = 0; i < 10; i++) window.__mock.layersRetry(); return true; })()`); await wait(150);
		const y = (await LS()).L?.yield;
		check("P3 T7 (fix round 2, Minors 3 and 4): statsYield counts Layers reads (ten quick 'try again' presses leave 2 or 3 vm-stats ticks to skip, not one) and is capped at 3 (not ten)",
			typeof y === "number" && y >= 2 && y <= 3, J7({ yield: y }));
		await settle(); await wait(30_500); // (the yields are spent by the ticks that follow; the map's figures come back)
	}
	{ // ruling T7-E: the capture-phase listeners live only while a pick is pending: after a pick is cancelled, a fleet row click is the
		// row's own again (it selects that guest); then the selection goes back to the primary
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
		const e0 = await LS();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
		const r = await rowAt([A]); if (r) await click(r.x, r.y); await wait(800);
		const e1 = await LS();
		check("P3 T7 (ruling T7-E): once a pick ends (Compare with… again), the capture listeners are gone: a fleet row click selects that guest as usual, no comparison taken",
			e0.L?.pick === true && e1.L?.pick === false && r !== null && e1.sel?.uuid === r.uuid && e1.L?.pair?.b !== r.uuid, J7({ pick: [e0.L?.pick, e1.L?.pick], row: r?.uuid, sel: e1.sel, pair: e1.L?.pair }));
		await ev(`(window.__mock.select({ uuid: ${J7(A)}, name: ${J7(nameA)} }), true)`); await wait(800);
		// (fix round 2, Important 1) the listeners themselves, counted by the spy: present (one of each) only while a pick is pending,
		// zero after a pick ends by the button, by Esc and by a choice; every pick so far in this section balanced too
		const sp0 = await spy();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(200); const spOn = await spy();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(200); const spBtn = await spy();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), document.querySelector("#s3-stage")?.focus(), true)`); await wait(200); await key("Escape"); await wait(300); const spEsc = await spy();
		const ch = await pickRow([A]); const spPick = await spy();
		const zero = (x) => x && x.pickCapture === 0 && x.pickKeyCapture === 0;
		check("P3 T7 (ruling T7-E, fix round 2 Important 1): the pick's capture-phase listeners (pickCapture, pickKeyCapture) are added when a pick starts and REMOVED when it ends: one of each while pending, none after the button, Esc and a choice (a document listener spy)",
			sp0?.adds > 0 && zero(sp0) && spOn?.pickCapture === 1 && spOn.pickKeyCapture === 1 && zero(spBtn) && zero(spEsc) && ch !== null && zero(spPick), J7({ sp0, spOn, spBtn, spEsc, spPick }));
	}
	// -- closing: Esc (the chain's Layers step) from the map; nothing moved -------------------------------------------------------------
	{
		await ev(`(document.querySelector("#s3-full")?.click(), true)`); await wait(1800);
		const b0 = await LS();
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("Escape"); await wait(800);
		const b1 = await LS();
		check("P3 T7 (R9-F): Esc on the map closes Layers (a step of the one chain); closing moved no guest and not the camera; the plates are gone",
			b0.L?.open === true && b1.L?.open === false && b1.panel?.hidden === true && b1.L.look?.open === false && J7(b0.blocks) === J7(b1.blocks) && J7(b0.camera) === J7(b1.camera) && b1.sel?.uuid === A,
			J7({ open: [b0.L?.open, b1.L?.open], look: b1.L?.look, blocks: J7(b0.blocks) === J7(b1.blocks), cam: J7(b0.camera) === J7(b1.camera), sel: b1.sel }));
	}
	// -- fix round 1, M5: reduced motion switched on DURING the separation ends it at once in its final state ----------------------------
	{
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("y"); await wait(150);
		const m50 = (await LS()).L?.look;
		await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }); await wait(120);
		const m51 = (await LS()).L?.look;
		check("P3 T7 (fix round 1, M5): a reduced-motion switch during the 620 ms separation jumps to the final state (no tween left to play)",
			m50?.animating === true && m51?.k === 1 && m51.animating === false && (m51.lastMs ?? 9999) < 600, J7({ m50, m51 }));
		await key("y"); await wait(300);
		await send("Emulation.setEmulatedMedia", { features: [] }); await wait(300);
	}
	// -- reduced motion: the plates stand in their row at once -------------------------------------------------------------------------
	{
		await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }); await wait(400);
		const playsBefore = (await LS()).L?.look?.plays ?? null; // (no separation is played under reduced motion: the count stays)
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("y"); await wait(120);
		const r1 = await LS();
		check("P3 T7 (P3-4): under reduced motion the plates show their final state at once (no separation played)",
			r1.L?.open === true && r1.L.look?.k === 1 && r1.L.look.animating === false && r1.L.look.lastMs === 0 && r1.L.look.plays === playsBefore, J7({ look: r1.L?.look, playsBefore }));
		await key("y"); await wait(300);
		await send("Emulation.setEmulatedMedia", { features: [] }); await wait(300);
	}
	// -- the colour roles (Task 2 M2, rulings T7-C and T7-G): the comparison colour and every lane colour are each their own, in every theme --
	{
		const ROLE_V = ["--accent", "--warning", "--error", "--live", "--info", "--flow-control"], ROLE_N = ["accent", "warning", "error", "live", "info", "flow-control"];
		const LANE_V = ["--lane-management", "--lane-external", "--lane-private", "--lane-internal", "--lane-sandbox"], NAMES = ["management", "external", "private", "internal", "sandbox"];
		const roles = JSON.parse(await ev(`JSON.stringify((() => { const out = {}; const probe = document.body.appendChild(document.createElement("span")); const was = document.documentElement.dataset.theme;
			for (const t of ["atlas", "dark", "light"]) { document.documentElement.dataset.theme = t; const c = (v) => { probe.style.color = "var(" + v + ")"; return getComputedStyle(probe).color; };
				out[t] = { compare: c("--compare"), lanes: ${J7(LANE_V)}.map(c), roles: ${J7(ROLE_V)}.map(c), text: ["--ink", "--ink-2", "--muted"].map(c) }; }
			document.documentElement.dataset.theme = was; probe.remove(); return out; })())`));
		await wait(400);
		// Every pair measured as CIEDE2000 (threshold 20, rulings T7-C and T7-G): the comparison against every role (info and flow-control
		// included) and every lane; every lane against every role and every other lane. The distances of each lane to the text colours
		// (ink, ink-2, muted) are reported only (the lead: lanes are data colours, not text).
		const deOf = (a, b) => ciede2000(rgbOf(a), rgbOf(b)), r1 = (x) => +x.toFixed(1);
		const per = {}, low = [];
		for (const t of ["atlas", "light", "dark"]) {
			const r = roles[t];
			const cmp = { roles: Object.fromEntries(ROLE_N.map((n, j) => [n, r1(deOf(r.compare, r.roles[j]))])), lanes: Object.fromEntries(NAMES.map((n, i) => [n, r1(deOf(r.compare, r.lanes[i]))])) };
			const lanes = NAMES.map((n, i) => ({ lane: n, roles: Object.fromEntries(ROLE_N.map((m, j) => [m, r1(deOf(r.lanes[i], r.roles[j]))])),
				others: Object.fromEntries(NAMES.filter((m) => m !== n).map((m) => [m, r1(deOf(r.lanes[i], r.lanes[NAMES.indexOf(m)]))])),
				text: Object.fromEntries(["ink", "ink-2", "muted"].map((k, j) => [k, r1(deOf(r.lanes[i], r.text[j]))])) }));
			for (const [k, v] of [...Object.entries(cmp.roles), ...Object.entries(cmp.lanes)]) if (v < 20) low.push(`${t}: compare-${k} ${v}`);
			for (const l of lanes) for (const [k, v] of [...Object.entries(l.roles), ...Object.entries(l.others)]) if (v < 20) low.push(`${t}: ${l.lane}-${k} ${v}`);
			per[t] = { compare: r.compare, cmp, lanes };
		}
		check("P3 T7 (rulings T7-C, T7-G): in Atlas, light and dark the comparison colour is at least ΔE2000 20 from every role colour (accent, warning, error, live, info, flow-control) and every lane, and every lane at least 20 from every role colour and every other lane",
			low.length === 0, low.length ? `under 20: ${low.join("; ")}` : J7(per));
		console.log(`     colour roles (ΔE2000): ${J7(per)}`);
	}
	// -- the WebGL-failure path offers the same table ---------------------------------------------------------------------------------
	{
		await go(`${base}#theme=dark&tab=fleet`, 2500);
		await ev(`(() => { const real = HTMLCanvasElement.prototype.getContext; globalThis.__realGetContext = real; HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return /webgl/i.test(String(kind)) ? null : real.call(this, kind, ...rest); }; return true; })()`);
		const pB = problems.length;
		const A2 = await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].find((t) => t.dataset.vm === "web-01")?.dataset.uuid ?? null`);
		await ev(`(window.__mock.select({ uuid: ${J7(A2)}, name: "web-01" }), true)`);
		await ev(`(document.activeElement?.blur(), true)`); await key("e"); await wait(3000);
		await ev(`(document.querySelector("#s3-layers-btn")?.click(), true)`); await wait(2000);
		const w1 = await LS();
		for (let i = problems.length - 1; i >= pB; i--) if (/WebGL/i.test(problems[i])) problems.splice(i, 1); // (the forced failure's own report)
		check("P3 T7 (R9-F): with WebGL failed the Layers button offers the same readings as the text table (four rows, the selected guest's readings, keyboard targets)",
			(await ev(`!document.querySelector("#s3-stage canvas") && !document.querySelector("#s3-msg").hidden`)) === true && w1.panel?.hidden === false && w1.panel.tableHidden === false && w1.table.length === 4 && w1.table.every((r) => r.uuid === A2 && r.state === "ok")
			&& (await ev(`[...document.querySelectorAll("#s3-layers-table tbody tr")].every((t) => t.tabIndex === 0)`)) === true, J7({ panel: w1.panel, table: w1.table.map((r) => [r.plate, r.state]) }));
		await shot("p3t7-webgl-failed-table");
		await ev(`(HTMLCanvasElement.prototype.getContext = globalThis.__realGetContext, true)`);
	}
	// -- the budget (ruling T6-B): Layers and Compare open, a comparison picked 20 s in: at most 30 requests in ANY sliding 60 s window --
	{
		// (ui-test's budget load: Atlas, the Agent dock, no running host plan: a running plan's job lines are outside the idle budget, T4-b)
		await go(`${base}#theme=atlas&tab=environment&dock=agent&running=0`, 4500);
		const A3 = await uuidOf("web-01");
		await ev(`(window.__mock.select({ uuid: ${J7(A3)}, name: "web-01" }), document.querySelector("#s3-stage")?.focus(), true)`); await key("y"); await wait(1500);
		await ev(`(window.__mock.calls.length = 0, true)`);
		const tw0 = Date.now();
		// (fix round 1, I2) a burst inside one 10 s tick: pick, stop, pick, stop, pick; the pair changes are coalesced into ONE trailing
		// read of the last pair, and each Layers read displaces one vm-stats batch
		await wait(20_000);
		const tb0 = Date.now();
		const Q1 = await pickRow([A3], { settle: false });
		await ev(`(document.querySelector("#s3-layers-uncompare")?.click(), true)`);
		const Q2 = await pickRow([A3, Q1?.uuid], { settle: false });
		await ev(`(document.querySelector("#s3-layers-uncompare")?.click(), true)`);
		const P = await pickRow([A3, Q1?.uuid, Q2?.uuid], { settle: false });
		const burstMs = Date.now() - tb0;
		await wait(Math.max(0, 180_000 - (Date.now() - tw0)));
		const calls = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.map((c) => [c.at, c.path.split("?")[0]]))`));
		const starts = [...Array.from({ length: 481 }, (_, k) => tw0 + k * 250), ...calls.map(([t]) => t).filter((t) => t <= tw0 + 120_000)];
		let mx = 0, at = 0;
		for (const s0 of starts) { const n = calls.filter(([t]) => t >= s0 && t < s0 + 60_000).length; if (n > mx) { mx = n; at = s0 - tw0; } }
		const metrics = calls.filter(([, p]) => p === "/api/view/metrics").length;
		const per = {}; for (const [, p] of calls) per[p] = (per[p] ?? 0) + 1;
		const st = await LS();
		console.log(`     T6-B budget with a pick/stop/pick/stop/pick burst (${burstMs} ms): sliding 60 s maximum ${mx} (from +${Math.round(at / 1000)} s), metrics reads ${metrics}`);
		check("P3 T7 (ruling T6-B, fix round 1 I2): Layers and Compare open on Environment for 180 s with a pick/stop/pick/stop/pick burst inside one 10 s tick 20 s in: at most 30 requests in any sliding 60 s window; the burst is one metrics read of the last pair",
			Q1 && Q2 && P !== null && burstMs < 10_000 && st.L?.pair?.b === P.uuid && mx <= 30 && metrics <= 4 && metrics >= 3, `burst ${burstMs} ms · sliding maximum ${mx} (from +${Math.round(at / 1000)} s) · metrics reads ${metrics} · ${calls.length} calls in 180 s: ${J7(per)}`);
	}
}

// Scale: 60 VMs, frame time.
await go(`${base}#theme=dark&tab=environment&focus=1&vms=60`, 5000);
check("60 VMs: a label per VM", (await ev(`document.querySelectorAll("#s3-labels .s3-lbl.vm").length`)) === 60);
await ev(`(() => { const s = document.querySelector("#s3-stage"); s.dispatchEvent(new PointerEvent("pointermove", { bubbles: true })); return true; })()`);
// Keep the camera moving (keys on the focused stage) so the loop runs at full rate while measuring.
await ev(`document.querySelector("#s3-stage").focus(), true`);
for (let i = 0; i < 12; i++) { await key("ArrowLeft"); await wait(250); }
st = await stats();
console.log(`     60 VMs: ${JSON.stringify(st)}`);
check("60 VMs: frame work under 16 ms", st && st.frameMs < 16, `${st?.frameMs} ms of script per frame, ${st?.fps} fps`);
{ // (Atlas phase 3 Task 5) the same with a focus active: Show connections on the first guest (dims most blocks and lanes)
	await ev(`(document.querySelector("#s3-labels .s3-lbl.vm")?.click(), true)`); await wait(500); await key("Escape"); await wait(300);
	await ev(`document.querySelector("#s3-stage").focus(), true`); await key("o"); await wait(500);
	const on = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.focus ?? null)`));
	for (let i = 0; i < 12; i++) { await key("ArrowLeft"); await wait(250); }
	const sf = await stats();
	console.log(`     60 VMs with Show connections on: ${JSON.stringify(sf)} · focus ${JSON.stringify(on)}`);
	check("P3 T5: 60 VMs with a focus active (Show connections): frame work under 16 ms", on?.active === true && sf && sf.frameMs < 16, `${sf?.frameMs} ms of script per frame, ${sf?.fps} fps`);
	await shot("p3t5-60-vms-connections");
	await key("Escape"); await wait(300);
}
await shot("60-vms");
// Atlas phase 3 Task 2 (R9-D label space): at 60 guests in Top view the label column collides; colliding labels fold into a counted
// group button ("+N") whose list keeps every state word and age, and which Tab reaches. Every guest is shown or in exactly one group.
{
	await ev(`(window.__mock.scenePreset?.("top"), true)`); await wait(1500);
	const fold = JSON.parse(await ev(`JSON.stringify((() => {
		const shown = [...document.querySelectorAll("#s3-labels .s3-lbl.vm:not(.hid)")].map((b) => b.dataset.key);
		const groups = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((g) => !g.hidden).map((g) => ({ text: g.textContent, keys: (g.dataset.keys ?? "").split(" ").filter(Boolean), label: g.getAttribute("aria-label") ?? "", tag: g.tagName }));
		return { shown, groups };
	})())`));
	const inGroups = fold.groups.flatMap((g) => g.keys);
	const all = new Set([...fold.shown, ...inGroups]);
	check("P3 T2: 60 guests at Top: colliding labels fold into counted group buttons (\"+N\" = the number folded)",
		fold.groups.length > 0 && fold.groups.every((g) => g.tag === "BUTTON" && g.text === `+${g.keys.length}`), JSON.stringify(fold.groups.map((g) => [g.text, g.keys.length])));
	check("P3 T2: 60 guests at Top: every guest is shown or folded, none twice", all.size === 60 && inGroups.length + fold.shown.length === 60, JSON.stringify({ shown: fold.shown.length, folded: inGroups.length }));
	{ // (Task 2 fix round 1, R9-C: crowded as it is, no fault guest is folded or hidden)
		const c = await labelCensus();
		console.log(`     label census at Top, 60 guests: ${JSON.stringify(c)}`);
		check("P3 T2 fix 1 (R9-C): 60 guests at Top: no fault guest's label is folded or hidden", c.faults > 0 && c.faultsFolded.length === 0 && c.faultsHidden.length === 0, JSON.stringify(c));
	}
	// The list of the first group: one entry per folded guest, each with its name and its state words (the label's own line 2).
	await ev(`(document.querySelector("#s3-stage .s3-fold:not([hidden])")?.click(), true)`); await wait(400);
	const list = JSON.parse(await ev(`JSON.stringify((() => { const l = document.querySelector("#s3-fold-list"); return l && !l.hidden ? [...l.querySelectorAll("button[data-key]")].map((b) => ({ key: b.dataset.key, text: b.textContent })) : null; })())`));
	const want = JSON.parse(await ev(`JSON.stringify(Object.fromEntries([...document.querySelectorAll("#s3-labels .s3-lbl.vm")].map((b) => [b.dataset.key, b.querySelector(".m")?.textContent ?? ""])))`));
	check("P3 T2: the group's list names each folded guest with every state word and age of its label",
		Array.isArray(list) && list.length === fold.groups[0]?.keys.length && list.every((e) => want[e.key] && e.text.includes(want[e.key])), JSON.stringify((list ?? []).slice(0, 3)));
	{ // (Atlas phase 3 Task 4, the lead's Esc ruling) one ordered chain, innermost first: with the list open behind an open fold list, Esc
		// closes the fold list only; the next Esc closes the list; the camera never moves
		await ev(`(document.querySelector("#s3-list-btn")?.click(), document.querySelector("#s3-fold-list button")?.focus(), true)`); await wait(300);
		const st = () => ev(`JSON.stringify({ fold: !document.querySelector("#s3-fold-list")?.hidden, list: document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null, m: window.__mock.sceneStats?.()?.camera?.matrix ?? null })`).then(JSON.parse);
		const e0 = await st(); await key("Escape"); await wait(300); const e1 = await st(); await key("Escape"); await wait(300); const e2 = await st();
		check("P3 T4: Esc is one chain, innermost first: an open fold list, then the list; the camera never moves",
			e0.fold === true && e0.list === true && e1.fold === false && e1.list === true && e2.fold === false && e2.list === false && JSON.stringify(e0.m) === JSON.stringify(e2.m) && Array.isArray(e0.m), JSON.stringify({ e0: { ...e0, m: !!e0.m }, e1: { fold: e1.fold, list: e1.list }, e2: { fold: e2.fold, list: e2.list, same: JSON.stringify(e0.m) === JSON.stringify(e2.m) } }));
		if (e2.list || e2.fold) { await ev(`(document.querySelector("#s3-fold-list") && (document.querySelector("#s3-fold-list").hidden = true), document.querySelector("#s3-list") && !document.querySelector("#s3-list").hidden && document.querySelector("#s3-list-btn")?.click(), true)`); await wait(200); }
	}
	// Tab from the stage reaches a group button (bounded walk).
	await ev(`document.querySelector("#s3-stage").focus(), true`);
	let reached = false;
	for (let i = 0; i < 90 && !reached; i++) { await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", windowsVirtualKeyCode: 9 }); await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", windowsVirtualKeyCode: 9 }); reached = await ev(`!!document.activeElement?.classList?.contains("s3-fold")`); }
	check("P3 T2: Tab reaches a fold group's button", reached);
	await shot("p3t2-60-top");
}
// Atlas phase 3 Task 1 (P3-6): the add-ons in the mock-up. The single file inlines them and loads them through blob: URLs whose
// "three" import is the SAME blob URL __vmhLoadThree imported (one THREE instance); a folder build imports the copied tree.
// PROBE builds what later tasks use (RoomEnvironment through PMREMGenerator.fromScene, a composer, a render pass and the bloom pass)
// on its own small canvas and says whether every instanceof inside three.js held.
const PROBE = `((T, A) => { const c = document.createElement("canvas"); c.width = c.height = 16; const r = new T.WebGLRenderer({ canvas: c });
	try { const room = new A.RoomEnvironment(), pm = new T.PMREMGenerator(r), rt = pm.fromScene(room, 0.04);
		const comp = new A.EffectComposer(r), rp = new A.RenderPass(room, new T.PerspectiveCamera()), bloom = new A.UnrealBloomPass(new T.Vector2(16, 16), 1, 0.4, 0.85);
		const out = { scene: room instanceof T.Scene, texture: rt.texture instanceof T.Texture, target: rt.isWebGLRenderTarget === true, composer: comp.renderTarget1 instanceof T.WebGLRenderTarget,
			passes: typeof rp.render === "function" && typeof bloom.render === "function" };
		rt.dispose(); pm.dispose(); comp.dispose(); bloom.dispose(); return out; }
	finally { r.dispose(); r.forceContextLoss(); } })`;
try {
	const mockAddons = JSON.parse(await ev(`(async () => { const dir = ${JSON.stringify("vendor/r185a")};
		const T = globalThis.__vmhLoadThree ? await globalThis.__vmhLoadThree() : await import("./" + dir + "/three.module.min.js");
		const files = ["environments/RoomEnvironment.js", "postprocessing/EffectComposer.js", "postprocessing/RenderPass.js", "postprocessing/UnrealBloomPass.js"];
		const A = Object.assign({}, ...(globalThis.__vmhLoadAddons ? await globalThis.__vmhLoadAddons(files) : await Promise.all(files.map((f) => import("./" + dir + "/addons/" + f)))));
		return JSON.stringify({ how: globalThis.__vmhLoadAddons ? "blob" : "folder", ...${PROBE}(T, A) }); })()`));
	check("mock-up (P3 Task 1): the add-ons load and share the scene's THREE (RoomEnvironment through PMREMGenerator.fromScene, composer, bloom pass)",
		Object.entries(mockAddons).every(([k, v]) => k === "how" || v === true), JSON.stringify(mockAddons));
} catch (e) { check("mock-up (P3 Task 1): the add-ons load and share the scene's THREE (RoomEnvironment through PMREMGenerator.fromScene, composer, bloom pass)", false, String(e.message).slice(0, 300)); }
check("mock-up: no exceptions or console errors", problems.length === 0, problems.join(" | "));

// ==== part 2: the real modules under the production CSP ===============================================================
problems.length = 0; requests.length = 0;
// The dev server listens on an ephemeral loopback port (port 0) unless SCENE3D_SERVE_PORT names one, so two runs (two worktrees, two
// shards) never meet on a fixed port; its ready line names the port it got.
const server = spawn(process.execPath, [join(DEV, "serve-dev.mjs"), process.env.SCENE3D_SERVE_PORT ?? "0"], { stdio: ["ignore", "pipe", "inherit"] });
const SERVED = await new Promise((res, rej) => {
	let buf = "";
	server.stdout.on("data", (d) => { buf += d; const m = buf.match(/dev console on (http:\/\/127\.0\.0\.1:\d+)/); if (m) res(m[1]); });
	server.once("exit", (c) => rej(new Error(`serve-dev exited (${c}) before it was ready`)));
});
// The stored view is set on a page of the same origin that is not the console (login.html), so no console load has asked for
// three.js before the checks (Environment, the default view, would).
// (Atlas phase 3 Task 1: any versioned folder, r185a included, so the "not requested" checks cannot go vacuous when THREE_DIR moves;
// the add-ons have their own filter.)
const three = () => requests.filter((u) => /\/vendor\/r\d+[a-z]?\/three\./.test(u));
const addonReqs = () => requests.filter((u) => /\/vendor\/r\d+[a-z]?\/addons\//.test(u));
let addonsSeen = [];
await go(`${SERVED}/login.html`, 1500);
await ev(`(localStorage.setItem("vmh-tab", "fleet"), localStorage.removeItem("vmh-env-band"), true)`);
requests.length = 0; await go(`${SERVED}/`, 3000);
for (const k of ["n", "h", "b", "w", "f"]) { await key(k); await wait(500); }
check("served: three.js is not requested on Fleet (or Network, Host, Backups, Watch)", three().length === 0, three().join(","));
addonsSeen.push(...addonReqs());
// A collapsed scene band: Environment shows the fleet and never asks for three.js until V brings the band back.
await go(`${SERVED}/login.html`, 1500);
await ev(`(localStorage.setItem("vmh-tab", "environment"), localStorage.setItem("vmh-env-band", JSON.stringify("collapsed")), true)`);
requests.length = 0; await go(`${SERVED}/`, 3500);
check("served: three.js is not requested on Environment while the scene band is collapsed", three().length === 0 && (await ev(`document.body.dataset.tab + "/" + document.body.dataset.band`)) === "environment/collapsed" && (await ev(`document.querySelectorAll("#fleet-body tr.vrow").length`)) === 29,
	`${three().join(",")} · ${await ev(`document.body.dataset.tab + "/" + document.body.dataset.band`)}`);
addonsSeen.push(...addonReqs());
await key("v"); await wait(4000);
check("served: opening the scene on Environment loads three.js from the versioned /vendor/r185a/ (Atlas P3 Task 1)", requests.some((u) => /\/vendor\/r185a\/three\.module\.min\.js$/.test(u)) && requests.some((u) => /\/vendor\/r185a\/three\.core\.min\.js$/.test(u)), three().join(","));
check("served: the scene draws", (await ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden && document.querySelectorAll(".s3-lbl.vm").length === 29`)) === true);
// Atlas phase 3 Task 1: nothing asks for an add-on on another view, with the band collapsed, or (until a later task draws with
// them) by drawing the scene; then the page's own loadAddons(THREE_DIR) loads them under the production CSP with no report, and
// they share the scene's THREE (RoomEnvironment through PMREMGenerator.fromScene).
check("served (P3 Task 1): no add-on is requested on another view or with the band collapsed (nor by drawing today's scene)", addonsSeen.length === 0 && addonReqs().length === 0, [...addonsSeen, ...addonReqs()].join(","));
{
	const before = problems.length;
	let got = null;
	try {
		got = JSON.parse(await ev(`(async () => { const s = await import("/scene3d.js"), m = await import("/scene3d-addons.js"); const A = await m.loadAddons(s.THREE_DIR);
			const T = await import("/" + s.THREE_DIR + "/three.module.min.js");
			return JSON.stringify({ dir: s.THREE_DIR, keys: Object.keys(A).sort().join(","), ...${PROBE}(T, A) }); })()`));
	} catch (e) { got = { error: String(e.message).slice(0, 300) }; }
	await wait(600);
	const fresh = problems.slice(before);
	const want = ["environments/RoomEnvironment", "postprocessing/EffectComposer", "postprocessing/RenderPass", "postprocessing/UnrealBloomPass", "postprocessing/ShaderPass", "postprocessing/Pass", "postprocessing/MaskPass", "shaders/CopyShader", "shaders/LuminosityHighPassShader"];
	check("served (P3 Task 1): add-ons load under the production CSP with no CSP report (loadAddons(THREE_DIR): the 9 files from /vendor/r185a/addons/, nothing else)",
		got && !got.error && got.dir === "vendor/r185a" && got.keys === "EffectComposer,RenderPass,RoomEnvironment,UnrealBloomPass" && fresh.length === 0
		&& want.every((f) => addonReqs().some((u) => u.endsWith(`/vendor/r185a/addons/${f}.js`))) && addonReqs().every((u) => want.some((f) => u.endsWith(`/vendor/r185a/addons/${f}.js`))),
		`${JSON.stringify(got)} · ${addonReqs().map((u) => u.replace(/^.*\/addons\//, "")).join(",")} · ${fresh.join(" | ")}`);
	check("served (P3 Task 1): one THREE instance: addons.RoomEnvironment builds a scene that PMREMGenerator.fromScene accepts (composer and bloom pass too)",
		!!got && !got.error && ["scene", "texture", "target", "composer", "passes"].every((k) => got[k] === true), JSON.stringify(got));
}
await shot("served-csp");
check("served under the production CSP: no exceptions, console errors or CSP reports", problems.length === 0, problems.join(" | "));
await ev(`(document.body.setAttribute("style", "outline: 1px solid red"), true)`); await wait(400);
check("the CSP check is live (a planted inline style is reported)", problems.some((x) => /Content Security Policy|style-src/i.test(x)));

server.kill(); folderServer?.close(); ws.close(); chrome.kill(); await wait(300); rmSync(udd, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
