#!/usr/bin/env node
// parity-selftest.mjs: DEV ONLY. Proves that tools/parity.mjs (baseline mode) passes an exact port and FAILS on each way a
// port can go wrong. It builds synthetic `playwright test --list --reporter=json` files from tools/baseline.json (no browser,
// no spec file is touched) and runs the tool on them:
//   1. a package slice declared exactly                               → exit 0
//   2. one loop variant dropped, its sibling declared twice instead   → non-zero (MISSING + OVER)
//   3. one check renamed by a character                               → non-zero (MISSING + EXTRA)
//   4. the whole port declared except the page tests                  → non-zero (MISSING)
//   5. a slice's specs also declaring a check of another range        → non-zero (OUTSIDE)
//   6. the whole port declared exactly                                → exit 0
//   7. a slice's specs declaring the framework's per-test check (several tests, a range that does not hold its old line)
//                                                                      → exit 0 (never OUTSIDE)
//   8. the whole port with the per-test check declared by many tests  → exit 0, and it counts ONCE: ported = the baseline's total
//   9. the whole port without its port-only checks (tools/port-only.json; 6 and 8 declare them) → non-zero (PORT-ONLY)
//  10. one check gone from the specs AND from the record (its counts as they were) → non-zero (RECORD)
//   node tools/parity-selftest.mjs     (exit code = the number of cases that went the wrong way)
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PW = join(dirname(fileURLToPath(import.meta.url)), "..");
const B = JSON.parse(readFileSync(join(PW, "tools", "baseline.json"), "utf8"));
const dir = mkdtempSync(join(tmpdir(), "parity-selftest-"));
let n = 0, wrong = 0;

/** A list JSON with one spec per project whose single test declares `names[project]`. */
function listOf(byProject, file = "ui/p3-synthetic.spec.mjs") {
	const specs = Object.entries(byProject).map(([project, names], i) => ({ title: `synthetic ${project}`, file: project === "3d" ? "3d/p4-synthetic.spec.mjs" : file, line: i + 1,
		tests: [{ projectName: project, annotations: names.map((description) => ({ type: "check", description })) }] }));
	const f = join(dir, `list-${++n}.json`);
	writeFileSync(f, JSON.stringify({ suites: [{ title: "synthetic", specs }] }));
	return f;
}
function run(label, list, args, wantOk) {
	let code = 0, out = "";
	try { out = execFileSync(process.execPath, [join(PW, "tools", "parity.mjs"), "--list-json", list, ...args], { encoding: "utf8" }); }
	catch (e) { code = e.status; out = e.stdout ?? ""; }
	const ok = wantOk ? code === 0 : code !== 0;
	if (!ok) wrong++;
	const kinds = [...new Set(out.split("\n").map((l) => l.trim().split(" ")[0]).filter((w) => /^(RECORD|MISSING|SHORT|OVER|EXTRA|OUTSIDE|PORT-ONLY)$/.test(w)))].join(",");
	console.log(`${ok ? "PASS" : "FAIL"} ${label} · exit ${code}${kinds ? ` (${kinds})` : ""}`);
}
const names = (pred) => B.entries.filter(pred).map((e) => e.name);
const inSlice = (e) => e.project === "ui" && e.file === "ui-test.mjs" && e.line >= 844 && e.line <= 920; // memory tab, per theme
const slice = ["--range", "ui-test.mjs:844-920", "--pw", "p3-synthetic"];

const exact = names(inSlice);
run("parity self-test: an exact slice passes", listOf({ ui: exact }), slice, true);

const dark = exact.find((x) => /^memory \(dark\)/.test(x)), light = dark?.replace("(dark)", "(light)");
if (!dark || !exact.includes(light)) { console.log("FAIL parity self-test: the memory slice has no dark/light loop pair (baseline changed?)"); wrong++; }
else {
	const swapped = exact.map((x) => (x === light ? dark : x));
	run("parity self-test: a dropped loop variant (its sibling declared twice) fails", listOf({ ui: swapped }), slice, false);
}
run("parity self-test: a renamed check fails", listOf({ ui: exact.map((x, i) => (i === 0 ? `${x}.` : x)) }), slice, false);

// The port-only checks (tools/port-only.json) belong to "the whole port declared exactly".
const PO = JSON.parse(readFileSync(join(PW, "tools", "port-only.json"), "utf8")).entries;
const poOf = (p) => PO.filter((e) => e.project === p).flatMap((e) => Array(e.count).fill(e.name));
const allUi = names((e) => e.project === "ui"), all3d = names((e) => e.project === "3d");
run("parity self-test: the whole port without the page tests fails", listOf({ ui: names((e) => e.project === "ui" && e.file === "ui-test.mjs"), "3d": all3d }), [], false);
run("parity self-test: a check of another range in this slice's specs fails", listOf({ ui: [...exact, names((e) => e.project === "ui" && e.file === "ui-test.mjs" && e.line < 200)[0]] }), slice, false);
run("parity self-test: the whole port declared exactly passes", listOf({ ui: [...allUi, ...poOf("ui")], "3d": [...all3d, ...poOf("3d")] }), [], true);

// The framework's per-test check: every mock-up test declares it (lib/fixtures.mjs mockChecks), so a slice's specs always carry
// it even though its old line (ui-test.mjs 6923, scene3d-test.mjs 1118) lies outside every package range but P1's / P4's.
const PER = "mock-up: no exceptions or console errors";
run("parity self-test: the per-test check in a slice's specs is not OUTSIDE", listOf({ ui: [...exact, PER, PER, PER] }), slice, true);
{
	const list = listOf({ ui: [...allUi, ...poOf("ui"), PER, PER, PER, PER], "3d": [...all3d, ...poOf("3d"), PER, PER] });
	let code = 0, out = "";
	try { out = execFileSync(process.execPath, [join(PW, "tools", "parity.mjs"), "--list-json", list], { encoding: "utf8" }); } catch (e) { code = e.status; out = e.stdout ?? ""; }
	const want = { ui: allUi.length, "3d": all3d.length };
	const got = Object.fromEntries([...out.matchAll(/^== (\S+) [\s\S]*?old: (\d+) checks printed .*?; ported (\d+) /gm)].map((m) => [m[1], [+m[2], +m[3]]]));
	const ok = code === 0 && ["ui", "3d"].every((p) => got[p]?.[0] === want[p] && got[p]?.[1] === want[p]);
	if (!ok) wrong++;
	console.log(`${ok ? "PASS" : "FAIL"} parity self-test: the whole port with the per-test check declared by many tests passes and counts it once · exit ${code} (ui ${got.ui}, 3d ${got["3d"]}; want ${want.ui}, ${want["3d"]})`);
}

if (PO.length) run("parity self-test: a port-only check not declared fails", listOf({ ui: allUi, "3d": all3d }), [], false);

{
	// (dropped from both sides, so nothing is MISSING: only the record's own count can tell)
	const i = B.entries.findIndex((e) => e.project === "3d" && all3d.filter((x) => x === e.name).length === 1), gone = B.entries[i].name, f = join(dir, "shrunk.json");
	writeFileSync(f, JSON.stringify({ ...B, entries: B.entries.filter((_, k) => k !== i) }));
	run("parity self-test: a check gone from the specs and the record alike fails", listOf({ ui: [...allUi, ...poOf("ui")], "3d": [...all3d.filter((x) => x !== gone), ...poOf("3d")] }), ["--baseline", f], false);
}

rmSync(dir, { recursive: true, force: true });
console.log(wrong ? `parity self-test: ${wrong} case(s) went the wrong way` : "parity self-test: all cases as expected");
process.exit(wrong);
