#!/usr/bin/env node
// parity.mjs: DEV ONLY. The port's gate: does every check of the old CDP suites exist in the Playwright specs, with nothing
// dropped and nothing invented? It compares check NAMES (the exact string the old runner printed after "PASS ").
//
//   node tools/parity.mjs                                  static: every check( site of the old suites vs the specs' declared checks
//   node tools/parity.mjs --log ui=old-ui.log --log 3d=old-3d.log   runtime: the names a full old run printed (PASS/FAIL lines),
//                                                          each log named with the Playwright project its suite belongs to
//   node tools/parity.mjs --range ui-test.mjs:1573-2400 --pw 'specs/ui/p2-'   one work package's slice
//   node tools/parity.mjs --list-json list.json            read a saved `playwright test --list --reporter=json` instead of running it
//   node tools/parity.mjs --verbose                        also print every matched key with its counts
//
// OLD SIDE. The old suites are parsed statically: every `check(` and `styleCheck(` call whose first argument is a string
// literal ("…", '…' or a template `…${x}…`). A site is a KEY: an exact name ("=name"; the same literal at two sites is one key
// counted twice) or, for a template, a pattern ("~file:line", each ${…} a wildcard). Sites whose second argument is the
// literal `false` only report a failure (a section that aborted, a page that never polled, a failed add-on load) and are
// listed apart, never as missing.
// With --log, the expected COUNT of each key is how often a full old run printed it (each log line is matched to its site:
// the longest exact name followed by end of line or " · detail", else the template whose pattern matches the shortest
// prefix). Without --log, each site counts once (a check in a loop is a lower bound) and the Playwright side needs at least that.
//
// PLAYWRIGHT SIDE. Each test's checks are its annotations of type "check" (lib/fixtures.mjs checks(...)), read from
// `playwright test --list --reporter=json`. At run time the fixture also enforces that exactly the declared names ran.
// Names that start "pw self-test:" are the framework's own and are left out. The mock-up's "no exceptions or console errors"
// is asserted per test in the port (it was once per run): it needs at least one, not an equal count.
//
// Exit code: the number of missing plus extra keys (0 = parity for the selected slice).
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const PW = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEV = join(PW, "..");
/** Old suites per Playwright project. Node-only suites (scene3d-layout-test, mock-sim-test) are not part of the port. */
const SUITES = { ui: ["ui-test.mjs", "richtext-page-test.mjs", "chartblock-page-test.mjs"], "3d": ["scene3d-test.mjs"] };
const PER_TEST = new Set(["mock-up: no exceptions or console errors"]);
const SELF = /^pw self-test:/;

const args = process.argv.slice(2);
const opt = (k) => { const out = []; for (let i = 0; i < args.length; i++) if (args[i] === k) out.push(args[++i]); return out; };
const LOGS = opt("--log").map((l) => { const m = /^(ui|3d)=(.+)$/.exec(l); if (!m) throw new Error(`--log <ui|3d>=<file> (got ${l})`); return { project: m[1], file: m[2] }; }), RANGES = opt("--range").map((r) => { const m = /^(.+):(\d+)-(\d+)$/.exec(r); if (!m) throw new Error(`--range file:from-to (got ${r})`); return { file: m[1], from: +m[2], to: +m[3] }; });
const PWF = opt("--pw").map((s) => new RegExp(s)), LIST = opt("--list-json")[0], VERBOSE = args.includes("--verbose");

// ---- old side: a small scanner for the first argument of check( -----------------------------------------------------------
/** Read a JS string literal starting at s[i] (quote, apostrophe or backtick). Returns { parts, end } where parts alternate
 *  literal text and holes (null) for a template; escapes are decoded the way JS would for the common cases. */
function readLiteral(s, i) {
	const q = s[i]; const parts = [""]; let j = i + 1;
	const esc = (c) => ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" }[c] ?? c);
	while (j < s.length) {
		const c = s[j];
		if (c === "\\") {
			const n = s[j + 1];
			if (n === "u") { const m = /^u\{([0-9a-fA-F]+)\}|^u([0-9a-fA-F]{4})/.exec(s.slice(j + 1)); parts[parts.length - 1] += String.fromCodePoint(parseInt(m[1] ?? m[2], 16)); j += 1 + m[0].length; continue; }
			if (n === "x") { parts[parts.length - 1] += String.fromCharCode(parseInt(s.slice(j + 2, j + 4), 16)); j += 4; continue; }
			if (n === "\n") { j += 2; continue; }
			parts[parts.length - 1] += esc(n); j += 2; continue;
		}
		if (c === q) return { parts, end: j + 1 };
		if (q === "`" && c === "$" && s[j + 1] === "{") { j = skipExpr(s, j + 2); parts.push(null, ""); continue; }
		parts[parts.length - 1] += c; j++;
	}
	throw new Error(`unterminated literal at ${i}`);
}
/** Skip a ${…} expression (nested braces, strings and templates), returning the index after its closing brace. */
function skipExpr(s, j) {
	let depth = 1;
	while (j < s.length) {
		const c = s[j];
		if (c === '"' || c === "'" || c === "`") { j = readLiteral(s, j).end; continue; }
		if (c === "{") depth++;
		else if (c === "}" && --depth === 0) return j + 1;
		j++;
	}
	throw new Error("unterminated ${");
}
const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every check site of one old suite: { file, line, name|null, re|null, failureOnly }. */
function sitesOf(file) {
	const src = readFileSync(join(DEV, file), "utf8");
	const out = [];
	const lineAt = (idx) => src.slice(0, idx).split("\n").length;
	for (const m of src.matchAll(/(?<![\w.$])(check|styleCheck)\(\s*/g)) {
		const at = m.index + m[0].length, c = src[at];
		if (!(c === '"' || c === "'" || c === "`")) continue; // a definition (name) => …, or a variable name: not a site
		let lit; try { lit = readLiteral(src, at); } catch { continue; }
		const rest = src.slice(lit.end, lit.end + 12);
		const failureOnly = /^\s*,\s*false\b/.test(rest);
		const holes = lit.parts.some((p) => p === null);
		const name = holes ? null : lit.parts[0];
		const re = holes ? new RegExp(`^${lit.parts.map((p) => (p === null ? ".+?" : reEsc(p))).join("")}$`) : null;
		const display = lit.parts.map((p) => (p === null ? "${…}" : p)).join("");
		out.push({ file, line: lineAt(m.index), name, re, display, failureOnly });
	}
	return out;
}
const inRange = (site) => !RANGES.length || RANGES.some((r) => basename(r.file) === site.file && site.line >= r.from && site.line <= r.to);

// ---- keys ---------------------------------------------------------------------------------------------------------------
const keyOf = (site) => (site.name !== null ? `=${site.name}` : `~${site.file}:${site.line}`);
/** Resolve a printed name (or a log line's rest, with detail) to a key among `sites`. */
function resolve(sites, text, withDetail) {
	let best = null;
	for (const s of sites) if (s.name !== null && (text === s.name || (withDetail && text.startsWith(`${s.name} · `)))) if (!best || s.name.length > best.name.length) best = s;
	if (best) return keyOf(best);
	const cands = [text];
	if (withDetail) { let k = -1; while ((k = text.indexOf(" · ", k + 1)) !== -1) cands.push(text.slice(0, k)); cands.sort((a, b) => a.length - b.length); }
	for (const t of cands) for (const s of sites) if (s.re && s.re.test(t)) return keyOf(s);
	return null;
}

// ---- Playwright side ----------------------------------------------------------------------------------------------------
function pwChecks() {
	const json = LIST ? readFileSync(LIST, "utf8") : execFileSync(join(PW, "node_modules", ".bin", "playwright"), ["test", "--list", "--reporter=json"], { cwd: PW, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, PW_REPORT: "" } });
	const data = JSON.parse(json.slice(json.indexOf("{")));
	const out = [];
	const walk = (suite) => {
		for (const sp of suite.specs ?? []) for (const t of sp.tests ?? []) {
			if (PWF.length && !PWF.some((r) => r.test(sp.file))) continue;
			for (const a of t.annotations ?? []) if (a.type === "check") out.push({ project: t.projectName, name: a.description, where: `${sp.file}:${sp.line}`, title: sp.title });
		}
		for (const s of suite.suites ?? []) walk(s);
	};
	for (const s of data.suites ?? []) walk(s);
	return out;
}

// ---- compare, per project -----------------------------------------------------------------------------------------------
const pw = pwChecks();
let bad = 0;
for (const [project, files] of Object.entries(SUITES)) {
	const all = files.filter((f) => existsSync(join(DEV, f))).flatMap(sitesOf);
	const sites = all.filter((s) => !s.failureOnly);
	const failureOnly = all.filter((s) => s.failureOnly && inRange(s));
	const want = new Map(); // key -> { count, sites: [] }
	const keyed = new Map(); for (const s of sites) { const k = keyOf(s); if (!keyed.has(k)) keyed.set(k, []); keyed.get(k).push(s); }
	const logs = LOGS.filter((l) => l.project === project);
	if (logs.length) {
		const unknown = new Map();
		for (const { file } of logs) for (const line of readFileSync(file, "utf8").split("\n")) {
			const m = /^(PASS|FAIL) (.*)$/.exec(line); if (!m) continue;
			const k = resolve(all, m[2], true);
			if (!k) { unknown.set(m[2], (unknown.get(m[2]) ?? 0) + 1); continue; }
			if (!keyed.has(k)) continue; // a failure-only site (listed below)
			const w = want.get(k) ?? { count: 0, sites: keyed.get(k) }; w.count++; want.set(k, w);
		}
		for (const [u, n] of unknown) console.log(`   note: a log line matches no check site (${n}x): ${u.slice(0, 160)}`);
		for (const [k, ss] of keyed) if (!want.has(k)) want.set(k, { count: 0, sites: ss, neverRan: true });
	} else {
		for (const [k, ss] of keyed) want.set(k, { count: ss.filter(inRange).length || ss.length, sites: ss });
	}
	for (const [k, w] of [...want]) if (!w.sites.some(inRange)) want.delete(k);
	const have = new Map(); const extra = [];
	for (const c of pw.filter((x) => x.project === project)) {
		if (SELF.test(c.name)) continue;
		const k = resolve(sites, c.name, false);
		if (!k) { extra.push(c); continue; }
		if (!want.has(k)) { if (!RANGES.length) extra.push(c); continue; } // outside the selected range: not this slice's business
		if (!have.has(k)) have.set(k, []); have.get(k).push(c);
	}
	const missing = [], short = [], over = [], neverRan = [];
	let wantTotal = 0, ported = 0;
	for (const [k, w] of want) {
		const got = have.get(k)?.length ?? 0, perTest = PER_TEST.has(k.slice(1));
		if (w.neverRan) { neverRan.push({ k, w, got }); continue; }
		wantTotal += w.count; ported += Math.min(got, w.count);
		if (got === 0) missing.push({ k, w });
		else if (got < w.count) short.push({ k, w, got });
		else if (logs.length && got > w.count && !perTest) over.push({ k, w, got });
		if (VERBOSE) console.log(`  ${got >= w.count ? "ok " : "-- "} ${got}/${w.count} ${k.slice(0, 140)}`);
	}
	const where = (w) => w.sites.map((s) => `${s.file}:${s.line}`).join(", ");
	const label = (k, w) => (k.startsWith("=") ? k.slice(1) : w.sites[0].display);
	console.log(`== ${project} (${files.join(", ")})${RANGES.length ? ` range ${RANGES.map((r) => `${r.file}:${r.from}-${r.to}`).join(" ")}` : ""}${PWF.length ? ` specs /${PWF.map((r) => r.source).join("|")}/` : ""}`);
	console.log(`   old: ${want.size} keys from ${sites.filter(inRange).length} sites, ${wantTotal} checks ${logs.length ? "printed by the old run" : "(one per site)"}; ported ${ported} (${wantTotal ? ((100 * ported) / wantTotal).toFixed(1) : "0"} %)`);
	for (const { k, w } of missing) console.log(`   MISSING ${where(w)} · ${label(k, w)}${logs.length ? ` (old run printed it ${w.count}x)` : ""}`);
	for (const { k, w, got } of short) console.log(`   SHORT   ${where(w)} · ${label(k, w)} · ported ${got} of ${w.count}`);
	for (const { k, w, got } of over) console.log(`   OVER    ${where(w)} · ${label(k, w)} · ported ${got}, the old run printed ${w.count}`);
	for (const c of extra) console.log(`   EXTRA   ${c.where} · ${c.name} (no old check of this name)`);
	for (const { k, w, got } of neverRan) console.log(`   note: ${where(w)} · ${label(k, w)} · in the source but not printed by the given log${got ? ` (ported ${got})` : ""}`);
	for (const s of failureOnly) console.log(`   note: failure-only site ${s.file}:${s.line} · ${s.display}`);
	bad += missing.length + short.length + over.length + extra.length;
}
console.log(bad ? `parity: ${bad} keys differ` : "parity: OK for the selected slice");
process.exit(Math.min(bad, 255));
