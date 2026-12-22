// r14-04-text.spec.mjs: Atlas phase 3 fix round after Codex 014, item R14-4 (014-04, Minor): the freshness line lay over the legend's
// "markers" heading, and over the focus row's words once a lane was pulled. PORT-ONLY checks (tools/port-only.json), written before the
// fix and seen failing first.
//
// At 1120 x 768 and at 200 % (720 x 450 @2 and Chrome's own page zoom), three states: the legend open; a lane pulled (its card closed);
// both. The rectangles are those of the TEXT itself (a Range over each text node: what is read, not its box), for the freshness line, the
// focus row's words, the urgent chip and the legend's heading and rows. No two of them from different parts may intersect; the legend's
// heading is on top; and the age of the evidence ("as of HH:MM:SS") is on show, in the window and on top, in every state.
import { mockChecks } from "../../lib/s3.mjs";
import { J, R14_VIEWS, testFor, load, openSurface, clickScroll, click } from "./r14-helpers.mjs";

const NAME = (v) => `R14-4 (Codex 014-04): ${v.name}: with the legend open, with a lane pulled, and with both, the freshness line, the focus row and the legend never lie over each other's text, and "as of HH:MM:SS" stays readable`;
const TEXT = `JSON.stringify((() => { const parts = { fresh: "#s3-fresh", focus: "#s3-focus", chip: "#env-urgent", legend: "#s3-legend" }, out = [];
	const vis = (r, clip) => { const c = { l: Math.max(r.left, clip.left), t: Math.max(r.top, clip.top), r: Math.min(r.right, clip.right), b: Math.min(r.bottom, clip.bottom) }; return c.r - c.l > 1 && c.b - c.t > 1 ? c : null; };
	for (const [part, sel] of Object.entries(parts)) { const el = document.querySelector(sel); if (!el || el.hidden || !el.getClientRects().length) continue; const clip = el.getBoundingClientRect();
		const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); for (let n; (n = w.nextNode());) { if (!n.textContent.trim() || !n.parentElement.getClientRects().length) continue; const g = document.createRange(); g.selectNodeContents(n);
			const own = n.parentElement.getBoundingClientRect(); for (const r of g.getClientRects()) { const c0 = vis(r, clip), c = c0 && getComputedStyle(n.parentElement).overflow === "hidden" ? vis({ left: c0.l, top: c0.t, right: c0.r, bottom: c0.b }, own) : c0; if (c) out.push({ part, w: n.textContent.trim().slice(0, 24), ...c }); } } }
	const hits = []; for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) { const a = out[i], b = out[j]; if (a.part !== b.part && a.l < b.r - 0.5 && a.r > b.l + 0.5 && a.t < b.b - 0.5 && a.b > b.t + 0.5) hits.push([a.part, a.w, b.part, b.w]); }
	// (words only, no pointer events: put them on for one reading of what is painted on top)
	const css = document.createElement("style"); css.textContent = "#s3-fresh { pointer-events: auto !important; }"; document.head.append(css);
	const onTop = (r, sel) => { const h = document.elementFromPoint((r.l + r.r) / 2, (r.t + r.b) / 2); return Boolean(h?.closest(sel)); };
	const f = out.filter((x) => x.part === "fresh" && /as of \\d\\d:\\d\\d:\\d\\d|data from/.test(x.w))[0], cap = document.querySelector("#s3-caption"), whole = cap.scrollWidth <= cap.clientWidth + 1 && /as of|\\d\\d:\\d\\d/.test(cap.textContent);
	const age = whole || Boolean(f && f.t >= 0 && f.b <= innerHeight && f.l >= 0 && f.r <= innerWidth && onTop(f, "#s3-fresh"));
	const m = out.find((x) => x.part === "legend" && x.w === "markers"), heading = !document.querySelector("#s3-legend:not([hidden])") || Boolean(m && onTop(m, "#s3-legend"));
	css.remove();
	const R = (s) => { const e = document.querySelector(s); if (!e || e.hidden) return null; const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); };
	return { hits: hits.slice(0, 4), n: hits.length, age, heading, fresh: R("#s3-fresh"), row: R("#s3-focusrow"), legend: R("#s3-legend"), stage: R("#s3-stage"), focus: document.querySelector("#s3-focus .s3-focus-t")?.textContent ?? null }; })())`;

for (const view of R14_VIEWS.slice(2)) {
	const test = testFor(view);
	test.describe(`R14-4 ${view.name}`, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		test(`R14-4: the overlays' text (${view.name})`, mockChecks(NAME(view)), async ({ s3, check }) => {
			test.setTimeout(90_000);
			const { ev, wait } = s3, read = async () => { await wait(500); return JSON.parse(await ev(TEXT)); };
			const legend = async () => { if (await ev(`Boolean(document.querySelector("#s3-legend-btn")?.closest("#s3-more-menu"))`)) await clickScroll(s3, "#s3-more"); return clickScroll(s3, "#s3-legend-btn"); };
			await load(s3, view);
			await legend(); const a = await read();
			await click(s3, "#s3-legend .s3-legend-x");
			const o = await openSurface(s3, "lane"); await clickScroll(s3, "#s3-card .s3-close"); const b = await read();
			await legend(); const c = await read();
			check(NAME(view), Boolean(a.legend && !b.legend && c.legend && b.row && c.row && o.pull) && [a, b, c].every((x) => x.n === 0 && x.age && x.heading), J({ legend: a, lane: b, both: c }));
			if (process.env.R14_SHOTS) await s3.page.screenshot({ path: `${process.env.R14_SHOTS}/r14-text-${view.native ? "native" : view.viewport.width}.png` }).catch(() => {});
		});
	});
}
