// con.mjs: DEV ONLY. The old ui-test.mjs helpers over one Playwright page, so a ported check reads like the original:
//   ev(expr)       page.evaluate on the SAME expression string the runner sent through Runtime.evaluate (promises awaited).
//                  Keep the original strings: the check's meaning is in them. Callbacks must return small values only.
//   go(hash, opt)  loads the single-file mock-up (PW_MOCK, built by global-setup.mjs) with a fresh query string (a hash-only
//                  change would be a same-document navigation, and the mock-up's scripted view would not run), then waits for
//                  the READY rule instead of the runner's fixed 1800 ms: every registered scheduler job has run at least once
//                  and the fleet table has had no row change for `quietMs` (300 ms; the E2 refresh block uses 1500 ms itself).
//                  opt.query adds query parameters (the runner's ?reload=1 style loads); opt.ready false skips the wait.
//   goUrl(url)     the same for any URL (the served console): fresh `nav` parameter, then the ready rule when the page has the
//                  mock's poll counters, else only the load event.
//   key(k)         keyboard.press, with no fixed wait after it: the check that follows polls (checkPoll) or settles itself.
//   wait(ms)       a plain wait. Only for waits that MEASURE time (idle, throttles, timers that must fire); say so in a comment.
// plus rowNames, inspTitle, dockMode, dockShown, paneShown, clearComposer and ctxChips, verbatim from ui-test.mjs.
let navN = 0;

/** Wait for the ready rule on a page that exposes window.__mock.pollRuns (the mock-up does; the served console does not). */
export async function waitReady(page, quietMs = 300) {
	await page.waitForFunction(() => !!window.__mock?.pollRuns, null, { timeout: 15_000 });
	await page.evaluate(() => { window.__pwRows = Date.now(); const b = document.querySelector("#fleet-body"); if (b) new MutationObserver(() => { window.__pwRows = Date.now(); }).observe(b, { childList: true, subtree: true }); });
	await page.waitForFunction((q) => { const r = window.__mock.pollRuns(); return Object.keys(r).length > 0 && Object.values(r).every((n) => n >= 1) && Date.now() - window.__pwRows >= q; }, quietMs, { timeout: 20_000, polling: 50 });
}

/** The runner's helpers over one page (a test's own page, or a second tab). */
export function makeCon(page) {
	const MOCK = process.env.PW_MOCK;
	if (!MOCK) throw new Error("PW_MOCK is not set: run through playwright.config.mjs (global-setup builds the mock-up)");
	const ev = (expression) => page.evaluate(expression);
	const wait = (ms) => page.waitForTimeout(ms);
	const go = async (hash = "", { quietMs = 300, query = "", ready = true } = {}) => {
		// (Atlas phase 3 Task 8, P3-5: headless runs draw the scene at Low; a query that names its own quality keeps it)
		await page.goto(`file://${MOCK}?nav=${++navN}${/(^|&)quality=/.test(query) ? "" : "&quality=low"}${query ? `&${query}` : ""}${hash}`);
		if (ready) await waitReady(page, quietMs);
	};
	const goUrl = async (url, { quietMs = 300, ready = true } = {}) => {
		const u = new URL(url); u.searchParams.set("nav", String(++navN));
		if (!u.searchParams.has("quality")) u.searchParams.set("quality", "low"); // (Task 8: headless runs draw at Low)
		await page.goto(u.href);
		if (ready && await page.evaluate(() => !!window.__mock?.pollRuns)) await waitReady(page, quietMs);
	};
	const key = (k) => page.keyboard.press(k === " " ? "Space" : k);
	return {
		page, ev, go, goUrl, key, wait, MOCK,
		insertText: (t) => page.keyboard.insertText(t),
		rowNames: () => ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm)`),
		inspTitle: () => ev(`document.querySelector("#insp-dock #inspector #insp-title")?.textContent ?? null`),
		dockMode: () => ev(`document.body.dataset.dockMode ?? null`),
		dockShown: () => ev(`document.body.dataset.dock ?? null`),
		paneShown: (id) => ev(`(() => { const e = document.querySelector("#${id}"); if (!e) return null; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`),
		clearComposer: () => ev(`(() => { for (const b of [...document.querySelectorAll("#composer-ctx .ctx-x")]) b.click(); const p = document.querySelector("#prompt"); p.value = ""; p.dispatchEvent(new Event("input")); try { localStorage.removeItem("vmh-drafts"); } catch {} return true; })()`),
		ctxChips: () => ev(`[...document.querySelectorAll("#composer-ctx .ctx-chip .ctx-name")].map((n) => n.textContent)`),
	};
}
