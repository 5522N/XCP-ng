// availability-selftest.ts: the outage store (availability.ts, roadmap 2.5/2.6) on scratch SQLite files with an injected
// clock. Called from broker.ts --selftest through its check(). Never touches the live store: every file lives in a temporary
// directory made with mkdtemp and removed at the end. VM names and uuids are placeholders.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAvailability, type Availability, type Outage, type VmObs } from "./availability.ts";
import { openMetrics } from "./metrics.ts";
import { DatabaseSync } from "node:sqlite";
import type { Snapshot } from "./causes.ts";

export async function availabilitySelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "vmh000-avail-"));
	const M = 60e3, H = 3600e3, D = 86400e3, T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
	const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "bbbbbbbb-0000-4000-8000-000000000002", C = "cccccccc-0000-4000-8000-000000000003";
	let clock = T0;
	const logs: string[] = [];
	let n = 0;
	// A fresh scratch store per scenario (its own file), sharing the injected clock and log sink.
	const open = (name = `s${++n}.db`): Availability => openAvailability(join(dir, name), { now: () => clock, log: (m) => logs.push(m) });
	const vm = (uuid: string, power: string, startTime: number | null, tags: string[] = []): VmObs => ({ uuid, power, startTime, tags });
	const snap = (o: Partial<Snapshot> = {}): Snapshot => ({ plans: [], lock: null, patch: false, contained: [], a1: null, a2: null, hostStart: null, ...o });
	const all = (av: Availability, uuid?: string): Outage[] => av.outages({ from: 0, to: T0 + 400 * D, uuid });
	const j = (x: unknown) => JSON.stringify(x);
	try {
		{
			const av = open();
			av.observe([vm(A, "Running", T0 - H)], T0);
			av.observe([vm(A, "Running", T0 - H)], T0 + M);
			const r = av.observe([vm(A, "Halted", T0 - H)], T0 + 2 * M);
			const o = all(av, A);
			check("avail detect: running to halted opens at the last tick seen running, start not exact",
				r.opened === 1 && o.length === 1 && o[0].start === T0 + M && o[0].end === null && o[0].startExact === false && o[0].endKind === null && o[0].source === "live", j(o));
			const r2 = av.observe([vm(A, "Running", T0 + 5 * M)], T0 + 6 * M);
			const o2 = all(av, A);
			check("avail detect: halted to running closes at the VM's start time",
				r2.closed === 1 && o2.length === 1 && o2[0].start === T0 + M && o2[0].end === T0 + 5 * M && o2[0].endKind === "started" && o2[0].endExact === true, j(o2));
			av.close();
		}
		{
			const av = open();
			av.observe([vm(A, "Running", T0 - H)], T0);
			av.observe([vm(A, "Running", T0 - H)], T0 + M);
			const r = av.observe([vm(A, "Running", T0 + M + 30e3)], T0 + 2 * M);
			const again = av.observe([vm(A, "Running", T0 + M + 30e3)], T0 + 3 * M);
			const o = all(av, A);
			check("avail detect: a reboot inside one tick is one closed outage",
				r.closed === 1 && again.opened === 0 && again.closed === 0 && o.length === 1 && o[0].start === T0 + M && o[0].end === T0 + M + 30e3 && o[0].endKind === "started" && o[0].endExact === true, j(o));
			av.close();
		}
		{
			const av = open();
			av.observe([vm(A, "Running", T0 - H)], T0);
			const rs = [1, 2, 3, 4, 5].map((i) => av.observe(null, T0 + i * M));
			av.observe([vm(A, "Running", T0 - H)], T0 + 6 * M);
			check("avail detect: an unreadable list records nothing; unchanged start time after it means no outage",
				rs.every((r) => r.opened === 0 && r.closed === 0) && all(av).length === 0, j(all(av)));
			av.close();
		}
		{
			const av = open();
			av.logCauses(T0, snap());
			av.logCauses(T0 + 2 * M, snap({ plans: [{ id: "p-test0000001", verb: "host_maintenance", via: "passkey", vms: "host" }] }));
			av.logCauses(T0 + 8 * M, snap());
			av.observe([vm(A, "Running", T0 - H)], T0);
			for (let i = 1; i < 10; i++) av.observe(null, T0 + i * M);
			av.observe([vm(A, "Running", T0 + 7 * M)], T0 + 10 * M);
			const o = all(av, A);
			check("avail detect: changed start time after an unreadable stretch is one closed outage with the plan's cause",
				o.length === 1 && o[0].start === T0 && o[0].end === T0 + 7 * M && o[0].cause.cls === "planned" && o[0].cause.kind === "plan" && o[0].cause.ref === "p-test0000001", j(o));
			av.close();
		}
		{
			const av = open();
			// Heartbeats every minute 0-10 min, none 10-40 min (the broker was stopped), then every minute again.
			for (let i = 0; i <= 10; i++) {
				av.heartbeat(T0 + i * M);
				av.observe([vm(A, i <= 5 ? "Running" : "Halted", T0 - H)], T0 + i * M);
			}
			for (let i = 40; i <= 46; i++) {
				av.heartbeat(T0 + i * M);
				av.observe([vm(A, i < 46 ? "Halted" : "Running", i < 46 ? T0 - H : T0 + 45 * M)], T0 + i * M);
			}
			const o = all(av, A);
			check("avail detect: a broker gap inside an outage is not-watched",
				o.length === 1 && o[0].start === T0 + 5 * M && o[0].end === T0 + 45 * M && o[0].notWatchedMs === 30 * M && av.lastAlive() === T0 + 46 * M, j(o));
			av.close();
		}
		{
			const av = open();
			// (a) A changed start time 2 min BEFORE the last tick seen running (the host's clock behind the Mac's): still a
			// proven reboot, stored as [last running tick, this tick] with the end not exact; the new start time is remembered
			// (the next tick with it is no second "reboot").
			av.observe([vm(A, "Running", T0 - H)], T0);
			av.observe([vm(A, "Running", T0 - H)], T0 + M);
			const ra = av.observe([vm(A, "Running", T0 - M)], T0 + 2 * M);
			const rb = av.observe([vm(A, "Running", T0 - M)], T0 + 3 * M);
			const oa = all(av, A);
			check("avail detect: a changed start time earlier than the last running tick is one outage [last running, tick], end not exact",
				ra.closed === 1 && rb.opened === 0 && rb.closed === 0 && oa.length === 1 && oa[0].start === T0 + M && oa[0].end === T0 + 2 * M && oa[0].endExact === false, j(oa));
			// (b) Halted, then running with a start time before the outage opened: the VM was seen down after the outage opened,
			// so the outage ends at the tick that sees it running again (never 0 ms, never negative).
			av.observe([vm(B, "Running", T0 - H)], T0);
			av.observe([vm(B, "Halted", T0 - H)], T0 + M);
			av.observe([vm(B, "Running", T0 - 5 * M)], T0 + 2 * M);
			// (c) A null start time: the close falls back to the tick's time.
			av.observe([vm(C, "Running", null)], T0);
			av.observe([vm(C, "Halted", null)], T0 + M);
			av.observe([vm(C, "Running", null)], T0 + 3 * M);
			const o = all(av);
			const c = o.filter((x) => x.uuid === C);
			check("avail detect: odd start times never give negative durations",
				o.every((x) => x.end === null || x.end >= x.start) && o.filter((x) => x.uuid === A).length === 1
				&& o.filter((x) => x.uuid === B).length === 1 && o.find((x) => x.uuid === B)?.start === T0 && o.find((x) => x.uuid === B)?.end === T0 + 2 * M
				&& c.length === 1 && c[0].start === T0 && c[0].end === T0 + 3 * M && c[0].endExact === false && o.find((x) => x.uuid === B)?.endExact === false, j(o));
			av.close();
		}
		{
			// Guard containment: paused then unpaused; XAPI's start time does not change on a resume. The outage must survive.
			const av = open();
			av.logCauses(T0, snap());
			av.observe([vm(A, "Running", T0 - H)], T0);
			av.observe([vm(A, "Running", T0 - H)], T0 + M);
			av.logCauses(T0 + M + 30e3, snap({ contained: [A] }));
			av.observe([vm(A, "Paused", T0 - H)], T0 + 2 * M);
			av.observe([vm(A, "Paused", T0 - H)], T0 + 10 * M);
			av.logCauses(T0 + 10 * M + 30e3, snap());
			const r = av.observe([vm(A, "Running", T0 - H)], T0 + 11 * M);
			const o = all(av, A);
			check("avail detect: a pause then resume (start time unchanged) is one outage ending at the resume tick, caused by the guard",
				r.closed === 1 && o.length === 1 && o[0].start === T0 + M && o[0].end === T0 + 11 * M && o[0].cause.kind === "guard" && o[0].cause.cls === "unplanned", j(o));
			av.close();
		}
		{
			const av = open();
			av.observe([vm(A, "Running", T0 - H), vm(B, "Running", T0 - H)], T0);
			av.observe([vm(A, "Halted", T0 - H), vm(B, "Running", T0 - H)], T0 + M);
			const r1 = av.observe([vm(B, "Running", T0 - H)], T0 + 5 * M);
			const r2 = av.observe([vm(B, "Running", T0 - H)], T0 + 6 * M);
			const still = all(av, A);
			const r = av.observe([vm(B, "Running", T0 - H)], T0 + 7 * M);
			const o = all(av, A);
			check("avail detect: a VM gone from a readable list closes as removed",
				r1.closed === 0 && r2.closed === 0 && still.length === 1 && still[0].end === null
				&& r.closed === 1 && o.length === 1 && o[0].endKind === "removed" && o[0].end === T0 + 7 * M && o[0].start === T0 && o[0].endExact === false, j([still, o]));
			const back = av.observe([vm(A, "Running", T0 + 8 * M), vm(B, "Running", T0 - H)], T0 + 9 * M);
			check("avail detect: a removed uuid that comes back follows the normal rules (it was halted: no new outage)", back.opened === 0 && back.closed === 0 && all(av, A).length === 1, j(all(av, A)));
			// Absent from two readable lists, then back with a new start time: the normal rules find the reboot.
			av.observe([vm(C, "Running", T0 - H), vm(B, "Running", T0 - H)], T0 + 10 * M);
			av.observe([vm(B, "Running", T0 - H)], T0 + 11 * M);
			av.observe([vm(B, "Running", T0 - H)], T0 + 12 * M);
			const rc = av.observe([vm(C, "Running", T0 + 12 * M + 30e3), vm(B, "Running", T0 - H)], T0 + 13 * M);
			const oc = all(av, C);
			check("avail detect: absent from 2 readable lists then back with a new start time is one outage by the normal rules",
				rc.closed === 1 && oc.length === 1 && oc[0].start === T0 + 10 * M && oc[0].end === T0 + 12 * M + 30e3 && oc[0].endKind === "started", j(oc));
			av.close();
		}
		{
			// A host cycle: XO unreadable, then a PARTIAL list (only A), then the full list. Both VMs rebooted under a
			// host_maintenance plan: one closed outage each, with the plan's cause.
			const av = open();
			av.logCauses(T0, snap());
			av.observe([vm(A, "Running", T0 - H), vm(B, "Running", T0 - H)], T0);
			av.observe([vm(A, "Running", T0 - H), vm(B, "Running", T0 - H)], T0 + M);
			av.logCauses(T0 + M + 30e3, snap({ plans: [{ id: "p-test0000003", verb: "host_maintenance", via: "passkey", vms: "host" }] }));
			for (let i = 2; i < 10; i++) av.observe(null, T0 + i * M);
			av.logCauses(T0 + 9 * M + 30e3, snap());
			av.observe([vm(A, "Running", T0 + 7 * M)], T0 + 10 * M);
			av.observe([vm(A, "Running", T0 + 7 * M), vm(B, "Running", T0 + 8 * M)], T0 + 11 * M);
			const oa = all(av, A), ob = all(av, B);
			const planned = (o: Outage[], end: number) => o.length === 1 && o[0].start === T0 + M && o[0].end === end && o[0].cause.kind === "plan" && o[0].cause.ref === "p-test0000003";
			check("avail detect: a partial list then the full list after a host cycle gives one closed outage per VM with the plan's cause",
				planned(oa, T0 + 7 * M) && planned(ob, T0 + 8 * M), j({ oa, ob }));
			// An empty readable list while VMs are known counts as unreadable: three of them change nothing.
			av.observe([vm(A, "Halted", T0 + 7 * M), vm(B, "Running", T0 + 8 * M)], T0 + 20 * M);
			const re = [21, 22, 23].map((i) => av.observe([], T0 + i * M));
			const sbOnly = av.observe([vm(C, "Running", T0, ["sandbox"])], T0 + 24 * M);
			const oe = all(av, A);
			check("avail detect: an empty readable list (or one with only sandboxes) records nothing",
				re.every((r) => r.opened === 0 && r.closed === 0) && sbOnly.closed === 0 && oe.length === 2 && oe[0].end === null && oe[0].start === T0 + 11 * M, j(oe));
			av.close();
		}
		{
			// Containment: a damaged cause-log row and a VM entry that throws must not stop the other VMs' detection.
			const file = join(dir, "poison.db");
			const av = openAvailability(file, { now: () => clock, log: (m) => logs.push(m) });
			av.logCauses(T0, snap());
			av.observe([vm(A, "Running", T0 - H), vm(B, "Running", T0 - H)], T0);
			av.observe([vm(A, "Running", T0 - H), vm(B, "Halted", T0 - H)], T0 + M);
			const raw = new DatabaseSync(file);
			raw.prepare("INSERT INTO av_causes(at, host_start, snap) VALUES (?, NULL, 'not json')").run(T0 + 3 * M);
			raw.close();
			const bad = { uuid: C, startTime: T0, tags: [], get power(): string { throw new Error("entry fault"); } } as unknown as VmObs;
			const before = logs.length;
			const r = av.observe([vm(A, "Halted", T0 - H), vm(B, "Running", T0 + 2 * M), bad], T0 + 4 * M);
			const oa = all(av, A), ob = all(av, B);
			check("avail detect: a poisoned cause row gives that outage a fallback cause; the other VMs are still recorded",
				r.opened === 1 && r.closed === 1 && av.ok() && oa.length === 1 && oa[0].end === null && oa[0].cause.cls === "unexplained" && /unknown/.test(oa[0].cause.text)
				&& ob.length === 1 && ob[0].end === T0 + 2 * M && ob[0].cause.text === "halted outside any plan or lock" && all(av, C).length === 0
				&& logs.slice(before).some((l) => /cause failed/.test(l)) && logs.slice(before).some((l) => /observe vm failed/.test(l)), j({ oa, ob, l: logs.slice(before) }));
			av.close();
		}
		{
			const av = open();
			av.observe([vm(A, "Running", T0 - H, ["sandbox", "owner:x"])], T0);
			av.observe([vm(A, "Halted", T0 - H, ["sandbox", "owner:x"])], T0 + M);
			av.observe([vm(A, "Running", T0 + 2 * M, ["sandbox", "owner:x"])], T0 + 3 * M);
			check("avail detect: sandbox-tagged VMs are ignored", all(av).length === 0 && av.figures(A, 7, T0 + 3 * M).upPct === null, j(all(av)));
			av.close();
		}
		{
			// Figures fixture: window = 7 days ending at T0 + 7 d. VM A first seen (running) at T0 + 1 d, so 1 d lies before
			// it existed. Heartbeats every 3 min (3 min is not a gap) except one 2 h stop at T0 + 3 d. Outages: a planned one of
			// 1 h at T0 + 2 d (a passkey plan in the cause log) and an unexplained one of 30 min at T0 + 4 d.
			const av = open();
			for (let t = T0 + D; t <= T0 + 7 * D; t += 3 * M) if (t <= T0 + 3 * D || t >= T0 + 3 * D + 2 * H) av.heartbeat(t);
			av.logCauses(T0 + D, snap());
			av.logCauses(T0 + 2 * D, snap({ plans: [{ id: "p-test0000002", verb: "vm_reboot", via: "passkey", vms: [A] }] }));
			av.logCauses(T0 + 2 * D + 2 * H, snap());
			const S1 = T0 - 10 * D;
			av.observe([vm(A, "Running", S1)], T0 + D);
			av.observe([vm(A, "Running", S1)], T0 + 2 * D);
			av.observe([vm(A, "Halted", S1)], T0 + 2 * D + 5 * M);
			av.observe([vm(A, "Running", T0 + 2 * D + H)], T0 + 2 * D + H + 5 * M);
			av.observe([vm(A, "Running", T0 + 2 * D + H)], T0 + 4 * D);
			av.observe([vm(A, "Halted", T0 + 2 * D + H)], T0 + 4 * D + M);
			av.observe([vm(A, "Running", T0 + 4 * D + 30 * M)], T0 + 4 * D + 40 * M);
			const at = T0 + 7 * D;
			av.observe([vm(A, "Running", T0 + 4 * D + 30 * M)], at);
			const f = av.figures(A, 7, at);
			const observed = 6 * D - 2 * H, up = observed - H - 30 * M;
			const sum = up + f.downMs.planned + f.downMs.unplanned + f.downMs.unexplained + f.notWatchedMs + D;
			check("avail figures: 7-day up % excludes not-watched minutes",
				f.days === 7 && f.notWatchedMs === 2 * H && f.downMs.planned === H && f.downMs.unexplained === 30 * M && f.downMs.unplanned === 0
				&& f.upPct === (100 * up) / observed && f.haltedSince === null && sum === 7 * D, j(f));
			const f30 = av.figures(A, 30, at);
			check("avail figures: the 30-day window counts the time before the VM was first seen as not existing", f30.upPct === f.upPct && f30.days === 30, j(f30));
			// Marks: re-class the unexplained outage; figures follow the mark, the outage keeps its original cause.
			const un = all(av, A).find((x) => x.cause.cls === "unexplained");
			const ok = !!un && av.mark(un.id, "planned", "owner test\nsecond line", at);
			const f2 = av.figures(A, 7, at);
			const un2 = all(av, A).find((x) => x.id === un?.id);
			check("avail mark: a mark changes the class in figures and keeps the original cause",
				ok && f2.downMs.planned === H + 30 * M && f2.downMs.unexplained === 0 && un2?.cause.cls === "unexplained" && un2?.mark?.cls === "planned"
				&& un2?.mark?.at === at && !/[\n\r]/.test(un2?.mark?.why ?? "\n"), j(un2));
			check("avail mark: returns false for an unknown id (and a bad class)",
				av.mark(999999, "planned", "x", at) === false && av.mark(un?.id ?? 0, "bogus" as any, "x", at) === false, "");
			av.close();
		}
		{
			const av = open();
			av.observe([vm(B, "Running", T0 - H)], T0);
			av.observe([vm(B, "Halted", T0 - H)], T0 + M);
			const at = T0 + 8 * D;
			av.observe([vm(B, "Halted", T0 - H)], at);
			const f = av.figures(B, 7, at);
			check("avail figures: a VM halted all week has upPct null and haltedSince",
				f.upPct === null && f.haltedSince?.at === T0 && f.haltedSince?.cls === "unexplained" && f.downMs.unexplained === 7 * D, j(f));
			// A VM first seen halted, never running: no outage invented, no percentage, halted since it was first seen.
			av.observe([vm(C, "Halted", null)], T0 + 2 * D);
			av.observe([vm(C, "Halted", null)], at);
			const fc = av.figures(C, 7, at);
			check("avail figures: a VM first seen halted that never ran has no percentage and is halted since first seen",
				fc.upPct === null && fc.haltedSince?.at === T0 + 2 * D && all(av, C).length === 0, j(fc));
			av.close();
		}
		{
			const av = open();
			av.observe([vm(A, "Running", T0 - H)], T0 + 9 * H);
			av.observe([vm(A, "Halted", T0 - H)], T0 + 10 * H);
			av.observe([vm(A, "Running", T0 + 11 * H)], T0 + 11 * H + M);
			const markers = [
				{ at: T0 + H + 10 * M, kind: "plan", label: "host_maintenance done\nx" },
				{ at: T0 + 3 * H + 5 * M, kind: "boot", label: "host booted" },
				{ at: T0 + 20 * H, kind: "plan", label: "vm_reboot done" },
				{ at: T0 + 6 * H + 48 * M, kind: "plan", label: "vm_start done" },
			];
			const rows = [{ uuid: A.toUpperCase(), gaps: [{ from: T0 + H, to: T0 + 2 * H }, { from: T0 + 3 * H, to: T0 + 4 * H }, { from: T0 + 5 * H, to: T0 + 6 * H },
				{ from: T0 + 8 * H, to: T0 + 10 * H + 30 * M }, { from: T0 + 7 * H, to: T0 + 7 * H },
				{ from: T0 + 6 * H + 30 * M, to: T0 + 6 * H + 45 * M }] }, { uuid: "not-a-uuid", gaps: [{ from: T0, to: T0 + H }] }];
			const before = av.backfillDone();
			const nIns = av.backfill(rows, markers);
			const b = all(av, A).filter((x) => x.source === "backfill").sort((x, y) => x.start - y.start);
			const second = av.backfill(rows, markers);
			check("avail backfill: gaps become probable outages with marker causes, never over a live one, only once",
				!before && nIns === 4 && b.length === 4 && av.backfillDone() && second === 0
				&& b[0].cause.cls === "planned" && b[0].cause.kind === "plan" && b[0].cause.text === "host_maintenance done x"
				&& b[1].cause.cls === "unplanned" && b[1].cause.kind === "host-restart"
				&& b[2].cause.cls === "unexplained" && b[3].cause.cls === "planned" && b[3].cause.text === "vm_start done" && b.every((x) => x.startExact === false && x.end !== null && x.endKind === "started")
				&& all(av, A).filter((x) => x.source === "live").length === 1, j(b));
			av.close();
		}
		{
			const file = join(dir, "restart.db");
			let av = openAvailability(file, { now: () => clock });
			av.observe([vm(A, "Running", T0 - H)], T0);
			av.observe([vm(A, "Running", T0 - H)], T0 + M);
			av.heartbeat(T0 + M);
			av.logCauses(T0, snap({ patch: true }));
			av.close();
			av = openAvailability(file, { now: () => clock });
			av.logCauses(T0 + 90e3, snap({ patch: true })); // same snapshot after a restart: no new row
			av.observe([vm(A, "Halted", T0 - H)], T0 + 2 * M);
			const o = all(av, A), cl = av.causeLog(T0, T0 + H);
			check("avail store: survives close and reopen with last-seen intact",
				o.length === 1 && o[0].start === T0 + M && o[0].cause.kind === "patch" && av.lastAlive() === T0 + M && cl.length === 1 && av.ok(), j({ o, cl }));
			av.close();
		}
		{
			const av = open();
			av.logCauses(100, snap());
			av.logCauses(200, snap({ patch: true }));
			av.logCauses(200, snap({ patch: true }));
			av.logCauses(300, snap({ contained: [A] }));
			av.logCauses(400, snap());
			const cl = av.causeLog(250, 350);
			check("avail cause log: the snapshot in force at from, then the changes in (from, to], ascending; repeats not stored",
				cl.length === 2 && cl[0].at === 200 && cl[0].snap.patch === true && cl[1].at === 300 && av.causeLog(0, 50).length === 0 && av.causeLog(100, 100).length === 1, j(cl));
			av.recordArc(A, T0, "Connected");
			av.recordArc(A, T0 + H, "Rm -rf\n<b>");
			av.recordArc(B, T0 + 3 * H, "Disconnected");
			const ar = av.arcReads(T0, T0 + 2 * H);
			check("avail arc: reads in range, ascending; an unknown status word is stored as 'unknown'",
				ar.length === 2 && ar[0].status === "Connected" && ar[1].status === "unknown" && ar[0].uuid === A, j(ar));
			av.close();
		}
		{
			// Host restart through a null host start time at the span's start (a failed read): the store still finds it.
			const av = open();
			av.logCauses(T0, snap({ hostStart: T0 - D }));
			av.logCauses(T0 + M, snap({ hostStart: null }));
			av.observe([vm(A, "Running", T0 - H)], T0 + 2 * M);
			av.observe(null, T0 + 3 * M);
			av.logCauses(T0 + 5 * M, snap({ hostStart: T0 + 4 * M }));
			av.observe([vm(A, "Running", T0 + 6 * M)], T0 + 8 * M);
			const o = all(av, A);
			check("avail detect: a host restart is found even when the host start time read failed at the outage's start",
				o.length === 1 && o[0].cause.kind === "host-restart", j(o));
			av.close();
		}
		{
			// Production shape: the metrics store and this store on the same file, both writing.
			const file = join(dir, "shared.db");
			const m = openMetrics(file, { now: () => clock });
			const av = openAvailability(file, { now: () => clock });
			m.add([{ series: "vm.x.cpu", at: T0, value: 1 }]);
			av.observe([vm(A, "Running", T0 - H)], T0);
			av.heartbeat(T0);
			m.mark({ at: T0, kind: "broker", label: "broker started" });
			av.observe([vm(A, "Halted", T0 - H)], T0 + M);
			check("avail store: shares the metrics file, both stores writing and healthy",
				m.ok() && av.ok() && m.query({ series: ["vm.x.cpu"], from: T0 - H, to: T0 + H }).series[0].points.length === 1 && all(av).length === 1, "");
			av.close(); m.close();
		}
		{
			// Retention: closed outages, arc reads and heartbeat stretches older than 400 days go at the next hourly prune; the
			// cause snapshot in force is kept.
			const av = open();
			clock = T0;
			av.logCauses(T0 - 2 * D, snap({ patch: true }));
			av.recordArc(A, T0, "Connected");
			av.heartbeat(T0);
			av.observe([vm(A, "Running", T0 - H)], T0);
			av.observe([vm(A, "Halted", T0 - H)], T0 + M);
			av.observe([vm(A, "Running", T0 + 2 * M)], T0 + 3 * M);
			clock = T0 + 401 * D;
			av.observe([vm(A, "Running", T0 + 2 * M)], clock);
			check("avail store: a prune drops rows older than 400 days, keeping the cause snapshot in force",
				all(av).length === 0 && av.arcReads(0, clock).length === 0 && av.causeLog(clock, clock).length === 1 && av.lastAlive() === null, j(all(av)));
			clock = T0;
			av.close();
		}
		{
			// Fail-open: a store that cannot open (a directory in its place) answers empty, ok() false, one log line per method per hour.
			const before = logs.length;
			const bad = openAvailability(dir, { now: () => clock, log: (m) => logs.push(m) });
			const r1 = bad.observe([vm(A, "Running", T0)], T0), r2 = bad.observe([vm(A, "Running", T0)], T0);
			const f = bad.figures(A, 7, T0);
			check("avail store: fail-open when the file cannot be opened",
				!bad.ok() && r1.opened === 0 && r2.closed === 0 && f.upPct === null && bad.outages({ from: 0, to: 1 }).length === 0 && bad.mark(1, "planned", "x", T0) === false
				&& bad.backfill([], []) === 0 && logs.length - before >= 1 && logs.length - before <= 3, j(logs.slice(before)));
			bad.close();
		}
	} catch (e) {
		check("avail: self-test ran without throwing", false, String((e as Error)?.stack ?? e).slice(0, 300));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
