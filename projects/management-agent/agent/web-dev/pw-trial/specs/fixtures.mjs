// fixtures.mjs: TRIAL ONLY. The CDP runners' helpers (ui-test.mjs) as Playwright fixtures. Each test gets a fresh page;
// `con` wraps it with the runner's vocabulary so a ported check reads like the original:
//   ev(expr)   page.evaluate on the SAME expression string the runner sends through Runtime.evaluate (awaits promises)
//   go(hash)   loads the mock-up with a fresh query string (a hash-only change would be a same-document navigation), then
//              waits for a READY signal instead of the runner's fixed 1800 ms: every scheduler job has run once and the
//              fleet table has had no row change for `quietMs` (the runner's E2 rule, applied to every load)
//   key(k)     keyboard.press; no fixed 120 ms wait after it: the check that follows polls (expect.poll)
// plus rowNames, inspTitle, dockMode, dockShown, paneShown, clearComposer and ctxChips, verbatim from ui-test.mjs.
import { test as base, expect } from "@playwright/test";

let navN = 0;
/** The runner's helpers over one Playwright page (a test's own page, or a shared page in a serial block). */
export function makeCon(page) {
		const MOCK = process.env.PWT_MOCK;
		const ev = (expression) => page.evaluate(expression);
		const go = async (hash, { quietMs = 300 } = {}) => {
			await page.goto(`file://${MOCK}?nav=${++navN}${hash}`);
			await page.waitForFunction(() => !!window.__mock?.pollRuns, null, { timeout: 15_000 });
			// The ready rule: every registered scheduler job has run at least once, and the table is quiet for quietMs.
			await page.evaluate(() => { window.__pwtRows = Date.now(); const b = document.querySelector("#fleet-body"); if (b) new MutationObserver(() => { window.__pwtRows = Date.now(); }).observe(b, { childList: true, subtree: true }); });
			await page.waitForFunction((q) => { const r = window.__mock.pollRuns(); return Object.keys(r).length > 0 && Object.values(r).every((n) => n >= 1) && Date.now() - window.__pwtRows >= q; }, quietMs, { timeout: 20_000, polling: 50 });
		};
		const key = (k) => page.keyboard.press(k);
		const con = {
			page, ev, go, key,
			rowNames: () => ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm)`),
			inspTitle: () => ev(`document.querySelector("#insp-dock #inspector #insp-title")?.textContent ?? null`),
			dockMode: () => ev(`document.body.dataset.dockMode ?? null`),
			dockShown: () => ev(`document.body.dataset.dock ?? null`),
			paneShown: (id) => ev(`(() => { const e = document.querySelector("#${id}"); if (!e) return null; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`),
			clearComposer: () => ev(`(() => { for (const b of [...document.querySelectorAll("#composer-ctx .ctx-x")]) b.click(); const p = document.querySelector("#prompt"); p.value = ""; p.dispatchEvent(new Event("input")); try { localStorage.removeItem("vmh-drafts"); } catch {} return true; })()`),
			ctxChips: () => ev(`[...document.querySelectorAll("#composer-ctx .ctx-chip .ctx-name")].map((n) => n.textContent)`),
		};
		return con;
}
export const test = base.extend({
	con: async ({ page }, use) => { await use(makeCon(page)); },
});
export { expect };
