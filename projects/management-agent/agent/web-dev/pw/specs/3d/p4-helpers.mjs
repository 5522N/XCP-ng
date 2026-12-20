// p4-helpers.mjs: DEV ONLY. Work package P4's own helpers for the 3D project (scene3d-test.mjs), used only by specs/3d/p4-*.spec.mjs.
// Each keeps its ORIGINAL expression string (the check conditions read them): L (254), labelCensus (134), until21/card21 (338-340),
// drag/canvasPt (182-193), dPose (640), PROBE (1102).
//
// Input, as the old runner sent it: the runner drove keys and the mouse through raw CDP Input events. Here
//   p.key(k, mods)    s3.key (keyboard.press with the modifiers) and then the runner's 150 ms (its key() waited 150 ms after each key);
//   p.click(x, y)     CDP mousePressed + mouseReleased at (x, y), NO mouse move before it (Playwright's mouse.click moves first, which the
//                     runner never did: a move would change the hover state the later checks read), then the runner's 250 ms;
//   p.mouse(params)   one raw Input.dispatchMouseEvent with the runner's own parameters (a bare mouseMoved, a wheel at a point, a
//                     shift-drag's modifiers): page.mouse.wheel and keyboard.down("Shift") would add events the old run never sent.
export const L = (n) => `[...document.querySelectorAll(".s3-lbl.vm")].filter((b) => b.querySelector(".n")?.textContent === "${n}")`;

/** A pose's distance from another (angles in radians, the radius relative): 0 = the same pose. (scene3d-test.mjs 640) */
export const dPose = (a, b) => (a && b ? Math.abs(a.theta - b.theta) + Math.abs(a.phi - b.phi) + Math.abs(a.radius - b.radius) / Math.max(1, b.radius) + Math.hypot(...a.target.map((v, i) => v - b.target[i])) / Math.max(1, b.radius) : Infinity);

/** Atlas phase 3 Task 1: PROBE builds RoomEnvironment through PMREMGenerator.fromScene, a composer, a render pass and the bloom pass on
 *  its own small canvas and says whether every instanceof inside three.js held. (verbatim, scene3d-test.mjs 1102) */
export const PROBE = `((T, A) => { const c = document.createElement("canvas"); c.width = c.height = 16; const r = new T.WebGLRenderer({ canvas: c });
	try { const room = new A.RoomEnvironment(), pm = new T.PMREMGenerator(r), rt = pm.fromScene(room, 0.04);
		const comp = new A.EffectComposer(r), rp = new A.RenderPass(room, new T.PerspectiveCamera()), bloom = new A.UnrealBloomPass(new T.Vector2(16, 16), 1, 0.4, 0.85);
		const out = { scene: room instanceof T.Scene, texture: rt.texture instanceof T.Texture, target: rt.isWebGLRenderTarget === true, composer: comp.renderTarget1 instanceof T.WebGLRenderTarget,
			passes: typeof rp.render === "function" && typeof bloom.render === "function" };
		rt.dispose(); pm.dispose(); comp.dispose(); bloom.dispose(); return out; }
	finally { r.dispose(); r.forceContextLoss(); } })`;

/** The P4 3D helpers over one test's s3 fixture. */
export function p4s3(s3) {
	const { ev, wait, page } = s3;
	let cdp = null;
	const send = async (method, params = {}) => { cdp ??= await page.context().newCDPSession(page); return cdp.send(method, params); };
	const p = { send };
	/** The runner's key(k, mods): the key, then its 150 ms. */
	p.key = async (k, mods = 0) => { await s3.key(k, mods); await wait(150); };
	/** The runner's click(x, y): CDP press and release at the point (no move first), then its 250 ms. */
	p.click = async (x, y) => { for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }); await wait(250); };
	/** One raw Input.dispatchMouseEvent (the runner's own parameters). */
	p.mouse = (params) => send("Input.dispatchMouseEvent", params);
	/** The runner's drag (scene3d-test.mjs 182): press, eight moves, release, then its 900 ms. */
	p.drag = async (x0, y0, x1, y1, modifiers = 0) => {
		await send("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y: y0, button: "left", buttons: 1, clickCount: 1, modifiers });
		for (let i = 1; i <= 8; i++) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + ((x1 - x0) * i) / 8, y: y0 + ((y1 - y0) * i) / 8, button: "left", buttons: 1, modifiers });
		await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x1, y: y1, button: "left", buttons: 0, clickCount: 1, modifiers }); await wait(900);
	};
	/** Task 2 fix round 1: the label census at the current view (scene3d-test.mjs 134). */
	p.labelCensus = () => ev(`JSON.stringify((() => {
	const vm = [...document.querySelectorAll("#s3-labels .s3-lbl.vm")];
	const folded = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((g) => !g.hidden).flatMap((g) => (g.dataset.keys ?? "").split(" ").filter(Boolean));
	const faults = vm.filter((b) => b.classList.contains("lvl-fault")).map((b) => b.dataset.key);
	return { total: vm.length, shown: vm.filter((b) => !b.classList.contains("hid")).length, folded: folded.length, faults: faults.length, faultsFolded: faults.filter((k) => folded.includes(k)), faultsHidden: faults.filter((k) => document.querySelector(\`.s3-lbl[data-key="\${k}"]\`)?.classList.contains("hid")) };
})())`).then(JSON.parse);
	/** Wait (at most ms) until the async predicate holds; → its last value (a falsy result fails the check, never hangs). (338) */
	p.until21 = async (fn, ms = 30_000, step = 1000) => { let v; for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(step)) { v = await fn(); if (v) return v; } return v; };
	/** The card of the VM label named n (clicked, read, closed). (340) */
	p.card21 = async (n) => { await ev(`(${L(n)}[0]?.click(), true)`); await wait(350); const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""`); await p.key("Escape"); await wait(100); return t; };
	/** Empty floor under the toolbar: the first point of a short scan where the canvas itself is under the pointer (191). */
	p.canvasPt = async (R) => JSON.parse(await ev(`(() => { const c = document.querySelector("#s3-stage canvas"), R = ${JSON.stringify(R)};
	for (const dy of [70, 60, 80, 50, 90, 110, 130, 150]) for (const fx of [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9, 0.05, 0.95]) { const x = R.left + R.width * fx, y = R.top + dy; if (document.elementFromPoint(x, y) === c) return JSON.stringify([x, y]); }
	return JSON.stringify([R.left + R.width * 0.5, R.top + 70]); })()`));
	/** The scene is on screen and drawing: a canvas and no failure message (the old checks' own expression). */
	p.sceneUp = () => ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden`);
	return p;
}
