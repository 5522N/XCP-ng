// p3t8-quality.spec.mjs: Atlas phase 3 Task 8 (design P3-5): lighting, shadows and the quality setting. Written in Playwright only
// (ruling S10: scene3d-test.mjs is frozen); every check here is PORT-ONLY (tools/port-only.json), written before the code and seen
// failing first.
//
// The levels (web/scene3d-quality.js QUALITY_LEVELS): High = the environment light (RoomEnvironment through PMREMGenerator, intensity
// 0.55), ACES tone mapping, contact shadows, physical glass; Balanced = High without shadows; Low = none of the add-ons, no tone mapping,
// no shadows, the cheaper glass. Headless runs load the console at ?quality=low (lib/s3.mjs, lib/con.mjs); the checks below that need
// High or Balanced set it explicitly (the URL's `quality`, the toolbar's button, or the stored choice on the served page).
//
// What the checks read: window.__mock.sceneQuality.look() (scene3d.js hooks.sceneQuality: the level, the toolbar's words, the stored
// choice, the renderer as configured, the frame log), inject(list) (slow frame times through the render loop's OWN recorder: each value
// replaces the measured time of one coming drawn frame) and kick() (one frame, as a data change asks for one). The served test reads the
// page's own requests (con.netLog), as p4-served.spec.mjs does.
import { test, checks, mockChecks } from "../../lib/s3.mjs";

const LOOK = `JSON.stringify(window.__mock?.sceneQuality?.look?.() ?? null)`;
/** The quality record, parsed (null before the hook exists). */
const look = async (ev) => JSON.parse(await ev(LOOK));
/** Poll `fn` (async, returns truthy) every 100 ms for up to `ms`; returns the last value. */
const until = async (wait, fn, ms) => { let v; for (const t0 = Date.now(); !(v = await fn()) && Date.now() - t0 < ms; await wait(100)); return v; };
/** Draw `n` frames, one at a time: kick, then two animation frames (the loop draws on the first; the second lets it settle). In the
 *  page, so the frames come about 16-33 ms apart: one active period. */
const drive = (ev, n) => ev(`(async () => { for (let i = 0; i < ${n}; i++) { window.__mock.sceneQuality.kick(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); } return true; })()`);
/** Loaded at `quality` with the environment light ready (High and Balanced) or the scene drawn (Low). */
const loadAt = async (s3, quality, hash = "#theme=dark&tab=environment") => {
	await s3.go(hash, 0, { quality });
	return until(s3.wait, async () => { const q = await look(s3.ev); return q && q.level === quality && (quality === "low" || q.env === "ready") && q.gfx?.drawnSince >= 1 ? q : null; }, 15_000);
};

test("P3 T8: High and Balanced build and render without errors", mockChecks(
	"P3 T8: High and Balanced build and render one frame without errors"), async ({ s3, check, problems }) => {
	const { ev, wait } = s3;
	const hi = await loadAt(s3, "high");
	await s3.shot("p3t8-high");
	// the toolbar's control: High → Balanced (the owner's choice, remembered)
	await ev(`(document.querySelector("#s3-quality")?.click(), true)`);
	const bal = await until(wait, async () => { const q = await look(ev); return q?.level === "balanced" && q.gfx?.drawnSince >= 1 ? q : null; }, 8000);
	await s3.shot("p3t8-balanced");
	const g = (q) => q?.gfx ?? {};
	check("P3 T8: High and Balanced build and render one frame without errors",
		!!hi && hi.env === "ready" && g(hi).toneMapping === "aces" && g(hi).envSet === true && g(hi).envIntensity === 0.55 && g(hi).shadows?.enabled === true && g(hi).shadows.map === true && g(hi).glass === "phys" && hi.button === "quality · high"
		&& !!bal && g(bal).toneMapping === "aces" && g(bal).envSet === true && g(bal).shadows?.enabled === false && g(bal).shadows.map === false && g(bal).glass === "phys" && bal.button === "quality · balanced" && bal.saved === "\"balanced\""
		&& problems.length === 0,
		JSON.stringify({ hi, bal, problems: problems.slice(0, 3) }).slice(0, 900));
});

test("P3 T8: injected slow frames step quality down; the toolbar says so", mockChecks(
	"P3 T8: the injected slow frames step quality down and the toolbar says so"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	const hi = await loadAt(s3, "high");
	// 70 slow frames (30 ms each) through the loop's own recorder, drawn one at a time inside one active period
	await ev(`window.__mock.sceneQuality.inject(Array(70).fill(30))`);
	await drive(ev, 75);
	const st = await until(wait, async () => { const q = await look(ev); return q?.level === "balanced" ? q : null; }, 5000);
	const note = await ev(`(() => { const n = document.querySelector("#s3-quality-note"); return n && !n.hidden && n.offsetParent ? n.textContent : null; })()`);
	await s3.shot("p3t8-stepped");
	check("P3 T8: the injected slow frames step quality down and the toolbar says so",
		hi?.level === "high" && st?.level === "balanced" && st.button === "quality · balanced" && note === "quality lowered: slow frames" && st.note === "quality lowered: slow frames"
		&& st.saved === null && st.gfx?.shadows?.enabled === false && st.gfx.shadows.map === false,
		JSON.stringify({ hi: hi?.level, st, note }).slice(0, 900));
});

test("P3 T8: Low draws no shadow map (a fresh Low, and Low reached by stepping down from High)", mockChecks(
	"P3 T8: Low draws no shadow map"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	const fresh = await loadAt(s3, "low");
	// from High, two steps down (High → Balanced → Low): the shadow map High drew must be gone, not only switched off
	const hi = await loadAt(s3, "high");
	const hadMap = hi?.gfx?.shadows?.map === true;
	await ev(`window.__mock.sceneQuality.inject(Array(70).fill(30))`); await drive(ev, 75);
	await until(wait, async () => (await look(ev))?.level === "balanced", 5000);
	await ev(`window.__mock.sceneQuality.inject(Array(70).fill(30))`); await drive(ev, 75);
	const down = await until(wait, async () => { const q = await look(ev); return q?.level === "low" && q.gfx?.drawnSince >= 1 ? q : null; }, 5000);
	const none = (q) => q?.gfx?.shadows?.enabled === false && q.gfx.shadows.cast === false && q.gfx.shadows.map === false && q.gfx.shadows.catcher === false;
	check("P3 T8: Low draws no shadow map",
		fresh?.level === "low" && none(fresh) && fresh.env === "off" && fresh.gfx.envSet === false && fresh.gfx.toneMapping === "none" && fresh.gfx.glass === "fake"
		&& hadMap && down?.level === "low" && none(down) && down.gfx.envSet === false && down.gfx.toneMapping === "none",
		JSON.stringify({ fresh, hadMap, down }).slice(0, 900));
});

test("P3 T8 (review focus 4): a long idle gap then one slow frame does not step quality down", mockChecks(
	"P3 T8: idle 30 s then one frame: quality unchanged"), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	const hi = await loadAt(s3, "high");
	// Motion off, so nothing but these frames is drawn (no particles; the scene draws only on a change): a real idle.
	await ev(`(document.documentElement.dataset.motion === "off" || document.querySelector("#s3-motion")?.click(), true)`);
	await until(wait, async () => { const a = (await look(ev))?.drawn; await wait(1500); return a === (await look(ev))?.drawn; }, 10_000);
	// 59 frames at 23 ms (over the 22 ms line) in one active period: one short of the 60 needed, so no change yet. A rule that
	// counted the frame after an idle gap would step down at the next frame whatever came between.
	await ev(`window.__mock.sceneQuality.inject(Array(59).fill(23))`);
	await drive(ev, 59);
	const before = await look(ev);
	const d0 = before?.drawn;
	await wait(30_000); // (measures: the idle itself)
	const d1 = (await look(ev))?.drawn;
	await ev(`(window.__mock.sceneQuality.inject([40]), window.__mock.sceneQuality.kick(), true)`);
	await until(wait, async () => (await look(ev))?.drawn > d1, 3000);
	await wait(300); // (measures: a step-down would have been applied by now)
	const after = await look(ev);
	check("P3 T8: idle 30 s then one frame: quality unchanged",
		hi?.level === "high" && before?.level === "high" && before.frames?.injectLeft === 0 && d0 === d1 /* the premise: nothing drawn while idle */
		&& after?.level === "high" && after.note === null && after.frames?.last?.at(-1) === 40 && after.frames.last.at(-2) === 23,
		JSON.stringify({ before: before?.frames, d0, d1, after: { level: after?.level, note: after?.note, frames: after?.frames } }).slice(0, 900));
});

// Ruling T1-M (Task 1 review Minor 1): Task 8 is the first task whose drawing loads the add-ons, so the served page at HIGH pins both
// halves: no add-on is requested on another view or with the scene band collapsed, and drawing the scene does request them (so the
// negative half cannot go vacuous). The stored choice selects High (the URL names no quality here).
test("P3 T8 (T1-M): served at High: add-ons only when the scene is drawn", checks(
	"P3 T8 (T1-M): served at High: no add-on is requested on another view or with the band collapsed; drawing the scene requests the add-ons from /vendor/r185a/addons/",
	"P3 T8 (T1-M): served at High: no exceptions, console errors or CSP reports"), async ({ s3, con, served, problems, check, checkPoll }) => {
	test.setTimeout(90_000);
	const { ev, wait, page } = s3;
	const urls = () => con.netLog.map((r) => r.url);
	const addonReqs = () => urls().filter((u) => /\/vendor\/r\d+[a-z]?\/addons\//.test(u));
	const goSettle = async (path, ms) => { await page.goto(served.url(path)); await wait(ms); };
	const seen = [];
	await goSettle("/login.html", 1500);
	await ev(`(localStorage.setItem("vmh-tab", "fleet"), localStorage.removeItem("vmh-env-band"), localStorage.setItem("atlas.scene.quality", JSON.stringify("high")), true)`);
	con.netLog.length = 0; await goSettle("/", 3000); // (measures: the console's whole start)
	for (const k of ["n", "h", "b", "w", "f"]) { await page.keyboard.press(k); await wait(500); }
	seen.push(...addonReqs());
	await goSettle("/login.html", 1500);
	await ev(`(localStorage.setItem("vmh-tab", "environment"), localStorage.setItem("vmh-env-band", JSON.stringify("collapsed")), true)`);
	con.netLog.length = 0; await goSettle("/", 3500); // (measures)
	const collapsed = (await ev(`document.body.dataset.tab + "/" + document.body.dataset.band`)) === "environment/collapsed";
	seen.push(...addonReqs());
	await page.keyboard.press("v");
	const want = ["environments/RoomEnvironment", "postprocessing/EffectComposer", "postprocessing/RenderPass", "postprocessing/UnrealBloomPass", "postprocessing/ShaderPass", "postprocessing/Pass", "postprocessing/MaskPass", "shaders/CopyShader", "shaders/LuminosityHighPassShader"];
	await checkPoll("P3 T8 (T1-M): served at High: no add-on is requested on another view or with the band collapsed; drawing the scene requests the add-ons from /vendor/r185a/addons/",
		async () => seen.length === 0 && collapsed && want.every((f) => addonReqs().some((u) => u.endsWith(`/vendor/r185a/addons/${f}.js`)))
			&& (await ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden`)), true,
		{ timeout: 12_000, detail: () => `seen before the scene: ${seen.join(",") || "none"} · collapsed ${collapsed} · after V: ${addonReqs().map((u) => u.replace(/^.*\/addons\//, "")).join(",") || "none"}` });
	await wait(600); // (measures: a CSP report for the add-ons' loads would have come)
	check("P3 T8 (T1-M): served at High: no exceptions, console errors or CSP reports", problems.length === 0, problems.join(" | "));
});
