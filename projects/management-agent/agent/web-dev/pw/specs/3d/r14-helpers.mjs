// r14-helpers.mjs: DEV ONLY. Helpers for the fix round after Codex 014 (specs/3d/r14-*.spec.mjs). The surfaces are opened the NATURAL way,
// by real input as an owner would (a click on what is on top, the wheel over what scrolls), because 014-01 lived exactly there: a lane's
// card has to be scrolled to reach "pull forward", and that scrolled its own urgent count away. Reads change nothing.
//
//   R14_VIEWS         the five views: 1440 full width, 1440 with the dock open, 1120 x 768, 720 x 450 at device scale 2 (the 200 %
//                     stand-in) and genuine Chrome page zoom at 200 % ("native200": nativeTest below)
//   nativeTest        `test` with a context of its own: a throwaway profile whose default page zoom is 200 %, and no viewport emulation
//   load              a load with fresh preferences, by view
//   openSurface       "lane" | "card" | "fold" | "list", with a focus mode on so the urgent chip shows
//   newFault          a new urgent guest outside the focus (fixture data), the first candidate that raises the count by one
import { test } from "../../lib/s3.mjs";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { J, until, uuidOf, inv, VIEWS, fresh, urgent } from "./fw-helpers.mjs";
import { MOCK_NETWORKS } from "../../../fixtures.js";

export { J, until, uuidOf, inv, urgent };
export const R14_VIEWS = [VIEWS.full1440, VIEWS.dock1440, VIEWS.w1120, VIEWS.z200, { name: "Chrome page zoom 200 %", native: true }];
export const SURFACES = { lane: "the lane card left open by a pull", card: "a guest card", fold: "a fold list", list: "the list" };
export const PANEL = { lane: "#s3-card", card: "#s3-card", fold: "#s3-fold-list", list: "#s3-list" };
const CANDIDATES = ["dns-01", "mon-01", "media-01", "ci-runner-02", "build-arch-02", "orch-01", "db-01"];

/** Genuine page zoom: Chrome's own default-zoom preference (stored as log base 1.2 of the factor) in a fresh profile folder. */
export const nativeTest = test.extend({
	context: async ({ playwright }, use, testInfo) => {
		const dir = testInfo.outputPath("r14-profile");
		mkdirSync(join(dir, "Default"), { recursive: true });
		writeFileSync(join(dir, "Default", "Preferences"), J({ partition: { default_zoom_level: { x: Math.log(2) / Math.log(1.2) } } }));
		const ctx = await playwright.chromium.launchPersistentContext(dir, { channel: "chrome", viewport: null, deviceScaleFactor: undefined /* (named, so the config's own is not merged in: it needs a viewport) */, args: ["--enable-unsafe-swiftshader", "--hide-scrollbars", "--window-size=1440,988"] });
		await use(ctx);
		await ctx.close(); rmSync(dir, { recursive: true, force: true });
	},
});
/** The test object a view needs. */
export const testFor = (view) => (view.native ? nativeTest : test);

/** A load with fresh preferences. The zoomed view's window is never resized (that would switch viewport emulation on). */
export async function load(s3, view) {
	if (!view.native) { await fresh(s3, view); await s3.wait(700); return; }
	const hash = "#theme=dark&tab=environment";
	await s3.go(hash, 0, { frame: false }); await s3.ev(`(localStorage.clear(), true)`); await s3.go(hash); await s3.wait(700);
	const z = await s3.ev(`innerWidth`);
	if (z > 760) throw new Error(`the page zoom did not take: innerWidth ${z}`);
}

const parse = async (p) => JSON.parse(await p);
export const isOpen = (ev, s) => ev(`(() => { const p = document.querySelector(${J(PANEL[s])}); return Boolean(p && !p.hidden && p.getClientRects().length); })()`);
/** A visible point of an element (its centre first, then a grid), as a person would click it; null when no part of it is on top. */
const spot = (ev, sel) => parse(ev(`JSON.stringify((() => { const e = document.querySelector(${J(sel)}); if (!e || e.hidden || !e.getClientRects().length) return null; const r = e.getBoundingClientRect();
	for (const fy of [0.5, 0.25, 0.75]) for (const fx of [0.5, 0.15, 0.3, 0.7, 0.85]) { const x = r.left + r.width * fx, y = r.top + r.height * fy; if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue; const h = document.elementFromPoint(x, y); if (h && (h === e || e.contains(h))) return { x, y }; }
	return null; })())`));
/** A real click on an element where it is on top. → whether it was possible */
export async function click(s3, sel) { const p = await spot(s3.ev, sel); if (!p) return false; await s3.page.mouse.click(p.x, p.y); await s3.wait(350); return true; }
/** The same, after bringing it into view with the real wheel over its own scroller (a card), else over the page (never over the map). */
export async function clickScroll(s3, sel) {
	for (let i = 0; i < 8 && !(await spot(s3.ev, sel)); i++) {
		const w = await parse(s3.ev(`JSON.stringify((() => { const e = document.querySelector(${J(sel)}); if (!e || !e.getClientRects().length) return null; let a = e.parentElement;
			const own = (n) => { const o = getComputedStyle(n).overflowY; return (o === "auto" || o === "scroll") && n.scrollHeight > n.clientHeight + 2; };
			while (a && !own(a)) a = a.parentElement;
			const er = e.getBoundingClientRect();
			if (a && a !== document.body && a !== document.documentElement) { const r = a.getBoundingClientRect(), t = Math.max(r.top, 0), b = Math.min(r.bottom, innerHeight); return { x: Math.max(r.left + 12, 1), y: (t + b) / 2, dy: Math.max(-400, Math.min(400, er.top - (t + (b - t) / 3))) }; }
			for (const y of [6, 20, 40, innerHeight - 6, innerHeight / 2]) for (const x of [innerWidth - 6, 6, innerWidth / 2]) { const h = document.elementFromPoint(x, y); if (h && !h.closest("#s3-stage, canvas")) return { x, y, dy: Math.max(-400, Math.min(400, er.top - innerHeight / 2)) }; }
			return null; })())`));
		if (!w || Math.abs(w.dy) < 2) break;
		await s3.page.mouse.move(w.x, w.y); await s3.page.mouse.wheel(0, Math.round(w.dy)); await s3.wait(300);
	}
	return click(s3, sel);
}
/** A real click on the element of `sel` nearest the urgent chip that is on top at its centre (`skip`: the next ones). */
async function clickNearestChip(s3, sel, skip = 0) {
	const t = await parse(s3.ev(`JSON.stringify((() => { const c = document.getElementById("env-urgent"), cr = c && !c.hidden && c.getClientRects().length ? c.getBoundingClientRect() : null;
		return [...document.querySelectorAll(${J(sel)})].filter((e) => !e.hidden && !e.classList.contains("hid") && e.getClientRects().length).map((e) => { const r = e.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, h = document.elementFromPoint(x, y);
			return { x, y, top: Boolean(h && (h === e || e.contains(h))), d: cr ? Math.hypot(x - (cr.left + cr.right) / 2, y - (cr.top + cr.bottom) / 2) : y }; }).filter((e) => e.top).sort((a, b) => a.d - b.d)[${skip}] ?? null; })())`));
	if (!t) return false;
	await s3.page.mouse.click(t.x, t.y); await s3.wait(350); return true;
}
/** Show connections by real input: a guest's label or block clicked, its card's button, the card's ×. → the guest, or null */
async function connections(s3) {
	const { ev, wait } = s3;
	for (const name of ["web-01", "web-02", "ci-runner-01", "cache-01", "build-arch-01"]) {
		let hit = await click(s3, `#s3-labels .s3-lbl[data-key="vm:${uuidOf(name)}"]:not(.hid)`);
		if (!hit) {
			const at = await parse(ev(`(() => { const b = (window.__mock.sceneStats()?.blocks ?? []).find((x) => x.name === ${J(name)}), r = document.querySelector("#s3-stage").getBoundingClientRect(), c = document.querySelector("#s3-stage canvas"); if (!b?.rect) return "null";
				for (const fy of [0.5, 0.4, 0.6, 0.3, 0.7]) for (const fx of [0.5, 0.4, 0.6, 0.3, 0.7]) { const x = r.left + b.rect.x0 + (b.rect.x1 - b.rect.x0) * fx, y = r.top + b.rect.y0 + (b.rect.y1 - b.rect.y0) * fy; if (document.elementFromPoint(x, y) === c) return JSON.stringify({ x, y }); } return "null"; })()`));
			if (at) { await s3.page.mouse.click(at.x, at.y); await wait(350); hit = true; }
		}
		if (!hit) continue;
		await wait(400);
		if (!(await clickScroll(s3, "#s3-card:not([hidden]) #s3-conn-btn"))) continue;
		await wait(400); await clickScroll(s3, "#s3-card:not([hidden]) .s3-close"); await wait(500);
		if (await ev(`(window.__mock.sceneStats()?.focus?.modes ?? []).includes("connections")`)) return name;
	}
	return null;
}
/** Open surface `s` with a focus mode on. `again`: the mode is on already, only the surface is opened. → a short record */
export async function openSurface(s3, s, again = false) {
	const { ev, wait } = s3, R = {};
	if (s === "lane") {
		const key = (n) => `net:${MOCK_NETWORKS.find((x) => x.name === n).uuid}`;
		for (const n of ["backend", "storage", "dmz", "lan"]) if (await click(s3, `#s3-labels .s3-lbl[data-key="${key(n)}"]:not(.hid)`)) { R.via = `${n} label`; break; }
		// (no lane label on show at this size: a real click on the canvas where a lane's tray lies; scenePickAt only reads)
		if (!R.via) for (const n of ["backend", "storage", "dmz", "lan"]) {
			const pt = await parse(ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect(), c = document.querySelector("#s3-stage canvas"); for (let y = st.top + 6; y < Math.min(st.bottom, innerHeight) - 4; y += 5) for (let x = st.left + 6; x < st.right - 6; x += 5) if (document.elementFromPoint(x, y) === c && window.__mock.scenePickAt(x, y) === ${J(key(n))}) return { x, y }; return null; })())`));
			if (!pt) continue;
			await s3.page.mouse.click(pt.x, pt.y); await wait(350);
			if (await ev(`Boolean(document.querySelector("#s3-card:not([hidden]) #s3-pull-btn"))`)) { R.via = `${n} tray`; break; }
		}
		await wait(300);
		R.pull = await clickScroll(s3, "#s3-pull-btn"); await wait(1000);
		R.scrolled = await ev(`document.querySelector("#s3-card").scrollTop`);
	} else {
		if (!again) R.focus = await connections(s3);
		if (s === "card") R.near = await clickNearestChip(s3, "#s3-labels .s3-lbl.vm");
		else if (s === "list") {
			if (await ev(`Boolean(document.querySelector("#s3-list-btn")?.closest("#s3-more-menu"))`)) await clickScroll(s3, "#s3-more");
			R.btn = await clickScroll(s3, "#s3-list-btn");
		} else for (let i = 0; i < 3 && !(await isOpen(ev, s)); i++) { R.near = await clickNearestChip(s3, "#s3-stage .s3-fold", i); await wait(400); }
		await wait(600);
	}
	R.open = await isOpen(ev, s); R.pageScroll = Math.round(await ev(`scrollY`));
	return R;
}
/** A NEW fault outside the focus: the first candidate that raises the count by one (others are put back). For a fold list a guest folded
 *  into a group is tried last: a fault's label is never folded, so its group may dissolve and the map then closes the list. */
export async function newFault(s3, s) {
	const { ev, wait } = s3, n0 = (await urgent(ev)).n;
	const folded = await parse(ev(`JSON.stringify([...document.querySelectorAll("#s3-stage .s3-fold")].flatMap((g) => (g.dataset.keys ?? "").split(" ")))`));
	const isF = (n) => folded.includes(`vm:${uuidOf(n)}`);
	const order = s === "fold" ? [...CANDIDATES.filter((n) => !isF(n)), ...CANDIDATES.filter(isF)] : CANDIDATES;
	for (const name of order) {
		if ((await ev(`(${inv(name)}?.status ?? null)`)) !== "ok") continue;
		await ev(`(${inv(name)}.status = "unreachable", ${inv(name)}.detail = "ssh: connect timed out after 8 s", document.dispatchEvent(new Event("vmh:refresh")), true)`);
		if (await until(wait, async () => (await urgent(ev)).n === n0 + 1 || null, 5000)) { await wait(700); return { name, uuid: uuidOf(name), n: n0 + 1 }; }
		await ev(`(${inv(name)}.status = "ok", document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(800);
	}
	return null;
}
/** The state R14-1 and R14-2 measure: a load, the surface open, a new fault in (a fold list the fault's redraw closed is opened again). */
export async function surfaceWithFault(s3, view, s) {
	await load(s3, view);
	const setup = await openSurface(s3, s), fault = setup.open ? await newFault(s3, s) : null;
	let reopened = false;
	if (fault && !(await isOpen(s3.ev, s))) { reopened = true; await openSurface(s3, s, true); }
	return { setup, fault, reopened, open: await isOpen(s3.ev, s) };
}
