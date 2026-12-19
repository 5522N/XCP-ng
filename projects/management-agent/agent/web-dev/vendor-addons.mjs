// vendor-addons.mjs: DEV ONLY. The reproducible copier of the three.js add-ons the Environment map needs (Atlas phase 3, design
// P3-6) into the versioned folder web/vendor/r185a/.
//
//   node projects/management-agent/agent/web-dev/vendor-addons.mjs --tarball <three-0.185.1.tgz>           (write the folder)
//   node projects/management-agent/agent/web-dev/vendor-addons.mjs --tarball <three-0.185.1.tgz> --check   (verify it, write nothing)
//
// What it does, in order (any failure stops it with one line and exit 1):
//  1. Reads the dist.integrity both web/vendor/r185/ headers record (they must agree) and checks the tarball's own sha512 against it,
//     so the add-ons can only come from the very tarball the core was taken from. Nothing is downloaded.
//  2. Extracts ONLY the named members (package.json, the two core builds, the nine add-ons) into a fresh empty temporary folder
//     (the tarball is untrusted download data: nothing in it is run), and refuses unless package.json says version 0.185.1 and the
//     two core builds equal, byte for byte, what follows the 9-line header of the r185 copies.
//  3. The folder's two core files are byte-for-byte copies of web/vendor/r185/'s (header included). Each add-on is the upstream file
//     under a 5-line header with ONE change: every import from 'three' (or "three") becomes '../../three.module.min.js', this
//     folder's own module, so the page holds one THREE instance (three's instanceof checks inside the add-ons need that). JSDoc
//     lines such as "@three_import import { Pass } from 'three/addons/…'" are comments and stay as they are.
//  4. Refuses unless no bare 'three' import is left and every import of every add-on resolves to one of the folder's 11 files
//     (the closure is complete, nothing reaches outside the folder, no other package is imported).
//  5. Writes the 11 files and README.md (origin, integrity, rewrite rule), or with --check compares the folder with the files it
//     would write, byte for byte, and refuses any extra file. Output: "OK 11 files, 0 bare specifiers, integrity sha512-…".
//
// ui.ts serves exactly these 11 names (a fixed list in STATIC); build-mockup.mjs inlines them; web/scene3d-addons.js loads them.

import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEV = dirname(fileURLToPath(import.meta.url));
const VENDOR = join(DEV, "../web/vendor");
const CORE_DIR = join(VENDOR, "r185");
const OUT_DIR = join(VENDOR, "r185a");
const VERSION = "0.185.1";
const CORE = ["three.core.min.js", "three.module.min.js"];
/** The add-ons, as paths under the package's examples/jsm/ and under the folder's addons/ (the tree is kept, so their own
 *  relative imports such as '../shaders/CopyShader.js' still resolve). OutputPass and OutputShader are left out (design P3-6). */
export const ADDONS = ["environments/RoomEnvironment.js", "postprocessing/EffectComposer.js", "postprocessing/RenderPass.js", "postprocessing/UnrealBloomPass.js",
	"postprocessing/ShaderPass.js", "postprocessing/Pass.js", "postprocessing/MaskPass.js", "shaders/CopyShader.js", "shaders/LuminosityHighPassShader.js"];
const THREE_SPEC = "../../three.module.min.js";

const die = (msg) => { console.error(`vendor-addons: ${String(msg).replace(/[\x00-\x1f\x7f]/g, " ")}`); process.exit(1); };
const sha = (alg, buf, enc) => createHash(alg).update(buf).digest(enc);

// ---- arguments
const args = process.argv.slice(2);
const CHECK = args.includes("--check");
const ti = args.indexOf("--tarball");
const TARBALL = ti >= 0 ? args[ti + 1] : null;
if (!TARBALL || args.some((a, i) => a.startsWith("--") && !["--check", "--tarball"].includes(a)) || args.length !== (CHECK ? 3 : 2)) die("usage: vendor-addons.mjs --tarball <three-0.185.1.tgz> [--check]");
if (!existsSync(TARBALL) || !statSync(TARBALL).isFile()) die(`no tarball at ${TARBALL}`);

// ---- 1. integrity: read from the r185 headers (never a constant here), compare with the tarball's sha512
const HEADER_LINES = 9;
const coreText = Object.fromEntries(CORE.map((f) => [f, readFileSync(join(CORE_DIR, f))]));
const integrities = CORE.map((f) => coreText[f].toString("utf8").split("\n").slice(0, HEADER_LINES).join("\n").match(/dist\.integrity (sha512-[A-Za-z0-9+/]+={0,2})/)?.[1]);
if (integrities.some((x) => !x) || integrities[0] !== integrities[1]) die(`the r185 headers do not record one dist.integrity (${integrities.join(" / ")})`);
const INTEGRITY = integrities[0];
const tarIntegrity = `sha512-${sha("sha512", readFileSync(TARBALL), "base64")}`;
if (tarIntegrity !== INTEGRITY) die(`tarball integrity ${tarIntegrity} differs from the r185 header's ${INTEGRITY}`);

// ---- 2. extract only the named members into a fresh empty folder (paths passed as arguments; nothing in it is run)
const members = ["package/package.json", ...CORE.map((f) => `package/build/${f}`), ...ADDONS.map((f) => `package/examples/jsm/${f}`)];
const scratch = mkdtempSync(join(tmpdir(), "vendor-addons-"));
let upstream;
try {
	const tar = spawnSync("/usr/bin/tar", ["-xzf", resolve(TARBALL), "-C", scratch, ...members], { encoding: "utf8" });
	if (tar.status !== 0) die(`tar could not extract the named members: ${tar.stderr.trim().slice(0, 200)}`);
	const pkg = JSON.parse(readFileSync(join(scratch, "package/package.json"), "utf8"));
	if (pkg.name !== "three" || pkg.version !== VERSION) die(`the tarball is ${pkg.name}@${pkg.version}, not three@${VERSION}`);
	for (const f of CORE) {
		const after = Buffer.from(coreText[f].toString("utf8").split("\n").slice(HEADER_LINES).join("\n"), "utf8");
		if (!after.equals(readFileSync(join(scratch, "package/build", f)))) die(`web/vendor/r185/${f} is not the tarball's build/${f} after its header`);
	}
	upstream = Object.fromEntries(ADDONS.map((f) => [f, readFileSync(join(scratch, "package/examples/jsm", f))]));
} finally { rmSync(scratch, { recursive: true, force: true }); }

// ---- 3. the files the folder must hold
/** Import statements' specifiers (static `from '…'` and side-effect `import '…'`); dynamic import() is refused below. */
const SPEC_RE = /(\bfrom\s*|\bimport\s*)(['"])([^'"\n]+)\2/g;
const specsOf = (text) => [...text.matchAll(SPEC_RE)].filter((m) => !isCommentLine(text, m.index)).map((m) => m[3]);
/** True when the match sits on a comment line (" * @three_import import { X } from 'three/addons/…'"), which is not code. */
function isCommentLine(text, at) { const line = text.slice(text.lastIndexOf("\n", at) + 1, at); return /^\s*(\*|\/\/|\/\*)/.test(line); }
const files = new Map(); // folder-relative path -> Buffer
for (const f of CORE) files.set(f, coreText[f]);
let rewritten = 0;
for (const f of ADDONS) {
	const src = upstream[f].toString("utf8");
	if (/\bimport\s*\(/.test(src.replace(/^\s*(\*|\/\/).*$/gm, ""))) die(`addons/${f} has a dynamic import(): not handled`);
	const body = src.replace(SPEC_RE, (m, kw, q, spec, at) => {
		if (spec !== "three" || isCommentLine(src, at)) return m;
		rewritten++;
		return `${kw}'${THREE_SPEC}'`;
	});
	const header = [
		`// VENDORED, DO NOT EDIT: three.js r185 add-on (npm three@${VERSION}), examples/jsm/${f}, written by web-dev/vendor-addons.mjs.`,
		"// Licence: MIT (Copyright 2010-2026 three.js authors). https://threejs.org",
		`// Source: npm tarball three-${VERSION}.tgz, dist.integrity ${INTEGRITY} (the same tarball as ../../three.*.min.js).`,
		`// One change: every import of the bare specifier three now names '${THREE_SPEC}' (this folder's own module: one THREE instance).`,
		`// SHA-256 of the upstream file (before that change, without this 5-line header): ${sha("sha256", upstream[f], "hex")}`,
	].join("\n");
	files.set(`addons/${f}`, Buffer.from(`${header}\n${body}`, "utf8"));
}

// ---- 4. no bare specifier left; the closure is the folder
let bare = 0;
for (const [rel, buf] of files) {
	if (!rel.startsWith("addons/")) continue;
	for (const spec of specsOf(buf.toString("utf8"))) {
		if (spec === "three") { bare++; continue; }
		if (!spec.startsWith("./") && !spec.startsWith("../")) die(`${rel} imports '${spec}', which is neither relative nor this folder's three`);
		const target = posix.normalize(posix.join(posix.dirname(rel), spec));
		if (!files.has(target)) die(`${rel} imports '${spec}' (${target}), which is not one of the folder's ${CORE.length + ADDONS.length} files`);
	}
}
if (bare) die(`${bare} bare 'three' specifier(s) left`);
if (!rewritten) die("no import from 'three' was rewritten (the upstream files changed shape?)");

const readme = `# vendor/r185a: three.js r185 core and add-ons (VENDORED, DO NOT EDIT)

Written by \`web-dev/vendor-addons.mjs\` (Atlas phase 3, design P3-6). Re-create or verify it with:

    node projects/management-agent/agent/web-dev/vendor-addons.mjs --tarball <three-${VERSION}.tgz> [--check]

- **Origin.** npm \`three@${VERSION}\`, tarball \`three-${VERSION}.tgz\`, the same tarball as \`../r185/\`.
- **Integrity.** \`dist.integrity\` ${INTEGRITY}, the value both \`../r185/\` headers record. The copier refuses a tarball
  whose sha512 differs, or whose \`package.json\` is not version ${VERSION}.
- **Core.** \`three.core.min.js\` and \`three.module.min.js\` are byte-for-byte copies of \`../r185/\`'s (their 9-line header included).
  A NEW folder rather than files added to \`r185/\`: the agent lets browsers cache \`vendor/\` for a day, so a changed set must change the path.
- **Add-ons.** ${ADDONS.length} files from \`examples/jsm/\`, in the same tree under \`addons/\` so their relative imports resolve:
${ADDONS.map((f) => `  \`addons/${f}\``).join(",\n")}.
  OutputPass and OutputShader are left out (selective bloom adds over a canvas that is already tone-mapped).
- **Rewrite rule.** Each add-on gets a 5-line header and ONE change: every \`from 'three'\` (or \`"three"\`) becomes
  \`from '${THREE_SPEC}'\`, this folder's own module, so the page holds one THREE instance. Comment lines are untouched.
  ${rewritten} imports were rewritten; none is left, and every relative import resolves inside this folder.
- **Served.** \`src/ui.ts\` (STATIC) serves exactly these ${CORE.length + ADDONS.length} file names; this README is not served.
`;
files.set("README.md", Buffer.from(readme, "utf8"));

// ---- 5. write, or check
const listDir = (d) => existsSync(d) ? readdirSync(d, { recursive: true }).map((x) => String(x).split("\\").join("/")).filter((x) => statSync(join(d, x)).isFile()).sort() : [];
if (CHECK) {
	if (!existsSync(OUT_DIR)) die(`${relative(process.cwd(), OUT_DIR)} does not exist`);
	const extra = listDir(OUT_DIR).filter((x) => !files.has(x));
	if (extra.length) die(`files the copier does not write: ${extra.join(", ")}`);
	for (const [rel, buf] of files) {
		const p = join(OUT_DIR, rel);
		if (!existsSync(p)) die(`missing: ${rel}`);
		if (!readFileSync(p).equals(buf)) die(`differs from what the tarball gives: ${rel}`);
	}
} else {
	for (const [rel, buf] of files) { mkdirSync(dirname(join(OUT_DIR, rel)), { recursive: true }); writeFileSync(join(OUT_DIR, rel), buf); }
	const extra = listDir(OUT_DIR).filter((x) => !files.has(x));
	if (extra.length) die(`written, but the folder also holds files the copier does not write: ${extra.join(", ")}`);
}
const js = [...files.keys()].filter((x) => x.endsWith(".js")).length;
console.log(`OK ${js} files, ${bare} bare specifiers, integrity ${INTEGRITY}${CHECK ? "" : ` (written to ${relative(process.cwd(), OUT_DIR)})`}`);
