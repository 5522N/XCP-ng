// p2-helpers.mjs: DEV ONLY. Helpers that only work package P2 uses (ui-test.mjs lines 1553-3755), ported from the old runner with
// their original expressions (the check strings depend on them). Shared families (t3, t5, t9, t11, t16, t23) are in
// lib/ui-helpers.mjs; this file holds the rest: the old key() with its 120 ms, Task 4's budget helpers, Task 6's palette helpers
// and Task 10's activity-strip readers. It is not a spec (playwright.config.mjs matches *.spec.mjs only).

/**
 * The old runner's key(k): the key down and up, then 120 ms. The 120 ms is kept on purpose: many P2 chains read an intermediate
 * value straight after a key (`await key("z"); const zHidden = await paneShown("dock")`), and that read saw the page 120 ms after
 * the key in every old run. A poll cannot stand in for an intermediate read (there is no "want" to poll for), so the wait stays.
 */
export const key120 = (con) => async (k) => { await con.key(k); await con.wait(120); };

// ---- Task 4: the scheduler's budget (ui-test.mjs 1898-1932) ----------------------------------------------------------------
export const t4 = (con, check) => {
	const { ev, wait } = con;
	const t4counts = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.callCounts())`));
	const t4sum = (c) => Object.values(c).reduce((a, b) => a + b, 0);
	const t4show = (c) => Object.entries(c).sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p.replace(/^\/api\/(view\/)?/, "")} ${n}`).join(", ");
	/** Load a page and wait until it is settled: the scene drawn (a canvas and its caption) and the scheduler's jobs that run at start
	 *  have run once (the old t4load, verbatim). Its failure line was a failure-only check (`check(…, false, …)`, never printed in a
	 *  good run): here it throws with the same words, so the test fails loudly at that point. The 5 s after ready is kept: the budget
	 *  windows were always measured on a page that had been idle for 5 s (the first job bursts have passed). */
	const t4load = async (hashq) => {
		await con.go(`#${hashq}`, { ready: false });
		await wait(3000); // the old go()'s settle before its own ready loop (kept: the 60 s windows were measured after it)
		let ok = false;
		for (let t0 = Date.now(); Date.now() - t0 < 15_000 && !ok; ) {
			ok = await ev(`(() => { const r = window.__mock.pollRuns?.() ?? {}; return !!document.querySelector("#s3-stage canvas") && (r.approvals ?? 0) >= 1 && (r.lock ?? 0) >= 1 && (r.scene ?? 0) >= 1; })()`);
			if (!ok) await wait(250);
		}
		if (!ok) throw new Error(`${hashq}: page polling within 15 s · visibilityState ${await ev(`document.visibilityState`)} · pollRuns ${await ev(`JSON.stringify(window.__mock.pollRuns?.() ?? null)`)}`);
		await wait(5000); // measures: the idle settle before a budget window (as the old runner)
	};
	/** One real window of `ms`: empty the call log, wait (running `during` meanwhile, if given), count. A MEASURED wait. */
	const t4window = async (ms = 60_000, during = null) => {
		await ev(`(window.__mock.calls.length = 0, true)`);
		const t0 = Date.now();
		if (during) await during();
		await wait(Math.max(0, ms - (Date.now() - t0)));
		return t4counts();
	};
	const T4_CEIL = { "/api/approvals": 7, "/api/delegations": 3, "/api/status": 2, "/api/view/lock": 3, "/api/view/health": 1, "/api/watch": 1, "/api/view/host": 1, "/api/view/srs": 1,
		"/api/conversations/list": 3, "/api/view/vms": 2, "/api/view/inventory": 2, "/api/view/networks": 2, "/api/view/availability": 1, "/api/view/backups": 2, "/api/view/patch-status": 2, "/api/view/vm-stats": 7,
		"/api/view/hardware": 2 };
	const t4over = (c) => Object.entries(c).filter(([p, n]) => n > (T4_CEIL[p] ?? 0)).map(([p, n]) => `${p} ${n} > ${T4_CEIL[p] ?? 0}`);
	return { t4counts, t4sum, t4show, t4load, t4window, T4_CEIL, t4over };
};

// ---- Task 6: the command palette (ui-test.mjs 2344-2352) -------------------------------------------------------------------
export const t6 = (con, h) => {
	const { ev, wait } = con;
	const T6_PAL = `document.querySelector("#palette")`;
	const t6state = () => ev(`(() => { const p = ${T6_PAL}, d = p?.querySelector('[role="dialog"]'), q = document.querySelector("#palette-q");
	return { shown: !!p && !p.hidden && p.getClientRects().length > 0, modal: d?.getAttribute("aria-modal") ?? null, label: d?.getAttribute("aria-label") ?? null,
		focus: document.activeElement?.id ?? null, combo: q?.getAttribute("role") ?? null, ctl: q?.getAttribute("aria-controls") ?? null,
		listbox: document.querySelector("#palette-list")?.getAttribute("role") ?? null, active: q?.getAttribute("aria-activedescendant") ?? null }; })()`);
	const t6opts = () => ev(`[...document.querySelectorAll('#palette-list [role="option"]')].map((o) => ({ kind: o.dataset.kind ?? null, label: o.querySelector(".pal-label")?.textContent ?? null, id: o.id, sel: o.getAttribute("aria-selected") }))`);
	const t6type = async (q) => { await ev(`(() => { const i = document.querySelector("#palette-q"); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await wait(120); };
	const t6openKey = async (mod = 4) => { await h.keyMod("k", mod); await wait(150); };
	return { T6_PAL, t6state, t6opts, t6type, t6openKey };
};

// ---- Task 10: the activity strip (ui-test.mjs 2718-2723) -------------------------------------------------------------------
export const t10 = (con) => {
	const { ev } = con;
	return {
		T10S: `document.querySelector("#activity")`,
		t10text: (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e && e.getClientRects().length ? e.textContent : null; })()`),
		t10stats: () => ev(`window.__mock.activityStats?.() ?? null`),
		t10chip: () => ev(`document.querySelector("#chip-agent")?.textContent ?? null`),
		t10run: () => ev(`document.querySelector("#run-state")?.textContent ?? null`),
		T10_SAVED_RE: /^last saved: agent · #(\d+) · \d\d:\d\d:\d\d$/,
	};
};

/**
 * The old runner's 4.5 s settle after a load, as a precondition: the header chips' first reads have all landed (none still shows
 * its "…" placeholder). The ready rule (every scheduler job ran once) can come before the shared lock read has painted its chip;
 * a check that reads the chips' FIRST values (lock · free, reviews · 1 …) waits for this, then reads them once.
 */
export async function chipsRead(con, ids = ["chip-lock", "chip-window", "reviews-btn"]) {
	const { expect } = await import("@playwright/test");
	await expect.poll(() => con.ev(`${JSON.stringify(ids)}.every((id) => { const c = document.querySelector("#" + id); return !!c && !!c.textContent && !/…$/.test(c.textContent); })`), { timeout: 15_000 }).toBe(true);
}

/**
 * A precondition before the first wake (visibilitychange) or first-value read after a load: no API request has STARTED for
 * `quietMs` (mock-api.js logs each call when it starts; the mock answers in well under that). poll.js counts a job's run when it
 * starts and skips a wake for a job whose run is still in flight (ui-test.mjs 2933), so a wake straight after the ready rule could
 * silently re-read nothing; the old runner's 2.5-4.5 s settle after go() had always let the first reads finish. This waits for that
 * state instead of a fixed time. It never stands in for a check: the checks still read their values once, after it.
 */
export async function netQuiet(con, quietMs = 700) {
	const { expect } = await import("@playwright/test");
	await expect.poll(() => con.ev(`Date.now() - (window.__mock.calls.at(-1)?.at ?? 0) >= ${quietMs}`), { timeout: 15_000, intervals: [100, 200, 250] }).toBe(true);
}
