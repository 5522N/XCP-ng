// p1-served.spec.mjs: ui-test.mjs part 2, lines 6922-7105 (as last changed at 142db0a): the REAL modules under the production CSP,
// served by web-dev/serve-dev.mjs (the `served` fixture: one server per worker on a free loopback port, never the runner's fixed
// 8479). The served console's views (3D, Watch with incidents and reports, Digest, Audit, Memory, hardware, explain, fonts), the
// passkeys page, the style audit of the two pages served without a session, the palette, the problems verdict and the live CSP
// check; the richtext → chartblock seam; the file checks (favicon); the dev server's closed list; site data blocked; Sign out.
//
// The runner's "served under the production CSP (3D tab included): no exceptions, console errors or CSP reports" was ONE verdict
// over every served page it had loaded up to that point, so those views stay one test (their own page, loads in the runner's
// order); the checks after the planted violation start from their own load. Line 6923 (the mock-up's problems check) is the
// framework's per-test check. Nothing here depends on another test's server state: mock-api.js's state (sends, transcripts) only
// grows, and no check counts it absolutely.
import { test, checks, expect } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { STYLE_AUDIT, STYLE_RULES } from "./p1-style-audit.mjs";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const WEB = join(AGENT, "web"), UI_TS = join(AGENT, "src", "ui.ts");
const tabText = (ev, t) => ev(`document.querySelector("#tab-${t}")?.textContent.length ?? 0`);

test("served: the real console under the production CSP, the pages without a session, the palette, the problems verdict and the live CSP check", checks(
	"served: the fleet loads 29 rows",
	"served: the transcript arrived over the real EventSource",
	"served: the inspector opens",
	"served: processes section renders",
	"served: network tab renders",
	"served: Environment draws the scene above the fleet (canvas, a button per VM, no failure message, the band over the table)",
	"served: a 3D card unfurls",
	"served: host, backups, log and watch tabs render",
	"served: a pending duty reads 'pending' in the Watch tab",
	"served: a triage report keeps its lines (text with real newlines, white-space pre-wrap, no markup)",
	"served: the Watch tab shows the Incidents block with its mode and four windows",
	"served: an incident row has window, scope, why, from, to, folded, mode and outcome",
	"served: outcomes read all clear / re-investigated, and the folded duties are the row's title",
	"served: an incident's why is shown as text, never as markup",
	"served: failing lock/plan reads show as 'lock/plan reads failing since HH:MM UTC (N)', plain text",
	"served: the Incidents block, then the incident reports, sit between the standing duties and the feed",
	"served: the report view draws its timeline under the CSP (host plus two VM rows, the hatch painted by the pattern)",
	"served: the Digest tab draws under the CSP (five tiles, eleven sections, the storage table, four sparklines and the two unusual ones)",
	"served: the Audit tab draws under the CSP (head, the broker's check, ten records: two of them memory writes since the final review's I3)",
	"served: the Memory tab draws under the CSP (three entries, the drafts' count, the broker link)",
	"served: an entry's history opens under the CSP (m1, then m4 superseding it)",
	"served: the hardware section renders with its controller bar under the CSP",
	"served: the Trends chart's bands, the rise marker and their [?] draw under the CSP",
	"served: the Watch feed's explain controls and a kept answer's panel work under the CSP (fetch branch, real modules)",
	"served: sparklines and the trends chart draw under the CSP (SVG with class styling only)",
	"style: served: Instrument Sans and JetBrains Mono load from the console's own /fonts/",
	"served: passkeys.html links to the broker's passkey page (http://localhost:8471/approve/passkeys), target _blank, rel noopener noreferrer",
	"served (3.2 stage 2): the console's passkeys page registers and tests nothing: no register or test button, no label field, only the read-only list",
	"style: served: login.html passes the style audit and loads both fonts",
	"style: served: passkeys.html passes the style audit and loads both fonts",
	"served: ⌘K opens the command palette under the CSP and Enter on 'watch' opens the Watch view",
	"served under the production CSP (3D tab included): no exceptions, console errors or CSP reports",
	"the CSP check is live (a planted inline style is reported)"), async ({ con, context, served, problems, check, checkPoll }) => {
	test.setTimeout(120_000);
	const { ev, key, inspTitle, rowNames } = con;
	const h = uiHelpers(con, { context });
	await con.goUrl(served.url("/"));
	await checkPoll("served: the fleet loads 29 rows", async () => (await rowNames()).length === 29, true, { timeout: 15_000 });
	await checkPoll("served: the transcript arrived over the real EventSource", async () => (await ev(`document.querySelectorAll("#transcript .msg").length`)) >= 4, true);
	await ev(`document.querySelector('tr.vrow[data-vm="web-03"]').click(), true`);
	await checkPoll("served: the inspector opens", async () => (await inspTitle()) === "web-03", true);
	await key("3");
	await checkPoll("served: processes section renders", async () => (await ev(`document.querySelectorAll("#insp-body tbody tr").length`)) > 3, true);
	await key("n");
	await checkPoll("served: network tab renders", async () => (await ev(`document.querySelectorAll("#tab-network .vm-chip").length`)) > 29, true);
	// The 3D tab on the real modules (three.js from /vendor/ under the CSP; software WebGL in this headless Chrome).
	await key("e");
	// (the runner's 3.5 s for three.js to load and the scene to draw; polled, bounded by 15 s)
	await checkPoll("served: Environment draws the scene above the fleet (canvas, a button per VM, no failure message, the band over the table)", () => ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden && document.querySelectorAll(".s3-lbl.vm").length === 29 && document.body.dataset.tab === "environment" && document.querySelector("#tab-3d").getBoundingClientRect().bottom <= document.querySelector("#fleet-scroll").getBoundingClientRect().top + 1 && document.querySelectorAll("#fleet-body tr.vrow").length === 29`), true,
		{ timeout: 15_000, detail: () => ev(`document.querySelector("#s3-msg")?.textContent ?? "no stage"`) });
	await ev(`[...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "db-01").click(), true`);
	await checkPoll("served: a 3D card unfurls", () => ev(`document.querySelector("#s3-card:not([hidden]) #s3-card-title")?.textContent ?? null`), "db-01");
	await key("Escape");
	// Each view is drawn while it is shown (the runner held each for 500 ms): wait for the view and its content before the next key.
	for (const [k, t] of [["h", "host"], ["b", "backups"], ["l", "log"], ["w", "watch"], ["f", "fleet"]]) {
		await key(k);
		await expect.poll(() => ev(`document.body.dataset.tab`)).toBe(t);
		if (t !== "fleet") await expect.poll(() => tabText(ev, t)).toBeGreaterThan(40);
	}
	check("served: host, backups, log and watch tabs render", (await ev(`["host","backups","log","watch"].every((t) => document.querySelector("#tab-" + t).textContent.length > 40)`)) === true);
	// W0.6: the Watch tab shows a pending duty as "pending" (not ok, not counted as attention) and a triage report with its lines.
	await key("w");
	await checkPoll("served: a pending duty reads 'pending' in the Watch tab", () => ev(`[...document.querySelectorAll("#tab-watch tbody tr")].find((r) => r.firstChild?.textContent === "firmware")?.querySelector(".status")?.textContent ?? null`), "pending");
	await checkPoll("served: a triage report keeps its lines (text with real newlines, white-space pre-wrap, no markup)", () => ev(`(() => { const e = document.querySelector("#tab-watch .feed-lines"); return !!e && e.textContent.split("\\n").length === 4 && getComputedStyle(e).whiteSpace === "pre-wrap" && e.children.length === 0; })()`), true);
	// Task 4b: the Incidents block (fixture: four windows) between the duties and the reports, every cell plain text.
	await checkPoll("served: the Watch tab shows the Incidents block with its mode and four windows", async () => (await ev(`document.querySelector("#incidents-label")?.textContent ?? null`)) === "incidents · observe · 4" && (await ev(`document.querySelectorAll("#incidents tr.inc-row").length`)) === 4, true);
	check("served: an incident row has window, scope, why, from, to, folded, mode and outcome", (await ev(`[...document.querySelectorAll("#incidents thead th")].map((t) => t.textContent).join()`)) === "window,scope,why,from,to,folded,mode,outcome"
		&& (await ev(`[...document.querySelectorAll("#incidents tr.inc-row")[0].children].map((c) => c.textContent).slice(4).join("|")`)) === "open|1|observe|would have folded (observe); check after the window");
	check("served: outcomes read all clear / re-investigated, and the folded duties are the row's title", (await ev(`[...document.querySelectorAll("#incidents tr.inc-row .status")].map((s) => s.textContent).slice(2).join("|")`)) === "re-investigated (1)|all clear"
		&& (await ev(`document.querySelectorAll("#incidents tr.inc-row")[3].title`)) === "health 3, backups 1");
	check("served: an incident's why is shown as text, never as markup", (await ev(`(() => { const c = document.querySelectorAll("#incidents tr.inc-row")[2].children[2]; return c.textContent === "<b>kernel</b> work" && c.querySelector("b") === null; })()`)) === true);
	// Incon item 7: failing lock/plan reads show as one plain-text line in the block (not a row, not a section label).
	await checkPoll("served: failing lock/plan reads show as 'lock/plan reads failing since HH:MM UTC (N)', plain text", () => ev(`(() => { const e = document.querySelector("#incidents #incidents-reads"); return !!e && /^lock\\/plan reads failing since \\d\\d:\\d\\d UTC \\(15\\)$/.test(e.textContent) && e.children.length === 0 && !e.classList.contains("section-label"); })()`), true);
	await checkPoll("served: the Incidents block, then the incident reports, sit between the standing duties and the feed", () => ev(`(() => { const labels = [...document.querySelectorAll("#tab-watch .section-label")].map((l) => l.textContent.split(" ·")[0]); return labels.join(); })()`), "standing duties,incidents,reports,feed");
	// Incident reports Task 6: the report view and its timeline (web/timeline.js, served as a root module) under the CSP.
	await ev(`document.querySelector('#reports tr.rep-row[data-id="r-mio0a1b20"]').click(), true`);
	await checkPoll("served: the report view draws its timeline under the CSP (host plus two VM rows, the hatch painted by the pattern)",
		async () => (await ev(`document.querySelectorAll("#report-view svg.rep-tl .tl-row").length`)) === 3 && (await ev(`!!document.querySelector("#report-view svg.rep-tl pattern path")`)) === true, true);
	await ev(`document.querySelector("#report-back").click(), true`);
	await expect.poll(() => ev(`!!document.querySelector("#reports")`)).toBe(true);
	// Digest Task 5: the Digest tab on the real modules under the CSP (tiles, sections, the capacity tables with sparklines).
	await key("d");
	await checkPoll("served: the Digest tab draws under the CSP (five tiles, eleven sections, the storage table, four sparklines and the two unusual ones)",
		async () => (await ev(`document.querySelectorAll("#dg-tiles .stat").length`)) === 5 && (await ev(`document.querySelectorAll("#dg-view .dg-sec[data-key]").length`)) === 11 && (await ev(`document.querySelectorAll("#dg-unusual svg.spark path.spark-line").length`)) === 2
			&& (await ev(`document.querySelectorAll("#dg-storage tbody tr").length`)) === 2 && (await ev(`document.querySelectorAll("#dg-temps svg.spark").length`)) === 4, true,
		{ detail: () => ev(`document.querySelector("#tab-digest")?.textContent.slice(0, 200) ?? "no tab"`) });
	// Roadmap 3.2: the Audit tab on the real modules under the CSP (key A; the served mock answers the same fixture).
	await key("a");
	await checkPoll("served: the Audit tab draws under the CSP (head, the broker's check, ten records: two of them memory writes since the final review's I3)",
		async () => (await ev(`document.querySelector("#au-head")?.textContent`)) === "seq 41 · 9c9c9c9c9c9c9c9c" && (await ev(`document.querySelectorAll("#audit tr.au-row").length`)) === 10 && (await ev(`!!document.querySelector("#au-verify")`)) === true, true,
		{ detail: () => ev(`document.querySelector("#tab-audit")?.textContent.slice(0, 200) ?? "no tab"`) });
	// Roadmap 3.3: the Memory tab on the real modules under the CSP (key M; the served mock answers the same fixture).
	await key("m");
	await checkPoll("served: the Memory tab draws under the CSP (three entries, the drafts' count, the broker link)",
		async () => (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 3 && (await ev(`document.querySelector("#mem-drafts")?.textContent`)) === "2" && (await ev(`document.querySelector("#mem-approve")?.getAttribute("href")`)) === "http://localhost:8471/approve/memory", true,
		{ detail: () => ev(`document.querySelector("#tab-memory")?.textContent.slice(0, 200) ?? "no tab"`) });
	// Final review I4: the history disclosure under the CSP (the toggle listener and the history route on the real modules).
	await ev(`(() => { const d = document.querySelector('#memory .mem-entry[data-id="m4"] details.mem-hist'); if (d) d.open = true; return true; })()`);
	await checkPoll("served: an entry's history opens under the CSP (m1, then m4 superseding it)",
		() => ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m4"] .mem-hist-row')].map((r) => r.dataset.id).join()`), "m1,m4",
		{ detail: () => ev(`document.querySelector('#memory .mem-entry[data-id="m4"] details.mem-hist')?.textContent ?? "none"`) });
	await key("h");
	await checkPoll("served: the hardware section renders with its controller bar under the CSP", async () => (await ev(`document.querySelector("#hw .hw-ctrl-bar i")?.style.width`)) === "56.25%" && (await ev(`document.querySelectorAll("#hw .hw-fan").length`)) === 7, true);
	await checkPoll("served: the Trends chart's bands, the rise marker and their [?] draw under the CSP", async () => (await ev(`document.querySelectorAll("#hw-trends rect.ch-band").length`)) === 2 && (await ev(`document.querySelectorAll("#hw-trends .ch-ex").length`)) === 3, true);
	await key("w");
	await expect.poll(() => ev(`!![...document.querySelectorAll("#tab-watch .log-entry")].find((r) => r.querySelector(".feed-text")?.textContent.startsWith("sbx-alpha-03 probed"))?.querySelector(".ex-tag")`)).toBe(true);
	await ev(`[...document.querySelectorAll("#tab-watch .log-entry")].find((r) => r.querySelector(".feed-text")?.textContent.startsWith("sbx-alpha-03 probed")).querySelector(".ex-tag").click(), true`);
	await checkPoll("served: the Watch feed's explain controls and a kept answer's panel work under the CSP (fetch branch, real modules)", async () => (await ev(`document.querySelectorAll("#tab-watch .ex-q, #tab-watch .ex-tag").length`)) === 4 && (await ev(`document.querySelector("#ex-panel .ex-verdict")?.textContent ?? null`)) === "ACT", true);
	await ev(`document.querySelector("#ex-close")?.click(), true`);
	await key("h");
	await checkPoll("served: sparklines and the trends chart draw under the CSP (SVG with class styling only)", async () => (await ev(`document.querySelectorAll("#hw .hw-spark svg.spark").length`)) >= 11 && (await ev(`document.querySelectorAll("#hw-trends path.ch-line").length`)) === 4 && (await ev(`getComputedStyle(document.querySelector("#hw-trends path.ch-line")).stroke`)) !== "none", true);
	// Task 7: the fonts must really LOAD from /fonts/ under the CSP (a computed font-family names the family even when the
	// file never arrived, and the Google Fonts @import of the upstream bundle would be refused by the CSP), on the console
	// and on the two pages served without a session. Those pages ship in the atlas theme (Atlas phase 1 Task 1), so they are audited as shipped.
	const fontsLoaded = () => ev(`document.fonts.ready.then(() => [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/"/g, "")).sort().join(","))`);
	check("style: served: Instrument Sans and JetBrains Mono load from the console's own /fonts/", /Instrument Sans/.test(await fontsLoaded()) && /JetBrains Mono/.test(await fontsLoaded()), await fontsLoaded());
	// Roadmap 3.2: the passkeys page links to the broker's own passkey page (new tab, no opener, no referrer).
	await con.goUrl(served.url("/passkeys")); // (the agent serves passkeys.html at /passkeys only: final review E3, TST-2)
	await expect.poll(() => ev(`!!document.querySelector("#list")`)).toBe(true);
	check("served: passkeys.html links to the broker's passkey page (http://localhost:8471/approve/passkeys), target _blank, rel noopener noreferrer",
		(await ev(`(() => { const a = document.querySelector("#broker-passkeys-link"); return !!a && a.getAttribute("href") === "http://localhost:8471/approve/passkeys" && a.target === "_blank" && a.rel === "noopener noreferrer"; })()`)) === true);
	check("served (3.2 stage 2): the console's passkeys page registers and tests nothing: no register or test button, no label field, only the read-only list",
		(await ev(`!document.querySelector("#register") && !document.querySelector("#test") && !document.querySelector("#label") && !!document.querySelector("#list") && [...document.querySelectorAll("button")].length === 0`)) === true,
		await ev(`[...document.querySelectorAll("button, input")].map((x) => x.id || x.textContent).join("|")`));
	for (const pg of ["login.html", "passkeys.html"]) {
		await con.goUrl(served.url(`/${pg === "passkeys.html" ? "passkeys" : pg}`)); // (passkeys.html is served at /passkeys only)
		await con.wait(1500); // the runner's 1.5 s: the page's own script has drawn it before the audit reads every element once
		await ev(STYLE_AUDIT);
		const bad = [];
		for (const r of STYLE_RULES) { const list = await ev(`window.__style.${r}()`); if (r === "accent" ? list.length > 1 : list.length) bad.push(`${r}: ${list.slice(0, 4).join(", ")}`); }
		const fl = await fontsLoaded();
		check(`style: served: ${pg} passes the style audit and loads both fonts`, !bad.length && /Instrument Sans/.test(fl) && /JetBrains Mono/.test(fl), [...bad, `fonts: ${fl}`].join(" | "));
	}
	await con.goUrl(served.url("/"));
	// (the stored view is the last one shown, host: the console is up once it has drawn that view; the runner's 2.5 s start)
	await expect.poll(async () => (await ev(`document.body.dataset.tab ?? ""`)) !== "" && (await ev(`!!document.querySelector("#hw .hw-fan")`)), { timeout: 15_000 }).toBe(true);
	// Atlas Task 6: the palette on the real modules under the CSP (palette.js served as a root module): ⌘K opens it, a view runs.
	await h.blur(); await h.keyMod("k", 4);
	await expect.poll(() => ev(`!document.querySelector("#palette").hidden`)).toBe(true);
	await con.insertText("watch");
	await expect.poll(() => ev(`document.querySelector('#palette-list [role="option"] .pal-label')?.textContent ?? null`)).toBe("Watch");
	const t6served = { shown: await ev(`!document.querySelector("#palette").hidden`), first: await ev(`document.querySelector('#palette-list [role="option"] .pal-label')?.textContent ?? null`) };
	await key("Enter");
	await checkPoll("served: ⌘K opens the command palette under the CSP and Enter on 'watch' opens the Watch view", async () => t6served.shown && t6served.first === "Watch" && (await h.viewNow()) === "watch" && (await ev(`document.querySelector("#palette").hidden`)) === true, true, { detail: () => JSON.stringify(t6served) });
	await con.wait(500); // the Watch view's own reads land (the runner's 600 ms) before the problems verdict over the whole chain
	check("served under the production CSP (3D tab included): no exceptions, console errors or CSP reports", problems.length === 0, problems.join(" | "));
	// Sensitivity: a deliberate inline style attribute must be reported, or the check above proves nothing.
	problems.expected(); // (the planted violation below is on purpose: the fixture must not fail the test for it)
	await ev(`(document.body.setAttribute("style", "outline: 1px solid red"), true)`);
	await checkPoll("the CSP check is live (a planted inline style is reported)", () => problems.some((x) => /Content Security Policy|style-src/i.test(x)), true, { detail: () => problems.join(" | ").slice(0, 160) });
});

test("chart (served): the richtext → chartblock seam under the CSP", checks("chart (served): a paragraph claiming the console's provenance gets no chart frame; a closed chart fence through richtext does"), async ({ con, served, check }) => {
	const { ev } = con;
	await con.goUrl(served.url("/"));
	await expect.poll(async () => (await con.rowNames()).length, { timeout: 15_000 }).toBe(29);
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
});

test("favicon: the pages, STATIC and the mock-up (file checks); the STATIC gate", checks("favicon: every page links it, STATIC serves it, and it is inert SVG", "favicon: the mock-up carries it inline (data: URI, allowed by img-src)"), async ({ check }) => {
	// Integration gate (not counted as a failure: src/ui.ts belongs to the agent builder): every web/*.js module must match
	// the agent's STATIC whitelist, or the real console 404s it and stays blank.
	const ui = readFileSync(UI_TS, "utf8");
	const re = new RegExp(ui.match(/const STATIC = \/(.*)\/;/)[1]);
	const missing = readdirSync(WEB).filter((f) => f.endsWith(".js")).filter((f) => !re.test(`/${f}`));
	console.log(missing.length ? `GATE agent/src/ui.ts STATIC does not serve: ${missing.join(", ")} (widen it before deploying)` : "GATE ok: STATIC serves every web/*.js module");
	// Favicon: every console page links /favicon.svg, the agent serves it without sign-in (STATIC), and the file is a plain
	// SVG with no script, link or external reference (it is served to anyone who can reach the port).
	const pages = ["index.html", "login.html", "passkeys.html"].filter((f) => !/<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg">/.test(readFileSync(join(WEB, f), "utf8")));
	const svg = existsSync(join(WEB, "favicon.svg")) ? readFileSync(join(WEB, "favicon.svg"), "utf8") : "";
	check("favicon: every page links it, STATIC serves it, and it is inert SVG", !pages.length && re.test("/favicon.svg") && /^<svg [^>]*viewBox/.test(svg) && !/<script|href=|xlink|on[a-z]+=|url\(/i.test(svg), `pages without it: ${pages.join(", ") || "none"}`);
	check("favicon: the mock-up carries it inline (data: URI, allowed by img-src)", /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml/.test(readFileSync(process.env.PW_MOCK, "utf8")));
});

test("served (TST-2): the dev server's closed list", checks("served (TST-2): the dev server serves the agent's closed list only: pages and STATIC files 200; passkeys.html by its file name, other paths 404"), async ({ served, check }) => {
	// Final review E3 (TST-2): the dev server answers only what the agent serves (STATIC read from ui.ts, plus /, /index.html and
	// /passkeys): a file that exists under web/ but that production would refuse is 404 here too.
	// (asked from Node, not the page: a 404 in the page would be logged as a console error)
	const m = {};
	for (const u of ["/", "/index.html", "/passkeys", "/app.js", "/shell.css", "/login.html", "/passkeys.html", "/passkeys.js.map", "/web-dev/ui-test.mjs", "/vendor/r185/three.core.min.js", "/intersect/tokens.css"]) m[u] = String((await fetch(served.url(u))).status);
	check("served (TST-2): the dev server serves the agent's closed list only: pages and STATIC files 200; passkeys.html by its file name, other paths 404",
		["/", "/index.html", "/passkeys", "/app.js", "/shell.css", "/login.html", "/vendor/r185/three.core.min.js", "/intersect/tokens.css"].every((u) => m[u] === "200") && ["/passkeys.html", "/passkeys.js.map", "/web-dev/ui-test.mjs"].every((u) => m[u] === "404"), JSON.stringify(m));
});

test("served (TST-4): site data blocked from the start", checks("served (TST-4): with site data blocked from the start the console starts on its defaults (atlas, Agent dock, ops), says 'draft not saved', and a send is accepted; no exception"), async ({ con, context, served, problems, check }) => {
	const { ev } = con;
	// Final review E3 (TST-4): site data blocked from the start (the localStorage getter itself throws, as a browser with site data
	// blocked does): the console still starts on its defaults (atlas theme, the default view, the Agent dock), a send is accepted,
	// and typing says "draft not saved". (The runner added the script for one load and removed it after; this test's own context
	// carries it for its whole life, which is that one load.)
	await context.addInitScript({ content: `Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("blocked", "SecurityError"); } });` });
	const errs0 = problems.length;
	await con.goUrl(served.url("/"));
	await expect.poll(async () => (await con.rowNames()).length, { timeout: 15_000 }).toBe(29); // (the runner's 3.5 s start)
	await expect.poll(() => ev(`document.querySelector("#conv-title")?.textContent ?? null`)).toBe("ops");
	const s = JSON.parse(await ev(`JSON.stringify({ theme: document.documentElement.dataset.theme, dock: document.body.dataset.dock, blocked: (() => { try { localStorage; return false; } catch { return true; } })(), title: document.querySelector("#conv-title")?.textContent ?? null })`));
	await ev(`(() => { const p = document.querySelector("#prompt"); p.focus(); p.value = "blocked storage send"; p.dispatchEvent(new Event("input")); return true; })()`);
	// (the draft line appears once the 300 ms draft save has tried and failed)
	await expect.poll(() => ev(`(() => { const d = document.querySelector("#draft-line"); return d && !d.hidden ? d.textContent : null; })()`)).not.toBe(null);
	const dl = await ev(`(() => { const d = document.querySelector("#draft-line"); return d && !d.hidden ? d.textContent : null; })()`);
	await ev(`(document.querySelector("#composer").requestSubmit(), true)`);
	await expect.poll(() => ev(`document.querySelector("#composer").dataset.send ?? null`), { timeout: 8000 }).toBe("accepted");
	await con.wait(1000); // (the exchange that follows the accepted send runs on: the runner waited 2.5 s in all before reading)
	const sent = await ev(`JSON.stringify({ send: document.querySelector("#composer").dataset.send ?? null, value: document.querySelector("#prompt").value })`);
	const newErrs = problems.slice(errs0);
	const S = JSON.parse(sent);
	check("served (TST-4): with site data blocked from the start the console starts on its defaults (atlas, Agent dock, ops), says 'draft not saved', and a send is accepted; no exception",
		s.blocked && s.theme === "atlas" && s.dock === "agent" && s.title === "ops" && dl === "draft not saved" && S.send === "accepted" && S.value === "" && newErrs.length === 0, JSON.stringify({ ...s, dl, ...S, errs: newErrs.slice(0, 3) }));
});

test("account menu and Sign out on the served console", checks("account menu: Passkeys links to /passkeys", "served: Sign out clears vmh-drafts before posting logout", "served: Sign out posts /api/ui/logout and returns to /"), async ({ con, served, check, checkPoll }) => {
	const { ev } = con;
	// Atlas Task 3: the account menu on the real page (the mock-up points Passkeys at "#"), and Sign out, last because it leaves the
	// page: the click POSTs /api/ui/logout (seen in the request log) and the page goes to /.
	await con.goUrl(served.url("/"));
	await expect.poll(async () => (await con.rowNames()).length, { timeout: 15_000 }).toBe(29);
	check("account menu: Passkeys links to /passkeys", (await ev(`document.querySelector("#account-menu a.acct-passkeys")?.getAttribute("href") ?? null`)) === "/passkeys", await ev(`document.querySelector("#account-menu a.acct-passkeys")?.getAttribute("href") ?? "no link"`));
	// Atlas Task 11: Sign out clears the drafts ("vmh-drafts") BEFORE it posts the logout (a wrapped fetch records the key at that moment).
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "a draft at sign-out"; p.dispatchEvent(new Event("input")); return true; })()`);
	await expect.poll(() => ev(`localStorage.getItem("vmh-drafts") !== null`)).toBe(true); // (the 300 ms draft save: the runner's 500 ms)
	const t11hadDraft = await ev(`localStorage.getItem("vmh-drafts") !== null`);
	await ev(`(() => { sessionStorage.removeItem("t11-at-logout"); const f = window.fetch; window.fetch = (u, o) => { if (/logout/.test(String(u))) sessionStorage.setItem("t11-at-logout", String(localStorage.getItem("vmh-drafts"))); return f(u, o); }; return true; })()`);
	const net0 = con.netLog.length;
	await ev(`(history.replaceState(null, "", "/?t3=signed-in"), document.querySelector("#account-btn")?.click(), document.querySelector("#logout")?.click(), true)`);
	const logouts = () => con.netLog.slice(net0).filter((r) => /logout/.test(r.url));
	await expect.poll(async () => (await ev(`location.pathname + location.search`).catch(() => "")) === "/" && logouts().length > 0, { timeout: 8000 }).toBe(true);
	await expect.poll(() => ev(`document.readyState`).catch(() => "")).toBe("complete");
	{ const at = await ev(`sessionStorage.getItem("t11-at-logout")`), now = await ev(`localStorage.getItem("vmh-drafts")`);
		check("served: Sign out clears vmh-drafts before posting logout", t11hadDraft === true && at === "null" && now === null, JSON.stringify({ t11hadDraft, at, now })); }
	await checkPoll("served: Sign out posts /api/ui/logout and returns to /", async () => con.netLog.slice(net0).some((r) => r.method === "POST" && /\/api\/ui\/logout$/.test(r.url)) && (await ev(`location.pathname + location.search`)) === "/", true,
		{ detail: async () => `${JSON.stringify(logouts())} · ${await ev(`location.href`)}` });
});
