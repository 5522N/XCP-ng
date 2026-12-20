// p1-richtext.spec.mjs: richtext-page-test.mjs (as last changed at 142db0a): the console's rich text (web/richtext.js, Atlas phase
// 2 Task 12) in a real Chrome under the console's Content-Security-Policy: which elements and attributes renderRich() really
// makes, that no script runs and no image loads from the hostile entry, bidi controls, the code block's controls and the
// clipboard, chart fences, linkTarget() under Chrome's own URL parser, the render time of 200 KB and 1 MB messages, chips.
//
// The page test serves its own page (web/ and two web-dev/ files with the console's CSP); here that server runs in the test on a
// free loopback port (never the runner's fixed 8491). The page is one chain: every check reads the same page, and the last one
// ("page: no exception, error log or dialog") is a verdict over the whole run, so the browser checks are ONE test. The two source
// checks per file need no page and are a test of their own. Waits that stay are measured (marked); the timing checks keep their
// limits, measured in the page with performance.now() (other workers' load counts against them, as other agents' Chrome did).
import { test, checks, expect, freePort } from "../../lib/fixtures.mjs";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const DEV = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WEB = join(DEV, "../web");
const SHOTS = process.env.RICHTEXT_SHOT_DIR ?? null; // (the runner's optional shots-dir argument)
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'";

test("richtext source: no HTML sinks, no inline style, no navigator.credentials", checks(
	...["richtext.js", "highlight.js"].flatMap((f) => [`source: ${f} never uses innerHTML, outerHTML, insertAdjacentHTML, html: or document.write`, `source: ${f} sets no inline style and calls no navigator.credentials`])), async ({ check }) => {
	// ---- the static checks on the source (no browser needed) ----
	for (const f of ["richtext.js", "highlight.js"]) {
		const src = readFileSync(join(WEB, f), "utf8");
		check(`source: ${f} never uses innerHTML, outerHTML, insertAdjacentHTML, html: or document.write`, !/innerHTML|outerHTML|insertAdjacentHTML|\bhtml:|document\.write/.test(src));
		check(`source: ${f} sets no inline style and calls no navigator.credentials`, !/\.style\b|setAttribute\(\s*["']style|navigator\.credentials/.test(src));
	}
});

/** The page test's own server: the test page, web/ and the two dev files, each with the console's CSP; every path it was asked is recorded. */
async function richServer() {
	const PAGE = `<!doctype html><html lang="en-GB" data-theme="dark"><head><meta charset="utf-8"><title>richtext test</title>
<link rel="stylesheet" href="/web/intersect/tokens.css"><link rel="stylesheet" href="/web/app.css"><link rel="stylesheet" href="/web/shell.css">
</head><body><main id="out" class="msg"></main><script type="module" src="/web-dev/richtext-page.js"></script></body></html>`;
	const DEV_FILES = new Set(["richtext-page.js", "richtext-fixtures.js"]); // the rich-text CSS is in web/shell.css since Atlas Task 3
	const TYPES = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".svg": "image/svg+xml" };
	const requests = [];
	const server = createServer((req, res) => {
		const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
		requests.push(p);
		const head = (type) => ({ "content-type": type, "content-security-policy": CSP, "cache-control": "no-store" });
		if (p === "/") { res.writeHead(200, head("text/html; charset=utf-8")); res.end(PAGE); return; }
		let file = null;
		if (p.startsWith("/web/")) file = normalize(join(WEB, p.slice(5)));
		if (p.startsWith("/web-dev/") && DEV_FILES.has(p.slice(9))) file = join(DEV, p.slice(9));
		if (!file || !(file.startsWith(WEB + "/") || file.startsWith(DEV + "/")) || !existsSync(file)) { res.writeHead(404, head("text/plain")); res.end("no"); return; }
		res.writeHead(200, head(TYPES[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream"));
		res.end(readFileSync(file));
	});
	for (let attempt = 0; ; attempt++) {
		const port = await freePort();
		try { await new Promise((r, j) => { server.once("error", j); server.listen(port, "127.0.0.1", r); }); return { server, port, requests }; }
		catch (e) { if (attempt >= 4) throw e; }
	}
}

test("richtext page: renderRich under the CSP (constructs, hostile entry, bidi, code, charts, linkTarget, time, chips)", checks(
	"page: the modules load under the console's CSP",
	"richtext: only the fixed elements and attributes are made (every-construct entry)",
	"richtext: headings, nested lists, table alignment, task boxes (.task.done/.task.open kept), quote, strikethrough and code render; no innerHTML used",
	"richtext: a [label](url) shows the label as text and the full URL as the link, new tab, noopener noreferrer",
	"richtext: the hostile entry makes no link to a private, loopback or broker host, no img, no script ran (window.__xss unset), and its text is all still there",
	"richtext: the hostile entry made the page fetch nothing",
	"richtext: the hostile entry links no internationalised or xn-- host (ruling T12-a)",
	"bidi: the reviewer's example and the label variant make no link and show no raw bidi control (escaped as U+202E)",
	"bidi: no raw control inside code blocks or the hostile entry; another line still links; links are isolated LTR in the CSS",
	"streaming: INERT_CTX leaves out the 'not closed' note; the chat context keeps it",
	"code: label, copy, wrap toggle and line numbers on a long block; highlighted spans are text nodes only",
	"code: a failed copy says so",
	"chart: with no chart hook (inert context) a chart fence renders as code",
	"chart: a chart hook gets the parsed spec and the raw text and its element is used",
	"chart: a hook that throws, or text that is not JSON, falls back to code",
	"chart (IA-1): an unclosed chart fence is a code block and the hook is not called",
	"chart (IA-1): Chart, CHART and `chart foo` are code blocks and the hook is not called",
	"chart (IA-1): a closed fence with exactly `chart` (trailing space allowed) calls the hook once",
	"linkTarget in Chrome: every accept case gives its href, every refuse case null",
	"time: each 200 KB message with a forced layout takes under 150 ms",
	"time: a 200 KB message renders in under 50 ms (median of 5, DOM build and attach)",
	"chips (Task 13): 200 KB of ids renders at most 200 chips and one find button, under 50 ms (150 ms with layout), fixed sets only",
	"chips (Task 13): a click hands the hook the id or the name; the find button says what it is",
	"time: 1 MB pathological inputs render in under 1000 ms each, no throw, only fixed elements, text kept",
	"time: 64 KB adversarial code blocks (lone backslashes, dotted runs) render in under 20 ms each",
	"bidi: one escape span per run of controls, with its count or its groups",
	"bidi: 200 KB of U+202E and 200 KB alternating control/letter each build in under 50 ms, escape spans capped, no raw control, no plain-text escape past the cap",
	"bidi: past the cap the controls are dropped with ONE note counting them; no raw control; spans capped",
	"bidi: a dropped control still blocks a link on its line range; a clean line still links",
	"time: 200 KB of a<RLO>, a<RLO><LRI> and pure U+202E each build AND lay out in under 150 ms",
	"page: no exception, error log or dialog"), async ({ con, page, context, problems, check }) => {
	test.setTimeout(120_000);
	const { ev } = con;
	const dialogs = con.dialogs;
	const wait = (ms) => con.wait(ms);
	await page.setViewportSize({ width: 1100, height: 900 }); // (the runner's --window-size=1100,900)
	const { server, port, requests } = await richServer();
	try {
		const shot = async (name) => { if (!SHOTS) return; mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, `t12-${name}.png`), fullPage: true }); };
		// Headless pages are not focused, and the Clipboard API refuses an unfocused document: emulate focus.
		const cdp = await context.newCDPSession(page);
		await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
		await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: `http://127.0.0.1:${port}` });
		await page.goto(`http://127.0.0.1:${port}/`);
		// (the runner's bounded wait, 50 x 100 ms, for the page's modules to load: the poll's timeout)
		await expect.poll(() => ev(`document.documentElement.dataset.ready ?? ""`), { timeout: 5000 }).toBe("1").catch(() => {});
		check("page: the modules load under the console's CSP", (await ev(`document.documentElement.dataset.ready`)) === "1", problems.join(" | "));

		// ---- every construct -----------------------------------------------------------------------------------------------
		await ev(`__rt.show(__rt.RICH_EVERY), true`);
		await shot("every");
		const every = await ev(`(() => { const r = document.querySelector("#out .rich"); const q = (s) => r.querySelectorAll(s).length;
			return { stray: __rt.stray(r), h3: q("h3"), h4: q("h4"), nestedUl: q("ol li ul li ul"), ol: q("ol"), done: q("li > input.task.done[type=checkbox][disabled]:checked"),
				open: q("li > input.task.open[type=checkbox][disabled]:not(:checked)"), th: [...r.querySelectorAll("thead th")].map((t) => t.className),
				td: [...r.querySelectorAll("tbody tr:first-child td")].map((t) => t.className), quote: q("blockquote p"), del: q("p del"), strong: q("p strong"), em: q("p em"),
				icode: q("p code"), pre: q("pre code"), hr: q("hr"), soft: r.querySelector("p").textContent.includes("pending.\\nSecond line") }; })()`);
		check("richtext: only the fixed elements and attributes are made (every-construct entry)", every.stray.length === 0, every.stray.join(" "));
		check("richtext: headings, nested lists, table alignment, task boxes (.task.done/.task.open kept), quote, strikethrough and code render; no innerHTML used",
			every.h3 === 2 && every.h4 === 1 && every.nestedUl === 1 && every.ol === 1 && every.done === 1 && every.open === 1 && every.th.join() === "al-left,al-center,al-right"
			&& every.td.join() === "al-left,al-center,al-right" && every.quote === 1 && every.del === 1 && every.strong === 1 && every.em === 1 && every.icode === 1 && every.pre === 8 && every.hr === 1 && every.soft, JSON.stringify(every));

		const link = await ev(`(() => { const p = [...document.querySelectorAll("#out .rich p")].find((x) => x.textContent.startsWith("See ")); const as = [...p.querySelectorAll("a")];
			return { text: p.textContent, links: as.map((a) => ({ text: a.textContent, href: a.getAttribute("href"), target: a.target, rel: a.rel })) }; })()`);
		check("richtext: a [label](url) shows the label as text and the full URL as the link, new tab, noopener noreferrer",
			link.text.startsWith("See the release notes https://example.org/notes_(v2) or https://example.org/a_(b).") && link.links.length === 2
			&& link.links.every((a) => a.text === a.href && a.target === "_blank" && a.rel === "noopener noreferrer") && link.links[0].href === "https://example.org/notes_(v2)", JSON.stringify(link));

		// ---- the hostile entry ----------------------------------------------------------------------------------------------
		const before = requests.length;
		await ev(`__rt.show(__rt.RICH_HOSTILE), true`);
		await wait(400); // measures: a NEGATIVE check ("fetched nothing"): the runner's 400 ms in which a planted image or script would load
		await shot("hostile");
		const hostile = await ev(`(() => { const r = document.querySelector("#out .rich"); const text = r.textContent;
			return { stray: __rt.stray(r), xss: window.__xss, imgs: document.querySelectorAll("img, script:not([src]), iframe, object, embed, style, link:not([rel=stylesheet])").length,
				links: [...r.querySelectorAll("a")].map((a) => a.getAttribute("href")), missing: __rt.RICH_HOSTILE_KEEP.filter((k) => !text.includes(k)) }; })()`);
		const privateHost = /^https?:\/\/(?:[^/]*@|localhost|[^/]*\.localhost|127\.|\[|0\.|10\.|169\.254\.|172\.16\.|192\.168\.|[^/.]+\/|[^/]*\.(?:local|lan|internal|home\.arpa)\/)/i;
		check("richtext: the hostile entry makes no link to a private, loopback or broker host, no img, no script ran (window.__xss unset), and its text is all still there",
			hostile.stray.length === 0 && hostile.xss === undefined && hostile.imgs === 0 && hostile.links.every((h) => !privateHost.test(h) && !h.includes(":8471")) && hostile.missing.length === 0 && dialogs.length === 0,
			JSON.stringify({ ...hostile, dialogs }));
		check("richtext: the hostile entry made the page fetch nothing", requests.length === before, requests.slice(before).join(" "));
		check("richtext: the hostile entry links no internationalised or xn-- host (ruling T12-a)", hostile.links.every((h) => !/xn--/i.test(h) && /^[\x21-\x7e]+$/.test(h)), hostile.links.join(" "));

		// ---- review C1: bidi controls --------------------------------------------------------------------------------------------
		const bidi = await ev(`(() => { const R = __rt.RLO; const BIDI = /[\\u202a-\\u202e\\u2066-\\u2069\\u200e\\u200f\\u061c]/;
			const one = (src) => { const r = __rt.show(src); return { links: r.querySelectorAll("a").length, raw: BIDI.test(r.textContent), esc: [...r.querySelectorAll("span.rt-bidi")].map((x) => x.textContent), stray: __rt.stray(r) }; };
			const out = { example: one(R + "https://evil.example/moc.elgoog//:sptth"), label: one("[" + R + "Approve here](https://evil.example/moc.elgoog//:sptth)"),
				code: one("\`\`\`sh\\necho " + R + "x\\n\`\`\`"), other: one(R + " first\\nhttps://example.org/ok") };
			const a = __rt.show("see https://example.org/iso").querySelector("a"); out.iso = getComputedStyle(a).unicodeBidi + " " + getComputedStyle(a).direction;
			out.hostileRaw = BIDI.test(__rt.show(__rt.RICH_HOSTILE).textContent); return out; })()`);
		check("bidi: the reviewer's example and the label variant make no link and show no raw bidi control (escaped as U+202E)",
			bidi.example.links === 0 && bidi.label.links === 0 && !bidi.example.raw && !bidi.label.raw && bidi.example.esc.join() === "\u27e8U+202E\u27e9" && bidi.label.esc.join() === "\u27e8U+202E\u27e9"
			&& bidi.example.stray.length === 0 && bidi.label.stray.length === 0, JSON.stringify(bidi));
		check("bidi: no raw control inside code blocks or the hostile entry; another line still links; links are isolated LTR in the CSS",
			!bidi.code.raw && bidi.code.esc.length === 1 && !bidi.hostileRaw && bidi.other.links === 1 && bidi.iso === "isolate ltr", JSON.stringify(bidi));

		// ---- ruling T12-b: the streamed (inert) context shows no "not closed" note -----------------------------------------------------
		const notes = await ev(`(() => { const n = (ctx) => { const out = document.getElementById("out"); out.replaceChildren(); const d = document.createElement("div"); d.className = "rich"; d.append(__rt.renderRich("\`\`\`sh\\necho partial", ctx)); out.append(d); return [...d.querySelectorAll(".rt-note")].map((x) => x.textContent).join("|"); };
			return { chat: n({}), stream: n(__rt.INERT_CTX), frozen: Object.isFrozen(__rt.INERT_CTX) }; })()`);
		check("streaming: INERT_CTX leaves out the 'not closed' note; the chat context keeps it", notes.chat === "the code block was not closed" && notes.stream === "" && notes.frozen, JSON.stringify(notes));

		// ---- code blocks ---------------------------------------------------------------------------------------------------
		const long = Array.from({ length: 20 }, (_, i) => `if true; then echo "line ${i + 1}"; fi # c`).join("\n");
		await ev(`__rt.show("\`\`\`bash\\n" + ${JSON.stringify(long)} + "\\n\`\`\`\\n\\n\`\`\`json\\n{\\"a\\": 1}\\n\`\`\`\\n\\n\`\`\`\\nplain\\n\`\`\`"), true`);
		const code = await ev(`(async () => { const r = document.querySelector("#out .rich"); const blocks = [...r.querySelectorAll(".rt-code")]; const b = blocks[0];
			const label = b.querySelector(".rt-code-lang")?.textContent; const copy = b.querySelector("button.rt-copy"); const wrap = b.querySelector("button.rt-wrap"); const pre = b.querySelector("pre");
			const gutter = b.querySelector(".rt-lines"); const nums = gutter?.textContent;
			const spansOk = [...r.querySelectorAll("span[class^=hl-]")].every((s) => s.childNodes.length === 1 && s.firstChild.nodeType === 3);
			const hlClasses = [...new Set([...b.querySelectorAll("span[class^=hl-]")].map((s) => s.className))].sort();
			const wrap0 = pre.classList.contains("wrap") + ":" + wrap.getAttribute("aria-pressed"); wrap.click(); const wrap1 = pre.classList.contains("wrap") + ":" + wrap.getAttribute("aria-pressed");
			copy.click(); await new Promise((x) => setTimeout(x, 200)); const copied = copy.textContent; let clip = null; try { clip = await navigator.clipboard.readText(); } catch (e) { clip = "read failed: " + e.message; }
			return { n: blocks.length, label, labels: blocks.map((x) => x.querySelector(".rt-code-lang")?.textContent), nums: nums?.split("\\n").length, last: nums?.split("\\n").at(-1),
				shortGutters: blocks.slice(1).map((x) => !!x.querySelector(".rt-lines")), spansOk, hlClasses, wrap0, wrap1, copied, clipOk: clip === ${JSON.stringify(long)}, stray: __rt.stray(r) }; })()`);
		await wait(2200); // measures: the copy button's "copied" reverts to "copy" after its 2 s timer (the runner's 2.2 s)
		const after = await ev(`document.querySelector("#out .rt-copy").textContent`);
		check("code: label, copy, wrap toggle and line numbers on a long block; highlighted spans are text nodes only",
			code.n === 3 && code.label === "bash" && code.labels.join() === "bash,json,text" && code.nums === 20 && code.last === "20" && code.shortGutters.join() === "false,false"
			&& code.spansOk && ["hl-com", "hl-kw", "hl-str"].every((c) => code.hlClasses.includes(c)) && code.wrap0 === "false:false" && code.wrap1 === "true:true"
			&& code.copied === "copied" && code.clipOk && after === "copy" && code.stray.length === 0, JSON.stringify({ ...code, after }));
		const failed = await ev(`(async () => { const r = __rt.show("\`\`\`\\nx\\n\`\`\`"); const real = navigator.clipboard.writeText; navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
			const b = r.querySelector(".rt-copy"); b.click(); await new Promise((x) => setTimeout(x, 100)); navigator.clipboard.writeText = real; return b.textContent; })()`);
		check("code: a failed copy says so", failed === "copy failed", failed);

		// ---- chart fences and the inert context ----------------------------------------------------------------------------------
		const chart = await ev(`(() => { const src = "\`\`\`chart\\n{\\"series\\": [\\"hw.inlet\\"]}\\n\`\`\`";
			const inert = __rt.show(src).querySelector(".rt-code pre code")?.textContent;
			let seen = null; const drawn = __rt.show(src, { chart(spec, raw) { seen = [spec, raw]; const d = document.createElement("div"); d.className = "chart-test"; return d; } }).querySelector(".chart-test") !== null;
			const thrown = __rt.show(src, { chart() { throw new Error("x"); } }).querySelector(".rt-code pre code")?.textContent;
			const bad = __rt.show("\`\`\`chart\\nnot json\\n\`\`\`", { chart() { const d = document.createElement("div"); d.className = "chart-test"; return d; } }).querySelector(".rt-code pre code")?.textContent;
			return { inert, drawn, seen, thrown, bad }; })()`);
		check("chart: with no chart hook (inert context) a chart fence renders as code", chart.inert === `{"series": ["hw.inlet"]}`, JSON.stringify(chart));
		check("chart: a chart hook gets the parsed spec and the raw text and its element is used", chart.drawn && JSON.stringify(chart.seen) === JSON.stringify([{ series: ["hw.inlet"] }, `{"series": ["hw.inlet"]}`]), JSON.stringify(chart.seen));
		check("chart: a hook that throws, or text that is not JSON, falls back to code", chart.thrown === `{"series": ["hw.inlet"]}` && chart.bad === "not json", JSON.stringify(chart));

		// Ruling IA-1: the hook runs only for a CLOSED fence whose info string is exactly `chart`; anything else is plain code.
		const ia1 = await ev(`(() => { const body = "{\\"series\\": [\\"hw.inlet\\"]}"; let calls = 0;
			const ctx = { chart() { calls++; const d = document.createElement("div"); d.className = "chart-test"; return d; } };
			const run = (src) => { calls = 0; const f = __rt.show(src, ctx); return { calls, drawn: f.querySelector(".chart-test") !== null, code: f.querySelector(".rt-code pre code")?.textContent }; };
			return { open: run("\`\`\`chart\\n" + body), upper: run("\`\`\`Chart\\n" + body + "\\n\`\`\`"), caps: run("\`\`\`CHART\\n" + body + "\\n\`\`\`"), extra: run("\`\`\`chart foo\\n" + body + "\\n\`\`\`"), exact: run("\`\`\`chart \\n" + body + "\\n\`\`\`") }; })()`);
		const asCode = (r) => r.calls === 0 && !r.drawn && r.code === `{"series": ["hw.inlet"]}`;
		check("chart (IA-1): an unclosed chart fence is a code block and the hook is not called", asCode(ia1.open), JSON.stringify(ia1.open));
		check("chart (IA-1): Chart, CHART and `chart foo` are code blocks and the hook is not called", asCode(ia1.upper) && asCode(ia1.caps) && asCode(ia1.extra), JSON.stringify([ia1.upper, ia1.caps, ia1.extra]));
		check("chart (IA-1): a closed fence with exactly `chart` (trailing space allowed) calls the hook once", ia1.exact.calls === 1 && ia1.exact.drawn, JSON.stringify(ia1.exact));

		// ---- linkTarget under Chrome's URL parser ------------------------------------------------------------------------------
		const lt = await ev(`({ acc: __rt.LINK_ACCEPT.filter(([u, w]) => __rt.linkTarget(u) !== w).map(([u]) => u), ref: __rt.LINK_REFUSE.filter((u) => __rt.linkTarget(u) !== null).map(String) })`);
		check("linkTarget in Chrome: every accept case gives its href, every refuse case null", lt.acc.length === 0 && lt.ref.length === 0, JSON.stringify(lt));

		// ---- size and time -----------------------------------------------------------------------------------------------------
		const timing = await ev(`(() => { const para = "The **guard** saw \`nothing\` on db-01, see https://example.org/x_(y) and [notes](https://example.org/n).\\n";
			const prose = ("## Section\\n\\n" + para.repeat(6) + "\\n- item one\\n  - nested *two*\\n- [x] three\\n\\n| a | b |\\n|:-|-:|\\n| 1 | 2 |\\n\\n\`\`\`sh\\n" + "echo \\"x $HOME\\" # c\\n".repeat(30) + "\`\`\`\\n\\n").repeat(200).slice(0, 200 * 1024);
			const fence = "\`\`\`ts\\n" + "const a = \\"b\\"; // c\\n".repeat(9000) + "\`\`\`";
			const one = "word ".repeat(40 * 1024);
			// The worst case for the highlighter: three fences just under HL_LIMIT, dense with tokens (about 200 KB in all).
			const dense = ("\`\`\`ts\\n" + "let a = 1; // c\\n".repeat(4000) + "\`\`\`\\n\\n").repeat(3);
			const r = { proseKB: prose.length >> 10, prose: __rt.timeRender(prose), fenceKB: fence.length >> 10, fence: __rt.timeRender(fence), oneKB: one.length >> 10, one: __rt.timeRender(one), denseKB: dense.length >> 10, dense: __rt.timeRender(dense), denseSpans: document.querySelectorAll("#out span[class^=hl-]").length, notes: [...document.querySelectorAll("#out .rt-note")].filter((x) => x.textContent === "not highlighted: this answer holds too much code").length };
			// The 50 ms figures are DOM build and attach only; these add a forced layout (fix round 3), median of 3 each.
			r.proseWithLayout = __rt.timeRender(prose, 3, true); r.fenceWithLayout = __rt.timeRender(fence, 3, true); r.oneWithLayout = __rt.timeRender(one, 3, true); r.denseWithLayout = __rt.timeRender(dense, 3, true);
			return r; })()`);
		check("time: each 200 KB message with a forced layout takes under 150 ms", timing.proseWithLayout < 150 && timing.fenceWithLayout < 150 && timing.oneWithLayout < 150 && timing.denseWithLayout < 150,
			JSON.stringify({ prose: timing.proseWithLayout, fence: timing.fenceWithLayout, one: timing.oneWithLayout, dense: timing.denseWithLayout }));
		check("time: a 200 KB message renders in under 50 ms (median of 5, DOM build and attach)", timing.prose < 50 && timing.fence < 50 && timing.one < 50 && timing.dense < 50 && timing.denseSpans <= 24000 && timing.notes === 2, JSON.stringify(timing));
		// Task 13: 200 KB of ids and a fleet name with every hook set: at most CHIP_CAP (200) chip buttons, one find button, the rest
		// text, inside the same 50 ms budget; the chips and the find button stay in the fixed element and attribute sets, and a click
		// hands the hook the id or name. The activity strip's INERT_CTX makes no control from the same text.
		const chips = await ev(`(() => { const src = "m1 p-abcdef1234 db-01 m12. ".repeat(8000).slice(0, 200 * 1024);
			const ms = __rt.timeRender(src, 5, false, __rt.HOOKS), msL = __rt.timeRender(src, 3, true, __rt.HOOKS);
			const holder = __rt.show(src, __rt.HOOKS);
			const r = { kb: src.length >> 10, ms, msL, chips: holder.querySelectorAll("button.rt-chip").length, finds: holder.querySelectorAll("button.rt-find").length, stray: __rt.stray(holder) };
			__rt.HOOKS.calls.length = 0;
			holder.querySelector('.rt-chip[data-kind="plan"]').click(); holder.querySelector('.rt-chip[data-kind="memory"]').click(); holder.querySelector(".rt-find").click();
			r.calls = __rt.HOOKS.calls.join();
			r.find = holder.querySelector(".rt-find").textContent + "|" + holder.querySelector(".rt-find").getAttribute("aria-label");
			r.inert = __rt.show(src, __rt.INERT_CTX).querySelectorAll("button, a").length;
			return r; })()`);
		check("chips (Task 13): 200 KB of ids renders at most 200 chips and one find button, under 50 ms (150 ms with layout), fixed sets only",
			chips.chips === 200 && chips.finds === 1 && chips.ms < 50 && chips.msL < 150 && chips.stray.length === 0 && chips.inert === 0, JSON.stringify({ ...chips, stray: chips.stray.slice(0, 5) }));
		check("chips (Task 13): a click hands the hook the id or the name; the find button says what it is",
			chips.calls === "plan:p-abcdef1234,memory:m1,find:db-01" && chips.find === "find db-01|find db-01 in the fleet search", JSON.stringify({ calls: chips.calls, find: chips.find }));
		const MB = 1 << 20;
		const big = await ev(`(() => { const out = {}; const cases = { brackets: "[".repeat(${MB}), stars: "*a ".repeat(${MB / 3}), quotes: Array.from({ length: 3000 }, (_, i) => ">".repeat(i + 1) + " q").join("\\n"),
			lists: Array.from({ length: 2000 }, (_, i) => " ".repeat(i * 2) + "- x").join("\\n"), hostile: __rt.RICH_HOSTILE.repeat(Math.ceil(${MB} / __rt.RICH_HOSTILE.length)), fence: "\`\`\`sh\\n" + "\\"".repeat(${MB}),
			hostileProse: __rt.RICH_HOSTILE.split("\`\`\`")[0].repeat(Math.ceil(${MB} / __rt.RICH_HOSTILE.split("\`\`\`")[0].length)), fenceHl: "\`\`\`sh\\n" + "\\\\\\"'".repeat(20000) };
			for (const [k, v] of Object.entries(cases)) { const t = performance.now(); let err = null; let r = null; try { r = __rt.show(v); } catch (e) { err = e.message; } out[k] = { ms: Math.round(performance.now() - t), err, stray: r ? __rt.stray(r).length : -1, keep: !r ? false : k === "lists" ? (r.textContent.match(/x/g) ?? []).length === 2000 : r.textContent.length >= v.replace(/^\`\`\`sh\\n/, "").length * 0.5 }; }
			return out; })()`);
		check("time: 1 MB pathological inputs render in under 1000 ms each, no throw, only fixed elements, text kept", Object.values(big).every((x) => x.ms < 1000 && !x.err && x.stray === 0 && x.keep), JSON.stringify(big));
		// ---- review I1/I2: 64 KB adversarial code blocks render quickly ----------------------------------------------------------
		const adv = await ev(`(() => { const BS = String.fromCharCode(92), K = 65536 - 16, f = (u) => u.repeat(Math.floor(K / u.length)); const r = {};
			for (const [k, info, body] of [["jsonQB", "json", f('"' + BS)], ["yamlSQB", "yaml", f("'" + BS)], ["tsTick", "ts", f(String.fromCharCode(96) + BS)], ["logDots", "log", f("a.")], ["logDash", "text", f("a-")]]) {
				const src = "\`\`\`" + info + "\\n" + body + "\\n\`\`\`"; __rt.show(src); const t = performance.now(); __rt.show(src); r[k] = performance.now() - t; } return r; })()`);
		check("time: 64 KB adversarial code blocks (lone backslashes, dotted runs) render in under 20 ms each", Object.values(adv).every((ms) => ms < 20), JSON.stringify(adv));
		// ---- fix round 2: bidi escapes are one span per run, capped per message, and fast ------------------------------------------
		const runs = await ev(`(() => { const R = __rt.RLO, LRI = String.fromCharCode(0x2066), BIDI = /[\\u202a-\\u202e\\u2066-\\u2069\\u200e\\u200f\\u061c]/;
			const r1 = __rt.show("a" + R.repeat(200) + "b " + R + R + LRI + " c"); const one = [...r1.querySelectorAll("span.rt-bidi")].map((x) => x.textContent);
			const K = 200 * 1024; const all = R.repeat(K), alt = ("a" + R).repeat(K / 2), altCode = "\`\`\`ts\\n" + ("a" + R).repeat(K / 2) + "\\n\`\`\`";
			const res = { one, raw1: BIDI.test(r1.textContent) };
			for (const [k, v] of Object.entries({ all, alt, altCode })) { res[k] = __rt.timeRender(v); const h = document.querySelector("#out .rich"); res[k + "Spans"] = h.querySelectorAll("span.rt-bidi").length; res[k + "Raw"] = BIDI.test(h.textContent); res[k + "Stray"] = __rt.stray(h).length; }
			res.altEscapes = document.querySelector("#out .rich").textContent.split(String.fromCharCode(0x27e8) + "U+202E" + String.fromCharCode(0x27e9)).length - 1; return res; })()`);
		check("bidi: one escape span per run of controls, with its count or its groups", runs.one.join("|") === "\u27e8U+202E \u00d7200\u27e9|\u27e8U+202E \u00d72 U+2066\u27e9" && !runs.raw1, JSON.stringify(runs.one));
		check("bidi: 200 KB of U+202E and 200 KB alternating control/letter each build in under 50 ms, escape spans capped, no raw control, no plain-text escape past the cap",
			runs.all < 50 && runs.alt < 50 && runs.altCode < 50 && runs.allSpans === 1 && runs.altSpans <= 2000 && runs.altCodeSpans <= 2000 && !runs.allRaw && !runs.altRaw && !runs.altCodeRaw
			&& runs.allStray + runs.altStray + runs.altCodeStray === 0 && runs.altEscapes === 2000, JSON.stringify(runs));

		// ---- fix round 3: past the cap, controls are dropped with one note; build + forced layout stays fast -----------------------
		const drop = await ev(`(() => { const R = __rt.RLO, LRI = String.fromCharCode(0x2066), BIDI = /[\\u202a-\\u202e\\u2066-\\u2069\\u200e\\u200f\\u061c]/, K = 200 * 1024;
			const res = {};
			for (const [k, v] of Object.entries({ aR: ("a" + R).repeat(K / 2), aRL: ("a" + R + LRI).repeat(Math.floor(K / 3)), pure: R.repeat(K) })) {
				res[k] = __rt.timeRender(v, 3, true); const h = document.querySelector("#out .rich");
				res[k + "Spans"] = h.querySelectorAll("span.rt-bidi").length; res[k + "Raw"] = BIDI.test(h.textContent);
				res[k + "Notes"] = [...h.querySelectorAll("div.rt-note.rt-bidi-note")].map((x) => x.textContent); res[k + "Stray"] = __rt.stray(h).length; }
			const small = __rt.show("a" + R + "b"); res.smallNotes = small.querySelectorAll(".rt-bidi-note").length;
			const past = __rt.show(("a" + R).repeat(2100) + "\\n\\n" + "[lab" + R + "el](https://example.org/x) and https://example.org/y " + R + "\\n\\nclean https://example.org/z");
			res.pastLinks = [...past.querySelectorAll("a")].map((a) => a.getAttribute("href")); res.pastNote = past.querySelector(".rt-bidi-note")?.textContent;
			return res; })()`);
		check("bidi: past the cap the controls are dropped with ONE note counting them; no raw control; spans capped",
			drop.aRSpans === 2000 && drop.aRNotes.join() === "100400 more direction-control characters were removed" && drop.aRLSpans === 2000 && drop.aRLNotes.length === 1
			&& drop.pureSpans === 1 && drop.pureNotes.length === 0 && drop.smallNotes === 0 && !drop.aRRaw && !drop.aRLRaw && !drop.pureRaw && drop.aRStray + drop.aRLStray + drop.pureStray === 0, JSON.stringify(drop));
		check("bidi: a dropped control still blocks a link on its line range; a clean line still links", drop.pastLinks.join() === "https://example.org/z" && drop.pastNote === "102 more direction-control characters were removed", JSON.stringify({ links: drop.pastLinks, note: drop.pastNote }));
		check("time: 200 KB of a<RLO>, a<RLO><LRI> and pure U+202E each build AND lay out in under 150 ms", drop.aR < 150 && drop.aRL < 150 && drop.pure < 150, JSON.stringify({ aR: drop.aR, aRL: drop.aRL, pure: drop.pure }));

		check("page: no exception, error log or dialog", problems.length === 0 && dialogs.length === 0, [...problems, ...dialogs].join(" | "));
	} finally {
		server.close();
	}
});
