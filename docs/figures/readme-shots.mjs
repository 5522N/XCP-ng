// readme-shots.mjs: captures the console screenshots used in README.md ("The agent console" and the image under the
// introduction), alternating dark and light, from the REAL phase 9 console code running on placeholder data.
//
// Why not the live console: it shows the site's real VM names and addresses, which must never enter git (owner's
// rule, enforced by .githooks/pre-commit). The mock-up runs the same web/ modules on the dev fixtures (29 VMs named
// web-01, db-01 …, RFC 5737 addresses only), so every pixel is the real interface with nothing of the site in it.
//
// Run from the repository root:  node docs/figures/readme-shots.mjs [--gpu]
//   --gpu  draw the 3D tab on the Mac's GPU (Metal) instead of SwiftShader.
// Writes docs/images/console-*.png (2880 x 1800: 1440 x 900 at 2x). Each new or changed PNG is refused by the
// pre-commit hook until the OWNER adds its SHA-256 to .githooks/reviewed-images.txt; the script prints the lines.
// Views are set up with the mock-up's URL hash (web-dev/mock-shim.js: theme, tab, vm, itab, focus, group, issue),
// plus a click on a 3D label for the unfurled card. Needs Google Chrome (CHROME=<path> to override).
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const AGENT = join(ROOT, "projects/management-agent/agent");
const GPU = process.argv.includes("--gpu");
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!existsSync(join(AGENT, "web-dev/build-mockup.mjs"))) throw new Error("run from the repository root");
const W = 1440, H = 900, SCALE = 2;

// The dev fixtures deliberately carry markup-injection probes in guest-like text (`<img src=x onerror=…>`,
// `<b>planted</b>`): ui-test.mjs proves they render as plain text. They are right for the tests and wrong in a
// published picture, so every shot strips the probe strings from the page's TEXT NODES just before capture.
// Only text is edited (no markup, no layout change); the fixtures themselves stay as they are.
const STRIP_PROBES = `(() => { const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n = 0;
	for (let t = w.nextNode(); t; t = w.nextNode()) { const v = t.nodeValue.replace(/\\s*<img [^>]*>/g, "").replace(/<\\/?b>/g, "");
		if (v !== t.nodeValue) { t.nodeValue = v; n++; } } return n; })()`;

// The shots, in README order. `after` runs in the page once it has settled (small return values only).
const SHOTS = [
	{ file: "console-dark-fleet-chat.png", hash: "theme=dark&tab=fleet", settle: 3500,
		alt: "Dark theme: a conversation beside the fleet table" },
	{ file: "console-light-fleet.png", hash: "theme=light&tab=fleet&focus=1&group=network", settle: 3500,
		alt: "Light theme: the fleet table in focus mode, grouped by network, with the compliance counters" },
	{ file: "console-dark-patch.png", hash: "theme=dark&tab=fleet&focus=1&vm=mail-01&itab=patch", settle: 4000,
		alt: "Dark theme: the inspector's patch tab for one VM" },
	{ file: "console-dark-3d.png", hash: "theme=dark&tab=3d&focus=1", settle: GPU ? 6000 : 9000,
		alt: "Dark theme: the 3D environment view in focus mode, with its legend" },
	{ file: "console-light-3d-card.png", hash: "theme=light&tab=3d&focus=1", settle: GPU ? 6000 : 9000,
		// Close the legend and unfurl one VM's card (a label is a button with a data-key "vm:<uuid>").
		after: `(() => { const b = document.querySelector("#s3-legend-btn"); if (b && b.getAttribute("aria-pressed") === "true") b.click();
			const l = [...document.querySelectorAll(".s3-lbl[data-key^='vm:']")].find((x) => /mail-01/.test(x.textContent)) ?? document.querySelector(".s3-lbl[data-key^='vm:']");
			l?.click(); return Boolean(l); })()`, afterSettle: 1500,
		alt: "Light theme: the 3D view with one VM's status card unfurled" },
	{ file: "console-light-processes.png", hash: "theme=light&tab=fleet&focus=1&vm=web-03&itab=processes", settle: 4000,
		alt: "Light theme: the inspector's processes tab, with watched units, failed units and top processes" },
	{ file: "console-dark-watch.png", hash: "theme=dark&tab=watch&focus=1", settle: 3500,
		alt: "Dark theme: the standing duties, including the inventory duty, and the report feed" },
	// Added 2026-12-13 for the views built since phase 12 (used by docs/management-agent.html's console gallery):
	// the host view (hardware panel, firmware and BIOS cards, sparklines), the daily digest, the audit trail and a
	// VM's outage history. Same mock-up data; the trends draw from the fixtures' metric series.
	{ file: "console-dark-host.png", hash: "theme=dark&tab=host&focus=1", settle: 4500,
		alt: "Dark theme: the host view with the hardware panel, firmware and BIOS cards and temperature sparklines" },
	{ file: "console-light-digest.png", hash: "theme=light&tab=digest&focus=1", settle: 4000,
		alt: "Light theme: the daily digest with capacity, runway and the decisions due" },
	{ file: "console-dark-audit.png", hash: "theme=dark&tab=audit&focus=1", settle: 4000,
		alt: "Dark theme: the audit trail of finished plans with its verification result" },
	{ file: "console-light-history.png", hash: "theme=light&tab=fleet&focus=1&vm=db-01&itab=history", settle: 4500,
		alt: "Light theme: the inspector's history tab for one VM, with its outages and availability" },
];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = mkdtempSync(join(tmpdir(), "readme-shots-"));
const mock = join(tmp, "mockup.html");
execFileSync("node", [join(AGENT, "web-dev/build-mockup.mjs"), mock], { stdio: "ignore" });

// ---- a minimal DevTools-protocol client (as in web-dev/scene3d-test.mjs) ------------------------------------------
const udd = join(tmp, "chrome");
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${udd}`, `--window-size=${W},${H}`, "--hide-scrollbars",
	...(GPU ? ["--enable-gpu", "--use-angle=metal", "--ignore-gpu-blocklist"] : ["--enable-unsafe-swiftshader"]), "about:blank"], { stdio: "ignore" });
let port = null;
for (let i = 0; i < 100 && !port; i++) { await wait(100); const f = join(udd, "DevToolsActivePort"); if (existsSync(f)) port = Number(readFileSync(f, "utf8").split("\n")[0]); }
if (!port) throw new Error("Chrome did not start");
const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 0; const pending = new Map();
ws.addEventListener("message", (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } });
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Page.enable"); await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: SCALE, mobile: false });

const lines = [];
try {
	let n = 0;
	for (const s of SHOTS) {
		// A query string that changes every time forces a real load (a hash-only change would not reload the page), and a
		// fresh profile state per shot comes from the hash, which the mock-up writes to localStorage before it starts.
		await send("Page.navigate", { url: `file://${mock}?shot=${++n}#${s.hash}` });
		await wait(s.settle);
		if (s.after) { const ok = await ev(s.after); if (!ok) console.warn(`warning: ${s.file}: the scripted step found nothing`); await wait(s.afterSettle ?? 1000); }
		// Every shot: strip the fixtures' injection probes from the visible text (see STRIP_PROBES), then let it repaint.
		const stripped = await ev(STRIP_PROBES); if (stripped) await wait(300);
		const r = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: W, height: H, scale: 1 } });
		const buf = Buffer.from(r.result.data, "base64");
		const out = join(ROOT, "docs/images", s.file);
		writeFileSync(out, buf);
		lines.push(`${createHash("sha256").update(buf).digest("hex")}  docs/images/${s.file}  owner`);
		console.log(`wrote docs/images/${s.file}`);
	}
} finally {
	ws.close(); chrome.kill(); await wait(300);
	rmSync(tmp, { recursive: true, force: true });
}
console.log("\nFor .githooks/reviewed-images.txt, once the owner has looked at each image:\n" + lines.join("\n"));
