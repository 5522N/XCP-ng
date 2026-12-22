// fw-helpers.mjs: DEV ONLY. Helpers for the Atlas phase 3 FINAL FIX WAVE's specs (specs/3d/fw-*.spec.mjs; the findings list is
// .superpowers/sdd/2026-12-19-atlas-phase3-environment/fix-wave-findings.md). Every check in those specs is PORT-ONLY (ruling S10:
// Playwright only; tools/port-only.json), written before the fix and seen failing first.
//
//   VIEWS           the sizes the wave checks: 1440 full width (the dock hidden, vmh-focus), 1440 with the dock open (the 960 px band),
//                   1280 with the dock open, 1120 x 768 and 720 x 450 at device scale 2 (200 %; a describe with test.use)
//   fresh(s3, v)    a load with FRESH preferences (localStorage cleared, then only the view's own keys), then the first frame
//   onTop(ev, sel)  whether the element's centre is the element itself (or inside it) for elementFromPoint: nothing paints over it
//   inv(name)       the mock inventory entry of a fixture guest, as an expression (the fault injections)
//   urgent(ev)      the urgent chip and its list as the page shows them
import { MOCK_VMS } from "../../../fixtures.js";

export const J = (x) => JSON.stringify(x);
/** Poll `fn` (async, returns truthy) every `step` ms for up to `ms`; returns the last value. */
export const until = async (wait, fn, ms, step = 200) => { let v; for (const t0 = Date.now(); !(v = await fn()) && Date.now() - t0 < ms; await wait(step)); return v; };
/** A fixture guest's uuid, from the FIXTURE (never from the code under test). */
export const uuidOf = (name) => MOCK_VMS.find((v) => v.name === name)?.uuid ?? null;
export const inv = (n) => `window.__mock.inventory.vms.find((e) => e.vm === ${J(n)})`;

/** The wave's sizes. `focus` hides the dock (the workspace takes the whole width); `dpr` needs its own describe (test.use). */
export const VIEWS = {
	full1440: { name: "1440 x 900 full width", viewport: { width: 1440, height: 900 }, focus: true },
	dock1440: { name: "1440 x 900 dock open", viewport: { width: 1440, height: 900 }, focus: false },
	dock1280: { name: "1280 x 800 dock open", viewport: { width: 1280, height: 800 }, focus: false },
	w1120: { name: "1120 x 768", viewport: { width: 1120, height: 768 }, focus: false },
	z200: { name: "720 x 450 @2 (200 %)", viewport: { width: 720, height: 450 }, focus: false, dpr: 2 },
};

/**
 * A load with fresh preferences: every stored key cleared, then the view's own (the dock hidden for "full width"), the viewport set,
 * and the map's first frame waited for.
 * @param {object} s3     the s3 fixture
 * @param {object} v      a VIEWS entry
 * @param {string} hash   the page's hash (tab, theme, band …)
 * @param {object} opts   { quality, prefs: { key: value } (stored as JSON), frame }
 */
export async function fresh(s3, v, hash = "#theme=dark&tab=environment", { quality = "low", prefs = {}, frame = true } = {}) {
	await s3.page.setViewportSize(v.viewport);
	// (the mock-up's every hash resets the dock's preferences, "vmh-focus" included: a view without the dock says so in its hash,
	// focus=1; found at item 10: until then "full width" loaded with the dock open, the 960 px band, like "dock open")
	if (v.focus && !/(^|[#&])focus=1(&|$)/.test(hash)) hash = `${hash}&focus=1`;
	await s3.go(hash, 0, { frame: false, quality });
	await s3.ev(`(() => { localStorage.clear(); const p = ${J({ ...(v.focus ? { "vmh-focus": true } : {}), ...prefs })}; for (const [k, x] of Object.entries(p)) localStorage.setItem(k, JSON.stringify(x)); return true; })()`);
	await s3.go(hash, 0, { frame, quality });
}

/** Is the element (a selector) on top at its own centre: elementFromPoint there is it or inside it? Also its rectangle. A page that
 *  stacks (narrow windows) is first scrolled VERTICALLY as the owner would scroll it, only through ancestors the owner can scroll
 *  (overflow-y auto or scroll, and the document): never a horizontal scroll and never an overflow-hidden box, so a control clipped
 *  off a panel's edge stays off it. */
export const onTop = async (ev, sel) => JSON.parse(await ev(`JSON.stringify((() => { const el = document.querySelector(${J(sel)});
	if (!el || el.hidden || !el.getClientRects().length) return { shown: false };
	{ const r0 = el.getBoundingClientRect();
		if (r0.top < 0 || r0.bottom > innerHeight) {
			const dy = r0.top - Math.max(8, (innerHeight - r0.height) / 2);
			let a = el.parentElement, left = dy;
			for (; a && left; a = a.parentElement) { const o = getComputedStyle(a).overflowY; if ((o === "auto" || o === "scroll") && a.scrollHeight > a.clientHeight) { const t0 = a.scrollTop; a.scrollTop += left; left -= a.scrollTop - t0; } }
			if (left) window.scrollBy(0, left);
		} }
	const r = el.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, hit = document.elementFromPoint(x, y);
	return { shown: true, top: Boolean(hit && (hit === el || el.contains(hit))), hit: hit ? (hit.id || hit.className || hit.tagName) : null, x, y, rect: [r.left, r.top, r.right, r.bottom].map(Math.round),
		inWindow: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }; })())`));

/** The urgent chip and its list (ids are guest identities: the uuid for a guest that has one). */
export const urgent = async (ev) => JSON.parse(await ev(`JSON.stringify((() => { const c = document.querySelector("#env-urgent"), l = document.querySelector("#env-urgent-list");
	return { text: c && !c.hidden && c.offsetParent ? c.textContent : null, n: c && !c.hidden && c.offsetParent ? Number(c.querySelector(".env-urgent-n")?.textContent ?? NaN) : 0,
		open: Boolean(l && !l.hidden), ids: l ? [...l.querySelectorAll("button[data-id]")].map((b) => b.dataset.id) : [],
		focus: window.__mock.sceneStats?.()?.focus ?? null, active: document.activeElement?.dataset?.key ?? null }; })())`));

/** Focus a label (by its data-key) and press a key on it (the map region's own keys: O, U, T, Y …). */
export const keyOnLabel = async (s3, key, k) => { await s3.ev(`(document.querySelector('.s3-lbl[data-key="${key}"]')?.focus({ preventScroll: true }), true)`); await s3.key(k); };
/** The scene key of a fixture guest (its label's data-key), from the page's own blocks. */
export const vmKey = async (ev, name) => ev(`(window.__mock.sceneStats()?.blocks ?? []).find((b) => b.name === ${J(name)})?.key ?? null`);
