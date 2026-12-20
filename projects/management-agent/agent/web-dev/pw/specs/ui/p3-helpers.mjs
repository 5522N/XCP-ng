// p3-helpers.mjs: DEV ONLY. Helpers used by work package P3's specs only (ui-test.mjs lines 3756-6126: final review C/D/E,
// Tasks 13, 15, 18 carry, 20, 22, 24, 25, PRE-004, PRE-005). Shared helpers stay in lib/ui-helpers.mjs; nothing here is used by
// another package.
//
//   const p = p3(con, h);       con from the `con` fixture, h = uiHelpers(con, { context })
//
// - p.key(k): the OLD runner's key(): a key press followed by its fixed 120 ms (part of the helper the old checks saw; con.key has
//   no wait). Used where the next step is another action rather than a polled check.
// - p.until(fn, pred, ms): poll fn() every 100-250 ms until pred(value) holds or `ms` passes; returns the LAST value either way
//   (never throws). It replaces the old runner's settle waits before a snapshot read whose expected state arrives by itself; the
//   check that later reads the snapshot keeps its original condition and fails with its own name if the state never came.
// - t18storage / t18stored: Task 18 carry's helpers (ui-test.mjs 3866-3867), verbatim.

// ---- Task 22's send-line reader (ui-test.mjs 5103-5110), used by p3-t22 and p3-pre005 (verbatim)
/** The send line: its text, whether its first `n` characters are drawn inside its box (not under the ellipsis), and what has the focus.
 *  (12: the outcome's opening words, "Not found: i", "Check failed", "Still queued". At the default 480 px dock the bar leaves the
 *  line about 160 px beside Check, Retry and Send, some 20 characters; the whole text is its title and Check's description.) */
export const T22_LEAD = (n = 12) => `(() => { const l = document.querySelector("#send-line"); if (!l || l.hidden || !l.firstChild) return { text: null };
	const k = Math.min(${n}, l.firstChild.length), rg = document.createRange(); rg.setStart(l.firstChild, 0); rg.setEnd(l.firstChild, k);
	const a = rg.getBoundingClientRect(), b = l.getBoundingClientRect();
	return { text: l.textContent, title: l.title, leadShown: a.width > 0 && a.right <= b.right + 0.5 && a.left >= b.left - 0.5, lead: [Math.round(a.left), Math.round(a.right)], box: [Math.round(b.left), Math.round(b.right)], focus: document.activeElement?.id ?? null,
		describes: document.querySelector("#send-check").getAttribute("aria-describedby") }; })()`;

/** @param {any} con the `con` fixture  @param {any} h uiHelpers(con, …) */
export function p3(con, h) {
	const { ev, wait } = con;
	const p = {};
	p.key = async (k) => { await con.key(k); await wait(120); };
	p.until = async (fn, pred, ms = 8000) => {
		let last, err = null;
		const t0 = Date.now();
		for (let i = 0; ; i++) {
			try { last = await fn(); err = null; if (pred(last)) return last; } catch (e) { err = e; /* the page may be navigating: try again */ }
			// (an expression that never evaluated, a typo in a ported string, surfaces as its own error, not as a timeout)
			if (Date.now() - t0 >= ms) { if (err) throw err; return last; }
			await wait([100, 150, 250][Math.min(i, 2)]);
		}
	};
	/** p.read(settleMs, fn, pred, ms): p.until, then the runner's own settle (`settleMs`, the fixed wait the runner had before this
	 *  read), then ONE fresh read, which is what the check asserts on. For snapshots whose check also claims something a later repaint
	 *  could undo (the focus "still" on a control, "never folded", "keeps its height", a note "not" written): the poll only finds the
	 *  arrival; the asserted state is read no earlier after it than the runner read it (PORTING rule 5). */
	p.read = async (settleMs, fn, pred, ms = 8000) => { await p.until(fn, pred, ms); await wait(settleMs); return fn(); };
	/** A test's fresh page is about:blank, where localStorage and window.__mock are refused; the old runner always had the mock-up
	 *  loaded from an earlier section. Load it once (no ready wait) before a step that touches storage or the mock before its go(). */
	p.loaded = async () => { if (!con.page.url().startsWith("file:")) await con.go("#theme=atlas&tab=fleet&dock=agent", { ready: false }); };
	/** A CDP command on the test's page (the runner's send(): Emulation.setTimezoneOverride and the like). */
	p.cdp = async (method, params = {}) => { p._cdp ??= await con.page.context().newCDPSession(con.page); return p._cdp.send(method, params); };
	// ---- Task 18 carry (ui-test.mjs 3866-3867)
	p.t18storage = (raw) => ev(`(() => { const nv = ${raw === undefined ? `localStorage.getItem("vmh-drafts")` : JSON.stringify(raw)}; dispatchEvent(new StorageEvent("storage", { key: "vmh-drafts", newValue: nv, storageArea: localStorage })); return true; })()`);
	p.t18stored = (text) => ev(`(localStorage.getItem("vmh-drafts") ?? "").includes(${JSON.stringify(text)})`);
	return p;
}
