// richtext-page.js: DEV ONLY. The page side of richtext-page-test.mjs (Atlas phase 2, Task 12). It loads the real
// web/richtext.js under the console's Content-Security-Policy and hands the test a few helpers on window.__rt; the test
// drives them over the DevTools protocol. Nothing here is served by the agent.

import { renderRich, linkTarget, parseRich, INERT_CTX } from "../web/richtext.js";
import { RICH_EVERY, RICH_HOSTILE, RICH_HOSTILE_KEEP, LINK_ACCEPT, LINK_REFUSE, RLO } from "./richtext-fixtures.js";

/** The fixed element set richtext.js may make, and the attributes each may carry (anything else fails the test). */
const TAGS = new Set(["P", "H3", "H4", "UL", "OL", "LI", "INPUT", "TABLE", "THEAD", "TBODY", "TR", "TH", "TD", "BLOCKQUOTE", "PRE", "CODE", "SPAN", "DEL", "STRONG", "EM", "HR", "A", "BUTTON", "DIV"]);
// (Task 13: the id chips carry data-kind, data-ref and a title; a find button data-name, a title and its aria-label.)
const ATTRS = new Set(["class", "href", "target", "rel", "type", "disabled", "checked", "start", "aria-label", "aria-pressed", "aria-hidden", "title", "data-kind", "data-ref", "data-name"]);
/** A RichCtx with every Task 13 hook (they only count their calls), for the chip and find cases. */
const HOOKS = { vmNames: new Set(["db-01", "web-01"]), calls: [], onPlan(id) { HOOKS.calls.push(`plan:${id}`); }, onMemory(id) { HOOKS.calls.push(`memory:${id}`); }, onFind(n) { HOOKS.calls.push(`find:${n}`); } };

/** Render into a fresh holder; return the holder (kept in the page for the test's queries). */
function show(src, ctx = {}) {
	const out = document.getElementById("out");
	out.replaceChildren();
	const holder = document.createElement("div");
	holder.className = "rich";
	holder.append(renderRich(src, ctx));
	out.append(holder);
	return holder;
}

/** Every element and attribute under root that is outside the fixed sets, as "tag" or "tag@attr" strings. */
function stray(root) {
	const bad = [];
	for (const el of root.querySelectorAll("*")) {
		if (!TAGS.has(el.tagName)) bad.push(el.tagName.toLowerCase());
		for (const a of el.attributes) if (!ATTRS.has(a.name)) bad.push(`${el.tagName.toLowerCase()}@${a.name}`);
		if (el.tagName === "INPUT" && (el.type !== "checkbox" || !el.disabled)) bad.push("input not a disabled checkbox");
		if (el.tagName === "A" && (el.target !== "_blank" || el.rel !== "noopener noreferrer" || el.textContent !== el.getAttribute("href") || linkTarget(el.getAttribute("href")) !== el.getAttribute("href"))) bad.push(`a ${el.getAttribute("href")}`);
	}
	return bad;
}

/** Median render time (ms) of src over n runs, after one warm-up; with `layout`, each run also forces style and layout. */
function timeRender(src, n = 5, layout = false, ctx = {}) {
	show(src, ctx);
	if (layout) void document.body.offsetHeight;
	const ts = [];
	for (let i = 0; i < n; i++) { const t = performance.now(); const r = show(src, ctx); if (layout) { void r.getBoundingClientRect(); void document.body.offsetHeight; } ts.push(performance.now() - t); }
	return ts.sort((a, b) => a - b)[Math.floor(n / 2)];
}

window.__rt = { renderRich, parseRich, linkTarget, show, stray, timeRender, INERT_CTX, HOOKS, RLO, RICH_EVERY, RICH_HOSTILE, RICH_HOSTILE_KEEP, LINK_ACCEPT, LINK_REFUSE };
document.documentElement.dataset.ready = "1";
