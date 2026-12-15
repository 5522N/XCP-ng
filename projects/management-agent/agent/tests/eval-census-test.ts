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
const prompt = (alerts: { duty: string; text: string }[]) => triagePrompt(alerts.map((a) => ({ at: "2026-12-05T10:00:00.000Z", ...a })), 0, "CONTEXT (read by code)\n== LOCKS ==\nnone");
const tc = (id: string, alerts: { duty: string; text: string }[], extra: Partial<Case> = {}): Case => ({ id, kind: "triage", source: id.slice(2), prompt: prompt(alerts), calls: [], reference: "SUMMARY: expected", ...extra });
const cases: Case[] = [
	tc("t-500", [{ duty: "health", text: T_DISK }]),                                                              // m1 pattern, m4 host fp
	tc("t-501", [{ duty: "inventory", text: T_UNIT }], { world: "501", meta: { conversation: "incident-inventory-1" } }), // m2 per VM (world names)
	tc("t-502", [{ duty: "guard", text: T_GUARD }]),                                                               // m3: subject G2, not rebuilt
	{ id: "o-1", kind: "owner", source: "seed", prompt: "disk nearly full on web-01?", calls: [], reference: "" },     // owner: no alerts
];
check("fixture prompts parse (three triage cases with alerts)", cases.filter((c) => c.kind === "triage" && parseTriagePrompt(c.prompt)?.alerts.length).length === 3);

// ---- the census ----------------------------------------------------------------------------------------------------------
const rows = census(cases, entries, worldDir, parseTriagePrompt as any);
const row = (id: string) => rows.find((r) => r.id === id);
check("current entries only: m1-m4 (m5 retracted)", rows.map((r) => r.id).join() === "m1,m2,m3,m4", J(rows));
check("m1 matches one case by pattern, none by fingerprint", J(row("m1")) === J({ id: "m1", pattern: 1, fingerprint: 0, perVm: 0, perVmOnly: false }), J(row("m1")));
check("m2 (per-VM fingerprint, diff shape) matches no case today, one with a VM scope: perVmOnly", J(row("m2")) === J({ id: "m2", pattern: 0, fingerprint: 0, perVm: 1, perVmOnly: true }), J(row("m2")));
check("m3 (guard: subject is the rule) is not rebuilt from the text: matches nothing, not perVmOnly (the documented limit)", J(row("m3")) === J({ id: "m3", pattern: 0, fingerprint: 0, perVm: 0, perVmOnly: false }), J(row("m3")));
check("m4 (host fingerprint) matches its case by fingerprint", row("m4")?.fingerprint === 1 && row("m4")?.perVmOnly === false, J(row("m4")));
check("totals: 4 cases, 3 triage parsed, 4 current, 2 match some case, 2 none, 1 only per VM",
	J(censusTotals(rows, 4, 3)) === J({ cases: 4, triage_parsed: 3, entries_current: 4, matching_some_case: 2, matching_none: 2, per_vm_only: 1 }), J(censusTotals(rows, 4, 3)));
// The tape's VM records give names too (no world): the same case without its snapshot, its name from a vm_list result.
{
	const tape = tc("t-503", [{ duty: "inventory", text: T_UNIT }], { calls: [{ name: "vm_list", args: {}, result: J([{ name: "web-01", uuid: UUID_A }]), isError: false }] });
	const r = census([tape], entries, worldDir, parseTriagePrompt as any).find((x) => x.id === "m2");
	check("a case with no world uses its recorded VM records' names", r?.perVm === 1 && r.perVmOnly, J(r));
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
	check("CLI: exit 0, a totals line and one line per current entry", rc === 0 && out.length === 5 && /^census: 4 cases \(3 triage with alerts\), 4 current entries: 2 match some case, 2 match none, 1 of those only by a per-VM fingerprint$/.test(out[0]) && out[2] === "m2 pattern=0 fingerprint=0 per_vm=1 per_vm_only", J(out));
	check("CLI: no case id, alert text or VM name in the output", !/t-50|o-1|web-01|disk|nginx|guard G2/.test(all) && err.length === 0, all);
	const outJ: string[] = [];
	const rcJ = await main(["--cases", casesDir, "--memory", copy, "--world", worldDir, "--json"], (s) => outJ.push(s), () => {});
	check("CLI --json: one JSON line with totals and rows", rcJ === 0 && outJ.length === 1 && JSON.parse(outJ[0]).totals.per_vm_only === 1 && JSON.parse(outJ[0]).rows.length === 4);
	const e1: string[] = [];
	check("CLI: missing --world is 64", (await main(["--cases", casesDir, "--memory", copy], () => {}, (s) => e1.push(s))) === 64 && /required/.test(e1[0] ?? ""));
	check("CLI: an unknown argument is 64", (await main(["--cases", casesDir, "--memory", copy, "--world", worldDir, "--bogus"], () => {}, () => {})) === 64);
	const badDir = path.join(tmp, "bad");
	fs.mkdirSync(badDir);
	fs.writeFileSync(path.join(badDir, "x.json"), J({ id: "x", secret: "guest text web-01" }));
	const e2: string[] = [];
	check("CLI: a case file that does not load is 65 and its content is not echoed", (await main(["--cases", badDir, "--memory", copy, "--world", worldDir], () => {}, (s) => e2.push(s))) === 65 && !/guest text|web-01/.test(e2.join()), J(e2));
	const torn = path.join(tmp, "torn.jsonl");
	fs.writeFileSync(torn, fs.readFileSync(copy, "utf8") + "{\"id\":");
	check("CLI: a broken memory copy is 65", (await main(["--cases", casesDir, "--memory", torn, "--world", worldDir], () => {}, () => {})) === 65);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails === 0 ? "ALL PASS" : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
