#!/usr/bin/env node
// parity.mjs: DEV ONLY. The port's gate: does every check of the old CDP suites exist in the Playwright specs, with nothing
// dropped and nothing invented? It compares check NAMES (the exact string the old runner printed after "PASS ").
//
// THREE MODES
//   node tools/parity.mjs                                   BASELINE (the gate; default when tools/baseline.json exists): the
//                                                           EXACT names a full old run printed, as a multiset, against the
//                                                           specs' declared checks. A loop's variants count one by one
//                                                           ("memory (dark): …" and "memory (light): …" are two names).
//   node tools/parity.mjs --range ui-test.mjs:3756-6126 --pw 'specs/ui/p3-'   one work package's slice of the baseline
//   node tools/parity.mjs --static                          every check( site counted once (template names as patterns):
//                                                           only a lower bound, for when no baseline fits the suites
//   node tools/parity.mjs --log ui=<ui log> --log ui:richtext-page-test.mjs=<log> --log 3d=<3d log>   counts per site from logs
//   node tools/parity.mjs --write-baseline --log …          (re)write tools/baseline.json from full old-run logs, one --log per
//                                                           suite; refuses a log line that matches no check site
//   --old <web-dev dir> --head <hash>  (with --write-baseline or --static) the old suites of another commit, exported to <dir>
//   --list-json <file>  read a saved `playwright test --list --reporter=json` instead of running it; --verbose (static/log modes)
//
// OLD SIDE. The old suites are parsed statically: every `check(` and `styleCheck(` call whose first argument is a string
// literal ("…", '…' or a template `…${x}…`), with its line. Sites whose second argument is the literal `false` only report a
// failure (a section that aborted, a page that never polled, a failed add-on load): never expected. A log line is matched to
// a site of ITS OWN suite (the longest exact name followed by end of line or " · detail", else the template whose pattern
// matches the shortest prefix); its exact printed name goes into the baseline with that site's file and line, so --range
// selects by the old line.
//
// PLAYWRIGHT SIDE. Each test's checks are its annotations of type "check" (lib/fixtures.mjs checks(...)), read from
// `playwright test --list --reporter=json`. At run time the fixture also enforces that exactly the declared names ran.
// Names that start "pw self-test:" are the framework's own and are left out. The mock-up's "no exceptions or console errors"
// is asserted per test in the port (it was once per run): it needs at least one, never "too many", counts once towards the
// port's total, and is never OUTSIDE a slice (every mock-up test of every package declares it).
//
// PORT-ONLY (tools/port-only.json): checks the port ADDS beside a kept original (a strengthened check); never EXTRA or OUTSIDE.
//
// REPORT (baseline mode): MISSING (never declared), SHORT (declared fewer times than printed), OVER (more; only when the
// slice's specs are selected with --pw, or no --range), EXTRA (a name the old run never printed), OUTSIDE (with --range and
// --pw: a name of another range declared in this slice's specs).
// Exit code: the number of differences (0 = parity for the selected slice). tools/parity-selftest.mjs proves the gate fails
// on a dropped loop variant, a renamed check, a missing page test and a check ported into the wrong package.
import { readFileSync, existsSync, writeFileSync } from "node:fs";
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
// --log <project>[:<suite>]=<file>: the log of one old suite (default ui-test.mjs for ui, scene3d-test.mjs for 3d). Its lines are
// matched against THAT suite's sites only: the page tests and ui-test share some names (Task 15 runs the richtext checks again).
const LOGS = opt("--log").map((l) => { const m = /^(ui|3d)(?::([\w.-]+\.mjs))?=(.+)$/.exec(l); if (!m) throw new Error(`--log <ui|3d>[:<suite.mjs>]=<file> (got ${l})`); return { project: m[1], suite: m[2] ?? (m[1] === "ui" ? "ui-test.mjs" : "scene3d-test.mjs"), file: m[3] }; }), RANGES = opt("--range").map((r) => { const m = /^(.+):(\d+)-(\d+)$/.exec(r); if (!m) throw new Error(`--range file:from-to (got ${r})`); return { file: m[1], from: +m[2], to: +m[3] }; });
const PWF = opt("--pw").map((s) => new RegExp(s)), LIST = opt("--list-json")[0], VERBOSE = args.includes("--verbose");
// --old <dir>: read the old suites from <dir> (a web-dev folder exported from another commit, e.g. `git archive <hash>`) instead of
// this checkout's web-dev; --head <hash>: the commit those suites come from, stamped into the baseline (default: the last commit
// that changed them here). Both serve a catch-up: the baseline regenerated at a later head of the branch the port follows.
const OLD = opt("--old")[0] ?? DEV, HEAD = opt("--head")[0];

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
	const src = readFileSync(join(OLD, file), "utf8");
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

// ---- baseline: the exact names a full old run printed, with their sites ------------------------------------------------------
const BASELINE = join(PW, "tools", "baseline.json");
/** The exact printed name of a log line's rest: the site's literal, or for a template the shortest prefix its pattern matches. */
function nameOf(sites, text) {
	let best = null;
	for (const s of sites) if (s.name !== null && (text === s.name || text.startsWith(`${s.name} · `))) if (!best || s.name.length > best.name.length) best = s;
	if (best) return { site: best, name: best.name };
	const cands = [text]; let k = -1; while ((k = text.indexOf(" · ", k + 1)) !== -1) cands.push(text.slice(0, k)); cands.sort((a, b) => a.length - b.length);
	for (const t of cands) for (const s of sites) if (s.re && s.re.test(t)) return { site: s, name: t };
	return null;
}
if (args.includes("--write-baseline")) {
	// One entry per PASS/FAIL line of the given logs: { project, file, line, name }. Refuses a line that matches no site.
	const entries = [], unknown = [], printed = new Set();
	for (const { project, suite, file } of LOGS) {
		const sites = sitesOf(suite);
		for (const line of readFileSync(file, "utf8").split("\n")) {
			const m = /^(PASS|FAIL) (.*)$/.exec(line); if (!m) continue;
			if (/^\S.*: \d+ failure\(s\)$/.test(m[2])) continue; // a runner's summary line ("chartblock page: 3 failure(s)"), not a check
			const r = nameOf(sites, m[2]);
			if (!r) { unknown.push(`${project}: ${m[2].slice(0, 160)}`); continue; }
			if (r.site.failureOnly) continue;
			entries.push({ project, file: r.site.file, line: r.site.line, name: r.name }); printed.add(`${r.site.file}:${r.site.line}`);
		}
	}
	for (const u of unknown) console.log(`unknown log line: ${u}`);
	for (const [project, files] of Object.entries(SUITES)) for (const s of files.filter((f) => existsSync(join(OLD, f))).flatMap(sitesOf)) if (!s.failureOnly && !printed.has(`${s.file}:${s.line}`)) console.log(`note: never printed by the logs: ${s.file}:${s.line} · ${s.display.slice(0, 120)}`);
	if (unknown.length) { console.log("baseline NOT written: unknown lines"); process.exit(1); }
	// The commit that last changed the old suites: the ranges and names are pinned to it (a rebase that changes them needs a new baseline).
	const base = HEAD ?? execFileSync("git", ["log", "-1", "--format=%h", "--", ...Object.values(SUITES).flat().map((f) => join(DEV, f))], { cwd: PW, encoding: "utf8" }).trim();
	writeFileSync(BASELINE, JSON.stringify({ note: "The names a full old run printed (tools/parity.mjs --write-baseline); regenerate after the old suites change (a rebase).", head: base, logs: LOGS.map((l) => `${l.project}:${l.suite}=${basename(l.file)}`), counts: Object.fromEntries(Object.keys(SUITES).map((p) => [p, entries.filter((e) => e.project === p).length])), entries }, null, 0).replace(/\},\{/g, "},\n{") + "\n");
	console.log(`baseline written: ${entries.length} entries (${Object.keys(SUITES).map((p) => `${p} ${entries.filter((e) => e.project === p).length}`).join(", ")}) → ${BASELINE}`);
	process.exit(0);
}

// ---- compare, per project -----------------------------------------------------------------------------------------------
const pw = args.includes("--write-baseline") ? [] : pwChecks();
let bad = 0;
const useBaseline = !args.includes("--static") && !LOGS.length && existsSync(BASELINE);
const bump = (m, k, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
if (useBaseline) {
	// EXACT names as a multiset: each printed name must be declared as often as the old run printed it (loop variants included).
	const B = JSON.parse(readFileSync(BASELINE, "utf8"));
	const tot = { want: 0, ported: 0, kinds: {}, portOnly: 0 }; // the summary line over both projects
	// Port-only checks (tools/port-only.json): names the port adds that no old line prints (a strengthened check beside a kept
	// original). Never EXTRA or OUTSIDE; with no --range each must be declared exactly `count` times (PORT-ONLY otherwise).
	const PO_FILE = join(PW, "tools", "port-only.json");
	const PO = existsSync(PO_FILE) ? JSON.parse(readFileSync(PO_FILE, "utf8")).entries : [];
	for (const project of Object.keys(SUITES)) {
		const ents = B.entries.filter((e) => e.project === project);
		const inR = (e) => !RANGES.length || RANGES.some((r) => basename(r.file) === e.file && e.line >= r.from && e.line <= r.to);
		const wantAll = new Map(), wantR = new Map(), where = new Map();
		for (const e of ents) { bump(wantAll, e.name); if (inR(e)) { bump(wantR, e.name); if (!where.has(e.name)) where.set(e.name, new Set()); where.get(e.name).add(`${e.file}:${e.line}`); } }
		const have = new Map(), haveAt = new Map();
		for (const c of pw.filter((x) => x.project === project && !SELF.test(x.name))) { bump(have, c.name); if (!haveAt.has(c.name)) haveAt.set(c.name, []); haveAt.get(c.name).push(c.where); }
		const strict = !RANGES.length || PWF.length > 0; // with a range but no --pw filter, other packages' specs are in `have`
		const out = []; let wantN = 0, ported = 0;
		for (const [n, need] of wantR) {
			const got = have.get(n) ?? 0, perTest = PER_TEST.has(n);
			wantN += need; ported += Math.min(got, need);
			const at = [...where.get(n)].join(", ");
			if (got === 0) out.push(`   MISSING ${at} · ${n}${need > 1 ? ` (printed ${need}x)` : ""}`);
			else if (got < need && !perTest) out.push(`   SHORT   ${at} · ${n} · declared ${got}, printed ${need}`);
			else if (strict && got > need && !perTest) out.push(`   OVER    ${at} · ${n} · declared ${got}, printed ${need} (${haveAt.get(n).join(", ")})`);
		}
		const po = PO.filter((e) => e.project === project);
		for (const e of po) {
			const got = have.get(e.name) ?? 0;
			if (B.entries.some((b) => b.project === project && b.name === e.name)) out.push(`   PORT-ONLY ${e.spec} · ${e.name} · the old run prints this name: take it out of tools/port-only.json`);
			else if (!RANGES.length && got !== e.count) out.push(`   PORT-ONLY ${e.spec} · ${e.name} · declared ${got}, listed ${e.count}`);
			else tot.portOnly += got;
		}
		for (const [n] of have) {
			if (wantR.has(n)) continue;
			if (po.some((e) => e.name === n)) continue;
			if (!wantAll.has(n)) out.push(`   EXTRA   ${haveAt.get(n).join(", ")} · ${n} (the old run printed no such name)`);
			// The framework's per-test check (PER_TEST) is declared by EVERY mock-up test, whatever its range: it is never
			// "outside" a slice. In a whole-port run (no --range) it is in wantR and counted exactly once above (min(got, need)).
			else if (PER_TEST.has(n)) continue;
			else if (RANGES.length && PWF.length) out.push(`   OUTSIDE ${haveAt.get(n).join(", ")} · ${n} (an old check outside the selected range)`);
		}
		console.log(`== ${project} (${SUITES[project].join(", ")}) baseline ${B.head}${RANGES.length ? ` range ${RANGES.map((r) => `${r.file}:${r.from}-${r.to}`).join(" ")}` : ""}${PWF.length ? ` specs /${PWF.map((r) => r.source).join("|")}/` : ""}`);
		console.log(`   old: ${wantN} checks printed (${wantR.size} names); ported ${ported} (${wantN ? ((100 * ported) / wantN).toFixed(1) : "0"} %)`);
		for (const l of out) console.log(l);
		bad += out.length;
		tot.want += wantN; tot.ported += ported;
		for (const l of out) { const k = l.trim().split(" ")[0].toLowerCase(); tot.kinds[k] = (tot.kinds[k] ?? 0) + 1; }
	}
	const fmt = (x) => x.toLocaleString("en-GB");
	console.log(`parity: ${RANGES.length ? "slice" : "whole port"} ${fmt(tot.ported)} of ${fmt(tot.want)} ported, ${["missing", "short", "over", "extra", "outside", "port-only"].map((k) => `${tot.kinds[k] ?? 0} ${k}`).join(", ")}; ${tot.portOnly} port-only check(s) declared (tools/port-only.json)`);
	console.log(bad ? `parity: ${bad} differences` : "parity: OK for the selected slice");
	process.exit(Math.min(bad, 255));
}
for (const [project, files] of Object.entries(SUITES)) {
	const all = files.filter((f) => existsSync(join(OLD, f))).flatMap(sitesOf);
	const sites = all.filter((s) => !s.failureOnly);
	const failureOnly = all.filter((s) => s.failureOnly && inRange(s));
	const want = new Map(); // key -> { count, sites: [] }
	const keyed = new Map(); for (const s of sites) { const k = keyOf(s); if (!keyed.has(k)) keyed.set(k, []); keyed.get(k).push(s); }
	const logs = LOGS.filter((l) => l.project === project);
	if (logs.length) {
		const unknown = new Map();
		for (const { file, suite } of logs) for (const line of readFileSync(file, "utf8").split("\n")) {
			const m = /^(PASS|FAIL) (.*)$/.exec(line); if (!m) continue;
			if (/^\S.*: \d+ failure\(s\)$/.test(m[2])) continue;
			const k = resolve(all.filter((x) => x.file === suite), m[2], true);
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
