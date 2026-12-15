// chartblock-harness.js: DEV ONLY. The page module of chartblock-page-test.mjs (Task 14). It stands in for richtext.js and
// chat.js, which are built in parallel: it splits an assistant text into paragraphs and ```chart fences (a closed fence only),
// hands each fence's raw text to the chart block, and puts every other line in a <p> as TEXT. Two scopes ("views"): #top and
// #seven, each with its own budget, as chat.js will make one per opened conversation.

import { chartBlock, chartScope, resetScope } from "./chartblock.js";
import { MOCK_CHART_TEXTS } from "./chart-fixtures.js";

const scopes = { top: chartScope(), seven: chartScope() };

/** An assistant text as nodes: closed ```chart fences become chart blocks, everything else plain paragraphs (text only). */
function entry(text, scope) {
	const div = document.createElement("div");
	div.className = "t14-entry";
	const re = /```chart\n([\s\S]*?)\n```/g;
	let last = 0, m;
	const para = (t) => { for (const line of t.split("\n").filter((l) => l.trim())) { const p = document.createElement("p"); p.textContent = line; div.append(p); } };
	while ((m = re.exec(text))) { para(text.slice(last, m.index)); div.append(chartBlock(null, m[1], scope)); last = m.index + m[0].length; }
	para(text.slice(last));
	return div;
}

const top = document.getElementById("top"), seven = document.getElementById("seven");
for (const k of ["absolute", "relative", "unknown", "claim"]) top.append(entry(MOCK_CHART_TEXTS[k], scopes.top));
seven.append(entry(MOCK_CHART_TEXTS.seven, scopes.seven));

// The test adds blocks later (other metrics variants, a third unit) and resets a scope (a conversation opened again).
window.__t14 = {
	add(text, where = "top") { const el = entry(text, scopes[where]); document.getElementById(where).prepend(el); return true; },
	reset(where) { resetScope(scopes[where]); return scopes[where].gen; },
	used: (where) => scopes[where].used,
};
