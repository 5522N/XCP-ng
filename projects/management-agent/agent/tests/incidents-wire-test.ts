// incidents-wire-test.ts: unit tests for the wiring of the maintenance-aware incidents into the triage loop
// (src/incidents-wire.ts, roadmap 1.2, Wave 1 Task 4b): the AGENT_INCIDENTS modes (observe, on, off), the masking of
// folded alerts before nextBatch, the recovery check through an injected seam, the all-clear line, the restart from the
// state file, the lanes of guard and hardware-critical alerts, the console/MCP views, and model.sh's validation of
// AGENT_INCIDENTS. No broker, no model, no durable store, no Docker: lock and plan replies are fixtures, the clock is a
// parameter, the seam is a fake.
// Run: node projects/management-agent/agent/tests/incidents-wire-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emptyState, HOST_FOLD_MAX_MS, loadState, RECOVERY_DELAY_MS, recoveryDue, saveState, type LockStatus, type PlanView, type State } from "../src/incidents.ts";
import { ALL_CLEAR, freshReadHealth, incidentMode, incidentStep, incidentsSummary, incidentsView, nextPassed, noteReads, parseRecoveryIds, READ_FAIL_MAX, READ_LOG_EVERY_MS, READ_LOG_FROM, RECOVERY_IDS_MAX, RECOVERY_LINE_MAX, RECOVERY_PASS_MAX, recoveryMayTake, REPEATS_LINE, runRecovery, WHY_MAX, withRecoveryId, type ReadHealth, type RecoveryDeps } from "../src/incidents-wire.ts";
import { mergeOnDisk, nextBatch, TRIAGE_BATCH } from "../src/triage-open.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const here = dirname(fileURLToPath(import.meta.url));
const T0 = Date.parse("2026-12-11T09:00:00Z"), MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const alert = (t: number, duty: string, text: string, scope?: string, fp?: string) => ({ at: iso(t), duty, level: "alert" as const, text, ...(scope ? { scope } : {}), ...(fp ? { fp } : {}) });
const vmLock = (vms: string[], since = T0): LockStatus => ({ held: true, info: { holder: "owner-shell", op: "kernel work", pid: 7, since: iso(since), vms } });
const hostLock = (since = T0): LockStatus => ({ held: true, info: { holder: "owner", op: "BIOS update", pid: 8, since: iso(since), kind: "maintenance" } });
const noLock: LockStatus = { held: false };
const triageSt = () => ({ lastAt: iso(T0 - 10 * MIN), seen: {} as Record<string, string> });

// A world for runRecovery: a fake seam (investigate), a lane that can be made busy, and the log.
function seam(opts: { busy?: boolean; throws?: boolean } = {}) {
	const batches: any[][] = [], logs: string[] = [];
	const deps: RecoveryDeps = {
		laneFree: () => !opts.busy,
		investigate: async (batch) => { if (opts.throws) throw new Error("an investigation is still open in the ordinary lane"); batches.push(batch); },
		log: (m) => logs.push(m),
	};
	return { deps, batches, logs };
}

// ---- config: the mode parser (the container's half of the rule; model.sh is tested below)
check("mode: unset or empty is observe (the default)", incidentMode(undefined) === "observe" && incidentMode("") === "observe");
check("mode: observe, on and off are accepted", incidentMode("observe") === "observe" && incidentMode("on") === "on" && incidentMode("off") === "off");
// Fix round 1 (M7): whitespace is refused, not trimmed, exactly as model.sh refuses it.
for (const bad of ["ON", "1", "yes", "observe ", " on", "  ", "of"]) {
	let msg = ""; try { incidentMode(bad); } catch (e: any) { msg = String(e?.message); }
	check(`mode: refuses "${bad}" loudly (the agent stops at start, as AGENT_IDLE_COMPACT does)`, /AGENT_INCIDENTS must be observe, on or off/.test(msg), msg);
}

// ---- R1: a patch-run lock and a lock without vms open no window
{
	const items = [alert(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a")];
	const a = incidentStep(emptyState(), { held: true, patch_run: true }, [], items, "on", T0 + 3 * MIN);
	const b = incidentStep(emptyState(), { held: true, info: { holder: "job", op: "a job", pid: 9, since: iso(T0), kind: "job" } }, [], items, "on", T0 + 3 * MIN);
	check("R1: a patch-run lock (no record) opens no window and folds nothing", a.state.windows.length === 0 && a.triageItems[0].level === "alert");
	check("R1: a plain job lock without vms opens no window and folds nothing", b.state.windows.length === 0 && b.triageItems[0].level === "alert");
}

// ---- observe mode: every alert is triaged as today, the folding is recorded
{
	const items = [alert(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a"), alert(T0 + 2 * MIN, "inventory", "inventory: guest-b needs a reboot", "guest-b")];
	const r = incidentStep(emptyState(), vmLock(["guest-a"]), [], items, "observe", T0 + 3 * MIN);
	const pick = nextBatch(r.triageItems, triageSt(), T0 + 3 * MIN);
	check("observe: the folding is recorded in the state (the guest-a alert is in the window)", r.state.windows.length === 1 && r.state.windows[0].folded.length === 1 && r.folded === 1);
	check("observe: every alert goes to triage unchanged (both in the next ordinary batch)", r.triageItems.every((i, k) => i === items[k]) && pick.lane === "ordinary" && pick.plan?.todo.length === 2, JSON.stringify(pick.plan?.todo));
	check("observe: nothing is marked withheld", r.state.windows[0].withheld !== true);
}

// ---- m2: a window recorded under observe is not withheld on the first tick after the switch to "on"
{
	const a = alert(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a");
	const o = incidentStep(emptyState(), vmLock(["guest-a"]), [], [a], "observe", T0 + 3 * MIN);
	const n = incidentStep(o.state, vmLock(["guest-a"]), [], [a], "on", T0 + 4 * MIN);
	check("m2: first 'on' tick keeps the observe-recorded window unmarked (its alert was triaged under observe)", n.state.windows.length === 1 && n.state.windows[0].withheld !== true, JSON.stringify(n.state.windows[0]?.withheld));
	const b = alert(T0 + 4 * MIN, "inventory", "inventory: guest-a disk is filling", "guest-a");
	const n2 = incidentStep(n.state, vmLock(["guest-a"]), [], [a, b], "on", T0 + 5 * MIN);
	check("m2: an alert folded while 'on' marks that window withheld", n2.state.windows[0].withheld === true);
}

// ---- mode on: a folded alert is kept out of the batch and starts no triage
{
	const a = alert(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a");
	const b = alert(T0 + 2 * MIN, "inventory", "inventory: guest-b needs a reboot", "guest-b");
	const r = incidentStep(emptyState(), vmLock(["guest-a"]), [], [a, b], "on", T0 + 3 * MIN);
	const pick = nextBatch(r.triageItems, triageSt(), T0 + 3 * MIN);
	check("on: the folded alert is recorded under its window and the window is marked withheld", r.state.windows[0].folded.length === 1 && r.state.windows[0].withheld === true);
	check("on: the batch holds only the alert outside the window", pick.lane === "ordinary" && pick.plan?.todo.length === 1 && pick.plan.todo[0].text === b.text, JSON.stringify(pick.plan?.todo));
	// The masked copy keeps its identity (at, duty, text), so the triage cursor moves past it and never waits on it.
	const only = incidentStep(emptyState(), vmLock(["guest-a"]), [], [a], "on", T0 + 3 * MIN);
	const p2 = nextBatch(only.triageItems, triageSt(), T0 + 3 * MIN);
	check("on: with only a folded alert, no triage starts and the cursor moves past it (nothing left waiting)",
		p2.lane === null && p2.plan?.waiting === 0 && p2.plan?.next.cursor?.text === a.text, JSON.stringify(p2.plan));
	check("on: the step does not change the feed items it was given", a.level === "alert" && only.triageItems[0] !== a);
}

// ---- guard and hardware critical: never folded, and each stays in its lane
{
	const guard = alert(T0 + 2 * MIN, "guard", "guest-a probed 14 ports; contained", "guest-a");
	const hw = alert(T0 + 2 * MIN, "hardware", "hardware critical ctrl: controller at 81 C", "host");
	const r = incidentStep(emptyState(), hostLock(), [], [guard, hw], "on", T0 + 3 * MIN);
	check("on: guard and hardware-critical alerts inside a host window are never folded", r.state.windows[0].folded.length === 0 && r.triageItems.every((i) => i.level === "alert"));
	const p1 = nextBatch(r.triageItems, triageSt(), T0 + 3 * MIN);
	check("... the guard alert takes the urgent lane", p1.lane === "urgent" && p1.plan?.todo.length === 1 && p1.plan.todo[0].duty === "guard");
	const p2 = nextBatch(r.triageItems, { ...triageSt(), openUrgent: { id: 1, n: 1 } }, T0 + 3 * MIN);
	check("... and the hardware-critical alert the ordinary lane", p2.lane === "ordinary" && p2.plan?.todo.length === 1 && p2.plan.todo[0].duty === "hardware");
}

// ---- off: no folding, no recording
{
	const a = alert(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a");
	const r = incidentStep(emptyState(), vmLock(["guest-a"]), [], [a], "off", T0 + 3 * MIN);
	check("off: the window is still tracked (so it can be closed and bounded) but nothing is folded or recorded", r.state.windows.length === 1 && r.state.windows[0].folded.length === 0 && r.folded === 0 && r.triageItems[0] === a);
}

// A closed window with folded alerts, due for its recovery check: folded at T0+2, lock released at T0+5, due at T0+15.
function dueState(mode: "observe" | "on", items = [alert(T0 + 2 * MIN, "health", "health: guest-a does not answer", "guest-a", "aaaaaaaaaaaaaaaa"), alert(T0 + 3 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a", "bbbbbbbbbbbbbbbb")]) {
	const s1 = incidentStep(emptyState(), vmLock(["guest-a"]), [], items, mode, T0 + 4 * MIN).state;
	const s2 = incidentStep(s1, noLock, [], items, mode, T0 + 5 * MIN).state;
	return s2;
}
const DUE = T0 + 5 * MIN + RECOVERY_DELAY_MS;
const fixedLedger = (fps: string[], at = T0 + 6 * MIN) => ({ byId: Object.fromEntries(fps.map((fp) => [fp, { state: "fixed", state_at: iso(at) }])) });

// ---- mode on, recovery: one still-wrong alert makes ONE ordinary-lane batch
{
	const s = dueState("on");
	check("recovery: the window is due 10 minutes after it closed", recoveryDue(s, DUE - 1).length === 0 && recoveryDue(s, DUE).length === 1);
	const w = seam();
	// The health alert's duty recovered (ledger fixed after the window opened); the inventory one did not.
	const r = await runRecovery(s, "on", fixedLedger(["aaaaaaaaaaaaaaaa"]), { health: { ok: true }, inventory: { ok: false } }, DUE, w.deps);
	check("on: a still-wrong alert is investigated as one batch through the seam", w.batches.length === 1 && w.batches[0].length === 1 && w.batches[0][0].text === "inventory: guest-a needs a reboot" && r.submitted, JSON.stringify(w.batches));
	check("on: the batch items are alerts with their duty, scope and fingerprint (the seam keys the incident on them)", w.batches[0][0].level === "alert" && w.batches[0][0].duty === "inventory" && w.batches[0][0].scope === "guest-a" && w.batches[0][0].fp === "bbbbbbbbbbbbbbbb");
	check("on: no all-clear line when something is still wrong", r.posts.length === 0);
	check("on: the window is marked recovered with outcome re-investigated (1)", r.state.windows[0].recovered === DUE && r.state.windows[0].outcome?.kind === "reinvestigated" && r.state.windows[0].outcome?.still === 1 && recoveryDue(r.state, DUE + MIN).length === 0);
}

// ---- mode on, recovery: the lane is busy → the window stays due
{
	const s = dueState("on");
	for (const [name, opts] of [["reports busy", { busy: true }], ["throws", { throws: true }]] as const) {
		const w = seam(opts);
		const r = await runRecovery(s, "on", undefined, { inventory: { ok: false } }, DUE, w.deps);
		check(`on: when the ordinary lane ${name}, nothing is submitted and the window stays due (not marked recovered)`,
			!r.submitted && r.posts.length === 0 && r.state.windows[0].recovered === null && recoveryDue(r.state, DUE + MIN).length === 1 && w.batches.length === 0);
	}
	// ... and the next tick, with the lane free, runs it.
	const w = seam();
	const r = await runRecovery(s, "on", undefined, { inventory: { ok: false } }, DUE + 2 * MIN, w.deps);
	check("on: a later tick with the lane free runs the deferred recovery", r.submitted && w.batches.length === 1 && r.state.windows[0].recovered !== null);
}

// ---- mode on, recovery: all clear → the exact line, once
{
	const s = dueState("on");
	const ok = { health: { ok: true }, inventory: { ok: true } };
	const w = seam();
	const r1 = await runRecovery(s, "on", fixedLedger(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]), ok, DUE, w.deps);
	check("on: nothing still wrong → the single line 'maintenance <why> ended; all clear'", r1.posts.length === 1 && r1.posts[0] === "maintenance kernel work ended; all clear" && r1.posts[0] === ALL_CLEAR("kernel work"), JSON.stringify(r1.posts));
	check("on: the all-clear starts no triage and marks the window recovered (outcome all clear)", w.batches.length === 0 && !r1.submitted && r1.state.windows[0].recovered === DUE && r1.state.windows[0].outcome?.kind === "all-clear");
	const r2 = await runRecovery(r1.state, "on", fixedLedger(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]), ok, DUE + MIN, w.deps);
	check("on: a second tick posts nothing more (the line comes exactly once)", r2.posts.length === 0 && w.batches.length === 0);
	// The line holds no guest text: a folded alert's text never reaches it.
	check("on: the all-clear line quotes no alert text", !/does not answer|needs a reboot/.test(r1.posts[0]));
}

// ---- observe and off: markRecovered is called, nothing is posted or submitted
{
	const s = dueState("observe");
	const w = seam();
	const r = await runRecovery(s, "observe", undefined, { inventory: { ok: false } }, DUE, w.deps);
	check("observe: the recovery check records what it would do (2 still wrong) and posts nothing, starts nothing", r.posts.length === 0 && !r.submitted && w.batches.length === 0 && r.state.windows[0].outcome?.kind === "observe" && r.state.windows[0].outcome?.still === 2);
	check("observe: markRecovered is called (the window is no longer due, so the state stays bounded)", r.state.windows[0].recovered === DUE && recoveryDue(r.state, DUE + MIN).length === 0);
	// An off-mode window: built in observe (off records nothing), then checked in off.
	const r2 = await runRecovery(s, "off", undefined, undefined, DUE, w.deps);
	check("off: markRecovered is called too, with outcome 'off', and nothing is posted or submitted", r2.state.windows[0].recovered === DUE && r2.state.windows[0].outcome?.kind === "off" && r2.posts.length === 0 && !r2.submitted && w.batches.length === 0);
}

// ---- a window whose alerts were withheld under "on" gets the real recovery whatever the mode is now
{
	const s = dueState("on");
	const w = seam();
	const r = await runRecovery(s, "observe", undefined, { inventory: { ok: false } }, DUE, w.deps);
	check("mode switch: alerts withheld under 'on' are still re-investigated after a switch to observe (never lost)", r.submitted && w.batches.length === 1 && w.batches[0].length === 2);
	const w2 = seam();
	const r2 = await runRecovery(s, "off", undefined, { inventory: { ok: false } }, DUE, w2.deps);
	check("mode switch: ... and after a switch to off", r2.submitted && w2.batches.length === 1);
}

// ---- one recovery submission per tick: a second due window waits for the next tick
{
	const a = [alert(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a")];
	const b = [alert(T0 + 2 * MIN, "inventory", "inventory: guest-b needs a reboot", "guest-b")];
	let s = incidentStep(emptyState(), vmLock(["guest-a"]), [], a, "on", T0 + 3 * MIN).state;
	s = incidentStep(s, { held: true, info: { holder: "x", op: "other work", pid: 3, since: iso(T0 + MIN), vms: ["guest-b"] } }, [], b, "on", T0 + 4 * MIN).state;
	s = incidentStep(s, noLock, [], [], "on", T0 + 5 * MIN).state;
	const w = seam();
	const r = await runRecovery(s, "on", undefined, { inventory: { ok: false } }, DUE, w.deps);
	check("on: two due windows → one submission this tick; the other stays due", w.batches.length === 1 && recoveryDue(r.state, DUE + MIN).length === 1, JSON.stringify(r.state.windows.map((x) => [x.id, x.recovered])));
}

// ---- restart: windows and pending recovery checks come back from the state file
{
	const dir = mkdtempSync(join(tmpdir(), "t4b-incidents-wire-"));
	try {
		const file = join(dir, "incidents.json");
		// Before the restart: a window opened, folded an alert under "on", and closed; the check is pending.
		saveState(file, dueState("on"));
		// After the restart: a fresh process reads the file.
		const back = loadState(file, () => undefined);
		check("restart: the window, its folded alerts and the withheld mark are rebuilt from the state file", back.windows.length === 1 && back.windows[0].folded.length === 2 && back.windows[0].withheld === true && back.windows[0].to === T0 + 5 * MIN);
		check("restart: the pending recovery check is still due after the restart", recoveryDue(back, DUE).length === 1);
		// A rescan of the same feed after the restart (the triage cursor may be anywhere): stored once, still masked under "on".
		const items = [alert(T0 + 2 * MIN, "health", "health: guest-a does not answer", "guest-a", "aaaaaaaaaaaaaaaa")];
		const again = incidentStep(back, noLock, [], items, "on", DUE - MIN);
		check("restart: a rescan stores nothing twice and keeps the alert out of triage", again.state.windows[0].folded.length === 2 && again.triageItems[0].level !== "alert");
		const w = seam();
		const r = await runRecovery(back, "on", undefined, { health: { ok: false } }, DUE, w.deps);
		saveState(file, r.state);
		const after = loadState(file, () => undefined);
		check("restart: the outcome is written and read back", after.windows[0].outcome?.kind === "reinvestigated" && after.windows[0].recovered === DUE);
		// A hand-edited file with a bad outcome or withheld mark loses only those fields (the window is kept).
		writeFileSync(file, JSON.stringify({ version: 1, windows: [{ ...after.windows[0], outcome: { kind: "<b>x</b>", still: "many" }, withheld: "yes" }] }));
		const bad = loadState(file, () => undefined);
		check("restart: a mistyped outcome or withheld mark is dropped on load, the window kept", bad.windows.length === 1 && bad.windows[0].outcome === undefined && bad.windows[0].withheld === undefined, JSON.stringify(bad.windows[0]));
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- the views: console block and MCP summary, no guest text
{
	const MARK = "GUEST-TEXT-MARKER";
	const items = [alert(T0 + 2 * MIN, "health", `health: guest-a ${MARK}`, "guest-a"), alert(T0 + 2 * MIN, "logs", `journal: ${MARK} <img src=x>`, "guest-a")];
	let s: State = incidentStep(emptyState(), vmLock(["guest-a"]), [], items, "observe", T0 + 3 * MIN).state;
	const open = incidentsView(s, "observe", T0 + 3 * MIN);
	check("view: one open window with scope, why, from, no end, 2 folded, the mode and an observe outcome",
		open.mode === "observe" && open.windows.length === 1 && open.windows[0].scope === "guest-a" && open.windows[0].why === "kernel work" && open.windows[0].from === iso(T0) && open.windows[0].to === null
		&& open.windows[0].folded === 2 && open.windows[0].mode === "observe" && /would have folded \(observe\)/.test(open.windows[0].outcome), JSON.stringify(open));
	check("view: duties are counted, not quoted", open.windows[0].duties.health === 1 && open.windows[0].duties.logs === 1);
	s = incidentStep(s, noLock, [], items, "observe", T0 + 5 * MIN).state;
	const r = await runRecovery(s, "observe", undefined, { health: { ok: false } }, DUE, seam().deps);
	const v = incidentsView(r.state, "observe", DUE);
	check("view: after the observe check the outcome says what it would have done", /would have folded \(observe\).*2 still wrong/.test(v.windows[0].outcome), v.windows[0].outcome);
	const m = incidentsSummary(v);
	check("MCP summary: counts and window ids only", m.mode === "observe" && m.windows.length === 1 && m.windows[0] === `lock:${iso(T0)}` && typeof m.open === "number" && typeof m.pending === "number");
	check("views: no folded alert text reaches the console view or the MCP summary", !JSON.stringify(v).includes(MARK) && !JSON.stringify(m).includes(MARK) && !JSON.stringify(open).includes(MARK));
	const onV = incidentsView(dueState("on"), "on", T0 + 6 * MIN);
	check("view: an 'on' window waiting for its check reads pending", onV.windows[0].outcome === "pending");
	const ok = await runRecovery(dueState("on"), "on", fixedLedger(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]), { health: { ok: true }, inventory: { ok: true } }, DUE, seam().deps);
	check("view: outcomes 'all clear' and 're-investigated (n)'", incidentsView(ok.state, "on", DUE).windows[0].outcome === "all clear"
		&& incidentsView((await runRecovery(dueState("on"), "on", undefined, { inventory: { ok: false } }, DUE, seam().deps)).state, "on", DUE).windows[0].outcome === "re-investigated (2)");
	check("view: an unreadable state gives the mode and an error, no windows", (() => { const e = incidentsView(undefined, "on", DUE); return e.windows.length === 0 && e.mode === "on" && typeof e.error === "string"; })());
	// Hand-edited oddities never reach the console: a scope that is not a VM name, a duty that is not a duty name.
	const odd: State = { version: 1, windows: [{ id: "lock:x", from: T0, to: null, scope: ["guest-a", "<script>"], why: "w", folded: [{ at: iso(T0), duty: "<b>", text: "t" }], recovered: null }] };
	const ov = incidentsView(odd, "on", T0);
	check("view: scope names and duty names are filtered to their shapes", ov.windows[0].scope === "guest-a" && Object.keys(ov.windows[0].duties).join() === "other");
}

// ---- model.sh: AGENT_INCIDENTS accepted by the line rule, default observe, only observe|on|off
{
	const dir = mkdtempSync(join(tmpdir(), "t4b-incidents-model-"));
	try {
		let n = 0;
		const sh = (lines: string[], env: Record<string, string> = {}) => {
			const f = join(dir, `m${n++}.conf`);
			writeFileSync(f, ["AGENT_MODEL=test:1", ...lines].join("\n") + "\n");
			const r = spawnSync("zsh", ["-c", 'source "$1" || exit 1; print -r -- "$AGENT_INCIDENTS"', "x", join(here, "../model.sh")],
				{ env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", MODEL_CONF: f, ...env }, encoding: "utf8" });
			return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr };
		};
		check("model.sh: AGENT_INCIDENTS defaults to observe", sh([]).out === "observe");
		for (const v of ["observe", "on", "off"]) check(`model.sh: AGENT_INCIDENTS=${v} is accepted and passed through`, sh([`AGENT_INCIDENTS=${v}`]).out === v);
		check("model.sh: the environment wins over the file", sh(["AGENT_INCIDENTS=on"], { AGENT_INCIDENTS: "off" }).out === "off");
		for (const v of ["ON", "1", "true", "observe;on"]) {
			const r = sh([`AGENT_INCIDENTS=${v}`]);
			check(`model.sh: refuses AGENT_INCIDENTS=${v} loudly`, !r.ok && /AGENT_INCIDENTS.*observe, on or off/.test(r.err), r.err);
		}
		// The shell and the TypeScript rule agree on every value tried.
		for (const v of ["observe", "on", "off", "ON", "1", "", " on", "observe "]) {
			let ts = true; try { incidentMode(v); } catch { ts = false; }
			const shOk = v === "" ? sh([]).ok : sh([`AGENT_INCIDENTS=${v}`]).ok;
			check(`model.sh and incidentMode agree on "${v}"`, ts === shOk);
		}
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

// ==== Fix round 1 ===================================================================================================

// ---- I1: failing lock/plan reads. Drive the same loop main.ts does: noteReads, then incidentStep with its foldNew.
{
	const a1 = alert(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a");
	let s = incidentStep(emptyState(), vmLock(["guest-a"]), [], [a1], "on", T0 + 3 * MIN).state; // a window open, a1 folded
	let h: ReadHealth = freshReadHealth();
	const logs: string[] = [];
	const tick = (k: number, ok: boolean, items: any[]) => {
		const now = T0 + (4 + k) * MIN;
		const r = noteReads(h, ok, ok, now);
		h = r.health; if (r.log) logs.push(r.log);
		const step = incidentStep(s, ok ? vmLock(["guest-a"]) : undefined, ok ? [] : undefined, items, "on", now, { foldNew: r.foldNew });
		s = step.state;
		return step;
	};
	// Four failed ticks: below the limit, a new in-scope alert still folds.
	const a2 = alert(T0 + 6 * MIN, "health", "health: guest-a does not answer", "guest-a");
	let st4: any;
	for (let k = 0; k < READ_FAIL_MAX - 1; k++) st4 = tick(k, false, [a1, a2]);
	check(`I1: ${READ_FAIL_MAX - 1} failed reads in a row: a new in-scope alert still folds`, st4.triageItems[1].level === "folded" && s.windows[0].folded.length === 2);
	check("I1: the window stays open while reads fail (only a good read closes it)", s.windows[0].to === null);
	// Incon N4: the streak's first line comes at its SECOND failed tick (a single failed tick is a blip, logged by nobody).
	check("I1: a failing streak is logged once, at its second tick (not on every tick)", logs.length === 1 && /lock and plans read failed \(2 tick/.test(logs[0]), JSON.stringify(logs));
	// The fifth failed tick: new alerts are no longer folded; the ones already folded stay folded (masked).
	const a3 = alert(T0 + 8 * MIN, "backups", "backup of guest-a failed", "guest-a");
	const st5 = tick(READ_FAIL_MAX - 1, false, [a1, a2, a3]);
	check(`I1: at ${READ_FAIL_MAX} failed reads a NEW in-scope alert is not folded and goes to triage`, st5.triageItems[2].level === "alert" && !s.windows[0].folded.some((f) => f.text === a3.text) && st5.folded === 2);
	check("I1: ... the alerts folded before stay folded and masked", st5.triageItems[0].level === "folded" && st5.triageItems[1].level === "folded" && s.windows[0].folded.length === 2);
	const p = nextBatch(st5.triageItems, triageSt(), T0 + 9 * MIN);
	check("I1: ... so triage takes exactly the new alert", p.lane === "ordinary" && p.plan?.todo.length === 1 && p.plan.todo[0].text === a3.text);
	// More failing ticks within 10 minutes: no further log line; one after 10 minutes.
	for (let k = READ_FAIL_MAX; k < 9; k++) tick(k, false, [a1, a2, a3]);
	check("I1: no further line within 10 minutes of the last", logs.length === 1, JSON.stringify(logs));
	tick(11, false, [a1, a2, a3]); // 10 minutes after the first line (logged at k = 1)
	check("I1: one more line once 10 minutes have passed, saying new alerts are not folded", logs.length === 2 && /not folded until reads work again/.test(logs[1]), JSON.stringify(logs));
	check("I1: the rate limit is 10 minutes and the limit 5 ticks", READ_LOG_EVERY_MS === 10 * MIN && READ_FAIL_MAX === 5);
	// Reads work again: one line, folding resumes.
	const a4 = alert(T0 + 16 * MIN, "health", "health: guest-a slow to answer", "guest-a");
	const back = tick(12, true, [a1, a2, a3, a4]);
	check("I1: reads work again: one line saying so, and folding resumes for new alerts", logs.length === 3 && /work again.*folding resumes/.test(logs[2]) && back.triageItems[3].level === "folded" && h.fails === 0);
	// Known and accepted: an alert triage took during the failures is recorded in the window once reads work again (it is
	// inside it), so the recovery check may look at it a second time: duplicate work, never a lost alert.
	check("I1: an alert triaged during the failures is recorded once reads work again (checked again at recovery, not lost)", back.triageItems[2].level === "folded" && s.windows[0].folded.some((f) => f.text === a3.text));
	check("I1: a single good read with no failures before logs nothing", noteReads(freshReadHealth(), true, true, T0).log === undefined);
	const once = noteReads(freshReadHealth(), false, true, T0);
	check("I1: a lock read failing alone counts (and names the lock, from its second tick)", once.health.fails === 1 && /^incidents: lock read failed/.test(noteReads(once.health, false, true, T0 + MIN).log ?? ""));
}

// ---- I2: the recovery check goes only on a tick that picked nothing, unless passed over 3 times; never before hardware critical
{
	const s = dueState("on");
	const hw = alert(DUE - 30_000, "hardware", "hardware critical ctrl: controller at 81 C", "host");
	const ord = alert(DUE - 30_000, "inventory", "inventory: guest-b needs a reboot", "guest-b");
	// Tick 1: a hardware-critical alert and a due recovery in the same tick.
	const pick = nextBatch(incidentStep(s, noLock, [], [hw], "on", DUE).triageItems, triageSt(), DUE);
	check("I2: the hardware-critical alert is picked on the ordinary lane", pick.lane === "ordinary" && pick.plan?.todo[0].duty === "hardware");
	let passed = 0;
	const take = (p: typeof pick, pass: number) => recoveryMayTake({ ordinaryOpen: false, pickLane: p.lane, pickTodo: p.plan?.todo ?? [], passed: pass });
	const w = seam();
	const r = await runRecovery(s, "on", undefined, { inventory: { ok: false } }, DUE, { ...w.deps, laneFree: () => take(pick, passed) });
	check("I2: hardware critical and a due recovery in one tick: the alert goes first, the recovery stays due", !r.submitted && w.batches.length === 0 && r.waiting && recoveryDue(r.state, DUE + MIN).length === 1);
	passed = nextPassed(passed, { waiting: r.waiting, submitted: r.submitted, otherTook: pick.lane === "ordinary" });
	check("I2: being passed over counts 1", passed === 1);
	// Even after many passes a hardware-critical pick keeps its place.
	check(`I2: after ${RECOVERY_PASS_MAX}+ passes a hardware-critical pick still goes ahead`, take(pick, 10) === false);
	// Ordinary alerts on the next ticks: passed over twice more, then the recovery goes first.
	const pickOrd = nextBatch([ord], triageSt(), DUE);
	let goes: boolean[] = [];
	for (let k = 0; k < 3; k++) {
		const w2 = seam();
		const rr = await runRecovery(s, "on", undefined, { inventory: { ok: false } }, DUE + (k + 1) * MIN, { ...w2.deps, laneFree: () => take(pickOrd, passed) });
		goes.push(rr.submitted);
		passed = nextPassed(passed, { waiting: rr.waiting, submitted: rr.submitted, otherTook: pickOrd.lane === "ordinary" });
	}
	check(`I2: passed over ${RECOVERY_PASS_MAX} ticks in a row (1 by hardware, 2 by ordinary alerts), the recovery goes first over an ordinary alert on the next`, goes.join() === "false,false,true" && passed === 0, goes.join());
	check("I2: with no pick at all the recovery may take a free ordinary lane at once", take({ lane: null, plan: null } as any, 0) === true);
	check("I2: never while an ordinary run is open or the urgent lane was picked", !recoveryMayTake({ ordinaryOpen: true, pickLane: null, pickTodo: [], passed: 9 }) && !recoveryMayTake({ ordinaryOpen: false, pickLane: "urgent", pickTodo: [], passed: 9 }));
	check("I2: a busy ordinary run is not 'passed over' (the count holds)", nextPassed(2, { waiting: true, submitted: false, otherTook: false }) === 2 && nextPassed(2, { waiting: false, submitted: false, otherTook: false }) === 0);
}

// ---- M1: recovery batch: duplicates out, suppressed repeats out, lines cut and scrubbed
{
	const long = "x".repeat(RECOVERY_LINE_MAX + 200);
	const items = [
		alert(T0 + 2 * MIN, "health", "health: guest-a does not answer", "guest-a", "aaaaaaaaaaaaaaaa"),
		alert(T0 + 3 * MIN, "health", "health: guest-a does not answer (2)", "guest-a", "aaaaaaaaaaaaaaaa"), // same fingerprint, newer
		alert(T0 + 3 * MIN, "logs", "journal: same line", "guest-a"), alert(T0 + 4 * MIN, "logs", "journal: same line", "guest-a"), // same text, no fp
		{ ...alert(T0 + 3 * MIN, "inventory", "inventory: guest-a repeat", "guest-a", "cccccccccccccccc"), repeat: true },
		alert(T0 + 4 * MIN, "backups", long + " token=abcdefghijklmnopqrstuvwxyz0123456789", "guest-a"),
	];
	const s = dueState("on", items as any);
	check("M1: the repeat flag is kept on the folded item", s.windows[0].folded.some((f) => f.repeat === true));
	const w = seam();
	await runRecovery(s, "on", undefined, { health: { ok: false }, logs: { ok: false }, inventory: { ok: false }, backups: { ok: false } }, DUE, w.deps);
	const b = w.batches[0] ?? [];
	check("M1: one item per fingerprint (the newest), one per duty+text without one, repeats left out", b.length === 3 && b.some((i) => i.text === "health: guest-a does not answer (2)") && b.filter((i) => i.duty === "logs").length === 1 && !b.some((i) => i.duty === "inventory"), JSON.stringify(b.map((i) => i.text.slice(0, 40))));
	check(`M1: every line is cut to ${RECOVERY_LINE_MAX} characters before scrubbing (the secret after the cut never reaches the batch)`, b.every((i) => i.text.length <= RECOVERY_LINE_MAX) && !b.some((i) => /abcdefghij/.test(i.text)));
	const onlyRepeat = dueState("on", [{ ...alert(T0 + 2 * MIN, "inventory", "inventory: guest-a repeat", "guest-a", "dddddddddddddddd"), repeat: true }] as any);
	const w2 = seam();
	const r2 = await runRecovery(onlyRepeat, "on", undefined, { inventory: { ok: false } }, DUE, w2.deps);
	// Incon N1: no triage for a repeat (the ledger's rule), but no all clear either while it is still wrong.
	check("M1/N1: a window holding only suppressed repeats, still wrong, starts no triage and posts the repeats line, not all clear", w2.batches.length === 0 && r2.posts.length === 1 && !/all clear/.test(r2.posts[0]) && /1 repeat alert\(s\) still wrong/.test(r2.posts[0]) && r2.state.windows[0].outcome?.kind === "repeats", JSON.stringify(r2.posts));
}

// ---- M6: a window's why is a verb or a lock's op label, never a plan summary; cut and without control characters
{
	const pid = "p-abcdefghij01";
	const lockOfPlan: LockStatus = { held: true, info: { holder: `broker-plan:${pid}`, op: "Reboot guest-a because the model said so", pid: 5, since: iso(T0), vms: ["guest-a"] } };
	const s1 = incidentStep(emptyState(), lockOfPlan, undefined, [], "on", T0 + MIN).state; // plans read failed
	check("M6: a plan's lock seen without its plan is called 'plan', never the lock's op (the plan summary)", s1.windows[0].id === `plan:${pid}` && s1.windows[0].why === "plan", s1.windows[0].why);
	const s2 = incidentStep(s1, lockOfPlan, [{ id: pid, verb: "vm_clean_reboot", status: "executing", resolved: { vm: "guest-a" } } as PlanView], [], "on", T0 + 2 * MIN).state;
	check("M6: ... and takes the plan's verb once a read shows the plan", s2.windows[0].why === "vm_clean_reboot");
	const bad = incidentStep(emptyState(), noLock, [{ id: pid, verb: "Reboot NOW <b>", status: "executing", resolved: { vm: "guest-a" } } as PlanView], [], "on", T0).state;
	check("M6: a verb that is not verb-shaped becomes 'plan'", bad.windows[0].why === "plan");
	// An older or hand-edited state: a plan window holding a summary, a lock window holding controls and a long op.
	const odd: State = { version: 1, windows: [
		{ id: `plan:${pid}`, from: T0, to: T0 + MIN, scope: ["guest-a"], why: "Reboot guest-a: summary text", folded: [alert(T0, "health", "h", "guest-a")], recovered: null },
		{ id: `lock:${iso(T0)}`, from: T0 + 1, to: T0 + MIN, scope: "host", why: "BIOS\u0007 update\u001b[2K" + "y".repeat(200), folded: [alert(T0, "health", "h2", "guest-b")], recovered: null },
	] };
	const v = incidentsView(odd, "on", T0);
	const byId = Object.fromEntries(v.windows.map((w) => [w.id, w.why]));
	check("M6: the console shows 'plan' for a plan window whose why is not a verb", byId[`plan:${pid}`] === "plan");
	check(`M6: a lock's op reaches the console without control characters and cut to ${WHY_MAX}`, !/[\u0000-\u001f\u007f-\u009f]/.test(byId[`lock:${iso(T0)}`]) && byId[`lock:${iso(T0)}`].length === WHY_MAX && byId[`lock:${iso(T0)}`].startsWith("BIOS update[2K"));
	check("M6: the all-clear line strips controls and cuts the why", ALL_CLEAR("BIOS\u0007 update\u001b[2K") === "maintenance BIOS update[2K ended; all clear" && ALL_CLEAR("z".repeat(300)).length === "maintenance  ended; all clear".length + WHY_MAX);
}

// ==== Incon fixes (before AGENT_INCIDENTS=on) ========================================================================

// ---- M3: a restart between the seam's save and the incidents save never submits the same recovery twice
{
	const s = dueState("on");
	const wid = s.windows[0].id;
	// The triage state as the seam writes it: the open record and the window id in ONE save (main.ts investigateBatch's
	// `after`), merged with the file (mergeOnDisk). It goes through JSON as the file does.
	let triage: any = { lastAt: iso(T0), seen: {} };
	const fromFile = () => parseRecoveryIds(JSON.parse(JSON.stringify(triage)).recoveries);
	const w1 = seam();
	const r1 = await runRecovery(s, "on", undefined, { health: { ok: false }, inventory: { ok: false } }, DUE, { ...w1.deps,
		investigate: async (batch, w) => { w1.batches.push(batch); triage = mergeOnDisk({ ...triage, open: { id: 41, n: batch.length }, recoveries: withRecoveryId(triage.recoveries, w.id) }, triage); },
		submittedBefore: (w) => fromFile().includes(w.id) });
	check("M3: the first check submits one batch and the triage state records the window id with the open record", r1.submitted && w1.batches.length === 1 && triage.open?.id === 41 && fromFile().includes(wid));
	// Crash: r1.state is never saved, so the incidents file still holds `s` (the window due). Restart, same tick logic.
	const w2 = seam();
	const r2 = await runRecovery(s, "on", undefined, { health: { ok: false }, inventory: { ok: false } }, DUE + MIN, { ...w2.deps, submittedBefore: (w) => fromFile().includes(w.id) });
	check("M3: after the restart the due window is NOT submitted again, and is marked re-investigated", !r2.submitted && w2.batches.length === 0 && r2.state.windows[0].recovered !== null && r2.state.windows[0].outcome?.kind === "reinvestigated" && recoveryDue(r2.state, DUE + 2 * MIN).length === 0);
	check("M3: ... with one log line saying so", w2.logs.some((l) => /already submitted before a restart; not submitted again/.test(l)), JSON.stringify(w2.logs));
	// The open run settles first (its record is cleared, as the open-run loop does before the incidents step): the id stays.
	delete triage.open;
	const w3 = seam();
	const r3 = await runRecovery(s, "on", undefined, { health: { ok: false } }, DUE + 2 * MIN, { ...w3.deps, submittedBefore: (w) => fromFile().includes(w.id) });
	check("M3: the id outlives the open record (the run settled before the restart's first incidents step)", !r3.submitted && w3.batches.length === 0);
	// Without the record (the seam's submission never happened) the window is checked as normal.
	const w4 = seam();
	const r4 = await runRecovery(s, "on", undefined, { health: { ok: false } }, DUE, { ...w4.deps, submittedBefore: () => false });
	check("M3: a window with no recorded submission is checked as normal", r4.submitted && w4.batches.length === 1);
	// The list: union through a stale target, bounded, only window-id-shaped strings read back.
	const base = { lastAt: iso(T0), seen: {} };
	check("M3: mergeOnDisk keeps the ids on disk when the caller's state is stale", (mergeOnDisk({ ...base } as any, { ...base, recoveries: [wid] } as any) as any).recoveries?.includes(wid));
	let many: string[] = [];
	for (let k = 0; k < RECOVERY_IDS_MAX + 50; k++) many = withRecoveryId(many, `plan:p-${String(k).padStart(10, "0")}`);
	check(`M3: the list is bounded to ${RECOVERY_IDS_MAX}, newest kept, no duplicates`, many.length === RECOVERY_IDS_MAX && many.at(-1) === `plan:p-${String(RECOVERY_IDS_MAX + 49).padStart(10, "0")}` && withRecoveryId(["lock:a"], "lock:a").length === 1);
	check("M3: parseRecoveryIds keeps only window ids", JSON.stringify(parseRecoveryIds(["plan:p-abcdefghij", 5, "<b>x</b>", wid, { id: 1 }])) === JSON.stringify(["plan:p-abcdefghij", wid]) && parseRecoveryIds("plan:x").length === 0);
}

// ---- M4: a host window folds new alerts for at most 4 hours after it opened
{
	const H = 3600_000;
	const early = alert(T0 + 3.5 * H, "health", "health: guest-a does not answer", "guest-a");
	const late = alert(T0 + 4 * H + MIN, "health", "health: guest-b does not answer", "guest-b");
	const r = incidentStep(emptyState(), hostLock(T0), [], [early, late], "on", T0 + 4 * H + 2 * MIN);
	check("M4: the cap is 4 hours", HOST_FOLD_MAX_MS === 4 * H);
	check("M4: inside 4 hours a host-window alert folds (masked)", r.triageItems[0].level === "folded" && r.state.windows[0].folded.length === 1);
	check("M4: after 4 hours a new alert is not folded and goes to triage as normal, though the lock is still held", r.triageItems[1].level === "alert" && r.state.windows[0].to === null);
	const p = nextBatch(r.triageItems, triageSt(), T0 + 4 * H + 3 * MIN);
	check("M4: ... triage takes exactly the late alert", p.lane === "ordinary" && p.plan?.todo.length === 1 && p.plan.todo[0].text === late.text);
	const r2 = incidentStep(r.state, hostLock(T0), [], [early, late], "on", T0 + 5 * H);
	check("M4: an alert folded before the cap stays folded after it (one alert, one incident)", r2.triageItems[0].level === "folded" && r2.triageItems[1].level === "alert");
	const v = incidentStep(emptyState(), vmLock(["guest-a"]), [], [alert(T0 + 5 * H, "health", "health: guest-a slow", "guest-a")], "on", T0 + 5 * H + MIN);
	check("M4: a VM window is not capped", v.triageItems[0].level === "folded");
	const src = (await import("node:fs")).readFileSync(join(here, "../model.conf.example"), "utf8").replace(/\n#\s*/g, " "); // comment lines joined
	check("M4: model.conf.example tells the owner a window lasts as long as its lock", /lasts as long as its lock/.test(src) && /end the sleep/.test(src) && /4 hours/.test(src));
}

// ---- N1: no all-clear while any folded subject is still wrong, repeats included
{
	const orig = alert(T0 + 2 * MIN, "health", "health: guest-a does not answer", "guest-a", "aaaaaaaaaaaaaaaa");
	const rpt = { ...alert(T0 + 3 * MIN, "inventory", "inventory: guest-a disk full", "guest-a", "bbbbbbbbbbbbbbbb"), repeat: true };
	const s = dueState("on", [orig, rpt] as any);
	const w = seam();
	const r = await runRecovery(s, "on", fixedLedger(["aaaaaaaaaaaaaaaa"]), { health: { ok: true }, inventory: { ok: false } }, DUE, w.deps);
	check("N1: the original fixed, a repeat still failing: no batch, no all clear, the repeats line instead", w.batches.length === 0 && r.posts.length === 1 && !/all clear/.test(r.posts[0]) && r.posts[0] === REPEATS_LINE("kernel work", 1), JSON.stringify(r.posts));
	check("N1: ... outcome 'repeats' with the count, and the console says so", r.state.windows[0].outcome?.kind === "repeats" && r.state.windows[0].outcome?.repeats === 1 && incidentsView(r.state, "on", DUE).windows[0].outcome === "repeats still wrong (1), not re-investigated");
	const w2 = seam();
	const r2 = await runRecovery(s, "on", fixedLedger(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]), { health: { ok: true }, inventory: { ok: true } }, DUE, w2.deps);
	check("N1: once the repeat's subject is fixed too, the all-clear line is posted", w2.batches.length === 0 && r2.posts.length === 1 && r2.posts[0] === ALL_CLEAR("kernel work"));
	// A subject folded both as the original and as a repeat: the original goes in the batch; it is not counted as a repeat.
	const rpt2 = { ...alert(T0 + 3 * MIN, "health", "health: guest-a does not answer (repeat)", "guest-a", "aaaaaaaaaaaaaaaa"), repeat: true };
	const w3 = seam();
	const r3 = await runRecovery(dueState("on", [orig, rpt2] as any), "on", undefined, { health: { ok: false } }, DUE, w3.deps);
	check("N1: original plus its repeat, still wrong: one batch with the original, no repeats count", w3.batches.length === 1 && w3.batches[0].length === 1 && w3.batches[0][0].text === orig.text && r3.state.windows[0].outcome?.repeats === undefined);
	const r4 = await runRecovery(dueState("observe", [orig, rpt] as any), "observe", fixedLedger(["aaaaaaaaaaaaaaaa"]), { health: { ok: true }, inventory: { ok: false } }, DUE, seam().deps);
	check("N1: observe records it and the console says it would post the repeats line", r4.posts.length === 0 && incidentsView(r4.state, "observe", DUE).windows[0].outcome === "would have folded (observe); would post the repeats line (1)");
	const p = join(mkdtempSync(join(tmpdir(), "incon-n1-")), "incidents.json");
	try { saveState(p, r.state); const back = loadState(p, () => undefined); check("N1: the 'repeats' outcome survives the state file", back.windows[0].outcome?.kind === "repeats" && back.windows[0].outcome?.repeats === 1); }
	finally { rmSync(dirname(p), { recursive: true, force: true }); }
}

// ---- N2: only a batch that really took the ordinary lane counts as a pass-over
{
	check("N2: a deferral no other batch caused holds the count (neither +1 nor reset)", nextPassed(2, { waiting: true, submitted: false, otherTook: false }) === 2);
	check("N2: a fresh ordinary batch submitted while the recovery waits counts +1", nextPassed(2, { waiting: true, submitted: false, otherTook: true }) === 3);
	// The scenario of the re-review: the seam refuses (busy) on a tick with no pick: waiting, but nothing passed it over.
	const s = dueState("on");
	let passed = 0;
	for (let k = 0; k < 5; k++) {
		const w = seam({ throws: true });
		const r = await runRecovery(s, "on", undefined, { health: { ok: false } }, DUE + k * MIN, { ...w.deps, laneFree: () => recoveryMayTake({ ordinaryOpen: false, pickLane: null, pickTodo: [], passed }) });
		passed = nextPassed(passed, { waiting: r.waiting, submitted: r.submitted, otherTook: false }); // no pick this tick
	}
	check("N2: five refused deferrals with no pick leave the pass-over count at 0", passed === 0);
}

// ---- N3: a hardware-critical alert left waiting (the batch was full) also keeps the recovery back
{
	const ords = Array.from({ length: TRIAGE_BATCH }, (_, k) => alert(DUE - 60_000, "inventory", `inventory: guest-${k} needs a reboot`, `guest-${k}`));
	const hw = alert(DUE - 30_000, "hardware", "hardware critical ctrl: controller at 81 C", "host");
	const pick = nextBatch([...ords, hw], triageSt(), DUE);
	check("N3: a full batch leaves the hardware-critical alert waiting", pick.lane === "ordinary" && pick.plan?.todo.length === TRIAGE_BATCH && pick.plan.left.some((i: any) => i.duty === "hardware"));
	check("N3: after 3+ passes the recovery still does not go ahead of the waiting hardware-critical alert", recoveryMayTake({ ordinaryOpen: false, pickLane: pick.lane, pickTodo: pick.plan?.todo ?? [], pickWaiting: pick.plan?.left ?? [], passed: 9 }) === false);
	check("N3: ... (without the waiting list it would have, as before)", recoveryMayTake({ ordinaryOpen: false, pickLane: pick.lane, pickTodo: pick.plan?.todo ?? [], passed: 9 }) === true);
	// A guard alert waiting behind a busy urgent run is on the other lane: it must not hold the recovery back.
	const guard = alert(DUE - 30_000, "guard", "sbx-a probed 14 ports; contained (paused)", "sbx-a");
	const pickG = nextBatch([ords[0], guard], { ...triageSt(), openUrgent: { id: 7, n: 1 } } as any, DUE);
	check("N3: a guard alert waiting on the busy urgent lane does not keep the recovery back", pickG.lane === "ordinary" && pickG.plan?.left.some((i: any) => i.duty === "guard") === true
		&& recoveryMayTake({ ordinaryOpen: false, pickLane: pickG.lane, pickTodo: pickG.plan?.todo ?? [], pickWaiting: pickG.plan?.left ?? [], passed: 3 }) === true);
}

// ---- N4: a single failed tick logs nothing, and no "work again" line follows a failure nobody logged
{
	const a = noteReads(freshReadHealth(), false, false, T0);
	const b = noteReads(a.health, true, true, T0 + MIN);
	check("N4: one failed tick then a good one: no line at all", a.log === undefined && b.log === undefined && b.health.fails === 0, JSON.stringify([a.log, b.log]));
	const c = noteReads(a.health, false, false, T0 + MIN);
	const d = noteReads(c.health, true, true, T0 + 2 * MIN);
	check(`N4: from the ${READ_LOG_FROM}nd failed tick in a row the failure is logged, and then the 'work again' line follows`, READ_LOG_FROM === 2 && /read failed \(2 tick/.test(c.log ?? "") && /work again after 2 failed tick/.test(d.log ?? ""), JSON.stringify([c.log, d.log]));
}

// ---- item 7: the read failures reach the console view (time and count), never the MCP summary
{
	const s = dueState("on");
	const v = incidentsView(s, "on", T0, 20, { fails: 3, since: T0, lastLog: null });
	check("7: while reads fail the view carries since and the count", v.reads?.since === iso(T0) && v.reads?.fails === 3);
	check("7: healthy reads add nothing", incidentsView(s, "on", T0, 20, freshReadHealth()).reads === undefined && incidentsView(s, "on", T0).reads === undefined);
	check("7: an unreadable state still shows the read failures", incidentsView(undefined, "on", T0, 20, { fails: 1, since: T0, lastLog: null }).reads?.fails === 1);
	check("7: the MCP summary stays counts and ids (no reads field)", !("reads" in incidentsSummary(v)));
}

// ---- item 8: a masked alert always makes its window withheld, whatever the file lost
{
	const a = alert(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a");
	// The literal scenario: the state was saved with the window open but before the fold; the fold's write was lost.
	const opened = incidentStep(emptyState(), vmLock(["guest-a"]), [], [], "on", T0 + MIN).state;
	const after = incidentStep(opened, vmLock(["guest-a"]), [], [a], "on", T0 + 3 * MIN);
	check("8: a fold whose write was lost is folded again as new after the restart and marks the window withheld", after.state.windows[0].withheld === true && after.state.windows[0].folded[0].on === true && after.triageItems[0].level === "folded");
	// A file holding a masked (on-marked) item but no withheld mark on its window: the first 'on' step marks it.
	const lost: State = { version: 1, windows: after.state.windows.map(({ withheld: _w, ...w }) => w) };
	const dir = mkdtempSync(join(tmpdir(), "incon-8-"));
	try {
		const p = join(dir, "incidents.json");
		saveState(p, lost);
		const back = loadState(p, () => undefined);
		check("8: the per-item 'on' mark survives the state file", back.windows[0].folded[0].on === true && back.windows[0].withheld !== true);
		const healed = incidentStep(back, vmLock(["guest-a"]), [], [a], "on", T0 + 4 * MIN);
		check("8: loaded in 'on', a window holding a masked alert without its withheld mark is marked withheld", healed.state.windows[0].withheld === true);
		writeFileSync(p, JSON.stringify({ version: 1, windows: [{ ...lost.windows[0], folded: [{ ...lost.windows[0].folded[0], on: "yes" }] }] }));
		const logs: string[] = [];
		check("8: a mistyped 'on' mark is dropped with its item (one log line)", loadState(p, (m) => logs.push(m)).windows[0].folded.length === 0 && logs.length === 1);
	} finally { rmSync(dir, { recursive: true, force: true }); }
	// m2 still holds: items recorded under observe carry no mark, so the first 'on' tick does not withhold their window.
	const o = incidentStep(emptyState(), vmLock(["guest-a"]), [], [a], "observe", T0 + 3 * MIN);
	const n = incidentStep(o.state, vmLock(["guest-a"]), [], [a], "on", T0 + 4 * MIN);
	check("8/m2: an observe-recorded item carries no 'on' mark and its window stays unmarked after the switch", o.state.windows[0].folded[0].on === undefined && n.state.windows[0].withheld !== true && n.state.windows[0].folded[0].on === undefined);
}

// ==== Incon fix round 1 =============================================================================================

// ---- I1: an alert recorded under observe and not yet triaged is never masked after a switch to "on"
{
	const a = alert(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a", "aaaaaaaaaaaaaaaa");
	// Scenario A: recorded under observe (the triage lane busy with a burst, so not taken yet), the window closes and its
	// check runs under observe; then the switch to "on".
	const s1 = incidentStep(emptyState(), vmLock(["guest-a"]), [], [a], "observe", T0 + 3 * MIN).state;
	const s2 = incidentStep(s1, noLock, [], [a], "observe", T0 + 5 * MIN).state;
	const checked = (await runRecovery(s2, "observe", undefined, { inventory: { ok: false } }, DUE, seam().deps)).state;
	const A = incidentStep(checked, noLock, [], [a], "on", DUE + MIN);
	const pickA = nextBatch(A.triageItems, triageSt(), DUE + MIN);
	check("I1 (A): window checked under observe, then 'on': the untriaged alert is handed to triage unmasked and taken", checked.windows[0].recovered !== null && A.triageItems[0].level === "alert" && pickA.lane === "ordinary" && pickA.plan?.todo[0]?.text === a.text);
	// Scenario B: recorded under observe, the switch to "on" while the window is still open, then back before its check.
	const b1 = incidentStep(emptyState(), vmLock(["guest-a"]), [], [a], "observe", T0 + 3 * MIN).state;
	const B = incidentStep(b1, vmLock(["guest-a"]), [], [a], "on", T0 + 4 * MIN);
	const pickB = nextBatch(B.triageItems, triageSt(), T0 + 4 * MIN);
	check("I1 (B): 'on' with the window open: the observe-recorded alert is not masked and triage takes it", B.triageItems[0].level === "alert" && pickB.plan?.todo[0]?.text === a.text && B.state.windows[0].withheld !== true);
	for (const back of ["observe", "off"] as const) {
		const closed = incidentStep(B.state, noLock, [], [a], back, T0 + 5 * MIN);
		check(`I1 (B): ... back to ${back} before the check: the alert still reaches triage`, closed.triageItems[0].level === "alert" && nextBatch(closed.triageItems, triageSt(), T0 + 5 * MIN).plan?.todo[0]?.text === a.text);
	}
	// An alert first recorded under "on" stays masked (the folding still works).
	const c = alert(T0 + 4 * MIN, "health", "health: guest-a does not answer", "guest-a");
	const C = incidentStep(B.state, vmLock(["guest-a"]), [], [a, c], "on", T0 + 4 * MIN + 30_000);
	check("I1: an alert first recorded under 'on' is masked, the observe-recorded one beside it is not", C.triageItems[0].level === "alert" && C.triageItems[1].level === "folded" && C.state.windows[0].withheld === true);
}

// ---- m6 companion: a window holding an on-marked item gets the real check even after the mode left "on"
{
	const a = alert(T0 + 2 * MIN, "health", "health: guest-a does not answer", "guest-a");
	const on = dueState("on", [a] as any);
	const lost: State = { version: 1, windows: on.windows.map(({ withheld: _w, ...w }) => w) };
	const w = seam();
	const r = await runRecovery(lost, "observe", undefined, { health: { ok: false } }, DUE, w.deps);
	check("m6: an on-marked item without its window's withheld mark still gets the real check under observe", r.submitted && w.batches.length === 1);
}

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
