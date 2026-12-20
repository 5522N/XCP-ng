// p3-t15.spec.mjs: ui-test.mjs 4321-4635, Atlas phase 2 Task 15: rich entries, tool cards, chart blocks and motion in the
// transcript, the spec's parity table, and Task 15's fix round 1. The fixture conversations (mock-api.js): "rich" (Task 12's
// RICH_EVERY and RICH_HOSTILE, a 20-line code block, a tool call whose arguments run past 120 characters, its JSON result and an
// owner line full of markdown characters), "charts" (Task 14's absolute, relative and unknown blocks and a paragraph that only CLAIMS
// the console's provenance) and "charts-seven" (seven blocks in one entry).
//
// One test per old t3section; the two that continued the page before ("compaction: folded card" from rich, "chart: the activity
// strip stays inert" from charts) load that page themselves. Waits: the loads' settles became the ready rule, and settles before a
// read whose state arrives by itself became p.until; KEPT, each commented: the reads timed inside the mock's metricsDelay windows (a
// block still "loading" at 700 ms of a 1.5 s delay, "drawn" after it), the scroll steps that bring each chart block into view (an
// IntersectionObserver must see it), the pane hidden while data lands, and the motion reads two frames after an insertion.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { RICH_HOSTILE_KEEP } from "../../../richtext-fixtures.js";

const DEV = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."); // web-dev
const T15_U1 = "00000011-0000-4000-8000-000000000011", T15_U2 = "00000012-0000-4000-8000-000000000012"; // chart-fixtures.js's uuids
const t15entry = (id) => `document.querySelector('#transcript [data-id="${id}"]')`;

/** Task 15's helpers (ui-test.mjs 4331-4334), with their own fixed settles as in the runner. */
function t15(con, h) {
	const { ev, wait } = con;
	return {
		/** Open a fixture conversation through the switcher (as t9open, the switcher shown first). */
		open: async (name, ms = 1500) => { await ev(`document.querySelector("#conv-switch").click(), true`); await wait(200); await h.t9open(name, ms); },
		/** The chart frames and fallbacks of the transcript on show, in order: their data-chart states. */
		states: () => ev(`[...document.querySelectorAll("#transcript figure.chartblock, #transcript [data-chart=fallback]")].map((f) => f.dataset.chart)`),
	};
}
const shot = async (page, name) => { if (process.env.UI_SHOT_DIR) await page.screenshot({ path: join(process.env.UI_SHOT_DIR, name) }); };

test("richtext: the rich conversation", mockChecks(
	"richtext: the fixture conversation 'rich' is open",
	"richtext: headings, nested lists, table alignment, task boxes (.task.done/.task.open kept), quote, strikethrough and code render; no innerHTML used",
	"richtext: a [label](url) shows the label as text and the full URL as the link, new tab, noopener noreferrer",
	"richtext: the hostile entry makes no link to a private, loopback or broker host, no img, no script ran (window.__xss unset), and its text is all still there",
	"code: label, copy, wrap toggle and line numbers on a long block; highlighted spans are text nodes only",
	"tool calls: collapsed card with a 120-character summary; expand shows highlighted JSON",
	"user entries stay plain text (markdown characters shown as typed)"), async ({ con, context, page, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const d0 = con.dialogs.length;
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=rich");
	await p.until(() => ev(`!!${t15entry(6)}`), (v) => v === true); // (part of the runner's 3000 ms: the fixture's six entries are drawn)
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
		hostile.xss === undefined && hostile.imgs === 0 && hostile.links.every((x) => !privateHost.test(x) && !x.includes(":8471")) && hostile.missing.length === 0 && con.dialogs.length === d0,
		JSON.stringify(hostile).slice(0, 400));
	// The 20-line block of entry 4: language label, line numbers, wrap toggle, copy (headless Chrome needs focus emulation for the
	// Clipboard API; a refusal must say "copy failed", never stay silent).
	await p.cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
	await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {}); // (the runner's Browser.grantPermissions, its failure ignored too)
	const code = await ev(`(async () => { const b = ${t15entry(4)}.querySelector(".rt-code"); const pre = b.querySelector("pre"), wrap = b.querySelector("button.rt-wrap"), copy = b.querySelector("button.rt-copy");
		const nums = b.querySelector(".rt-lines")?.textContent ?? ""; const spansOk = [...b.querySelectorAll("span[class^=hl-]")].every((s) => s.childNodes.length === 1 && s.firstChild.nodeType === 3);
		const classes = [...new Set([...b.querySelectorAll("span[class^=hl-]")].map((s) => s.className))];
		const w0 = pre.classList.contains("wrap") + ":" + wrap.getAttribute("aria-pressed"); wrap.click(); const w1 = pre.classList.contains("wrap") + ":" + wrap.getAttribute("aria-pressed"); wrap.click();
		copy.click(); await new Promise((x) => setTimeout(x, 300));
		return { label: b.querySelector(".rt-code-lang")?.textContent, nums: nums.split("\\n").length, last: nums.split("\\n").at(-1), spansOk, classes, w0, w1, copied: copy.textContent }; })()`);
	check("code: label, copy, wrap toggle and line numbers on a long block; highlighted spans are text nodes only",
		code.label === "bash" && code.nums === 20 && code.last === "20" && code.spansOk && ["hl-com", "hl-kw", "hl-str"].every((c) => code.classes.includes(c)) && code.w0 === "false:false" && code.w1 === "true:true"
		&& ["copied", "copy failed"].includes(code.copied), JSON.stringify(code));
	await p.cdp("Emulation.setFocusEmulationEnabled", { enabled: false });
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
	await shot(page, "t15-rich-atlas.png");
});

test("compaction: folded card", mockChecks("compaction: folded card"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), T = t15(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=rich"); // (precondition, the runner's previous section: rich on show)
	await T.open("ops");
	const c = await ev(`(() => { const d = document.querySelector("#transcript .msg.compaction"); return { tag: d?.tagName, open: d?.open, label: d?.querySelector("summary.label")?.textContent ?? "" }; })()`);
	check("compaction: folded card", c.tag === "DETAILS" && c.open === false && /^earlier conversation compacted/.test(c.label), JSON.stringify(c));
});

// ---- chart blocks in the transcript (Task 14's checks through the real chat.js; ruling T9-e)
test("chart: the charts conversation", mockChecks(
	"chart: drawn inside the console's own frame with the provenance caption; the data came from the metrics route (metricsLog), not the text",
	"chart: a relative block says it is a live window drawn now",
	"chart: an unknown series falls back to the JSON as code",
	"chart: model text claiming 'drawn by the console' in a paragraph has no frame"), async ({ con, context, page, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	// (a fresh page: window.__mock.metricsLog holds this page's metrics reads only, the list read included)
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=charts");
	// Every block of this short conversation is on show, so all of them load; scroll each into view to be sure.
	for (const id of [2, 3, 4]) { await ev(`(${t15entry(id)}?.scrollIntoView({ block: "center" }), true)`); await wait(500); } // (the runner's scroll steps: each block seen)
	// (the runner's 1500 ms: both drawable blocks have drawn)
	await p.until(() => ev(`[...document.querySelectorAll("#transcript figure.chartblock")].map((f) => f.dataset.chart).join()`), (s) => s === "drawn,drawn");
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
	if (process.env.UI_SHOT_DIR) { await ev(`(${t15entry(2)}.scrollIntoView({ block: "start" }), true)`); await wait(300); await shot(page, "t15-charts-atlas.png"); }
});

test("chart: seven in one view", mockChecks(
	"chart: a kept view's waiting block still draws after switching away and back",
	"chart: at most 6 fetched in one view; the 7th offers draw",
	"chart: 'draw' fetches the 7th on the owner's click"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h), T = t15(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=charts-seven"); // (a fresh page: a fresh metricsLog)
	// Opened at the bottom: the first block is out of view and waits. Switch away and back (the view is kept): it must still draw once
	// it comes into view (the scope is kept with the view, not reset on every open).
	const first0 = await ev(`document.querySelector("#transcript figure.chartblock")?.dataset.chart ?? null`);
	await T.open("ops", 1200); await T.open("charts-seven", 1200);
	await ev(`(document.querySelector("#transcript figure.chartblock").scrollIntoView({ block: "center" }), true)`);
	const first1 = await p.read(1800, () => ev(`document.querySelector("#transcript figure.chartblock")?.dataset.chart ?? null`), (v) => v === "drawn"); // (the runner's 1800 ms)
	check("chart: a kept view's waiting block still draws after switching away and back", first0 === "waiting" && first1 === "drawn", `${first0} → ${first1}`);
	for (let i = 0; i < 7; i++) { await ev(`([...document.querySelectorAll("#transcript figure.chartblock")][${i}]?.scrollIntoView({ block: "center" }), true)`); await wait(450); } // (the runner's scroll steps: each block seen)
	// (the runner's 1200 ms: the six reads have landed and the 7th is capped)
	const st = await p.until(T.states, (s) => s.length === 7 && s.slice(0, 6).every((x) => x === "drawn") && s[6] === "capped");
	const reads = (await ev(`window.__mock.metricsLog.slice()`)).filter((q) => q.includes("series=")).length;
	check("chart: at most 6 fetched in one view; the 7th offers draw", st.length === 7 && st.slice(0, 6).every((s) => s === "drawn") && st[6] === "capped" && reads === 6
		&& (await ev(`!![...document.querySelectorAll("#transcript figure.chartblock")][6].querySelector("button.chartblock-draw")`)), `${st.join()} · ${reads} reads · ${(await ev(`window.__mock.metricsLog.filter((q) => q.includes("series=")).map((q) => decodeURIComponent(q.split("&")[0]))`)).join(" ")}`);
	await ev(`[...document.querySelectorAll("#transcript figure.chartblock")][6].querySelector("button.chartblock-draw").click(), true`);
	await p.until(async () => (await T.states())[6], (v) => v === "drawn"); // (the runner's 1500 ms)
	check("chart: 'draw' fetches the 7th on the owner's click", (await T.states())[6] === "drawn" && (await ev(`window.__mock.metricsLog.filter((q) => q.includes("series=")).length`)) === 7);
});

test("chart: growth in place (ruling T9-e)", mockChecks(
	"chart: a block that grows when its data lands keeps a reader at the bottom at the bottom",
	"chart: a block growing above a reader who scrolled up leaves the line they read where it was"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context });
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=charts");
	await ev(`(${h.T9}.scrollTop = ${h.T9}.scrollHeight, true)`); await wait(800); // (the runner's settle: at the bottom, the blocks there drawn)
	// A reader at the bottom: a new entry with a relative block arrives, loads while it is on show and grows when its data lands.
	// MEASURES: "loading" is read 700 ms into the mock's 1.5 s metrics delay, "drawn" 2.2 s later, as the runner.
	await ev(`window.__mock.metricsDelay(1500)`);
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: "The controller now:\\n\\n\`\`\`chart\\n{\\"series\\": [\\"hw.ctrl\\"], \\"range\\": \\"1h\\"}\\n\`\`\`" }] }])`);
	await wait(700);
	const mid = { bottom: await h.t9atBottom(), state: await ev(`[...document.querySelectorAll("#transcript figure.chartblock")].at(-1)?.dataset.chart ?? null`) };
	await wait(2200);
	const end = { bottom: await h.t9atBottom(), state: await ev(`[...document.querySelectorAll("#transcript figure.chartblock")].at(-1)?.dataset.chart ?? null`) };
	check("chart: a block that grows when its data lands keeps a reader at the bottom at the bottom", mid.state === "loading" && mid.bottom && end.state === "drawn" && end.bottom, JSON.stringify({ mid, end }));
	// A reader scrolled up: a block starts loading at the bottom, a long answer pushes it up out of view, the reader scrolls up a little
	// (still below the block), and the block's growth above them must not move what they read.
	// MEASURES: the steps run inside the mock's 2.5 s delay (700 + 700 + 400 ms), then 2.8 s for the data to land, as the runner.
	await ev(`window.__mock.metricsDelay(2500)`);
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: "The inlet now:\\n\\n\`\`\`chart\\n{\\"series\\": [\\"hw.inlet\\"], \\"range\\": \\"1h\\"}\\n\`\`\`" }] }])`);
	await wait(700);
	const long = Array.from({ length: 70 }, (_, i) => `Line ${i + 1} of a long answer about the inlet.`).join("\n\n");
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(long)} }] }])`);
	await wait(700);
	await ev(`(${h.T9}.scrollTop = ${h.T9}.scrollTop - 160, true)`); await wait(400);
	const ref = () => ev(`(() => { const t = ${h.T9}, top = t.getBoundingClientRect().top; const ps = [...([...t.querySelectorAll(".msg.agent")].at(-1)?.querySelectorAll(".body p") ?? [])];
		const p = ps.find((x) => x.getBoundingClientRect().top >= top); const fig = [...t.querySelectorAll("figure.chartblock")].at(-1);
		return { text: p?.textContent ?? null, off: p ? Math.round(p.getBoundingClientRect().top - top) : null, figAbove: fig ? fig.getBoundingClientRect().bottom < top : null, state: fig?.dataset.chart ?? null }; })()`);
	const r0 = await ref();
	await wait(2800);
	const r1 = await ref();
	await ev(`window.__mock.metricsDelay(0)`);
	check("chart: a block growing above a reader who scrolled up leaves the line they read where it was",
		r0.state === "loading" && r0.figAbove === true && r1.state === "drawn" && r0.text !== null && r1.text === r0.text && Math.abs(r1.off - r0.off) <= 2 && !(await h.t9atBottom()), JSON.stringify({ r0, r1 }));
});

test("chart: the activity strip stays inert", mockChecks("chart: the activity strip's partial keeps a closed chart fence as code"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=charts"); // (precondition, the runner's previous section: charts on show)
	await ev(`window.__mock.streamRun("charts", [{ at: 0, busy: true, partial: "Drawing:\\n\\n\`\`\`chart\\n{\\"series\\": [\\"hw.inlet\\"], \\"range\\": \\"1h\\"}\\n\`\`\`\\n" }])`);
	const s = await p.until(() => ev(`(() => { const p = document.querySelector("#act-partial"); return { frames: p ? p.querySelectorAll("figure, [data-console-chart]").length : -1, code: p?.querySelector("pre code")?.textContent ?? "" }; })()`),
		(x) => x.code.includes("hw.inlet")); // (the runner's 600 ms: the partial is drawn)
	check("chart: the activity strip's partial keeps a closed chart fence as code", s.frames === 0 && s.code.includes("hw.inlet"), JSON.stringify(s));
	await ev(`window.__mock.streamRun("charts", [{ at: 0, busy: false }])`);
});

// ---- motion (spec §5.4): an arriving entry fades and rises over 160 ms; nothing under the switch or reduced motion
test("motion: entries", mockChecks(
	"motion: a new entry animates (transition-duration 160ms) and not under prefers-reduced-motion or with the switch off (0s)",
	"motion: a conversation's backlog does not animate when it opens",
	"motion: the new-entries pill slides in (160 ms, from transparent), and not with the switch off"), async ({ con, context, page, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h), T = t15(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	// A MutationObserver reads each added entry's transition at the moment it is inserted (the "enter" class lasts 400 ms).
	await ev(`(() => { window.__t15enter = []; new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1 && n.dataset.id) { const rec = { cls: n.className, td: getComputedStyle(n).transitionDuration, op: getComputedStyle(n).opacity, op1: null }; window.__t15enter.push(rec); requestAnimationFrame(() => requestAnimationFrame(() => { rec.op1 = Number(getComputedStyle(n).opacity); })); } }).observe(${h.T9}, { childList: true }); return true; })()`);
	// (the runner's 900 ms: the entry lands and its two-frame opacity read has run; kept as a wait: the record is complete only then)
	const add = async (text) => { await ev(`(window.__t15enter.length = 0, window.__mock.streamRun("ops", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(text)} }] }]))`); await wait(900); return ev(`window.__t15enter.slice()`); };
	const on = await add("Motion on.");
	await h.blur(); await p.key("."); const off = await add("Motion off."); await p.key(".");
	await page.emulateMedia({ reducedMotion: "reduce" }); await wait(200); // (the runner's Emulation.setEmulatedMedia, and its 200 ms)
	const reduced = await add("Reduced motion.");
	await page.emulateMedia({ reducedMotion: null }); await wait(200);
	const later = await ev(`[...${h.T9}.querySelectorAll("[data-id]")].at(-1).className`);
	const zero = (x) => /^0s(, 0s)*$/.test(x?.[0]?.td ?? "");
	check("motion: a new entry animates (transition-duration 160ms) and not under prefers-reduced-motion or with the switch off (0s)",
		on.length === 1 && /\benter\b/.test(on[0].cls) && /^0\.16s(, 0\.16s)*$/.test(on[0].td) && zero(off) && zero(reduced) && !/\benter\b/.test(later)
		// (final review E3, TST-9: the EFFECT too: two frames in, the new entry is still fading in (opacity below 1), and with the
		// switch off or reduced motion it is already fully shown)
		&& on[0].op1 !== null && on[0].op1 < 1 && off[0]?.op1 === 1 && reduced[0]?.op1 === 1, JSON.stringify({ on, off, reduced, later }));
	// The backlog of a conversation opened afresh never animates.
	await ev(`(window.__t15enter.length = 0, true)`); await T.open("triage", 1200);
	const backlog = await ev(`window.__t15enter.filter((x) => /\\benter\\b/.test(x.cls)).length`);
	check("motion: a conversation's backlog does not animate when it opens", backlog === 0, String(backlog));
	// The "N new" pill slides in (a transition on opacity and transform), and not with the switch off.
	await T.open("ops", 1200);
	const pill = await ev(`(() => { const p = document.querySelector("#new-pill"); p.hidden = false; const a = getComputedStyle(p).transitionDuration; p.hidden = true; return a; })()`);
	await h.blur(); await p.key("."); const pillOff = await ev(`(() => { const p = document.querySelector("#new-pill"); p.hidden = false; const a = getComputedStyle(p).transitionDuration; p.hidden = true; return a; })()`); await p.key(".");
	// (final review E3, T15 M6: and the slide's start really differs from its end: the @starting-style rule for the pill exists and
	// starts it transparent)
	const pillStart = await ev(`(() => { const out = []; const walk = (rules) => { for (const r of rules) { if (r.constructor?.name === "CSSStartingStyleRule") for (const c of r.cssRules) if (/new-pill/.test(c.selectorText ?? "")) out.push(c.style.opacity); if (r.cssRules) walk(r.cssRules); } }; for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch {} } return out.join(","); })()`);
	check("motion: the new-entries pill slides in (160 ms, from transparent), and not with the switch off", /^0\.16s(, 0\.16s)*$/.test(pill) && /^0s(, 0s)*$/.test(pillOff) && pillStart.split(",").includes("0"), `${pill} / ${pillOff} · starting opacity ${pillStart || "none"}`);
});

// ---- parity: the spec's parity table (§9, with §12 001-06), one check per row, each asserting presence plus one action
test("parity table", mockChecks(
	"parity table: tabs keep their keys; N B L D A M sit under More, which opens them too",
	"parity table: the switcher holds the rail's actions (list, archived, select, new) and opens a conversation",
	"parity table: approvals are cards in the reviews tray (deny on the card, approval on the broker page) plus the dock's one-line strip",
	"parity table: the inspector sits in the dock with its eight sections; 3 picks the third, ] the next guest",
	"parity table: Z hides the dock and brings it back",
	"parity table: the theme cycles atlas → light → dark → atlas; density switches default and back",
	"parity table: health and lock chips in the header; H opens the Host view",
	"parity table: Explain this: the Watch feed's [?] opens the explanation panel",
	"parity table: Digest shows its sections",
	"parity table: Audit shows the verification and the records",
	"parity table: Memory shows the confirmed entries",
	"parity table: Backups shows its jobs, runs and restore proofs",
	"parity table: Log shows LOG.md's entries",
	"parity table: E opens Environment with the 3D map"), async ({ con, context, check, checkPoll }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h), T = t15(con, h);
	await con.go("#theme=atlas&tab=environment&dock=agent&conv=ops");
	await h.blur();
	// Tabs: every view by its key (the keyboard parity above presses each); N B L D A M also sit under More, and an item there opens its view.
	await ev(`document.querySelector("#more-btn").click(), true`); await wait(200); // (the runner's settle: the menu opens)
	const more = await ev(`[...document.querySelectorAll("#more-menu button.nav-item")].map((b) => b.dataset.tab).join()`);
	await ev(`document.querySelector('#more-menu button[data-tab="backups"]').click(), true`);
	const viaMore = await p.read(500, h.viewNow, (v) => v === "backups"); await h.blur(); await p.key("m"); // (the runner's 500 ms)
	await checkPoll("parity table: tabs keep their keys; N B L D A M sit under More, which opens them too", async () => more === "network,backups,log,digest,audit,memory" && viaMore === "backups" && (await h.viewNow()) === "memory", true,
		{ detail: () => `${more} · ${viaMore}` }); // (the runner's 400 ms after M)
	// The conversation rail's actions in the switcher: list, archived list, select, new conversation; opening a row switches.
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(300); // (the runner's settle: the switcher opens)
	const sw = await ev(`(() => ({ rows: document.querySelectorAll("#conv-list button.conv").length, archived: !!document.querySelector("#conv-archived summary"), select: [...document.querySelectorAll("#conv-tools button")].some((b) => /select/.test(b.textContent)), form: !!document.querySelector("#new-conv #new-conv-name") }))()`);
	await h.t9open("triage", 1000);
	check("parity table: the switcher holds the rail's actions (list, archived, select, new) and opens a conversation", sw.rows >= 4 && sw.archived && sw.select && sw.form && (await ev(`document.querySelector("#conv-title").textContent`)) === "triage", JSON.stringify(sw));
	await T.open("ops", 1000);
	// Approvals: the reviews tray holds the same cards and actions (deny on the card, approval only on the broker's page).
	await ev(`document.querySelector("#reviews-btn").click(), true`);
	const TRAY = `(() => { const c = document.querySelector('#reviews-tray #approvals .plan[data-plan="p-7f31aa00bb"]'); return { card: !!c, deny: !!c && [...c.querySelectorAll("button")].some((b) => b.textContent === "deny"), broker: !!c && [...c.querySelectorAll("a")].some((a) => /^http:\\/\\/localhost:8471\\/approve\\/p-7f31aa00bb$/.test(a.getAttribute("href") ?? "")), strip: !!document.querySelector("#review-strip") }; })()`;
	const tray = await p.read(400, () => ev(TRAY), (x) => x.card && x.deny && x.broker && x.strip); // (the runner's 400 ms)
	await p.key("Escape"); await wait(200); // (the runner's settle: the tray shuts)
	check("parity table: approvals are cards in the reviews tray (deny on the card, approval on the broker page) plus the dock's one-line strip", tray.card && tray.deny && tray.broker && tray.strip, JSON.stringify(tray));
	// The inspector: in the dock, the same sections, keys 1-8 and [ ].
	await h.blur(); await p.key("f");
	await p.until(h.viewNow, (v) => v === "fleet"); await wait(200); // (the runner's 500 ms: the fleet view drawn)
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`);
	await p.until(con.inspTitle, (v) => v === "db-01"); // (the runner's 400 ms)
	await h.blur(); await p.key("i");
	await p.until(con.dockMode, (v) => v === "inspector"); // (the runner's 300 ms)
	const secs = await ev(`document.querySelectorAll("#insp-dock [role=tab][id^=itab-]").length`);
	await p.key("3");
	const thirdWant = await ev(`document.querySelectorAll("#insp-dock [role=tab]")[2]?.id ?? "none"`); // (final review E3, T15 M5)
	const third = await p.read(300, () => ev(`document.querySelector("#insp-dock [role=tab][aria-selected=true]")?.id ?? null`), (v) => v === thirdWant); // (the runner's 300 ms)
	const order = await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm)`);
	const nextWant = order[order.indexOf("db-01") + 1] ?? null; // (T15 M5: the row after db-01 in the fleet's own order)
	await p.key("]");
	const next = await p.read(400, con.inspTitle, (v) => v === nextWant); // (the runner's 400 ms)
	check("parity table: the inspector sits in the dock with its eight sections; 3 picks the third, ] the next guest", secs === 8 && third === thirdWant && thirdWant !== "none" && !!nextWant && next === nextWant && (await con.dockMode()) === "inspector", `${secs} ${third}/${thirdWant} ${next}/${nextWant}`);
	// Focus mode: Z hides the dock.
	await h.blur(); await p.key("z"); const zOff = await con.paneShown("dock"); await p.key("z");
	check("parity table: Z hides the dock and brings it back", zOff === false && (await con.paneShown("dock")) === true);
	// Theme cycles three; density unchanged (the account menu's switch).
	const themes = [await ev(`document.documentElement.dataset.theme`)];
	for (let i = 0; i < 3; i++) { await ev(`document.querySelector("#theme").click(), true`); await wait(150); themes.push(await ev(`document.documentElement.dataset.theme`)); } // (the runner's 150 ms per step)
	await ev(`document.querySelector("#account-btn").click(), true`); await wait(150);
	await ev(`document.querySelector('#account-menu .seg-opt[data-density="default"]').click(), true`); await wait(150); const dens = await ev(`document.documentElement.dataset.density`);
	await ev(`document.querySelector('#account-menu .seg-opt[data-density="compact"]').click(), true`); await wait(150);
	await p.key("Escape"); await wait(150);
	check("parity table: the theme cycles atlas → light → dark → atlas; density switches default and back", themes.join() === "atlas,light,dark,atlas" && dens === "default" && (await ev(`document.documentElement.dataset.density`)) === "compact", `${themes.join()} · ${dens}`);
	// Host: the header's health and lock chips; H opens the Host view with its hardware section.
	const chips = await ev(`({ health: document.querySelector("#chip-health")?.textContent ?? "", lock: document.querySelector("#chip-lock")?.textContent ?? "" })`);
	await h.blur(); await p.key("h");
	await checkPoll("parity table: health and lock chips in the header; H opens the Host view", async () => /^health · \d+\/\d+$/.test(chips.health) && /^lock · /.test(chips.lock) && (await h.viewNow()) === "host" && (await ev(`document.querySelectorAll("#tab-host #hw .hw-sensor").length`)) > 0, true,
		{ detail: JSON.stringify(chips) }); // (the runner's 1500 ms)
	// The views whose content is unchanged, restyled: one check each, content present.
	await h.blur(); await p.key("w");
	await p.until(() => ev(`document.querySelectorAll("#tab-watch .log-entry .ex-q").length`), (n) => n > 0); // (the runner's 1200 ms: the Watch feed drawn)
	await ev(`[...document.querySelectorAll("#tab-watch .log-entry .ex-q")][0]?.click(), true`);
	await checkPoll("parity table: Explain this: the Watch feed's [?] opens the explanation panel", async () => (await ev(`document.querySelectorAll("#tab-watch .ex-q").length`)) > 0 && (await ev(`!!document.querySelector("#ex-panel")`)) === true, true); // (the runner's 1200 ms)
	await p.key("Escape"); await h.blur(); await p.key("d");
	await checkPoll("parity table: Digest shows its sections", async () => (await h.viewNow()) === "digest" && (await ev(`document.querySelectorAll("#tab-digest .dg-sec").length`)) > 0, true); // (the runner's 1500 ms)
	await h.blur(); await p.key("a");
	await checkPoll("parity table: Audit shows the verification and the records", async () => (await h.viewNow()) === "audit" && (await ev(`!!document.querySelector("#au-verify")`)) && (await ev(`document.querySelectorAll("#audit tr.au-row").length`)) > 0, true); // (the runner's 1500 ms)
	await h.blur(); await p.key("m");
	await checkPoll("parity table: Memory shows the confirmed entries", async () => (await h.viewNow()) === "memory" && (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) > 0, true); // (the runner's 1500 ms)
	await h.blur(); await p.key("b");
	await checkPoll("parity table: Backups shows its jobs, runs and restore proofs", async () => (await h.viewNow()) === "backups" && (await ev(`document.querySelectorAll("#tab-backups #restores .rp-card").length`)) > 0, true); // (the runner's 1500 ms)
	await h.blur(); await p.key("l");
	await checkPoll("parity table: Log shows LOG.md's entries", async () => (await h.viewNow()) === "log" && (await ev(`(document.querySelector("#tab-log")?.textContent ?? "").length`)) > 200, true); // (the runner's 1500 ms)
	// Environment: E opens the view with the 3D map.
	await h.blur(); await p.key("e");
	await checkPoll("parity table: E opens Environment with the 3D map", async () => (await h.viewNow()) === "environment" && (await ev(`!!document.querySelector("#s3-stage canvas")`)) === true, true, { timeout: 10_000 }); // (the runner's 2500 ms)
});

test("chart: detached while loading", mockChecks("chart: a block whose data lands while its conversation is switched away draws once it is on show again"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h), T = t15(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	// MEASURES: the blocks start loading inside the mock's 1.5 s delay and the data lands (2 s) while charts is switched away
	await ev(`window.__mock.metricsDelay(1500)`);
	await T.open("charts", 600);
	const s0 = await T.states();
	await T.open("ops", 400); await wait(2000); await T.open("charts", 1200);
	for (const id of [2, 3]) { await ev(`(${t15entry(id)}?.scrollIntoView({ block: "center" }), true)`); await wait(300); } // (the runner's scroll steps: each block seen)
	const s1 = await p.read(2200, T.states, (s) => s.slice(0, 2).every((x) => x === "drawn")); // (the runner's 2200 ms)
	await ev(`window.__mock.metricsDelay(0)`);
	check("chart: a block whose data lands while its conversation is switched away draws once it is on show again", s0.includes("loading") && s1.slice(0, 2).every((x) => x === "drawn"), `${s0.join()} → ${s1.join()}`);
});

// ---- Task 15 fix round 1 (ruling T15-b): a tool row changes status IN PLACE, so its transition runs
test("activity: tool rows in place", mockChecks(
	"activity: a running → finished change keeps the SAME row element and its transition runs (non-zero with motion on; 0s with the switch off or under prefers-reduced-motion)"), async ({ con, context, page, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	/** One run: a tool runs, then leaves the list while the run goes on. → the row before and after, read in the page.
	 *  MEASURES: the row is taken at 350 ms (running) and read again at 1250 ms, after the 700 ms change, as the runner. */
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
	await h.blur(); await p.key("."); const off = await run("vm_status"); await p.key(".");
	await page.emulateMedia({ reducedMotion: "reduce" }); await wait(200); // (the runner's Emulation.setEmulatedMedia, and its 200 ms)
	const reduced = await run("vm_list");
	await page.emulateMedia({ reducedMotion: null }); await wait(200);
	const zero = (x) => /^0s(, 0s)*$/.test(x.td ?? "");
	check("activity: a running → finished change keeps the SAME row element and its transition runs (non-zero with motion on; 0s with the switch off or under prefers-reduced-motion)",
		/act-tool running\|running/.test(on.before ?? "") && on.same && /\bfinished\b/.test(on.cls) && !zero(on) && on.runs > 0
		&& off.same && /\bfinished\b/.test(off.cls) && zero(off) && reduced.same && /\bfinished\b/.test(reduced.cls) && zero(reduced), JSON.stringify({ on, off, reduced }));
});

// ---- fix round 1 (ruling T15-c b): a chart's data lands while the Agent pane is hidden: no double correction on re-show
test("chart: growth while the pane is hidden", mockChecks(
	"chart: data landing while the pane is hidden leaves a reader at the bottom at the bottom once it is shown",
	"chart: data landing above a scrolled-up reader while the pane is hidden leaves the line they read where it was once it is shown"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=charts");
	await ev(`(${h.T9}.scrollTop = ${h.T9}.scrollHeight, true)`); await wait(600); // (the runner's settle: at the bottom)
	const fence = (s) => `The ${s} now:\n\n\`\`\`chart\n{"series": ["${s}"], "range": "1h"}\n\`\`\``;
	const hide = async () => { await h.blur(); await p.key("z"); await wait(300); };
	// A reader at the bottom: the block loads, the pane is hidden, the data lands, the pane comes back.
	// MEASURES: every step runs inside the mock's metrics delay (1.5 s, then 2.5 s) and its timings are the runner's.
	await ev(`window.__mock.metricsDelay(1500)`);
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(fence("hw.cpu1"))} }] }])`); await wait(600);
	const b0 = await ev(`[...document.querySelectorAll("#transcript figure.chartblock")].at(-1)?.dataset.chart ?? null`);
	await hide(); const hidden = await con.paneShown("dock"); await wait(1800); await hide(); await wait(600);
	const b1 = { bottom: await h.t9atBottom(), state: await ev(`[...document.querySelectorAll("#transcript figure.chartblock")].at(-1)?.dataset.chart ?? null`) };
	check("chart: data landing while the pane is hidden leaves a reader at the bottom at the bottom once it is shown", b0 === "loading" && hidden === false && b1.state === "drawn" && b1.bottom, JSON.stringify({ b0, hidden, b1 }));
	// A reader scrolled up above whom the block grows while the pane is hidden.
	await ev(`window.__mock.metricsDelay(2500)`);
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(fence("hw.cpu2"))} }] }])`); await wait(600);
	const long = Array.from({ length: 70 }, (_, i) => `Line ${i + 1} of a long answer about the CPUs.`).join("\n\n");
	await ev(`window.__mock.streamRun("charts", [{ at: 0, entries: [{ role: "assistant", text: ${JSON.stringify(long)} }] }])`); await wait(600);
	await ev(`(${h.T9}.scrollTop = ${h.T9}.scrollTop - 160, true)`); await wait(400);
	const ref = () => ev(`(() => { const t = ${h.T9}, top = t.getBoundingClientRect().top; const ps = [...([...t.querySelectorAll(".msg.agent")].at(-1)?.querySelectorAll(".body p") ?? [])];
		const p = ps.find((x) => x.getBoundingClientRect().top >= top); const fig = [...t.querySelectorAll("figure.chartblock")].at(-1);
		return { text: p?.textContent ?? null, off: p ? Math.round(p.getBoundingClientRect().top - top) : null, figAbove: fig ? fig.getBoundingClientRect().bottom < top : null, state: fig?.dataset.chart ?? null }; })()`);
	const r0 = await ref();
	await hide(); await wait(3000); await hide(); await wait(700);
	const r1 = await ref();
	await ev(`window.__mock.metricsDelay(0)`);
	check("chart: data landing above a scrolled-up reader while the pane is hidden leaves the line they read where it was once it is shown",
		r0.state === "loading" && r0.figAbove === true && r1.state === "drawn" && r0.text !== null && r1.text === r0.text && Math.abs(r1.off - r0.off) <= 2 && !(await h.t9atBottom()), JSON.stringify({ r0, r1 }));
});
