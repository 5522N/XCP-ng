// p3t9-bloom.spec.mjs: Atlas phase 3 Task 9 (design P3-5, plan Task 9): SELECTIVE BLOOM, the first thing to cut. Written in Playwright
// only (ruling S10: scene3d-test.mjs is frozen); every check here is PORT-ONLY (tools/port-only.json), written before the code and seen
// failing first.
//
// What is built (web/scene3d-gfx.js): at High only, after the scene is drawn as before, a second render of the BLOOM LAYER (three.js
// layer 1) through EffectComposer + RenderPass + UnrealBloomPass into half-float targets, every other object drawn black so it still
// hides what is behind it, then one full-screen quad adds the glow over the canvas. Only the selection ring and the active flow
// particles are on that layer, and nothing of a fault ever is. Balanced and Low never build the composer.
//
// What the checks read: window.__mock.sceneQuality.look().gfx.bloom (scene3d-gfx.js qualityLook().bloom, read only):
//   composer   a composer exists now
//   composers  how many composers were built since the scene started (Balanced and Low: 0)
//   passes     how many bloom passes were rendered since the scene started (the positive half: High really draws them)
//   layer      every object of the scene on the bloom layer, from a traverse of the whole scene ({ name, type }), never a kept list
//   vms        the keys ("vm:<id>") of the guests with any object on the bloom layer (always empty)
//   ring       whether the selection ring is on the bloom layer now
//   parts      { bloom, plain }: the flow particles drawn last frame on the bloom layer and off it (a fault guest's own flows)
// Headless loads are at ?quality=low (lib/s3.mjs); every check here names its level explicitly.
import { test, mockChecks } from "../../lib/s3.mjs";

const LOOK = `JSON.stringify(window.__mock?.sceneQuality?.look?.() ?? null)`;
/** The quality record, parsed (null before the hook exists). */
const look = async (ev) => JSON.parse(await ev(LOOK));
/** The bloom part of it (null when missing, so a missing hook FAILS a check, never throws). */
const bloom = async (ev) => (await look(ev))?.gfx?.bloom ?? null;
/** Poll `fn` (async, returns truthy) every 100 ms for up to `ms`; returns the last value. */
const until = async (wait, fn, ms) => { let v; for (const t0 = Date.now(); !(v = await fn()) && Date.now() - t0 < ms; await wait(100)); return v; };
/** Draw `n` frames, one at a time (kick, then two animation frames), in the page: one active period. */
const drive = (ev, n) => ev(`(async () => { for (let i = 0; i < ${n}; i++) { window.__mock.sceneQuality.kick(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); } return true; })()`);
/** Loaded at `quality` with the add-ons ready (High and Balanced) or the scene drawn (Low). */
const loadAt = async (s3, quality, hash = "#theme=dark&tab=environment") => {
	await s3.go(hash, 0, { quality });
	return until(s3.wait, async () => { const q = await look(s3.ev); return q && q.level === quality && (quality === "low" || q.env === "ready") && q.gfx?.drawnSince >= 1 ? q : null; }, 15_000);
};
/** Select a guest by a real click on its block's centre; returns its scene key ("vm:<id>") once the ring sits on it, else null. */
const select = async (s3, name) => {
	const at = await s3.blockAt(name);
	if (!at) return null;
	await s3.click(at.x, at.y);
	return until(s3.wait, async () => { const s = JSON.parse(await s3.ev(`JSON.stringify(window.__mock.sceneStats?.() ?? null)`)); const b = (s?.blocks ?? []).find((x) => x.name === name);
		return b && s?.ring?.key === `vm:${b.key}` && s.ring.visible ? s.ring.key : null; }, 5000);
};
const names = (b) => (b?.layer ?? []).map((o) => o.name).sort();
const J = (x) => JSON.stringify(x);

test("P3 T9: at High the bloom layer holds only the ring and flow particles", mockChecks(
	"P3 T9: at High the bloom layer holds only the ring and flow particles"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	const hi = await loadAt(s3, "high");
	const sel = await select(s3, "web-04");
	const p0 = (await bloom(ev))?.passes ?? null;
	await drive(ev, 10);
	const b = await bloom(ev);
	await s3.shot("p3t9-high-selected");
	// Exactly the two: the selection ring and the flow particles; no guest, component, lane or plate; the pass really runs.
	check("P3 T9: at High the bloom layer holds only the ring and flow particles",
		hi?.level === "high" && !!sel && b?.composer === true && b.composers === 1 && J(names(b)) === J(["flow particles", "selection ring"]) && b.ring === true
		&& Array.isArray(b.vms) && b.vms.length === 0 && Number.isInteger(p0) && b.passes > p0,
		J({ sel, p0, b }).slice(0, 900));
});

test("P3 T9: a fault block is never on the bloom layer", mockChecks(
	"P3 T9: a fault block is never on the bloom layer"), async ({ s3, check }) => {
	test.setTimeout(180_000); // (the states fixture's guests with figures are read within about a minute, one vm-stats read per 10 s tick)
	const { ev, wait } = s3;
	// #states=1 (mock-sim.js): six guests, cache-01 a fault with a figure and web-03 no sample AND a fault.
	const hi = await loadAt(s3, "high", "#theme=dark&tab=environment&states=1");
	// wait for cache-01's own net flows (they come with its first vm-stats read), so the particles' half of the rule is not vacuous
	const faultFlows = async () => JSON.parse(await ev(`JSON.stringify((window.__mock.sceneStats?.()?.flows ?? []).filter((f) => f.vm === "cache-01" && f.kind === "net" && f.rate > 0).map((f) => f.key))`));
	const ff = await until(wait, async () => { const f = await faultFlows(); return f.length ? f : null; }, 90_000);
	const blocks = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.blocks ?? [])`));
	const faultKeys = blocks.filter((x) => x.look?.shellRole === "error").map((x) => `vm:${x.key}`);
	// the fault guest selected: its ring is drawn (mint, as ever) but NOT on the bloom layer; its own particles are drawn off the layer
	const selF = await select(s3, "cache-01");
	await drive(ev, 20);
	const bf = await bloom(ev);
	await s3.shot("p3t9-fault-selected");
	// then a healthy guest selected: the ring is back on the layer (so the fault half above cannot be vacuous)
	await s3.key("Escape"); await wait(300); // (close cache-01's card: it can cover the next block)
	const selOk = await select(s3, "web-04");
	await drive(ev, 5);
	const bo = await bloom(ev);
	await s3.shot("p3t9-healthy-beside-fault"); // (ruling T9-3: a healthy neighbour's glow may spill over a fault block; the final review decides)
	check("P3 T9: a fault block is never on the bloom layer",
		hi?.level === "high" && faultKeys.length === 2 && !!ff && !!selF && !!selOk
		&& bf?.composer === true && Array.isArray(bf.vms) && bf.vms.length === 0 && bf.ring === false && bf.parts?.plain > 0 && names(bf).every((n) => n === "flow particles" || n === "selection ring")
		&& bo?.ring === true && Array.isArray(bo.vms) && bo.vms.length === 0,
		J({ faultKeys, ff, selF, bf, selOk, bo: { ring: bo?.ring, vms: bo?.vms } }).slice(0, 900));
});

test("P3 T9: Balanced and Low create no composer", mockChecks(
	"P3 T9: Balanced and Low create no composer"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	const out = {};
	for (const q of ["balanced", "low"]) {
		const l = await loadAt(s3, q);
		await select(s3, "web-04");
		await drive(ev, 20);
		out[q] = { level: l?.level, b: await bloom(ev) };
	}
	// the positive half: High builds one and draws its passes; stepped down (injected slow frames, as Task 8's check) to Balanced and
	// then Low, the composer is gone and no further pass is drawn
	const hi = await loadAt(s3, "high");
	await select(s3, "web-04"); await drive(ev, 10);
	const bh = await bloom(ev);
	await ev(`window.__mock.sceneQuality.inject(Array(60).fill(30))`); await drive(ev, 75);
	const bal = await until(wait, async () => { const q = await look(ev); return q?.level === "balanced" && q.gfx?.drawnSince >= 1 ? q : null; }, 5000);
	const bb = await bloom(ev);
	await drive(ev, 10);
	const bb2 = await bloom(ev); // (10 frames drawn at Balanced: not one more bloom pass)
	await ev(`window.__mock.sceneQuality.inject(Array(60).fill(30))`); await drive(ev, 75);
	const low = await until(wait, async () => { const q = await look(ev); return q?.level === "low" && q.gfx?.drawnSince >= 1 ? q : null; }, 5000);
	await drive(ev, 10);
	const bl = await bloom(ev);
	// and back to High by the owner's button (Low → High): the composer is rebuilt from the classes already loaded (no second load) and
	// draws again
	await ev(`(document.querySelector("#s3-quality")?.click(), true)`);
	const back = await until(wait, async () => { const q = await look(ev); return q?.level === "high" && q.env === "ready" && q.gfx?.drawnSince >= 1 ? q : null; }, 8000);
	await ev(`(document.querySelector("#s3-stage").focus(), true)`); await s3.key("Escape"); await wait(200);
	await select(s3, "web-04"); await drive(ev, 10);
	const br = await bloom(ev);
	const none = (b) => b?.composer === false && b.composers === 0 && b.passes === 0;
	check("P3 T9: Balanced and Low create no composer",
		out.balanced?.level === "balanced" && none(out.balanced.b) && out.low?.level === "low" && none(out.low.b)
		&& hi?.level === "high" && bh?.composer === true && bh.composers === 1 && bh.passes > 0
		&& bal?.level === "balanced" && bb?.composer === false && bb.passes >= bh.passes && bb2?.composer === false && bb2.passes === bb.passes
		&& low?.level === "low" && bl?.composer === false && bl.composers === 1 && bl.passes === bb2.passes
		&& back?.level === "high" && br?.composer === true && br.composers === 2 && br.passes > bl.passes,
		J({ out, bh, bb, bb2, bl, br }).slice(0, 1100));
});

// Ruling T9-2 (the design, 6.1, is binding): bloom is OFF under reduced motion, from the map's own motion switch or from the system's
// prefers-reduced-motion; the composer is not used while it is on, and turning motion back on brings the bloom back without a reload.
test("P3 T9: reduced motion takes bloom away at High and gives it back", mockChecks(
	"P3 T9: reduced motion (the map's switch, then prefers-reduced-motion) takes bloom away at High and motion back on restores it, without a reload"), async ({ s3, check }) => {
	const { ev, wait, page } = s3;
	const hi = await loadAt(s3, "high");
	const sel = await select(s3, "web-04");
	await drive(ev, 10);
	const on0 = await bloom(ev);
	// (the switch relabels itself from an observer: read its words after a moment)
	const motionBtn = async () => { await ev(`(document.querySelector("#s3-motion")?.click(), true)`); await wait(200); return ev(`document.querySelector("#s3-motion")?.textContent ?? null`); };
	const offWord = await motionBtn(); // (the switch: motion off)
	await drive(ev, 3); const off0 = await bloom(ev);
	await drive(ev, 20); const off1 = await bloom(ev);
	const onWord = await motionBtn(); // (motion on again)
	await drive(ev, 10); const on1 = await bloom(ev);
	await page.emulateMedia({ reducedMotion: "reduce" }); await wait(300);
	await drive(ev, 3); const sys0 = await bloom(ev);
	await drive(ev, 20); const sys1 = await bloom(ev);
	await page.emulateMedia({ reducedMotion: "no-preference" }); await wait(300);
	await drive(ev, 10); const on2 = await bloom(ev);
	const isOn = (b) => b?.active === true && b.ring === true;
	const isOff = (b) => b?.active === false && b.ring === false && b.parts?.bloom === 0;
	check("P3 T9: reduced motion (the map's switch, then prefers-reduced-motion) takes bloom away at High and motion back on restores it, without a reload",
		hi?.level === "high" && !!sel && /off/.test(offWord ?? "") && /on/.test(onWord ?? "")
		&& isOn(on0) && on0.passes > 0
		&& isOff(off0) && isOff(off1) && off1.passes === off0.passes
		&& isOn(on1) && on1.passes > off1.passes
		&& isOff(sys0) && isOff(sys1) && sys1.passes === sys0.passes
		&& isOn(on2) && on2.passes > sys1.passes,
		J({ sel, offWord, onWord, on0, off0, off1, on1, sys0, sys1, on2 }).slice(0, 1200));
});

// Added with the implementation (advisor's review of the plan: the hooks above cannot see pixels, so a wiped or washed-out canvas, or a
// glow that never reaches the screen, would pass them). The same view at High and then at Balanced (the toolbar's button: the camera,
// the selection and the data unchanged): round the selected guest's block, High must be BRIGHTER in places (the glow; Balanced has no
// bloom, and High's only other difference, the contact shadows, only darkens); over the whole stage the two must stay nearly the same.
// Screenshots are decoded in the page (createImageBitmap of the PNG bytes: no file, no URL) and compared as luminance 0-255.
// Run in the dark AND the light theme: the occluders' black and the fog's black during the pass matter most on a light canvas (a canvas-
// coloured occluder or fog would bloom the whole stage there), so the name is declared twice.
test("P3 T9: the glow reaches the screen round the selected ring and nowhere else", mockChecks(
	"P3 T9: at High the bloom brightens the canvas round the selected guest's ring and leaves the rest of the stage as Balanced draws it (not wiped, not washed out)",
	"P3 T9: at High the bloom brightens the canvas round the selected guest's ring and leaves the rest of the stage as Balanced draws it (not wiped, not washed out)",
	"P3 T9 fix 1: the glow is added at full strength (the quad blends one, one; not scaled by the bloom's own alpha): round the selected ring the summed brightening is at least 100,000 levels and the halo's tail (lifted 2-8 levels) covers at least 5,000 pixels",
	"P3 T9 fix 1: the glow is added at full strength (the quad blends one, one; not scaled by the bloom's own alpha): round the selected ring the summed brightening is at least 100,000 levels and the halo's tail (lifted 2-8 levels) covers at least 5,000 pixels"), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait, page } = s3;
	for (const theme of ["dark", "light"]) {
	const hi = await loadAt(s3, "high", `#theme=${theme}&tab=environment`);
	await ev(`(document.querySelector("#s3-full")?.click(), true)`); await wait(800); // (full height: the ring at a readable size)
	const sel = await select(s3, "web-04");
	await s3.key("Escape"); await page.mouse.move(5, 5); await wait(900); // (no card, no tooltip; the ring has settled)
	const stage = JSON.parse(await ev(`JSON.stringify((() => { const r = document.querySelector("#s3-stage").getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top) + 40, width: Math.round(r.width), height: Math.round(r.height) - 40 }; })())`));
	const at = await s3.blockAt("web-04");
	const box = at ? { x: Math.round(at.x - 120) - stage.x, y: Math.round(at.y - 70) - stage.y, w: 240, h: 160 } : null;
	const shotHi = (await page.screenshot({ clip: stage })).toString("base64");
	const blend = (await bloom(ev))?.blend ?? null; // (fix round 1: the quad's blend as built)
	await ev(`(document.querySelector("#s3-quality")?.click(), true)`);
	const bal = await until(wait, async () => { const q = await look(ev); return q?.level === "balanced" && q.gfx?.drawnSince >= 2 ? q : null; }, 8000);
	await wait(500);
	const shotBal = (await page.screenshot({ clip: stage })).toString("base64");
	const cmp = box ? await page.evaluate(async ([a, b, bx]) => {
		const lum = async (b64) => { const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); const im = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
			const c = new OffscreenCanvas(im.width, im.height), g = c.getContext("2d"); g.drawImage(im, 0, 0); const d = g.getImageData(0, 0, im.width, im.height).data;
			const L = new Float32Array(im.width * im.height); for (let i = 0; i < L.length; i++) L[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2]; return { L, w: im.width, h: im.height }; };
		const A = await lum(a), B = await lum(b);
		let brighter = 0, sumAbs = 0, far = 0, glowSum = 0, tail = 0, peak = 0;
		for (let y = 0; y < A.h; y++) for (let x = 0; x < A.w; x++) { const i = y * A.w + x, dv = A.L[i] - B.L[i]; sumAbs += Math.abs(dv);
			const inBox = x >= bx.x && x < bx.x + bx.w && y >= bx.y && y < bx.y + bx.h; if (inBox && dv > 8) brighter++; if (!inBox && Math.abs(dv) > 40) far++;
			// (fix round 1) the glow's own figures in the box: its summed brightening, its tail (pixels lifted by 2 to 8 levels: the soft
			// halo round the sharp ring) and its peak
			if (inBox && dv > 0) { glowSum += dv; if (dv > 2 && dv <= 8) tail++; if (dv > peak) peak = dv; } }
		return { brighter, glowSum: Math.round(glowSum), tail, peak: Math.round(peak), meanAbs: Math.round((sumAbs / (A.w * A.h)) * 100) / 100, far, w: A.w, h: A.h, same: A.w === B.w && A.h === B.h };
	}, [shotHi, shotBal, box]) : null;
	check("P3 T9: at High the bloom brightens the canvas round the selected guest's ring and leaves the rest of the stage as Balanced draws it (not wiped, not washed out)",
		hi?.level === "high" && !!sel && bal?.level === "balanced" && cmp?.same === true && cmp.brighter >= 40 && cmp.meanAbs < 3 && cmp.far < 0.01 * cmp.w * cmp.h,
		J({ theme, sel, box, cmp }));
	// Fix round 1 (task-9-review Important 1): UnrealBloomPass writes alpha = max(rgb), so a quad blended SRC_ALPHA, ONE (three's plain
	// AdditiveBlending) scaled every pixel's glow by its own peak and left the halo's tail about ten times too weak. The glow must be ADDED:
	// the blend as built is one, one, and the measured halo is that of a true add (at the review's commit: summed 17,763 and 17,977, tail
	// 1,167 and 1,129 pixels; with one, one: about 400,000-480,000 and 14,000-15,000).
	check("P3 T9 fix 1: the glow is added at full strength (the quad blends one, one; not scaled by the bloom's own alpha): round the selected ring the summed brightening is at least 100,000 levels and the halo's tail (lifted 2-8 levels) covers at least 5,000 pixels",
		hi?.level === "high" && blend?.blending === "custom" && blend.src === "one" && blend.dst === "one" && cmp?.glowSum >= 100_000 && cmp.tail >= 5000,
		J({ theme, blend, glowSum: cmp?.glowSum, tail: cmp?.tail, peak: cmp?.peak }));
	}
});
