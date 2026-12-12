// quiet-hours-selftest.ts: checks for quiet-hours.ts and the hold it puts on host plans in plans.ts (owner's rule,
// 2026-12-12: "No server reboots/restarts between 21:30 and 09:00 daily - emergency shutdowns are permitted at anytime
// required"; it applies to the physical host only). Offline: the plans run in maintenance-selftest.ts's hostWorld()
// (plans-selftest.ts world() with stub scripts in a temporary folder) with an injected clock (Deps.now) and quiet hours
// enforced (Deps.quietOff false). Nothing here reaches a host, the live state folder or the live lock.
// Called from maintenance-selftest.ts (inside broker.ts --selftest) with the self-test's check().
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cycleStatePath } from "./maintenance.ts";
import { status } from "./plans-selftest.ts";
import { inQuietHours, nextQuietEnd, QUIET_FROM, QUIET_HOLD_TEXT, QUIET_TO, quietHoursOff, quietReason } from "./quiet-hours.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;
const J = JSON.stringify;
const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures/maintenance");

/** The pure module: the clock rule, the next 09:00, what is covered and the override. The DST checks pin the process's
 *  zone to Europe/London for their (synchronous) duration and restore it, so they hold wherever the self-test runs. */
export function quietHoursPureChecks(check: Check): void {
	const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi, 0, 0); // LOCAL time
	check("quiet hours: the owner's window is 21:30-09:00 and the hold text says so",
		QUIET_FROM === "21:30" && QUIET_TO === "09:00" && QUIET_HOLD_TEXT === "quiet hours (21:30-09:00): starts at 09:00", J([QUIET_FROM, QUIET_TO, QUIET_HOLD_TEXT]));
	const edges = [[21, 29, false], [21, 30, true], [23, 59, true], [0, 0, true], [8, 59, true], [9, 0, false], [12, 0, false]] as const;
	const bad = edges.filter(([h, m, want]) => inQuietHours(at(2027, 1, 14, h, m)) !== want);
	check("quiet hours: inQuietHours is false at 21:29, true at 21:30, 23:59, 00:00 and 08:59, false at 09:00 and 12:00 (local time)", bad.length === 0, J(bad));

	const oldTz = process.env.TZ;
	let dst: Record<string, unknown> = {};
	try {
		process.env.TZ = "Europe/London";
		const springEve = at(2027, 3, 27, 22, 0), autumnEve = at(2027, 10, 30, 22, 0); // the clocks change in the night that follows
		const se = nextQuietEnd(springEve), ae = nextQuietEnd(autumnEve);
		const local = (x: Date) => [x.getFullYear(), x.getMonth() + 1, x.getDate(), x.getHours(), x.getMinutes()].join("-");
		dst = {
			spring: local(se), springH: (se.getTime() - springEve.getTime()) / 3600_000, autumn: local(ae), autumnH: (ae.getTime() - autumnEve.getTime()) / 3600_000,
			springMorning: [inQuietHours(at(2027, 3, 28, 8, 59)), inQuietHours(at(2027, 3, 28, 9, 0))],
			autumnMorning: [inQuietHours(at(2027, 10, 31, 8, 59)), inQuietHours(at(2027, 10, 31, 9, 0))],
			early: local(nextQuietEnd(at(2027, 1, 15, 3, 0))), nine: local(nextQuietEnd(at(2027, 1, 15, 9, 0))), late: local(nextQuietEnd(at(2027, 12, 31, 23, 0))),
		};
	} finally { if (oldTz === undefined) delete process.env.TZ; else process.env.TZ = oldTz; }
	check("quiet hours (Europe/London, DST): 22:00 before the spring change ends 10 h later at 09:00 local, before the autumn change 12 h later; 08:59 held and 09:00 free on both mornings; from 03:00 the same day's 09:00, from 09:00 the next day's, across a year end",
		dst.spring === "2027-3-28-9-0" && dst.springH === 10 && dst.autumn === "2027-10-31-9-0" && dst.autumnH === 12
		&& J(dst.springMorning) === J([true, false]) && J(dst.autumnMorning) === J([true, false])
		&& dst.early === "2027-1-15-9-0" && dst.nine === "2027-1-16-9-0" && dst.late === "2028-1-1-9-0", J(dst));

	// Covered: anything that restarts or power-cycles the physical host. A host_firmware entry is let through only when it
	// says exactly ilo-uri with no host reboot (fail closed: an unknown method counts as a host restart).
	const table: [string, Record<string, unknown>, boolean][] = [
		["host_maintenance", { mode: "reboot" }, true], ["host_maintenance", { mode: "poweroff" }, true], ["host_maintenance", {}, true],
		["host_firmware", { method: "dom0-rpm", reboot: "host" }, true], ["host_firmware", { method: "ilo-uri", reboot: "none" }, false],
		["host_firmware", { method: "ilo-uri", reboot: "host" }, true], ["host_firmware", { method: "future-kind", reboot: "none" }, true], ["host_firmware", {}, true],
		["host_guests_up", { plan: "p-x" }, false], ["vm_reboot", {}, false], ["vm_start", {}, false], ["vm_contain", {}, false], ["patch_vm", {}, false],
		["rb_vm_start", {}, false], ["rb_patch", {}, false], ["sandbox_create", {}, false], ["snapshot_delete", {}, false],
	];
	const wrong = table.filter(([v, a, want]) => (quietReason(v, a) === QUIET_HOLD_TEXT) !== want || (!want && quietReason(v, a) !== null));
	check("quiet hours: quietReason covers host_maintenance (both modes) and host-rebooting host_firmware; not an ilo-uri update, host_guests_up, VM verbs, autopilot runbooks, containment",
		wrong.length === 0 && quietReason("host_maintenance", null as any) === QUIET_HOLD_TEXT, J(wrong));
	check("quiet hours: QUIET_HOURS_OFF disables enforcement only when it is exactly 1",
		quietHoursOff({ QUIET_HOURS_OFF: "1" }) && !quietHoursOff({ QUIET_HOURS_OFF: "true" }) && !quietHoursOff({ QUIET_HOURS_OFF: "0" }) && !quietHoursOff({ QUIET_HOURS_OFF: " 1" }) && !quietHoursOff({}));
}

/** The hold in plans.ts, through hostWorld() with a clock. `T` is the world's "now" (ms); 2027-01-14/15 local times. */
export async function quietHoursPlanChecks(check: Check, ctx: { hostWorld: (name: string, extra?: Record<string, unknown>) => any; guarded: (name: string, f: () => Promise<void>) => Promise<void> }) {
	const { hostWorld, guarded } = ctx;
	const local = (d: number, h: number, mi: number) => new Date(2027, 0, d, h, mi, 0, 0).getTime();
	const clock = { t: local(14, 22, 0) };
	const QW = (name: string, extra: Record<string, unknown> = {}) => hostWorld(name, { now: () => clock.t, quietOff: false, ...extra });
	let n = 0;
	const propose = async (x: any, mode = "reboot") => (await x.pp.create({ verb: "host_maintenance", args: { mode, reason: "fit a fan" }, key: `qh-${++n}` })).id as string;
	const approved = async (x: any, mode = "reboot") => { const id = await propose(x, mode); await x.pp.approve(id, x.signFor(id)); return id; };
	const nine = new Date(local(15, 9, 0)).toISOString();

	await guarded("quiet hold", async () => {
		const H = QW("qh-hold");
		clock.t = local(14, 21, 0);
		const early = await propose(H);
		const startsDay = (H.pp.get(early) as any).starts;
		clock.t = local(14, 22, 0);
		const startsNight = (H.pp.get(early) as any).starts;
		await H.pp.approve(early, H.signFor(early));
		const afterApprove = H.disk(early);
		let msg = "";
		const ex = await (async () => { try { await H.pp.execute(early); return "ok"; } catch (e: any) { msg = String(e?.message ?? e); return String(e?.status ?? "crash"); } })();
		const d1 = H.disk(early), v1 = H.pp.get(early) as any, lock1 = H.w.lock;
		const again = await status(() => H.pp.execute(early)); // a second execute while held changes nothing
		clock.t = local(15, 8, 59);
		await H.pp.poll();
		const d2 = H.disk(early), lock2 = H.w.lock;
		clock.t = local(15, 9, 0);
		await H.pp.poll();
		const d3 = H.disk(early);
		const dn = await H.waitJob(early);
		check("quiet hours: a host_maintenance card proposed in the day says it starts at once; at night it says it would start at 09:00",
			/at once/.test(String(startsDay)) && /09:00/.test(String(startsNight)) && /quiet hours/.test(String(startsNight)), J({ startsDay, startsNight }));
		check("quiet hours: approved at 22:00 → held at once (held_until the next 09:00, hold reason), stays approved; execute answers 423 naming quiet hours; no job, no lock; GET shows 'held until 09:00 (quiet hours)'",
			afterApprove.status === "approved" && afterApprove.held_until === nine && afterApprove.hold_reason === QUIET_HOLD_TEXT
			&& ex === "423" && /quiet hours/.test(msg) && d1.status === "approved" && !d1.job && lock1 === undefined && again === "423"
			&& v1.held === "held until 09:00 (quiet hours)" && v1.held_until === nine,
			J({ a: [afterApprove.status, afterApprove.held_until, afterApprove.hold_reason], ex, msg, d1: [d1.status, !!d1.job], lock1, again, held: v1.held }));
		check("quiet hours: tick at 08:59 → still held and approved (not lapsed, though approved 11 h before), no job, no lock",
			d2.status === "approved" && !d2.job && lock2 === undefined && !d2.lapsed, J({ s: d2.status, lapsed: d2.lapsed, lock2 }));
		check("quiet hours: tick at 09:00 → the broker starts it itself (executing, maintenance lock), and it settles done",
			d3.status === "executing" && !!d3.job && dn.status === "done" && H.w.lock === undefined && H.w.notes.some((l: string) => l.includes(early) && /quiet hours/.test(l)),
			J({ d3: d3.status, dn: dn.status, notes: H.w.notes.filter((l: string) => l.includes(early)) }));
	});

	await guarded("quiet deny", async () => {
		const H = QW("qh-deny");
		clock.t = local(14, 22, 0);
		const id = await approved(H);
		const ex = await status(() => H.pp.execute(id));
		await H.pp.deny(id, "not tonight");
		clock.t = local(15, 9, 0);
		await H.pp.poll();
		const d = H.disk(id);
		check("quiet hours: denied (withdrawn) while held → never starts at 09:00", ex === "423" && d.status === "denied" && !d.job && H.w.lock === undefined
			&& String(d.decision?.reason).startsWith("approval withdrawn"), J({ ex, s: d.status, r: d.decision?.reason }));
	});

	await guarded("quiet one cycle", async () => {
		const H = QW("qh-second");
		clock.t = local(14, 22, 0);
		const a = await approved(H);
		await status(() => H.pp.execute(a));
		clock.t = local(14, 22, 5);
		const b = await approved(H, "poweroff");
		const bHeld = H.disk(b).held_until;
		let msg = "";
		const sb = await (async () => { try { await H.pp.execute(b); return "ok"; } catch (e: any) { msg = String(e?.message ?? e); return String(e?.status ?? "crash"); } })();
		const db = H.disk(b);
		clock.t = local(15, 9, 0);
		await H.pp.poll();
		const da = H.disk(a), db2 = H.disk(b);
		await H.waitJob(a);
		check("quiet hours: a second host plan approved while one is held is not held itself, and execute answers 423 (another host plan queued); at 09:00 only the first starts",
			bHeld === undefined && sb === "423" && /queued/.test(msg) && db.status === "approved" && !db.job
			&& da.status === "executing" && db2.status !== "executing" && !db2.job, J({ bHeld, sb, msg, a: da.status, b: db2.status }));
	});

	await guarded("quiet held vs uncovered", async () => {
		// Controller ruling (2026-12-12): a held plan blocks only another covered plan. A held host_maintenance at 22:00, then at
		// 23:00 a host_guests_up for an earlier cycle and an iLO update both run; a second host_maintenance gets 423 "queued".
		const CAT: Record<string, any> = {
			"ilo4-2.82": { component: "ilo4", match: { redfish_id: "SystemBMC" }, version: "2.82",
				package: { file: "firmware-ilo4-2.82-1.1.i386.rpm", folder: "fwpp-gen9/current", sha256: "a".repeat(64), size: 1000 },
				signer: "b".repeat(40), signature_checked: "2026-12-10", method: "ilo-uri", reboot: "none", image: "ilo4_282.bin", description: "iLO 4 2.82" },
		};
		const H = QW("qh-uncovered", { firmware: { catalogue: () => CAT, runningVersion: async () => "2.70" } });
		writeFileSync(join(H.w.dir, "scripts", "firmware-apply.sh"), 'print "args $# $1 $2"\nprint "FIRMWARE_OK $1 2.82"\n');
		// An earlier cycle (ended failed, guests held down): plan file by hand plus its state file from the fixture.
		const CYC = "p-hmfixture0001";
		writeFileSync(join(H.w.dir, "plans", `${CYC}.json`), J({ id: CYC, key: "qh-cycle", verb: "host_maintenance", args: {}, resolved: { mode: "poweroff", reason: "fixture", guests: [] },
			summary: "fixture cycle", created: new Date(local(14, 10, 0)).toISOString(), expires: new Date(local(15, 10, 0)).toISOString(), status: "failed" }));
		const md = join(H.w.dir, "maintenance");
		mkdirSync(md, { recursive: true, mode: 0o700 }); chmodSync(md, 0o700);
		copyFileSync(join(FIX, "m-held_unhealthy.json"), cycleStatePath(H.w.dir, CYC)); chmodSync(cycleStatePath(H.w.dir, CYC), 0o600);
		clock.t = local(14, 22, 0);
		const held = await approved(H);
		const s0 = await status(() => H.pp.execute(held));
		clock.t = local(14, 23, 0);
		const gu = await H.pp.create({ verb: "host_guests_up", args: { plan: CYC }, key: "qh-gu-1" });
		await H.pp.approve(gu.id, H.signFor(gu.id));
		const gx = await H.pp.execute(gu.id);
		const gd = await H.waitJob(gu.id);
		clock.t = local(14, 23, 30);
		const ip = await H.pp.create({ verb: "host_firmware", args: { key: "ilo4-2.82" }, key: "qh-ilo-2" });
		await H.pp.approve(ip.id, H.signFor(ip.id));
		const ix = await H.pp.execute(ip.id);
		const idn = await H.waitJob(ip.id);
		const second = await approved(H, "poweroff");
		let msg = "";
		const sx = await (async () => { try { await H.pp.execute(second); return "ok"; } catch (e: any) { msg = String(e?.message ?? e); return String(e?.status ?? "crash"); } })();
		const hd = H.disk(held);
		check("quiet hours (ruling): with a host_maintenance held, host_guests_up at 23:00 runs, an iLO update runs, a second host_maintenance gets 423 'queued'; the held plan stays held",
			s0 === "423" && gx.status === "executing" && gd.status === "done" && ix.status === "executing" && idn.status === "done"
			&& sx === "423" && /queued/.test(msg) && !H.disk(second).job && hd.status === "approved" && hd.held_until === nine && !hd.job,
			J({ s0, gu: [gx.status, gd.status], ilo: [ix.status, idn.status], sx, msg, held: [hd.status, hd.held_until] }));
	});

	await guarded("quiet held waits for a running cycle", async () => {
		// The held plan's 09:00 start meets a host_guests_up still running: the normal 423 (running), still approved and held,
		// no second job; once that plan has ended it starts at the next poll.
		const H = QW("qh-waits");
		clock.t = local(14, 22, 0);
		const held = await approved(H);
		await status(() => H.pp.execute(held));
		const run = "p-qhrunningguup1";
		const log = join(H.w.dir, "plans", `${run}.log`), exitFile = join(H.w.dir, "plans", `${run}.exit`);
		writeFileSync(log, "starting guests\n");
		writeFileSync(join(H.w.dir, "plans", `${run}.json`), J({ id: run, key: "qh-run", verb: "host_guests_up", args: {}, resolved: { plan: "p-x", guests: [] }, summary: "start guests",
			created: new Date(local(14, 23, 0)).toISOString(), expires: new Date(local(15, 23, 0)).toISOString(), status: "executing",
			job: { pid: process.pid, started: new Date(local(14, 23, 0)).toISOString(), log, exitFile } }));
		clock.t = local(15, 9, 0);
		await H.pp.poll();
		const d1 = H.disk(held);
		writeFileSync(exitFile, "0\n"); writeFileSync(log, "MAINT_OK guests-up\n");
		clock.t = local(15, 9, 1);
		await H.pp.poll(); // settles the guests-up plan, then starts the held one
		const d2 = H.disk(held);
		await H.waitJob(held);
		check("quiet hours (ruling): at 09:00 a held plan that meets a running host plan waits (approved, no job), then starts at the next poll after it ends",
			d1.status === "approved" && !d1.job && H.disk(run).status === "done" && d2.status === "executing" && H.disk(held).status === "done",
			J({ d1: d1.status, run: H.disk(run).status, d2: d2.status }));
	});

	await guarded("quiet lapse", async () => {
		const H = QW("qh-lapse");
		clock.t = local(14, 23, 0);
		const id = await approved(H);
		await status(() => H.pp.execute(id));
		H.w.lock = { holder: "someone-else", pid: process.pid }; // the lock is busy at 09:00: the start waits (423)
		clock.t = local(15, 9, 0);
		await H.pp.poll();
		const s1 = H.disk(id).status;
		clock.t = local(15, 9, 44);
		await H.pp.poll();
		const s2 = H.disk(id).status;
		clock.t = local(15, 9, 46);
		await H.pp.poll();
		const d3 = H.disk(id);
		H.w.lock = undefined;
		check("quiet hours: a held plan that cannot start at 09:00 (lock busy) keeps trying; its 45-min run window counts from 09:00, so it lapses at 09:45, not before",
			s1 === "approved" && s2 === "approved" && d3.status === "expired" && !!d3.lapsed && !d3.job, J({ s1, s2, s3: d3.status }));
		// Fix round 1 (important 1): exactly one push for the lapse, fixed text with the host-plan title, no summary or VM name.
		await H.pp.poll();
		const ps = H.sent.filter((x: any) => /quiet hours/.test(x.text));
		check("quiet hours (fix 1): a held plan that lapses sends ONE push: title 'Host maintenance', fixed text saying it lapsed, no plan summary or VM name",
			ps.length === 1 && ps[0].title === "Host maintenance" && ps[0].prio === 0 && ps[0].text === "Held for quiet hours, not started at 09:00: it lapsed. Open the console."
			&& !/fit a fan|lab-1|xo|sbx-a/.test(ps[0].text), J(ps));
	});

	await guarded("quiet refused at 09:00", async () => {
		// Fix round 1 (important 1): the 09:00 start refused at run time (an A1 episode opened overnight) → denied, one push.
		const H = QW("qh-refused");
		clock.t = local(14, 22, 0);
		const id = await approved(H);
		await status(() => H.pp.execute(id));
		H.hs.hw = { ...H.hs.hw, a1_open: true };
		clock.t = local(15, 9, 0);
		await H.pp.poll();
		await H.pp.poll();
		const d = H.disk(id), ps = H.sent.filter((x: any) => /quiet hours/.test(x.text));
		check("quiet hours (fix 1): a held plan refused at its 09:00 start (A1 open) is denied, starts nothing and sends ONE push ('the start was refused')",
			d.status === "denied" && !d.job && H.w.lock === undefined && ps.length === 1 && ps[0].title === "Host maintenance"
			&& ps[0].text === "Held for quiet hours, not started at 09:00: the start was refused. Open the console.", J({ s: d.status, ps }));
	});

	await guarded("quiet approve while a host plan runs", async () => {
		// Fix round 1 (minor 3): approved at 23:00 while a host_guests_up is executing → held at approval all the same.
		const H = QW("qh-approve-busy");
		clock.t = local(14, 23, 0);
		const id = await propose(H);
		const run = "p-qhrunningguup2";
		writeFileSync(join(H.w.dir, "plans", `${run}.json`), J({ id: run, key: "qh-run2", verb: "host_guests_up", args: {}, resolved: { plan: "p-x", guests: [] }, summary: "start guests",
			created: new Date(clock.t).toISOString(), expires: new Date(clock.t + 86400_000).toISOString(), status: "executing",
			job: { pid: process.pid, started: new Date(clock.t).toISOString(), log: join(H.w.dir, "plans", `${run}.log`), exitFile: join(H.w.dir, "plans", `${run}.exit`) } }));
		await H.pp.approve(id, H.signFor(id));
		const d = H.disk(id);
		check("quiet hours (fix minor 3): a covered plan approved at 23:00 while another host plan is executing is held at approval (held_until the next 09:00, held_at set)",
			d.status === "approved" && d.held_until === nine && typeof d.held_at === "string", J({ s: d.status, h: d.held_until, a: d.held_at }));
	});

	await guarded("quiet DST bound from held_at", async () => {
		// Fix round 1 (minor 2): Europe/London autumn night. Approved 21:00 (not quiet: no hold), held at its execute at 21:31;
		// held_until 09:00 is 13 h after the approval (> 12.5 h) but 12.5 h after the hold, so at 08:59 it is still held.
		const oldTz = process.env.TZ;
		try {
			process.env.TZ = "Europe/London";
			const H = QW("qh-dst");
			clock.t = new Date(2027, 9, 30, 21, 0).getTime();
			const id = await approved(H);
			const before = H.disk(id).held_until;
			clock.t = new Date(2027, 9, 30, 21, 31).getTime();
			const ex = await status(() => H.pp.execute(id));
			const d1 = H.disk(id);
			clock.t = new Date(2027, 9, 31, 8, 59).getTime();
			await H.pp.poll();
			const d2 = H.disk(id);
			const gapH = (Date.parse(d1.held_until) - Date.parse(d1.decision.at)) / 3600_000;
			check("quiet hours (fix minor 2): on the autumn DST night a plan held at 21:31 (approved 21:00, held_until 13 h after approval) is still held at 08:59, not lapsed",
				before === undefined && ex === "423" && gapH === 13 && d2.status === "approved" && !d2.lapsed, J({ before, ex, gapH, s: d2.status }));
		} finally { if (oldTz === undefined) delete process.env.TZ; else process.env.TZ = oldTz; }
	});

	await guarded("quiet resume", async () => {
		const H = QW("qh-resume");
		writeFileSync(join(H.w.dir, "scripts", "host-maintenance.sh"), 'print -r -- "args $#  $*"\nif [[ $1 == resume ]]; then print -r -- "MAINT_OK poweroff"; else print -r -- "MAINT_OK $1"; fi\n');
		clock.t = local(14, 15, 0);
		const id = await propose(H, "poweroff");
		// As task7Checks' orphan(): the broker ran it before a Mac restart; its wrapper is dead and the state says host_off.
		const dead = spawnSync("/usr/bin/true").pid as number;
		const log = join(H.w.dir, "plans", `${id}.log`), exitFile = join(H.w.dir, "plans", `${id}.exit`);
		writeFileSync(log, "the first run's lines\n");
		H.edit(id, (j: any) => {
			j.status = "executing"; j.decision = { kind: "approved", at: new Date(clock.t).toISOString(), by: "owner (abcd:abcd:abcd:abcd)", via: "passkey" };
			j.job = { pid: dead, pidStart: "Thu Jan  1 00:00:00 1970", started: new Date(clock.t).toISOString(), log, exitFile };
		});
		const md = join(H.w.dir, "maintenance");
		mkdirSync(md, { recursive: true, mode: 0o700 }); chmodSync(md, 0o700);
		const f = cycleStatePath(H.w.dir, id);
		copyFileSync(join(FIX, "m-host_off.json"), f);
		writeFileSync(f, readFileSync(f, "utf8").split("p-hmfixture0001").join(id).split('"pid":4242,"start":"Fri Dec 11 10:00:00 2026"').join(`"pid":${dead},"start":"Thu Jan  1 00:00:00 1970"`));
		chmodSync(f, 0o600);
		clock.t = local(14, 23, 0);
		await H.pp.poll();
		const d1 = H.disk(id);
		for (let i = 0; i < 100 && !existsSync(join(H.w.dir, "plans", `${id}.r1.exit`)); i++) await new Promise((r) => setTimeout(r, 50));
		await H.pp.poll();
		check("quiet hours: a cycle the broker resumes at 23:00 (it was already running) continues: resuming, then done",
			d1.status === "resuming" && H.disk(id).status === "done", J({ d1: d1.status, d2: H.disk(id).status }));
	});

	await guarded("quiet ilo and override", async () => {
		const CAT: Record<string, any> = {
			"ilo4-2.82": { component: "ilo4", match: { redfish_id: "SystemBMC" }, version: "2.82",
				package: { file: "firmware-ilo4-2.82-1.1.i386.rpm", folder: "fwpp-gen9/current", sha256: "a".repeat(64), size: 1000 },
				signer: "b".repeat(40), signature_checked: "2026-12-10", method: "ilo-uri", reboot: "none", image: "ilo4_282.bin", description: "iLO 4 2.82" },
			"h240-7.20": { component: "h240", match: { pci_id: "103c3239103c21c7", ssacli: true }, version: "7.20",
				package: { file: "firmware-smartarray-ea3138d8e8-7.20-1.1.x86_64.rpm", folder: "fwpp-gen9/current", sha256: "c".repeat(64), size: 2000 },
				signer: "b".repeat(40), signature_checked: "2026-12-10", method: "dom0-rpm", reboot: "host", description: "Smart Array H240 7.20" },
		};
		// The host-reboot gate reads a recent successful VM backup (real time: firmwareGate's own clock is not the world's).
		const fwDeps = { firmware: { catalogue: () => CAT, runningVersion: async (c: string) => (c === "h240" ? "7.00" : "2.70") },
			backups: async () => ({ jobs: [{ name: "vm-nightly", kind: "vm" }], recent_runs: [{ job: "vm-nightly", status: "success", started: new Date(Date.now() - 3600_000).toISOString() }] }) };
		const F = QW("qh-ilo", fwDeps);
		writeFileSync(join(F.w.dir, "scripts", "firmware-apply.sh"), 'print "args $# $1 $2"\nprint "FIRMWARE_OK $1 2.82"\n');
		clock.t = local(14, 23, 0);
		const p = await F.pp.create({ verb: "host_firmware", args: { key: "ilo4-2.82" }, key: "qh-ilo-1" });
		await F.pp.approve(p.id, F.signFor(p.id));
		const ex = await F.pp.execute(p.id);
		const dn = await F.waitJob(p.id);
		check("quiet hours: an iLO firmware update (ilo-uri, the host keeps running) approved at 23:00 starts at once",
			ex.status === "executing" && !F.disk(p.id).held_until && dn.status === "done" && (F.pp.get(p.id) as any).starts === undefined, J({ ex: ex.status, dn: dn.status }));

		// The H240 update (dom0-rpm, host reboot) is covered: approved at 23:00 it is held, not started.
		const hp = await F.pp.create({ verb: "host_firmware", args: { key: "h240-7.20" }, key: "qh-h240-1" });
		await F.pp.approve(hp.id, F.signFor(hp.id));
		const hx = await status(() => F.pp.execute(hp.id));
		const hd = F.disk(hp.id);
		check("quiet hours: an H240 firmware update (dom0-rpm, the host reboots) approved at 23:00 is held until 09:00 (423, approved, no job, no lock)",
			hx === "423" && hd.status === "approved" && hd.held_until === nine && !hd.job && F.w.lock === undefined, J({ hx, s: hd.status, h: hd.held_until }));

		const O = QW("qh-off", { quietOff: true });
		clock.t = local(14, 22, 0);
		const id = await approved(O);
		const eo = await O.pp.execute(id);
		const done = await O.waitJob(id);
		check("quiet hours: with QUIET_HOURS_OFF=1 (quietOff) a host_maintenance approved at 22:00 starts at once",
			eo.status === "executing" && !O.disk(id).held_until && done.status === "done", J({ eo: eo.status, done: done.status }));
	});
}
