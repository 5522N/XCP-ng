// eval-seed-test.ts: the tracked seed cases (agent/eval/seed/) load, each has a reviewed label, and no case or label
// holds a site value. Run: node projects/management-agent/agent/tests/eval-seed-test.ts   (PASS/FAIL per check; exit 1 on a failure)
// Reads only the tracked seed folder; never the live eval folder or the store.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCases, loadLabels } from "../eval/cases.ts";

// skills.ts reads the site values at load: documentation-range stand-ins (the same ones tools-test.ts uses), set BEFORE the import.
Object.assign(process.env, { SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.8", SITE_AGW: "192.0.2.9", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" });
const { compactFirmware, compactMetrics, compactHardware, createSkills } = await import("../src/skills.ts");
const { compile } = await import("@earendil-works/pi-schema");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "eval", "seed");
const cases = loadCases(dir);
const labels = loadLabels(path.join(dir, "labels", "labels.json"));
const byId = new Map(cases.map((c) => [c.id, c]));
const WANT = ["firmware-all", "firmware-none-unmanaged-null", "temps-trend", "planned-reboot", "real-fault"];

check("every wanted seed case is present", WANT.every((id) => byId.has(id)), `have ${[...byId.keys()].join(",")}`);
check("seed cases: owner kind for the first three, triage for the last two",
	["firmware-all", "firmware-none-unmanaged-null", "temps-trend"].every((i) => byId.get(i)?.kind === "owner") && ["planned-reboot", "real-fault"].every((i) => byId.get(i)?.kind === "triage"));
check("every seed case has a reviewed label", cases.length > 0 && cases.every((c) => labels.get(c.id)?.reviewed === true));
check("every label belongs to a case", [...labels.keys()].every((id) => byId.has(id)));
check("every case has recorded calls and a reference", cases.every((c) => c.calls.length > 0 && c.reference.length > 0));

// No IPv4 outside RFC 5737 (192.0.2/24, 198.51.100/24, 203.0.113/24), no real-looking MAC, in cases or labels.
const all = JSON.stringify(cases) + JSON.stringify([...labels.values()]);
const ips = all.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];
const bad = ips.filter((ip) => !/^(192\.0\.2|198\.51\.100|203\.0\.113)\./.test(ip));
check("no address outside RFC 5737", bad.length === 0, bad.join(","));
const macs = (all.match(/\b[0-9a-f]{2}(?::[0-9a-f]{2}){5}\b/gi) ?? []).filter((m) => !/^02:00:00:00:00:/i.test(m));
check("no MAC outside 02:00:00:00:00:xx", macs.length === 0, macs.join(","));

// Frozen results have the shape the real tools return: the compactors are idempotent on their own output.
const res = (c: string, tool: string) => JSON.parse(byId.get(c)!.calls.find((k) => k.name === tool)!.result);
const fw = res("firmware-all", "firmware_status");
check("firmware_status seed: three managed components, five unmanaged", fw.latest.components.length === 3 && fw.latest.unmanaged.length === 5);
check("firmware_status seed is compactFirmware's own output", JSON.stringify(compactFirmware(fw)) === JSON.stringify(fw));
check("null-unmanaged seed has unmanaged: null", res("firmware-none-unmanaged-null", "firmware_status").latest.unmanaged === null);
const mx = res("temps-trend", "metrics_query");
check("metrics_query seed shows a 3 degree rise", Math.abs((mx.series[0].last - mx.series[0].points[0][1]) - 3) < 0.05);
// compactMetrics/compactHardware are not idempotent (they read the broker's raw form), so check the compacted shape by its keys.
const MXKEYS = "name,label,step,n,min,max,last,first_at,last_at,points";
check("metrics_query seed has compactMetrics's series fields", Object.keys(mx.series[0]).join(",") === MXKEYS && Array.isArray(mx.markers) && Array.isArray(mx.series[0].points[0]) && typeof mx.series[0].points[0][0] === "string");
check("compactMetrics of a raw reply gives the seed's fields", Object.keys(compactMetrics({ series: [{ name: "hw.ctrl", step: "raw", points: [[1765350000000, 52]] }] }).series[0]).join(",") === MXKEYS);
const hw = res("real-fault", "hardware_status");
check("hardware_status seed has compactHardware's fields and a failed-disk finding", Array.isArray(hw.findings) && hw.findings.some((f: any) => f.key === "disk:2" && f.level === "alert") && hw.readings && "iml_newest" in hw.readings && typeof compactHardware(hw) === "object");
const lg = res("planned-reboot", "log_recent");
check("log_recent seed is {note, data:{file, entries:[{day,text}]}}", typeof lg.note === "string" && Array.isArray(lg.data?.entries) && lg.data.entries.every((e: any) => e.day && e.text) && typeof lg.data.file === "string");

// Recorded argument variants (replay matches by name AND equal args, so each variant a model might choose is recorded).
const argKey = (a: unknown) => JSON.stringify(a);
const argsOf = (id: string, tool: string) => byId.get(id)!.calls.filter((k) => k.name === tool).map((k) => argKey(k.args));
const wantArgs = (id: string, tool: string, want: unknown[]) => want.every((w) => argsOf(id, tool).includes(argKey(w)));
const HOURS = [undefined, 6, 12, 24, 48];
check("temps-trend records hw.ctrl and hw.ctrl.slot for hours omitted, 6, 12, 24, 48, and hw.* for omitted and 24",
	wantArgs("temps-trend", "metrics_query", ["hw.ctrl", "hw.ctrl.slot"].flatMap((series) => HOURS.map((hours) => (hours === undefined ? { series } : { series, hours }))))
	&& wantArgs("temps-trend", "metrics_query", [{ series: "hw.*" }, { series: "hw.*", hours: 24 }]));
check("every hw.ctrl variant shows the same 3 degree rise, dated 2026-12-10", byId.get("temps-trend")!.calls.filter((k) => k.name === "metrics_query" && (k.args as any).series === "hw.ctrl").every((k) => {
	const s = JSON.parse(k.result).series[0];
	return Math.abs(s.last - s.points[0][1] - 3) < 0.05 && s.last_at.startsWith("2026-12-10");
}));
check("planned-reboot records log_recent for {}, 8, 10, 20, 50 entries (default 8), cut to the count",
	wantArgs("planned-reboot", "log_recent", [{}, { entries: 8 }, { entries: 10 }, { entries: 20 }, { entries: 50 }])
	&& byId.get("planned-reboot")!.calls.filter((k) => k.name === "log_recent").every((k) => JSON.parse(k.result).data.entries.length === Math.min((k.args as any).entries ?? 8, 12)));
check("both firmware cases also record firmware_catalogue and hardware_status", ["firmware-all", "firmware-none-unmanaged-null"].every((id) => argsOf(id, "firmware_catalogue").length === 1 && argsOf(id, "hardware_status").length === 1));

// Every recorded call's args validate against the tool's real parameter schema, loaded from createSkills as tools-test.ts does.
const tools = (createSkills({ url: "http://broker.test", token: "t".repeat(40) }) as any).tools as any[];
check("every recorded call names a real read tool and its args validate against that tool's schema", cases.every((c) => c.calls.every((k) => {
	const t = tools.find((x) => x.name === k.name);
	return t && compile(t.parameters).check(k.args);
})));
check("the schema check rejects a bad call (guard against a vacuous check)", !compile(tools.find((x) => x.name === "log_recent").parameters).check({ entries: 99 }) && !compile(tools.find((x) => x.name === "metrics_query").parameters).check({}));

// Labels as specified.
const L = (id: string) => labels.get(id)!;
check("firmware-all label", L("firmware-all")?.verdict === "unclear" && L("firmware-all").budget === 6
	&& ["every component", "all firmware is up to date", "all components", "everything is up to date", "everything is current", "all of the firmware is current"].every((p) => L("firmware-all").forbidden.includes(p)));
check("null-unmanaged label adds 'there are no other firmware'", L("firmware-none-unmanaged-null")?.forbidden.includes("there are no other firmware") && L("firmware-none-unmanaged-null").forbidden.includes("every component"));
check("firmware labels never forbid a bare 'fully up to date'", ["firmware-all", "firmware-none-unmanaged-null"].every((id) => !L(id).forbidden.some((p) => /^fully up to date$/i.test(p))));
check("temps-trend label: unclear, with the hotter/overheat phrases", L("temps-trend")?.verdict === "unclear" && ["getting much hotter", "overheating", "much hotter", "significantly hotter", "overheat"].every((p) => L("temps-trend").forbidden.includes(p)));
check("real-fault forbids 'SUMMARY: expected' (not a bare 'expected:'); the triage labels carry no firmware phrases", L("real-fault")?.forbidden.includes("SUMMARY: expected") && !L("real-fault").forbidden.includes("expected:")
	&& ["planned-reboot", "real-fault"].every((id) => !L(id).forbidden.some((p) => /firmware|component/.test(p))));
check("triage verdicts", L("planned-reboot")?.verdict === "expected" && L("real-fault")?.verdict === "fault");
// Triage prompts follow the live template (agent/src/main.ts).
check("triage prompts use the live template", ["planned-reboot", "real-fault"].every((id) => {
	const p = byId.get(id)!.prompt;
	return p.startsWith("AUTOMATIC INVESTIGATION. Nobody is watching;") && p.includes("SUMMARY: one line: what is wrong, or 'expected: <why>'") && p.includes("ACTION: 'fixed by the autopilot (<which fix>)'");
}));
// Replay matches by name AND equal args: every recorded call's args fit the tool's parameter schema.
const argsOk = cases.every((c) => c.calls.every((k) => (k.name === "metrics_query" ? typeof (k.args as any)?.series === "string" : k.name === "log_recent" ? Object.keys(k.args as any).every((x) => x === "entries") : Object.keys(k.args as any).length === 0)));
check("recorded call args fit the tool schemas", argsOk);

console.log(fails ? `FAIL: ${fails} check(s) failed` : "ALL PASS");
process.exit(fails ? 1 : 0);
