// p3t8-r1.spec.mjs: Atlas phase 3 Task 8, fix round 1 (task-8-review.md, the lead's items 1-4). Port-only checks (ruling S10), each
// written before its fix and seen failing first:
//   1  the map's freshness words are VISIBLE (glyphs on screen, inside their box, not covered) in a 960 px band at every quality level,
//      fresh and when the VM list cannot be re-read; the toolbar stays one row with every button inside it;
//   3  the shadow catcher is drawn before every floor overlay (pulse rings, the guard sweep, the selection pool and ring, the locate
//      ring), so it never darkens one; a fault ring at High is screenshotted;
//   4  an add-on load that fails at High draws with Low's tone mapping (never ACES without the environment light) and says so once in
//      the live region.
// (Item 2, the VSM blur target, is checked by p3t8-quality.spec.mjs "Low draws no shadow map", which now reads mapPass too.)
import { test, mockChecks } from "../../lib/s3.mjs";

const look = async (ev) => JSON.parse(await ev(`JSON.stringify(window.__mock?.sceneQuality?.look?.() ?? null)`));
const until = async (wait, fn, ms) => { let v; for (const t0 = Date.now(); !(v = await fn()) && Date.now() - t0 < ms; await wait(100)); return v; };
const loadAt = async (s3, quality, hash = "#theme=atlas&tab=environment") => {
	await s3.go(hash, 0, { quality });
	return until(s3.wait, async () => { const q = await look(s3.ev); return q && q.level === quality && (quality === "low" || q.env === "ready") && q.gfx?.drawnSince >= 1 ? q : null; }, 15_000);
};

/** The VISIBLE text of an element: each character whose glyph box lies inside the element's own box (text-overflow clips the rest) and
 *  inside the window, and whose centre is not covered by another element; a hidden character reads as "\u0000". "" when not shown.
 *  (final fix wave item 9: the freshness strip now takes no pointer, so hit testing passed through it and every glyph read as covered.
 *  For the measurement only, the element takes the pointer again (an inline style, restored at once): "not covered" keeps its meaning,
 *  nothing painted over the glyph, and the strip's pointer rule is checked by fw-09.) */
const VIS = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el || el.hidden || !el.offsetParent) return "";
	const pe = el.style.pointerEvents; el.style.pointerEvents = "auto";
	try { return vis(el); } finally { el.style.pointerEvents = pe; }
	function vis(el) {
	const box = el.getBoundingClientRect(), r = document.createRange(), w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let out = "";
	for (let n; (n = w.nextNode());) for (let i = 0; i < n.length; i++) {
		r.setStart(n, i); r.setEnd(n, i + 1); const c = r.getBoundingClientRect();
		const inside = c.width > 0 && c.left >= box.left - 0.5 && c.right <= box.right + 0.5 && c.top >= box.top - 2 && c.bottom <= box.bottom + 2 /* (a glyph box overhangs its line box by about a pixel) */ && c.left >= 0 && c.right <= innerWidth;
		const e = inside ? document.elementFromPoint((c.left + c.right) / 2, (c.top + c.bottom) / 2) : null;
		out += e && (e === el || el.contains(e)) ? n.data[i] : "\\u0000"; }
	return out; } })()`;
/** The freshness words: the picture's time, the could-not-refresh wording, or "flow data stale". */
const FRESH = /\b\d{2}:\d{2}:\d{2}\b|data from \d{2}:\d{2} \(could not refresh\)|flow data stale/;
/** Every toolbar button inside the bar, and the bar's height (Task 5's rule; the Layers plates and labels measure the bar). */
const FIT = `JSON.stringify((() => { const bar = document.querySelector("#tab-3d .s3-bar"), br = bar.getBoundingClientRect();
	const bad = [...bar.querySelectorAll("button")].filter((b) => !b.hidden && b.offsetParent && !b.closest(".s3-focusrow")).filter((b) => { const r = b.getBoundingClientRect(); return !(r.right <= br.right + 0.5 && r.left >= br.left - 0.5 && r.width > 0 && r.top < br.top + 20); }).map((b) => b.id);
	// (final fix wave item 8, changed ON PURPOSE: controls that do not fit now move into the toolbar's overflow menu, which a hidden control's offsetParent check would skip, so 'every button inside the bar' could no longer fail; at this size NONE may overflow: the menu's 'more' stays hidden)
	return { bad, height: Math.round(br.height), overflow: !(document.getElementById("s3-more-wrap")?.hidden ?? true) }; })())`;

test("P3 T8 fix 1: the freshness words are visible in a 960 px band", mockChecks(
	"P3 T8 fix 1: in a 960 px band (1440 x 900, dock open) the map's freshness words are visible on screen at High, Balanced and Low, and when the VM list cannot be re-read (the visible text, not the DOM text); the toolbar stays one row with every button inside it"), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	const seen = [];
	const read = async (label) => {
		const cap = await ev(VIS("#s3-caption")), fresh = await ev(VIS("#s3-fresh")), fit = JSON.parse(await ev(FIT)), band = await ev(`document.querySelector("#tab-3d").clientWidth`);
		seen.push({ label, band, cap: cap.replace(/\u0000+/g, "▯"), fresh: fresh.replace(/\u0000+/g, "▯"), ok: FRESH.test(cap) || FRESH.test(fresh), fit });
	};
	for (const q of ["high", "balanced", "low"]) { await loadAt(s3, q); await wait(500); await read(q); }
	// the VM list cannot be re-read: the words say how old the picture is
	await ev(`(window.__mock.failGet("/api/view/vms", 502), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	await until(wait, async () => /could not refresh/.test(await ev(`document.querySelector("#s3-caption").textContent`)), 8000);
	await wait(300); await read("could not refresh");
	const stale = seen.at(-1);
	await ev(`window.__mock.failGet("/api/view/vms", 0)`);
	await s3.shot("p3t8r1-fresh-stale");
	check("P3 T8 fix 1: in a 960 px band (1440 x 900, dock open) the map's freshness words are visible on screen at High, Balanced and Low, and when the VM list cannot be re-read (the visible text, not the DOM text); the toolbar stays one row with every button inside it",
		seen.length === 4 && seen.every((x) => x.band === 960 && x.ok && x.fit.bad.length === 0 && x.fit.overflow === false && x.fit.height === seen[0].fit.height) && /could not refresh/.test(stale.cap + stale.fresh),
		JSON.stringify(seen).slice(0, 1200));
});

test("P3 T8 fix 1: the shadow catcher never darkens a floor overlay", mockChecks(
	"P3 T8 fix 1: at High the shadow catcher is drawn before every floor overlay (pulse rings, the guard sweep, the selection pool and ring, the locate ring), so it never darkens one"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	await loadAt(s3, "high");
	// select a guest (its pool and ring show) and give another a fault (a coral pulse ring at its feet), then read the draw order while
	// the ring is still on the floor
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	await ev(`(window.__mock.inventory.vms.find((e) => e.vm === "db-01").status = "unreachable", document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const o = await until(wait, async () => { const r = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneQuality.look()?.gfx?.floorOrder ?? null)`)); return r && r.rings > 0 ? r : null; }, 6000);
	await wait(250); await s3.shot("p3t8r1-fault-ring-high");
	check("P3 T8 fix 1: at High the shadow catcher is drawn before every floor overlay (pulse rings, the guard sweep, the selection pool and ring, the locate ring), so it never darkens one",
		!!o && o.catcherVisible === true && o.rings > 0 && o.overlays.length >= 3 + o.rings && o.overlays.every((x) => x.order > o.catcher), JSON.stringify(o));
});

test("P3 T8 fix 1: a failed add-on load at High", mockChecks(
	"P3 T8 fix 1: an add-on load that fails at High draws with Low's tone mapping (never ACES without the environment light) and says so once in the live region"), async ({ s3, page, check }) => {
	const { ev, wait } = s3;
	// the mock-up's add-on loader always fails in this page (a stand-in for a blocked or missing /vendor/ file)
	await page.addInitScript(() => { Object.defineProperty(globalThis, "__vmhLoadAddons", { configurable: true, get: () => () => Promise.reject(new Error("forced add-on failure")), set() {} }); });
	await s3.go("#theme=atlas&tab=environment", 0, { quality: "high" });
	const live = [];
	await ev(`(window.__t8live = [], new MutationObserver(() => window.__t8live.push(document.querySelector("#s3-live").textContent)).observe(document.querySelector("#s3-live"), { childList: true, characterData: true, subtree: true }), true)`).catch(() => {});
	const q = await until(wait, async () => { const r = await look(ev); return r?.env === "failed" && r.gfx?.drawnSince >= 1 ? r : null; }, 10_000);
	await wait(500);
	live.push(...JSON.parse(await ev(`JSON.stringify(window.__t8live ?? [])`)), await ev(`document.querySelector("#s3-live")?.textContent ?? ""`));
	const said = live.filter((t) => /lighting|add-on/i.test(t));
	check("P3 T8 fix 1: an add-on load that fails at High draws with Low's tone mapping (never ACES without the environment light) and says so once in the live region",
		q?.level === "high" && q.gfx.toneMapping === "none" && q.gfx.envSet === false && said.length >= 1 && new Set(said).size === 1,
		JSON.stringify({ env: q?.env, gfx: q?.gfx ? { toneMapping: q.gfx.toneMapping, envSet: q.gfx.envSet } : null, live }).slice(0, 600));
});
