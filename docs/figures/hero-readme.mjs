// hero-readme.mjs: builds the hero banner at the top of README.md (docs/images/readme-hero.png), in the style of the
// management console's phase 9 fleet and 3D views.
//
// How it works (no hand-drawn picture: the banner shows the REAL console code):
//   1. builds the console's single-file mock-up (agent/web-dev/build-mockup.mjs: the real web/ modules with placeholder
//      fixtures: 29 VMs named web-01, db-01 …, RFC 5737 addresses only), into a temporary folder;
//   2. opens it in headless Chrome over the DevTools protocol (the same minimal client as web-dev/scene3d-test.mjs),
//      on the 3D tab in focus mode, with the console's chrome (top bar, rail, tabs, legend, captions) hidden by a style
//      injected before the page starts, so the 3D stage fills the window; waits for the scene to draw and captures it;
//   3. lays the banner out around that capture in a page that uses the console's own Intersect tokens and fleet-table
//      classes (web/intersect/*.css, web/app.css): wordmark and tagline on the left, a compliance strip, a few fleet rows,
//      the scene on the right fading into the canvas; captures it at 2x into docs/images/readme-hero.png.
//
// Run from the repository root:  node docs/figures/hero-readme.mjs [--gpu]
//   --gpu  draw WebGL on the Mac's GPU (Metal) instead of SwiftShader (sharper, and what the console really uses).
// Needs Google Chrome (CHROME=<path> to override). Changes nothing outside the temporary folder and the one PNG.
// The PNG is an image: the pre-commit hook refuses it until the OWNER adds its SHA-256 to .githooks/reviewed-images.txt.
// No address, VM name of the site or secret can appear: every value comes from the dev fixtures or from this file.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = process.cwd();
const AGENT = join(ROOT, "projects/management-agent/agent");
const OUT = join(ROOT, "docs/images/readme-hero.png");
const GPU = process.argv.includes("--gpu");
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!existsSync(join(AGENT, "web-dev/build-mockup.mjs"))) throw new Error("run from the repository root");

// Banner geometry in CSS pixels; captured at 2x (3200 x 1120), which GitHub scales down to the README's width.
const W = 1600, H = 560, SCALE = 2;
// The 3D capture: a wide window so the scene's own framing leaves room; the banner crops it with object-position.
const SW = 1500, SH = 900;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = mkdtempSync(join(tmpdir(), "hero-readme-"));

// ---- 1. the mock-up ---------------------------------------------------------------------------------------------
const mock = join(tmp, "mockup.html");
execFileSync("node", [join(AGENT, "web-dev/build-mockup.mjs"), mock], { stdio: "ignore" });

// ---- a minimal DevTools-protocol client --------------------------------------------------------------------------
const udd = join(tmp, "chrome");
const flags = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${udd}`, `--window-size=${SW},${SH}`, "--hide-scrollbars",
	...(GPU ? ["--enable-gpu", "--use-angle=metal", "--ignore-gpu-blocklist"] : ["--enable-unsafe-swiftshader"]), "about:blank"];
const chrome = spawn(CHROME, flags, { stdio: "ignore" });
let port = null;
for (let i = 0; i < 100 && !port; i++) { await wait(100); const f = join(udd, "DevToolsActivePort"); if (existsSync(f)) port = Number(readFileSync(f, "utf8").split("\n")[0]); }
if (!port) throw new Error("Chrome did not start");
const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 0; const pending = new Map();
ws.addEventListener("message", (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } });
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
// Callbacks return only small values (a large return value can hang page.evaluate-style calls).
const ev = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
const capture = async (file, w, h) => {
	const r = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: w, height: h, scale: 1 }, captureBeyondViewport: false });
	writeFileSync(file, Buffer.from(r.result.data, "base64"));
};
await send("Page.enable"); await send("Runtime.enable");

try {
	// ---- 2. the 3D scene, chrome hidden ----------------------------------------------------------------------------
	await send("Emulation.setDeviceMetricsOverride", { width: SW, height: SH, deviceScaleFactor: SCALE, mobile: false });
	// Injected at document start, so the stage has its final size before the scene frames itself (the camera is set once
	// on the first draw and never moved after). Hides everything but the stage, and the legend, captions and labels'
	// change list; the component labels stay (they are the console's look).
	const hide = `
		.top, .side, .chat, .tabs, .panel-handle, .s3-bar, .s3-legend, .s3-changes, .s3-caption, .s3-tip, .s3-card { display: none !important; }
		body.console { grid-template-columns: 1fr !important; grid-template-rows: 1fr !important; }
		.panel { grid-column: 1 / -1 !important; grid-row: 1 / -1 !important; border: 0 !important; grid-template-rows: 1fr !important; }
		.panel > .tab-body { grid-row: 1 !important; padding: 0 !important; }`;
	await send("Page.addScriptToEvaluateOnNewDocument", { source: `document.addEventListener("DOMContentLoaded", () => { const s = document.createElement("style"); s.textContent = ${JSON.stringify(hide)}; document.head.append(s); });` });
	await send("Page.navigate", { url: `file://${mock}?hero=1#theme=dark&tab=3d&focus=1` });
	await wait(GPU ? 6000 : 9000);
	const drawn = await ev(`(document.querySelector("#s3-stage")?.dataset.stats ?? "") .length > 0`);
	if (!drawn) console.warn("warning: the 3D stage reported no stats; the capture may be empty");
	const scene = join(tmp, "scene.png");
	await capture(scene, SW, SH);

	// ---- 3. the banner -------------------------------------------------------------------------------------------
	const web = join(AGENT, "web");
	const css = ["intersect/colors.css", "intersect/typography.css", "intersect/spacing.css", "intersect/base.css", "intersect/components.css", "app.css"]
		.map((f) => `<link rel="stylesheet" href="file://${join(web, f)}">`).join("");
	// Fleet rows: placeholder VMs (the same names as the dev fixtures), each with the markers the fleet tab shows.
	const rows = [
		["running", "web-01", "Rocky 10.3", "192.0.2.21", "2·4", "12 d", ["mk", "ok"], ""],
		["running", "db-01", "RHEL 9.8", "198.51.100.31", "4·16", "31 d", ["mk warn", "24 security"], ["mk warn", "reboot"]],
		["running", "build-arch-01", "Arch", "192.0.2.41", "8·16", "2 d", ["mk", "3"], ""],
		["running", "win-app-01", "Windows 2019", "203.0.113.14", "4·8", "9 d", ["mk", "ok"], ["mk bad", "1 unit"]],
		["halted", "sbx-alpha-02", "Rocky 10.3", "—", "1·2", "—", ["mk dim", "skipped"], ""],
	];
	const row = ([state, name, os, ip, res, up, patch, units]) => `<tr class="vrow${state === "running" ? "" : " off"}">
		<td data-col="state"><span class="pstate ${state}"></span></td><td data-col="name">${name}</td><td>${os}</td><td class="num">${ip}</td>
		<td class="num">${res}</td><td class="num">${up}</td><td><span class="${patch[0]}">${patch[1]}</span></td><td>${units ? `<span class="${units[0]}">${units[1]}</span>` : ""}</td></tr>`;
	const counter = (v, l, cls = "") => `<div class="ctr ${cls}"><span class="v">${v}</span><span class="l">${l}</span></div>`;
	const banner = `<!doctype html><html lang="en-GB" data-theme="dark" data-density="compact"><head><meta charset="utf-8">
<style>
@font-face { font-family: "Instrument Sans"; src: url("file://${join(web, "fonts/InstrumentSans-var.ttf")}") format("truetype"); font-weight: 400 700; }
@font-face { font-family: "JetBrains Mono"; src: url("file://${join(web, "fonts/JetBrainsMono-var.ttf")}") format("truetype"); font-weight: 300 800; }
:root { --font-sans: "Instrument Sans", "Helvetica Neue", Arial, sans-serif; --font-mono: "JetBrains Mono", ui-monospace, Menlo, monospace; } /* fonts.css is not linked (it loads the files by the server path) */
</style>${css}
<style>
  html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: var(--canvas); }
  .hero { position: relative; width: ${W}px; height: ${H}px; }
  /* the scene: right-hand ~62 %, fading into the canvas towards the text and at the bottom */
  .scene { position: absolute; right: -40px; top: -40px; width: 1060px; height: ${H + 80}px; object-fit: cover; object-position: 58% 40%;
    -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 26%), linear-gradient(0deg, transparent 0, #000 16%); -webkit-mask-composite: source-in; }
  .copy { position: absolute; left: 64px; top: 58px; width: 640px; display: grid; gap: 18px; }
  .kicker { color: var(--muted); }
  .word { font-size: 76px; line-height: .95; letter-spacing: -0.045em; font-weight: 400; color: var(--ink); }
  .word .dot { color: var(--accent); }
  .lede { font-size: 19px; line-height: 1.4; color: var(--ink-2); max-width: 34ch; }
  .chips { display: flex; gap: 8px; flex-wrap: wrap; }
  .strip { display: flex; border-bottom: var(--rule); width: max-content; margin-top: 4px; }
  .card { position: absolute; left: 64px; bottom: 38px; width: 700px; background: color-mix(in srgb, var(--canvas) 88%, transparent); border-top: var(--rule); }
  .card .fleet-table td { height: 26px; }
  .card .fleet-table td[data-col="name"] { color: var(--ink); font-weight: 500; }
  .rule-accent { position: absolute; left: 64px; top: 40px; width: 40px; height: 2px; background: var(--accent); }
</style></head><body>
<div class="hero">
  <img class="scene" src="file://${scene}" alt="">
  <div class="rule-accent"></div>
  <div class="copy">
    <span class="label kicker">| xcp-ng 8.3 · xen orchestra · local llm · touch id approvals</span>
    <div class="word">xcp-ng-manager<span class="dot">.</span></div>
    <div class="lede">A home-lab virtualisation host, and the always-on AI agent that runs it.</div>
    <div class="strip">${counter(3, "security updates", "warn")}${counter(1, "reboot pending", "warn")}${counter(1, "watched unit down", "bad")}${counter(0, "unreachable")}</div>
  </div>
  <div class="card">
    <table class="fleet-table"><thead><tr><th></th><th>name</th><th>os</th><th>ip</th><th>cpu·gib</th><th>up</th><th>patch</th><th>units</th></tr></thead>
    <tbody>${rows.map(row).join("")}</tbody></table>
  </div>
</div></body></html>`;
	const page = join(tmp, "banner.html");
	writeFileSync(page, banner);
	await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: SCALE, mobile: false });
	await send("Page.navigate", { url: `file://${page}` });
	await wait(1500);
	await capture(OUT, W, H);
	console.log(`wrote ${OUT} (${W * SCALE} x ${H * SCALE}); 3D drawn on ${GPU ? "the GPU" : "SwiftShader"}`);
} finally {
	ws.close(); chrome.kill();
	await wait(300);
	rmSync(tmp, { recursive: true, force: true });
}
