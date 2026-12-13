// incidents-test.ts: unit tests for the maintenance-aware incidents (src/incidents.ts, roadmap 1.2, Task 4a), with no
// broker, no model and no durable store: the lock and plan replies are fixtures, the clock is a parameter.
// Run: node projects/management-agent/agent/tests/incidents-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyState, fold, GRACE_MS, loadState, markRecovered, MAX_WINDOWS, neverFolds, stillWrong, RECOVERY_DELAY_MS, recoveryDue, saveState, selectForTriage, updateWindows,
	type LockStatus, type PlanView, type State } from "../src/incidents.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
/** The caller may hand over frozen state (and the module must never change its inputs): every input below is frozen. */
const deepFreeze = <T>(o: T): T => { if (o && typeof o === "object") { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o); } return o; };
const T0 = Date.parse("2026-12-10T15:00:00Z"), MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const item = (t: number, duty: string, text: string, scope?: string, level: "alert" | "recovered" | "info" = "alert") =>
	deepFreeze({ at: iso(t), duty, level, text, ...(scope !== undefined ? { scope } : {}) });
const noLock: LockStatus = deepFreeze({ held: false });
const vmLock = (vms: string[], since = T0) => deepFreeze({ held: true, info: { holder: "owner-shell", op: "work on guests", pid: 4242, since: iso(since), vms } }) as LockStatus;
const maintLock = (since = T0) => deepFreeze({ held: true, info: { holder: "broker-plan:p-fwtest000001", op: "firmware", pid: 4243, since: iso(since), vms: ["guest-a"], kind: "maintenance" } }) as LockStatus;
const plan = (id: string, verb: string, status: string, resolved: Record<string, unknown>, started = T0) =>
	deepFreeze({ id, verb, status, resolved, created: iso(started - MIN), job: { started: iso(started) } }) as PlanView;
const frozen = (s: State) => deepFreeze(structuredClone(s));

// ---- Review Focus 4: scope. A VM-scoped lock on guest-a folds an alert on guest-a and passes one on guest-b.
{
	const s1 = updateWindows(frozen(emptyState()), vmLock(["guest-a"]), [], T0 + MIN);
	const a = item(T0 + 2 * MIN, "inventory", "inventory: guest-a needs a reboot", "guest-a");
	const b = item(T0 + 2 * MIN, "inventory", "inventory: guest-b needs a reboot", "guest-b");
	const host = item(T0 + 2 * MIN, "storage", "storage SR is 91 % used", "host");
	const none = item(T0 + 2 * MIN, "backups", "backup nightly failed");
	const r = fold([a, b, host, none], frozen(s1), T0 + 3 * MIN);
	const w = r.state.windows[0];
	check("a VM-scoped lock folds an alert on that VM and passes one on another VM",
		w?.id === `lock:${iso(T0)}` && w.folded.length === 1 && w.folded[0].text === a.text && r.pass.length === 3 && r.pass.includes(b), JSON.stringify(r.state));
	check("scope: an item scoped host, or with no scope, never folds into a VM window", r.pass.includes(host) && r.pass.includes(none));
	check("fold: the result map names the window and its newly folded items", r.folded.get(w.id)?.length === 1 && r.folded.get(w.id)?.[0] === a);
	check("fold: the window keeps duty, scope and text of the folded alert", w.folded[0].duty === "inventory" && w.folded[0].scope === "guest-a" && w.folded[0].at === a.at);
	// a host (maintenance) window folds everything foldable, scoped or not
	const s2 = updateWindows(frozen(emptyState()), maintLock(), [], T0 + MIN);
	const r2 = fold([a, b, host, none], frozen(s2), T0 + 3 * MIN);
	check("a maintenance lock is HOST scope whatever its vms say: VM, host and unscoped alerts fold", r2.pass.length === 0 && r2.state.windows[0].scope === "host" && r2.state.windows[0].folded.length === 4, JSON.stringify(r2));
	check("a maintenance lock held by a plan names the plan's window (one window per operation)", r2.state.windows[0].id === "plan:p-fwtest000001" && r2.state.windows.length === 1);
	const input = frozen(s1), before = JSON.stringify(input);
	const out = updateWindows(input, noLock, [], T0 + 9 * MIN);
	check("updateWindows does not change its (frozen) input and returns a new state", JSON.stringify(input) === before && out !== input && out.windows[0].to === T0 + 9 * MIN && input.windows[0].to === null);
	// the owner's own `with-ops-lock.sh --maintenance` lock: not a plan holder, kind maintenance, no vms
	const own = updateWindows(frozen(emptyState()), deepFreeze({ held: true, info: { holder: "owner", op: "BIOS update\x1b[2K by hand", pid: 99, since: iso(T0), kind: "maintenance" } }) as LockStatus, [], T0 + MIN);
	check("the owner's maintenance lock (no plan, no vms) is a host window lock:<since>", own.windows.length === 1 && own.windows[0].id === `lock:${iso(T0)}` && own.windows[0].scope === "host", JSON.stringify(own));
	check("a lock's free-text op is kept as one printable line (controls shown as escapes)", own.windows[0].why === "BIOS update\\x1b[2K by hand", own.windows[0].why);
}

// ---- Review Focus 4: never folded, whatever the window.
{
	const s = updateWindows(frozen(emptyState()), maintLock(), [], T0 + MIN);
	const crit = item(T0 + 2 * MIN, "hardware", "hardware critical temp:cpu1: CPU 1 at 96 C (critical 100)");
	const rose = item(T0 + 2 * MIN, "hardware", "hardware temp:cpu1 rose to critical: CPU 1 at 96 C");
	const rec = item(T0 + 2 * MIN, "hardware", "recurring alert ab12cd34: rate doubled to 4/h (was 2/h at its last investigation; seen 9 times since 2026-12-09): hardware critical temp:cpu1: CPU 1 at 96 C");
	const hwAlert = item(T0 + 2 * MIN, "hardware", "hardware alert fan:3: fan 3 degraded");
	const guard = item(T0 + 2 * MIN, "guard", "guard G2 guest-a: pause (probe)", "guest-a");
	const contained = item(T0 + 2 * MIN, "autopilot", "guest-a is CONTAINED (paused by an emergency stop); only the owner releases it", "guest-a");
	const self = item(T0 + 2 * MIN, "self", "duty storage is overdue");
	const triage = item(T0 + 2 * MIN, "triage", "report: something");
	const r = fold([crit, rose, rec, hwAlert, guard, contained, self, triage], frozen(s), T0 + 3 * MIN);
	check("hardware critical and guard alerts are never folded (all three critical forms, guard, containment, self, triage)",
		r.pass.length === 7 && !r.pass.includes(hwAlert) && r.state.windows[0].folded.length === 1, JSON.stringify(r.pass.map((i) => i.text)));
	check("neverFolds: a hardware alert below critical may fold; info and recovered never fold", !neverFolds(hwAlert) && neverFolds(item(T0, "storage", "x", "host", "info")) && neverFolds(item(T0, "storage", "x", "host", "recovered")));
	check("neverFolds: a hardware text that names critical in an unknown form is kept out (ambiguous passes)", neverFolds(item(T0, "hardware", "hardware: power supply 2 critical")));
}

// ---- Time: grace after the end, nothing before the start.
{
	let s = updateWindows(frozen(emptyState()), vmLock(["guest-a"]), [], T0 + MIN);
	s = updateWindows(frozen(s), noLock, [], T0 + 10 * MIN);
	const end = T0 + 10 * MIN;
	check("Review Focus 3: a lock whose holder vanished closes the window at the first read without it", s.windows[0].to === end, JSON.stringify(s.windows));
	const at = item(end + GRACE_MS, "inventory", "a", "guest-a"), after = item(end + GRACE_MS + 1, "inventory", "b", "guest-a");
	const before = item(T0 - 1, "inventory", "c", "guest-a");
	const r = fold([at, after, before], frozen(s), end + 5 * MIN);
	check("grace: an alert exactly 2 minutes after the end folds, one millisecond later passes, one before the start passes",
		r.state.windows[0].folded.length === 1 && r.state.windows[0].folded[0].text === "a" && r.pass.length === 2, JSON.stringify(r));
	check("a window opens at the lock's own since (alerts before the first read but after since fold)", s.windows[0].from === T0);
	// a closed window stays closed when the same lock id is seen again (no reopening, no second recovery)
	const again = updateWindows(frozen(s), vmLock(["guest-a"]), [], T0 + 11 * MIN);
	check("a closed window is not reopened when its id appears again", again.windows.length === 1 && again.windows[0].to === end);
	// a failed read (undefined) leaves windows open
	const open = updateWindows(frozen(emptyState()), vmLock(["guest-a"]), [], T0 + MIN);
	const kept = updateWindows(frozen(open), undefined, undefined, T0 + 5 * MIN);
	check("a failed read (lock and plans undefined) closes nothing", kept.windows[0].to === null);
}

// ---- Lock edge shapes (broker lockJudge): no info, stale, unparsable since, plain job lock without vms.
{
	const shapes: LockStatus[] = [{ held: true, patch_run: true }, { held: true, stale: true, patch_run: true, info: { holder: "x", op: "y", pid: 1, since: iso(T0), kind: "maintenance", vms: ["guest-a"] } },
		{ held: true, info: { holder: "x", op: "y", pid: 1, since: "not a time", kind: "maintenance" } }, { held: true, info: { holder: "x", op: "y", pid: 1, since: iso(T0) } }];
	const counts = shapes.map((l) => updateWindows(frozen(emptyState()), deepFreeze(l), [], T0 + MIN).windows.length);
	check("lock shapes: patch run only, stale info, bad since and a job lock with no vms open no window", counts.every((n) => n === 0), JSON.stringify(counts));
	const future = updateWindows(frozen(emptyState()), vmLock(["guest-a"], T0 + HOURISH()), [], T0);
	check("a since in the future is clamped to now", future.windows[0]?.from === T0);
}
function HOURISH() { return 60 * MIN; }

// ---- Plans: executing and approved are open; anything else closes; targets per verb; host verb.
{
	const plans = [
		plan("p-aaaaaaaaaa", "vm_clean_reboot", "executing", { vm: "guest-a" }),
		plan("p-bbbbbbbbbb", "vm_build", "approved", { name: "guest-new", network: "x" }),
		plan("p-cccccccccc", "vm_delegate", "executing", { vms: [{ name: "guest-c", uuid: "u" }, { name: "guest-d", uuid: "u2" }] }),
		plan("p-dddddddddd", "host_firmware", "executing", { key: "ilo4", guests: ["guest-a"] }),
		plan("p-eeeeeeeeee", "rb_snapshot", "executing", { uuid: "u", name: "snap-name" }),
		plan("p-ffffffffff", "patch_vm", "pending", { vm: "guest-f" }),
		plan("p-gggggggggg", "patch_vm", "done", { vm: "guest-g" }),
	];
	const s = updateWindows(frozen(emptyState()), noLock, deepFreeze(plans), T0 + MIN);
	const by = Object.fromEntries(s.windows.map((w) => [w.id, w]));
	check("plans: executing and approved open windows; pending and done do not",
		Object.keys(by).sort().join(",") === "plan:p-aaaaaaaaaa,plan:p-bbbbbbbbbb,plan:p-cccccccccc,plan:p-dddddddddd,plan:p-eeeeeeeeee", Object.keys(by).join(","));
	check("plans: target VM from resolved.vm, the new VM's name for a build, every VM of a delegation",
		JSON.stringify(by["plan:p-aaaaaaaaaa"].scope) === '["guest-a"]' && JSON.stringify(by["plan:p-bbbbbbbbbb"].scope) === '["guest-new"]' && JSON.stringify(by["plan:p-cccccccccc"].scope) === '["guest-c","guest-d"]');
	check("plans: host_firmware is host scope; rb_snapshot's name (a snapshot) is no target (empty scope)",
		by["plan:p-dddddddddd"].scope === "host" && JSON.stringify(by["plan:p-eeeeeeeeee"].scope) === "[]");
	check("plans: a window opens at the job's start", by["plan:p-aaaaaaaaaa"].from === T0 && by["plan:p-aaaaaaaaaa"].why === "vm_clean_reboot");
	{
		const hp = [plan("p-hhhhhhhh01", "host_maintenance", "executing", { mode: "reboot" }), plan("p-hhhhhhhh02", "host_guests_up", "approved", { plan: "p-hhhhhhhh01" }), plan("p-hhhhhhhh03", "host_maintenance", "resuming", { mode: "poweroff" })];
		const hs = updateWindows(frozen(emptyState()), noLock, deepFreeze(hp), T0 + MIN);
		const hb = Object.fromEntries(hs.windows.map((w) => [w.id, w]));
		check("host_maintenance and host_guests_up plans are host scope", hb["plan:p-hhhhhhhh01"]?.scope === "host" && hb["plan:p-hhhhhhhh02"]?.scope === "host", JSON.stringify(hs.windows.map((w) => [w.id, w.scope])));
		check("a resuming plan opens a window", hb["plan:p-hhhhhhhh03"]?.scope === "host" && hb["plan:p-hhhhhhhh03"]?.from === T0, JSON.stringify(hb["plan:p-hhhhhhhh03"]));
		// Roadmap 2.2: a host_bios experiment (one or two host cycles) is host scope whatever its resolved guests say.
		const bs = updateWindows(frozen(emptyState()), noLock, deepFreeze([plan("p-hhhhhhhh04", "host_bios", "executing", { setting: "ThermalConfig", value: "OptimalCooling", guests: ["guest-a"] })]), T0 + MIN);
		check("host_bios plans are host scope (roadmap 2.2)", bs.windows.find((w) => w.id === "plan:p-hhhhhhhh04")?.scope === "host", JSON.stringify(bs.windows.map((w) => [w.id, w.scope])));
	}
	for (const fin of ["done", "failed", "denied", "expired", "interrupted"]) {
		const t = updateWindows(frozen(s), noLock, deepFreeze([plan("p-aaaaaaaaaa", "vm_clean_reboot", fin, { vm: "guest-a" })]), T0 + 9 * MIN);
		check(`Review Focus 3: a plan that ends ${fin} closes its window`, t.windows.find((w) => w.id === "plan:p-aaaaaaaaaa")?.to === T0 + 9 * MIN);
	}
	// an approved plan created 6 h ago and approved at T0 (no job yet): its window starts at the approval, not the creation
	const ap = deepFreeze({ id: "p-jjjjjjjjjj", verb: "vm_clean_reboot", status: "approved", resolved: { vm: "guest-j" }, created: iso(T0 - 360 * MIN), decision: { kind: "approved", at: iso(T0) } }) as PlanView;
	const sa = updateWindows(frozen(emptyState()), noLock, [ap], T0 + MIN);
	const ra = fold([item(T0 - MIN, "inventory", "early", "guest-j"), item(T0 + 30_000, "inventory", "late", "guest-j")], frozen(sa), T0 + MIN);
	check("a plan without a job starts at its approval, never at its creation: an alert before approval passes",
		sa.windows[0].from === T0 && ra.pass.length === 1 && ra.pass[0].text === "early" && ra.state.windows[0].folded.length === 1, JSON.stringify(ra));
	// Final review I5: a host plan held for quiet hours (approved at 22:00, held_until the next 09:00, no job) opens NO
	// window while it waits: an overnight alert passes to triage as today. Its window opens when its job starts (09:00).
	{
		const T22 = Date.parse("2026-12-10T22:00:00Z"), T09 = Date.parse("2026-12-11T09:00:00Z");
		const held = deepFreeze({ id: "p-qqqqqqqqqq", verb: "host_maintenance", status: "approved", resolved: { mode: "reboot" }, created: iso(T22 - MIN),
			decision: { kind: "approved", at: iso(T22) }, held_until: iso(T09) }) as PlanView;
		const night = updateWindows(frozen(emptyState()), noLock, [held], T22 + MIN);
		const rn = fold([item(T22 + 240 * MIN, "inventory", "guest-a is down", "guest-a")], frozen(night), T22 + 241 * MIN);
		check("I5: a host plan held for quiet hours (approved, held_until set, no job) opens no window; an alert at 02:00 passes",
			night.windows.length === 0 && rn.pass.length === 1 && rn.state.windows.length === 0, JSON.stringify(rn));
		const run = deepFreeze({ ...held, status: "executing", job: { started: iso(T09 + 30_000) } }) as PlanView;
		const morning = updateWindows(frozen(night), noLock, [run], T09 + MIN);
		const rm = fold([item(T09 + 2 * MIN, "inventory", "guest-a is down", "guest-a")], frozen(morning), T09 + 3 * MIN);
		check("I5: the held plan's window opens when its job starts (from = job start, host scope) and folds alerts from then on",
			morning.windows.length === 1 && morning.windows[0].id === "plan:p-qqqqqqqqqq" && morning.windows[0].from === T09 + 30_000 && morning.windows[0].scope === "host"
			&& rm.pass.length === 0, JSON.stringify(morning.windows));
		// A held plan past its held_until that the broker has not started yet (lock busy, retried each poll): still no window.
		const late = updateWindows(frozen(emptyState()), noLock, [held], T09 + 5 * MIN);
		check("I5: a held plan whose held_until has passed but whose job has not started still opens no window", late.windows.length === 0, JSON.stringify(late.windows));
		// The approved-but-not-held path is unchanged (the plan starts at once; its window opens at the approval).
		const notHeld = deepFreeze({ ...held, id: "p-rrrrrrrrrr", held_until: undefined }) as PlanView;
		check("I5: an approved host plan that is not held still opens its window at the approval",
			updateWindows(frozen(emptyState()), noLock, [notHeld], T22 + MIN).windows[0]?.from === T22);
	}
	const nj = updateWindows(frozen(emptyState()), noLock, [deepFreeze({ id: "p-kkkkkkkkkk", verb: "vm_start", status: "executing", resolved: { vm: "guest-k" }, created: iso(T0 - 360 * MIN) }) as PlanView], T0 + MIN);
	check("a plan with neither job start nor decision time starts now", nj.windows[0].from === T0 + MIN);
	const gone = updateWindows(frozen(s), noLock, [], T0 + 9 * MIN);
	check("a plan that drops off the list closes its window", gone.windows.every((w) => w.to === T0 + 9 * MIN));
	// The plan's own lock and the executing plan are ONE window (one recovery check).
	const pl = plan("p-hhhhhhhhhh", "patch_vm", "executing", { vm: "guest-h" });
	const lk = deepFreeze({ held: true, info: { holder: "broker-plan:p-hhhhhhhhhh", op: "Patch guest-h", pid: 7, since: iso(T0) } }) as LockStatus;
	const one = updateWindows(frozen(emptyState()), lk, deepFreeze([pl]), T0 + MIN);
	check("a plan's lock and the plan itself make one window, scoped to the plan's target", one.windows.length === 1 && one.windows[0].id === "plan:p-hhhhhhhhhh" && JSON.stringify(one.windows[0].scope) === '["guest-h"]', JSON.stringify(one.windows));
	const lockGone = updateWindows(frozen(one), noLock, deepFreeze([pl]), T0 + 5 * MIN);
	check("that window stays open while the plan still executes after its lock went", lockGone.windows[0].to === null);
	const bothGone = updateWindows(frozen(lockGone), noLock, deepFreeze([{ ...pl, status: "done" }]), T0 + 6 * MIN);
	check("and closes when both are gone", bothGone.windows[0].to === T0 + 6 * MIN);
}

// ---- Each item folds into exactly one window, deterministically; idempotent; cap overflows to pass.
{
	const s = updateWindows(frozen(emptyState()), vmLock(["guest-a"], T0), deepFreeze([plan("p-iiiiiiiiii", "vm_clean_reboot", "executing", { vm: "guest-a" }, T0 + MIN)]), T0 + 2 * MIN);
	const a = item(T0 + 3 * MIN, "inventory", "x", "guest-a");
	const r = fold([a], frozen(s), T0 + 4 * MIN);
	const counts = r.state.windows.map((w) => w.folded.length);
	check("an alert inside two windows folds into exactly one (the earliest opened)", counts.join(",") === "1,0" && r.state.windows[0].id === `lock:${iso(T0)}`, counts.join(","));
	const r2 = fold([a], frozen(r.state), T0 + 5 * MIN);
	check("idempotent: the same feed item twice is stored once and still reported folded (not triaged)", r2.state.windows[0].folded.length === 1 && r2.pass.length === 0 && r2.folded.get(r.state.windows[0].id)?.length === 1);
	// a window with an EARLIER start that appears after the item was recorded does not take it a second time
	const late = updateWindows(frozen(r.state), deepFreeze({ held: true, info: { holder: "owner", op: "o", pid: 5, since: iso(T0 - 30 * MIN), kind: "maintenance" } }) as LockStatus, deepFreeze([plan("p-iiiiiiiiii", "vm_clean_reboot", "executing", { vm: "guest-a" }, T0 + MIN)]), T0 + 6 * MIN);
	const r3 = fold([a], frozen(late), T0 + 7 * MIN);
	const total = r3.state.windows.reduce((n, w) => n + w.folded.length, 0);
	check("an item already recorded stays in its window when an earlier window appears later (never in two)", total === 1 && r3.state.windows.find((w) => w.folded.length)?.id === `lock:${iso(T0)}` && r3.pass.length === 0, JSON.stringify(r3.state.windows.map((w) => [w.id, w.folded.length])));
	let st: State = s;
	const many = Array.from({ length: 60 }, (_, i) => item(T0 + 3 * MIN + i, "inventory", `m${i}`, "guest-a"));
	const rm = fold(many, frozen(st), T0 + 4 * MIN);
	check("cap: a window keeps at most 50 folded alerts; the rest go to triage, never dropped", rm.state.windows[0].folded.length === 50 && rm.pass.length === 10, `${rm.state.windows[0].folded.length}/${rm.pass.length}`);
	st = rm.state;
	check("fold returns a new state (inputs untouched)", s.windows[0].folded.length === 0 && st !== s);
	const bad = fold([deepFreeze({ at: "garbage", duty: "inventory", level: "alert", text: "t", scope: "guest-a" }) as any], frozen(s), T0 + 4 * MIN);
	check("an item with an unparsable time passes", bad.pass.length === 1);
}

// ---- recoveryDue: exactly once, 10 minutes after the end; only for windows with folded alerts.
{
	let s = updateWindows(frozen(emptyState()), vmLock(["guest-a"]), [], T0 + MIN);
	s = fold([item(T0 + 2 * MIN, "inventory", "x", "guest-a")], frozen(s), T0 + 3 * MIN).state;
	const end = T0 + 20 * MIN;
	s = updateWindows(frozen(s), noLock, [], end);
	check("recoveryDue: not due while open or 599 999 ms after the end", recoveryDue(frozen(updateWindows(emptyState(), vmLock(["guest-a"]), [], T0)), end + 99 * MIN).length === 0 && recoveryDue(frozen(s), end + RECOVERY_DELAY_MS - 1).length === 0);
	const due = recoveryDue(frozen(s), end + RECOVERY_DELAY_MS);
	check("recoveryDue fires once, 10 minutes after the end", due.length === 1 && due[0].id === `lock:${iso(T0)}`);
	const done = markRecovered(frozen(s), due[0].id, end + RECOVERY_DELAY_MS);
	check("after markRecovered it is not due again (exactly once)", recoveryDue(frozen(done), end + 60 * MIN).length === 0 && done.windows[0].recovered === end + RECOVERY_DELAY_MS);
	check("markRecovered on an unknown id changes nothing", JSON.stringify(markRecovered(frozen(done), "lock:nope", end)) === JSON.stringify(done));
	const empty = updateWindows(updateWindows(emptyState(), vmLock(["guest-b"]), [], T0), noLock, [], end);
	check("a closed window with nothing folded needs no recovery check", recoveryDue(frozen(empty), end + 60 * MIN).length === 0);
	// pruning: recovered or empty closed windows older than 7 days are dropped; one awaiting recovery is kept
	const pruned = updateWindows(frozen(done), noLock, [], end + 8 * 24 * 60 * MIN);
	const pending = updateWindows(frozen(s), noLock, [], end + 8 * 24 * 60 * MIN);
	check("prune: a recovered window goes after 7 days; one still awaiting its check is kept", pruned.windows.length === 0 && pending.windows.length === 1);
	check("prune: an empty closed window goes an hour after its end, not before", updateWindows(frozen(empty), noLock, [], end + 59 * MIN).windows.length === 1 && updateWindows(frozen(empty), noLock, [], end + 61 * MIN).windows.length === 0);
}

// ---- Review Focus 5: restart. State round-trips through the file; pending checks and folded items are rebuilt.
{
	const dir = mkdtempSync(join(tmpdir(), "incidents-test-"));
	const file = join(dir, "incidents.json");
	const logs: string[] = [];
	const log = (m: string) => logs.push(m);
	check("loadState: a missing file is an empty state, with no log line", JSON.stringify(loadState(file, log)) === JSON.stringify(emptyState()) && logs.length === 0);
	let s = updateWindows(emptyState(), vmLock(["guest-a"]), [], T0 + MIN);
	s = fold([item(T0 + 2 * MIN, "inventory", "x", "guest-a")], s, T0 + 3 * MIN).state;
	s = updateWindows(s, noLock, [], T0 + 5 * MIN);
	saveState(file, s);
	check("saveState: the file has mode 600 and no temporary file is left", (statSync(file).mode & 0o777) === 0o600 && readdirSync(dir).length === 1, (statSync(file).mode & 0o777).toString(8));
	const back = loadState(file, log);
	check("restart: windows and pending recovery checks are rebuilt from state", JSON.stringify(back) === JSON.stringify(s) && recoveryDue(back, T0 + 15 * MIN).length === 1);
	const again = fold([item(T0 + 2 * MIN, "inventory", "x", "guest-a")], back, T0 + 16 * MIN);
	check("restart: a rescanned feed item is not folded twice", again.state.windows[0].folded.length === 1 && again.pass.length === 0);
	saveState(file, markRecovered(back, back.windows[0].id, T0 + 15 * MIN));
	check("restart: a recovery check marked before the restart is not due after it", recoveryDue(loadState(file, log), T0 + 30 * MIN).length === 0);
	writeFileSync(file, "{ not json");
	const c1 = loadState(file, log);
	writeFileSync(file, JSON.stringify({ version: 1, windows: [{ id: 5 }] }));
	const c2 = loadState(file, log);
	check("loadState: a corrupt or wrong-shaped file gives an empty state and one log line each",
		c1.windows.length === 0 && c2.windows.length === 0 && logs.length === 2 && logs.every((l) => !l.includes("\n")), JSON.stringify(logs));
	check("saveState: the temporary file is gone", existsSync(file) && readdirSync(dir).length === 1);
	void readFileSync;
}

// ---- Fix round 1.
{
	// I1: restart order recoveryDue -> markRecovered -> fold of a backlog alert stamped inside the grace: it passes.
	let s = updateWindows(emptyState(), vmLock(["guest-a"]), [], T0 + MIN);
	s = fold([item(T0 + 2 * MIN, "inventory", "first", "guest-a")], s, T0 + 3 * MIN).state;
	const end = T0 + 20 * MIN;
	s = updateWindows(s, noLock, [], end);
	const due = recoveryDue(frozen(s), end + 30 * MIN);
	s = markRecovered(frozen(s), due[0].id, end + 30 * MIN);
	const backlog = item(end + MIN, "inventory", "late in the grace", "guest-a");
	const r = fold([backlog, item(T0 + 2 * MIN, "inventory", "first", "guest-a")], frozen(s), end + 31 * MIN);
	check("I1: after the recovery check ran, a backlog alert inside the grace is NOT folded (it goes to triage); a recorded one stays folded",
		r.pass.length === 1 && r.pass[0] === backlog && r.state.windows[0].folded.length === 1, JSON.stringify(r));
	// M2: containment wording, word-bounded
	check("containment: the guard's wording never folds; 'container' and 'contains' in an ordinary alert may",
		neverFolds(item(T0, "autopilot", "guest-a is CONTAINED (paused by an emergency stop)")) && neverFolds(item(T0, "inventory", "guest-a released from containment"))
		&& !neverFolds(item(T0, "inventory", "inventory: guest-a: container runtime unit failed")) && !neverFolds(item(T0, "logs", "log guest-a: disk contains errors")));
	check("the hardware monitor's circuit breaker alert never folds", neverFolds(item(T0, "hardware", "hardware: the monitor's circuit breaker is tripped; it will not act until the owner resets it")));
	// R3 cap: 230 closed windows, 30 of them still waiting for their check: the waiting ones are all kept
	const ws: any[] = [];
	for (let k = 0; k < 230; k++) ws.push({ id: `lock:${k}`, from: T0 + k * MIN, to: T0 + k * MIN + 30_000, scope: ["guest-a"], why: "w",
		folded: [{ at: iso(T0 + k * MIN + 1), duty: "inventory", text: `t${k}` }], recovered: k < 200 ? T0 + k * MIN + 40_000 : null });
	// make the 10 OLDEST waiting instead of recovered, so a naive "drop oldest" would lose them
	for (let k = 0; k < 10; k++) ws[k].recovered = null;
	const capped = updateWindows(deepFreeze({ version: 1, windows: ws }) as State, noLock, [], T0 + 240 * MIN);
	const waiting = capped.windows.filter((w) => w.recovered === null).length;
	check(`cap: at most ${MAX_WINDOWS} windows; the oldest recovered go first; none still waiting for its check is dropped`,
		capped.windows.length === MAX_WINDOWS && waiting === 40 && capped.windows.some((w) => w.id === "lock:0") && !capped.windows.some((w) => w.id === "lock:10"), `${capped.windows.length} kept, ${waiting} waiting`);
	const allWaiting = ws.map((w) => ({ ...w, recovered: null }));
	check("cap: when every window waits for its check, none is dropped", updateWindows(deepFreeze({ version: 1, windows: allWaiting }) as State, noLock, [], T0 + 240 * MIN).windows.length === 230);
	// M4: mistyped scope or fp of a folded item is dropped on load, one log line, the rest kept
	const dir = mkdtempSync(join(tmpdir(), "incidents-test-m4-"));
	const file = join(dir, "incidents.json");
	writeFileSync(file, JSON.stringify({ version: 1, windows: [{ id: "lock:x", from: T0, to: T0 + MIN, scope: "host", why: "w", recovered: null,
		folded: [{ at: iso(T0), duty: "d", text: "ok", scope: "guest-a", fp: "f" }, { at: iso(T0), duty: "d", text: "bad", scope: { x: 1 } }, { at: iso(T0), duty: "d", text: "bad2", fp: 7 }] }] }));
	const logs: string[] = [];
	const loaded = loadState(file, (m) => logs.push(m));
	check("load: folded items with a mistyped scope or fp are dropped with one log line; the rest is kept",
		loaded.windows.length === 1 && loaded.windows[0].folded.length === 1 && loaded.windows[0].folded[0].text === "ok" && logs.length === 1, JSON.stringify([loaded, logs]));
	// R4: stillWrong
	const w = { from: T0 };
	const ledger = { byId: { fixedAfter: { state: "fixed", state_at: iso(T0 + 5 * MIN) }, fixedBefore: { state: "fixed", state_at: iso(T0 - MIN) }, open: { state: "open", state_at: iso(T0 + 5 * MIN) } } };
	const okStatus = { inventory: { ok: true } }, badStatus = { inventory: { ok: false } };
	check("stillWrong: fixed by the duty after the window opened and the duty ok: not still wrong", stillWrong({ duty: "inventory", fp: "fixedAfter" }, ledger, okStatus, w) === false);
	check("stillWrong: no fp, an unknown fp, an open entry, or a fix from before the window: still wrong",
		stillWrong({ duty: "inventory" }, ledger, okStatus, w) && stillWrong({ duty: "inventory", fp: "nope" }, ledger, okStatus, w)
		&& stillWrong({ duty: "inventory", fp: "open" }, ledger, okStatus, w) && stillWrong({ duty: "inventory", fp: "fixedBefore" }, ledger, okStatus, w));
	check("stillWrong: the duty's status not ok makes it still wrong even when fixed", stillWrong({ duty: "inventory", fp: "fixedAfter" }, ledger, badStatus, w));
	check("stillWrong: no ledger at all counts as still wrong; a missing status alone does not decide",
		stillWrong({ duty: "inventory", fp: "fixedAfter" }, undefined, okStatus, w) && stillWrong({ duty: "inventory", fp: "fixedAfter" }, ledger, undefined, w) === false);
	check("stillWrong: a prototype key is no ledger entry", stillWrong({ duty: "inventory", fp: "constructor" }, { byId: {} }, okStatus, w));
}

// ---- observe mode: everything is triaged, the folding is still recorded.
{
	const s = updateWindows(frozen(emptyState()), vmLock(["guest-a"]), [], T0 + MIN);
	const a = item(T0 + 2 * MIN, "inventory", "x", "guest-a"), b = item(T0 + 2 * MIN, "inventory", "y", "guest-b");
	const r = fold([a, b], frozen(s), T0 + 3 * MIN);
	const obs = selectForTriage("observe", [a, b], r), on = selectForTriage("on", [a, b], r), off = selectForTriage("off", [a, b], r);
	check("observe mode triages everything and still records the folding", obs.length === 2 && obs[0] === a && r.state.windows[0].folded.length === 1);
	check("on: only the items that passed are triaged; off: everything; an unknown mode triages everything",
		on.length === 1 && on[0] === b && off.length === 2 && selectForTriage("bogus" as any, [a, b], r).length === 2);
}

// ---- The Watch feed carries the event's scope (duties.ts), cleaned; a rate-doubled extra inherits it.
{
	for (const [k, v] of Object.entries({ SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" }))
		process.env[k] ??= v;
	const { feedItemsFor } = await import("../src/duties.ts");
	const at = iso(T0);
	const plain = feedItemsFor("inventory", [{ level: "alert", text: "a", scope: "guest-a" }, { level: "info", text: "b" }, { level: "alert", text: "c", scope: "guest\x1b-b" }], undefined, T0, at);
	check("feed items carry the event's scope (plain path); none when the event had none; the scope is cleaned",
		plain[0].scope === "guest-a" && !("scope" in plain[1]) && plain[2].scope === "guest\\x1b-b", JSON.stringify(plain));
	// the ledger's rate-doubled extra item (same fp, text "recurring alert ...") inherits the scope of the alert it doubles
	const { scopeItems } = await import("../src/duties.ts");
	const evs = [{ level: "alert" as const, text: "disk full", scope: "guest-a" }, { level: "alert" as const, text: "other", scope: "guest-z" }];
	const its = [{ at, duty: "inventory", level: "alert" as const, text: "disk full", fp: "f1", repeat: true },
		{ at, duty: "inventory", level: "alert" as const, text: "recurring alert f1: rate doubled to 4/h (was 2/h): disk full", fp: "f1" },
		{ at, duty: "inventory", level: "alert" as const, text: "other", fp: "f2" }];
	const sc = scopeItems(its, evs);
	check("a rate-doubled extra item inherits the scope of the alert it doubles; the next event keeps its own",
		sc[0].scope === "guest-a" && sc[1].scope === "guest-a" && sc[2].scope === "guest-z", JSON.stringify(sc));
	const off = scopeItems([its[0], its[2]], [evs[1], evs[0]]);
	check("items out of step with the events get no scope (fail safe: they fold only into a host window)", off.every((x: any) => !("scope" in x)), JSON.stringify(off));
}

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
