// world-test.ts: unit tests for the world record (RSI R0 Task 3, src/world.ts) with a fake broker getter and scratch folders:
// no broker, no model, no host. The verb list, the bounds (8 in flight, 20 s, 4 MiB), saving (gzip, mode 600, atomic), retention
// and the recorder the wiring calls (never throws, never awaited, failures counted once).
// Run: node projects/management-agent/agent/tests/world-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const W = await import("../src/world.ts");

let fails = 0, total = 0;
const check = (name: string, ok: boolean, detail = "") => { total++; if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const J = (v: unknown) => JSON.stringify(v);
const scratch = mkdtempSync(join(process.env.WORLD_TEST_TMP ?? tmpdir(), "world-test-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A vms body of four VMs: web-01 running, db-01 halted, a sandbox (running, tagged), and a restore copy whose name needs encoding.
const COPY = "[restore test] web-01 (2026-12-14)";
const VMS = [
	{ name: "web-01", power_state: "Running", tags: [] },
	{ name: "db-01", power_state: "Halted", tags: ["vmh-agent"] },
	{ name: "sbx-a-01", power_state: "Running", tags: ["sandbox", "owner:pi"] },
	{ name: COPY, power_state: "Paused", tags: ["restore-test"] },
];
const enc = encodeURIComponent;

// --- the verb list (spec section 1 and Ruling P)
{
	const v = W.worldVerbs(VMS);
	const fixed = ["host", "srs", "networks", "backups", "patch-status", "log?entries=50", "lock", "guard", "autopilot", "hardware", "vms", "inventory", "iso-catalogue", "firmware", "firmware-catalogue", "bios", "sandboxes"];
	check("verbs: the fixed list is all there", fixed.every((x) => v.includes(x)), J(v));
	check("verbs: the fleet availability windows 7 and 30", v.includes("availability?days=7") && v.includes("availability?days=30"));
	check("verbs: vms/<name> for every VM, names encoded", [VMS[0].name, "db-01", "sbx-a-01", COPY].every((n) => v.includes(`vms/${enc(n)}`)) && v.includes("vms/%5Brestore%20test%5D%20web-01%20(2026-12-14)"), J(v));
	check("verbs: stats only for a RUNNING non-sandbox VM", v.filter((x) => x.endsWith("/stats")).join() === "vms/web-01/stats", J(v.filter((x) => x.endsWith("/stats"))));
	check("verbs: per-VM inventory for every non-sandbox VM, none for a sandbox", v.includes("vms/web-01/inventory") && v.includes("vms/db-01/inventory") && v.includes(`vms/${enc(COPY)}/inventory`) && !v.some((x) => x.includes("sbx-a-01") && x.endsWith("/inventory")));
	check("verbs: availability for each non-sandbox VM and each window, encoded",
		["web-01", "db-01", COPY].every((n) => [7, 30].every((d) => v.includes(`availability?vm=${enc(n)}&days=${d}`))) && !v.some((x) => x.startsWith("availability?vm=sbx-a-01")), J(v));
	check("verbs: no duplicates, none of the unrecorded ones (health, diag, metrics, memory)", new Set(v).size === v.length && !v.some((x) => /^health|diag$|^metrics|^memory/.test(x)));
	check("verbs: a failed or odd vms body leaves the fixed list and the fleet windows only", W.worldVerbs({ error: "x" }).length === fixed.length + 2 && W.worldVerbs(undefined).length === fixed.length + 2);
	check("verbs: a duplicate name is listed once", W.worldVerbs([VMS[0], VMS[0]]).filter((x) => x === "vms/web-01").length === 1);
}

// --- capture: the bounds
const speed = { owner: { n: 3 } };
/** A fake getter: bodies by verb (default `{ ok: verb }`), optional per-verb delay or failure, and an in-flight counter. */
function fake(o: { bodies?: Record<string, unknown>; delay?: (verb: string) => number; fail?: Record<string, any> } = {}) {
	const st = { inflight: 0, max: 0, calls: [] as string[] };
	const get = async (verb: string) => {
		st.calls.push(verb); st.inflight++; st.max = Math.max(st.max, st.inflight);
		try {
			await sleep(o.delay?.(verb) ?? 2);
			if (o.fail && Object.hasOwn(o.fail, verb)) throw o.fail[verb];
			if (verb === "vms") return VMS;
			return o.bodies && Object.hasOwn(o.bodies, verb) ? o.bodies[verb] : { verb };
		} finally { st.inflight--; }
	};
	return { get, st };
}
{
	const f = fake();
	const snap = await W.captureWorld(f.get, { conversation: "incident-x-1", speed });
	const want = W.worldVerbs(VMS);
	check("capture: every listed verb is recorded, plus agent_speed", want.every((v) => snap.verbs[v]?.ok === true) && J(snap.verbs["agent_speed"]) === J({ ok: true, body: speed }), J(Object.keys(snap.verbs)));
	check("capture: the bodies are the getter's, raw", J((snap.verbs["host"] as any).body) === J({ verb: "host" }) && J((snap.verbs["vms"] as any).body) === J(VMS));
	check("capture: version, conversation, time, ms and nothing dropped", snap.version === 1 && snap.conversation === "incident-x-1" && !Number.isNaN(Date.parse(snap.at)) && snap.ms >= 0 && snap.dropped.length === 0 && !("submission" in snap));
	check("capture: at most 8 requests in flight (and it does use the parallelism)", f.st.max <= 8 && f.st.max >= 4, `max ${f.st.max}`);
	const f2 = fake();
	const s2 = await W.captureWorld(f2.get, { conversation: "c", speed: undefined }, { parallel: 2 });
	check("capture: the parallel option is honoured, and no speed leaves agent_speed out", f2.st.max <= 2 && !("agent_speed" in s2.verbs));
}
{
	// a verb that fails is its error (with the HTTP status); a getter that throws synchronously is a failure too
	const f = fake({ fail: { guard: Object.assign(new Error("broker: nope\nsecond line"), { status: 503 }), srs: "plain string" } });
	const snap = await W.captureWorld(f.get, { conversation: "c", speed: undefined });
	const g: any = snap.verbs["guard"];
	check("capture: a failed verb is recorded with its one-line error and status, others go on", g.ok === false && g.error === "broker: nope second line" && g.status === 503 && snap.verbs["host"].ok === true);
	check("capture: a thrown non-Error is recorded too", (snap.verbs["srs"] as any).ok === false && (snap.verbs["srs"] as any).error === "plain string");
	const snap2 = await W.captureWorld((() => { throw new Error("sync boom"); }) as any, { conversation: "c", speed: undefined });
	check("capture: a getter that throws synchronously never throws out; every verb is its error", Object.values(snap2.verbs).every((r: any) => r.ok === false && r.error === "sync boom") && "vms" in snap2.verbs);
	const f3 = fake({ fail: { vms: new Error("down") } });
	const s3 = await W.captureWorld(f3.get, { conversation: "c", speed: undefined });
	check("capture: with vms failed, the fixed list is still read (no per-VM verbs)", (s3.verbs["vms"] as any).ok === false && s3.verbs["host"].ok === true && !Object.keys(s3.verbs).some((k) => k.startsWith("vms/")));
}
{
	// the time budget: a slow verb is "timeout" and the call returns at about the budget, not when the slow verb ends
	const f = fake({ delay: (v) => (v === "hardware" ? 5_000 : 2) });
	const t = Date.now();
	const snap = await W.captureWorld(f.get, { conversation: "c", speed: undefined }, { budgetMs: 300 });
	const took = Date.now() - t;
	check("budget: a verb still running at the budget is recorded as a timeout, and the call returns by then", J(snap.verbs["hardware"]) === J({ ok: false, error: "timeout" }) && took >= 250 && took < 1500, `took ${took} ms`);
	check("budget: the verbs that finished in time are kept", snap.verbs["host"].ok === true && snap.verbs["lock"].ok === true);
	// many slow verbs behind a small pool: the ones never started are timeouts and are never called after the budget
	const f2 = fake({ delay: () => 120 });
	const s2 = await W.captureWorld(f2.get, { conversation: "c", speed: undefined }, { budgetMs: 250, parallel: 2 });
	const timedOut = Object.entries(s2.verbs).filter(([, r]: any) => r.ok === false && r.error === "timeout").map(([k]) => k);
	await sleep(400);
	check("budget: verbs not yet started at the budget are timeouts and are never requested", timedOut.length > 0 && timedOut.some((k) => !f2.st.calls.includes(k)) && f2.st.max <= 2, J({ timedOut: timedOut.length, calls: f2.st.calls.length }));
}
{
	// the size cap: stats first, then details, only as many as needed; the fixed verbs are never dropped
	const big = (n: number) => ({ pad: "x".repeat(n) });
	const bodies: Record<string, unknown> = { "vms/web-01/stats": big(3000), "vms/web-01": big(3000), "vms/db-01": big(3000), host: big(500) };
	const f = fake({ bodies });
	const snap = await W.captureWorld(f.get, { conversation: "c", speed: undefined }, { capBytes: 8_000 });
	check("cap: over the cap, stats go first and the rest stay when that is enough", J(snap.dropped) === J(["vms/web-01/stats"]) && !("vms/web-01/stats" in snap.verbs) && "vms/web-01" in snap.verbs && "vms/db-01" in snap.verbs, J(snap.dropped));
	const snap2 = await W.captureWorld(fake({ bodies }).get, { conversation: "c", speed: undefined }, { capBytes: 4_000 });
	check("cap: then the per-VM details, listed in dropped; fixed verbs stay", snap2.dropped[0] === "vms/web-01/stats" && snap2.dropped.some((d) => d.startsWith("vms/") && !d.endsWith("/stats")) && "host" in snap2.verbs && "vms" in snap2.verbs, J(snap2.dropped));
	check("cap: dropped verbs are really gone from the snapshot", snap2.dropped.every((d) => !(d in snap2.verbs)));
	const snap3 = await W.captureWorld(fake({ bodies }).get, { conversation: "c", speed: undefined }, { capBytes: 10_000_000 });
	check("cap: under the cap nothing is dropped", snap3.dropped.length === 0);
}

// --- saving
const dir = join(scratch, "world");
const snapA = { version: 1 as const, at: "2026-12-14T10:00:00.000Z", conversation: "incident-a-1", verbs: { host: { ok: true as const, body: { v: 1 } }, srs: { ok: false as const, error: "x" } }, dropped: [], ms: 5 };
{
	await W.saveWorld(dir, "101", snapA);
	const file = join(dir, "101.json.gz");
	const st = statSync(file);
	const back = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"));
	check("save: gzip that round-trips, with the submission id added", J(back) === J({ ...snapA, submission: "101" }), J(back));
	check("save: file mode 600 and folder mode 700", (st.mode & 0o777) === 0o600 && (statSync(dir).mode & 0o777) === 0o700, `${(st.mode & 0o777).toString(8)} ${(statSync(dir).mode & 0o777).toString(8)}`);
	check("save: no temporary file is left behind", readdirSync(dir).every((n) => n.endsWith(".json.gz")), J(readdirSync(dir)));
	await W.saveWorld(dir, "101", { ...snapA, ms: 9 });
	check("save: the same submission replaces its file (atomic rename)", JSON.parse(gunzipSync(readFileSync(file))).ms === 9 && readdirSync(dir).length === 1);
	let threw = 0;
	for (const bad of ["../x", "a/b", "", "a b", "x".repeat(80)]) { try { await W.saveWorld(dir, bad, snapA); } catch { threw++; } }
	check("save: a submission id that is not a plain token is refused (no path escape)", threw === 5 && readdirSync(dir).length === 1);
}

// --- retention
{
	const d = join(scratch, "prune");
	const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
	const day = 24 * 3600_000;
	const mk = async (id: string, ageDays: number, pad = 0) => {
		await W.saveWorld(d, id, { ...snapA, dropped: pad ? ["p".repeat(pad)] : [] });
		utimesSync(join(d, `${id}.json.gz`), (NOW - ageDays * day) / 1000, (NOW - ageDays * day) / 1000);
	};
	await mk("old1", 200); await mk("old2", 181); await mk("mid", 100); await mk("new", 1);
	writeFileSync(join(d, "notes.txt"), "keep me");
	const removed = await W.pruneWorld(d, { days: 180, bytes: 1e9, now: NOW });
	check("prune: files older than the days limit go, others stay, other files untouched", removed === 2 && J(readdirSync(d).sort()) === J(["mid.json.gz", "new.json.gz", "notes.txt"]), J(readdirSync(d)));
	// size: three files, limit just over the two newest -> the oldest goes first
	const d2 = join(scratch, "prune2");
	const mk2 = async (id: string, ageDays: number) => { await W.saveWorld(d2, id, snapA); utimesSync(join(d2, `${id}.json.gz`), (NOW - ageDays * day) / 1000, (NOW - ageDays * day) / 1000); };
	await mk2("a", 30); await mk2("b", 20); await mk2("c", 10);
	const one = statSync(join(d2, "a.json.gz")).size;
	const r2 = await W.pruneWorld(d2, { days: 180, bytes: one * 2 + 1, now: NOW });
	check("prune: over the byte limit the OLDEST goes first, until it fits", r2 === 1 && J(readdirSync(d2).sort()) === J(["b.json.gz", "c.json.gz"]), J(readdirSync(d2)));
	const r3 = await W.pruneWorld(d2, { days: 180, bytes: 0, now: NOW });
	check("prune: a zero limit removes everything, oldest first", r3 === 2 && readdirSync(d2).length === 0);
	check("prune: a missing folder is nothing to prune", (await W.pruneWorld(join(scratch, "nope"), { days: 1, bytes: 1 })) === 0);
}

// --- the recorder the wiring calls
{
	W.resetWorldFailures();
	const base = (extra: any = {}) => ({ get: async (v: string) => (v === "vms" ? VMS : { v }), speed: () => speed, dir: join(scratch, "rec"), ...extra });
	// saved when both the capture and attach have happened, whichever is last
	const saves: any[] = [];
	const rec = W.startWorldRecord("explain-abc", base({ save: async (_d: string, id: string, s: any) => { saves.push({ id, conv: s.conversation, n: Object.keys(s.verbs).length }); } }));
	await sleep(100);
	check("record: nothing is saved before the submission is attached", saves.length === 0);
	rec.attach("777"); await sleep(50);
	check("record: saved once the run is attached (capture already done), under the submission id", saves.length === 1 && saves[0].id === "777" && saves[0].conv === "explain-abc" && saves[0].n > 20, J(saves));
	// attach first, capture later
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const saves2: string[] = [];
	const rec2 = W.startWorldRecord("incident-x-2", { ...base(), capture: async () => { await gate; return { version: 1, at: "t", conversation: "incident-x-2", verbs: { host: { ok: true, body: 1 } }, dropped: [], ms: 1 }; }, save: async (_d: string, id: string) => { saves2.push(id); } });
	rec2.attach("888"); await sleep(30);
	check("record: attached first, it saves when the capture ends", saves2.length === 0 && (release(), await sleep(30), saves2.join() === "888"));
	// a capture that never resolves: attach is harmless, nothing saved, nothing thrown, nothing counted
	const neverSaves: string[] = [];
	const rec3 = W.startWorldRecord("incident-x-3", { ...base(), capture: () => new Promise(() => {}), save: async (_d: string, id: string) => { neverSaves.push(id); } });
	rec3.attach("999"); await sleep(30);
	check("record: a capture that never ends saves nothing and throws nothing", neverSaves.length === 0 && W.worldFailureCount() === 0);
	// a run that is never attached saves nothing
	const unatt: string[] = [];
	W.startWorldRecord("incident-x-4", { ...base(), save: async (_d: string, id: string) => { unatt.push(id); } }); await sleep(60);
	check("record: a run that is never submitted saves nothing", unatt.length === 0);

	// failures: capture rejects, save rejects, no verb answered: each counted ONCE per investigation, logged once, never thrown
	const logs: string[] = [];
	let counted = 0;
	const r4 = W.startWorldRecord("incident-x-5", { ...base(), log: (m: string) => logs.push(m), fail: () => { counted++; }, capture: async () => { throw new Error("capture boom\nline2"); } });
	r4.attach("1"); r4.attach("2"); await sleep(40);
	check("record: a capture failure is counted once and logged once (one line), the run is not affected", counted === 1 && logs.length === 1 && !/\n/.test(logs[0]) && /capture boom/.test(logs[0]), J({ counted, logs }));
	const logs5: string[] = []; let counted5 = 0;
	const r5 = W.startWorldRecord("incident-x-6", { ...base(), log: (m: string) => logs5.push(m), fail: () => { counted5++; }, save: async () => { throw new Error("disk full"); } });
	r5.attach("3"); await sleep(60);
	check("record: a save failure is counted once and logged once", counted5 === 1 && logs5.length === 1 && /disk full/.test(logs5[0]), J({ counted5, logs5 }));
	const logs6: string[] = []; let counted6 = 0;
	const r6 = W.startWorldRecord("incident-x-7", { get: async () => { throw new Error("broker down"); }, dir: join(scratch, "rec"), log: (m: string) => logs6.push(m), fail: () => { counted6++; }, save: async () => {} });
	r6.attach("4"); await sleep(60);
	check("record: a snapshot in which no verb answered counts as one failure", counted6 === 1 && /no verb answered/.test(logs6[0] ?? ""), J({ counted6, logs6 }));
	const r7 = W.startWorldRecord("incident-x-8", { ...base(), speed: () => { throw new Error("speed boom"); }, fail: () => { throw new Error("counter boom"); }, log: () => { throw new Error("log boom"); }, capture: async () => { throw new Error("x"); } });
	let threw = false; try { r7.attach("5"); await sleep(30); } catch { threw = true; }
	check("record: even a throwing counter, logger and speed reader never throw out", !threw);

	// RSI R1 E6: the alerts the run was started for, kept with the snapshot; the scope (a VM name) resolved to a uuid through the
	// snapshot's own VM list, by exact unique name only; the ledger fingerprint kept when it is 16 hex.
	const UA = "11111111-1111-4111-8111-111111111111", UB = "22222222-2222-4222-8222-222222222222", UC = "33333333-3333-4333-8333-333333333333";
	const VMU = [{ name: "web-01", uuid: UA.toUpperCase() }, { name: "web-010", uuid: UB }, { name: "dup", uuid: UB }, { name: "dup", uuid: UC }];
	const alertSaves: any[] = [];
	const ra = W.startWorldRecord("incident-inventory-3", { ...base({ get: async (v: string) => (v === "vms" ? VMU : { v }) }), save: async (_d: string, _id: string, sn: any) => { alertSaves.push(sn); } },
		[{ duty: "inventory", text: "unit failed on web-01", scope: "web-01", fp: "0123456789abcdef" }, { duty: "health", text: "fan 3", scope: "host", fp: "NOT-HEX" },
			{ duty: "guard", text: "x", scope: "dup" }, { duty: "guard", text: "y", scope: "web-0" }, { duty: "autopilot", text: "z" }]);
	ra.attach("4242"); await sleep(60);
	const al = alertSaves[0]?.alerts;
	check("record: alerts kept in order; the scope web-01 becomes its uuid (lower-case), exact name only (not web-010)", al?.length === 5 && al[0].vm === UA && al[0].fp === "0123456789abcdef" && al[0].duty === "inventory" && al[0].text === "unit failed on web-01", J(al));
	check("record: host, a name two VMs share, a name no VM has, and no scope get no vm; a malformed fp is left out", [1, 2, 3, 4].every((i) => al?.[i] && al[i].vm === undefined) && al?.[1].fp === undefined && al?.[2].fp === undefined, J(al));
	check("record (fix round 1): each alert keeps its scope as the caller held it; none or empty is host", J(al?.map((x: any) => x.scope)) === J(["web-01", "host", "dup", "web-0", "host"]), J(al));
	const noAlerts: any[] = [];
	const rn = W.startWorldRecord("incident-x-9", { ...base(), save: async (_d: string, _id: string, sn: any) => { noAlerts.push(sn); } });
	rn.attach("4243"); await sleep(60);
	check("record: no alerts given, no alerts field (an explanation of a rise or a stretch)", noAlerts.length === 1 && !("alerts" in noAlerts[0]));
	check("worldAlerts: no VM list (the vms read failed) gives no vm; at most WORLD_ALERTS_MAX alerts, texts cut", W.worldAlerts([{ duty: "d", text: "t", scope: "web-01" }], undefined)[0].vm === undefined
		&& W.worldAlerts(Array.from({ length: 30 }, () => ({ duty: "d", text: "x".repeat(5000) })), VMU).length === W.WORLD_ALERTS_MAX
		&& W.worldAlerts([{ duty: "d", text: "x".repeat(5000) }], VMU)[0].text.length === W.WORLD_ALERT_TEXT_MAX);

	// the failure count the self duty shows
	W.resetWorldFailures();
	const T = 1_000_000_000;
	W.noteWorldFailure(T); W.noteWorldFailure(T + 3600_000); W.noteWorldFailure(T + 25 * 3600_000);
	check("count: failures over the last 24 h only", W.worldFailureCount(T + 26 * 3600_000) === 1 && W.worldFailureCount(T + 50 * 3600_000) === 0 && W.worldFailureCount(T + 25 * 3600_000, 48 * 3600_000) === 3);
	W.resetWorldFailures();
	check("count: reset empties it", W.worldFailureCount() === 0);
}

rmSync(scratch, { recursive: true, force: true });
console.log(`\n${total - fails}/${total} checks passed`);
process.exit(fails ? 1 : 0);
