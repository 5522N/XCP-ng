// scene3d-gfx.js: the 3D tab's GRAPHICS (phase 9). It draws what scene3d-layout.js lays out, with three.js, and owns the
// camera, picking, the flows (particles along paths) and the animation loop. scene3d.js owns the data, the DOM (labels,
// cards, legend, text alternative) and decides WHAT is drawn; this module decides HOW.
//
// three.js is passed in (createScene(THREE, …)) rather than imported: scene3d.js loads it lazily on the first opening of
// the 3D tab, so the rest of the console never downloads it, and the single-file mock-up can hand in its inlined copy.
//
// Look (Intersect, and the anatomy skill's "crafted technical object" direction): flat, calm, matte solids lit by one
// key light and a sky/ground fill, so every block shows three face tones; hairline edges on everything; the canvas
// colour as background with fog into it; ONE lime accent, on the selected component only; the error and warning colours
// only for problems; the flow roles (--flow-*, app.css; a categorical palette in Atlas) only for flows. Every colour is read from the page's CSS custom
// properties (setPalette), so both themes work and a theme switch recolours the scene in place.
//
// Updates are DIFFED, never rebuilt: setModel() compares keys (VM names, lane keys, flow keys) with what is on screen.
// A new VM grows out of the floor, a removed one sinks and fades, a moved one glides, a changed state sends a pulse ring;
// the camera is never touched by an update (only by the owner, or by resetView()).
//
// Atlas phase 3 Task 2 (design §14 P3-1, §15 R9-D): guests are GLASS blocks. A near-clear shell (MeshPhysicalMaterial with
// transmission: the tint lerped 80 % to white, attenuation distance 9, the spike's recipe) holds an inner fill whose height is the
// chosen metric on its fixed domain, in the guest's lane colour. The states, each its own channel (scene3d-look.js decides them):
// a measured 0 is an empty shell; no sample is a full-height hatched column (an alpha-tested stripe texture drawn in the browser)
// on a neutral shell; halted is a dashed wire ghost (no shell, fill or hatch; an invisible hit box keeps it pickable); a fault is a
// coral shell with coral edges (missing + fault keeps the hatch too). Lanes are solid, subdued TRAYS (no emissive strip); the sandbox
// tray carries a dashed inset fence. Each guest's label anchor sits to the right of its block (the label column, scene3d-layout.js).
// setGlass("phys" | "fake") swaps every shell to the cheaper transparent shell (Task 8's quality setting will call it).
//
// Atlas phase 3 Task 3 (§14 P3-2, §15 R9-E): the host is a schematic TOWER (scene3d-host.js buildTower), not a rack unit: a body on
// feet, a front bezel with a grille, and a drive cage holding one slab per disk the controller reported, in reported order (hatched
// and empty on a failed read); the inlet, CPU 1 and CPU 2 zones on its side panel are tinted only from their own readings. Fans are
// named on the DOM plate (scene3d.js), never drawn.
//
// Atlas phase 3 Task 7 (§14 P3-4, §15 R9-F): the LAYERS plates (setLayers): four thin plates above the host whose faces are canvases
// scene3d.js paints (scene3d-layers.js: traces only, words in the DOM); they separate over 620 ms (at once under reduced motion) and
// move nothing else. plateRects() says where their faces stand once separated, so scene3d.js can choose the plates or the text table.
//
// Atlas phase 3 Task 8 (§14 P3-5): LIGHTING, SHADOWS AND QUALITY. setQuality(level) applies one of scene3d-quality.js's levels: ACES tone
// mapping (lit materials only: every unlit, palette-exact material, trays, edges, the hatch, accents, particles and plate faces, is
// marked toneMapped false, so the colour roles tuned against each other in Tasks 2 and 7 reach the screen as chosen), the glass kind,
// and soft CONTACT SHADOWS (High only): a shadow-only directional light almost overhead (intensity 0: it lights nothing) and a
// shadow-catcher plane over the trays (ShadowMaterial: it draws only the shadow, so the unlit trays keep their colour), its shadow map
// redrawn only when something on the floor moved or changed (never for a camera move) and DISPOSED when shadows go off.
// setEnvironment(RoomEnvironment) bakes three's RoomEnvironment through PMREMGenerator once (scene.environment, intensity 0.55: it
// reaches the physical and standard materials, the glass and the fills); scene3d.js loads the add-on only when a level needs it.
// The loop records every DRAWN frame's time ({ ms, at }, onFrameTimed) for the automatic step-down (scene3d-quality.js qualityStep).
//
// Atlas phase 3 Task 9 (§14 P3-5, design 6.1): SELECTIVE BLOOM, at High only and never under reduced motion. Two things may glow: the
// selection ring and the flow particles, and only they are ever on the BLOOM LAYER (three.js layer 1; the main camera sees layers 0 and
// 1, so the scene is drawn as before). Nothing of a fault guest is ever on it: a selected fault guest's ring, and the particles of every
// flow whose route passes a fault guest, are drawn off it. After the scene is drawn, an EffectComposer renders the layer alone into its
// half-float targets (RenderPass 1: every layer-0 object in one black override material, fog off, so the glowing things stay hidden
// behind what stands in front of them; RenderPass 2: the layer's objects in their own materials; then UnrealBloomPass), and ONE
// full-screen quad adds the bloom's blur over the canvas (a true add, blend one, one, kept off every fault guest's block by a stencil
// mask: fix round 2; no OutputPass: the canvas is already tone-mapped, and the quad's
// basic material converts the linear blur to the canvas's sRGB). The shadow map is frozen during it (never redrawn by the bloom pass).
// The pass is skipped while nothing on the layer is drawn (no ring, no particles), so bloom never keeps the loop running. setBloomKit
// hands in the add-on classes; the composer exists only while the level wants bloom (leaving High disposes it).
//
// Battery: the loop runs only between start() and stop() (scene3d.js stops it when the tab or the page is hidden), at
// full rate while the owner interacts or something moves, and at about 30 frames per second otherwise. With reduced
// motion (prefers-reduced-motion, or the tab's motion switch) there are no particles, rings or tweens, and a frame is
// drawn only when something changed: flows are then static lines with arrowheads.

import { buildTower } from "./scene3d-host.js";
// (Atlas phase 3 Task 4) the console's motion easing, cubic-bezier(.2,0,0,1), for the preset tween, the hover fade and the ring
import { motionEase as ease4 } from "./scene3d-look.js";
// (Atlas phase 3 Task 8) the environment light's strength
import { ENV_INTENSITY } from "./scene3d-quality.js";

const TAU = Math.PI * 2;
const ease = (t) => (t < 0 ? 0 : t > 1 ? 1 : 1 - Math.pow(1 - t, 3)); // ease-out cubic: calm arrivals

/**
 * @param THREE  the three.js module namespace
 * @param mount  the element the canvas goes into (it is sized to it with a ResizeObserver)
 * @param hooks  { onFrame(api), onPick(key|null, ev), onHover(key|null), reducedMotion: () => boolean, onFrameTimed?(log) } (Task 8:
 *               onFrameTimed gets the frame log, oldest first, read only, after each drawn frame is recorded)
 * @returns the scene api (see the object returned at the end)
 */
export function createScene(THREE, mount, hooks) {
	const V3 = THREE.Vector3;
	// (stencil: Atlas phase 3 Task 9 fix round 2: the bloom's glow is kept off the fault guests' blocks by a stencil mask; r185's default
	// canvas has no stencil buffer)
	const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "low-power", stencil: true });
	renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
	const canvas = renderer.domElement;
	canvas.setAttribute("aria-hidden", "true");
	canvas.className = "s3-canvas";
	mount.prepend(canvas);

	const scene = new THREE.Scene();
	const camera = new THREE.PerspectiveCamera(30, 1, 0.5, 600);
	// (Atlas phase 3 Task 9) the main camera sees the bloom layer too (layer 1): the ring and the particles are drawn as before
	const BLOOM_LAYER = 1;
	camera.layers.enable(BLOOM_LAYER);
	// (Task 9) one frame can now be several renders (the scene, the bloom passes, the glow's quad): the draw counts (stats) are reset once
	// per drawn frame by the loop, so they cover the whole frame at every level
	renderer.info.autoReset = false;
	// No colour literals: the fog's and the sky/ground fill's colours are set from the page's tokens by setPalette (canvas,
	// --grey-0) before the first frame, and the two directional lights keep three.js's default colour, plain white light
	// (a neutral multiplier, not a palette colour); only their intensities are chosen here.
	scene.fog = new THREE.Fog(new THREE.Color(), 60, 160);
	const hemi = new THREE.HemisphereLight(undefined, undefined, 1.6);
	const key = new THREE.DirectionalLight(undefined, 1.9);
	key.position.set(-14, 26, 18);
	const rim = new THREE.DirectionalLight(undefined, 0.45);
	rim.position.set(18, 10, -12);
	scene.add(hemi, key, rim);

	// ---- Atlas phase 3 Task 8 (P3-5): tone mapping, contact shadows, the environment light ---------------------------------------
	const TONE = { aces: THREE.ACESFilmicToneMapping, none: THREE.NoToneMapping };
	// The level in force, as scene3d-quality.js QUALITY_LEVELS describes it. Until scene3d.js sets one, the scene draws as before this
	// task: no tone mapping, no shadows, no environment, the physical glass.
	let Q = { env: false, toneMap: "none", shadows: false, glass: "phys", bloom: false };
	// VSM: a variance shadow map blurred over `radius` texels gives the wide, soft falloff of a contact shadow (PCF's radius stays a thin
	// edge at this map's 30 texels per unit, and r185 deprecates PCFSoftShadowMap with a console warning). Redrawn on demand only.
	renderer.shadowMap.type = THREE.VSMShadowMap;
	renderer.shadowMap.autoUpdate = false;
	renderer.shadowMap.enabled = false;
	// The contact light: almost overhead, so shadows sit under the blocks (contact), not across the next row; intensity 0, so it changes
	// no colour: only the catcher below reads its shadow (ShadowMaterial's shadow mask does not depend on the light's intensity).
	const contact = new THREE.DirectionalLight(undefined, 0);
	contact.shadow.mapSize.set(2048, 2048);
	contact.shadow.radius = 10; contact.shadow.blurSamples = 16; // (VSM's blur: a soft halo round each block's foot, not a cut-out)
	contact.shadow.bias = -0.0004;
	scene.add(contact, contact.target);
	// The catcher: one plane just above the trays' beds (0.04 high) that draws only the shadow, about a third dark. The trays are
	// unlit (their exact subdued mix), so they cannot receive a shadow themselves. Never pickable; hidden whenever shadows are off.
	const catcherMat = new THREE.ShadowMaterial({ opacity: 0.32, depthWrite: false });
	catcherMat.toneMapped = false;
	const catcher = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), catcherMat);
	// (fix round 1, review Minor 3) renderOrder -1: drawn BEFORE every floor overlay (the pulse rings and the guard sweep at 0, the
	// selection pool at 1, the selection and locate rings at 2, the hover brackets at 3), so an overlay is composited over the shadow and
	// keeps its colour role; the catcher sits above them in height (0.042) but writes no depth, so the order alone decides.
	catcher.position.y = 0.042; catcher.receiveShadow = true; catcher.visible = false; catcher.renderOrder = -1;
	scene.add(catcher);
	let shadowDirty = true; // the shadow map is redrawn on the next drawn frame (something on the floor moved or changed)
	let shadowDraws = 0;    // how many times it was redrawn (read by the dev test: a camera move alone redraws nothing)
	let envTex = null;      // RoomEnvironment baked through PMREMGenerator (once; kept while the scene lives)
	let drawnSinceQ = 0;    // frames drawn since the last level change or environment bake (the dev test's "rendered one frame")

	const root = new THREE.Group(); scene.add(root);
	const G = { floor: new THREE.Group(), lanes: new THREE.Group(), comps: new THREE.Group(), vms: new THREE.Group(), flows: new THREE.Group(), fx: new THREE.Group() };
	Object.values(G).forEach((g) => root.add(g));

	// ---- palette ------------------------------------------------------------------------------------------------
	// pal[role] = { c: THREE.Color, a: alpha }. Materials are registered by role so setPalette can recolour in place.
	const pal = {};
	const roleMats = new Map(); // role → Set of { mat, kind: "fill"|"line"|"emit", alpha }
	// A role the palette lacks falls back to the muted token's colour (pal.muted), never a literal.
	const col = (role) => pal[role]?.c ?? pal.muted?.c ?? new THREE.Color();
	const alpha = (role) => pal[role]?.a ?? 1;
	function reg(role, mat, kind = "fill", alphaMul = 1) {
		flat(mat);
		// (Task 8) signal colours stay exact too, lit or not: the markers and lights (emit: amber attention, coral fault, the success and
		// info tones; under ACES an amber ring with its emissive core reads WHITE) and the guests' lane fills (a lane's identity colour)
		if (kind === "emit" || (kind === "fill" && mat.isMeshStandardMaterial)) mat.toneMapped = false;
		if (!roleMats.has(role)) roleMats.set(role, new Set());
		roleMats.get(role).add({ mat, kind, alphaMul });
		paint(mat, role, kind, alphaMul);
		return mat;
	}
	const WHITE = new THREE.Color(1, 1, 1); // (a neutral to lerp toward, not a palette colour)
	/** (Atlas phase 3 Task 8) An UNLIT material (basic, line, points) is palette-exact: the tone mapping High and Balanced apply must not
	 *  shift it (trays, edges, the hatch, accents, particles, plate faces). Of the lit materials, reg() also keeps the markers, lights
	 *  and lane fills exact; what is tone-mapped is the neutral solids (chassis, bezel, floor: lambert) and the glass. */
	function flat(mat) { if (mat && !mat.isMeshLambertMaterial && !mat.isMeshStandardMaterial && !mat.isShadowMaterial) mat.toneMapped = false; return mat; }
	function paint(mat, role, kind, alphaMul) {
		const c = col(role);
		// Glass (Atlas phase 3 Task 2): the shell's tint is the role's colour lerped 80 % to white, and the colour light picks up
		// travelling through it (attenuation) is the role's own. The physical shell is opaque to the sorter (transmission does the
		// see-through); the fake one is a thin transparent shell.
		if (kind === "glass") {
			mat.color.copy(c).lerp(WHITE, mat.userData.fake ? 0.35 : 0.8);
			if (mat.attenuationColor) mat.attenuationColor.copy(c);
			mat.needsUpdate = true;
			return;
		}
		// A tray: the canvas colour with `alphaMul` of the lane's colour mixed in (subdued, never emissive), opaque.
		if (kind === "tray") { mat.color.copy(col("canvas")).lerp(c, alphaMul); mat.transparent = false; mat.opacity = 1; mat.needsUpdate = true; return; }
		if (kind === "emit") { mat.color.copy(c); if (mat.emissive) mat.emissive.copy(c).multiplyScalar(0.55); }
		else mat.color.copy(c);
		const a = alpha(role) * alphaMul;
		mat.transparent = a < 0.999 || mat.userData.forceTransparent === true;
		mat.opacity = a;
		mat.needsUpdate = true;
	}
	const lineMat = (role, alphaMul = 1) => reg(role, new THREE.LineBasicMaterial({ fog: true }), "line", alphaMul);
	const fillMat = (role, alphaMul = 1) => reg(role, new THREE.MeshLambertMaterial({ fog: true }), "fill", alphaMul);
	const emitMat = (role) => reg(role, new THREE.MeshLambertMaterial({ fog: true }), "emit");

	// ---- shared geometry ------------------------------------------------------------------------------------------
	const BOX = new THREE.BoxGeometry(1, 1, 1);
	BOX.translate(0, 0.5, 0); // footprint on the floor: scale y = height
	const BOX_EDGES = new THREE.EdgesGeometry(BOX);
	const CENTRED_BOX = new THREE.BoxGeometry(1, 1, 1);
	// Atlas phase 3 Task 2: a guest's glass block. Every block has the same shell height (the fill, not the shell, carries the metric);
	// the fill and the hatch sit INSET inside it; the label column starts LABEL_GAP past its right edge (scene3d-layout.js DIM.LABEL).
	const BLOCK = { h: 1.25, inset: 0.07, labelGap: 0.06 };
	/** (final fix wave item 4) the floor overlays' height: above the tray beds' top (0.04), the trays' outline (0.045) and the sandbox fence
	 *  (0.05), so the bed never hides a pulse ring, the guard sweep or the selection pool (all depth-tested). */
	const FLOOR_FX = 0.052;
	const MARK = {
		security: new THREE.OctahedronGeometry(0.2),                     // ◆ diamond
		watched: new THREE.ConeGeometry(0.21, 0.36, 3).rotateX(Math.PI),  // ▼ inverted triangle
		unreachable: null,                                              // ✕ built from two bars below
		reboot: new THREE.TorusGeometry(0.17, 0.05, 8, 24),             // ○ ring
		failed: new THREE.BoxGeometry(0.26, 0.26, 0.26),                // ■ square
		stale: new THREE.CylinderGeometry(0.18, 0.18, 0.06, 20),       // ◦ flat disc
	};
	const RING = new THREE.RingGeometry(0.92, 1, 64).rotateX(-Math.PI / 2);
	// A soft round dot for particles: an ALPHA MASK (white texels whose alpha falls off with the radius), computed once into
	// a DataTexture. The particles' colours come from their vertex colours (the palette); the mask only shapes them. Same
	// profile as the former canvas gradient: alpha 1 at the centre, 0.9 at 45 % of the radius, 0 at the edge.
	const dot = (() => {
		const N = 64, px = new Uint8Array(N * N * 4);
		for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
			const r = Math.hypot(x + 0.5 - N / 2, y + 0.5 - N / 2) / (N / 2);
			const a = r >= 1 ? 0 : r <= 0.45 ? 1 - (0.1 * r) / 0.45 : 0.9 * (1 - (r - 0.45) / 0.55);
			px.set([255, 255, 255, Math.round(a * 255)], (y * N + x) * 4);
		}
		// DataTexture defaults to nearest filtering without mipmaps; the canvas texture it replaces was linear with mipmaps,
		// which is what keeps the dots soft when they are drawn small.
		const t = new THREE.DataTexture(px, N, N); t.colorSpace = THREE.SRGBColorSpace;
		t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true; t.needsUpdate = true; return t;
	})();

	// ---- helpers ----------------------------------------------------------------------------------------------------
	// Keys: "vm:<name>" for VMs; "c:<name>" for the fixed components (host, sr, backups, mac, agent, broker, llm, xo, spine, fence),
	// so no VM name (whatever it is) can take a component's, a lane's or a flow's place; "net:<uuid>" lanes;
	// "flow:…" flows.
	const objects = new Map();   // key → { group, kind, labelY, pick: [meshes] }
	const looks = new Map(); // (Atlas Task 21) what a component's state looks like as built (the broker padlock), read by the dev test
	const pickables = [];        // meshes and lines the raycaster tests
	function addPick(key, obj) { obj.userData.key = key; pickables.push(obj); }
	function dropPicks(key) { for (let i = pickables.length - 1; i >= 0; i--) if (pickables[i].userData.key === key) pickables.splice(i, 1); }
	function box(w, h, d, mat, x = 0, y = 0, z = 0) { const m = new THREE.Mesh(BOX, mat); m.scale.set(w, h, d); m.position.set(x, y, z); return m; }
	function edges(w, h, d, mat, x = 0, y = 0, z = 0) { const l = new THREE.LineSegments(BOX_EDGES, mat); l.scale.set(w, h, d); l.position.set(x, y, z); return l; }
	function solid(w, h, d, fill, line, x = 0, y = 0, z = 0) { const g = new THREE.Group(); g.add(box(w, h, d, fill, x, y, z), edges(w, h, d, line, x, y, z)); return g; }
	function polyline(points, mat) { const g = new THREE.BufferGeometry().setFromPoints(points); return new THREE.Line(g, mat); }
	/** Points along a quadratic arc from a to b, lifted by `lift` at its middle. */
	function arc(a, b, lift, n = 24) {
		const mid = a.clone().add(b).multiplyScalar(0.5); mid.y += lift;
		const out = [];
		for (let i = 0; i <= n; i++) { const t = i / n, u = 1 - t; out.push(new V3(u * u * a.x + 2 * u * t * mid.x + t * t * b.x, u * u * a.y + 2 * u * t * mid.y + t * t * b.y, u * u * a.z + 2 * u * t * mid.z + t * t * b.z)); }
		return out;
	}
	const disposeTree = (o) => o.traverse((x) => { if (x.geometry && ![BOX, BOX_EDGES, CENTRED_BOX, RING, ...Object.values(MARK)].includes(x.geometry)) x.geometry.dispose(); });

	// ---- state --------------------------------------------------------------------------------------------------------
	let L = null;                 // the current layout
	const vms = new Map();        // name → vm record (see makeVm)
	const lanes = new Map();      // lane key → { group, lane }
	const flows = new Map();      // flow key → { def, line, pts, cum, len, parts: [t…], acc, arrows }
	const fx = [];                // transient effects: { obj, t0, dur, update(k), done() }
	let hoverKey = null, selKey = null;
	// (Atlas phase 3 Task 5) the keys drawn dimmed by a focus mode ("vm:<id>", "net:<uuid>"): scene3d.js hands in scene3d-focus.js's
	// dimDrawn, so an urgent guest is never in it
	let dimKeys = new Set();
	let staticHash = "";          // components rebuilt only when their inputs change

	// ---- floor -------------------------------------------------------------------------------------------------------
	const floorMat = fillMat("floor");
	const floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), floorMat);
	floor.position.y = -0.01;
	const gridMat = lineMat("grid");
	let grid = null;
	G.floor.add(floor);
	function buildFloor(b) {
		const pad = 14, x0 = Math.floor((b.x0 - pad) / 2) * 2, x1 = Math.ceil((b.x1 + pad) / 2) * 2, z0 = Math.floor((b.z0 - pad) / 2) * 2, z1 = Math.ceil((b.z1 + pad) / 2) * 2;
		floor.scale.set(x1 - x0 + 200, 1, z1 - z0 + 200); floor.position.set((x0 + x1) / 2, -0.01, (z0 + z1) / 2);
		const p = [];
		for (let x = x0; x <= x1; x += 2) p.push(x, 0, z0, x, 0, z1);
		for (let z = z0; z <= z1; z += 2) p.push(x0, 0, z, x1, 0, z);
		if (grid) { G.floor.remove(grid); grid.geometry.dispose(); }
		const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(p, 3));
		grid = new THREE.LineSegments(g, gridMat); G.floor.add(grid);
	}

	// ---- static components: host, storage, backups, the Mac, Xen Orchestra (when not a VM), spine, fence ---------------
	const M = {
		chassis: fillMat("chassis"), chassisLine: lineMat("edge"), bezel: fillMat("bezel"), bay: fillMat("bay"), node: fillMat("node"),
		plate: fillMat("plate", 1), plateLine: lineMat("edgeSoft"), bus: fillMat("bus"), spine: fillMat("bus"), link: lineMat("link"),
		ledOk: emitMat("success"), ledWarn: emitMat("warning"), ledBad: emitMat("error"), ledInfo: emitMat("info"), gauge: emitMat("gauge"),
		glass: fillMat("glass"), tankFill: fillMat("tank"), tankHot: fillMat("warning"), fence: lineMat("fence"), fencePanel: fillMat("fencePanel"), post: fillMat("post"),
		markErr: emitMat("error"), markWarn: emitMat("warning"), markMuted: emitMat("muted"),
		sel: reg("accent", new THREE.MeshBasicMaterial({ fog: false, side: THREE.DoubleSide }), "line"), selLine: lineMat("accent"),
		hover: lineMat("ink"), ringOk: reg("success", new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), "line"),
	};
	M.glass.userData.forceTransparent = true;

	// ---- Atlas phase 3 Task 2: glass shells, fills, the hatch, trays -----------------------------------------------------------
	// Materials are shared per colour role (never one per guest), registered so setPalette recolours them in place.
	let glassKind = "phys";
	const glassMats = new Map(); // role → the shell material of the current kind
	function makeGlass(kind) {
		if (kind === "phys") return new THREE.MeshPhysicalMaterial({ transmission: 1, thickness: 0.25, roughness: 0.06, ior: 1.4, metalness: 0, attenuationDistance: 9, specularIntensity: 1, fog: true });
		const m = new THREE.MeshPhysicalMaterial({ transparent: true, opacity: 0.16, roughness: 0.08, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.1, depthWrite: false, fog: true });
		m.userData.fake = true;
		return m;
	}
	const glassMat = (role) => { if (!glassMats.has(role)) glassMats.set(role, reg(role, makeGlass(glassKind), "glass")); return glassMats.get(role); };
	/** Swap every shell to the physical (transmission) or the cheaper transparent glass ("phys" | "fake"). */
	function setGlass(kind) {
		const k = kind === "fake" ? "fake" : "phys";
		if (k === glassKind) return;
		glassKind = k;
		for (const [role, m] of glassMats) { for (const e of [...(roleMats.get(role) ?? [])]) if (e.mat === m) roleMats.get(role).delete(e); m.dispose(); }
		glassMats.clear();
		for (const r of vms.values()) if (r.st) styleVm(r);
		shadowDirty = true;
		kick();
	}
	// The fill: the guest's lane colour, a matte solid inside the shell.
	const fillMats = new Map();
	const laneFillMat = (role) => { if (!fillMats.has(role)) fillMats.set(role, reg(role, new THREE.MeshStandardMaterial({ roughness: 0.45, metalness: 0.05, fog: true }), "fill")); return fillMats.get(role); };
	// The hatch (no sample): diagonal stripes drawn once into a canvas as a WHITE ALPHA MASK (the stripes are opaque, the gaps clear;
	// alpha-tested, so no sorting), coloured by its material from the muted token, so a theme switch recolours it. Generated in the
	// browser: no image file. (The stroke "white" is the mask's full opacity, not a palette colour, as the particle dot's 255s.)
	const hatchTex = (() => {
		const c = document.createElement("canvas"); c.width = c.height = 64;
		const g = c.getContext("2d"); g.strokeStyle = "white"; g.lineWidth = 7;
		for (let k = -64; k < 128; k += 16) { g.beginPath(); g.moveTo(k, 64); g.lineTo(k + 64, 0); g.stroke(); }
		const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(1.5, 1.5); t.colorSpace = THREE.SRGBColorSpace; return t;
	})();
	const hatchMat = reg("muted", new THREE.MeshBasicMaterial({ map: hatchTex, alphaTest: 0.5, side: THREE.DoubleSide, fog: true }), "fill");
	// The pick box: the block's full size, never drawn (material.visible false), so a ghost (no shell) stays pickable.
	const HIT_MAT = new THREE.MeshBasicMaterial({ visible: false }); // (never drawn, never a shadow: material.visible false)
	// Trays: the canvas with a little of the lane's colour mixed in (the bed) and a little more (the front rim, where links land).
	const trayMats = new Map();
	// (unlit: the bed is exactly the subdued mix, whatever the lights do; lighting and contact shadows are Task 8's)
	const trayMat = (role, mix) => { const k = `${role}:${mix}`; if (!trayMats.has(k)) trayMats.set(k, reg(role, new THREE.MeshBasicMaterial({ fog: true }), "tray", mix)); return trayMats.get(k); };
	const fenceMat = reg("lane-sandbox", new THREE.LineDashedMaterial({ dashSize: 0.28, gapSize: 0.2, fog: true }), "line", 0.6);
	// (Atlas phase 3 Task 5, design §14 P3-3) A guest or a tray OUT OF FOCUS (a focus mode: the fleet filter, Show connections, a pulled
	// lane) is drawn receded towards the canvas, never hidden: every channel keeps its form (the fill's height, the hatch, the dashed
	// ghost, the marker's shape) and only its colour goes most of the way to the canvas. The colour is a mix with the canvas (the trays'
	// "tray" kind: unlit, opaque, no sorting), not opacity on the transmission glass, so a dimmed block cannot read as an empty one; the
	// shell is a faint fake-glass skin. Materials are shared per role (never one per guest) and registered, so a theme switch recolours
	// them, and setGlass leaves them alone (they are not in glassMats). Urgent guests are never dimmed (R9-C: scene3d-focus.js).
	const DIM = { fill: 0.24, hatch: 0.34, edge: 0.3, mark: 0.4, plate: 0.035, bus: 0.09, shellA: 0.06 };
	const dimShell = (() => { const m = new THREE.MeshPhysicalMaterial({ transparent: true, opacity: DIM.shellA, roughness: 0.2, metalness: 0, depthWrite: false, fog: true }); m.userData.fake = true; return reg("muted", m, "glass"); })();
	const dimFillMats = new Map();
	const dimFillMat = (role) => { if (!dimFillMats.has(role)) dimFillMats.set(role, reg(role, new THREE.MeshBasicMaterial({ fog: true }), "tray", DIM.fill)); return dimFillMats.get(role); };
	const dimHatchMat = reg("muted", new THREE.MeshBasicMaterial({ map: hatchTex, alphaTest: 0.5, side: THREE.DoubleSide, fog: true }), "tray", DIM.hatch);
	const dimMarkMats = new Map();
	const dimMarkMat = (role) => { if (!dimMarkMats.has(role)) dimMarkMats.set(role, reg(role, new THREE.MeshBasicMaterial({ fog: true }), "tray", DIM.mark)); return dimMarkMats.get(role); };
	/** The colour role of a lane kind (scene3d.js readPalette reads --lane-<kind>). */
	const laneRole = (kind) => `lane-${kind ?? "none"}`;
	function comp(key, kind, group, labelY, picks) {
		const old = objects.get(key);
		if (old) { G.comps.remove(old.group); disposeTree(old.group); dropPicks(key); }
		picks.forEach((p) => addPick(key, p));
		objects.set(key, { group, kind, labelY, pick: picks });
		G.comps.add(group);
		return group;
	}
	/**
	 * The host (Atlas phase 3 Task 3, R9-E): a schematic TOWER built by scene3d-host.js buildTower from the hardware model's geometry
	 * part (st.tower = towerSig: the cage state, one slab per reported disk in reported order, each zone's level or null). No rack unit,
	 * no slot grid, no fan geometry (fans are named on the DOM plate). The health light and the ▼ above the body keep the health checks.
	 * Its look as built is recorded for the dev test (look("c:host")).
	 */
	function buildHost(st) {
		const tower = st.tower ?? { cage: "not-read", slabs: [], zones: { inlet: null, cpu1: null, cpu2: null } };
		const t = buildTower(THREE, tower, { M, box, edges, hatchMat, zoneMat, health: st.health });
		t.group.position.set(L.host.x, 0, L.host.z);
		if (st.health === "fail") { const m = new THREE.Mesh(MARK.watched, M.markErr); m.position.set(0, t.labelY + 0.35, 0); t.group.add(m); }
		looks.set("c:host", t.look);
		comp("c:host", "host", t.group, t.labelY, t.pick);
		// The label (and the plate stacked on it) anchors over the tower's FRONT top edge, not its middle: the tower is deep, and its
		// middle's top sits high on the stage, under the toolbar in the short band above the fleet.
		objects.get("c:host").anchor = () => new V3(L.host.x, t.labelY, L.host.z + L.host.d / 2);
	}
	// The zones' tints: one shared unlit material per level, in that level's colour role (normal = the success tone, faint; attention
	// = amber; fault = coral: the broker's own watch and alert lines decide the level), registered so a theme switch recolours them; a zone with no reading gets none at all.
	const zoneMats = new Map();
	const ZONE_ROLE = { normal: "success", attention: "warning", fault: "error" };
	function zoneMat(level) {
		if (!zoneMats.has(level)) zoneMats.set(level, reg(ZONE_ROLE[level] ?? "muted", new THREE.MeshBasicMaterial({ fog: true, side: THREE.DoubleSide }), "fill", level === "normal" ? 0.35 : 0.7));
		return zoneMats.get(level);
	}
	/** Storage repository: a glass tank with its fill at the share physically used (warning colour above 85 %). */
	function buildSr(st) {
		const g = new THREE.Group(); g.position.set(L.sr.x, 0, L.sr.z);
		const tank = new THREE.Mesh(new THREE.CylinderGeometry(0.85, 0.85, 2.0, 40, 1, true).translate(0, 1.0, 0), M.glass);
		const fillH = Math.max(0.04, 2.0 * Math.min(1, (st.srPct ?? 0) / 100));
		const fill = new THREE.Mesh(new THREE.CylinderGeometry(0.78, 0.78, fillH, 40).translate(0, fillH / 2, 0), (st.srPct ?? 0) > 85 ? M.tankHot : M.tankFill);
		const base = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 0.95, 0.14, 40).translate(0, 0.07, 0), M.plate);
		const rimG = new THREE.EdgesGeometry(new THREE.CylinderGeometry(0.85, 0.85, 2.0, 40, 1, true).translate(0, 1.0, 0), 30);
		g.add(base, fill, tank, new THREE.LineSegments(rimG, M.plateLine));
		for (const y of [0.5, 1.0, 1.5]) { const r = new THREE.Mesh(new THREE.TorusGeometry(0.86, 0.012, 4, 48).rotateX(Math.PI / 2), M.chassisLine); r.position.y = y; g.add(r); }
		comp("c:sr", "sr", g, 3.0, [tank, fill]); // label above the backups label beside it
	}
	/** Backups: a vault (a block with a round door), its LED the last run's result. */
	function buildVault(st) {
		const g = new THREE.Group(); g.position.set(L.vault.x, 0, L.vault.z);
		const body = box(1.8, 1.6, 1.8, M.chassis); g.add(body, edges(1.8, 1.6, 1.8, M.chassisLine));
		const door = new THREE.Mesh(new THREE.TorusGeometry(0.48, 0.05, 8, 40), M.bezel); door.position.set(0, 0.8, 0.92); g.add(door);
		const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.08, 16).rotateX(Math.PI / 2), M.bezel); hub.position.set(0, 0.8, 0.93); g.add(hub);
		for (let i = 0; i < 3; i++) { const s = box(0.04, 0.3, 0.03, M.bezel); s.position.set(0, 0.8, 0.95); s.rotation.z = (i * TAU) / 6; g.add(s); }
		const led = st.backup === "fail" ? M.ledBad : st.backup === "running" ? M.ledInfo : st.backup === "ok" ? M.ledOk : M.ledWarn;
		g.add(box(0.14, 0.14, 0.03, led, 0.65, 1.3, 0.92));
		if (st.backup === "fail") { const m = new THREE.Mesh(MARK.watched, M.markErr); m.position.set(0, 2.3, 0); g.add(m); }
		comp("c:backups", "backups", g, 1.85, [body]);
	}
	/** The Mac: a low slab carrying the agent container, the broker (which holds the credentials) and the local model. */
	function buildMac(st) {
		const m = L.mac, g = new THREE.Group();
		const slab = box(6.2, 0.18, 2.6, M.plate, m.x, 0, m.z); g.add(slab, edges(6.2, 0.18, 2.6, M.plateLine, m.x, 0, m.z));
		comp("c:mac", "mac", g, 0.6, [slab]);
		const a = new THREE.Group(); a.position.set(m.agent.x, 0.18, m.agent.z);
		const ab = box(1.5, 1.0, 1.4, M.node); a.add(ab, edges(1.5, 1.0, 1.4, M.chassisLine));
		for (let i = 1; i < 4; i++) a.add(edges(1.5, 0.001, 1.4, M.plateLine, 0, i * 0.25, 0)); // container ribs
		// (Atlas Task 19: the agent box's light is the OPS LOCK: lit while held, the warning colour while the lock is unknown, never
		// the "free" colour on a failed or missing read.)
		a.add(box(0.12, 0.12, 0.03, st.agent === "lock-held" ? M.ledInfo : st.agent === "lock-free" ? M.ledOk : M.ledWarn, -0.5, 0.8, 0.71));
		comp("c:agent", "agent", a, 1.6, [ab]);
		const b = new THREE.Group(); b.position.set(m.broker.x, 0.18, m.broker.z);
		const bb = box(1.5, 0.8, 1.4, M.chassis); b.add(bb, edges(1.5, 0.8, 1.4, M.chassisLine));
		// The padlock: free = neutral, shackle closed; held = lit in the warning colour, shackle closed; unknown (Atlas Task 21, Task
		// 19 review item 8: a failed or missing lock read) = its OWN look, never free's: the shackle in the warning colour but lifted
		// and tilted off the body (ajar: neither open nor closed), over a muted body. Warning alone would read as held, so the shape
		// differs too. lockLook records what was built, for the dev test (look("c:broker")).
		const ls = st.lockState === "held" || st.lockState === "free" ? st.lockState : st.lock ? "held" : "unknown";
		const shackleMat = ls === "free" ? M.bezel : M.ledWarn, bodyMat = ls === "held" ? M.ledWarn : ls === "free" ? M.bezel : M.markMuted;
		const lock = new THREE.Mesh(new THREE.TorusGeometry(0.16, 0.045, 8, 24, Math.PI), shackleMat);
		if (ls === "unknown") { lock.position.set(0.06, 1.07, 0); lock.rotation.z = -0.45; } else lock.position.set(0, 0.95, 0);
		b.add(lock, box(0.4, 0.26, 0.2, bodyMat, 0, 0.82, 0));
		looks.set("c:broker", { state: ls, shackle: ls === "free" ? "neutral" : "warning", body: ls === "held" ? "warning" : ls === "free" ? "neutral" : "muted", open: ls === "unknown" ? "ajar" : "closed" });
		b.add(box(0.12, 0.12, 0.03, st.plans === 0 ? M.ledOk : M.ledWarn, -0.5, 0.6, 0.71)); // (null: the plans are unknown, never "none")
		comp("c:broker", "broker", b, 1.6, [bb]);
		const llm = new THREE.Group(); llm.position.set(m.llm.x, 0.18, m.llm.z);
		const lb = box(0.8, 0.5, 0.8, M.node); llm.add(lb, edges(0.8, 0.5, 0.8, M.chassisLine));
		comp("c:llm", "llm", llm, 1.0, [lb]);
	}
	function buildXoComponent() {
		if (L.xo.derived) { if (objects.has("c:xo")) { const o = objects.get("c:xo"); G.comps.remove(o.group); disposeTree(o.group); dropPicks("c:xo"); objects.delete("c:xo"); } return; }
		const g = new THREE.Group(); g.position.set(L.xo.x, 0, L.xo.z);
		const b = box(1.3, 0.9, 1.3, M.node); g.add(b, edges(1.3, 0.9, 1.3, M.chassisLine), solid(0.8, 0.35, 0.8, M.node, M.chassisLine, 0, 0.9, 0));
		comp("c:xo", "xo", g, 1.7, [b]);
	}
	/** The spine (the host's virtual switch) and a junction where it meets each lane on the owner's side. */
	function buildSpine() {
		const s = L.spine, g = new THREE.Group(), len = s.z1 - s.z0;
		g.add(box(0.2, 0.08, len, M.spine, 0, 0, s.z0 + len / 2));
		for (const l of L.lanes) if (!l.sandbox && l.z <= s.z1 + 0.01) { const j = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.14, 20), M.bezel); j.position.set(0, 0.07, l.z); g.add(j); }
		comp("c:spine", "spine", g, 0.4, []);
	}
	/** The sandbox side's gate (Atlas phase 3 Task 2: the sandbox TRAY carries its own dashed inset fence, buildLane): two taller posts
	 *  at each gateway's place on the fence line, where the gateway stands guard. */
	function buildFence() {
		const f = L.fence;
		if (!f) { if (objects.has("c:fence")) { const o = objects.get("c:fence"); G.comps.remove(o.group); disposeTree(o.group); objects.delete("c:fence"); } return; }
		const g = new THREE.Group();
		for (const gx of f.gates ?? []) for (const dx of [-0.75, 0.75]) g.add(box(0.1, 1.1, 0.1, M.post, gx + dx, 0, f.z0));
		comp("c:fence", "fence", g, 1.0, []);
	}

	// ---- lanes ------------------------------------------------------------------------------------------------------
	/** A lane as a TRAY (Atlas phase 3 Task 2): a solid, subdued bed holding the lane's rows (its rectangle from the layout), a front rim
	 *  where the guests' links land (the old bus), a faint hairline outline, and for a sandbox lane a dashed fence inset from the edge.
	 *  Membership, not traffic: nothing here glows or moves. */
	function buildLane(l) {
		const g = new THREE.Group(); g.position.set(0, 0, l.z);
		const t = L.trays?.find((x) => x.key === l.key) ?? { x0: l.x0, x1: l.x1, z0: l.z - 0.35, z1: l.z + DIMS.pad + l.rows * DIMS.row, fence: null };
		const w = t.x1 - t.x0, depth = t.z1 - t.z0, zc = (t.z0 + t.z1) / 2 - l.z, role = laneRole(l.kind);
		const plate = box(w, 0.04, depth, trayMat(role, 0.12), (t.x0 + t.x1) / 2, 0, zc);
		const bus = box(w, 0.07, 0.16, trayMat(role, 0.3), (t.x0 + t.x1) / 2, 0, 0);
		const lz0 = t.z0 - l.z, lz1 = t.z1 - l.z;
		const outline = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints([new V3(t.x0, 0.045, lz0), new V3(t.x1, 0.045, lz0), new V3(t.x1, 0.045, lz1), new V3(t.x0, 0.045, lz1)]), M.plateLine);
		g.add(plate, bus, outline);
		if (t.fence) { // the sandbox tray's dashed inset fence
			const i = t.fence.inset;
			const f = new THREE.Line(new THREE.BufferGeometry().setFromPoints([[t.x0 + i, lz0 + i], [t.x1 - i, lz0 + i], [t.x1 - i, lz1 - i], [t.x0 + i, lz1 - i], [t.x0 + i, lz0 + i]].map(([x, z]) => new V3(x, 0.05, z))), fenceMat);
			f.computeLineDistances(); g.add(f);
		}
		if (l.uplink) { // the physical port: a socket block and an arrow pointing out of the scene
			g.add(solid(0.6, 0.4, 0.6, M.bezel, M.chassisLine, l.x1 + 0.45, 0, 0));
			const cone = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.4, 16).rotateZ(-Math.PI / 2), M.bus); cone.position.set(l.x1 + 1.35, 0.2, 0);
			g.add(cone, box(0.5, 0.05, 0.05, M.bus, l.x1 + 0.95, 0.18, 0));
		}
		addPick(l.key, bus); addPick(l.key, plate);
		return { group: g, plate, bus };
	}
	const DIMS = { pad: 1.1, row: 1.75 };
	/** (Atlas phase 3 Task 5) A tray in or out of focus: its bed and front rim at their usual mix, or receded nearly to the canvas. */
	function styleLane(rec) {
		const role = laneRole(rec.lane?.kind), dim = dimKeys.has(rec.lane?.key);
		rec.plate.material = trayMat(role, dim ? DIM.plate : 0.12); rec.bus.material = trayMat(role, dim ? DIM.bus : 0.3);
		looks.set(rec.lane.key, { dim });
	}

	// ---- VMs ----------------------------------------------------------------------------------------------------------
	function makeVm(p) {
		const g = new THREE.Group(); g.position.set(p.x, liftOfVm(p), p.z);
		// Per guest: only its edge materials (their colour follows selection, hover and fault); shells, fills and the hatch share
		// materials per colour role.
		const line = flat(new THREE.LineBasicMaterial({ fog: true })), dash = flat(new THREE.LineDashedMaterial({ dashSize: 0.12, gapSize: 0.1, fog: true }));
		const shell = new THREE.Mesh(BOX, glassMat("lane-none")), fill = new THREE.Mesh(BOX, laneFillMat("lane-none")), hatch = new THREE.Mesh(BOX, hatchMat);
		const hit = new THREE.Mesh(BOX, HIT_MAT);
		shell.renderOrder = 2;
		const edge = new THREE.LineSegments(BOX_EDGES, line), dashed = new THREE.LineSegments(BOX_EDGES, dash);
		dashed.computeLineDistances();
		const crown = solid(1, 1, 1, M.node, M.chassisLine);
		const pause = new THREE.Group(); pause.add(box(0.1, 0.06, 0.4, M.ledWarn, -0.12, 0, 0), box(0.1, 0.06, 0.4, M.ledWarn, 0.12, 0, 0));
		const marker = new THREE.Group(); // static: markers never move on their own (no frames spent on idle motion)
		const links = new THREE.Group();
		g.add(fill, hatch, shell, edge, dashed, hit, crown, pause, marker, links); // (the selection ring is one shared overlay: Task 4)
		const rec = { key: p.key, p, g, shell, fillMesh: fill, hatch, hit, edge, dashed, crown, pause, marker, links, line, dash, st: null, w: 1.1, d: 1.1,
			fillNow: 0, fillTarget: 0, from: null, t0: 0, born: performance.now(), dying: 0, linkSig: "" };
		G.vms.add(g);
		registerVm(rec);
		return rec;
	}
	/** Make a VM's block pickable and labelled (at creation, and again when a VM that was being removed comes back). Its label's anchor
	 *  is the label column (Atlas phase 3 Task 2): just right of the block, a little above its middle, following the block as it glides. */
	function registerVm(rec) {
		const k = `vm:${rec.key}`;
		dropPicks(k); addPick(k, rec.hit);
		objects.set(k, { group: rec.g, kind: "vm", labelY: BLOCK.h * 0.55, pick: [rec.hit], anchor: () => new V3(rec.g.position.x + rec.w / 2 + BLOCK.labelGap, BLOCK.h * 0.55 + rec.g.position.y, rec.g.position.z) });
	}
	/** Apply a guest's state to its block (Atlas phase 3 Task 2): shell, fill, hatch, ghost, edges, pause bars, crown, marker. The state's
	 *  `look` is scene3d-look.js's blockState (fill, missing, halted, fault level); `laneRole` the colour role of its lane. */
	function styleVm(r) {
		const s = r.st, lk = s.look ?? { fill: null, missing: true, halted: s.power === "Halted", faultLevel: null };
		const halted = Boolean(lk.halted), running = s.power === "Running";
		r.w = s.sandbox ? 0.9 : 1.1; r.d = r.w;
		const lane = s.laneRole ?? "lane-none", fault = lk.faultLevel === "fault";
		// (Atlas phase 3 Task 5) out of focus: receded towards the canvas (scene3d.js never dims an urgent guest; the fault check here
		// is a second guard, so a fault's coral shell and edges can never be dimmed whatever the caller hands in)
		const dim = dimKeys.has(`vm:${r.key}`) && !fault;
		// The shell: the lane's glass; neutral (muted) when the metric has no sample; coral when the guest has a fault.
		const shellRole = fault ? "error" : lk.missing ? "muted" : lane;
		r.shell.material = dim ? dimShell : glassMat(shellRole); r.shell.visible = !halted;
		r.fillMesh.material = dim ? dimFillMat(lane) : laneFillMat(lane);
		r.hatch.material = dim ? dimHatchMat : hatchMat;
		r.fillTarget = !halted && typeof lk.fill === "number" ? lk.fill : 0;
		if (hooks.reducedMotion() || r.fillNow === undefined) r.fillNow = r.fillTarget;
		r.hatch.visible = !halted && Boolean(lk.missing);
		// (Atlas phase 3 Task 4: hover no longer recolours the block's own edges: it is the separate outline overlay below, so a fault keeps
		// its coral edges under the pointer; the selection ring, too, is one shared overlay that settles once, not a per-guest ring)
		const sel = selKey === `vm:${r.key}`;
		const edgeRole = sel ? "accent" : fault ? "error" : lane;
		r.line.color.copy(col(edgeRole)); r.line.opacity = sel || fault ? 1 : 0.7; r.line.transparent = !(sel || fault); r.line.needsUpdate = true;
		r.dash.color.copy(col(sel ? "accent" : fault ? "error" : "muted")); r.dash.transparent = false;
		// dimmed: the edges and the ghost's dashes mixed most of the way to the canvas, opaque (the selection's mint stays: its own channel)
		if (dim && !sel) { r.line.color.copy(col("canvas")).lerp(col(lane), DIM.edge); r.line.opacity = 1; r.line.transparent = false; r.dash.color.copy(col("canvas")).lerp(col("muted"), DIM.edge + 0.1); }
		r.edge.visible = !halted || sel; r.dashed.visible = halted && !sel;
		r.pause.visible = !running && !halted;
		r.crown.visible = Boolean(s.xo);
		// Marker: the most important issue; shape and colour both carry the meaning (legend in the overlay; the label says the word).
		r.marker.clear();
		const iss = s.issue;
		if (iss) {
			const role = iss === "stale" ? "muted" : iss === "reboot" || iss === "failed" ? "warning" : "error";
			// (Task 5: a dimmed guest's marker keeps its shape, its colour receded; an urgent one is never dimmed, so markErr stays coral)
			const mat = dim ? dimMarkMat(role) : role === "muted" ? M.markMuted : role === "warning" ? M.markWarn : M.markErr;
			if (iss === "unreachable") { const a = new THREE.Mesh(CENTRED_BOX, mat), b = new THREE.Mesh(CENTRED_BOX, mat); a.scale.set(0.42, 0.08, 0.08); b.scale.set(0.42, 0.08, 0.08); a.rotation.z = Math.PI / 4; b.rotation.z = -Math.PI / 4; r.marker.add(a, b); }
			else r.marker.add(new THREE.Mesh(MARK[iss] ?? MARK.failed, mat));
		}
		// What was built, for the dev test (look("vm:<key>")): the shell kind and its colour role, the edges' role, the fill's share of
		// the inner height (the target), the hatch, and that the block is pickable.
		looks.set(`vm:${r.key}`, { shell: halted ? "ghost" : "glass", shellRole: halted ? null : shellRole, edgeRole: halted && !sel ? (fault ? "error" : "muted") : edgeRole, fillH: r.fillTarget, hatch: r.hatch.visible, pickable: true, glass: glassKind, dim });
		placeVmParts(r, r.fillNow);
	}
	/** Size and place a guest's parts for a fill share `f` (0..1 of the inner height; tweened by the frame loop). */
	function placeVmParts(r, f) {
		r.fillNow = f;
		const H = BLOCK.h, i = BLOCK.inset, k = r.dying ? 1 - r.dying : 1, inW = r.w - 2 * i, inD = r.d - 2 * i, inH = H - 2 * i;
		for (const m of [r.shell, r.edge, r.dashed, r.hit]) { m.scale.set(r.w, H, r.d); m.position.y = 0; }
		r.fillMesh.scale.set(inW, Math.max(0.0001, inH * f), inD); r.fillMesh.position.y = i; r.fillMesh.visible = f > 0.0005 && r.shell.visible;
		r.hatch.scale.set(inW, inH, inD); r.hatch.position.y = i;
		r.crown.scale.set(0.62, 0.3, 0.62); r.crown.position.set(0, H, 0);
		r.pause.position.set(0, H + 0.03, 0);
		r.marker.position.set(0, H + (r.crown.visible ? 0.3 : 0) + 0.55, 0);
		r.g.scale.set(1, Math.max(0.001, k), 1);
	}
	/** Links from a VM to each of its lanes' buses: a straight stub to its own bus, an arc to every other one. */
	function buildLinks(r) {
		const p = r.p, laneZ = (k) => L.lanes.find((l) => l.key === k)?.z;
		// (final fix wave item 4, Task 10 review M3) the links are the guest's children, so they rise with it; each one's far end is put on
		// its OWN lane's bus at that lane's current lift (a raised guest's link to a lane left on the floor reaches down to it). Rebuilt while
		// a pulled lane rises or falls (stepLifts), so the ends follow the 620 ms tween.
		const gy = liftOfVm(p), dy = (k) => (lanes.get(k)?.lift ?? 0) - gy;
		const sig = JSON.stringify(p.links.map((l) => [l.lane, laneZ(l.lane), Math.round(dy(l.lane) * 1000)]).concat([[p.x, p.z]]));
		if (sig === r.linkSig) return;
		r.linkSig = sig;
		r.links.children.slice().forEach((c) => { r.links.remove(c); c.geometry.dispose(); });
		for (const ln of p.links) {
			const z = laneZ(ln.lane); if (z === undefined) continue;
			const dz = z - p.z;
			const a = new V3(0, 0.05, Math.sign(dz) * r.d / 2 * (Math.abs(dz) > 0.01 ? 1 : 0)), b = new V3(0, 0.05 + dy(ln.lane), dz);
			const own = ln.lane === p.lane && !p.gate; // (a guest in the gate row arcs to its lanes; Task 17 fix: gate, not the role)
			const line = polyline(own ? [a, b] : arc(new V3(0, 0.3, Math.sign(dz) * r.d / 2), b, 0.6 + 0.12 * Math.abs(dz), 28), M.link);
			line.userData.lane = ln.lane; // (the dev test's pullLook reads which lane a link ends on)
			r.links.add(line);
		}
	}

	// ---- flows: particles along paths --------------------------------------------------------------------------------
	// (Atlas phase 3 Task 10) room for the trails too: a measured flow's particle draws up to 6 trail points behind it (scene3d-layout.js
	// RATE_BANDS), so the buffers hold the heads AND their trails; past the cap a point is simply not drawn (as before)
	const MAX_PARTS = 8000;
	// (final fix wave item 13, a TEST SEAM: the dev test lowers the drawn-point cap to reach it with the mock-up's few flows; never set
	// by the console: hooks.sceneQuality.partsCap, through the mock-up only) the cap a step draws up to, MAX_PARTS by default
	let partsCap = MAX_PARTS;
	const pGeo = new THREE.BufferGeometry();
	// (Atlas phase 3 Task 10) RGBA vertex colours: a head is drawn as before (its colour faded, alpha 1); a TRAIL point keeps its flow's
	// colour and fades by its alpha, so it fades towards nothing in every theme (additive blending in dark themes, normal blending in
	// light themes, where a colour faded towards black would draw dark dots) and in the bloom's glow pass alike
	const pPos = new Float32Array(MAX_PARTS * 3), pCol = new Float32Array(MAX_PARTS * 4);
	pGeo.setAttribute("position", new THREE.BufferAttribute(pPos, 3)); pGeo.setAttribute("color", new THREE.BufferAttribute(pCol, 4));
	pGeo.setDrawRange(0, 0);
	const pMat = flat(new THREE.PointsMaterial({ size: 0.42, map: dot, vertexColors: true, transparent: true, depthWrite: false, sizeAttenuation: true, fog: true }));
	const points = new THREE.Points(pGeo, pMat); points.frustumCulled = false; points.renderOrder = 5;
	points.name = "flow particles"; // (Atlas phase 3 Task 9: these may glow, on the bloom layer at High)
	G.flows.add(points);
	// (Atlas phase 3 Task 9) The particles of a flow whose route passes a FAULT guest: the same look, never on the bloom layer (bloom never
	// touches a fault). Same material, own buffers.
	const qGeo = new THREE.BufferGeometry();
	const qPos = new Float32Array(MAX_PARTS * 3), qCol = new Float32Array(MAX_PARTS * 4);
	qGeo.setAttribute("position", new THREE.BufferAttribute(qPos, 3)); qGeo.setAttribute("color", new THREE.BufferAttribute(qCol, 4));
	qGeo.setDrawRange(0, 0);
	const plainPoints = new THREE.Points(qGeo, pMat); plainPoints.frustumCulled = false; plainPoints.renderOrder = 5;
	plainPoints.name = "flow particles (no bloom)";
	G.flows.add(plainPoints);
	// (final fix wave item 13, final review I2) the measured flows' TRAIL points: their own buffers and Points, on layer 0 only (never the
	// bloom layer: only heads may glow), drawn just before the heads (renderOrder 4), so a head is always over its trail. Their own cap
	// too, so trails can never take the room of a head (Task 10 M1).
	const tGeo = new THREE.BufferGeometry();
	const tPos = new Float32Array(MAX_PARTS * 3), tCol = new Float32Array(MAX_PARTS * 4);
	tGeo.setAttribute("position", new THREE.BufferAttribute(tPos, 3)); tGeo.setAttribute("color", new THREE.BufferAttribute(tCol, 4));
	tGeo.setDrawRange(0, 0);
	const trailPoints = new THREE.Points(tGeo, pMat); trailPoints.frustumCulled = false; trailPoints.renderOrder = 4;
	trailPoints.name = "flow trails (no bloom)";
	G.flows.add(trailPoints);
	const arrowGeo = new THREE.ConeGeometry(0.11, 0.3, 12).rotateX(Math.PI / 2); // points along +z before orientation

	// (Atlas phase 3 Task 9) the route stops that name a guest, and whether a guest is a fault (for the bloom layer)
	const ROUTE_VM_STOPS = new Set(["vm", "vmtop", "bus", "spine", "sbxbus"]);
	const isFaultVm = (name) => vms.get(name)?.st?.look?.faultLevel === "fault";
	/** Resolve a flow's route (a list of named stops) into world points. Stops: "agent", "broker", "xo", "host", "sr",
	 *  "vault", "vm:<name>", "bus:<name>" (the VM's own bus under it), "spine:<name>" (that bus at the spine), "gate:<name>"
	 *  (the gateway that serves a sandbox VM), "uplink:<name>" (the right-hand end of the gateway's primary lane), "out". */
	function routePoints(stops, lifted = true) {
		const pts = [];
		const vmP = (n) => vms.get(n)?.p;
		const laneZ = (k) => L.lanes.find((l) => l.key === k)?.z;
		// (final fix wave item 4, Task 10 review M3) a stop at a guest or on a lane's bus rises with a pulled lane: the lane's TARGET lift
		// (liftTo; the routes are rebuilt by setPull), none for a guest in the gate row (it stands before the fence, never raised)
		const upLane = (k) => (lifted ? lanes.get(k)?.liftTo ?? 0 : 0), upVm = (v) => (v && !v.gate ? upLane(v.lane) : 0);
		const hostTop = new V3(L.host.x, L.host.h + 0.3, L.host.z), hostFront = new V3(0, 0.12, L.spine.z0 + 0.05);
		let prev = null, curGw = null;
		// (Atlas phase 3 Task 9) every guest the route passes, by name (its stops, the XO guest, the serving gateway): a flow that passes a
		// fault guest keeps its particles off the bloom layer
		const touched = new Set();
		// The gateway that serves a sandbox VM: the one with a NIC on that VM's sandbox lane (else the first one).
		const gwFor = (v) => { const n = L.gateways.find((g) => vmP(g)?.links?.some((l) => l.lane === v.lane)) ?? L.gateways[0]; if (n !== undefined) touched.add(n); return vmP(n); };
		const push = (v, lift = 0) => { if (!v) return; if (prev && lift) arc(prev, v, lift, 26).slice(1).forEach((q) => pts.push(q)); else pts.push(v); prev = v; };
		for (const s of stops) {
			const [kind, name] = s.split(/:(.*)/s);
			if (name && ROUTE_VM_STOPS.has(kind)) touched.add(name);
			if (kind === "agent") push(new V3(L.mac.agent.x, 1.3, L.mac.agent.z));
			else if (kind === "broker") push(new V3(L.mac.broker.x, 1.15, L.mac.broker.z), 0.6);
			else if (kind === "xo") { const v = L.xo.derived ? vmP(L.xo.vm) : null; if (v) touched.add(L.xo.vm); push(v ? new V3(v.x, BLOCK.h + 0.4 + upVm(v), v.z) : new V3(L.xo.x, 1.5, L.xo.z), 3.2); }
			else if (kind === "host") push(prev && prev.y > 0.5 ? hostTop : hostFront, prev && prev.y > 0.5 ? 2.4 : 0);
			else if (kind === "hostfront") push(hostFront);
			// (Atlas Task 21) the guests as a whole: the middle of the host's virtual switch, where the lanes meet; never one guest
			else if (kind === "fleet") push(new V3(0, 0.3, (L.spine.z0 + L.spine.z1) / 2), 3.6);
			else if (kind === "sr") push(new V3(L.sr.x, 2.1, L.sr.z), 1.2);
			else if (kind === "vault") push(new V3(L.vault.x, 1.7, L.vault.z), 1.6);
			else if (kind === "vm") { const v = vmP(name); if (!v) return null; push(new V3(v.x, 0.12 + upVm(v), v.z), prev && prev.y > 0.9 ? 4 : 0); }
			else if (kind === "vmtop") { const v = vmP(name); if (!v) return null; push(new V3(v.x, BLOCK.h + 0.2 + upVm(v), v.z), 5); }
			else if (kind === "bus") { const v = vmP(name); if (!v) return null; push(new V3(v.x, 0.12 + upLane(v.lane), laneZ(v.lane) ?? v.z)); }
			else if (kind === "spine") { const v = vmP(name); if (!v) return null; const z = laneZ(v.lane) ?? v.z; push(new V3(0, 0.12, z)); if (z > L.spine.z1 + 0.01) return null; }
			else if (kind === "sbxbus") { const v = vmP(name), gw = gwFor(v); if (!v || !gw) return null; curGw = gw; const z = laneZ(v.lane), u = upLane(v.lane); push(new V3(v.x, 0.12 + u, z)); push(new V3(gw.x, 0.12 + u, z)); push(new V3(gw.x, 0.12, L.fence?.z0 ?? gw.z + 1)); }
			else if (kind === "gate") { const gw = curGw; if (!gw) return null; push(new V3(gw.x, 0.5 + upVm(gw), gw.z)); }
			else if (kind === "uplink") { const gw = curGw; if (!gw) return null; const z = laneZ(gw.lane); push(new V3(gw.x, 0.12, z), 0.5); push(new V3(L.halfW + 1.5, 0.2, z)); }
			else if (kind === "out") { const last = pts[pts.length - 1]; if (last) push(new V3(last.x + 3, last.y, last.z)); }
		}
		if (pts.length < 2) return null;
		pts.vms = touched; // (read by setFlows into the flow's record)
		return pts;
	}
	function cumulative(pts) { const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + pts[i].distanceTo(pts[i - 1])); return cum; }
	function along(f, t, out) {
		const d = t * f.len, cum = f.cum;
		let i = f.hint ?? 1; if (i >= cum.length || cum[i - 1] > d) i = 1;
		while (i < cum.length - 1 && cum[i] < d) i++;
		const seg = cum[i] - cum[i - 1] || 1, k = (d - cum[i - 1]) / seg;
		return out.copy(f.pts[i - 1]).lerp(f.pts[i], k);
	}
	const flowMats = new Map();
	const flowMat = (role, active) => { const k = `${role}:${active}`; if (!flowMats.has(k)) flowMats.set(k, lineMat(role, active ? 0.75 : 0.22)); return flowMats.get(k); };
	const arrowMats = new Map();
	const arrowMat = (role) => { if (!arrowMats.has(role)) arrowMats.set(role, emitMat(role)); return arrowMats.get(role); };
	let flowing = false; // any flow with a measured, non-zero rate (particles to emit)
	let lastDefs = null; // (final fix wave item 4: the flows as last set, rebuilt when a lane is pulled or let down)
	function setFlows(defs) {
		lastDefs = defs;
		flowing = defs.some((d) => d.rate > 0);
		const seen = new Set();
		for (const d of defs) {
			// (item 4) a guest's own flow (every stop its block or its bus) rides its CURRENT lift per step (stepParticles), so its route
			// takes no lift here; every other route's stops at a raised guest or a raised lane's bus take that lane's lift (routePoints)
			const own0 = d.route.map((x) => x.split(/:(.*)/s)), isOwn = own0.length > 0 && own0.every(([k, n]) => (k === "vm" || k === "bus") && n === own0[0][1]);
			const pts = routePoints(d.route, !isOwn);
			if (!pts) continue;
			seen.add(d.key);
			let f = flows.get(d.key);
			const sig = pts.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}`).join(";");
			if (!f) { f = { parts: [], acc: Math.random(), line: null, arrows: null, sig: "" }; flows.set(d.key, f); }
			f.def = d; f.vms = pts.vms; // (Task 9: the guests the route passes, re-read at every update)
			// (Atlas phase 3 Task 10) a guest's own flow (every stop its block or its bus: a measured send or receive) rises with the guest when
			// its lane is pulled forward: the particles are drawn at the guest's current lift (read per step, so they follow the 620 ms rise)
			f.liftOf = isOwn ? own0[0][1] : null;
			if (f.sig !== sig || f.lineRole !== `${d.role}:${d.active}`) {
				if (f.line) { G.flows.remove(f.line); dropPicks(d.key); f.line.geometry.dispose(); }
				f.pts = pts; f.cum = cumulative(pts); f.len = f.cum[f.cum.length - 1] || 1; f.sig = sig; f.lineRole = `${d.role}:${d.active}`;
				f.line = polyline(pts, flowMat(d.role, d.active)); f.line.visible = d.showLine !== false; G.flows.add(f.line); addPick(d.key, f.line);
				objects.set(d.key, { group: f.line, kind: "flow", labelY: 0, pick: [f.line], mid: () => along(f, 0.5, new V3()) });
				if (f.arrows) { G.flows.remove(f.arrows); f.arrows = null; }
			}
		}
		for (const [k, f] of flows) if (!seen.has(k)) { G.flows.remove(f.line); f.line.geometry.dispose(); if (f.arrows) G.flows.remove(f.arrows); dropPicks(k); objects.delete(k); flows.delete(k); }
		syncArrows();
	}
	/** Reduced motion: each ACTIVE flow gets static arrowheads (its direction) instead of particles. */
	function syncArrows() {
		const still = hooks.reducedMotion();
		for (const f of flows.values()) {
			const want = still && f.def.active && f.def.showLine !== false;
			if (want && !f.arrows) {
				f.arrows = new THREE.Group();
				const n = Math.max(1, Math.min(5, Math.round(f.len / 5)));
				for (let i = 0; i < n; i++) {
					const t = (i + 0.5) / n, a = along(f, t, new V3()), b = along(f, Math.min(1, t + 0.01), new V3());
					const m = new THREE.Mesh(arrowGeo, arrowMat(f.def.role)); m.position.copy(a); m.lookAt(b); f.arrows.add(m);
				}
				G.flows.add(f.arrows);
			} else if (!want && f.arrows) { G.flows.remove(f.arrows); f.arrows = null; }
		}
	}
	const tmp = new V3();
	let agedN = 0; // (Atlas Task 21) particles drawn from aged flows in the last step, for stats()
	let aliveN = 0; // (final fix wave item 13) live particles in the last step, drawn or not (trailLook, read only)
	let headN = 0, trailN = 0; // (Atlas phase 3 Task 10) heads in the bloom layer's buffers (stats().particles, as before) and trail points drawn, last step
	const trailRec = []; // (Task 10) per flow that drew anything last step: { key, heads, trail } (read only, for the dev test)
	// (Task 10) the trail's spacing: each trail point sits where its particle was this many seconds earlier, so a faster band's trail is
	// longer on screen (its speed times the spacing times its points); its brightness falls off towards the tail
	// (final fix wave item 13, final review I2) TRAIL_FADE lowered from 0.7, and TRAIL_SPAN: a trail never covers more than this fraction of its
	// own route (a short route, a guest's own bus, was mostly trail at the fast band; the gateway's long route drew a beam across trays)
	const TRAIL_STEP_S = 0.035, TRAIL_FADE = 0.55, TRAIL_SPAN = 0.25;
	let qWas = 0, tWas = 0;
	const trailJobs = []; // (item 13) the trails to write after every head: [flow, t, nEff, colour, fade, lift, record]  // (Task 9) plain particles in the last step (their buffers are uploaded only while there are or were some)
	/** (Atlas phase 3 Task 9) Does this flow's route pass a fault guest (scene3d-look.js's fault level): one of its guest stops, the XO
	 *  guest or the gateway serving a sandbox (routePoints records them)? Its particles then stay off the bloom layer. */
	function flowTouchesFault(f) { if (f.vms) for (const n of f.vms) if (isFaultVm(n)) return true; return false; }
	function stepParticles(dt) {
		let n = 0, nq = 0; agedN = 0; headN = 0; trailN = 0; trailRec.length = 0; aliveN = 0; trailJobs.length = 0;
		const still = hooks.reducedMotion();
		for (const f of flows.values()) {
			const d = f.def;
			if (still || !d.rate) { f.parts.length = 0; continue; }
			// (Task 10) trail points per particle (0 = none: only a fresh MEASURED flow has a trail, scene3d-layout.js flowTrail) and the
			// guest's current lift (a pulled lane)
			const nTrail = d.trail > 0 ? d.trail | 0 : 0, lift = f.liftOf ? vms.get(f.liftOf)?.g.position.y ?? 0 : 0;
			let fHeads = 0;
			// (Task 9) a fault's flow writes into the plain buffers (never bloomed)
			const plain = flowTouchesFault(f), P = plain ? qPos : pPos, C = plain ? qCol : pCol;
			const speed = (d.speed ?? 4.5) / f.len;
			// (item 13) the trail points a particle may draw: its band's count, but never more than TRAIL_SPAN of the route behind it
			const nEff = nTrail && speed > 0 ? Math.min(nTrail, Math.floor(TRAIL_SPAN / (TRAIL_STEP_S * speed))) : 0;
			const rec = { key: d.key, heads: 0, trail: 0, span: 0 };
			f.acc += dt * d.rate;
			while (f.acc >= 1) { f.acc -= 1; if (f.parts.length < 60) f.parts.push(0); }
			// (Atlas Task 21: an aged flow's own fade dims its particles; see scene3d-layout.js netMotion)
			const c = col(d.role), fade = (d.active ? 1 : 0.55) * (d.fade ?? 1);
			for (let i = f.parts.length - 1; i >= 0; i--) {
				const t = (f.parts[i] += dt * speed);
				if (t >= 1) { f.parts.splice(i, 1); continue; }
				aliveN++; // (item 13: every live particle, drawn or past the cap; read only)
				if (n + nq >= partsCap) continue;
				// (final fix wave item 13, Task 10 M1) the HEAD first, into the heads' buffers (a head is never crowded out by trails); its trail
				// is written after every head, into the trail buffers (trailJobs below)
				if (nEff) trailJobs.push([f, t, nEff, c, fade, lift, rec, speed]);
				along(f, d.reverse ? 1 - t : t, tmp);
				const j = plain ? nq : n;
				P[j * 3] = tmp.x; P[j * 3 + 1] = tmp.y + lift; P[j * 3 + 2] = tmp.z;
				const e = Math.min(1, Math.min(t, 1 - t) * 8) * fade; // fade in and out at the ends
				C[j * 4] = c.r * e; C[j * 4 + 1] = c.g * e; C[j * 4 + 2] = c.b * e; C[j * 4 + 3] = 1;
				if (plain) nq++; else { n++; headN++; }
				fHeads++;
				if (d.aged) agedN++;
			}
			rec.heads = fHeads;
			if (fHeads || nEff) trailRec.push(rec);
		}
		// (final fix wave item 13) the trails, after every head: where each particle was 1..nEff steps ago along the same path (never before
		// the path's start), dimmer towards the tail, fading towards NOTHING by its alpha (additive blending in dark themes, normal in light
		// ones: never a dark dot). Off the bloom layer, in every theme and quality; a fault's flow likewise (it never glows).
		let m = 0;
		for (const [f, t, nEff, c, fade, lift, rec, speed] of trailJobs) {
			const d = f.def;
			for (let s2 = nEff; s2 >= 1; s2--) {
				const tt = t - s2 * TRAIL_STEP_S * speed;
				if (tt <= 0 || m >= partsCap) continue;
				along(f, d.reverse ? 1 - tt : tt, tmp);
				const et = Math.min(1, Math.min(tt, 1 - tt) * 8) * fade * TRAIL_FADE * (1 - s2 / (nEff + 1));
				tPos[m * 3] = tmp.x; tPos[m * 3 + 1] = tmp.y + lift; tPos[m * 3 + 2] = tmp.z;
				tCol[m * 4] = c.r; tCol[m * 4 + 1] = c.g; tCol[m * 4 + 2] = c.b; tCol[m * 4 + 3] = et;
				m++; rec.trail++; trailN++;
				rec.span = Math.max(rec.span, Math.round((t - tt) * 1000) / 1000); // (the fraction of the route behind the head, read only)
			}
		}
		for (let i = trailRec.length - 1; i >= 0; i--) if (!trailRec[i].heads && !trailRec[i].trail) trailRec.splice(i, 1);
		tGeo.setDrawRange(0, m);
		if (m || tWas) { tGeo.attributes.position.needsUpdate = true; tGeo.attributes.color.needsUpdate = true; }
		tWas = m;
		pGeo.setDrawRange(0, n);
		pGeo.attributes.position.needsUpdate = true; pGeo.attributes.color.needsUpdate = true;
		qGeo.setDrawRange(0, nq);
		if (nq || qWas) { qGeo.attributes.position.needsUpdate = true; qGeo.attributes.color.needsUpdate = true; }
		qWas = nq;
		return n + nq;
	}

	// ---- transient effects: pulse rings ------------------------------------------------------------------------------
	// (final fix wave item 4, final review M1) every floor overlay lies above the tray beds' top (0.04; the shadow catcher is at 0.042 and
	// drawn first, renderOrder -1): FLOOR_FX is the pulse rings', the guard sweep's and the selection pool's height
	function ring(x, z, r0, r1, dur, role, y = FLOOR_FX, tag = "pulse") {
		if (hooks.reducedMotion()) return;
		const mat = flat(new THREE.MeshBasicMaterial({ color: col(role), transparent: true, opacity: 0.8, depthWrite: false, side: THREE.DoubleSide, fog: true }));
		const m = new THREE.Mesh(RING, mat); m.position.set(x, y, z); m.userData.fx = tag; // (tag: the dev test's name for it, read only)
		G.fx.add(m);
		fx.push({ t0: performance.now(), dur, update(k) { const r = r0 + (r1 - r0) * ease(k); m.scale.setScalar(r); mat.opacity = 0.75 * (1 - k); }, done() { G.fx.remove(m); mat.dispose(); } });
	}

	// ---- camera: orbit, pan, zoom with damping --------------------------------------------------------------------------
	const cam = { theta: -0.62, phi: 0.95, radius: 40, target: new V3(0, 0, 6) };
	const goal = { theta: cam.theta, phi: cam.phi, radius: cam.radius, target: cam.target.clone() };
	let home = null;
	function applyCamera() {
		const sp = Math.sin(cam.phi);
		camera.position.set(cam.target.x + cam.radius * sp * Math.sin(cam.theta), cam.target.y + cam.radius * Math.cos(cam.phi), cam.target.z + cam.radius * sp * Math.cos(cam.theta));
		camera.lookAt(cam.target);
		scene.fog.near = cam.radius * 0.9; scene.fog.far = cam.radius * 3.2;
	}
	function fitView() {
		const b = L.bounds, w = b.x1 - b.x0, d = b.z1 - b.z0;
		const aspect = Math.max(0.3, camera.aspect), half = Math.tan((camera.fov * Math.PI) / 360), phi = 0.9;
		// Distance that fits the footprint's width, and its depth as foreshortened by the view's tilt, with a small margin.
		const rW = (w * 0.6) / (half * aspect), rD = (d * Math.cos(phi) * 0.62 + 1.5) / half;
		home = { theta: -0.22, phi, radius: Math.min(260, Math.max(18, rW, rD)), target: new V3((b.x0 + b.x1) / 2 + 0.5, 0, (b.z0 + b.z1) / 2 + 2.2) };
	}
	function resetView(instant = false) {
		if (!home) return;
		// (Atlas phase 3 Task 4) the reset is the Angle preset: the framed default, on the same 620 ms tween as its button
		setPreset("angle", instant ? 0 : 620);
	}
	/**
	 * The pose of a preset (Atlas phase 3 Task 2 defined the poses; Task 4 puts them on the toolbar and key P): "angle" is home (the
	 * framed default), "front" looks along the lanes from low in front, "top" is the plan view from above. Same target and distance as
	 * home, so the whole environment stays framed; Top backs off until the footprint's whole depth fits the view's height (home's
	 * distance allows for the tilt), with a margin for the toolbar, and looks at the footprint's middle. null before the first frame.
	 */
	function presetPose(name) {
		if (!home || !L) return null;
		const pose = { angle: { theta: home.theta, phi: home.phi }, front: { theta: 0, phi: 1.2 }, top: { theta: 0, phi: 0.06 } }[name];
		if (!pose) return null;
		const b = L.bounds, half = Math.tan((camera.fov * Math.PI) / 360);
		const topR = Math.max(home.radius, ((b.z1 - b.z0) * 0.62 + 2) / half);
		const target = home.target.clone(); if (name === "top") target.z = (b.z0 + b.z1) / 2 - 0.6;
		return { theta: pose.theta, phi: pose.phi, radius: name === "top" ? topR : home.radius, target };
	}
	// The preset in force (null once the owner orbits, pans or zooms away), the running tween (from, to, t0, ms) and the last preset's
	// record for the dev test (name, ms, t0 and doneAt from performance.now(): when the tween started and the frame that ended it).
	let presetNow = "angle", camTween = null, presetLast = null;
	/**
	 * gfx.setPreset(name, ms) (Atlas phase 3 Task 4, design §14 P3-3): move the camera to a preset over `ms` milliseconds on the console's
	 * motion easing (cubic-bezier(.2,0,0,1), `ease4` below), ending EXACTLY on the pose. `ms` 0, and always under reduced motion, applies
	 * it in one frame. The way round in theta is the short one. Only the owner's actions call it (a button, key P, the mock's instant
	 * path): data never moves the camera. Orbit, pan or zoom during the tween cancel it from where the camera is.
	 * @param name "front" | "angle" | "top"; @param ms the duration (620 from the toolbar and key P; 0 at once)
	 */
	function setPreset(name, ms = 0, quiet = false) {
		const to = presetPose(name);
		if (!to) return;
		const now = performance.now();
		// The short way round: the goal's theta is moved by whole turns to within half a turn of the camera's.
		to.theta = cam.theta + Math.atan2(Math.sin(to.theta - cam.theta), Math.cos(to.theta - cam.theta));
		Object.assign(goal, { theta: to.theta, phi: to.phi, radius: to.radius }); goal.target.copy(to.target);
		presetNow = name;
		const instant = !ms || hooks.reducedMotion();
		if (!quiet) presetLast = { name, ms: instant ? 0 : ms, t0: now, doneAt: instant ? now : null }; // (quiet: a resize's re-apply)
		if (instant) { camTween = null; Object.assign(cam, { theta: to.theta, phi: to.phi, radius: to.radius }); cam.target.copy(to.target); }
		else camTween = { from: { theta: cam.theta, phi: cam.phi, radius: cam.radius, target: cam.target.clone() }, to, t0: now, ms };
		lastInteract = now; kick();
	}
	/** The owner moved the camera by hand: no preset is in force, and a running tween stops where the camera is (the move then applies
	 *  from there, so the camera never jumps to the end of the tween first). */
	function handMove() {
		presetNow = null;
		if (camTween) { camTween = null; Object.assign(goal, { theta: cam.theta, phi: cam.phi, radius: cam.radius }); goal.target.copy(cam.target); }
	}
	const clampGoal = () => { goal.phi = Math.min(1.42, Math.max(0.05, goal.phi)); goal.radius = Math.min(320, Math.max(6, goal.radius)); }; // (phi down to 0.05: the Top pose, a plan view; Atlas phase 3 Task 2)
	// Every camera move counts as interaction: the loop runs at full rate while the owner moves (keys included).
	function orbit(dx, dy) { handMove(); goal.theta -= dx; goal.phi -= dy; clampGoal(); lastInteract = performance.now(); kick(); }
	function zoom(f) { handMove(); goal.radius *= f; clampGoal(); lastInteract = performance.now(); kick(); }
	function pan(dx, dy) { // screen-space pan, scaled to the distance
		handMove();
		const s = goal.radius * 0.0016, right = new V3(Math.cos(cam.theta), 0, -Math.sin(cam.theta)), fwd = new V3(-Math.sin(cam.theta), 0, -Math.cos(cam.theta));
		goal.target.addScaledVector(right, -dx * s).addScaledVector(fwd, dy * s); lastInteract = performance.now(); kick();
	}
	function stepCamera(dt) {
		// A preset's tween: time-based on the motion easing, so it ends exactly on the pose after `ms` whatever the frame rate.
		if (camTween) {
			const now = performance.now(), k = Math.min(1, (now - camTween.t0) / camTween.ms), e = ease4(k), a = camTween.from, b = camTween.to;
			cam.theta = a.theta + (b.theta - a.theta) * e; cam.phi = a.phi + (b.phi - a.phi) * e; cam.radius = a.radius + (b.radius - a.radius) * e;
			cam.target.lerpVectors(a.target, b.target, e);
			if (k >= 1) { camTween = null; if (presetLast) presetLast.doneAt = now; }
			return true;
		}
		const still = hooks.reducedMotion(), k = still ? 1 : 1 - Math.exp(-dt * 9);
		const d = Math.abs(goal.theta - cam.theta) + Math.abs(goal.phi - cam.phi) + Math.abs(goal.radius - cam.radius) / cam.radius + goal.target.distanceTo(cam.target) / cam.radius;
		if (d < 1e-4) return false;
		cam.theta += (goal.theta - cam.theta) * k; cam.phi += (goal.phi - cam.phi) * k; cam.radius += (goal.radius - cam.radius) * k; cam.target.lerp(goal.target, k);
		return true;
	}

	// ---- pointer input -------------------------------------------------------------------------------------------------
	const ptrs = new Map();
	let drag = null, lastInteract = 0;
	const raycaster = new THREE.Raycaster(); raycaster.params.Line.threshold = 0.25;
	const ndc = new THREE.Vector2();
	function pickAt(cx, cy) {
		const r = canvas.getBoundingClientRect();
		ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
		raycaster.setFromCamera(ndc, camera);
		const hits = raycaster.intersectObjects(pickables.filter((o) => o.visible !== false), false);
		// Prefer solid components over the flow lines they sit on: a flow is picked only when nothing else is under the pointer.
		const solidHit = hits.find((h) => !String(h.object.userData.key).startsWith("flow:"));
		return (solidHit ?? hits[0])?.object.userData.key ?? null;
	}
	canvas.addEventListener("contextmenu", (e) => e.preventDefault());
	canvas.addEventListener("pointerdown", (e) => {
		canvas.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
		drag = { x0: e.clientX, y0: e.clientY, moved: 0, pan: e.button === 2 || e.shiftKey || e.button === 1, pinch: ptrs.size === 2 ? pinchState() : null };
		lastInteract = performance.now(); kick();
	});
	function pinchState() { const [a, b] = [...ptrs.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }; }
	canvas.addEventListener("pointermove", (e) => {
		if (!ptrs.has(e.pointerId)) { hoverAt = { x: e.clientX, y: e.clientY }; kick(); return; }
		const p = ptrs.get(e.pointerId), dx = e.clientX - p.x, dy = e.clientY - p.y;
		p.x = e.clientX; p.y = e.clientY;
		if (!drag) return;
		drag.moved += Math.abs(dx) + Math.abs(dy);
		if (ptrs.size === 2) { const s = pinchState(); if (drag.pinch) { zoom(drag.pinch.d / Math.max(1, s.d)); pan(s.cx - drag.pinch.cx, s.cy - drag.pinch.cy); } drag.pinch = s; }
		else if (drag.pan) pan(dx, dy);
		else orbit(dx * 0.006, dy * 0.005);
		lastInteract = performance.now();
	});
	const endPtr = (e) => {
		ptrs.delete(e.pointerId);
		if (drag && ptrs.size === 0) { if (drag.moved < 5 && e.type === "pointerup") hooks.onPick(pickAt(e.clientX, e.clientY), e); drag = null; }
	};
	canvas.addEventListener("pointerup", endPtr); canvas.addEventListener("pointercancel", endPtr);
	// (Atlas phase 3 Task 4, known flake C-3) The pointer's hover has its own record, ptrKey: what the pointer last picked on the canvas and
	// reported through onHover. The shared hoverKey is also set by a label's focus or pointerenter (scene3d.js), so comparing the pick with
	// hoverKey (as before) let a label's hover swallow the block's: the pick matched, onHover never ran and the block showed no tooltip.
	canvas.addEventListener("pointerleave", () => { hoverAt = null; if (ptrKey !== null || hoverKey) { ptrKey = null; setHover(null); hooks.onHover(null); } });
	// Wheel on the whole stage (labels sit above the canvas), except over an overlay that scrolls itself.
	// (R13-2, Codex 013-02) Before, only the card was exempt, so a wheel over the Layers box, its paired table, the compare picker's
	// results or a fold list moved the camera and left the rows it was meant to reveal hidden. Now any element between the wheel's
	// target and the stage that can scroll vertically (overflow-y auto or scroll, with more content than room) keeps the wheel, at its
	// scroll's ends too: a wheel that zoomed whenever a list reached its end would move the camera under the owner's hand. Those overlays
	// carry overscroll-behavior: contain (scene3d.css), so the wheel at an end does not scroll the page either. Over open scene space (the
	// canvas, a label, a tray's name) the wheel zooms as before.
	mount.addEventListener("wheel", (e) => { if (scrollsItself(e.target)) return; e.preventDefault(); zoom(Math.exp(Math.max(-60, Math.min(60, e.deltaY)) * 0.0022)); }, { passive: false });
	/** Is there an element from `t` up to (not including) the stage that scrolls vertically on its own? Read only at a wheel event. */
	function scrollsItself(t) {
		for (let el = t instanceof Element ? t : t?.parentElement; el && el !== mount; el = el.parentElement) {
			if (el.scrollHeight <= el.clientHeight + 1) continue;
			const oy = getComputedStyle(el).overflowY;
			if (oy === "auto" || oy === "scroll") return true;
		}
		return false;
	}
	let hoverAt = null, ptrKey = null;

	// ---- highlight -------------------------------------------------------------------------------------------------------
	function restyle(k) { const r = k?.startsWith("vm:") ? vms.get(k.slice(3)) : null; if (r?.st) styleVm(r); const f = flows.get(k); if (f) { f.line.material = k === selKey ? M.selLine : k === hoverKey ? M.hover : flowMat(f.def.role, f.def.active); } }
	function setHover(k) { if (k === hoverKey) return; const old = hoverKey; hoverKey = k; restyle(old); restyle(k); compHighlight(); kick(); }
	/** (Atlas phase 3 Task 5) The keys drawn out of focus ("vm:<id>", "net:<uuid>"); restyles only what changed. */
	function setDim(keys) {
		const next = new Set(keys ?? []);
		if (next.size === dimKeys.size && [...next].every((k) => dimKeys.has(k))) return;
		const old = dimKeys; dimKeys = next;
		for (const r of vms.values()) { const k = `vm:${r.key}`; if (r.st && old.has(k) !== next.has(k)) styleVm(r); }
		for (const rec of lanes.values()) if (old.has(rec.lane?.key) !== next.has(rec.lane?.key)) styleLane(rec);
		shadowDirty = true; // (a dimmed shell is a transparent skin: it casts no shadow)
		kick();
	}
	function setSelected(k) { if (k === selKey) return; const old = selKey; selKey = k; restyle(old); restyle(k); compHighlight(); ringFor(k); kick(); }
	// Components and lanes: a lime ring under the selected one, ink edges on hover (their edge material is shared, so the
	// highlight is a separate outline box sized to the component).
	const outline = new THREE.LineSegments(BOX_EDGES, M.selLine); outline.visible = false; G.fx.add(outline);
	const hoverOutline = new THREE.LineSegments(BOX_EDGES, M.hover); hoverOutline.visible = false; G.fx.add(hoverOutline);
	function compHighlight() {
		const put = (ol, k) => {
			const o = k && objects.get(k);
			if (!o || o.kind === "vm" || o.kind === "flow" || !o.pick.length) { ol.visible = false; return; }
			const bb = new THREE.Box3(); o.pick.forEach((m) => bb.expandByObject(m));
			const s = bb.getSize(new V3()), c = bb.getCenter(new V3());
			ol.scale.set(s.x + 0.24, Math.max(0.12, s.y + 0.18), s.z + 0.24); ol.position.set(c.x, bb.min.y - 0.09, c.z); ol.visible = true;
		};
		put(outline, selKey); put(hoverOutline, hoverKey !== selKey ? hoverKey : null);
	}

	// ---- Atlas phase 3 Task 4 (design §14 P3-3): the guests' hover outline and the settling selection ring ------------------------------
	// Both are ONE shared overlay each (never a material per guest), placed on the guest's block every frame it is shown, so a gliding block
	// keeps them. Their materials are registered by role, so a theme switch recolours them; their opacity is set every drawn frame (paint
	// would reset it), after setPalette's kick.
	// Hover: an outline, never a lift (the block's y and scale are untouched), in ink. Two parts: the block's own EdgesGeometry (BOX_EDGES)
	// as a quiet full frame just outside the glass, and a reticle of corner brackets (three short strokes at each of the eight corners) a
	// little further out at full strength. It reads on the glass, the fills, the hatch and the dashed ghost alike, and leaves a fault's own
	// coral edges as they are. It fades in over --motion-1 (160 ms) while the brackets close in onto the block, and fades out again;
	// reduced motion shows and hides it at once, the brackets already in place.
	const HOVER = { gap: 0.035, bracket: 0.09, travel: 0.08, frameA: 0.5, fadeMs: 160 };
	const BRACKETS = (() => { // a unit box (x, z in -0.5..0.5, y in 0..1): at each corner a stroke a quarter of each edge long, inwards
		const f = 0.24, p = [];
		for (const x of [-0.5, 0.5]) for (const y of [0, 1]) for (const z of [-0.5, 0.5]) {
			const dx = x < 0 ? f : -f, dy = y < 0.5 ? f : -f, dz = z < 0 ? f : -f;
			p.push(x, y, z, x + dx, y, z, x, y, z, x, y + dy, z, x, y, z, x, y, z + dz);
		}
		const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(p, 3)); return g;
	})();
	const hovLineMat = lineMat("ink"), hovBracketMat = lineMat("ink");
	for (const m of [hovLineMat, hovBracketMat]) { m.userData.forceTransparent = true; m.transparent = true; m.depthWrite = false; }
	const hovEdges = new THREE.LineSegments(BOX_EDGES, hovLineMat), hovBrackets = new THREE.LineSegments(BRACKETS, hovBracketMat);
	hovEdges.renderOrder = hovBrackets.renderOrder = 3;
	const hovFx = new THREE.Group(); hovFx.add(hovEdges, hovBrackets); hovFx.visible = false; G.fx.add(hovFx);
	let hovA = 0, hovRec = null; // hovA: the fade's linear progress 0..1 (shown through ease4); hovRec: the guest it sits on
	// Select: one settling mint ring (--motion-4, 750 ms) under the selected guest, from a wider, faint ring to its rest size, once per
	// selection change (a data tick, a palette change or a glass swap never plays it again), on a soft mint pool that fades in with it.
	// Reduced motion: the final ring and pool at once, no animation.
	const RING_MS = 750;
	const ringMat = reg("accent", new THREE.MeshBasicMaterial({ fog: false, side: THREE.DoubleSide, depthWrite: false }), "line"); ringMat.userData.forceTransparent = true;
	// The pool: a radial alpha mask (white texels, alpha falling off smoothly to 0 at the edge), drawn once in the browser: no image file.
	const poolTex = (() => {
		const N = 64, px = new Uint8Array(N * N * 4);
		for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
			const r = Math.min(1, Math.hypot(x + 0.5 - N / 2, y + 0.5 - N / 2) / (N / 2));
			px.set([255, 255, 255, Math.round(255 * Math.exp(-4.2 * r * r) * (1 - r))], (y * N + x) * 4);
		}
		const t = new THREE.DataTexture(px, N, N); t.colorSpace = THREE.SRGBColorSpace;
		t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true; t.needsUpdate = true; return t;
	})();
	const poolMat = reg("accent", new THREE.MeshBasicMaterial({ map: poolTex, fog: false, depthWrite: false }), "line"); poolMat.userData.forceTransparent = true;
	ringMat.transparent = poolMat.transparent = true;
	const SETTLE_RING = new THREE.RingGeometry(0.94, 1, 96).rotateX(-Math.PI / 2); // a fine ring (the old per-guest one was 14 % wide)
	const selRing = new THREE.Mesh(SETTLE_RING, ringMat), selPool = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), poolMat);
	selRing.renderOrder = 2; selPool.renderOrder = 1; selRing.position.y = FLOOR_FX + 0.004; selPool.position.y = FLOOR_FX; // (final fix wave item 4: above the bed)
	selRing.userData.fx = "ring"; selPool.userData.fx = "pool"; // (the dev test's names, read only)
	selRing.name = "selection ring"; // (Atlas phase 3 Task 9: it may glow, on the bloom layer at High, unless its guest is a fault)
	const ringFx = new THREE.Group(); ringFx.add(selPool, selRing); ringFx.visible = false; G.fx.add(ringFx);
	// ringAnim: { t0 } while settling; ringPlays: animated plays so far; ringGuest: the guest the ring last played for (a play is per
	// selection CHANGE: a component's or a lane's card takes the scene's accent while it is open, and closing it hands the accent back to
	// the same guest, which must not play the ring a second time)
	let ringAnim = null, ringPlays = 0, ringScale = 1, ringOpacity = 1, ringGuest = null;
	// (Atlas phase 3 Task 5) Locate: the urgent chip's "show this guest". One ink ring (the hover's neutral colour role: it is neither the
	// selection's mint nor the fault's coral, so it can never read as a selection or a new state) closes in onto the guest's block over
	// --motion-4 (750 ms) on the motion easing, holds, and fades out over --motion-2 (320 ms). It never touches the selection, its ring,
	// the camera or the focus. Reduced motion: the ring at rest at once for the same time, then gone (no animation).
	const LOCATE = { inMs: 750, outMs: 320, from: 2.6 };
	const locMat = reg("ink", new THREE.MeshBasicMaterial({ fog: false, side: THREE.DoubleSide, depthWrite: false }), "line"); locMat.userData.forceTransparent = true; locMat.transparent = true;
	const locRing = new THREE.Mesh(SETTLE_RING, locMat); locRing.renderOrder = 2; locRing.position.y = 0.06; locRing.userData.fx = "locate";
	const locFx = new THREE.Group(); locFx.add(locRing); locFx.visible = false; G.fx.add(locFx);
	let locAnim = null, locPlays = 0, locKey = null, locDrawn = false; // (locDrawn: whether the last DRAWN frame showed it)
	/** Play the locate ring once on a guest's block ("vm:<id>"); false when that guest has no block. */
	function locate(k) {
		const r = k?.startsWith("vm:") ? vms.get(k.slice(3)) : null;
		if (!r || r.dying) return false;
		locAnim = { t0: performance.now(), key: k }; locKey = k; locPlays++; kick();
		return true;
	}
	// ---- Atlas phase 3 Task 7 (design §14 P3-4, §15 R9-F): the Layers plates ---------------------------------------------------------
	// Four thin plates (CPU, memory, network, disk) above the host tower, each face a canvas that scene3d.js paints with the sparklines
	// (scene3d-layers.js paintPlateCanvas: words stay in the DOM). Opening them SEPARATES the plates over --motion-3 (620 ms) on the
	// motion easing: from a stack on the tower's top to a row above it, tilted toward the front so their faces read from the presets.
	// Reduced motion puts them in the row at once. Nothing else moves: no guest, no lane and never the camera (the plates are a group
	// of their own; the camera's framing ignores them). The plates' face material is unlit (MeshBasicMaterial with the canvas as its
	// map), so a trace's colour is the palette's own; their sides and edges take the plate and ink roles (recoloured by setPalette).
	const PLATE = { w: 5.2, d: 3.1, t: 0.07, gap: 0.55, lift: 0.9, fwd: 1.2, tilt: 0.62, sepMs: 620 };
	const CENTRED_EDGES = new THREE.EdgesGeometry(CENTRED_BOX);
	const plateSideMat = fillMat("plate"), plateEdgeMat = lineMat("ink", 0.6);
	const layersG = new THREE.Group(); layersG.visible = false; root.add(layersG);
	// lay: { plates: [{ key, mesh, edge, tex, face }], t0, k (the separation's linear progress 0..1), anim } while Layers is open;
	// layPlays: animated separations so far; layLastMs: how long the last one took, from the call to its last frame (0 = at once);
	// layShown: false while the plates give way to the text table (they still exist, so their rectangles are still measured).
	let lay = null, layPlays = 0, layLastMs = null, layShown = true;
	/** The plates' row positions: separated (k = 1) or stacked on the tower's top (k = 0), for plate i of n. */
	function platePos(i, n, k) {
		const H = L?.host ?? { x: 0, z: 0, h: 2.7 }, top = (H.h ?? 2.7) + 0.12;
		const sx = H.x + (i - (n - 1) / 2) * (PLATE.w + PLATE.gap), sy = top + PLATE.lift;
		return { x: H.x + (sx - H.x) * k, y: top + i * 0.1 + (sy - top - i * 0.1) * k, z: H.z + PLATE.fwd * k };
	}
	/**
	 * Open, refresh or close the plates. `spec` = { plates: [{ key, canvas }] } (the canvases are scene3d.js's; a refresh repaints them
	 * and calls this again, which marks the textures for upload), or null to remove them at once.
	 */
	function setLayers(spec) {
		if (!spec) {
			if (lay) { for (const p of lay.plates) { dropPicks(`layers:${p.key}`); layersG.remove(p.mesh, p.edge); p.tex.dispose(); p.face.dispose(); } lay = null; }
			layersG.visible = false; kick(); return;
		}
		if (!lay) {
			const still = hooks.reducedMotion();
			const plates = spec.plates.map((s) => {
				const tex = new THREE.CanvasTexture(s.canvas); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
				const face = flat(new THREE.MeshBasicMaterial({ map: tex, fog: false }));
				// BoxGeometry's groups: +x, -x, +y (the face), -y, +z, -z
				const mesh = new THREE.Mesh(CENTRED_BOX, [plateSideMat, plateSideMat, face, plateSideMat, plateSideMat, plateSideMat]);
				mesh.scale.set(PLATE.w, PLATE.t, PLATE.d); mesh.rotation.x = PLATE.tilt;
				const edge = new THREE.LineSegments(CENTRED_EDGES, plateEdgeMat); edge.scale.copy(mesh.scale); edge.rotation.x = PLATE.tilt;
				layersG.add(mesh, edge); if (layShown) addPick(`layers:${s.key}`, mesh);
				return { key: s.key, canvas: s.canvas, mesh, edge, tex, face };
			});
			lay = { plates, t0: performance.now(), k: still ? 1 : 0, anim: !still };
			if (still) layLastMs = 0; else layPlays++;
			placePlates();
		} else for (const p of lay.plates) p.tex.needsUpdate = true;
		layersG.visible = layShown;
		kick();
	}
	function placePlates() {
		if (!lay) return;
		const n = lay.plates.length, e = ease4(lay.k);
		lay.plates.forEach((p, i) => { const q = platePos(i, n, e); p.mesh.position.set(q.x, q.y, q.z); p.edge.position.copy(p.mesh.position); });
	}
	/** Show or hide the plates (hidden while the text table stands in for them; their rectangles are still measured). */
	function setLayersShown(on) {
		if (layShown === Boolean(on)) return;
		layShown = Boolean(on); layersG.visible = Boolean(lay) && layShown;
		// (raycasting ignores `visible`: hidden plates must not take the canvas's clicks and hover from what lies under them)
		if (lay) for (const p of lay.plates) { dropPicks(`layers:${p.key}`); if (layShown) addPick(`layers:${p.key}`, p.mesh); }
		kick();
	}
	/** (fix round 1, M5) End a running separation at once in its final state (reduced motion switched on mid-way). */
	function finishLayers() {
		if (!lay?.anim) return;
		lay.k = 1; lay.anim = false; layLastMs = Math.round(performance.now() - lay.t0);
		placePlates();
	}
	/** This frame's step of the separation; true while it runs (the loop keeps going only then). */
	function stepLayers(now) {
		if (!lay?.anim) return false;
		lay.k = Math.min(1, (now - lay.t0) / PLATE.sepMs);
		placePlates();
		if (lay.k >= 1) { lay.anim = false; layLastMs = Math.round(now - lay.t0); }
		return true;
	}
	/** Each plate's FACE on screen where the separation puts it (CSS px within the mount; the same during the 620 ms, so the choice of
	 *  plates or table and the readings' places never jump while the plates move): its bounding rectangle, or null when a corner is
	 *  behind the camera. (The group sits at the scene's origin with no transform of its own: root is never moved.) */
	const plateM = new THREE.Matrix4(), plateQ = new THREE.Quaternion().setFromEuler(new THREE.Euler(PLATE.tilt, 0, 0)), plateS = new V3(PLATE.w, PLATE.t, PLATE.d), plateP = new V3();
	function plateRects() {
		if (!lay) return null;
		camera.updateMatrixWorld();
		const W = mount.clientWidth, Hh = mount.clientHeight, c = new V3(), n = lay.plates.length;
		return lay.plates.map((p, i) => {
			const q = platePos(i, n, 1);
			plateM.compose(plateP.set(q.x, q.y, q.z), plateQ, plateS);
			let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
			for (const dx of [-0.5, 0.5]) for (const dz of [-0.5, 0.5]) {
				c.set(dx, 0.5, dz).applyMatrix4(plateM).project(camera);
				if (c.z > 1) return null;
				const sx = (c.x * 0.5 + 0.5) * W, sy = (-c.y * 0.5 + 0.5) * Hh;
				x0 = Math.min(x0, sx); x1 = Math.max(x1, sx); y0 = Math.min(y0, sy); y1 = Math.max(y1, sy);
			}
			return { key: p.key, x0, y0, x1, y1 };
		});
	}

	/** The scene's selection changed (setSelected): a guest newly selected gets its ring, settling once unless motion is reduced. */
	function ringFor(k) {
		if (!k) { ringAnim = null; ringGuest = null; return; } // nothing selected: the next guest selected plays again
		if (!k.startsWith("vm:") || k === ringGuest) return;    // a card's interlude, or back to the same guest: no play
		ringGuest = k; ringAnim = null;
		if (!hooks.reducedMotion()) { ringAnim = { t0: performance.now() }; ringPlays++; }
	}
	/** Place and style both overlays for this frame (`now`: the frame's clock); true while either still moves (a fade or the settle). */
	function stepOverlays(now, dt) {
		let moving = false;
		const still = hooks.reducedMotion();
		// Hover outline: on a guest only (components keep their own outline box), and never on one that is being removed.
		const hr = hoverKey?.startsWith("vm:") ? vms.get(hoverKey.slice(3)) : null;
		const want = hr && !hr.dying ? 1 : 0;
		if (want) hovRec = hr;
		if (still) hovA = want;
		else if (hovA !== want) { hovA = want ? Math.min(1, hovA + (dt * 1000) / HOVER.fadeMs) : Math.max(0, hovA - (dt * 1000) / HOVER.fadeMs); moving = true; }
		if (hovA <= 0) hovRec = null;
		hovFx.visible = Boolean(hovRec) && hovA > 0;
		if (hovFx.visible) {
			const r = hovRec, gp = r.g.position, a = ease4(hovA), b = HOVER.bracket + HOVER.travel * (1 - a);
			hovFx.position.set(gp.x, gp.y, gp.z); // (Task 10: gp.y is a pulled tray's lift, else 0)
			hovEdges.scale.set(r.w + 2 * HOVER.gap, BLOCK.h + HOVER.gap, r.d + 2 * HOVER.gap); hovEdges.position.y = -0.002;
			hovBrackets.scale.set(r.w + 2 * b, BLOCK.h + b, r.d + 2 * b); hovBrackets.position.y = -0.004;
			hovLineMat.opacity = HOVER.frameA * a; hovBracketMat.opacity = a;
		}
		// Selection ring: on the selected guest's block (it may glide), settling over RING_MS on the motion easing.
		const sr = selKey?.startsWith("vm:") ? vms.get(selKey.slice(3)) : null;
		ringFx.visible = Boolean(sr && !sr.dying);
		if (ringAnim && still) ringAnim = null;
		const k = ringAnim ? Math.min(1, (now - ringAnim.t0) / RING_MS) : 1, e = ease4(k);
		if (ringAnim && k >= 1) ringAnim = null;
		if (ringAnim) moving = true;
		ringScale = 1 + 0.85 * (1 - e); ringOpacity = e;
		if (ringFx.visible) {
			const gp = sr.g.position, rest = sr.w * 1.05;
			ringFx.position.set(gp.x, gp.y, gp.z);
			selRing.scale.setScalar(rest * ringScale); ringMat.opacity = ringOpacity;
			selPool.scale.setScalar(sr.w * 2.8); poolMat.opacity = 0.34 * ringOpacity;
		}
		// Locate (Task 5): closing in, holding, fading out; the loop runs only while it plays.
		const lr = locAnim ? vms.get(locAnim.key.slice(3)) : null;
		// (on the frame it ends, one more frame is drawn without it: under reduced motion the last drawn frame held it at full strength)
		if (locAnim && (!lr || lr.dying || now - locAnim.t0 >= LOCATE.inMs + LOCATE.outMs)) { locAnim = null; if (locFx.visible) moving = true; }
		locFx.visible = Boolean(locAnim);
		if (locAnim) {
			const t = now - locAnim.t0, kin = still ? 1 : ease4(Math.min(1, t / LOCATE.inMs)), kout = still ? 0 : Math.max(0, (t - LOCATE.inMs) / LOCATE.outMs);
			const gp = lr.g.position;
			locFx.position.set(gp.x, gp.y, gp.z);
			locRing.scale.setScalar(lr.w * 1.32 * (1 + (LOCATE.from - 1) * (1 - kin)));
			locMat.opacity = kin * (1 - ease4(kout));
			moving = true;
		}
		return moving;
	}

	// ---- Atlas phase 3 Task 10: a lane pulled forward ---------------------------------------------------------------------------
	// The OWNER's action only (scene3d.js: key U, the lane card's toggle; Esc puts it back): data never pulls a lane, and the camera never
	// moves for it. The pulled lane's tray and the guests standing on it (placed on it: scene3d-layout.js pulledLane) rise by `lift` over
	// `ms` on the console's motion easing (cubic-bezier(.2,0,0,1)); under reduced motion at once. A lane let go sinks back the same way.
	// A raised guest's links to its OTHER lanes still end at those lanes' height, 0.8 below it (a known limit: they show the lane it bridges).
	let pullSpec = null; // { key, lift, ms } in force, or null
	/** A lane's lift record as it should START (a lane built while it is pulled stands raised at once: nothing to play). */
	const liftAt = (key) => { const y = pullSpec?.key === key ? pullSpec.lift : 0; return { lift: y, liftTo: y, liftFrom: y, liftT0: 0, liftMs: 0 }; };
	/** The current lift of the tray a guest stands on (0 for a guest in the gate row: it stands before the fence, not on its tray). */
	const liftOfVm = (p) => (p && !p.gate ? lanes.get(p.lane)?.lift ?? 0 : 0);
	/** Pull a lane forward ({ key, lift, ms }: scene3d-layout.js pulledLane), or let every lane down (null). */
	function setPull(spec) {
		const was = pullSpec;
		pullSpec = spec && typeof spec.key === "string" ? { key: spec.key, lift: Number(spec.lift) || 0, ms: Math.max(0, Number(spec.ms) || 0) } : null;
		const now = performance.now(), still = hooks.reducedMotion();
		for (const [k, rec] of lanes) {
			const to = pullSpec?.key === k ? pullSpec.lift : 0;
			if (to === rec.liftTo) continue;
			// (a lane let down sinks over the time it rose in)
			rec.liftTo = to; rec.liftFrom = rec.lift; rec.liftT0 = now; rec.liftMs = still ? 0 : (pullSpec ?? was)?.ms ?? 0;
			if (!rec.liftMs) { rec.lift = to; rec.group.position.y = to; }
		}
		for (const r of vms.values()) { r.g.position.y = liftOfVm(r.p); if (!r.dying) buildLinks(r); } // (an instant change is drawn on the next frame; a tween follows in the loop)
		// (final fix wave item 4) the job and control flows' stops at a raised guest (and at a raised lane's bus) are placed at the lifts the
		// lanes are going to: the routes are rebuilt now (routePoints reads each lane's liftTo), the guests rise into them over 620 ms
		if (lastDefs) setFlows(lastDefs);
		shadowDirty = true; kick();
	}
	/** Step every tray's rise or fall; true while one is still moving. */
	function stepLifts(now) {
		let busy = false;
		for (const rec of lanes.values()) {
			if (rec.lift === rec.liftTo) continue;
			const k = rec.liftMs > 0 && !hooks.reducedMotion() ? Math.min(1, (now - rec.liftT0) / rec.liftMs) : 1;
			rec.lift = k >= 1 ? rec.liftTo : rec.liftFrom + (rec.liftTo - rec.liftFrom) * ease4(k);
			rec.group.position.y = rec.lift;
			busy = true;
		}
		if (busy) for (const r of vms.values()) if (!r.dying) { r.g.position.y = liftOfVm(r.p); buildLinks(r); } // (item 4: the links' ends follow)
		return busy;
	}
	/** (read only, for the dev test) the lane pulled now, each tray's height and every guest standing raised (by its key). */
	function pullLook() {
		const trays = {}, raised = {};
		for (const [k, rec] of lanes) trays[k] = Math.round(rec.group.position.y * 1000) / 1000;
		for (const [k, r] of vms) if (!r.dying && r.g.position.y > 0.001) raised[k] = Math.round(r.g.position.y * 1000) / 1000;
		// (final fix wave item 4, Task 10 M3) what a raised guest connects to: each flow's route point AT a raised guest (a job or control
		// flow's stop there; a guest's own flow rides the lift per step and is left out), and each of a raised guest's links with the world
		// height of its far end and of the top of that lane's bus (raised or not)
		const R3 = (v) => Math.round(v * 1000) / 1000, stops = [], links = [];
		for (const [k, f] of flows) { if (!f.pts || f.liftOf) continue; for (const q of f.pts) for (const [name, r] of vms) if (!r.dying && r.g.position.y > 0.001 && Math.abs(q.x - r.p.x) < 0.01 && Math.abs(q.z - r.p.z) < 0.01) stops.push({ flow: k, vm: name, y: R3(q.y), lift: R3(r.g.position.y) }); }
		for (const [name, r] of vms) {
			if (r.dying || !(r.g.position.y > 0.001)) continue;
			r.links.children.forEach((c, i) => { const a = c.geometry.attributes.position, lane = c.userData.lane ?? r.p.links?.[i]?.lane ?? null, lr = lanes.get(lane);
				links.push({ vm: name, lane, end: R3(a.getY(a.count - 1) + r.g.position.y), bus: lr ? R3(lr.group.position.y + 0.05) : null }); });
		}
		return { key: pullSpec?.key ?? null, lift: pullSpec?.lift ?? 0, trays, raised, stops, links };
	}

	// ---- model update (diff) ------------------------------------------------------------------------------------------------
	/**
	 * @param layout  layoutScene() output
	 * @param state   { vms: Map name → { power, sandbox, xo, gateway, issue, cpuFrac, memFrac, vcpus, sig },
	 *                  comps: { health, memFrac, srPct, backup, lock, lockState, plans, agent } } (Task 19: lock true only while
	 *                  known held; lockState held|free|unknown; plans a count or null while unknown; agent lock-held|lock-free|lock-unknown)
	 * @param flowDefs [{ key, role, route: [stops], rate, active, reverse?, speed?, showLine? }]
	 * @param opts    { initial: boolean } the first call snaps everything into place (no grow-in) and frames the view
	 */
	function setModel(layout, state, flowDefs, opts = {}) {
		L = layout;
		const now = performance.now(), still = hooks.reducedMotion() || opts.initial;
		// Floor, components (rebuilt only when their inputs change: they are few and cheap).
		const sh = JSON.stringify([L.bounds, L.host, L.sr, L.vault, L.mac, L.xo, L.spine, L.fence, state.comps, L.lanes.map((l) => [l.key, l.z])]);
		if (sh !== staticHash) {
			staticHash = sh;
			buildFloor(L.bounds); buildHost(state.comps); buildSr(state.comps); buildVault(state.comps); buildMac(state.comps); buildXoComponent(); buildSpine(); buildFence();
		}
		// Lanes: add, move, remove.
		const laneKeys = new Set(L.lanes.map((l) => l.key));
		for (const l of L.lanes) {
			let rec = lanes.get(l.key);
			const sig = JSON.stringify([l.x0, l.x1, l.rows, l.uplink, l.kind, L.trays?.find((t) => t.key === l.key) ?? null]);
			if (rec && rec.sig !== sig) { G.lanes.remove(rec.group); disposeTree(rec.group); dropPicks(l.key); rec = null; }
			if (!rec) { rec = { ...buildLane(l), sig, z: l.z, ...liftAt(l.key) }; rec.group.position.y = rec.lift; lanes.set(l.key, rec); G.lanes.add(rec.group); if (!still) { rec.group.scale.set(0.001, 1, 1); fx.push({ t0: now, dur: 700, update: (k) => rec.group.scale.set(Math.max(0.001, ease(k)), 1, 1), done() {} }); } }
			rec.lane = l; styleLane(rec);
			objects.set(l.key, { group: rec.group, kind: "lane", labelY: 0.3, pick: [rec.bus], anchor: () => new V3(l.x0 - 0.15, 0.1 + rec.group.position.y, rec.group.position.z) }); // (Task 10: the label rises with a pulled tray)
			if (Math.abs(rec.group.position.z - l.z) > 0.001) { const z0 = rec.group.position.z; if (still) rec.group.position.z = l.z; else fx.push({ t0: now, dur: 800, update: (k) => { rec.group.position.z = z0 + (l.z - z0) * ease(k); }, done() {} }); }
		}
		for (const [k, rec] of lanes) if (!laneKeys.has(k)) { lanes.delete(k); objects.delete(k); looks.delete(k); dropPicks(k); const g = rec.group; if (still) { G.lanes.remove(g); disposeTree(g); } else fx.push({ t0: now, dur: 700, update: (q) => g.scale.set(Math.max(0.001, 1 - ease(q)), 1, 1), done() { G.lanes.remove(g); disposeTree(g); } }); }
		// VMs: add (grow in), move (glide), restyle on change (pulse), remove (sink and fade).
		const seen = new Set();
		for (const p of L.vms) {
			seen.add(p.key);
			const s = state.vms.get(p.key) ?? { power: "Halted" };
			let r = vms.get(p.key);
			if (!r) {
				r = makeVm(p); vms.set(p.key, r); r.st = s; styleVm(r);
				if (!still) { r.g.scale.set(1, 0.001, 1); r.growing = now; ring(p.x, p.z, 0.4, 2.2, 1400, "success", FLOOR_FX + liftOfVm(p)); }
			} else {
				// Back while it was still sinking (removed, then present again before the fade ended): revive it in place.
				if (r.dying) { r.dying = 0; r.dieT0 = 0; r.g.scale.y = 1; registerVm(r); r.st = null; }
				const moved = Math.abs(r.p.x - p.x) > 0.001 || Math.abs(r.p.z - p.z) > 0.001;
				if (moved) { if (still) r.g.position.set(p.x, liftOfVm(p), p.z); else { r.from = r.g.position.clone(); r.t0 = now; } }
				if (r.st?.sig !== s.sig) {
					const worse = s.issue && s.issue !== r.st?.issue, off = r.st?.power === "Running" && s.power !== "Running";
					// A pulse only for a change of power or issue; load figures (cpu, memory) just reshape the block quietly.
					const real = r.st?.power !== s.power || r.st?.issue !== s.issue;
					if (!still && real) ring(p.x, p.z, 0.5, 2.6, 1600, worse ? "error" : off ? "warning" : "info", FLOOR_FX + liftOfVm(p)); // (item 4: a raised guest's ring rides its lift)
					r.st = s; styleVm(r);
				}
				r.p = p;
			}
			r.p = p; buildLinks(r);
		}
		for (const [k, r] of vms) if (!seen.has(k) && !r.dying) {
			dropPicks(`vm:${k}`); objects.delete(`vm:${k}`);
			if (still) { G.vms.remove(r.g); disposeTree(r.g); r.line.dispose(); r.dash.dispose(); vms.delete(k); looks.delete(`vm:${k}`); }
			else { r.dying = 0.0001; r.dieT0 = now; ring(r.p.x, r.p.z, 0.4, 2.4, 1400, "muted", FLOOR_FX + liftOfVm(r.p)); }
		}
		setFlows(flowDefs);
		if (opts.initial || !home) { fitView(); if (opts.initial) resetView(true); }
		compHighlight();
		fitShadow(L.bounds); shadowDirty = true;
		kick();
	}
	/** Guard sweep: a wide ring across the floor from the host (called by scene3d.js on each guard tick). */
	function sweep() { if (!L) return; const b = L.bounds, R = Math.hypot(Math.max(-b.x0, b.x1), b.z1 - L.host.z); ring(L.host.x, L.host.z, 1.5, R, 2600, "muted", FLOOR_FX, "sweep"); kick(); }

	// ---- Atlas phase 3 Task 8: quality, shadows, environment ------------------------------------------------------------------
	/** Frame the contact light's shadow camera and the catcher on the layout's footprint (with a margin), so the 2048 map covers exactly
	 *  the floor in use (60 guests included) and no texel is spent outside it. */
	function fitShadow(b) {
		if (!b) return;
		const pad = 3, cx = (b.x0 + b.x1) / 2, cz = (b.z0 + b.z1) / 2, hw = (b.x1 - b.x0) / 2 + pad, hd = (b.z1 - b.z0) / 2 + pad, r = Math.hypot(hw, hd);
		contact.target.position.set(cx, 0, cz); contact.target.updateMatrixWorld();
		contact.position.set(cx - 5, 30, cz + 6); // (a slight lean, as the key light's: the shadow peeks out a little to the front right)
		const c = contact.shadow.camera; c.left = -r; c.right = r; c.top = r; c.bottom = -r; c.near = 1; c.far = 64; c.updateProjectionMatrix();
		catcher.scale.set(2 * hw, 1, 2 * hd); catcher.position.set(cx, 0.042, cz);
	}
	/** Which meshes cast a contact shadow: the components' and the guests' opaque, drawn meshes (a transparent skin, the invisible pick
	 *  box, the selection and hover overlays, the Layers plates and the particles cast none). Read again before each shadow redraw,
	 *  because styleVm swaps materials (a dimmed shell, a ghost). */
	function markCasters() {
		for (const g of [G.comps, G.vms]) g.traverse((o) => {
			if (!o.isMesh) return;
			const m = o.material;
			o.castShadow = !Array.isArray(m) && Boolean(m) && m.visible !== false && !m.transparent && m.colorWrite !== false;
		});
	}
	/** Is any guest's own tween running (a glide, a grow-in, a fill easing, a sinking)? Asked once per frame, before the tweens step. */
	function floorTweens() { for (const r of vms.values()) if (r.from || r.growing || r.dying || Math.abs(r.fillNow - r.fillTarget) > 0.002) return true; return false; }
	/** The environment light, when the level wants it and it has been baked; and the tone mapping that goes with it. */
	function applyEnv() { scene.environment = Q.env && envTex ? envTex : null; scene.environmentIntensity = ENV_INTENSITY; applyTone(); }
	/** (fix round 1, review Minor 4) ACES only WITH the environment light: while the light is still loading, or its add-ons failed, the
	 *  scene draws with Low's tone mapping (none), never tone-mapped without the light it was chosen for. (A tone-mapping change
	 *  recompiles the shaders by itself: it is part of three.js's program key.) */
	function applyTone() { renderer.toneMapping = Q.toneMap === "aces" && scene.environment ? TONE.aces : TONE.none; }
	/** Apply a level (scene3d-quality.js QUALITY_LEVELS[...]: { env, toneMap, shadows, glass }). Shadows off DISPOSE the map. Every
	 *  material is marked for a rebuild (tone mapping and the shadow count are compiled into the shaders), and the frame log starts
	 *  again (a level change's recompile and first shadow pass are one-off costs, never "slow frames"). */
	function setQuality(spec) {
		Q = { env: Boolean(spec?.env), toneMap: spec?.toneMap === "aces" ? "aces" : "none", shadows: Boolean(spec?.shadows), glass: spec?.glass === "fake" ? "fake" : "phys", bloom: Boolean(spec?.bloom) };
		applyTone();
		setGlass(Q.glass);
		renderer.shadowMap.enabled = Q.shadows; contact.castShadow = Q.shadows; catcher.visible = Q.shadows;
		// (fix round 1, review Minor 2) VSM keeps TWO targets, the map and its blur pass (mapPass): LightShadow.dispose() frees both
		if (!Q.shadows) { contact.shadow.dispose(); contact.shadow.map = null; contact.shadow.mapPass = null; }
		applyEnv();
		syncBloom(); // (Task 9: built at a level with bloom once the kit is here; disposed at any other)
		scene.traverse((o) => { for (const m of [].concat(o.material ?? [])) m.needsUpdate = true; });
		shadowDirty = true; drawnSinceQ = 0; frameLog.length = 0; prevCb = null;
		kick();
	}
	/** Bake the environment light from three's RoomEnvironment class (scene3d-addons.js), once; then apply it if the level wants it. */
	function setEnvironment(RoomEnvironment) {
		if (!envTex && typeof RoomEnvironment === "function") {
			const pm = new THREE.PMREMGenerator(renderer), room = new RoomEnvironment();
			envTex = pm.fromScene(room, 0.04).texture;
			room.dispose?.(); pm.dispose();
		}
		applyEnv();
		drawnSinceQ = 0; frameLog.length = 0; prevCb = null; // (the bake is a one-off cost, and the next frame must not measure across it)
		kick();
	}

	// ---- Atlas phase 3 Task 9 (P3-5, design 6.1): selective bloom ----------------------------------------------------------------
	// The bloom's settings are the BUILDER's values (no spike figures exist): to be tuned at the final review. threshold 0: everything the
	// bloom layer holds glows (the layer itself is the selection); the targets are the canvas's CSS size at pixel ratio 1 (the blur needs no
	// more), half-float (EffectComposer's own default type, HalfFloatType).
	const BLOOM_STRENGTH = 0.55, BLOOM_RADIUS = 0.35, BLOOM_THRESHOLD = 0, BLOOM_PIXEL_RATIO = 1;
	const BLACK = new THREE.Color(0, 0, 0); // (the bloom pass's clear and its occluders: no light, so nothing but the layer glows)
	let bloomKit = null;   // { EffectComposer, RenderPass, UnrealBloomPass } from scene3d-addons.js, once loaded
	let bloom = null;      // the pipeline while the level wants bloom: { composer, pass, quad, quadScene, quadCam, darkCam, glowCam, dark }
	let bloomComposers = 0, bloomPasses = 0; // composers built and bloom passes drawn since the scene started (read by the dev test)
	let bloomOn = false;   // bloom in use this frame (High, the kit loaded, motion allowed)
	const fogSave = new THREE.Color();
	/** Build the pipeline (once per stay at High). */
	function buildBloom() {
		const { EffectComposer, RenderPass, UnrealBloomPass } = bloomKit;
		const w = Math.max(1, mount.clientWidth), h = Math.max(1, mount.clientHeight);
		const composer = new EffectComposer(renderer);
		composer.renderToScreen = false; // (the glow is added over the canvas by the quad below, never copied to the screen)
		composer.setPixelRatio(BLOOM_PIXEL_RATIO); composer.setSize(w, h);
		// RenderPass 1: everything NOT on the bloom layer, in one black material without fog (a fogged black would turn the canvas colour
		// and glow), cleared to black: the occluders. RenderPass 2: the bloom layer in its own materials, over it (no clear).
		const dark = new THREE.MeshBasicMaterial({ fog: false }); dark.color.copy(BLACK); dark.toneMapped = false;
		const darkCam = camera.clone(), glowCam = camera.clone();
		const occ = new RenderPass(scene, darkCam, dark, BLACK, 1);
		const glow = new RenderPass(scene, glowCam); glow.clear = false;
		const pass = new UnrealBloomPass(new THREE.Vector2(w, h), BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD);
		composer.addPass(occ); composer.addPass(glow); composer.addPass(pass);
		// The glow's quad: the bloom's own blur (the pass's first mip after its composite step: the glow alone, without the sharp objects,
		// which the canvas already shows), added over the canvas. A basic material: three converts its linear colour to the canvas's sRGB.
		// (Fix round 1, task-9-review Important 1) The blend is ONE, ONE on colour: a true add. three's AdditiveBlending on a material that
		// is not premultiplied is SRC_ALPHA, ONE, and the pass's composite writes alpha = max(r, g, b), so each pixel's glow was scaled by
		// its own peak and the halo's tail came out about ten times too weak. (premultipliedAlpha is NOT set: on a built-in material it
		// also multiplies the colour by alpha in the shader.) Alpha: ZERO, ONE keeps the canvas's own alpha.
		const qm = new THREE.MeshBasicMaterial({ map: pass.renderTargetsHorizontal[0].texture, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
			blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor, transparent: true, depthTest: false, depthWrite: false, fog: false });
		qm.toneMapped = false;
		const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), qm); quad.frustumCulled = false;
		// (Fix round 2, ruling T9-F2) The quad adds glow only where the stencil is not 1: the fault mask below marks the fault guests' own
		// visible pixels first, so no glow lands on a fault's block, whatever glows beside it.
		Object.assign(qm, { stencilWrite: true, stencilRef: 1, stencilFunc: THREE.NotEqualStencilFunc, stencilFail: THREE.KeepStencilOp, stencilZFail: THREE.KeepStencilOp, stencilZPass: THREE.KeepStencilOp });
		const quadScene = new THREE.Scene(); quadScene.add(quad);
		// The fault mask: per fault guest, its block (a box 4 % larger than the guest's own, so the edge lines are inside) and its markers,
		// drawn into the stencil only (no colour, no depth written), depth-tested against the scene just drawn, so only the pixels where the
		// fault is actually seen are marked (a nearer guest in front keeps its own glow).
		const maskMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: true, fog: false, stencilWrite: true, stencilRef: 1,
			stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp, stencilFail: THREE.KeepStencilOp, stencilZFail: THREE.KeepStencilOp });
		const maskScene = new THREE.Scene(); maskScene.matrixWorldAutoUpdate = false;
		bloom = { composer, pass, quad, quadScene, quadCam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), darkCam, glowCam, dark, maskMat, maskScene, maskPool: [] };
		bloomComposers++;
	}
	function disposeBloom() {
		if (!bloom) return;
		bloom.composer.dispose(); bloom.pass.dispose(); bloom.dark.dispose(); bloom.quad.geometry.dispose(); bloom.quad.material.dispose(); bloom.maskMat.dispose();
		bloom = null;
	}
	/** Build or dispose the pipeline as the level in force wants it (called by setQuality and setBloomKit). */
	function syncBloom() { if (Q.bloom && bloomKit && !bloom) buildBloom(); else if (!Q.bloom) disposeBloom(); }
	/** The add-on classes (scene3d.js, after loadAddons): kept for a later return to High; the composer is built only if the level wants it. */
	function setBloomKit(kit) {
		if (!kit || typeof kit.EffectComposer !== "function" || typeof kit.RenderPass !== "function" || typeof kit.UnrealBloomPass !== "function") return;
		bloomKit = { EffectComposer: kit.EffectComposer, RenderPass: kit.RenderPass, UnrealBloomPass: kit.UnrealBloomPass };
		syncBloom(); kick();
	}
	/** Put the ring and the particles on (or off) the bloom layer for this frame: on only while bloom is in use, the ring never for a fault
	 *  guest (the fault's own particles are already in the plain buffers). An object on the layer is ONLY on it (the occluder pass, which
	 *  sees layer 0, then leaves it out); off it, it is only on layer 0. The main camera sees both, so the scene looks the same either way. */
	function syncBloomLayers() {
		bloomOn = Boolean(Q.bloom && bloom && !hooks.reducedMotion());
		const sel = selKey?.startsWith("vm:") ? selKey.slice(3) : null;
		selRing.layers.set(bloomOn && !(sel && isFaultVm(sel)) ? BLOOM_LAYER : 0);
		points.layers.set(bloomOn ? BLOOM_LAYER : 0);
	}
	const MASK_BOX = new THREE.BoxGeometry(1.04, 1.04, 1.04).translate(0, 0.5, 0); // (the block's box, 4 % larger about its centre)
	/** (Fix round 2, ruling T9-F2) Mark every fault guest's seen pixels in the stencil: its block and its markers, placed as drawn. Proxies
	 *  in their own scene (pooled, never in the main scene), their world matrices copied from the guest's own meshes. */
	function maskFaults(b) {
		let n = 0;
		const put = (geo, mw) => {
			let m = b.maskPool[n];
			if (!m) { m = new THREE.Mesh(geo, b.maskMat); m.matrixAutoUpdate = false; m.frustumCulled = false; b.maskPool.push(m); b.maskScene.add(m); }
			m.geometry = geo; m.matrixWorld.copy(mw); m.visible = true; n++;
		};
		for (const [k, r] of vms) {
			if (r.dying || !isFaultVm(k)) continue;
			r.g.updateMatrixWorld(true);
			put(MASK_BOX, r.hit.matrixWorld);
			r.marker.traverse((o) => { if (o.isMesh && o.visible) put(o.geometry, o.matrixWorld); });
		}
		for (let i = n; i < b.maskPool.length; i++) b.maskPool[i].visible = false;
		lastMasked = n;
		if (n) renderer.render(b.maskScene, camera);
	}
	let lastMasked = 0; // (fix round 2) proxies drawn into the last frame's fault mask (read by the dev test)
	/** After the scene is drawn: the bloom of the layer, added over the canvas. Skipped when nothing on the layer is drawn. */
	function drawBloom() {
		if (!bloomOn) return;
		const ringLit = ringFx.visible && selRing.layers.isEnabled(BLOOM_LAYER), partsLit = pGeo.drawRange.count > 0 && points.layers.isEnabled(BLOOM_LAYER);
		if (!ringLit && !partsLit) return;
		const b = bloom;
		b.darkCam.copy(camera); b.darkCam.layers.set(0);
		b.glowCam.copy(camera); b.glowCam.layers.set(BLOOM_LAYER);
		// the shadow map is frozen during the bloom pass (the scene's own render has just drawn it, if it was due)
		renderer.shadowMap.needsUpdate = false;
		// fog fades into black here (a fogged particle fades out of the glow as it fades out of the scene, never into the canvas colour)
		fogSave.copy(scene.fog.color); scene.fog.color.copy(BLACK);
		b.composer.render();
		scene.fog.color.copy(fogSave);
		const ac = renderer.autoClear; renderer.autoClear = false;
		renderer.setRenderTarget(null);
		// (fix round 2) the fault mask into the stencil (cleared with the scene's own render this frame), then the glow where it is not set
		maskFaults(b);
		renderer.render(b.quadScene, b.quadCam);
		renderer.autoClear = ac;
		bloomPasses++;
	}

	// ---- loop ------------------------------------------------------------------------------------------------------------
	let drawnTotal = 0; // (Atlas phase 3 Task 4: every frame drawn since start; the dev test proves a window drew none)
	let running = false, raf = 0, last = 0, lastDraw = 0, dirty = true, frameMs = 0, frames = 0, fpsT0 = 0, fps = 0;
	// (Atlas phase 3 Task 8) The frame log: each DRAWN frame's time and when it was drawn, oldest first (the last FRAME_LOG). A frame's
	// time is its script work (stepping, render submission, the overlay) or, when the animation frame just before it drew too, the time
	// between the two (so the GPU's cost shows when it holds frames back); never the gap after an idle, because the loop forgets the
	// last callback when it stops. Injected times (the dev test) REPLACE the measured time of the next drawn frames, one each.
	// A frame in which three.js compiled a shader program (a level change, the first shadow pass, a new kind of material) is NOT
	// recorded: a one-off cost, never "slow frames" (a single 800 ms compile among 59 smooth frames would lift their mean over 22 ms),
	// and the frame after it does not measure the interval across it. A hold (the dev test) replaces every drawn frame's time until
	// released; queued injections come first.
	const FRAME_LOG = 120, frameLog = [], injected = [];
	let held = null;
	let prevCb = null; // the previous animation-frame callback of a running loop: { now, drew }
	function kick() { dirty = true; if (running && !raf) raf = requestAnimationFrame(frame); }
	function frame(now) {
		raf = 0;
		if (!running) return;
		const cb = prevCb; prevCb = { now, drew: false };
		const dt = Math.min(0.1, (now - (last || now)) / 1000); last = now;
		const t0 = performance.now();
		let moving = stepCamera(dt);
		// (Task 8) a guest's own tween runs this frame (read BEFORE the tweens step, so the frame that ends one still counts): the shadow
		// map is redrawn. Only guests and components cast, and the components never tween; the camera, the rings and the lanes' tweens
		// (fx) move no caster, so they never redraw it.
		if (floorTweens()) shadowDirty = true;
		// (Atlas phase 3 Task 10) a pulled lane's rise or fall: its tray and the guests standing on it move, so the shadow map is redrawn
		if (stepLifts(now)) { moving = true; shadowDirty = true; }
		// Tweens: VM glides, grow-ins, deaths; fx.
		for (const [k, r] of vms) {
			if (r.from) { const q = ease((now - r.t0) / 800); r.g.position.lerpVectors(r.from, new V3(r.p.x, 0, r.p.z), q); if (q >= 1) r.from = null; moving = true; }
			r.g.position.y = liftOfVm(r.p); // (Atlas phase 3 Task 10: a guest standing on a pulled tray rides its lift; every other guest stays at 0)
			if (r.growing) { const q = ease((now - r.growing) / 900); r.g.scale.y = Math.max(0.001, q); if (q >= 1) r.growing = 0; moving = true; }
			// (Atlas phase 3 Task 2: a new reading eases the fill to its height, about 320 ms; reduced motion puts it there at once)
			if (Math.abs(r.fillNow - r.fillTarget) > 0.002) { placeVmParts(r, hooks.reducedMotion() ? r.fillTarget : r.fillNow + (r.fillTarget - r.fillNow) * (1 - Math.exp(-dt * 9))); moving = true; }
			else if (r.fillNow !== r.fillTarget) placeVmParts(r, r.fillTarget);
			if (r.dying) { r.dying = Math.min(1, (now - r.dieT0) / 1100); r.line.transparent = true; r.line.opacity = 1 - r.dying; r.g.scale.y = Math.max(0.001, 1 - ease(r.dying)); moving = true;
				if (r.dying >= 1) { G.vms.remove(r.g); disposeTree(r.g); r.line.dispose(); r.dash.dispose(); vms.delete(k); looks.delete(`vm:${k}`); } }
		}
		for (let i = fx.length - 1; i >= 0; i--) { const e = fx[i], k = Math.min(1, (now - e.t0) / e.dur); e.update(k); if (k >= 1) { e.done(); fx.splice(i, 1); } }
		if (fx.length) moving = true;
		const nParts = stepParticles(dt);
		// Hover picking once per frame at most.
		if (hoverAt && !drag) { const k = pickAt(hoverAt.x, hoverAt.y); if (k !== ptrKey || k !== hoverKey) { ptrKey = k; setHover(k); hooks.onHover(k, hoverAt); } }
		// (Atlas phase 3 Task 4) the hover outline and the selection ring follow their blocks; a fade or the ring's settle keeps the loop on
		if (stepOverlays(now, dt)) moving = true;
		if (stepLayers(now)) moving = true; // (Atlas phase 3 Task 7: the plates' 620 ms separation, and only that, keeps the loop on)
		// Draw: always when dirty, moving or interacting; about 30 fps while particles fly; otherwise NOTHING (true idle).
		const interacting = now - lastInteract < 1500 || drag;
		const animate = nParts > 0 || flowing || moving || interacting || fx.length;
		if (dirty || moving || interacting || (animate && now - lastDraw >= 32)) {
			if (Q.shadows && shadowDirty) { markCasters(); renderer.shadowMap.needsUpdate = true; shadowDirty = false; shadowDraws++; }
			const progs0 = renderer.info.programs?.length ?? 0;
			syncBloomLayers(); renderer.info.reset();
			// (Task 9) the bloom right after the scene: inside the compile bracket, so a frame that compiled its shaders is not recorded
			applyCamera(); renderer.render(scene, camera); drawBloom(); lastDraw = now; dirty = false; drawnTotal++; drawnSinceQ++; locDrawn = locFx.visible;
			hooks.onFrame(api);
			frames++; if (now - fpsT0 > 1000) { fps = (frames * 1000) / (now - fpsT0); frames = 0; fpsT0 = now; }
			// (Task 8) record the drawn frame, then let scene3d.js judge the quality
			if ((renderer.info.programs?.length ?? 0) === progs0) {
				const work = performance.now() - t0;
				const ms = injected.length ? injected.shift() : held !== null ? held : cb?.drew ? Math.max(work, now - cb.now) : work;
				frameLog.push({ ms, at: now }); if (frameLog.length > FRAME_LOG) frameLog.shift();
				prevCb.drew = true;
				hooks.onFrameTimed?.(frameLog);
			}
		}
		frameMs = frameMs * 0.9 + (performance.now() - t0) * 0.1;
		// Keep looping only while something can change on screen: the camera or a tween moves, the owner interacts, a ring
		// spreads, or a MEASURED flow has particles in flight. Otherwise the loop ends; kick() (input, data, resize) restarts it.
		// (Task 8) ONE chain: a kick() made inside this frame (the quality step's level change, an in-frame hover change) has already
		// asked for the next frame (raf was cleared at the top); asking again here would start a second requestAnimationFrame chain that
		// draws twice per display frame.
		if (hooks.reducedMotion() ? moving || interacting : animate) { if (!raf) raf = requestAnimationFrame(frame); }
		else if (!raf) prevCb = null; // the loop rests: the next frame starts a new run, its time never the gap
	}
	function start() { if (running) return; running = true; last = 0; fpsT0 = performance.now(); frames = 0; prevCb = null; kick(); }
	function stop() { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; prevCb = null; }
	const ro = new ResizeObserver(() => {
		const w = mount.clientWidth, h = mount.clientHeight;
		if (!w || !h) return;
		renderer.setSize(w, h, false); canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
		camera.aspect = w / h; camera.updateProjectionMatrix();
		if (bloom) bloom.composer.setSize(w, h); // (Task 9: the bloom's targets follow the canvas; the composer resizes its passes)
		// (Atlas phase 3 Task 4) a new size re-frames home; the preset in force (if any) is re-applied at once on the new framing, so a
		// resize (the band growing to full height, a dock opening) never turns Front or Top into Angle, nor moves a camera the owner placed
		if (L) { fitView(); if (presetNow && !camTween) setPreset(presetNow, 0, true); else if (camTween) camTween.to = presetPose(presetNow) ?? camTween.to; }
		kick();
	});
	ro.observe(mount);

	// ---- projection for the DOM overlay ------------------------------------------------------------------------------------
	const pv = new V3();
	/** Screen position (CSS pixels within the mount) of a component's label anchor, or null if behind the camera. */
	function project(k) {
		const o = objects.get(k); if (!o) return null;
		if (o.mid) pv.copy(o.mid()); else if (o.anchor) pv.copy(o.anchor()); else { o.group.getWorldPosition(pv); pv.y += o.labelY; }
		pv.project(camera);
		if (pv.z > 1) return null;
		return { x: (pv.x * 0.5 + 0.5) * mount.clientWidth, y: (-pv.y * 0.5 + 0.5) * mount.clientHeight, z: pv.z };
	}
	/** A guest's block on screen (Atlas phase 3 Task 2): the bounding rectangle of its projected box (CSS pixels within the mount) and
	 *  its centre, or null when it is not drawn or any corner is behind the camera. The label column treats other guests' blocks as
	 *  obstacles (scene3d-look.js placeLabels), and the dev tests aim pointer events at the centre. */
	function blockRect(k) {
		const r = k?.startsWith("vm:") ? vms.get(k.slice(3)) : null;
		if (!r || r.dying) return null;
		let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
		const W = mount.clientWidth, Hh = mount.clientHeight, gp = r.g.position;
		for (const dx of [-r.w / 2, r.w / 2]) for (const y of [0, BLOCK.h]) for (const dz of [-r.d / 2, r.d / 2]) {
			pv.set(gp.x + dx, y + gp.y, gp.z + dz).project(camera);
			if (pv.z > 1) return null;
			const sx = (pv.x * 0.5 + 0.5) * W, sy = (-pv.y * 0.5 + 0.5) * Hh;
			x0 = Math.min(x0, sx); x1 = Math.max(x1, sx); y0 = Math.min(y0, sy); y1 = Math.max(y1, sy);
		}
		pv.set(gp.x, BLOCK.h / 2 + gp.y, gp.z).project(camera);
		return { x0, y0, x1, y1, cx: (pv.x * 0.5 + 0.5) * W, cy: (-pv.y * 0.5 + 0.5) * Hh };
	}
	/** (Atlas phase 3 Task 9 fix round 2, for the dev test) A guest's block as its eight projected corners (CSS pixels within the mount),
	 *  or null when it is not drawn or any corner is behind the camera: their convex hull is the block's exact silhouette. Read only. */
	function blockCorners(k) {
		const r = k?.startsWith("vm:") ? vms.get(k.slice(3)) : null;
		if (!r || r.dying) return null;
		const out = [], W = mount.clientWidth, Hh = mount.clientHeight, gp = r.g.position;
		for (const dx of [-r.w / 2, r.w / 2]) for (const y of [0, BLOCK.h]) for (const dz of [-r.d / 2, r.d / 2]) {
			pv.set(gp.x + dx, y + gp.y, gp.z + dz).project(camera);
			if (pv.z > 1) return null;
			out.push({ x: Math.round(((pv.x * 0.5 + 0.5) * W) * 10) / 10, y: Math.round(((-pv.y * 0.5 + 0.5) * Hh) * 10) / 10 });
		}
		return out;
	}
	/** Pixels per scene unit at the orbit target: drives the labels' level of detail. */
	const ppu = () => mount.clientHeight / (2 * Math.tan((camera.fov * Math.PI) / 360) * cam.radius);

	function setPalette(p) {
		for (const [k, v] of Object.entries(p)) { pal[k] = { c: new THREE.Color().setStyle(v.css), a: v.a }; }
		renderer.setClearColor(col("canvas"), 1);
		scene.fog.color.copy(col("canvas"));
		hemi.color.copy(col("sky")); hemi.groundColor.copy(col("canvas"));
		for (const [role, set] of roleMats) for (const e of set) paint(e.mat, role, e.kind, e.alphaMul);
		pMat.blending = p.dark ? THREE.AdditiveBlending : THREE.NormalBlending; pMat.needsUpdate = true;
		for (const r of vms.values()) if (r.st) styleVm(r);
		for (const f of flows.values()) restyle(f.def.key);
		kick();
	}

	/** (Task 9 fix round 1) A material's blend in words, for the dev test: "custom" with its factors, else the preset's name. */
	function blendWords(m) {
		const F = new Map([[THREE.OneFactor, "one"], [THREE.ZeroFactor, "zero"], [THREE.SrcAlphaFactor, "src-alpha"], [THREE.OneMinusSrcAlphaFactor, "one-minus-src-alpha"]]);
		const P = new Map([[THREE.AdditiveBlending, "additive"], [THREE.NormalBlending, "normal"], [THREE.CustomBlending, "custom"], [THREE.NoBlending, "none"]]);
		return { blending: P.get(m.blending) ?? String(m.blending), src: m.blending === THREE.CustomBlending ? F.get(m.blendSrc) ?? String(m.blendSrc) : null, dst: m.blending === THREE.CustomBlending ? F.get(m.blendDst) ?? String(m.blendDst) : null };
	}
	/** (Task 9) The bloom as built, for the dev test (read only). */
	function bloomLook() {
		const layer = [], vmKeys = new Set();
		scene.traverse((o) => { if (o !== scene && o.layers.isEnabled(BLOOM_LAYER)) layer.push({ name: o.name || o.type, type: o.type }); });
		for (const [k, r] of vms) r.g.traverse((o) => { if (o.layers.isEnabled(BLOOM_LAYER)) vmKeys.add(`vm:${k}`); });
		return { composer: Boolean(bloom), composers: bloomComposers, passes: bloomPasses, active: bloomOn, layer, vms: [...vmKeys], ring: selRing.layers.isEnabled(BLOOM_LAYER),
			parts: { bloom: points.layers.isEnabled(BLOOM_LAYER) ? pGeo.drawRange.count : 0, plain: qGeo.drawRange.count, trail: tGeo.drawRange.count /* (final fix wave item 13: trail points, never on the bloom layer) */ },
			// (fix round 1) the glow quad's blend as built: { blending, src, dst } in words (null with no composer)
			blend: bloom ? blendWords(bloom.quad.material) : null,
			// (final fix wave item 16, read only) the flow particles' blend: additive in a dark theme, normal in a light one (setPalette)
			particleBlend: blendWords(pMat).blending,
			masked: lastMasked }; // (fix round 2) fault-mask proxies in the last bloomed frame
	}
	const api = {
		setModel, setPalette, setHover, setSelected, sweep, start, stop, resetView, orbit, zoom, pan, project, ppu, kick, blockRect, setGlass, setPreset,
		setDim, locate, // (Atlas phase 3 Task 5)
		// (Atlas phase 3 Task 7) the Layers plates: open / refresh / close, shown or standing aside for the table, their faces on screen,
		// and a read-only record for the dev test (the separation's progress, plays and last duration; whether they are drawn)
		setLayers, setLayersShown, plateRects,
		// (Atlas phase 3 Task 8) the quality level, the environment light, the frame log (read only; reset; dev-test injection) and the
		// renderer as configured (read only, for the dev test)
		setQuality, setEnvironment,
		setBloomKit, // (Atlas phase 3 Task 9)
		blockCorners, // (Task 9 fix round 2: read only, for the dev test)
		setPull, pullLook, // (Atlas phase 3 Task 10: pull a lane forward; its record, read only)
		trailLook: () => ({ heads: headN, trail: trailN, alive: aliveN, cap: partsCap, flows: trailRec.map((x) => ({ ...x })) }), // (Task 10: the last step's heads and trails, read only; item 13: the live particles and the cap)
		// (final fix wave item 13, test seam) the drawn-point cap for the dev test (null or 0: back to MAX_PARTS)
		partsCap: (k) => { partsCap = Number.isFinite(k) && k > 0 ? Math.min(MAX_PARTS, Math.floor(k)) : MAX_PARTS; return partsCap; },
		frameLog: () => frameLog,
		resetFrames: () => { frameLog.length = 0; },
		injectFrames: (list) => { for (const v of Array.isArray(list) ? list : []) if (Number.isFinite(v) && v >= 0) injected.push(v); kick(); },
		injectLeft: () => injected.length,
		holdFrames: (ms) => { held = Number.isFinite(ms) && ms >= 0 ? ms : null; },
		qualityLook: () => ({ toneMapping: renderer.toneMapping === THREE.ACESFilmicToneMapping ? "aces" : renderer.toneMapping === THREE.NoToneMapping ? "none" : String(renderer.toneMapping),
			envSet: scene.environment !== null, envIntensity: scene.environmentIntensity, glass: glassKind, drawnSince: drawnSinceQ,
			// (Task 8 fix round 1) the draw order of the shadow catcher against every floor overlay in G.fx (the pulse rings and the guard
			// sweep: RING meshes; the selection pool and ring; the locate ring; the hover brackets), read only
			// (final fix wave item 4) and each overlay's WORLD height (wy), its kind (userData.fx, where set: pulse, sweep, pool, ring,
			// locate) and the world height of the top of the tray bed under it (under; null off every tray)
			floorOrder: (() => { const overlays = []; let rings = 0, wp = new V3(); G.fx.traverse((o) => { if (o.isMesh || o.isLineSegments) { o.getWorldPosition(wp);
				const t = (L?.trays ?? []).find((q) => wp.x >= q.x0 && wp.x <= q.x1 && wp.z >= q.z0 && wp.z <= q.z1), lr = t ? lanes.get(t.key) : null;
				overlays.push({ order: o.renderOrder, y: Math.round(o.position.y * 1000) / 1000, wy: Math.round(wp.y * 1000) / 1000, kind: o.userData.fx ?? (o.geometry === RING ? "ring-mesh" : null), visible: o.visible && (o.parent?.visible ?? true), under: lr ? Math.round((lr.group.position.y + 0.04) * 1000) / 1000 : null }); if (o.geometry === RING) rings++; } });
				return { catcher: catcher.renderOrder, catcherVisible: catcher.visible, rings, overlays }; })(),
			shadows: { enabled: renderer.shadowMap.enabled, cast: contact.castShadow, map: Boolean(contact.shadow.map), mapPass: Boolean(contact.shadow.mapPass), catcher: catcher.visible, redraws: shadowDraws,
				casters: Q.shadows ? [G.comps, G.vms].reduce((n, g) => { g.traverse((o) => { if (o.castShadow) n++; }); return n; }, 0) : 0 },
			// (Task 9) the bloom as built: the composer now, composers built and passes drawn so far, whether it is in use, every object on the
			// bloom layer (a traverse of the whole scene), the guests with any object on it (always none), the ring on it, the particles drawn
			// last frame on it and off it (a fault's flows)
			bloom: bloomLook() }),
		pickKey: (cx, cy) => pickAt(cx, cy), // (read only: what a click at these page coordinates would pick, for the dev test)
		layersLook: () => ({ open: Boolean(lay), shown: Boolean(lay) && layShown && layersG.visible, k: lay ? Math.round(lay.k * 1000) / 1000 : null, animating: Boolean(lay?.anim), plays: layPlays, lastMs: layLastMs, keys: lay ? lay.plates.map((p) => p.key) : [] }),
		locateLook: () => ({ key: locKey, plays: locPlays, playing: Boolean(locAnim), drawnVisible: locDrawn }),
		// (Atlas phase 3 Task 7 fix round 1, M5: a separation of the Layers plates still running jumps to its final state too)
		reducedChanged() { syncArrows(); if (hooks.reducedMotion()) { for (const e of fx) e.done(); fx.length = 0; finishLayers(); } kick(); },
		look: (k) => looks.get(k) ?? null, // (Atlas Task 21)
		// (Atlas phase 3 Task 4: read-only views for the dev test and the toolbar) the camera's pose and its world matrix as last drawn (16
		// numbers, rounded), the preset in force (null after a hand move) and the last preset's record, the guests' hover outline as built,
		// the selection ring (plays = animated settles so far) and a block's pose (its y and vertical scale: hover never lifts it)
		cameraPose: () => ({ theta: cam.theta, phi: cam.phi, radius: cam.radius, target: cam.target.toArray(), matrix: camera.matrixWorld.elements.map((v) => Math.round(v * 1e5) / 1e5) }),
		presetNow: () => presetNow,
		drawn: () => drawnTotal,
		presetInfo: () => (presetLast ? { ...presetLast } : null),
		hoverLook: () => ({ key: hoverKey?.startsWith("vm:") ? hoverKey : null, outline: hovFx.visible && Boolean(hoverKey?.startsWith("vm:")), geometry: hovEdges.geometry.type, opacity: Math.round(hovBracketMat.opacity * 1000) / 1000 }),
		ringLook: () => ({ key: selKey?.startsWith("vm:") ? selKey : null, visible: ringFx.visible, plays: ringPlays, animating: Boolean(ringAnim), scale: ringScale, opacity: ringOpacity }),
		blockPose: (k) => { const r = k?.startsWith("vm:") ? vms.get(k.slice(3)) : null; return r ? { y: r.g.position.y, sy: r.g.scale.y } : null; },
		stats: () => ({ fps: Math.round(fps * 10) / 10, frameMs: Math.round(frameMs * 100) / 100, particles: headN, trails: trailN, aged: agedN, vms: vms.size, flows: flows.size, calls: renderer.info.render.calls, triangles: renderer.info.render.triangles }),
		renderer: () => renderer.getContext().getParameter(renderer.getContext().getExtension("WEBGL_debug_renderer_info")?.UNMASKED_RENDERER_WEBGL ?? renderer.getContext().RENDERER),
		get running() { return running; },
		keys: () => [...objects.keys()],
	};
	return api;
}
