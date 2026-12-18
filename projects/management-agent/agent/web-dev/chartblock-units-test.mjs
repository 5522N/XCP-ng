// chartblock-units-test.mjs: DEV ONLY. Node test of chartblock.js's pure parts (Atlas phase 2, Task 14): the spec parser, the
// provenance caption, the window, the per-view budget and the load step with a FAKE fetch (no network, no DOM, no agent).
//
//   node projects/management-agent/agent/web-dev/chartblock-units-test.mjs
//
// chartblock.js is import-clean (no DOM, timer or observer at import), so it is imported directly. The lead may fold these
// checks into web-dev/units-test.mjs at merge. Every check prints PASS/FAIL; the exit code is the number of failures.

import { coverage, coverageText } from "../web/chartblock.js";
import { brokerSeries, samplesOf } from "./chart-broker-shape.mjs";
import { parseChartSpec, chartCaption, chartWindow, fmtTimeUtc, chartScope, takeSlot, resetScope, loadChart, CHART_LIMIT, CHART_RANGES } from "../web/chartblock.js";

let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };
const J = (o) => JSON.stringify(o);

// ---- parseChartSpec ------------------------------------------------------------------------------------------------
const U = "00000011-0000-4000-8000-000000000011";
const abs = parseChartSpec(J({ series: [`vm.${U}.cpu`], from: "2026-12-14T12:00:00Z", to: "2026-12-14T18:00:00Z" }));
check("parse: the absolute form", abs && J(abs) === J({ series: [`vm.${U}.cpu`], from: "2026-12-14T12:00:00Z", to: "2026-12-14T18:00:00Z" }), J(abs));
const rel = parseChartSpec(`  ${J({ series: ["hw.inlet", "hw.ctrl"], range: "6h" })}\n`);
check("parse: the relative form (whitespace round the JSON allowed)", rel && J(rel) === J({ series: ["hw.inlet", "hw.ctrl"], range: "6h" }), J(rel));
check("parse: every range of the list", Object.keys(CHART_RANGES).join(",") === "1h,6h,24h,48h,7d,30d" && Object.keys(CHART_RANGES).every((r) => parseChartSpec(J({ series: ["hw.inlet"], range: r }))));
check("parse: an offset time is accepted (the metrics route's ISO form)", !!parseChartSpec(J({ series: ["hw.inlet"], from: "2026-12-14T12:00+01:00", to: "2026-12-14T13:00:00.500+01:00" })));
const refused = {
	"bad series (upper case)": J({ series: ["HW.inlet"], range: "6h" }),
	"bad series (a wildcard: never a chart)": J({ series: ["hw.fan.*"], range: "6h" }),
	"bad series (a comma list in one string)": J({ series: ["hw.inlet,hw.ctrl"], range: "6h" }),
	"bad series (81 characters)": J({ series: ["a".repeat(81)], range: "6h" }),
	"bad series (not a string)": J({ series: [42], range: "6h" }),
	"seven series": J({ series: ["a", "b", "c", "d", "e", "f", "g"], range: "6h" }),
	"no series": J({ series: [], range: "6h" }),
	"a repeated series": J({ series: ["hw.inlet", "hw.inlet"], range: "6h" }),
	"from >= to": J({ series: ["hw.inlet"], from: "2026-12-14T18:00:00Z", to: "2026-12-14T12:00:00Z" }),
	"from == to": J({ series: ["hw.inlet"], from: "2026-12-14T18:00:00Z", to: "2026-12-14T18:00:00Z" }),
	"a loose date (the route would drop it and use its default range)": J({ series: ["hw.inlet"], from: "2026-12-14", to: "2026-12-15" }),
	"an impossible date": J({ series: ["hw.inlet"], from: "2026-13-40T12:00:00Z", to: "2026-12-14T18:00:00Z" }),
	"only from": J({ series: ["hw.inlet"], from: "2026-12-14T12:00:00Z" }),
	"both forms at once": J({ series: ["hw.inlet"], range: "6h", from: "2026-12-14T12:00:00Z", to: "2026-12-14T18:00:00Z" }),
	"an unknown range": J({ series: ["hw.inlet"], range: "12h" }),
	"neither form": J({ series: ["hw.inlet"] }),
	"an unknown key": J({ series: ["hw.inlet"], range: "6h", colour: "red" }),
	"non-JSON": "series: hw.inlet",
	"a JSON array": J([{ series: ["hw.inlet"], range: "6h" }]),
	"JSON null": "null",
	"a prototype key": '{"series":["hw.inlet"],"range":"6h","__proto__":{"x":1}}',
	"over 2,000 characters": J({ series: ["hw.inlet"], range: "6h" }) + " ".repeat(2001),
};
for (const [why, raw] of Object.entries(refused)) check(`parse: refuses ${why}`, parseChartSpec(raw) === null, raw.slice(0, 80));
check("parse: not a string", parseChartSpec(undefined) === null && parseChartSpec({ series: ["hw.inlet"], range: "6h" }) === null);

// ---- chartCaption (UTC, so the result does not depend on the machine's zone) --------------------------------------------
const drawnAt = Date.UTC(2026, 11, 15, 18, 4, 30);
check("caption: absolute names the interval", chartCaption(abs, drawnAt) === `drawn by the console from broker data · vm.${U}.cpu · 2026.12.14 12:00–18:00 UTC`, chartCaption(abs, drawnAt));
const across = parseChartSpec(J({ series: ["hw.inlet", "hw.ctrl"], from: "2026-12-14T22:00:00Z", to: "2026-12-15T02:30:00Z" }));
check("caption: an interval across midnight names both dates", chartCaption(across, drawnAt) === "drawn by the console from broker data · hw.inlet, hw.ctrl · 2026.12.14 22:00–2026.12.15 02:30 UTC", chartCaption(across, drawnAt));
check("caption: relative says live window, drawn now HH:MM", chartCaption(rel, drawnAt) === "drawn by the console from broker data · hw.inlet, hw.ctrl · live window, drawn now 18:04 UTC", chartCaption(rel, drawnAt));
const off = parseChartSpec(J({ series: ["hw.inlet"], from: "2026-12-14T13:00+01:00", to: "2026-12-14T19:00+01:00" }));
check("caption: an offset interval is shown in UTC", chartCaption(off, drawnAt).endsWith("2026.12.14 12:00–18:00 UTC"), chartCaption(off, drawnAt));

check("axis: UTC labels (HH:MM up to 48 h, MM.DD above), as the caption", fmtTimeUtc(drawnAt, 6 * 3600_000) === "18:04" && fmtTimeUtc(drawnAt, 7 * 86_400_000) === "12.15");

// ---- chartWindow ---------------------------------------------------------------------------------------------------
const wa = chartWindow(abs, drawnAt), wr = chartWindow(rel, drawnAt);
check("window: absolute is the spec's own interval, whatever the time now", wa.from === Date.UTC(2026, 11, 14, 12) && wa.to === Date.UTC(2026, 11, 14, 18));
check("window: relative ends now and spans the range", wr.to === drawnAt && wr.from === drawnAt - 6 * 3600_000);

// ---- budget --------------------------------------------------------------------------------------------------------
const sc = chartScope();
const slots = Array.from({ length: 8 }, () => takeSlot(sc));
check("budget: CHART_LIMIT is 6", CHART_LIMIT === 6);
check("budget: the first six blocks of a scope take a slot, the 7th and later do not", J(slots) === J([true, true, true, true, true, true, false, false]), J(slots));
const gen0 = sc.gen;
resetScope(sc);
check("budget: a reset (a conversation opened) gives six slots again and a new generation", takeSlot(sc) === true && sc.used === 1 && sc.gen === gen0 + 1);

// ---- loadChart with a fake fetch -----------------------------------------------------------------------------------
const NAMES = ["hw.inlet", "hw.ctrl", `vm.${U}.cpu`];
const calls = [];
let mode = "ok";
globalThis.fetch = async (path) => {
	calls.push(String(path));
	const u = new URL(String(path), "http://agent.invalid");
	const body = mode === "error" ? { error: "metrics store unavailable" }
		: u.searchParams.get("list") === "1" ? { names: NAMES }
		: { series: u.searchParams.get("series").split(",").filter((n) => !(mode === "partial" && n === "hw.ctrl")).map((name) => ({ name, step: "raw", points: [[Date.parse(u.searchParams.get("from")), mode === "empty" ? null : 1], [Date.parse(u.searchParams.get("to")), mode === "empty" ? null : 2]] })), markers: [], labels: {} };
	// (Atlas Task 23: core.js api() reads the body as text and parses it itself, so the fake answers text() as a Response does)
	return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};
const sc2 = chartScope();
const r1 = await loadChart(rel, sc2, drawnAt);
check("load: the list is read, then ONE metrics read", calls.length === 2 && calls[0] === "/api/view/metrics?list=1" && calls[1].startsWith("/api/view/metrics?series="), J(calls));
const q = new URL(calls[1], "http://agent.invalid").searchParams;
check("load: the query asks for the spec's series, from and to as ISO (UTC), points 300",
	q.get("series") === "hw.inlet,hw.ctrl" && q.get("from") === new Date(drawnAt - 6 * 3600_000).toISOString() && q.get("to") === new Date(drawnAt).toISOString() && q.get("points") === "300", calls[1]);
check("load: the answer is drawn data with the window used", r1.state === "drawn" && r1.from === drawnAt - 6 * 3600_000 && r1.to === drawnAt && r1.answer.series.length === 2, r1.state);
await loadChart(abs, sc2, drawnAt);
check("load: the list is read once per scope", calls.filter((c) => c.endsWith("list=1")).length === 1, J(calls));
const qa = new URL(calls.at(-1), "http://agent.invalid").searchParams;
check("load: an absolute spec asks for its own interval", qa.get("from") === "2026-12-14T12:00:00.000Z" && qa.get("to") === "2026-12-14T18:00:00.000Z", calls.at(-1));
const n0 = calls.length;
const unk = await loadChart(parseChartSpec(J({ series: ["hw.inlet", `vm.${U}.gpu_temp`], range: "1h" })), sc2, drawnAt);
check("load: a series the list lacks is 'unknown' and nothing is fetched for it", unk.state === "unknown" && J(unk.unknown) === J([`vm.${U}.gpu_temp`]) && calls.length === n0, J(unk));
mode = "partial";
const pa = await loadChart(rel, sc2, drawnAt);
check("load: a series the answer did not carry is named as missing (never dropped silently)", pa.state === "drawn" && JSON.stringify(pa.missing) === JSON.stringify(["hw.ctrl"]), JSON.stringify(pa.missing));
check("load: a whole answer has nothing missing", JSON.stringify(r1.missing) === "[]", JSON.stringify(r1.missing));
mode = "empty";
const em = await loadChart(rel, sc2, drawnAt);
check("load: an answer with no value is 'empty' (shown as such, not as a flat chart)", em.state === "empty", em.state);
mode = "error";
const er = await loadChart(rel, chartScope(), drawnAt);
check("load: the store's error is 'unavailable'", er.state === "unavailable", er.state);
mode = "ok";
globalThis.fetch = async () => { throw new Error("offline"); };
const ne = await loadChart(rel, chartScope(), drawnAt);
check("load: a failed request is 'unavailable' (never thrown)", ne.state === "unavailable", ne.state);

// ---- coverage (fix round 1, review I1): buckets of the WINDOW that hold a reading, from answers shaped as the broker's ----------
// The broker gives ONE null per gap and nothing before the first or after the last reading, so counting the answer's own points
// (the old "N of M readings present") read "N of N" over a mostly empty window. Each case builds the answer with
// chart-broker-shape.mjs (metrics.ts's tier rule, withGaps and bucketPoints) and checks the figure against the window.
const NOW = Date.UTC(2026, 11, 15, 18, 0, 0), H = 3600e3, D = 86400e3, VM = `vm.${U}.cpu`;
const near = (a, b, tol) => Math.abs(a - b) <= tol;
{
	// 30 d live window, the store only holds the last 5 days (it started then): leading emptiness; and nothing in the last 6 h
	// (the VM is down now): trailing emptiness. Hourly tier, capped at 300 buckets of 2.4 h.
	const from = NOW - 30 * D, sr = brokerSeries(VM, samplesOf(VM, [[NOW - 5 * D, NOW - 6 * H]]), from, NOW, 300, NOW);
	const c = coverage(sr, from, NOW);
	const naive = sr.points.filter((p) => p[1] !== null).length + " of " + sr.points.length;
	check("coverage: leading and trailing emptiness count as empty buckets (30 d, data on 4.75 days)", sr.step === "1h" && c.expected === 300 && near(c.present, 300 * 4.75 / 30, 2), `${c.present} of ${c.expected} (the old figure: ${naive})`);
}
{
	// 7 d window over a VM that was down for three days in the middle: ONE null in the answer, three sevenths of the buckets empty.
	const from = NOW - 7 * D, sr = brokerSeries(VM, samplesOf(VM, [[from, from + 2 * D], [from + 5 * D, NOW]]), from, NOW, 300, NOW);
	const c = coverage(sr, from, NOW);
	check("coverage: a long internal gap (3 of 7 days) is that share of empty buckets, though the answer holds one null", sr.points.filter((p) => p[1] === null).length === 1 && near(c.present / c.expected, 4 / 7, 0.01), `${c.present} of ${c.expected}`);
}
{
	// A raw window: 6 h of hardware readings every 30 s, a 1 h hole: uncapped raw rows (720 > 300: capped to 72 s buckets).
	const from = NOW - 6 * H, sr = brokerSeries("hw.inlet", samplesOf("hw.inlet", [[from, from + 2 * H], [from + 3 * H, NOW]]), from, NOW, 300, NOW);
	const c = coverage(sr, from, NOW);
	check("coverage: a raw window (6 h, a 1 h hole) is 5/6 of its buckets", sr.step === "raw" && c.expected === 300 && near(c.present, 250, 2), `${c.present} of ${c.expected}, ${c.width / 1000} s buckets`);
	// The same, 1 h only and whole: uncapped raw rows every 30 s (120 points), 30 s buckets: all present.
	const f1 = NOW - H, s1 = brokerSeries("hw.inlet", samplesOf("hw.inlet", [[f1, NOW]]), f1, NOW, 300, NOW), c1 = coverage(s1, f1, NOW);
	check("coverage: a whole raw hour is every bucket", s1.step === "raw" && c1.width === 30e3 && c1.expected === 121 && c1.present === 121, `${c1.present} of ${c1.expected}`);
	// A raw VM series with only ONE reading: no spacing to measure, so the vm.* cadence (60 s) is the bucket.
	const s2 = brokerSeries(VM, samplesOf(VM, [[NOW - 30e3, NOW]]), f1, NOW, 300, NOW), c2 = coverage(s2, f1, NOW);
	check("coverage: a lone raw reading uses the vm.* cadence (60 s)", c2.width === 60e3 && c2.present === 1 && c2.expected === 61, `${c2.present} of ${c2.expected}, ${c2.width} ms`);
}
{
	// A 5-minute window: 12 h three days ago (older than the raw tier), 144 rollup rows uncapped, a 2 h hole.
	const to = NOW - 3 * D, from = to - 12 * H, sr = brokerSeries("hw.ctrl", samplesOf("hw.ctrl", [[from, from + 5 * H], [from + 7 * H, to]]), from, to, 300, NOW);
	const c = coverage(sr, from, to);
	check("coverage: a 5-minute window (12 h, a 2 h hole) counts 5-minute buckets", sr.step === "5m" && c.width === 300e3 && c.expected === 145 && near(c.present, 121, 2), `${c.present} of ${c.expected}`);
	check("coverage: the words say buckets, their width and the window's count", coverageText([{ c, label: "hw.ctrl" }]) === `readings in ${c.present} of 145 5-minute buckets`, coverageText([{ c, label: "hw.ctrl" }]));
}
{
	// An absolute window reaching into the future: the future part is empty buckets, not left out.
	const from = NOW - 3 * H, to = NOW + 3 * H, sr = brokerSeries("hw.inlet", samplesOf("hw.inlet", [[from, NOW]]), from, to, 300, NOW);
	const c = coverage(sr, from, to);
	check("coverage: a window reaching past now counts its future half as empty", near(c.present / c.expected, 0.5, 0.01), `${c.present} of ${c.expected}`);
}
// Fix round 2 (re-review I1): a clock OFF the sample grid, with no sample at NOW. The window's last bucket is then only part of a
// bucket (a few seconds) and no reading can be in it: it must not count as missing. A complete store reads N of N in every tier.
{
	const OFF = NOW + 17_431; // 18:00:17.431, the re-review's probe
	const full = (name, from, to, now = OFF) => { const sr = brokerSeries(name, samplesOf(name, [[from - 3 * D, now]]), from, to, 300, now); return { sr, c: coverage(sr, from, to) }; };
	const r30 = full("hw.inlet", OFF - H, OFF);
	check("coverage (off grid): a complete raw hour at 30 s reads all of it", r30.sr.step === "raw" && r30.sr.points.at(-1)[0] < OFF && r30.c.present === r30.c.expected && r30.c.expected === 120, `${r30.c.present} of ${r30.c.expected}`);
	const r60 = full(VM, OFF - H, OFF);
	check("coverage (off grid): a complete raw hour at 60 s reads all of it", r60.sr.step === "raw" && r60.c.present === r60.c.expected && r60.c.expected === 60, `${r60.c.present} of ${r60.c.expected}`);
	const r6 = full("hw.inlet", OFF - 6 * H, OFF);
	check("coverage (off grid): a complete capped raw window (6 h) reads all of it", r6.c.present === r6.c.expected && r6.c.expected >= 299, `${r6.c.present} of ${r6.c.expected}`);
	const to5 = OFF - 3 * D, r5 = full("hw.ctrl", to5 - 12 * H, to5);
	check("coverage (off grid): a complete 5-minute window reads all of it", r5.sr.step === "5m" && r5.c.present === r5.c.expected && r5.c.expected === 144, `${r5.c.present} of ${r5.c.expected}`);
	const toH = OFF - 120 * D, rH = full(VM, toH - 10 * D, toH);
	check("coverage (off grid): a complete uncapped hourly window (an old VM series) reads all of it", rH.sr.step === "1h" && rH.sr.points.length <= 300 && rH.c.present === rH.c.expected && rH.c.expected === 240, `${rH.c.present} of ${rH.c.expected}`);
	const rC = full(VM, OFF - 30 * D, OFF);
	check("coverage (off grid): a complete capped hourly window (30 d) reads all of it", rC.sr.step === "1h" && rC.c.present === rC.c.expected && rC.c.expected >= 299, `${rC.c.present} of ${rC.c.expected}`);
	// The rule does not hide real emptiness: the same raw hour with its last 10 minutes missing still says so.
	const gap = brokerSeries("hw.inlet", samplesOf("hw.inlet", [[OFF - 2 * H, OFF - 10 * 60e3]]), OFF - H, OFF, 300, OFF), cg = coverage(gap, OFF - H, OFF);
	check("coverage (off grid): a trailing 10-minute hole is still counted (100 of 120)", cg.expected === 120 && cg.present === 100, `${cg.present} of ${cg.expected}`);
}
check("coverage: series that differ are named each", /^readings: a 2 of 4 .* · b 4 of 4 /.test(coverageText([{ c: { present: 2, expected: 4, width: 30e3 }, label: "a" }, { c: { present: 4, expected: 4, width: 30e3 }, label: "b" }])), coverageText([{ c: { present: 2, expected: 4, width: 30e3 }, label: "a" }, { c: { present: 4, expected: 4, width: 30e3 }, label: "b" }]));

console.log(`${failures ? "FAIL" : "PASS"} chartblock units: ${failures} failure(s)`);
process.exit(failures);
