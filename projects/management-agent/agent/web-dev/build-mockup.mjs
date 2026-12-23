// build-mockup.mjs: DEV ONLY. Writes ONE self-contained HTML file of the console running on fixtures, for the owner to
// click through before the phase 9 console is deployed.
//
//   node projects/management-agent/agent/web-dev/build-mockup.mjs [output.html]     (default: <tmpdir>/ui-mockup.html)
//   node projects/management-agent/agent/web-dev/build-mockup.mjs --folder <dir>     (3D tab: <dir>/index.html + <dir>/vendor/)
//
// The 3D tab needs three.js (web/vendor, two ES modules) and, since Atlas phase 3 Task 1, the add-ons of the same release
// (web/vendor/r185a/addons/, nine ES modules). In the single file they are inlined as strings and imported through blob: URLs;
// a host that blocks blob: module imports (a sandboxed artifact) needs the FOLDER variant instead: the same page, with no
// loader, so scene3d.js does its plain relative import("./vendor/r185a/three.module.min.js"), scene3d-addons.js imports
// ./vendor/r185a/addons/…, and the versioned folder's .js tree is copied next to it.
//
// What it does: reads web/index.html, inlines the Intersect CSS (fonts, tokens, bundle), atlas.css, app.css, shell.css and scene3d.css (fonts embedded as data: URLs, so the file
// needs no network), and replaces the module <script> with ONE inline module that holds every console module plus
// web-dev/fixtures.js and web-dev/mock-shim.js. Each module is wrapped in its own function scope; `import { a, b as c }
// from "./x.js"` becomes `const { a, b: c } = __m["x"]`, and `export` declarations are collected into the module's
// returned object. The modules are listed in dependency order below (mock-shim right after core, so the fixture
// transport is installed before any other module runs). The real console is untouched: it still loads app.js as ES
// modules from the agent, under its Content-Security-Policy.
//
// Limits: the tiny module transform handles only the import/export forms this codebase uses (named imports from
// relative "./x.js" paths; `export` before function/const/let/class). It refuses anything else rather than guess.

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const DEV = dirname(fileURLToPath(import.meta.url));
const WEB = join(DEV, "../web");
const FOLDER = process.argv[2] === "--folder" ? process.argv[3] : null;
if (process.argv[2] === "--folder" && !FOLDER) throw new Error("--folder needs a directory");
const OUT = FOLDER ? join(FOLDER, "index.html") : process.argv[2] ?? join(tmpdir(), "ui-mockup.html"); // pass a path to write elsewhere
// Atlas wave A integration: highlight (Task 12, imports nothing), richtext (Task 12, imports core and highlight) and
// chartblock (Task 14, imports core and metrics) are bundled in the plan's order. Nothing imports them yet: Tasks 9/13
// wire them into chat.js and app.js; until then they are in the bundle so the transform checks their imports.
// Final review D6 (SEC-3): richtext moved up to right after highlight, because reviews (and activity) import its plainLine.
// Atlas Task 2: dock (imports core only) replaces layout, at the plan's final position right after model, so inspector.js
// (setDockLabel) and app.js can import it.
// Atlas Task 3: shell (the header's views, menus and keys; imports dock, fleet, inspector, netmap, scene3d, panels, digest, audit
// and memory) right before app, which imports it.
// Atlas Task 4: poll (the one scheduler; imports core) right after model, so approvals, bios, inspector and scene3d can register
// jobs; runtime (the header's chips and evidence; imports core, model, poll, approvals and panels) right after panels.
// Atlas Task 5: reviews (the reviews tray; imports core and approvals) right after approvals, so scene3d and app can import it.
// Atlas Task 9: chat-logic (the transcript's pure rules and the stream's subscriber registry; imports nothing) right after dock, at
// the plan's position (before activity and composer, Tasks 10 and 11, which subscribe through it); chat (the Agent pane: switcher,
// stream, transcript; imports core, dock, poll, approvals, reviews, runtime and chat-logic) after scene3d, before palette and app.
// Atlas Task 10: activity (the activity strip; imports core, chat-logic, approvals, reviews, runtime and richtext) after scene3d,
// before chat (which imports it).
// Atlas Task 11: drafts (the composer's drafts store and the send's pure rules; imports nothing) right after dock; composer (the
// composer, drafts and sends; imports core, dock, chat-logic, chat and drafts) after chat (ruling T9-c), before palette, shell (which
// imports its clearDrafts for Sign out) and app.
// Atlas Task 15: richtext-fixtures and chart-fixtures (Tasks 12 and 14's fixture texts; they import nothing) before mock-api, which
// serves them as the "rich", "charts" and "charts-seven" conversations.
// Atlas phase 3 Task 1: scene3d-addons (the lazy add-on loader; imports nothing) right before scene3d, which will import it.
// Atlas phase 3 Task 2: scene3d-look (the blocks' state composition and label rules; imports nothing) before scene3d-gfx and scene3d.
// Atlas phase 3 Task 5: scene3d-focus (the focus modes and the urgent disclosure; imports model and scene3d-look) after scene3d-look,
// before scene3d (and shell, which reads it through scene3d).
// Atlas phase 3 Task 6: scene3d-layers-data (Layers' data: the time grid, series states, bound requests; imports nothing) before
// scene3d, which reads through it.
// Atlas phase 3 Task 7: scene3d-layers (the Layers plates' words, traces, panel and table; imports scene3d-look and
// scene3d-layers-data) right after scene3d-layers-data, before scene3d.
// Atlas phase 3 Task 8: scene3d-quality (the quality levels and the step-down rule; imports nothing) before scene3d-gfx and scene3d,
// which both import it.
// Atlas phase 3 Task 3: scene3d-host (the tower host's model, plate words and geometry builder; imports nothing) before
// scene3d-layout (which takes the tower's size from it), scene3d-gfx and scene3d.
// Atlas Task 19: authority (the one model of the ops lock and the plans waiting; imports nothing) right after core, before
// approvals, reviews, runtime, activity and scene3d, which read it.
// Atlas phase 3 final fix wave: scene3d-look (imports nothing) before fleet, inspector and netmap, which take its words for what was not read.
const ORDER = [["core", WEB], ["authority", WEB], ["fixtures", DEV], ["richtext-fixtures", DEV], ["chart-fixtures", DEV], ["mock-api", DEV], ["mock-sim", DEV], ["mock-shim", DEV], ["model", WEB], ["poll", WEB], ["dock", WEB], ["drafts", WEB], ["chat-logic", WEB], ["highlight", WEB], ["richtext", WEB], ["approvals", WEB], ["reviews", WEB], ["metrics", WEB], ["chartblock", WEB], ["bios", WEB], ["digest", WEB], ["audit", WEB], ["memory", WEB], ["timeline", WEB], ["explain", WEB], ["panels", WEB], ["runtime", WEB], ["scene3d-look", WEB], ["fleet", WEB], ["inspector", WEB], ["netmap", WEB], ["scene3d-host", WEB], ["scene3d-layout", WEB], ["scene3d-focus", WEB], ["scene3d-layers-data", WEB], ["scene3d-layers", WEB], ["scene3d-quality", WEB], ["scene3d-gfx", WEB], ["scene3d-addons", WEB], ["scene3d", WEB], ["activity", WEB], ["chat", WEB], ["composer", WEB], ["palette", WEB], ["shell", WEB], ["app", WEB]];

// Export names per module, filled as modules are transformed in ORDER: an import of a name the module does not export
// is refused here (in the bundle it would silently be undefined; in the served console it is a SyntaxError that stops
// the whole page).
const EXPORTS = new Map();
function transform(name, src) {
	const exportsList = [];
	let out = src.replace(/^import\s*\{([^}]*)\}\s*from\s*"\.\/([a-z0-9-]+)\.js";\s*$/gm, (_m, names, mod) => {
		if (!EXPORTS.has(mod)) throw new Error(`${name}: imports ${mod}, which is unknown or comes later in ORDER`);
		for (const n of names.split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean)) if (!EXPORTS.get(mod).includes(n)) throw new Error(`${name}: imports ${n} from ${mod}, which does not export it`);
		return `const {${names.replace(/\s+as\s+/g, ": ")}} = __m[${JSON.stringify(mod)}];`;
	});
	out = out.replace(/^export\s+((?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)|(?:const|let|class)\s+([A-Za-z_$][\w$]*))/gm, (_m, decl, fn, other) => { exportsList.push(fn ?? other); return decl; });
	if (/^\s*(import|export)\b/m.test(out)) throw new Error(`${name}: an import/export form this bundler does not handle is left`);
	EXPORTS.set(name, exportsList);
	const asyncBody = name === "app"; // the only module with top-level await
	return `// ---- ${name}.js ----\n__m[${JSON.stringify(name)}] = ${asyncBody ? "await (async" : "("} () => {\n${out}\nreturn { ${exportsList.join(", ")} };\n})();\n`;
}

const font = (f) => `url("data:font/ttf;base64,${readFileSync(join(WEB, "fonts", f)).toString("base64")}")`;
// The order of the served pages (index.html's <link> order): fonts and the vendored tokens (Intersect), the Atlas theme's
// tokens (atlas.css, Atlas phase 1 Task 1), the vendored bundle, then the console's own CSS (app, shell (the grid and the
// dock, Atlas Task 2), scene3d). A listed file that is missing is refused, never skipped: a mock-up without a stylesheet would pass for one.
const CSS_ORDER = [["intersect", "fonts"], ["intersect", "tokens"], [".", "atlas"], ["intersect", "bundle"], [".", "app"], [".", "shell"], [".", "scene3d"]];
for (const [dir, n] of CSS_ORDER) if (!existsSync(join(WEB, dir, `${n}.css`))) throw new Error(`${dir}/${n}.css is listed in CSS_ORDER but missing`);
const css = CSS_ORDER.map(([dir, n]) => readFileSync(join(WEB, dir, `${n}.css`), "utf8")).join("\n")
	.replace(/url\("\.\.\/fonts\/([A-Za-z0-9-]+\.ttf)"\)/g, (_m, f) => font(f));
// The hostile rich-text fixture (Atlas Task 15) holds "</script" inside its string literals: written "<\/script" there (the same
// string in JS), so the inline module element cannot end early. Only that dev file is rewritten; anywhere else the check below
// still refuses the bundle.
const srcOf = (n, dir) => { const t = readFileSync(join(dir, `${n}.js`), "utf8"); return n === "richtext-fixtures" ? t.replace(/<\/(script)/gi, "<\\/$1") : t; };
const js = `const __m = {};\n${ORDER.map(([n, dir]) => transform(n, srcOf(n, dir))).join("\n")}`;
// The inline module must not contain "</script" (a string in the code could end the element early).
if (/<\/script/i.test(js)) throw new Error("the bundle contains </script");
// three.js for the 3D tab (web/vendor, two ES modules: three.module.min.js imports ./three.core.min.js). The bundler
// cannot inline them as modules, so they go in as two string literals, and a classic script defines the loader
// scene3d.js looks for (globalThis.__vmhLoadThree): on first use it turns the strings into blob: module URLs, points the
// module's import at the core's URL and imports it. "</" is escaped so no "</script" can end the element early.
const lit = (t) => JSON.stringify(t).replace(/<\//g, "<\\/").replace(/<!--/g, "<\\!--");
// The versioned vendor folder: read from scene3d.js (THREE_DIR), so the builder can never point at another release.
// (Atlas phase 3 Task 1: the folder name may end in one letter, vendor/r185a: the same core plus add-ons.)
const THREE_DIR = readFileSync(join(WEB, "scene3d.js"), "utf8").match(/export const THREE_DIR = "(vendor\/r\d+[a-z]?)";/)?.[1];
if (!THREE_DIR || !readFileSync(join(WEB, "scene3d.js"), "utf8").includes(`import("./${THREE_DIR}/three.module.min.js")`)) throw new Error("scene3d.js: THREE_DIR and its import disagree");
const [threeCore, threeModule] = ["three.core.min.js", "three.module.min.js"].map((f) => readFileSync(join(WEB, THREE_DIR, f), "utf8"));
// (it names the core twice: an import and a re-export; every occurrence is pointed at the core's blob URL)
if (threeModule.split('"./three.core.min.js"').length < 2 || /from\s*"\.\/(?!three\.core\.min\.js")/.test(threeModule)) throw new Error("three.module.min.js: expected imports of ./three.core.min.js only");
// The add-ons (Atlas phase 3 Task 1): every .js under <THREE_DIR>/addons/, in an order where each file comes after the files it
// imports (derived from the imports themselves, so a new add-on needs no change here). Each is checked at build time: its only
// imports are static `from '…'` specifiers that are either the folder's '../../three.module.min.js' (vendor-addons.mjs rewrote
// every bare 'three' to it) or another add-on of the folder. In the page, __vmhLoadAddons(files) makes a blob: URL per add-on in
// that order, pointing its imports at the blob URLs already made: three.module.min.js at the VERY blob URL __vmhLoadThree
// imports (one THREE instance), the others at their dependency's blob URL; then it imports the files asked for (paths under
// addons/, from scene3d-addons.js) and returns their module namespaces in the same order.
const ADDON_SPEC = /(\bfrom\s*)(['"])([^'"\n]+)\2/g;
const addonDir = join(WEB, THREE_DIR, "addons");
const addonFiles = existsSync(addonDir) ? readdirSync(addonDir, { recursive: true }).map((x) => String(x).split("\\").join("/")).filter((x) => x.endsWith(".js") && statSync(join(addonDir, x)).isFile()).sort() : [];
const addonSrc = new Map(addonFiles.map((f) => [f, readFileSync(join(addonDir, f), "utf8")]));
const addonDeps = new Map();
for (const [f, t] of addonSrc) {
	// (comment lines such as " * @three_import import { Pass } from 'three/addons/…'" are not imports)
	const code = t.replace(/^\s*(\*|\/\/|\/\*).*$/gm, "");
	if (/\bimport\s*\(|\bimport\s*['"]|\bexport\s*\*?\s*\{?[^;]*\bfrom\b/.test(code)) throw new Error(`${THREE_DIR}/addons/${f}: an import form this bundler does not handle (dynamic, side-effect or re-export)`);
	const deps = [];
	for (const m of code.matchAll(ADDON_SPEC)) {
		const spec = m[3];
		if (spec === "../../three.module.min.js" && f.split("/").length === 2) continue;
		const target = posix.normalize(posix.join(posix.dirname(f), spec));
		if (!spec.startsWith(".") || !addonSrc.has(target)) throw new Error(`${THREE_DIR}/addons/${f}: imports '${spec}', which is neither the folder's three nor one of its add-ons`);
		deps.push(target);
	}
	addonDeps.set(f, deps);
}
const addonOrder = [];
const visit = (f, path = []) => { if (addonOrder.includes(f)) return; if (path.includes(f)) throw new Error(`add-on import cycle: ${[...path, f].join(" -> ")}`); for (const d of addonDeps.get(f)) visit(d, [...path, f]); addonOrder.push(f); };
for (const f of addonFiles) visit(f);
// [path, text, [[specifier as written, dependency path or null for three]]] per add-on, dependencies first.
const addonTable = addonOrder.map((f) => [f, addonSrc.get(f), [...addonSrc.get(f).replace(/^\s*(\*|\/\/|\/\*).*$/gm, "").matchAll(ADDON_SPEC)].map((m) => [m[3], m[3] === "../../three.module.min.js" ? null : posix.normalize(posix.join(posix.dirname(f), m[3]))])]);
const threeLoader = `(() => { const core = ${lit(threeCore)}, mod = ${lit(threeModule)}, addons = ${lit(JSON.stringify(addonTable))};
const url = (t) => URL.createObjectURL(new Blob([t], { type: "text/javascript" }));
let modUrl = null, p = null, a = null;
const threeUrl = () => (modUrl ??= url(mod.split('"./three.core.min.js"').join(JSON.stringify(url(core)))));
globalThis.__vmhLoadThree = () => (p ??= import(threeUrl()).catch((e) => { p = null; throw e; }));
globalThis.__vmhLoadAddons = (files) => (a ??= (async () => { await globalThis.__vmhLoadThree(); const urls = {};
  for (const [f, text, deps] of JSON.parse(addons)) { const map = new Map(deps.map(([spec, dep]) => [spec, dep === null ? threeUrl() : urls[dep]]));
    urls[f] = url(text.replace(/(\\bfrom\\s*)(['"])([^'"\\n]+)\\2/g, (m, kw, q, spec) => map.has(spec) ? kw + JSON.stringify(map.get(spec)) : m)); }
  return urls; })().catch((e) => { a = null; throw e; })).then((urls) => Promise.all(files.map((f) => { if (!urls[f]) throw new Error("no inlined add-on " + f); return import(urls[f]); })));
})();`;
// (a failed import is not cached: the 3D tab's "try again" really tries again; the three module's blob URL is made once, so the
// add-ons' three import and the scene's are the same module)

let html = readFileSync(join(WEB, "index.html"), "utf8");
// The passkeys link (the account menu since Atlas Task 3) points nowhere in the mock-up: every href="/passkeys" in the page's markup (before the modules are inlined) becomes "#" with a
// title saying so. A page without the link is refused (the link moved or was renamed: say so rather than ship a live link).
if (!html.includes('href="/passkeys"')) throw new Error('index.html has no href="/passkeys" (the account menu\'s Passkeys link moved?)');
html = html.replaceAll('href="/passkeys"', 'href="#" title="Passkey management (not in the mock-up)"');
// The favicon goes in inline (a data: URI, allowed by the console's img-src), so the single-file mock-up keeps it.
html = html.replace('href="/favicon.svg"', () => `href="data:image/svg+xml,${encodeURIComponent(readFileSync(join(WEB, "favicon.svg"), "utf8"))}"`);
html = html.replace(/<link rel="stylesheet"[^>]*>\s*/g, "").replace(/<script type="module" src="\/app\.js"><\/script>/, () => `<style>\n${css}\n</style>\n${FOLDER ? "" : `<script>\n${threeLoader}\n</script>\n`}<script type="module">\n${js}\n</script>`)
	.replace("<title>vmh000 agent</title>", "<title>Console mock-up</title>");
if (!html.includes("__m[\"app\"]")) throw new Error("the app module was not inlined (index.html changed?)");
// --folder: the versioned folder's .js tree (the two core files and addons/…; not its README), as the agent serves it.
if (FOLDER) for (const f of ["three.core.min.js", "three.module.min.js", ...addonFiles.map((x) => `addons/${x}`)]) { mkdirSync(dirname(join(FOLDER, THREE_DIR, f)), { recursive: true }); copyFileSync(join(WEB, THREE_DIR, f), join(FOLDER, THREE_DIR, f)); }
writeFileSync(OUT, html);
console.log(`wrote ${OUT} (${(html.length / 1024).toFixed(0)} KiB)`);
