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
import { emptyState, loadState, RECOVERY_DELAY_MS, recoveryDue, saveState, type LockStatus, type PlanView, type State } from "../src/incidents.ts";
import { ALL_CLEAR, incidentMode, incidentStep, incidentsSummary, incidentsView, runRecovery, type RecoveryDeps } from "../src/incidents-wire.ts";
import { nextBatch } from "../src/triage-open.ts";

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
check("mode: unset or empty is observe (the default)", incidentMode(undefined) === "observe" && incidentMode("") === "observe" && incidentMode("  ") === "observe");
check("mode: observe, on and off are accepted", incidentMode("observe") === "observe" && incidentMode("on") === "on" && incidentMode("off") === "off");
for (const bad of ["ON", "1", "yes", "observe ", "of"]) {
	let msg = ""; try { incidentMode(bad === "observe " ? "observe x" : bad); } catch (e: any) { msg = String(e?.message); }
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
		for (const v of ["observe", "on", "off", "ON", "1", ""]) {
			let ts = true; try { incidentMode(v); } catch { ts = false; }
			const shOk = v === "" ? sh([]).ok : sh([`AGENT_INCIDENTS=${v}`]).ok;
			check(`model.sh and incidentMode agree on "${v}"`, ts === shOk);
		}
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
