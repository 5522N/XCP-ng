#!/usr/bin/env node
// parity.mjs: DEV ONLY. Is every check of the retired CDP runners still in the Playwright specs, with nothing dropped, renamed or
// invented? It compares check NAMES: the exact string the old runner printed after "PASS ".
//
//   node tools/parity.mjs                                    the whole port (the gate): must end "parity: OK"
//   node tools/parity.mjs --range <old suite>:<from>-<to> --pw 'ui/p3-'   one slice of the record (by the old line) against some specs
//   --baseline <file>   another record (the self-test's)
//   --list-json <file>  read a saved `playwright test --list --reporter=json` instead of running it
//
// THE RECORD. tools/baseline.json holds every check line a full run of the old suites printed, with its file and line: ui-test.mjs and
// scene3d-test.mjs (deleted at the end of Atlas phase 3; git history has them, unchanged since the record's commit) and the two page
// tests, which are still here. It is a multiset: a loop's variants count one by one ("memory (dark): …" and "memory (light): …" are two
// names). The record is fixed: the modes that wrote it from old logs, or read the old sources, went with the runners. A check that is
// deliberately changed or retired is edited there by hand, in the commit that says why, with its project's number in `counts`: a check
// taken out of the specs AND the record would otherwise leave no trace.
//
// PLAYWRIGHT SIDE. Each test's checks are its annotations of type "check" (lib/fixtures.mjs checks(...)), read from
// `playwright test --list --reporter=json`. At run time the fixture also enforces that exactly the declared names ran.
// Names that start "pw self-test:" are the framework's own and are left out. The mock-up's "no exceptions or console errors"
// is asserted per test in the port (it was once per run): it needs at least one, never "too many", counts once towards the
// port's total, and is never OUTSIDE a slice (every mock-up test of every package declares it).
//
// PORT-ONLY (tools/port-only.json): checks with no old counterpart, which is every check written since phase 3 Task 8. Never EXTRA or
// OUTSIDE; in a whole-port run each must be declared exactly `count` times.
//
// REPORT: RECORD (the record's entries are not as many as its `counts` say), MISSING (never declared), SHORT (declared fewer times than printed), OVER (more; only when the slice's specs are selected
// with --pw, or no --range), EXTRA (a name neither the record nor port-only.json holds), OUTSIDE (with --range and --pw: a name of
// another range declared in this slice's specs). Exit code: the number of differences (0 = parity for the selected slice).
// tools/parity-selftest.mjs proves the gate fails on a dropped loop variant, a renamed check, a missing page test and a check ported
// into the wrong package.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const PW = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The old suites the record names, per Playwright project (for the report's heading). */
const SUITES = { ui: ["ui-test.mjs", "richtext-page-test.mjs", "chartblock-page-test.mjs"], "3d": ["scene3d-test.mjs"] };
const PER_TEST = new Set(["mock-up: no exceptions or console errors"]);
const SELF = /^pw self-test:/;

const args = process.argv.slice(2);
const known = ["--range", "--pw", "--list-json", "--baseline"];
for (let i = 0; i < args.length; i += 2) if (!known.includes(args[i]) || args[i + 1] === undefined) { console.error(`parity: unknown or incomplete option ${args[i]} (${known.join(", ")}, each with a value)`); process.exit(2); }
const opt = (k) => { const out = []; for (let i = 0; i < args.length; i += 2) if (args[i] === k) out.push(args[i + 1]); return out; };
const RANGES = opt("--range").map((r) => { const m = /^(.+):(\d+)-(\d+)$/.exec(r); if (!m) throw new Error(`--range file:from-to (got ${r})`); return { file: m[1], from: +m[2], to: +m[3] }; });
const PWF = opt("--pw").map((s) => new RegExp(s)), LIST = opt("--list-json")[0], BASELINE = opt("--baseline")[0] ?? join(PW, "tools", "baseline.json");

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

// ---- the comparison -----------------------------------------------------------------------------------------------------
const pw = pwChecks();
let bad = 0;
const bump = (m, k, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
// EXACT names as a multiset: each printed name must be declared as often as the old run printed it (loop variants included).
const B = JSON.parse(readFileSync(BASELINE, "utf8"));
const tot = { want: 0, ported: 0, kinds: {}, portOnly: 0 }; // the summary line over both projects
// Port-only checks (tools/port-only.json): names the port adds that no old line prints (a strengthened check beside a kept
// original). Never EXTRA or OUTSIDE; with no --range each must be declared exactly `count` times (PORT-ONLY otherwise).
const PO_FILE = join(PW, "tools", "port-only.json");
const PO = JSON.parse(readFileSync(PO_FILE, "utf8")).entries;
for (const project of Object.keys(SUITES)) {
	const ents = B.entries.filter((e) => e.project === project);
	const inR = (e) => !RANGES.length || RANGES.some((r) => basename(r.file) === e.file && e.line >= r.from && e.line <= r.to);
	const wantAll = new Map(), wantR = new Map(), where = new Map();
	for (const e of ents) { bump(wantAll, e.name); if (inR(e)) { bump(wantR, e.name); if (!where.has(e.name)) where.set(e.name, new Set()); where.get(e.name).add(`${e.file}:${e.line}`); } }
	const have = new Map(), haveAt = new Map();
	for (const c of pw.filter((x) => x.project === project && !SELF.test(x.name))) { bump(have, c.name); if (!haveAt.has(c.name)) haveAt.set(c.name, []); haveAt.get(c.name).push(c.where); }
	const strict = !RANGES.length || PWF.length > 0; // with a range but no --pw filter, other packages' specs are in `have`
	const out = []; let wantN = 0, ported = 0;
	if (ents.length !== B.counts?.[project]) out.push(`   RECORD  tools/baseline.json holds ${ents.length} ${project} entries, its counts say ${B.counts?.[project]}: a check was taken out of (or put into) the record`);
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
console.log(`parity: ${RANGES.length ? "slice" : "whole port"} ${fmt(tot.ported)} of ${fmt(tot.want)} ported, ${["record", "missing", "short", "over", "extra", "outside", "port-only"].map((k) => `${tot.kinds[k] ?? 0} ${k}`).join(", ")}; ${tot.portOnly} port-only check(s) declared (tools/port-only.json)`);
console.log(bad ? `parity: ${bad} differences` : "parity: OK for the selected slice");
process.exit(Math.min(bad, 255));
