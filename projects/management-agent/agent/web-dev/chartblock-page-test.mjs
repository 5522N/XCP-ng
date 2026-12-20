// chartblock-page-test.mjs: DEV ONLY. Browser test of the chart blocks (Atlas phase 2, Task 14) in headless Chrome over the
// DevTools protocol, against the REAL modules (web/core.js, metrics.js, chartblock.js) served under the production CSP.
//
//   node projects/management-agent/agent/web-dev/chartblock-page-test.mjs [port]     (default: an ephemeral port)
//
// It starts its own loopback server: web/ as the agent serves it, plus the dev harness (chartblock-harness.html/.js/.css,
// chart-fixtures.js) from web-dev/ (the chart block CSS is web/shell.css's since Atlas Task 3, app.css's before), and /api answered IN PROCESS by mock-api.js's mockApi, so the test
// reads mock-api's metricsLog (every metrics query the page made) directly. The harness stands in for richtext.js and chat.js
// (built in parallel): the "model text claiming the console's provenance" check here only proves that a paragraph never gets the
// frame; the same check through richtext belongs to the integration ui-test.
// Every check prints PASS/FAIL; the exit code is the number of failures. Chrome runs with its own scratch profile.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, statSync, rmSync } from "node:fs";
import { join, dirname, normalize, extname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { mockApi, metricsLog, metricsVariant } from "./mock-api.js";
import { brokerSeries, samplesOf } from "./chart-broker-shape.mjs";

// Fix round 1 (review I1): the data reads are answered SHAPED AS THE BROKER ANSWERS (one null per gap run, nothing before the
// first or after the last reading; chart-broker-shape.mjs). mockApi still answers the route (it logs the query in metricsLog,
// gives the labels and the error/empty variants); its evenly spaced series are replaced. The store holds 4 days of every series
// (so the fixtures' absolute window of 2026-12-14 is inside it when the test runs within a few days of writing; the page check
// below that needs exact coverage uses a window relative to now), except the series named in ON.
const ON = new Map();
const storeOf = (name, now) => ON.get(name) ?? [[now - 4 * 86400e3, now]];

const DEV = dirname(fileURLToPath(import.meta.url));
const WEB = join(DEV, "../web");
// An ephemeral loopback port unless argv[2] names one (two runs never meet on a fixed port); PORT is the port really used.
const PORT_WANTED = Number(process.argv[2] ?? 0);
let PORT = PORT_WANTED;
if (PORT_WANTED === 8470) throw new Error("8470 is the real console's port");
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };

// ---- the server: production headers read from ui.ts (as serve-dev.mjs does) -------------------------------------------------
const lit = readFileSync(join(DEV, "../src/ui.ts"), "utf8").match(/const SECURITY_HEADERS = (\{[\s\S]*?\});/)?.[1];
if (!lit) throw new Error("SECURITY_HEADERS not found in src/ui.ts");
const SECURITY_HEADERS = Function(`"use strict"; return (${lit});`)(); // a literal of string pairs from our own source
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".ttf": "font/ttf" };
const DEV_FILES = new Set(["chartblock-harness.js", "chartblock-harness.css", "chart-fixtures.js"]); // the chart block CSS is in web/shell.css since Atlas Task 3
const server = createServer(async (req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
	const p = url.pathname;
	if (p.startsWith("/api/")) {
		const r = await mockApi(p + url.search, { method: req.method });
		if (p === "/api/view/metrics" && url.searchParams.get("series") && r.status === 200 && Array.isArray(r.body?.series)) {
			const now = Date.now(), from = Date.parse(url.searchParams.get("from")), to = Date.parse(url.searchParams.get("to")), pts = Number(url.searchParams.get("points"));
			const names = [...new Set(r.body.series.map((sr) => sr.name))];
			r.body.series = names.map((n) => brokerSeries(n, samplesOf(n, storeOf(n, now)), from, to, pts, now));
		}
		res.writeHead(r.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
		res.end(JSON.stringify(r.body));
		return;
	}
	const rel = p === "/" ? "chartblock-harness.html" : normalize(p.slice(1));
	const base = rel === "chartblock-harness.html" || DEV_FILES.has(rel) ? DEV : WEB;
	const file = join(base, rel);
	if (rel.startsWith("..") || !file.startsWith(base) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404, SECURITY_HEADERS); res.end("not found"); return; }
	res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store", ...SECURITY_HEADERS });
	res.end(readFileSync(file));
});
await new Promise((r, j) => { server.once("error", j); server.listen(PORT_WANTED, "127.0.0.1", r); });
PORT = server.address().port;

// ---- a minimal CDP client (as ui-test.mjs) --------------------------------------------------------------------------------
// The Chrome profile is a fresh folder per run: under T14_SCRATCH when set (a builder's scratch area), else the system's temporary
// folder (final review E3, TST-8: no tracked default names one session's scratch path or one account's uid).
const SCRATCH = process.env.T14_SCRATCH ?? tmpdir();
mkdirSync(SCRATCH, { recursive: true });
const udd = mkdtempSync(join(SCRATCH, "t14-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${udd}`, "--window-size=1200,800", "about:blank"], { stdio: "ignore" });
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
	if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") problems.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`.slice(0, 300));
	if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error" && !/favicon/.test(msg.params.entry.url ?? "")) problems.push(`log: ${msg.params.entry.text}`.slice(0, 300));
});
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${r.result.exceptionDetails.exception?.description}`); return r.result?.result?.value; };
/** Wait (at most `ms`) until the expression is truthy; returns its last value. */
async function until(expression, ms = 4000) { let v; for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(80)) { v = await ev(expression); if (v) return v; } return v; }
await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
// A zone that is never UTC (+05:30 all year): the caption says UTC, so the chart's axis must too, whatever the browser's zone.
await send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Kolkata" });

const dataReads = () => metricsLog.filter((q) => q.includes("series="));
const listReads = () => metricsLog.filter((q) => q.includes("list=1"));
const blocks = (where) => `[...document.querySelectorAll("#${where} figure.chartblock")]`;
/** Scroll each element matched by `sel` into view in turn (one at a time, so each is seen by the observer). */
const scrollEach = async (sel) => { const n = await ev(`document.querySelectorAll(${JSON.stringify(sel)}).length`); for (let i = 0; i < n; i++) { await ev(`document.querySelectorAll(${JSON.stringify(sel)})[${i}].scrollIntoView({ block: "center" }), true`); await wait(350); } };

try {
	await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
	await until(`!!window.__t14`);
	await wait(600);

	// ---- lazy: the seven are 3000 px below; nothing of theirs is read at load --------------------------------------------
	check("chart: the page built every block (3 in the top view, 7 in the second)", (await ev(`document.querySelectorAll("figure.chartblock, .chartblock-fallback").length`)) === 10, String(await ev(`document.querySelectorAll("figure.chartblock, .chartblock-fallback").length`)));
	const sevenAtLoad = dataReads().filter((q) => /hw\.cpu1|hw\.pcizone|mem_used_mib/.test(q));
	check("chart: nothing is fetched until the block scrolls into view", sevenAtLoad.length === 0 && (await ev(`${blocks("seven")}.length === 7 && ${blocks("seven")}.every((f) => f.dataset.chart === "waiting" || f.dataset.chart === "capped")`)), `seven-block reads at load: ${sevenAtLoad.length}`);

	// ---- the top view: absolute, relative, unknown, the claim -------------------------------------------------------------
	await scrollEach("#top figure.chartblock");
	await until(`${blocks("top")}.filter((f) => f.dataset.chart === "drawn").length >= 2`);
	const absQ = dataReads().find((q) => q.includes("2026-12-14T12%3A00%3A00.000Z"));
	const absState = await ev(`(() => { const f = ${blocks("top")}.find((x) => /2026\\.12\\.14 12:00–18:00 UTC/.test(x.querySelector(".chartblock-caption")?.textContent ?? "")); return f ? { state: f.dataset.chart, svg: !!f.querySelector(".chartblock-plot svg path.ch-line"), head: f.querySelector(".chartblock-head")?.textContent ?? "", tick0: f.querySelector(".ch-tick.ch-x")?.textContent ?? "", tz: new Date(0).getTimezoneOffset(), cap: f.querySelector(".chartblock-caption").textContent, owned: f.hasAttribute("data-console-chart"), legend: f.querySelector(".chartblock-legend")?.textContent ?? "" } : null; })()`);
	check("chart: drawn inside the console's own frame with the provenance caption; the data came from the metrics route (metricsLog), not the text",
		!!absState && absState.state === "drawn" && absState.svg && absState.owned && /BROKER METRICS/.test(absState.head) && absState.cap.startsWith("drawn by the console from broker data · ") && !!absQ && /to=2026-12-14T18%3A00%3A00.000Z/.test(absQ),
		JSON.stringify(absState));
	check("chart: the axis is in UTC like the caption, in a browser whose zone is not UTC", !!absState && absState.tz === -330 && absState.tick0 === "12:00", `tick ${absState?.tick0} · offset ${absState?.tz}`);
	check("chart: the legend names the VM from the broker's labels (as text: the markup in the fixture name is not parsed)", !!absState && absState.legend.includes("web-01") && (await ev(`!document.querySelector(".chartblock-legend i")`)), absState?.legend);
	const relState = await ev(`(() => { const f = ${blocks("top")}.find((x) => /live window, drawn now \\d\\d:\\d\\d UTC/.test(x.querySelector(".chartblock-caption")?.textContent ?? "")); return f ? f.dataset.chart : null; })()`);
	const relQ = dataReads().find((q) => q.includes("series=hw.inlet%2Chw.ctrl"));
	const relSpan = relQ ? Date.parse(new URLSearchParams(relQ).get("to")) - Date.parse(new URLSearchParams(relQ).get("from")) : 0;
	check("chart: a relative block is a live window drawn now (6 h ending at the read)", relState === "drawn" && relSpan === 6 * 3600_000, `${relState} span ${relSpan}`);
	const unk = await ev(`(() => { const c = [...document.querySelectorAll("#top .chartblock-fallback")]; return c.map((x) => ({ code: x.querySelector("pre code")?.textContent ?? "", hint: x.querySelector(".chartblock-why")?.textContent ?? "", svg: !!x.querySelector("svg") })); })()`);
	check("chart: an unknown series falls back to the JSON as code", unk.length === 1 && unk[0].code.includes('"vm.00000011-0000-4000-8000-000000000011.gpu_temp"') && /unknown series/.test(unk[0].hint) && !unk[0].svg && !dataReads().some((q) => q.includes("gpu_temp")), JSON.stringify(unk));
	check("chart: model text claiming 'drawn by the console' in a paragraph has no frame",
		(await ev(`(() => { const p = [...document.querySelectorAll("#top p")].find((x) => x.textContent.startsWith("drawn by the console")); return !!p && !p.closest("figure.chartblock") && !p.closest("[data-console-chart]"); })()`)) === true);
	check("chart: the list of series is read once per view (counted apart from the six data reads)", listReads().length === 1, `list reads ${listReads().length}`);

	// ---- the budget: seven blocks in one entry --------------------------------------------------------------------------
	const before = dataReads().length;
	await scrollEach("#seven figure.chartblock");
	await until(`${blocks("seven")}.filter((f) => f.dataset.chart === "drawn").length === 6`);
	await wait(400);
	const sevenStates = await ev(`${blocks("seven")}.map((f) => f.dataset.chart)`);
	const capped = await ev(`(() => { const f = ${blocks("seven")}[6]; return { text: f.textContent, btn: f.querySelector("button.chartblock-draw")?.textContent ?? null }; })()`);
	check("chart: at most 6 fetched in one view; the 7th offers draw",
		dataReads().length - before === 6 && JSON.stringify(sevenStates) === JSON.stringify(["drawn", "drawn", "drawn", "drawn", "drawn", "drawn", "capped"]) && /not drawn: 6 charts per view/.test(capped.text) && capped.btn === "draw",
		`${dataReads().length - before} reads · ${sevenStates.join(",")} · ${capped.btn}`);
	check("chart: each view has its own list read", listReads().length === 2, `list reads ${listReads().length}`);
	await ev(`${blocks("seven")}[6].querySelector("button.chartblock-draw").click(), true`);
	await until(`${blocks("seven")}[6].dataset.chart === "drawn"`);
	check("chart: 'draw' fetches the 7th on the owner's click", (await ev(`${blocks("seven")}[6].dataset.chart`)) === "drawn" && dataReads().length - before === 7 && dataReads().at(-1).includes("mem_used_mib"));

	// ---- a third unit, an error and an empty answer: visible states ------------------------------------------------------
	await ev(`window.__t14.reset("top")`);
	await ev(`window.scrollTo(0, 0), true`);
	await ev(`window.__t14.add("\`\`\`chart\\n{\\"series\\":[\\"hw.inlet\\",\\"vm.00000013-0000-4000-8000-000000000013.cpu\\",\\"vm.00000013-0000-4000-8000-000000000013.net_rx_bps\\"],\\"range\\":\\"1h\\"}\\n\`\`\`")`);
	await until(`document.querySelector("#top figure.chartblock")?.dataset.chart === "drawn"`);
	const third = await ev(`document.querySelector("#top figure.chartblock .chartblock-meta")?.textContent ?? ""`);
	check("chart: a third unit is named as not drawn", /not drawn \(at most two units per chart\)/.test(third) && /B\/s/.test(third), third);
	check("chart: the meta line states the step and the window's coverage in buckets (gaps visible)", /readings(:| in) .*\d+ of \d+ [\d.]+-(second|minute|hour) buckets/.test(third), third);
	// Coverage against the WINDOW (review I1): the store holds hw.psu.watts only for the last 3 hours; a 6-hour absolute window
	// ending now has an answer with no null at all (nothing before the first reading), yet only half its buckets hold readings.
	{
		const now = Date.now(), iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
		ON.set("hw.psu.watts", [[now - 3 * 3600e3, now]]);
		const spec = JSON.stringify({ series: ["hw.psu.watts"], from: iso(now - 6 * 3600e3), to: iso(now) });
		await ev(`window.__t14.add(${JSON.stringify("```chart\n" + spec + "\n```")})`);
		await until(`document.querySelector("#top figure.chartblock")?.dataset.chart === "drawn"`);
		const m = (await ev(`document.querySelector("#top figure.chartblock .chartblock-meta")?.textContent ?? ""`)).match(/readings in (\d+) of (\d+) ([\d.]+-second) buckets/);
		check("chart: coverage counts the window's buckets, not the answer's points (half a window of data reads about half)", !!m && Number(m[2]) === 300 && Math.abs(Number(m[1]) / Number(m[2]) - 0.5) <= 0.02, m?.[0] ?? "no coverage words");
	}
	metricsVariant.v = "error";
	await ev(`window.__t14.add("\`\`\`chart\\n{\\"series\\":[\\"hw.inlet\\"],\\"range\\":\\"1h\\"}\\n\`\`\`")`);
	await until(`document.querySelector("#top figure.chartblock")?.dataset.chart === "unavailable"`);
	check("chart: a broker error shows 'unavailable' with try again, never an empty frame", (await ev(`(() => { const f = document.querySelector("#top figure.chartblock"); return f.dataset.chart === "unavailable" && /broker metrics unavailable/.test(f.textContent) && !!f.querySelector("button.chartblock-retry") && !f.querySelector(".chartblock-caption"); })()`)) === true);
	metricsVariant.v = "empty";
	await ev(`window.__t14.add("\`\`\`chart\\n{\\"series\\":[\\"hw.ctrl\\"],\\"range\\":\\"7d\\"}\\n\`\`\`")`);
	await until(`document.querySelector("#top figure.chartblock")?.dataset.chart === "empty"`);
	check("chart: an answer with no readings says so", (await ev(`(() => { const f = document.querySelector("#top figure.chartblock"); return f.dataset.chart === "empty" && /no readings in this window/.test(f.textContent); })()`)) === true);
	metricsVariant.v = "ok";

	// ---- a reset (a conversation opened again): old blocks never draw late --------------------------------------------------
	const genBefore = await ev(`window.__t14.used("seven")`);
	await ev(`window.__t14.reset("seven")`);
	check("chart: a reset gives the view six slots again", (await ev(`window.__t14.used("seven")`)) === 0 && genBefore >= 6, `used before ${genBefore}`);
	// A block in view starts its read (mockApi answers in 60-180 ms); the view is reset at once: its answer must draw nothing.
	await ev(`window.scrollTo(0, 0), true`);
	await ev(`window.__t14.add("\`\`\`chart\\n{\\"series\\":[\\"hw.cpu2\\"],\\"range\\":\\"48h\\"}\\n\`\`\`")`);
	// Watched and reset INSIDE the page (a 10 ms poll), so the reset lands while the read is in flight, not after it.
	const late = await ev(`(async () => { const f = document.querySelector("#top figure.chartblock"); for (let i = 0; i < 200 && f.dataset.chart !== "loading"; i++) await new Promise((r) => setTimeout(r, 10)); if (f.dataset.chart !== "loading") return false; window.__t14.reset("top"); return true; })()`);
	await wait(900);
	check("chart: an answer that lands after a reset draws nothing", late === true && (await ev(`document.querySelector("#top figure.chartblock").dataset.chart`)) === "loading" && !(await ev(`!!document.querySelector("#top figure.chartblock").querySelector("svg")`)), `${late} · ${await ev(`document.querySelector("#top figure.chartblock").dataset.chart + " " + document.querySelector("#top figure.chartblock").textContent.slice(0, 120)`)}`);

	// ---- the console's rules ------------------------------------------------------------------------------------------------
	check("chart: no style attribute anywhere in the blocks (CSP: CSSOM only)", (await ev(`document.querySelectorAll("figure.chartblock [style], figure.chartblock[style], .chartblock-fallback [style]").length`)) === 0);
	const src = readFileSync(join(WEB, "chartblock.js"), "utf8");
	check("chart: chartblock.js uses no innerHTML, no html: attribute and no navigator.credentials", !/innerHTML|\bhtml:|navigator\.credentials/.test(src));
	check("chart: no exception, console error or CSP report", problems.length === 0, problems.join(" | "));
} catch (e) {
	failures++; console.log(`FAIL the test itself threw · ${String(e?.message ?? e).slice(0, 300)}`);
} finally {
	try { ws.close(); } catch {}
	chrome.kill();
	server.close();
	await wait(300);
	try { rmSync(udd, { recursive: true, force: true }); } catch {}
}
console.log(`${failures ? "FAIL" : "PASS"} chartblock page: ${failures} failure(s)`);
process.exit(failures);
