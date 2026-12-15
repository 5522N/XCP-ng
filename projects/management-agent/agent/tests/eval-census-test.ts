// eval-census-test.ts: the matcher census (RSI R1 Task 1, experiment E6; agent/eval/match-census.ts). Offline: scratch
// folders only, a memory copy written by the broker's own store with a fake clock, world snapshots written by world.ts
// saveWorld, fixture names (web-01, web-010) and RFC 5737 addresses. No model, broker, network or Keychain.
// Run: node projects/management-agent/agent/tests/eval-census-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// replay.ts (the prompt parser) loads site.ts through skills.ts: documentation values only, set BEFORE the dynamic imports.
Object.assign(process.env, { SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.8", SITE_AGW: "192.0.2.9", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" });
const { createMemory } = await import("../../broker/memory.ts");
const { loadMemoryCopy } = await import("../eval/memory-asof.ts");
const { parseTriagePrompt } = await import("../eval/replay.ts");
const { census, censusTotals, nameInText, main } = await import("../eval/match-census.ts");
const { triagePrompt } = await import("../src/triage-prompt.ts");
const { recordAlert } = await import("../src/ledger.ts");
const { saveWorld } = await import("../src/world.ts");
const { saveCase } = await import("../eval/cases.ts");
import type { Case } from "../eval/cases.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const J = (v: unknown) => JSON.stringify(v);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "r1t1-census-"));

// ---- the ledger ids the live agent would have given (ledger.ts recordAlert, not a hand-built hash) ----------------------
const T_DISK = "disk nearly full on web-01 (91 %)";
const T_UNIT = "unit nginx.service failed on web-01";
const T_GUARD = "guard G2 web-01: pause (probe seen)";
const ledgerId = (duty: string, ev: { text: string; scope?: string; subject?: string }) => recordAlert({ byId: {} } as any, duty, { level: "alert", ...ev } as any, Date.parse("2026-12-05T10:00:00Z")).id;
const FP_HOST = ledgerId("health", { text: T_DISK });                                          // an unscoped alert
const FP_VM = ledgerId("inventory", { text: T_UNIT, scope: "web-01", subject: "web-01" });      // duties.ts diff(..., "vm") shape
const FP_GUARD = ledgerId("guard", { text: T_GUARD, scope: "web-01", subject: "G2" });          // subject not in the scope

// ---- the memory copy ---------------------------------------------------------------------------------------------------
let now = new Date("2026-12-01T10:00:00.000Z");
const store = createMemory(path.join(tmp, "store"), { now: () => now, scrub: (t) => t, planExists: () => true });
const body = (match: object, title: string) => ({ match, title, cause: `${title} cause.`, fix: `${title} fix.`, plans: [], refs: [] });
store.append("entry", body({ duty: "health", pattern: "disk nearly full*" }, "Disk lesson"), { author: "claude-code" });       // m1 pattern
store.append("entry", body({ fingerprints: [FP_VM] }, "Unit lesson"), { author: "claude-code" });                               // m2 per-VM fp
store.append("entry", body({ fingerprints: [FP_GUARD] }, "Guard lesson"), { author: "claude-code" });                           // m3 guard fp
store.append("entry", body({ fingerprints: [FP_HOST] }, "Host fp lesson"), { author: "claude-code" });                          // m4 host fp
store.append("entry", body({ duty: "logs", pattern: "never seen*" }, "Dead lesson"), { author: "claude-code" });                 // m5 nothing
now = new Date("2026-12-02T10:00:00.000Z");
store.append("retract", null, { author: "claude-code", target: "m5", reason: "test" });                                         // m6 retracts m5
const copy = path.join(tmp, "entries-copy.jsonl");
fs.copyFileSync(store.entriesFile, copy);
const entries = loadMemoryCopy(copy);

// ---- cases and worlds ----------------------------------------------------------------------------------------------------
const UUID_A = "11111111-1111-4111-8111-111111111111", UUID_B = "22222222-2222-4222-8222-222222222222";
const worldDir = path.join(tmp, "world");
await saveWorld(worldDir, "501", { version: 1, at: "2026-12-05T10:00:00.000Z", conversation: "incident-inventory-1",
	verbs: { vms: { ok: true, body: [{ name: "web-01", uuid: UUID_A, tags: [] }, { name: "web-010", uuid: UUID_B, tags: [] }] } }, dropped: [], ms: 1 });
// A world record written since R1 (alerts with the exact ledger fingerprint and VM), for the guard case.
await saveWorld(worldDir, "502", { version: 1, at: "2026-12-05T10:00:00.000Z", conversation: "incident-guard-1",
	verbs: { vms: { ok: true, body: [{ name: "web-01", uuid: UUID_A, tags: [] }] } }, dropped: [], ms: 1,
	alerts: [{ duty: "guard", text: T_GUARD, scope: "web-01", vm: UUID_A, fp: FP_GUARD }] });
// An old record (no alerts) for a guard case: its subject (the rule) cannot be rebuilt.
await saveWorld(worldDir, "506", { version: 1, at: "2026-12-05T10:00:00.000Z", conversation: "incident-guard-2",
	verbs: { vms: { ok: true, body: [{ name: "web-01", uuid: UUID_A, tags: [] }] } }, dropped: [], ms: 1 });
const prompt = (alerts: { duty: string; text: string }[]) => triagePrompt(alerts.map((a) => ({ at: "2026-12-05T10:00:00.000Z", ...a })), 0, "CONTEXT (read by code)\n== LOCKS ==\nnone");
const tc = (id: string, alerts: { duty: string; text: string }[], extra: Partial<Case> = {}): Case => ({ id, kind: "triage", source: id.slice(2), prompt: prompt(alerts), calls: [], reference: "SUMMARY: expected", ...extra });
const cases: Case[] = [
	tc("t-500", [{ duty: "health", text: T_DISK }]),                                                              // m1 pattern, m4 host fp
	tc("t-501", [{ duty: "inventory", text: T_UNIT }], { world: "501", meta: { conversation: "incident-inventory-1" } }), // m2 per VM (world names)
	tc("t-502", [{ duty: "guard", text: T_GUARD }], { world: "502", meta: { conversation: "incident-guard-1" } }),   // m3: recorded fp
	{ id: "o-1", kind: "owner", source: "seed", prompt: "disk nearly full on web-01?", calls: [], reference: "" },     // owner: no alerts
];
check("fixture prompts parse (three triage cases with alerts)", cases.filter((c) => c.kind === "triage" && parseTriagePrompt(c.prompt)?.alerts.length).length === 3);

// ---- the census ----------------------------------------------------------------------------------------------------------
const rows = census(cases, entries, worldDir, parseTriagePrompt as any);
const row = (id: string) => rows.find((r) => r.id === id);
check("current entries only: m1-m4 (m5 retracted)", rows.map((r) => r.id).join() === "m1,m2,m3,m4", J(rows));
// fp = cases matched through a recorded fp; the rest of `fingerprint` through a rebuild. vo = perVmOnly as "", "fp", "rebuild" or "both".
const R = (id: string, patternHost: number, host: number, pattern: number, fingerprint: number, fp: number, perVm: number, vo: "" | "fp" | "rebuild" | "both") =>
	J({ id, patternHost, host, pattern, fingerprint, fingerprintFp: fp, fingerprintRebuilt: fingerprint - fp, perVm, perVmOnly: vo !== "", perVmOnlyFp: vo === "fp" || vo === "both", perVmOnlyRebuilt: vo === "rebuild" || vo === "both" });
check("m1 matches one case by pattern, before and now", J(row("m1")) === R("m1", 1, 0, 1, 0, 0, 0, ""), J(row("m1")));
check("m2 (per-VM fingerprint, diff shape, old world record): no case before E6, one now through the text's single VM name: perVmOnly", J(row("m2")) === R("m2", 0, 0, 0, 1, 0, 1, "rebuild"), J(row("m2")));
check("m3 (guard, subject = rule): no case before, one now through the world record's recorded fp; not in the text estimate", J(row("m3")) === R("m3", 0, 0, 0, 1, 1, 0, "fp"), J(row("m3")));
check("m4 (host fingerprint) matches its case by fingerprint, before and now", J(row("m4")) === R("m4", 0, 1, 0, 1, 0, 0, ""), J(row("m4")));
check("totals: 3 triage parsed (1 fp recorded, 2 rebuilt), 2 entries matched before E6, 4 now, 2 only per VM",
	J(censusTotals(rows, 4, 3, 1)) === J({ cases: 4, triage_parsed: 3, fp_recorded: 1, rebuilt: 2, entries_current: 4, matching_before: 2, matching_now: 4, matching_none_now: 0, per_vm_only: 2, per_vm_only_via_fp: 1, per_vm_only_via_rebuild: 1 }), J(censusTotals(rows, 4, 3, 1)));
{
	const old = census([tc("t-506", [{ duty: "guard", text: T_GUARD }], { world: "506", meta: { conversation: "incident-guard-2" } })], entries, worldDir, parseTriagePrompt as any).find((x) => x.id === "m3");
	check("the known limit: a guard case with an OLD world record (no fp) still misses its per-VM entry", J(old) === R("m3", 0, 0, 0, 0, 0, 0, ""), J(old));
}
// The tape's VM records give names too (no world): the same case without its snapshot, its name from a vm_list result.
{
	const tape = tc("t-503", [{ duty: "inventory", text: T_UNIT }], { calls: [{ name: "vm_list", args: {}, result: J([{ name: "web-01", uuid: UUID_A }]), isError: false }] });
	const r = census([tape], entries, worldDir, parseTriagePrompt as any).find((x) => x.id === "m2");
	check("a case with no world: the estimate uses its recorded VM records' names; the replay (no world) stays host", r?.perVm === 1 && r.fingerprint === 0 && r.perVmOnly, J(r));
	const none = census([tc("t-504", [{ duty: "inventory", text: T_UNIT }])], entries, worldDir, parseTriagePrompt as any).find((x) => x.id === "m2");
	check("a case with neither world nor VM records cannot be scoped (perVm 0)", none?.perVm === 0, J(none));
}

// ---- whole-token names -------------------------------------------------------------------------------------------------
check("nameInText: web-01 is found in its own text", nameInText("web-01", T_UNIT) && nameInText("web-01", "web-01: down") && nameInText("web-01", "(web-01)") && nameInText("web-01", "failed on web-01.") && nameInText("web-01", "web-01, web-02"));
check("nameInText: web-01 is NOT found in web-010, my-web-01, web-01.lab or web-01_b", !nameInText("web-01", "vm web-010 down") && !nameInText("web-01", "my-web-01 down") && !nameInText("web-01", "web-01.lab down") && !nameInText("web-01", "web-01_b down"));
check("nameInText: a name with regex characters is taken literally; an empty name is never found", nameInText("a+b", "x a+b y") && !nameInText("a+b", "x aab y") && !nameInText("", "anything"));

// ---- the CLI: numbers and entry ids only ----------------------------------------------------------------------------------
{
	const casesDir = path.join(tmp, "cases");
	fs.mkdirSync(casesDir, { mode: 0o700 });
	for (const c of cases) saveCase(casesDir, c);
	const out: string[] = [], err: string[] = [];
	const rc = await main(["--cases", casesDir, "--memory", copy, "--world", worldDir], (s) => out.push(s), (s) => err.push(s));
	const all = out.join("\n");
	check("CLI: exit 0, a totals line and one line per current entry", rc === 0 && out.length === 5 && out[0] === "census: 4 cases (3 triage with alerts: 1 fp recorded, 2 rebuilt), 4 current entries: 2 matched some case before E6, 4 now, 0 none now, 2 only by a per-VM fingerprint (1 via a recorded fp, 1 via a VM rebuild)" && out[2] === "m2 before: pattern=0 fingerprint=0 now: pattern=0 fingerprint=1 (fp=0 rebuilt=1) per_vm_estimate=1 per_vm_only(rebuild)", J(out));
	check("CLI: no case id, alert text or VM name in the output", !/t-50|o-1|web-01|disk|nginx|guard G2/.test(all) && err.length === 0, all);
	const outJ: string[] = [];
	const rcJ = await main(["--cases", casesDir, "--memory", copy, "--world", worldDir, "--json"], (s) => outJ.push(s), () => {});
	check("CLI --json: one JSON line with totals and rows", rcJ === 0 && outJ.length === 1 && JSON.parse(outJ[0]).totals.per_vm_only === 2 && JSON.parse(outJ[0]).rows.length === 4);
	const e1: string[] = [];
	check("CLI: missing --world is 64", (await main(["--cases", casesDir, "--memory", copy], () => {}, (s) => e1.push(s))) === 64 && /required/.test(e1[0] ?? ""));
	check("CLI: an unknown argument is 64", (await main(["--cases", casesDir, "--memory", copy, "--world", worldDir, "--bogus"], () => {}, () => {})) === 64);
	const badDir = path.join(tmp, "bad");
	fs.mkdirSync(badDir);
	fs.writeFileSync(path.join(badDir, "x.json"), J({ id: "x", secret: "guest text web-01" }));
	const e2: string[] = [];
	check("CLI: a case file that does not load is 65 and its content is not echoed", (await main(["--cases", badDir, "--memory", copy, "--world", worldDir], () => {}, (s) => e2.push(s))) === 65 && !/guest text|web-01/.test(e2.join()), J(e2));
	const strayDir = path.join(tmp, "stray");
	saveCase(strayDir, tc("t-777", [{ duty: "guard", text: T_GUARD }], { world: "502", meta: { conversation: "incident-other-9" } }));
	const e3: string[] = [];
	const leaked: string[] = [];
	const w0 = process.stderr.write.bind(process.stderr);
	(process.stderr as any).write = (x: string) => { leaked.push(String(x)); return true; };
	const rc3 = await main(["--cases", strayDir, "--memory", copy, "--world", worldDir], () => {}, (x) => e3.push(x));
	(process.stderr as any).write = w0;
	check("CLI: a world snapshot of another run is held back (counted, the case id never written)", rc3 === 0 && e3.length === 1 && /1 world snapshot warning/.test(e3[0]) && !/t-777/.test(e3.join() + leaked.join()) && leaked.length === 0, J([e3, leaked]));
	const torn = path.join(tmp, "torn.jsonl");
	fs.writeFileSync(torn, fs.readFileSync(copy, "utf8") + "{\"id\":");
	check("CLI: a broken memory copy is 65", (await main(["--cases", casesDir, "--memory", torn, "--world", worldDir], () => {}, () => {})) === 65);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails === 0 ? "ALL PASS" : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
