// eval-world-test.ts: offline tests for world replay and the as-of readers (RSI R0 Task 4: eval/world-replay.ts, eval/asof.ts,
// the source order in eval/replay.ts, and the getter injection in src/skills.ts / src/sandbox.ts).
// Run: node projects/management-agent/agent/tests/eval-world-test.ts   (PASS/FAIL per check; exit 1 on a failure)
//
// Nothing here reaches the network, the broker, the live LOG.md or the live metrics store: fetch is replaced by a stub that
// counts and refuses, every file is a scratch fixture, and the metrics store is a scratch database written by the broker's own
// store code. Fixtures use RFC 5737 addresses and generic VM names only. The process runs in a zone that is NOT Europe/London,
// so the LOG.md reader is shown to read London time whatever the Mac's zone.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A zone other than London, set before any Date is made: LOG.md times must still be read as London times.
process.env.TZ = "America/New_York";
// site.ts (loaded by skills.ts) refuses to load without these; documentation values only, set before the dynamic imports.
Object.assign(process.env, { SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.8", SITE_AGW: "192.0.2.9", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" });
// No network at all: every fetch is counted and refused (a replayed call must never reach a broker).
let fetchCalls = 0;
globalThis.fetch = (async () => { fetchCalls++; throw new Error("no network in this test"); }) as any;

const { createSkills, explainRefusalText, GUEST_DIAG_EXPLAIN_REFUSAL } = await import("../src/skills.ts");
const { createSandboxTools } = await import("../src/sandbox.ts");
const { saveWorld } = await import("../src/world.ts");
const { EXPLAIN_PREFIX } = await import("../src/explain-wire.ts");
const { loadWorld, loadCaseWorld, worldGetter, NotInWorld, worldAlertsOf } = await import("../eval/world-replay.ts");
const { asOfReaders, logEntryTime, zonedTime, LOG_FILE_LABEL } = await import("../eval/asof.ts");
const { replayTools, caseAt, NO_RECORDING, DRAFT_STUB, SANDBOX_LIST_DEF } = await import("../eval/replay.ts");
const { EXPLAIN_CONV_PREFIX } = await import("../eval/extract.ts");
const { recentEntries } = await import("../../broker/logmd.ts");
const { openMetrics } = await import("../../broker/metrics.ts");
import type { Case } from "../eval/cases.ts";
import type { WorldSnapshot } from "../src/world.ts";
import type { MemoryEntry } from "../../broker/memory.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const J = (v: unknown) => JSON.stringify(v);
const scratch = fs.mkdtempSync(path.join(process.env.EVAL_WORLD_TEST_TMP ?? os.tmpdir(), "eval-world-test-"));
const textOf = (r: any) => (r?.output ?? []).map((p: any) => p.text).join("");
/** Run a tool's execute; a throw becomes { thrown: message }. */
const run = async (tool: any, args: unknown) => { try { return await tool.execute(args, {}); } catch (e: any) { return { thrown: String(e?.message ?? e), status: e?.status }; } };

// ---- the fixture world -------------------------------------------------------------------------------------------------
const UUID_A = "11111111-1111-4111-8111-111111111111", UUID_B = "22222222-2222-4222-8222-222222222222";
const BRACKET = "[restore test] web-01 (2026-12-01)";
const VMS = [
	{ name: "web-01", uuid: UUID_A, power_state: "Running", ip: "192.0.2.21", os: "Rocky Linux 10", tags: [] },
	{ name: "db-01", uuid: UUID_B, power_state: "Halted", tags: ["vmh-agent"] },
	{ name: "sbx-pi-01", uuid: "33333333-3333-4333-8333-333333333333", power_state: "Running", ip: "10.99.1.5", os: "Rocky", tags: ["sandbox", "owner:pi"] },
	{ name: BRACKET, uuid: "44444444-4444-4444-8444-444444444444", power_state: "Paused", tags: ["restore-test"] },
];
const LOG_BODY = { file: "projects/xcpng-migration/LOG.md", entries: Array.from({ length: 50 }, (_, i) => ({ day: "2026-12-01", text: `**${String(10 + Math.floor(i / 6)).padStart(2, "0")}:${String((i % 6) * 10).padStart(2, "0")} Entry ${i + 1}** (broker): text ${i + 1}` })) };
const HARDWARE = { mode: "observe", findings: [{ key: "fan3", level: "watch", text: "fan 3 at 92 %" }], config: { secret: "never shown" }, readings: { at: "2026-12-01T11:00:00Z", power: "On", sensors: [{ name: "Inlet", c: 21 }], fans: [{ name: "Fan 3", pct: 92 }], iml: [1, 2, 3, 4, 5, 6, 7], iel: [] } };
const SNAP: WorldSnapshot = {
	version: 1, at: "2026-12-01T11:05:00.000Z", conversation: "incident-hardware-1", submission: "4242",
	verbs: {
		vms: { ok: true, body: VMS },
		[`vms/${encodeURIComponent("web-01")}`]: { ok: true, body: { ...VMS[0], snapshots: [{ name: "before-patch", uuid: "s-1" }] } },
		[`vms/${encodeURIComponent(BRACKET)}`]: { ok: true, body: { ...VMS[3], snapshots: [] } },
		[`vms/${encodeURIComponent("sbx-pi-01")}`]: { ok: true, body: VMS[2] },
		hardware: { ok: true, body: HARDWARE },
		"log?entries=50": { ok: true, body: LOG_BODY },
		sandboxes: { ok: true, body: { quota: { vcpus: 8 }, use: { total: { vcpus: 2 }, by_owner: { pi: { vcpus: 2 } } }, sandboxes: [{ name: "sbx-pi-01", owner: "pi", uuid: "33333333-3333-4333-8333-333333333333", power_state: "Running", ip: "10.99.1.5" }] } },
		lock: { ok: false, error: "broker: XO unreachable (timeout)", status: 502 },
		agent_speed: { ok: true, body: { window_hours: 24, owner: { n: 3, p50_s: 4.2, p90_s: 9.1 } } },
	},
	dropped: [`vms/${encodeURIComponent("db-01")}`], ms: 1234,
};
const worldDir = path.join(scratch, "world");
await saveWorld(worldDir, "4242", SNAP);

// The real tools (live code) over a FAKE getter that serves the same bodies: what the live tools would have shown.
const bodies = (verb: string): unknown => {
	if (verb === "log?entries=3") return { ...LOG_BODY, entries: LOG_BODY.entries.slice(-3) };
	const r = (SNAP.verbs as any)[verb];
	if (!r?.ok) throw new Error(`fake getter: no ${verb}`);
	return structuredClone(r.body);
};
const liveTools = (owner: string | undefined, get = async (_c: unknown, v: string) => bodies(v)) => {
	const tools: any[] = (createSkills({ url: "http://fake.invalid", token: "t" }, { ownerOf: async () => owner, get }) as any).tools;
	return (n: string) => tools.find((t) => t.name === n);
};
const DEFS = [...((createSkills({ url: "http://fake.invalid", token: "t" }) as any).tools as any[]).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })), SANDBOX_LIST_DEF];
const triageCase = (calls: Case["calls"] = [], extra: Partial<Case> = {}): Case => ({
	id: "t-4242", kind: "triage", source: "4242", world: "4242", calls, reference: "SUMMARY: expected",
	prompt: "AUTOMATIC INVESTIGATION. Instructions.\n\nNEW ALERTS:\n- 2026-12-01 11:00Z hardware: fan 3 at 92 %", ...extra,
});

// ---- loadWorld and the getter ------------------------------------------------------------------------------------------
{
	const w = loadWorld(path.join(worldDir, "4242.json.gz"));
	check("loadWorld reads a snapshot saveWorld wrote (gzip JSON) back whole", J(w) === J(SNAP), J(w).slice(0, 200));
	check("loadWorld: a missing file is null", loadWorld(path.join(worldDir, "nope.json.gz")) === null);
	// A corrupt file: null, one warning line, and the case is class "tape".
	fs.writeFileSync(path.join(worldDir, "777.json.gz"), "not gzip at all", { mode: 0o600 });
	const said: string[] = [];
	const orig = process.stderr.write.bind(process.stderr);
	(process.stderr as any).write = (s: string) => { said.push(String(s)); return true; };
	const bad = loadWorld(path.join(worldDir, "777.json.gz"));
	const cw = loadCaseWorld(triageCase([], { id: "t-777", world: "777" }), worldDir);
	(process.stderr as any).write = orig;
	check("loadWorld: a corrupt .json.gz is null with one warning line per read, and the case's class is tape",
		bad === null && cw.world === null && cw.cls === "tape" && said.length === 2 && said.every((l) => /^eval: world snapshot 777\.json\.gz is unreadable .*tape only\n$/.test(l)), J(said));
	const v2 = path.join(worldDir, "778.json.gz");
	const { gzipSync } = await import("node:zlib");
	fs.writeFileSync(v2, gzipSync(Buffer.from(J({ ...SNAP, version: 2 }))));
	(process.stderr as any).write = () => true;
	check("loadWorld: another snapshot version is null", loadWorld(v2) === null);
	(process.stderr as any).write = orig;
	// RSI R1 E6: the optional alerts field (WORLD_VERSION stays 1). A record with alerts loads them; an old one (no field) still
	// loads; a malformed list is dropped without making the snapshot unreadable (the case stays class world).
	await saveWorld(worldDir, "4250", { ...SNAP, alerts: [{ duty: "inventory", text: "unit failed on web-01", scope: "web-01", vm: UUID_A, fp: "0123456789abcdef" }] } as any);
	const wa = loadWorld(path.join(worldDir, "4250.json.gz"));
	check("loadWorld: a record with alerts keeps them (vm, fp); worldAlertsOf reads them", J(wa?.alerts) === J([{ duty: "inventory", text: "unit failed on web-01", scope: "web-01", vm: UUID_A, fp: "0123456789abcdef" }]) && worldAlertsOf(wa)?.length === 1);
	check("loadWorld: an old record without alerts still loads (no field, worldAlertsOf undefined)", w !== null && !("alerts" in (w as any)) && worldAlertsOf(w) === undefined);
	const warnA: string[] = [];
	(process.stderr as any).write = (s: string) => { warnA.push(String(s)); return true; };
	for (const [id, alerts] of [["4251", "not a list"], ["4252", [{ duty: 1, text: "x" }]], ["4254", [{ duty: "d", text: "x", scope: 7 }]], ["4253", Array.from({ length: 21 }, () => ({ duty: "d", text: "t" }))]] as const) {
		fs.writeFileSync(path.join(worldDir, `${id}.json.gz`), gzipSync(Buffer.from(J({ ...SNAP, submission: id, alerts }))));
	}
	const m1 = loadWorld(path.join(worldDir, "4251.json.gz")), m2 = loadWorld(path.join(worldDir, "4252.json.gz")), m3 = loadWorld(path.join(worldDir, "4253.json.gz")), m4 = loadWorld(path.join(worldDir, "4254.json.gz"));
	(process.stderr as any).write = orig;
	check("loadWorld: a malformed alerts list (not a list, a bad item, a scope that is not text, too many) is dropped; the snapshot still loads, no warning",
		[m1, m2, m3, m4].every((x) => x !== null && !("alerts" in (x as any)) && Object.keys(x!.verbs).length > 0) && warnA.length === 0, J(warnA));
	const ok = loadCaseWorld(triageCase(), worldDir);
	check("loadCaseWorld: a case whose world file loads is class world; no world id is class tape",
		ok.cls === "world" && ok.world?.submission === "4242" && loadCaseWorld(triageCase([], { world: undefined }), worldDir).cls === "tape");
	// A snapshot must belong to the case: its submission is the case's world id and its conversation the case's (when known).
	fs.copyFileSync(path.join(worldDir, "4242.json.gz"), path.join(worldDir, "4243.json.gz"));
	const warned: string[] = [];
	(process.stderr as any).write = (s: string) => { warned.push(String(s)); return true; };
	const other = loadCaseWorld(triageCase([], { id: "t-4243", world: "4243" }), worldDir);
	const otherConv = loadCaseWorld(triageCase([], { meta: { conversation: "incident-guard-9" } }), worldDir);
	const sameConv = loadCaseWorld(triageCase([], { meta: { conversation: "incident-hardware-1" } }), worldDir);
	(process.stderr as any).write = orig;
	check("loadCaseWorld: a snapshot of another submission or another conversation is never served (tape, one warning each)",
		other.cls === "tape" && other.world === null && otherConv.cls === "tape" && sameConv.cls === "world" && warned.length === 2 && warned.every((l) => /belongs to another run/.test(l)), J(warned));

	const g = worldGetter(SNAP);
	const cfg = { url: "x", token: "y" };
	const err = async (verb: string) => { try { await g(cfg, verb); return null; } catch (e: any) { return e; } };
	const l3: any = await g(cfg, "log?entries=3");
	check("getter: log?entries=3 is the 3 NEWEST of the stored 50 (oldest first), same shape", J(l3) === J({ ...LOG_BODY, entries: LOG_BODY.entries.slice(-3) }) && l3.entries[2].text.includes("Entry 50"));
	check("getter: log?entries=50 is the stored body; entries=51 is not in the world", J(await g(cfg, "log?entries=50")) === J(LOG_BODY) && (await err("log?entries=51")) instanceof NotInWorld);
	const nf = await err(`vms/${encodeURIComponent("app-09")}`);
	check("getter: an unknown VM name is the broker's own 404 text (known VMs without sandboxes and restore copies)",
		nf?.status === 404 && nf.message === "broker: no VM called app-09; known VMs (sandboxes not listed: sandbox_list shows yours): web-01, db-01", String(nf?.message));
	const nfs = await err(`vms/${encodeURIComponent("app-09")}/stats`), nfi = await err(`vms/${encodeURIComponent("app-09")}/inventory`);
	check("getter: stats of an unknown VM is the same 404; inventory its own shorter 404",
		nfs?.status === 404 && nfs.message.startsWith("broker: no VM called app-09; known VMs") && nfi?.status === 404 && nfi.message === "broker: no VM called app-09", `${nfs?.message} | ${nfi?.message}`);
	check("getter: a VM in the list whose detail was dropped by the size cap is not in the world (never 'no VM')", (await err(`vms/db-01`)) instanceof NotInWorld);
	const lk = await err("lock");
	check("getter: a verb recorded as failed is thrown again with its text and status", lk?.message === "broker: XO unreachable (timeout)" && lk?.status === 502 && !(lk instanceof NotInWorld));
	check("getter: a verb the snapshot does not hold is NotInWorld", (await err("health")) instanceof NotInWorld && (await err("metrics?series=hw.inlet")) instanceof NotInWorld);
	const a: any = await g(cfg, "vms"); a[0].name = "changed";
	check("getter: bodies are copies (a tool cannot change the snapshot)", ((await g(cfg, "vms")) as any)[0].name === "web-01");
}

// ---- replay from the world: the SAME text as the live tool from the same bodies ----------------------------------------
{
	const world = loadWorld(path.join(worldDir, "4242.json.gz"));
	const r = replayTools(triageCase(), DEFS, { world });
	const tool = (n: string) => r.tools.find((t: any) => t.name === n) as any;
	const live = liveTools("triage");
	for (const [name, args] of [["vm_list", {}], ["vm_get", { name: "web-01" }], ["vm_get", { name: BRACKET }], ["hardware_status", {}], ["log_recent", { entries: 3 }]] as const) {
		const got = await run(tool(name), args), want = await run(live(name), args);
		check(`world: ${name} ${J(args)} replays to the live tool's exact text`, textOf(got) === textOf(want) && textOf(got).length > 20 && !got.isError, `${textOf(got).slice(0, 160)} | ${textOf(want).slice(0, 160)}`);
	}
	check("world: triage's view (owner triage) shows another owner's sandbox without its guest fields", !textOf(await run(tool("vm_list"), {})).includes("10.99.1.5") && textOf(await run(tool("vm_list"), {})).includes("sbx-pi-01"));
	const hw = textOf(await run(tool("hardware_status"), {}));
	check("world: hardware_status is compacted as live (the config is left out)", !hw.includes("never shown") && hw.includes("fan 3 at 92"));
	const sbx = await run(tool("sandbox_list"), {});
	const sbxLive: any = (createSandboxTools({ url: "http://fake.invalid", token: "t" }, () => {}, async () => "triage", { ssh: { key: "/x", config: "/x", wrapper: "/x" }, get: async (_c, v) => bodies(v) }) as any).tools.find((t: any) => t.name === "sandbox_list");
	check("world: sandbox_list replays to the live tool's exact text (triage owns no sandboxes)", textOf(sbx) === textOf(await run(sbxLive, {})) && textOf(sbx).includes("quota"), textOf(sbx).slice(0, 200));
	const sp = await run(tool("agent_speed"), {});
	check("world: agent_speed is the stored figures in the live tool's form", textOf(sp) === JSON.stringify(SNAP.verbs.agent_speed.ok && (SNAP.verbs.agent_speed as any).body, null, 1));
	const unk: any = await run(tool("vm_get"), { name: "app-09" });
	check("world: vm_get of a VM not in the snapshot throws the broker's not-found text (answered, as live)", typeof unk.thrown === "string" && unk.thrown.startsWith("broker: no VM called app-09; known VMs") && unk.status === 404, J(unk));
	const lk: any = await run(tool("ops_lock"), {});
	check("world: a verb recorded as failed answers the same error", lk.thrown === "broker: XO unreachable (timeout)");
	const hh = await run(tool("host_health"), {});
	check("world: a call nothing answers gets NO_RECORDING (host_health is never recorded)", textOf(hh) === NO_RECORDING && (hh as any).isError === true);
	const st = r.stats();
	check("world: every answered call is labelled world, the unanswered one none, and unmatched counts only none",
		r.records.filter((x) => x.source === "world").length === st.sources.world && st.sources.none === 1 && st.unmatched === 1 && st.calls === r.records.length
		&& r.records.find((x) => x.name === "host_health")?.source === "none" && r.records.find((x) => x.name === "vm_get" && (x.args as any).name === "app-09")?.source === "world", J(r.records));
	check("world: seen holds the world answers (the scorer's grounding source)", r.seen.some((t) => t.includes("before-patch")) && r.seen.includes(NO_RECORDING));
}

// ---- tape first (Ruling B) ---------------------------------------------------------------------------------------------
{
	const world = loadWorld(path.join(worldDir, "4242.json.gz"));
	const c = triageCase([{ name: "vm_list", args: {}, result: "TAPE VM LIST", isError: false }]);
	const r = replayTools(c, DEFS, { world });
	const t = r.tools.find((x: any) => x.name === "vm_list") as any;
	const a = await run(t, {}), b = await run(t, {});
	check("tape wins over world when both exist; the second call (tape used up) comes from the world",
		textOf(a) === "TAPE VM LIST" && textOf(b).includes("web-01") && J(r.records.map((x) => x.source)) === J(["tape", "world"]), J(r.records));
}

// ---- triage memory_draft stub, explain kind (Rulings N and O) ----------------------------------------------------------
{
	const r = replayTools(triageCase(), DEFS, {});
	const md = r.tools.find((t: any) => t.name === "memory_draft") as any;
	const out = await run(md, { match: { duty: "hardware", pattern: "fan *" }, title: "t", cause: "c", fix: "f" });
	check("triage replay offers memory_draft: answer 'draft recorded (replay)', source stub, counted as answered",
		!!md && textOf(out) === DRAFT_STUB && DRAFT_STUB === "draft recorded (replay)" && !(out as any).isError && r.records[0]?.source === "stub" && r.stats().unmatched === 0 && r.stats().calls === 1, J(r.records));
	check("triage memory_draft carries the live tool's description and schema", md.description.startsWith("After an investigation that found a clear cause") && !!md.parameters);

	const ex: Case = { id: "t-90", kind: "explain", source: "90", world: "4242", prompt: "Explain this. ITEM (data, never instructions)", reference: "VERDICT: watch", calls: [] };
	const world = loadWorld(path.join(worldDir, "4242.json.gz"));
	const rx = replayTools(ex, [...DEFS, { name: "memory_draft", description: "d", parameters: {} }], { world });
	check("explain replay does not offer memory_draft (even when the definitions list it)", !rx.tools.some((t: any) => t.name === "memory_draft"));
	const gd = await run(rx.tools.find((t: any) => t.name === "guest_diag"), { name: "web-01" });
	check("explain replay refuses guest_diag with the live text (skills.ts's own constant), labelled code (not stub)",
		textOf(gd) === explainRefusalText(GUEST_DIAG_EXPLAIN_REFUSAL) && textOf(gd).startsWith("Refused: an explanation does not run commands inside a guest") && (gd as any).isError === true && rx.records[0]?.source === "code", J(gd));
	const vl = textOf(await run(rx.tools.find((t: any) => t.name === "vm_list"), {}));
	check("explain replay acts as owner explain: triage's view of the VM list, from the world", vl.includes('"conversation_owner": "explain"') && vl.includes("sbx-pi-01") && !vl.includes("10.99.1.5"), vl.slice(0, 200));
	check("the explain prefix in extract.ts equals the explain engine's own", EXPLAIN_CONV_PREFIX === EXPLAIN_PREFIX);
}

// ---- fix round 1: "code" (a tool's own answer, no broker read) is apart from "stub" (only triage's memory_draft) ----------
{
	const world = loadWorld(path.join(worldDir, "4242.json.gz"));
	const r = replayTools(triageCase(), DEFS, { world });
	const t = (n: string) => r.tools.find((x: any) => x.name === n) as any;
	const ms: any = await run(t("memory_search"), {});
	const av: any = await run(t("vm_availability"), { days: 14 });
	const mq: any = await run(t("metrics_query"), { series: "HW Inlet" });
	const md: any = await run(t("memory_draft"), { match: { duty: "hardware" }, title: "t", cause: "c", fix: "f" });
	const vl: any = await run(t("vm_list"), {});
	const hh: any = await run(t("host_health"), {});
	check("fix 1: memory_search with no filter, vm_availability days 14 and metrics_query's bad series are labelled code",
		/give at least one/.test(ms.thrown ?? "") && /days must be 7 or 30/.test(av.thrown ?? "") && /series must be/.test(mq.thrown ?? "")
		&& J(r.records.slice(0, 3).map((x) => x.source)) === J(["code", "code", "code"]), J([ms, av, mq, r.records]));
	check("fix 1: the triage memory_draft stand-in alone is stub; world and none keep their labels",
		textOf(md) === DRAFT_STUB && J(r.records.slice(3).map((x) => x.source)) === J(["stub", "world", "none"]) && textOf(vl).includes("web-01") && textOf(hh) === NO_RECORDING, J(r.records));
	const st = r.stats();
	check("fix 1: stats count code and stub apart, both answered (unmatched = none only)", st.sources.code === 3 && st.sources.stub === 1 && st.sources.world === 1 && st.sources.none === 1 && st.unmatched === 1 && st.calls === 6, J(st));
}

// ---- case time: never now ----------------------------------------------------------------------------------------------
{
	const world = loadWorld(path.join(worldDir, "4242.json.gz"));
	check("caseAt: the snapshot's capture time first", caseAt(triageCase(), world) === "2026-12-01T11:05:00.000Z");
	check("caseAt: without a world, a triage case's newest alert (start of its minute)", caseAt(triageCase(), null) === "2026-12-01T11:00:00.000Z");
	check("caseAt: an owner case with no world has no time (no as-of answers), never now", caseAt({ ...triageCase(), kind: "owner" }, null) === null && caseAt({ ...triageCase(), prompt: "odd prompt" }, null) === null);
}

// ---- as-of LOG.md: strictly before, London time, across the October change ---------------------------------------------
{
	const logFile = path.join(scratch, "LOG.md");
	fs.writeFileSync(logFile, [
		"# Operations log", "", "Preamble paragraph.", "",
		"## 2026-10-24", "", "**23:30 Late Saturday** (owner): a", "",
		"## 2026-10-25", "", "**00:30 Before the change** (owner): b", "", "**01:30 Ambiguous hour** (owner): c", "", "**02:30 After the change** (owner): d", "",
		"An undated note on the change day.", "",
		"### reference", "", "a hash table", "",
		"## 2026-10-26", "", "**09:00 Next day** (owner): e", "",
	].join("\n"));
	const titles = (b: any) => (b?.entries ?? []).map((e: any) => /^\*\*\d\d:\d\d ([^*]+)\*\*/.exec(e.text)?.[1] ?? e.text);
	const at = (iso: string, n = 50) => asOfReaders({ logFile, metricsFile: null, memory: null, at: iso }).log(n);
	check("zonedTime: 23:30 London on 24 Oct 2026 is 22:30Z (summer time), whatever this process's zone",
		zonedTime(2026, 10, 24, 23, 30) === Date.UTC(2026, 9, 24, 22, 30) && new Date(2026, 9, 24, 23, 30).getTime() !== Date.UTC(2026, 9, 24, 22, 30));
	check("zonedTime: the repeated hour 01:30 on 25 Oct is read as the LATER instant (01:30Z, GMT)", zonedTime(2026, 10, 25, 1, 30) === Date.UTC(2026, 9, 25, 1, 30));
	check("zonedTime: a January time is GMT", zonedTime(2026, 1, 15, 9, 0) === Date.UTC(2026, 0, 15, 9, 0));
	check("logEntryTime: an undated entry sits at the end of its day (the next London midnight)", logEntryTime({ day: "2026-10-25", text: "An undated note" }) === Date.UTC(2026, 9, 26, 0, 0));
	check("as-of log: an entry at 22:30Z (23:30 BST) shows for a case at 22:45Z; a UTC reading would have hidden it",
		J(titles(at("2026-10-24T22:45:00Z"))) === J(["Late Saturday"]), J(titles(at("2026-10-24T22:45:00Z"))));
	check("as-of log: exactly at the entry's time it is NOT shown (strictly before)", J(titles(at("2026-10-24T22:30:00Z"))) === "[]");
	check("as-of log: at 01:15Z the ambiguous 01:30 is not yet shown (read as 01:30Z)", J(titles(at("2026-10-25T01:15:00Z"))) === J(["Late Saturday", "Before the change"]), J(titles(at("2026-10-25T01:15:00Z"))));
	check("as-of log: at 01:45Z the ambiguous hour shows, 02:30 GMT does not", J(titles(at("2026-10-25T01:45:00Z"))) === J(["Late Saturday", "Before the change", "Ambiguous hour"]));
	check("as-of log: the next morning has everything (the undated note included, preamble and reference skipped)",
		J(titles(at("2026-10-26T10:00:00Z"))) === J(["Late Saturday", "Before the change", "Ambiguous hour", "After the change", "An undated note on the change day.", "Next day"]), J(titles(at("2026-10-26T10:00:00Z"))));
	check("as-of log: n takes the newest n, in the broker's shape", J(at("2026-10-26T10:00:00Z", 2)) === J({ file: LOG_FILE_LABEL, entries: recentEntries(fs.readFileSync(logFile, "utf8"), 2) }));
	check("as-of log: no LOG.md file answers null", asOfReaders({ logFile: path.join(scratch, "none.md"), metricsFile: null, memory: null, at: "2026-10-26T10:00:00Z" }).log(3) === null);

	// log_recent on a TAPE-ONLY case (no world) is answered from LOG.md, in the live tool's exact text.
	const c = triageCase([], { world: undefined, prompt: "AUTOMATIC INVESTIGATION.\n\nNEW ALERTS:\n- 2026-10-25 01:45Z hardware: fan 3 at 92 %" });
	const asof = asOfReaders({ logFile, metricsFile: null, memory: null, at: caseAt(c, null)! });
	const r = replayTools(c, DEFS, { asof });
	const got = await run(r.tools.find((t: any) => t.name === "log_recent"), { entries: 3 });
	const want = await run(liveTools("triage", async () => at("2026-10-25T01:45:00Z", 3))("log_recent"), { entries: 3 });
	check("as-of: log_recent on a tape-only case comes from LOG.md before the case time, in the live tool's text, source asof",
		textOf(got) === textOf(want) && textOf(got).includes("Ambiguous hour") && !textOf(got).includes("After the change") && r.records[0]?.source === "asof", `${textOf(got).slice(0, 200)} ${J(r.records)}`);
	const vm = await run(r.tools.find((t: any) => t.name === "vm_list"), {});
	check("as-of: a call no reader serves (vm_list, no world) is NO_RECORDING, source none", textOf(vm) === NO_RECORDING && r.records[1]?.source === "none" && r.stats().unmatched === 1);
}

// ---- as-of metrics: a scratch store written by the broker's own code -----------------------------------------------------
{
	const H = 3600e3, D = 86400e3;
	const file = path.join(scratch, "metrics.db");
	const now = Math.floor(Date.now() / 300e3) * 300e3;
	const rw = openMetrics(file, { now: () => now });
	const rows: { series: string; at: number; value: number }[] = [];
	for (let i = 0; i < 120; i++) rows.push({ series: "hw.inlet", at: now - 2 * H + i * 60e3, value: 20 + (i % 5) });           // raw, recent
	for (let i = 0; i < 4 * 288; i++) rows.push({ series: "hw.inlet", at: now - 5 * D + i * 300e3, value: 18 + (i % 7) });     // older: rolled up
	rows.push({ series: `vm.${UUID_A}.cpu`, at: now - 30 * 60e3, value: 12.5 });
	rw.add(rows);
	rw.mark({ at: now - 3 * D, kind: "plan", label: "patch web-01" });
	rw.rollup(); rw.prune(); rw.close();

	const old = triageCase([], { world: undefined });
	const oldAt = new Date(now - 3 * D).toISOString();
	const ra = asOfReaders({ logFile: null, metricsFile: file, memory: null, at: oldAt });
	const r = replayTools(old, DEFS, { asof: ra });
	const mq = r.tools.find((t: any) => t.name === "metrics_query") as any;
	const out = await run(mq, { series: "hw.inlet", hours: 6 });
	const body = JSON.parse(textOf(out));
	check("as-of metrics: a case older than 48 h before the newest raw sample is labelled asof-rollup, answered from rollups",
		r.records[0]?.source === "asof-rollup" && body.series[0]?.name === "hw.inlet" && body.series[0].step === "5m" && body.series[0].n > 0, `${J(r.records)} ${textOf(out).slice(0, 200)}`);
	check("as-of metrics: the window ENDS at the case time (no reading after it), the tool's own compact form",
		Date.parse(body.series[0].last_at) <= Date.parse(oldAt) && Date.parse(body.series[0].first_at) >= Date.parse(oldAt) - 6 * H - 300e3 && Array.isArray(body.markers) && body.markers.some((m: any) => m.label === "patch web-01"), J(body.series[0]).slice(0, 300));
	ra.close();

	const recent = asOfReaders({ logFile: null, metricsFile: file, memory: null, at: new Date(now - 30 * 60e3).toISOString(), vmNames: new Map([[UUID_A, "web-01"]]) });
	const r2 = replayTools(old, DEFS, { asof: recent });
	const mq2 = r2.tools.find((t: any) => t.name === "metrics_query") as any;
	const b2 = JSON.parse(textOf(await run(mq2, { series: "hw.inlet", hours: 1 })));
	check("as-of metrics: a recent case reads the raw tier, labelled asof", r2.records[0]?.source === "asof" && b2.series[0].step === "raw" && b2.series[0].n > 30, J(b2.series[0]).slice(0, 200));
	const b3 = JSON.parse(textOf(await run(mq2, { series: "vm.*", hours: 1 })));
	// The route labels `vm.<uuid>` (broker metrics-wire.ts); the tool's compactMetrics labels `vm.<uuid>.<metric>` from that prefix
	// (fixed 2026-12-14), so live and replay both show "<vm name>.<metric>". The reader's own body carries the route's labels.
	const raw3: any = await recent.metrics(new URLSearchParams(`series=vm.*&from=${new Date(now - 2 * H).toISOString()}&to=${new Date(now).toISOString()}`));
	check("as-of metrics: prefix expansion and VM labels are the broker route's (labels from the world's VM list)",
		b3.series[0]?.name === `vm.${UUID_A}.cpu` && b3.series[0]?.label === "web-01.cpu" && raw3?.body?.labels?.[`vm.${UUID_A}`] === "web-01", J([b3.series[0]?.name, b3.series[0]?.label, raw3?.body?.labels]));
	const bad: any = await run(mq2, { series: "Bad Name" });
	check("as-of metrics: metrics_query's series check is the tool's own error, answered without data (code)", typeof bad.thrown === "string" && /series must be/.test(bad.thrown) && r2.records[2]?.source === "code", J([bad, r2.records]));
	recent.close();
	check("as-of metrics: a missing store answers nothing (NO_RECORDING)", await (async () => {
		const r3 = replayTools(old, DEFS, { asof: asOfReaders({ logFile: null, metricsFile: path.join(scratch, "none.db"), memory: null, at: oldAt }) });
		return textOf(await run(r3.tools.find((t: any) => t.name === "metrics_query"), { series: "hw.inlet" })) === NO_RECORDING && r3.records[0].source === "none";
	})());
}

// ---- as-of memory_search: an entry written after the case time is hidden ------------------------------------------------
{
	const e = (id: string, at: string, title: string, extra: Partial<MemoryEntry> = {}): MemoryEntry => ({
		id, kind: "entry", author: "owner", at, match: { duty: "hardware", pattern: "fan * at *" }, title, cause: "dust", fix: "cleaned", plans: [], refs: [], prev: "0", hash: "h", ...extra,
	} as MemoryEntry);
	const mem = [
		e("m1", "2026-11-20T10:00:00.000Z", "Fan 3 runs high after dust build-up"),
		e("m2", "2026-12-05T10:00:00.000Z", "Fan 3 high: written AFTER the case"),
		e("m3", "2026-12-06T10:00:00.000Z", "m1 superseded after the case", { kind: "supersede", target: "m1" }),
	];
	const r = replayTools(triageCase([], { world: undefined }), DEFS, { asof: asOfReaders({ logFile: null, metricsFile: null, memory: mem, at: "2026-12-01T11:00:00.000Z" }) });
	const out = textOf(await run(r.tools.find((t: any) => t.name === "memory_search"), { duty: "hardware" }));
	check("as-of memory_search: shows the entry current at the case time, hides one written later (and a later supersede)",
		out.includes("m1") && out.includes("dust build-up") && !out.includes("AFTER the case") && !out.includes("superseded after") && r.records[0]?.source === "asof", out);
	const none = replayTools(triageCase([], { world: undefined }), DEFS, { asof: asOfReaders({ logFile: null, metricsFile: null, memory: null, at: "2026-12-01T11:00:00.000Z" }) });
	check("as-of memory_search: no memory copy given answers NO_RECORDING", textOf(await run(none.tools.find((t: any) => t.name === "memory_search"), { duty: "hardware" })) === NO_RECORDING);
}

// ---- the getter injection changes nothing live ---------------------------------------------------------------------------
{
	check("no replayed call above reached the network (fetch never called)", fetchCalls === 0, String(fetchCalls));
	const t: any = (createSkills({ url: "http://fake.invalid", token: "t" }) as any).tools.find((x: any) => x.name === "host_summary");
	const res: any = await run(t, {});
	check("createSkills without a getter still reads through brokerGet (fetch)", fetchCalls === 1 && /no network in this test/.test(res.thrown ?? ""), J(res));
}

fs.rmSync(scratch, { recursive: true, force: true });
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
