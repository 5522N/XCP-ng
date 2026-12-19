// scene3d-addons.js: the three.js add-ons of the Environment map (Atlas phase 3, design P3-6), loaded LAZILY.
//
// Nothing here runs at page load: the add-ons are fetched only when loadAddons() is first called, which the map does only when it
// is first drawn (never on another view, never with the scene band collapsed). They live in the versioned folder
// web/vendor/r185a/ (written by web-dev/vendor-addons.mjs from the same three@0.185.1 tarball as the core), where every import of
// 'three' already names the folder's own three.module.min.js, so the add-ons and the scene share ONE THREE instance (the
// instanceof checks inside three.js need that). The agent serves exactly those 11 file names (ui.ts STATIC); no import map, no CSP
// change.
//
// The single-file mock-up (web-dev/build-mockup.mjs) has no files to import: it defines globalThis.__vmhLoadAddons, which turns
// its inlined copies into blob: module URLs whose 'three' import is the very blob URL its __vmhLoadThree imported. A --folder
// mock-up copies the tree and imports it as the console does.

/** What the map uses, by export name, and the file under <dir>/addons/ that exports it. Their own imports (Pass, ShaderPass,
 *  MaskPass, CopyShader, LuminosityHighPassShader) follow by relative path inside the folder. */
const ENTRIES = [["RoomEnvironment", "environments/RoomEnvironment.js"], ["EffectComposer", "postprocessing/EffectComposer.js"],
	["RenderPass", "postprocessing/RenderPass.js"], ["UnrealBloomPass", "postprocessing/UnrealBloomPass.js"]];
/** One load per folder; a failed load is forgotten, so the map's "try again" really tries again. */
const loads = new Map();

/** Loads the add-ons from the vendored folder `dir` (scene3d.js's THREE_DIR, e.g. "vendor/r185a").
 *  @param {string} dir  a versioned vendor folder, relative to web/ ("vendor/r<digits>[letter]"); anything else is refused
 *  @returns {Promise<{ RoomEnvironment: Function, EffectComposer: Function, RenderPass: Function, UnrealBloomPass: Function }>}
 *  (frozen). Rejects when a file cannot be loaded or lacks its export. In the single-file mock-up `dir` only keys the cache:
 *  the inlined copies are the builder's THREE_DIR, the same folder. */
export async function loadAddons(dir) {
	if (typeof dir !== "string" || !/^vendor\/r\d{1,4}[a-z]?$/.test(dir)) throw new Error(`loadAddons: not a versioned vendor folder: ${String(dir).slice(0, 40)}`);
	if (!loads.has(dir)) {
		const files = ENTRIES.map(([, f]) => f);
		const p = (async () => {
			// (import() stays mid-line: the mock-up's module transform refuses a line that starts with import or export)
			const mods = globalThis.__vmhLoadAddons ? await globalThis.__vmhLoadAddons(files) : await Promise.all(files.map((f) => import(`./${dir}/addons/${f}`)));
			const out = {};
			ENTRIES.forEach(([name, f], i) => {
				if (typeof mods[i]?.[name] !== "function") throw new Error(`loadAddons: ${f} does not export ${name}`);
				out[name] = mods[i][name];
			});
			return Object.freeze(out);
		})();
		p.catch(() => { if (loads.get(dir) === p) loads.delete(dir); });
		loads.set(dir, p);
	}
	return loads.get(dir);
}
