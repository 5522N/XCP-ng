// compaction-test.ts: unit tests for the compaction thresholds (src/compaction.ts) and for model.sh's validation of
// AGENT_COMPACT_RESERVE / _BACKGROUND / _KEEP_RECENT (model.sh is run on temporary conf files via MODEL_CONF).
// No broker, no model, no host, no Docker.
// Run: node projects/management-agent/agent/tests/compaction-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_BACKGROUND, DEFAULT_KEEP_RECENT, DEFAULT_RESERVE, compactionLine, compactionThresholds, resolveCompaction } from "../src/compaction.ts";
import { resolveIdleCompact } from "../src/compactor.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const throws = (f: () => unknown, re: RegExp) => { try { f(); return false; } catch (e) { return re.test(String((e as Error).message)); } };
const here = dirname(fileURLToPath(import.meta.url));

// --- arithmetic ---
const t = compactionThresholds(65536, 12288, 12288);
check("thresholds: blocking = context - reserve, background = blocking - background (53248 / 40960)", t.blocking === 53248 && t.background === 40960, JSON.stringify(t));
check("thresholds: background 0 turns background compaction off (reported as 0)", compactionThresholds(65536, 12288, 0).background === 0 && compactionThresholds(65536, 12288, 0).blocking === 53248);
const old = compactionThresholds(65536, 16384, 32768);
check("thresholds: pi-durable's own defaults reproduce the 16384 that compacted too often", old.blocking === 49152 && old.background === 16384, JSON.stringify(old));

// --- defaults ---
check("defaults are 12288 / 12288 / 20000", DEFAULT_RESERVE === 12288 && DEFAULT_BACKGROUND === 12288 && DEFAULT_KEEP_RECENT === 20000);
const d = resolveCompaction(65536, 8192);
check("unset values take the defaults", d.reserveTokens === 12288 && d.backgroundTokens === 12288 && d.keepRecentTokens === 20000, JSON.stringify(d));
check("empty strings take the defaults", resolveCompaction(65536, 8192, { reserve: "", background: "", keepRecent: "" }).reserveTokens === 12288);
const given = resolveCompaction(65536, 8192, { reserve: "10000", background: 0, keepRecent: "5000" });
check("given values (strings or numbers) are used", given.reserveTokens === 10000 && given.backgroundTokens === 0 && given.keepRecentTokens === 5000, JSON.stringify(given));
check("the start-up line names both thresholds and the context", compactionLine(65536, d) === "compaction: blocking at 53248, background at 40960 tokens (context 65536), keep recent 20000", compactionLine(65536, d));
check("the start-up line says so when background compaction is off", /background off/.test(compactionLine(65536, given)));

// --- refusals (TypeScript) ---
check("refuses a reserve below the longest reply", throws(() => resolveCompaction(65536, 8192, { reserve: "8191" }), /RESERVE.*at least the longest reply/));
check("accepts a reserve equal to the longest reply", resolveCompaction(65536, 8192, { reserve: "8192" }).reserveTokens === 8192);
check("refuses reserve + background at the context", throws(() => resolveCompaction(65536, 8192, { reserve: "30000", background: "35536" }), /below the context window/));
check("accepts reserve + background one below the context", resolveCompaction(65536, 8192, { reserve: "30000", background: "35535", keepRecent: "1000" }).backgroundTokens === 35535);
check("refuses keep-recent at the blocking line", throws(() => resolveCompaction(65536, 8192, { keepRecent: "53248" }), /KEEP_RECENT.*blocking/));
for (const bad of ["12.5", "-1", "1e4", "abc", "0x10"]) {
	check(`refuses a non-integer reserve "${bad}"`, throws(() => resolveCompaction(65536, 8192, { reserve: bad }), /whole number/));
}
check("refuses a non-integer background and keep-recent", throws(() => resolveCompaction(65536, 8192, { background: "1.5" }), /BACKGROUND.*whole number/) && throws(() => resolveCompaction(65536, 8192, { keepRecent: "-5" }), /KEEP_RECENT.*whole number/));

// --- model.sh on temporary conf files ---
const dir = mkdtempSync(join(tmpdir(), "compaction-test-"));
let n = 0;
/** Run model.sh on a conf made of `lines` (AGENT_MODEL always present); print the three values on success. */
const sh = (lines: string[], env: Record<string, string> = {}) => {
	const f = join(dir, `m${n++}.conf`);
	writeFileSync(f, ["AGENT_MODEL=test:1", ...lines].join("\n") + "\n");
	const r = spawnSync("zsh", ["-c", 'source "$1" || exit 1; print -r -- "$AGENT_COMPACT_RESERVE $AGENT_COMPACT_BACKGROUND $AGENT_COMPACT_KEEP_RECENT"', "x", join(here, "../model.sh")],
		{ env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", MODEL_CONF: f, ...env }, encoding: "utf8" });
	return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr };
};
try {
	check("model.sh: no AGENT_COMPACT lines gives the defaults", sh([]).out === "12288 12288 20000");
	check("model.sh: values from the file are passed through", sh(["AGENT_COMPACT_RESERVE=10000", "AGENT_COMPACT_BACKGROUND=0", "AGENT_COMPACT_KEEP_RECENT=5000"]).out === "10000 0 5000");
	check("model.sh: the environment wins over the file", sh(["AGENT_COMPACT_RESERVE=10000"], { AGENT_COMPACT_RESERVE: "9000" }).out === "9000 12288 20000");
	const r1 = sh(["AGENT_COMPACT_RESERVE=8191"]);
	check("model.sh: refuses a reserve below AGENT_MODEL_MAX_TOKENS", !r1.ok && /AGENT_COMPACT_RESERVE.*at least AGENT_MODEL_MAX_TOKENS/.test(r1.err), r1.err);
	check("model.sh: a reserve equal to the longest reply is accepted", sh(["AGENT_COMPACT_RESERVE=8192", "AGENT_COMPACT_KEEP_RECENT=20000"]).ok);
	const r2 = sh(["AGENT_COMPACT_RESERVE=30000", "AGENT_COMPACT_BACKGROUND=35536"]);
	check("model.sh: refuses reserve + background >= context", !r2.ok && /below AGENT_MODEL_CONTEXT/.test(r2.err), r2.err);
	check("model.sh: reserve + background one below the context is accepted", sh(["AGENT_COMPACT_RESERVE=30000", "AGENT_COMPACT_BACKGROUND=35535", "AGENT_COMPACT_KEEP_RECENT=1000"]).ok);
	const r3 = sh(["AGENT_COMPACT_KEEP_RECENT=53248"]);
	check("model.sh: refuses keep-recent at the blocking line", !r3.ok && /KEEP_RECENT.*blocking line/.test(r3.err), r3.err);
	for (const [k, v] of [["RESERVE", "12.5"], ["BACKGROUND", "-1"], ["KEEP_RECENT", "abc"], ["RESERVE", "1e4"]] as const) {
		const r = sh([`AGENT_COMPACT_${k}=${v}`]);
		check(`model.sh: refuses a non-integer ${k} "${v}"`, !r.ok && new RegExp(`AGENT_COMPACT_${k}.*whole number`).test(r.err), r.err);
	}
	// AGENT_IDLE_COMPACT (Wave 1 speed task 2, src/compactor.ts): accepted by the line rule, default 1, only 0 or 1.
	const idle = (lines: string[], env: Record<string, string> = {}) => {
		const f = join(dir, `m${n++}.conf`);
		writeFileSync(f, ["AGENT_MODEL=test:1", ...lines].join("\n") + "\n");
		const r = spawnSync("zsh", ["-c", 'source "$1" || exit 1; print -r -- "$AGENT_IDLE_COMPACT"', "x", join(here, "../model.sh")],
			{ env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", MODEL_CONF: f, ...env }, encoding: "utf8" });
		return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr };
	};
	check("model.sh: AGENT_IDLE_COMPACT defaults to 1 (on)", idle([]).out === "1");
	check("model.sh: an AGENT_IDLE_COMPACT=0 line is accepted and passed through", idle(["AGENT_IDLE_COMPACT=0"]).ok && idle(["AGENT_IDLE_COMPACT=0"]).out === "0");
	const ri = idle(["AGENT_IDLE_COMPACT=yes"]);
	check("model.sh: refuses an AGENT_IDLE_COMPACT other than 0 or 1", !ri.ok && /AGENT_IDLE_COMPACT.*0 or 1/.test(ri.err), ri.err);
	const both = (lines: string[]) => {
		const f = join(dir, `m${n++}.conf`);
		writeFileSync(f, ["AGENT_MODEL=test:1", ...lines].join("\n") + "\n");
		const r = spawnSync("zsh", ["-c", 'source "$1" || exit 1; print -r -- "$AGENT_IDLE_COMPACT_THRESHOLD $AGENT_IDLE_COMPACT_IDLE_S"', "x", join(here, "../model.sh")],
			{ env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", MODEL_CONF: f }, encoding: "utf8" });
		return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr };
	};
	check("model.sh: AGENT_IDLE_COMPACT_THRESHOLD and _IDLE_S default to 32768 and 300", both([]).out === "32768 300");
	check("model.sh: configured values are passed through", both(["AGENT_IDLE_COMPACT_THRESHOLD=40000", "AGENT_IDLE_COMPACT_IDLE_S=600"]).out === "40000 600");
	for (const [k, v, re] of [["THRESHOLD", "3e4", /THRESHOLD.*whole number/], ["THRESHOLD", "-5", /THRESHOLD.*whole number/], ["IDLE_S", "1.5", /IDLE_S.*30 to 86400/], ["IDLE_S", "29", /IDLE_S.*30 to 86400/], ["IDLE_S", "86401", /IDLE_S.*30 to 86400/]] as const) {
		const r = both([`AGENT_IDLE_COMPACT_${k}=${v}`]);
		check(`model.sh: refuses AGENT_IDLE_COMPACT_${k}=${v}`, !r.ok && re.test(r.err), r.err);
	}
	// The same values must agree between the shell and the TypeScript rules (resolveIdleCompact).
	for (const [t, i] of [["32768", "300"], ["1", "30"], ["0", "86400"], ["3e4", "300"], ["32768", "29"], ["32768", "86401"], ["032768", "0300"]]) {
		let ts = true; try { resolveIdleCompact({ threshold: t, idleS: i }, 20000); } catch { ts = false; }
		const sh2 = both([`AGENT_IDLE_COMPACT_THRESHOLD=${t}`, `AGENT_IDLE_COMPACT_IDLE_S=${i}`]).ok;
		check(`idle settings: shell and TypeScript agree on threshold ${t}, idle ${i}`, ts === sh2, `ts ${ts}, sh ${sh2}`);
	}
	check("model.sh: the example file passes (it lists AGENT_IDLE_COMPACT)", spawnSync("zsh", ["-c", 'source "$1"', "x", join(here, "../model.sh")], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", MODEL_CONF: join(here, "../model.conf.example") } }).status === 0);
	const r4 = sh(["AGENT_COMPACT_RESERVE=010000"]);
	check("model.sh: a leading zero is read as base ten, not octal", r4.ok && r4.out.startsWith("010000"), r4.err);
	// The same combinations must agree between the shell and the TypeScript rules.
	const cases: [string, string, string][] = [["12288", "12288", "20000"], ["8192", "0", "0"], ["8191", "0", "0"], ["30000", "35536", "0"], ["12288", "12288", "53248"], ["12288", "12288", "53247"]];
	for (const [r, b, k] of cases) {
		let ts = true; try { resolveCompaction(65536, 8192, { reserve: r, background: b, keepRecent: k }); } catch { ts = false; }
		const s = sh([`AGENT_COMPACT_RESERVE=${r}`, `AGENT_COMPACT_BACKGROUND=${b}`, `AGENT_COMPACT_KEEP_RECENT=${k}`]).ok;
		check(`shell and TypeScript agree on reserve ${r}, background ${b}, keep ${k}`, ts === s, `ts ${ts}, sh ${s}`);
	}
} finally { rmSync(dir, { recursive: true, force: true }); }

// --- wiring: every file that carries the keys names all three (a miss here is a silent default at deploy) ---
const rd = (f: string) => readFileSync(join(here, "..", f), "utf8");
for (const k of ["AGENT_COMPACT_RESERVE", "AGENT_COMPACT_BACKGROUND", "AGENT_COMPACT_KEEP_RECENT"]) {
	check(`${k} is exported by up.sh, passed by compose.yaml and documented in model.conf.example`, rd("up.sh").includes(k) && rd("compose.yaml").includes(k) && /^AGENT_COMPACT_/m.test(rd("model.conf.example")) && rd("model.conf.example").includes(k));
}
check("main.ts passes settings.compaction to the harness", /compaction: COMPACTION/.test(rd("src/main.ts")) && /compactionLine\(/.test(rd("src/main.ts")));

console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
process.exit(fails ? 1 : 0);
