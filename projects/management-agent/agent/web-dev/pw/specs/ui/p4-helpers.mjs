// p4-helpers.mjs: DEV ONLY. Work package P4's own helpers for ui-test.mjs lines 6127-6921 (FX2, Task 26, the atlas-composer fix,
// round 4), used only by specs/ui/p4-*.spec.mjs. Each keeps its ORIGINAL expression string (the check conditions read them), ported
// from the old runner's top-level constants:
//   FX2_STORED (6131), T26_URL/T26_STATE/T26_STORED/T26_FIT/t26fit/t26fits/t26key/t26set/t26page/t26reload/t26falseClaims
//   (6403-6452), p2fixStore/p2fixOpen (6586-6589).
//
// CDP → Playwright: the old t26fit set the metrics override through the tab's own CDP session (`x.send`); here the tab's page gets
// page.setViewportSize (the same 1440 x 900 and 1440 x 920), and the "clear" returns it to the suite's 1440 x 900 window (the
// config's viewport, the old --window-size). The old t26key sent a raw keyDown/keyUp pair and waited 150 ms: here the tab's
// keyboard.press, then the same 150 ms. The old key() (ui-test.mjs line 52) waited 120 ms after every key: p4key keeps it.
export const T25_HASH = "#theme=atlas&tab=fleet&dock=agent";
export const T26_HASH = "#theme=atlas&tab=fleet&dock=agent&sharedstore=1";

// (Task 26, item 1: the accepted marker is an object naming what was sent; its request id is read here, as the A1 check pinned it)
export const FX2_STORED = `(() => { const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? null; return o ? { text: o.text, ctx: (o.ctx ?? []).length, pending: o.pending?.request_id ?? null, accepted: o.accepted?.rid ?? o.accepted ?? null } : null; })()`;

/** The composer as a tab shows it (Task 26's fields): the field, the line and its title (the full words), Send, the kept box, the chips
 *  by uuid, the omission line and the recall's left-out line. (verbatim, ui-test.mjs 6406) */
export const T26_STATE = `(() => { const q = (s) => document.querySelector(s), shown = (s) => { const e = q(s); return !!e && !e.hidden && e.getClientRects().length > 0; };
	const desc = (b) => (b?.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean).map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim();
	return { value: q("#prompt").value, send: q("#composer").dataset.send ?? null, line: shown("#send-line") ? q("#send-line").textContent : null, desc: desc(q("#send-line")), sendDesc: desc(q("#send")), lineTitle: q("#send-line").title,
		sent: shown("#sent-box") ? q("#sent-text").value : null, sentState: shown("#sent-box") ? q("#sent-state").textContent : null, sentLabel: q("#sent-text").getAttribute("aria-label"),
		again: shown("#send-again"), againOff: q("#send-again").getAttribute("aria-disabled") === "true", againWhy: desc(q("#send-again")),
		sendOff: q("#send").disabled, sendWhy: desc(q("#send")), chips: [...document.querySelectorAll("#composer-ctx .ctx-chip")].map((c) => c.dataset.uuid ?? c.querySelector(".ctx-name")?.textContent ?? null),
		more: q("#composer-ctx .ctx-more")?.textContent ?? null, omit: shown("#recall-omit") ? q("#recall-omit-text")?.textContent ?? null : null, omitFull: q("#recall-omit-full")?.textContent ?? null,
		putBack: shown("#recall-putback"), conv: q("#conv-title").textContent }; })()`;
/** The stored draft of ops as the composer wrote it (text, chips and left-out guests by uuid, revision, kept entries, the marker). */
export const T26_STORED = `(() => { const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? null; if (!o) return null; const ids = (a) => (a ?? []).map((c) => c.uuid ?? c.name);
	return { text: o.text, ctx: ids(o.ctx), left: ids(o.left), rev: o.rev ?? null, kept: (o.kept ?? []).map((k) => ({ why: k.why, text: k.text, ctx: ids(k.ctx), left: ids(k.left) })), accepted: o.accepted ?? null }; })()`;
/** Measure a line for the fit rule: its text, whether it is cut sideways or below, and how many lines it takes. */
export const T26_FIT = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.hidden || !e.getClientRects().length) return null; const cs = getComputedStyle(e), lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
	return { text: e.textContent, w: e.clientWidth, cutX: e.scrollWidth > e.clientWidth + 1, cutY: e.scrollHeight > e.clientHeight + 1, lines: Math.round(e.clientHeight / lh) }; })()`;
/** …and it is the expected line (`re`), so a check can never pass on some other text that happens to fit. */
export const t26fits = (f, re) => Object.values(f).every((m) => m && re.test(m.text) && !m.cutX && !m.cutY && m.lines >= 1 && m.lines <= 2);
/** atlas-composer fix (R8-B): the surfaces of a T26_STATE whose claim about what Send or Enter would do is FALSE for the field as it
 *  stands (verbatim, ui-test.mjs 6447). → the offending texts (empty: none). */
export const t26falseClaims = (s) => {
	const occupied = Boolean((s.value ?? "").trim()) || (s.chips ?? []).length > 0;
	const nothing = /(Enter|Send) (sends|does) nothing|nothing (is|would be) sent/i;
	const something = /Send (\(or Enter\) )?sends|sends (it|these words) again|Send stays (on|available)|Enter sends (it|these|the)/i;
	return [s.line, s.lineTitle, s.desc, s.sendDesc].filter((t) => typeof t === "string" && t && (occupied ? nothing.test(t) : something.test(t)));
};

/** The P4 helpers over one test's con and uiHelpers (h). */
export function p4(con, h) {
	const { ev, wait, page } = con;
	const p = {};
	/** The old key(): a key press, then its 120 ms (ui-test.mjs line 52). */
	p.key = async (k) => { await con.key(k); await wait(120); };
	/** The fit rule at the default dock (1440 x 900, the suite's window) and at 1440 x 920: drawn whole, in at most two lines. */
	p.t26fit = async (x, sel) => {
		const pg = x ? x.page : page, e = x ? x.ev : ev, out = {};
		for (const [w, hh] of [[1440, 900], [1440, 920]]) { await pg.setViewportSize({ width: w, height: hh }); await wait(300); out[`${w}x${hh}`] = await e(T26_FIT(sel)); }
		await pg.setViewportSize({ width: 1440, height: 900 }); await wait(250); // (the old clearDeviceMetricsOverride: back to the window's 1440 x 900)
		return out;
	};
	/** A real key press in a tab (`x` null: the main tab), then the old 150 ms. */
	p.t26key = async (x, k) => { await (x ? x.page : page).keyboard.press(k === " " ? "Space" : k); await wait(150); };
	/** Set a tab's field to `text` as the owner's typing would (an input event), so it is saved 300 ms later. */
	p.t26set = (x, text) => (x ? x.ev : ev)(`(() => { const p = document.querySelector("#prompt"); p.focus(); p.value = ${JSON.stringify(text)}; p.dispatchEvent(new Event("input")); return true; })()`);
	/** A fresh main tab on the shared-store page: no drafts, an empty shared request store, ops open. */
	p.t26page = async () => {
		// (a test's fresh page is about:blank, where localStorage is refused: load the shared-store page once first, as h.t11page does)
		if (!page.url().startsWith("file:")) await con.go(T26_HASH, { ready: false });
		// (the wait lets a save still due on the page before run first, so a pagehide flush cannot write an earlier case's draft back)
		await wait(400); await ev(`(localStorage.removeItem("vmh-drafts"), localStorage.removeItem("vmh-mock-shared-requests"), true)`); await con.go(T26_HASH); await h.t9ops(); await con.clearComposer();
	};
	p.T26_URL = `file://${con.MOCK}${T26_HASH}`;
	/** Reload both tabs (A first) on the shared-store page and open ops in each. */
	p.t26reload = async (b) => { await h.t25front(null); await con.go(T26_HASH); await h.t25ops(null); await h.t25front(b); await b.go(p.T26_URL); await h.t25ops(b); };
	/** Another tab (`x`) rewrites ops's stored draft text as `text` (empty: cleared), chips and left-out guests emptied, a new revision;
	 *  the rest of the entry (kept messages, the accepted marker) stays. Fires a storage event in every other tab. */
	p.p2fixStore = (x, text) => x.ev(`(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}"); const o = all.ops ?? {};
	all.ops = { ...o, text: ${JSON.stringify(text)}, ctx: [], left: [], rev: "p2fix-" + Date.now(), at: Date.now() }; localStorage.setItem("vmh-drafts", JSON.stringify(all)); return true; })()`);
	/** Open a conversation in the main tab through the switcher. */
	p.p2fixOpen = async (name) => { await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(150); await h.t9open(name, 1200); };
	return p;
}
