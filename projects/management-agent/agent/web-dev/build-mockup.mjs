// build-mockup.mjs: DEV ONLY. Writes ONE self-contained HTML file of the console running on fixtures, for the owner to
// click through before the phase 9 console is deployed.
//
//   node projects/management-agent/agent/web-dev/build-mockup.mjs [output.html]
//
// What it does: reads web/index.html, inlines the Intersect CSS and app.css (fonts embedded as data: URLs, so the file
// needs no network), and replaces the module <script> with ONE inline module that holds every console module plus
// web-dev/fixtures.js and web-dev/mock-shim.js. Each module is wrapped in its own function scope; `import { a, b as c }
// from "./x.js"` becomes `const { a, b: c } = __m["x"]`, and `export` declarations are collected into the module's
// returned object. The modules are listed in dependency order below (mock-shim right after core, so the fixture
// transport is installed before any other module runs). The real console is untouched: it still loads app.js as ES
// modules from the agent, under its Content-Security-Policy.
//
// Limits: the tiny module transform handles only the import/export forms this codebase uses (named imports from
// relative "./x.js" paths; `export` before function/const/let/class). It refuses anything else rather than guess.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEV = dirname(fileURLToPath(import.meta.url));
const WEB = join(DEV, "../web");
const OUT = process.argv[2] ?? "/private/tmp/claude-501/-Users-zombie-pilot-Development-AI-xcp-ng-manager/1a8d3ddd-7079-49be-84db-73db75c1b8ed/scratchpad/ui-mockup.html";
const ORDER = [["core", WEB], ["fixtures", DEV], ["mock-shim", DEV], ["model", WEB], ["approvals", WEB], ["panels", WEB], ["fleet", WEB], ["inspector", WEB], ["netmap", WEB], ["layout", WEB], ["app", WEB]];

function transform(name, src) {
	const exportsList = [];
	let out = src.replace(/^import\s*\{([^}]*)\}\s*from\s*"\.\/([a-z-]+)\.js";\s*$/gm, (_m, names, mod) => {
		if (!ORDER.some(([n]) => n === mod)) throw new Error(`${name}: imports unknown module ${mod}`);
		return `const {${names.replace(/\s+as\s+/g, ": ")}} = __m[${JSON.stringify(mod)}];`;
	});
	out = out.replace(/^export\s+((?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)|(?:const|let|class)\s+([A-Za-z_$][\w$]*))/gm, (_m, decl, fn, other) => { exportsList.push(fn ?? other); return decl; });
	if (/^\s*(import|export)\b/m.test(out)) throw new Error(`${name}: an import/export form this bundler does not handle is left`);
	const asyncBody = /^await\s|^\{[^\n]*\bawait\b|^[^\n/]*\bawait\s+(loadConversations|import)/m.test(out) || name === "app";
	return `// ---- ${name}.js ----\n__m[${JSON.stringify(name)}] = ${asyncBody ? "await (async" : "("} () => {\n${out}\nreturn { ${exportsList.join(", ")} };\n})();\n`;
}

const font = (f) => `url("data:font/ttf;base64,${readFileSync(join(WEB, "fonts", f)).toString("base64")}")`;
const css = ["fonts", "colors", "typography", "spacing", "base", "components"].map((n) => readFileSync(join(WEB, "intersect", `${n}.css`), "utf8"))
	.concat(readFileSync(join(WEB, "app.css"), "utf8")).join("\n")
	.replace(/url\("\.\.\/fonts\/([A-Za-z0-9-]+\.ttf)"\)/g, (_m, f) => font(f));
const js = `const __m = {};\n${ORDER.map(([n, dir]) => transform(n, readFileSync(join(dir, `${n}.js`), "utf8"))).join("\n")}`;
// The inline module must not contain "</script" (a string in the code could end the element early).
if (/<\/script/i.test(js)) throw new Error("the bundle contains </script");

let html = readFileSync(join(WEB, "index.html"), "utf8");
html = html.replace(/<link rel="stylesheet"[^>]*>\s*/g, "").replace(/<script type="module" src="\/app\.js"><\/script>/, () => `<style>\n${css}\n</style>\n<script type="module">\n${js}\n</script>`)
	.replace("<title>vmh000 agent</title>", "<title>Console mock-up</title>")
	.replace('<a class="btn ghost" href="/passkeys">passkeys</a>', '<a class="btn ghost" href="#" title="Passkey management (not in the mock-up)">passkeys</a>');
if (!html.includes("__m[\"app\"]")) throw new Error("the app module was not inlined (index.html changed?)");
writeFileSync(OUT, html);
console.log(`wrote ${OUT} (${(html.length / 1024).toFixed(0)} KiB)`);
