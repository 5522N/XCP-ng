// fw-10-round.spec.mjs: Atlas phase 3 final fix wave, item 10 (final review M3): the caption's sampling round ("vm-stats: one guest
// every N s, M s a round", the one figure that says why most blocks read "no sample") is READABLE: visible on screen (glyphs inside
// their box, inside the window, nothing painted over them) in the caption or in the hanging freshness line, at 1440 x 900 full width
// and in the 960 px band (1440 x 900, dock open), fresh and when the VM list cannot be re-read; and the caption's title carries the
// whole caption (the round included) for a pointer that hovers it. PORT-ONLY checks (tools/port-only.json), written before the fix
// and seen failing first.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

/** The VISIBLE text of an element (as p3t8-r1's VIS: each glyph inside the element's box and the window, its centre not covered;
 *  a hidden glyph reads as "\u0000"), with the element taking the pointer for the measurement only (the freshness line takes none). */
const VIS = (sel) => `(() => { const el = document.querySelector(${J(sel)}); if (!el || el.hidden || !el.offsetParent) return "";
	const pe = el.style.pointerEvents; el.style.pointerEvents = "auto";
	try { const box = el.getBoundingClientRect(), r = document.createRange(), w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let out = "";
		for (let n; (n = w.nextNode());) for (let i = 0; i < n.length; i++) {
			r.setStart(n, i); r.setEnd(n, i + 1); const c = r.getBoundingClientRect();
			const inside = c.width > 0 && c.left >= box.left - 0.5 && c.right <= box.right + 0.5 && c.top >= box.top - 2 && c.bottom <= box.bottom + 2 && c.left >= 0 && c.right <= innerWidth && c.top >= 0 && c.bottom <= innerHeight;
			const e = inside ? document.elementFromPoint((c.left + c.right) / 2, (c.top + c.bottom) / 2) : null;
			out += e && (e === el || el.contains(e)) ? n.data[i] : "\\u0000"; }
		return out; } finally { el.style.pointerEvents = pe; } })()`;
const ROUND = /one guest every \d+ s, \d+ s a round/;
const NAME = (v) => `FW 10 (M3): ${v}: the caption's sampling round ('one guest every N s, M s a round') is visible on screen, in the caption or the hanging freshness line, fresh and when the VM list cannot be re-read; the caption's title carries the round`;

for (const view of [VIEWS.full1440, VIEWS.dock1440]) {
	test(`FW 10: the sampling round is readable (${view.name})`, mockChecks(NAME(view.name)), async ({ s3, check }) => {
		test.setTimeout(60_000);
		const { ev, wait } = s3;
		await fresh(s3, view); await wait(600);
		const seen = [];
		const read = async (label) => {
			const cap = (await ev(VIS("#s3-caption"))).replace(/\u0000+/g, "▯"), strip = (await ev(VIS("#s3-fresh"))).replace(/\u0000+/g, "▯"), title = await ev(`document.querySelector("#s3-caption").title`);
			seen.push({ label, band: await ev(`document.querySelector("#tab-3d").clientWidth`), cap, strip, title, ok: ROUND.test(cap) || ROUND.test(strip), titled: ROUND.test(title) });
		};
		await read("fresh");
		await ev(`(window.__mock.failGet("/api/view/vms", 502), document.dispatchEvent(new Event("vmh:refresh")), true)`);
		await until(wait, async () => /could not refresh/.test(await ev(`document.querySelector("#s3-caption").textContent`)), 8000);
		await wait(300); await read("could not refresh");
		await ev(`window.__mock.failGet("/api/view/vms", 0)`);
		check(NAME(view.name), seen.length === 2 && seen.every((x) => x.ok && x.titled), J(seen));
	});
}
