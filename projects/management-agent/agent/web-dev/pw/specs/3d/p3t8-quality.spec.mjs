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

/** Every toolbar button inside the bar (Task 5's rule), the bar one row high: { n, bad, height }. */
const FIT = `JSON.stringify((() => { const bar = document.querySelector("#tab-3d .s3-bar"), br = bar.getBoundingClientRect();
	const out = [...bar.querySelectorAll("button")].filter((b) => !b.hidden && b.offsetParent && !b.closest(".s3-focusrow")).map((b) => { const r = b.getBoundingClientRect(); return { id: b.id || b.textContent, ok: r.right <= br.right + 0.5 && r.left >= br.left - 0.5 && r.width > 0 && r.top < br.top + 20 }; });
	// (final fix wave item 8, changed ON PURPOSE: controls that do not fit now move into the toolbar's overflow menu, which a hidden control's offsetParent check would skip, so 'every button inside the bar' could no longer fail; at this size NONE may overflow: the menu's 'more' stays hidden)
	return { n: out.length, bad: out.filter((x) => !x.ok).map((x) => x.id), height: Math.round(br.height), overflow: !(document.getElementById("s3-more-wrap")?.hidden ?? true) }; })())`;

test("P3 T8: High and Balanced build and render without errors", mockChecks(
	"P3 T8: High and Balanced build and render one frame without errors",
	"P3 T8: the quality control fits the toolbar's one row at High, Balanced and Low (1440 x 900, dock open: every button inside the bar)",
	"P3 T8: at High the shadow map is redrawn when the model is redrawn, never for a camera move alone"), async ({ s3, check, problems }) => {
	const { ev, wait } = s3;
	const hi = await loadAt(s3, "high");
	const fits = [JSON.parse(await ev(FIT))];
	{ // the contact shadows' cost: an orbit (arrow keys on the map) redraws no shadow map; a redraw of the model (the metric's button) does
		const redraws = async () => (await look(ev))?.gfx?.shadows?.redraws ?? null;
		await until(wait, async () => { const a = await redraws(); await wait(800); return a === (await redraws()) ? true : null; }, 8000);
		const r0 = await redraws();
		await ev(`(document.querySelector("#s3-stage").focus(), true)`);
		for (const k of ["ArrowLeft", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "ArrowRight"]) { await s3.key(k); await wait(150); }
		await wait(1800); // (measures: the orbit's frames, and the 1.5 s the loop keeps drawing after the last key)
		const r1 = await redraws(), drawnOrbit = (await look(ev))?.drawn;
		await ev(`(document.querySelector("#s3-metric").click(), true)`);
		// (final fix wave item 15, final review M6: the poll's ceiling was 4 s and flaked under load; a redraw of the model under 12 workers
		// can take longer. A real poll, every 100 ms, with a generous 12 s ceiling: a passing run still ends at the first redraw)
		const r2 = await until(wait, async () => { const r = await redraws(); return r > r1 ? r : null; }, 12_000);
		await ev(`(document.querySelector("#s3-metric").click(), document.querySelector("#s3-metric").click(), document.querySelector("#s3-metric").click(), true)`); // (back to CPU)
		check("P3 T8: at High the shadow map is redrawn when the model is redrawn, never for a camera move alone",
			Number.isInteger(r0) && r0 >= 1 && r1 === r0 && r2 > r1, JSON.stringify({ r0, r1, r2, drawnOrbit }));
	}
	await s3.shot("p3t8-high");
	// the toolbar's control: High → Balanced (the owner's choice, remembered)
	await ev(`(document.querySelector("#s3-quality")?.click(), true)`);
	const bal = await until(wait, async () => { const q = await look(ev); return q?.level === "balanced" && q.gfx?.drawnSince >= 1 ? q : null; }, 8000);
	fits.push(JSON.parse(await ev(FIT)));
	await s3.shot("p3t8-balanced");
	await ev(`(document.querySelector("#s3-quality")?.click(), true)`); // (Balanced → Low)
	await until(wait, async () => (await look(ev))?.level === "low", 5000);
	fits.push(JSON.parse(await ev(FIT)));
	check("P3 T8: the quality control fits the toolbar's one row at High, Balanced and Low (1440 x 900, dock open: every button inside the bar)",
		fits.length === 3 && fits.every((f) => f.n >= 10 && f.bad.length === 0 && f.overflow === false) && fits.every((f) => f.height === fits[0].height), JSON.stringify(fits));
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
	// 60 slow frames (30 ms each) through the loop's own recorder: they replace the next 60 drawn frames' times, all inside one active
	// period, so the 60th lifts the mean of the last 60 to 30 ms. (Exactly 60: more would carry over to Balanced and, with the real
	// frames between them, could step it again.)
	await ev(`window.__mock.sceneQuality.inject(Array(60).fill(30))`);
	await drive(ev, 75);
	const st = await until(wait, async () => { const q = await look(ev); return q?.level === "balanced" ? q : null; }, 5000);
	const note = await ev(`(() => { const n = document.querySelector("#s3-quality-note"); return n && !n.hidden && n.offsetParent ? n.textContent : null; })()`);
	await s3.shot("p3t8-stepped");
	check("P3 T8: the injected slow frames step quality down and the toolbar says so",
		hi?.level === "high" && st?.level === "balanced" && st.button === "quality · balanced" && note === "quality lowered: slow frames" && st.note === "quality lowered: slow frames"
		&& st.saved === null && st.gfx?.shadows?.enabled === false && st.gfx.shadows.map === false,
		JSON.stringify({ hi: hi?.level, st, note }).slice(0, 900));
});

test("P3 T8: a step-down during an orbit leaves one animation loop", mockChecks(
	"P3 T8: one frame per display frame: a step-down during an orbit leaves no second animation loop (no two recorded frames share a time)"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	const hi = await loadAt(s3, "high");
	// Orbit (the loop then draws every display frame) while 60 injected slow frames bring the step-down, and keep orbiting a second after
	// it: the level change asks for a frame from inside a frame; a second requestAnimationFrame chain would draw twice per display frame.
	await ev(`(document.querySelector("#s3-stage").focus(), window.__mock.sceneQuality.inject(Array(60).fill(30)), true)`);
	let stepped = null;
	for (let i = 0; i < 40 && !stepped; i++) { await s3.key(i % 2 ? "ArrowLeft" : "ArrowRight"); await wait(120); const q = await look(ev); if (q?.level === "balanced") stepped = q; }
	// keep orbiting until at least 30 frames are recorded at the new level (the level change's shader compiles come first and are not
	// recorded; on a loaded machine they can take a second or more), for at most 15 s
	let log = [];
	for (const t0 = Date.now(); log.length < 30 && Date.now() - t0 < 15_000; log = await ev(`window.__mock.sceneQuality.log()`)) { await s3.key("ArrowLeft"); await wait(120); }
	const ats = log.map((f) => f.at), dup = ats.length - new Set(ats).size;
	check("P3 T8: one frame per display frame: a step-down during an orbit leaves no second animation loop (no two recorded frames share a time)",
		hi?.level === "high" && stepped?.level === "balanced" && log.length >= 30 && dup === 0, JSON.stringify({ stepped: stepped?.level ?? null, frames: log.length, dup }));
});

test("P3 T8: Low draws no shadow map (a fresh Low, and Low reached by stepping down from High)", mockChecks(
	"P3 T8: Low draws no shadow map"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	const fresh = await loadAt(s3, "low");
	// from High, two steps down (High → Balanced → Low): the shadow map High drew must be gone, not only switched off
	const hi = await loadAt(s3, "high");
	const hadMap = hi?.gfx?.shadows?.map === true && hi.gfx.shadows.mapPass === true; // (fix round 1: VSM's blur target too)
	await ev(`window.__mock.sceneQuality.inject(Array(60).fill(30))`); await drive(ev, 75);
	await until(wait, async () => (await look(ev))?.level === "balanced", 5000);
	await ev(`window.__mock.sceneQuality.inject(Array(60).fill(30))`); await drive(ev, 75);
	const down = await until(wait, async () => { const q = await look(ev); return q?.level === "low" && q.gfx?.drawnSince >= 1 ? q : null; }, 5000);
	const none = (q) => q?.gfx?.shadows?.enabled === false && q.gfx.shadows.cast === false && q.gfx.shadows.map === false && q.gfx.shadows.mapPass === false && q.gfx.shadows.catcher === false;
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
	// Motion off, so no particles keep the loop running: the scene then draws only on a change (the mock's data still changes now and
	// then, and each such change draws a frame or two: that is the map's idle).
	await ev(`(document.documentElement.dataset.motion === "off" || document.querySelector("#s3-motion")?.click(), true)`);
	await until(wait, async () => { const a = (await look(ev))?.drawn; await wait(1500); return a === (await look(ev))?.drawn; }, 10_000);
	// From an empty log every drawn frame reads 22 ms (AT the line, so the burst alone never steps) for a burst of 60 frames; during the
	// 30 s idle every frame the mock's data draws reads 5 ms; then, after 1.5 s with no frame at all, ONE frame of 300 ms (a wake-up). The
	// rule must not count that frame. A rule blind to idle gaps (the plain mean of the last 60 frames) would step down here, and the
	// premise below proves it from the frames actually recorded.
	const stable = () => until(wait, async () => { const a = (await look(ev))?.drawn; await wait(1500); return a === (await look(ev))?.drawn; }, 10_000);
	await ev(`(window.__mock.sceneQuality.reset(), window.__mock.sceneQuality.hold(22), true)`);
	await drive(ev, 60);
	const before = await look(ev);
	const n0 = await ev(`(window.__mock.sceneQuality.hold(5), window.__mock.sceneQuality.log().length)`);
	await wait(30_000); // (measures: the idle itself)
	await stable(); // (no frame for 1.5 s: the next one starts a new period)
	const d1 = (await look(ev))?.drawn;
	await ev(`(window.__mock.sceneQuality.hold(null), window.__mock.sceneQuality.inject([300]), window.__mock.sceneQuality.kick(), true)`);
	await until(wait, async () => (await look(ev))?.drawn > d1, 3000);
	await wait(300); // (measures: a step-down would have been applied by now)
	const after = await look(ev);
	const log = await ev(`window.__mock.sceneQuality.log()`);
	const idle = log.slice(n0, -1);
	const naive = log.length >= 60 ? log.slice(-60).reduce((a, f) => a + f.ms, 0) / 60 : null;
	const gapBefore = log.length >= 2 ? log.at(-1).at - log.at(-2).at : null;
	check("P3 T8: idle 30 s then one frame: quality unchanged",
		hi?.level === "high" && before?.level === "high" && n0 >= 60 && gapBefore > 1000 && naive > 22
		&& after?.level === "high" && after.note === null && log.at(-1)?.ms === 300,
		JSON.stringify({ n0, idleFrames: idle.length, gapBefore, naive, after: { level: after?.level, note: after?.note } }).slice(0, 900));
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
