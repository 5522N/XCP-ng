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
				// (Fix round 1, ruling 1: B is now attributed up to its closing tick, so the poisoned row at T0+3m is inside B's window
				// too and B also gets the fallback cause; what matters here is that B is still recorded and closed.)
				&& ob.length === 1 && ob[0].end === T0 + 2 * M && ob[0].cause.cls === "unexplained" && all(av, C).length === 0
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
			// Roadmap 2.7 (R4): a restore-test copy appears (halted, then running with no network), then is destroyed and
			// vanishes from the list, while a real guest B stays up. The copy must leave no trace: no av_seen row (so no
			// "first seen", no absence count) and no outage, at its appearance, its boot or its removal.
			const file = join(dir, "restore-copy.db");
			const av = openAvailability(file, { now: () => clock, log: (m) => logs.push(m) });
			const copy = (power: string, st: number | null) => vm(C, power, st, ["restore-test", "no-auto-patch", "maintenance"]);
			av.observe([vm(B, "Running", T0 - H)], T0);
			av.observe([vm(B, "Running", T0 - H), copy("Halted", null)], T0 + M);
			av.observe([vm(B, "Running", T0 - H), copy("Running", T0 + 2 * M)], T0 + 3 * M);
			av.observe([vm(B, "Running", T0 - H), copy("Halted", T0 + 2 * M)], T0 + 6 * M);
			for (let i = 7; i < 12; i++) av.observe([vm(B, "Running", T0 - H)], T0 + i * M);
			const raw = new DatabaseSync(file);
			const seenC = raw.prepare("SELECT COUNT(*) AS n FROM av_seen WHERE uuid = ?").get(C) as { n: number };
			raw.close();
			check("avail detect (2.7): a restore-test copy appearing, booting and vanishing leaves no av_seen row and no outage",
				Number(seenC.n) === 0 && all(av, C).length === 0 && all(av, B).length === 0 && av.figures(C, 7, T0 + 12 * M).upPct === null, j({ seenC, c: all(av, C), b: all(av, B) }));
			av.close();
		}
		{
			// Roadmap 2.7 (R3/R4), the real order: XO's import makes the copy first, HALTED and still carrying the source's
			// tags, and the restore job tags it with xe only afterwards (minutes later, ticks in between). The first sightings
			// therefore make an av_seen row; once the tag is seen that row must go, so the copy's boot, halt and removal leave
			// no row and no outage.
			const file = join(dir, "restore-copy-late-tag.db");
			const av = openAvailability(file, { now: () => clock, log: (m) => logs.push(m) });
			const RT = ["restore-test", "no-auto-patch", "maintenance"];
			const logsBefore = logs.length;
			av.observe([vm(B, "Running", T0 - H)], T0);
			av.observe([vm(B, "Running", T0 - H), vm(C, "Halted", null, ["agent-built", "os:rocky"])], T0 + M);
			av.observe([vm(B, "Running", T0 - H), vm(C, "Halted", null, ["agent-built", "os:rocky"])], T0 + 2 * M);
			av.observe([vm(B, "Running", T0 - H), vm(C, "Halted", null, RT)], T0 + 3 * M);
			av.observe([vm(B, "Running", T0 - H), vm(C, "Running", T0 + 4 * M, RT)], T0 + 5 * M);
			av.observe([vm(B, "Running", T0 - H), vm(C, "Halted", T0 + 4 * M, RT)], T0 + 8 * M);
			for (let i = 9; i < 14; i++) av.observe([vm(B, "Running", T0 - H)], T0 + i * M);
			const raw = new DatabaseSync(file);
			const seenL = raw.prepare("SELECT COUNT(*) AS n FROM av_seen WHERE uuid = ?").get(C) as { n: number };
			raw.close();
			check("avail detect (2.7): a copy first seen untagged (import), then tagged, booted, halted and removed leaves no av_seen row and no outage",
				Number(seenL.n) === 0 && all(av, C).length === 0 && all(av, B).length === 0, j({ seenL, c: all(av, C), b: all(av, B) }));
			// Fix round 1: forgetting a row because of the tag is said once (a real VM tagged by mistake becomes visible).
			const forgot = logs.slice(logsBefore).filter((l) => /forgot/.test(l) && l.includes(C) && /restore-test/.test(l));
			check("avail detect (2.7): forgetting a row because of the restore-test tag is logged once, with the uuid", forgot.length === 1, j(logs.slice(logsBefore)));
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
		// Fix wave M4: a request written before the outage began (after a store reset ids restart at 1) is refused.
		const before = all(av, A).find((x) => x.id !== un?.id);
		check("avail mark: a request whose time precedes the outage's start is refused (M4)",
			!!before && av.mark(before.id, "planned", "old request", before.start - 1) === false && all(av, A).find((x) => x.id === before.id)?.mark === null
			&& av.mark(before.id, "planned", "new request", before.start) === true, j(before));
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
			const av = open("bfv.db");
			av.observe([vm(A, "Running", T0 - H)], T0 + 9 * H);
			av.observe([vm(A, "Halted", T0 - H)], T0 + 10 * H);
			av.observe([vm(A, "Running", T0 + 11 * H)], T0 + 11 * H + M);
			const markers = [
				{ at: T0 + H + 10 * M, kind: "plan", label: "host_maintenance done\nx" },
				{ at: T0 + 3 * H + 5 * M, kind: "boot", label: "host booted" },
				{ at: T0 + 20 * H, kind: "plan", label: "vm_reboot done" },
				{ at: T0 + 6 * H + 48 * M, kind: "plan", label: "vm_start done" },
				// M1: a host-wide plan that never ran (denied) explains nothing.
				{ at: T0 + 5 * H + 30 * M, kind: "plan", label: "host_firmware denied" },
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
				&& b[0].cause.cls === "planned" && b[0].cause.kind === "plan" && b[0].cause.text === "host_maintenance done x (host-wide plan; backfill, probably)"
				&& b[1].cause.cls === "unplanned" && b[1].cause.kind === "host-restart"
				&& b[2].cause.cls === "unexplained" && b.every((x) => x.startExact === false && x.end !== null && x.endKind === "started")
				&& all(av, A).filter((x) => x.source === "live").length === 1, j(b));
			check("avail backfill M1: a plan marker on one VM's verb (it names no VM) or a host plan that never ran leaves the gap unexplained",
				b[2].cause.cls === "unexplained" && b[3].cause.cls === "unexplained" && /1 other plan/.test(b[3].cause.text), j([b[2], b[3]]));
			// The versioned flag: a store whose backfill ran at an older version runs it again once. Unmarked rows of the older run
			// are replaced, an owner-marked one is kept (and nothing new is written over it); the broker's running stretches are
			// written as heartbeat stretches, so a gap's broker-down part reads not watched.
			av.mark(b[1].id, "planned", "owner says so", T0 + 12 * H);
			const raw = new DatabaseSync(join(dir, "bfv.db"));
			raw.prepare("UPDATE meta SET v = 1 WHERE k = 'availability_backfill_version'").run();
			raw.close();
			const stale = av.backfillDone();
			const alive = [{ from: T0, to: T0 + 5 * H }, { from: T0 + 5 * H + 20 * M, to: T0 + 12 * H }];
			const n3 = av.backfill(rows, markers, alive, [{ uuid: A, at: T0 }]);
			const b3 = all(av, A).filter((x) => x.source === "backfill").sort((x, y) => x.start - y.start);
			const g5 = b3.find((x) => x.start === T0 + 5 * H);
			check("avail backfill: a lower stored version reruns once, keeping owner-marked rows; broker-down time inside a gap is not watched",
				stale === false && n3 === 3 && b3.length === 4 && b3.filter((x) => x.mark?.cls === "planned").length === 1 && av.backfillDone()
				&& g5?.notWatchedMs === 20 * M && av.backfill(rows, markers, alive) === 0, j({ n3, b3 }));
			// av_first moves the window's start only for a VM known by a run or an outage: B has an old first sample, no outage,
			// and is first seen halted, so it still reads "halted since first seen"; A's window starts at its first sample.
			const raw2 = new DatabaseSync(join(dir, "bfv.db"));
			raw2.prepare("INSERT OR REPLACE INTO av_first(uuid, at) VALUES (?, ?)").run(B, T0);
			raw2.close();
			av.observe([vm(A, "Running", T0 + 11 * H), vm(B, "Halted", null)], T0 + 13 * H);
			const fb = av.figures(B, 7, T0 + 14 * H), fa2 = av.figures(A, 7, T0 + 14 * H);
			check("avail backfill: a first sample alone never gives a figure to a VM first seen halted; a known VM's window starts at it",
				fb.upPct === null && fb.haltedSince?.at === T0 + 13 * H && fa2.upPct !== null && fa2.notWatchedMs === 20 * M + 2 * H, j({ fb, fa2 }));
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

/**
 * Task 4: the wiring (availability-wire.ts) driven through the REAL per-VM collector (metrics-wire.ts createVmCollector) with
 * fakes for XO, the plans and the lock, on scratch stores; the route bodies; the owner's re-class request file; the Arc
 * reads; the backfill. Never touches the live store or the live request file: everything lives under one mkdtemp folder.
 */
export async function availabilityWireSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const { createVmCollector } = await import("./metrics-wire.ts");
	const W = await import("./availability-wire.ts");
	const { writeFileSync, appendFileSync, chmodSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), "vmh000-avwire-"));
	const M = 60e3, H = 3600e3, D = 86400e3, T0 = Date.UTC(2026, 11, 2, 6, 0, 0);
	const A = "aaaaaaaa-0000-4000-8000-00000000000a", B = "bbbbbbbb-0000-4000-8000-00000000000b", X = "cccccccc-0000-4000-8000-00000000000c";
	const C = "dddddddd-0000-4000-8000-00000000000d";
	const j = (x: unknown) => JSON.stringify(x);
	let clock = T0;
	const logs: string[] = [];
	const noMetrics = { add() {}, rollup() {}, prune() {} };
	const marksNone = join(dir, "no-marks.jsonl");
	type L = { uuid: string; running: boolean; tags: string[]; power: string; startTime: number | null; name: string };
	const row = (uuid: string, name: string, power: string, startTime: number | null, tags: string[] = []): L => ({ uuid, name, running: power === "Running", tags, power, startTime });
	/** A collector + step on one store; `xo()` gives the list or throws (XO down). */
	const rig = (file: string, o: { xo: () => L[]; plans?: () => unknown[]; held?: () => boolean; hostStart?: () => number | null; inv?: () => any[]; marks?: string }) => {
		const av = openAvailability(file, { now: () => clock, log: (m) => logs.push(m) });
		let xoCalls = 0, statsCalls = 0;
		const step = W.createAvailabilityStep({
			av, metrics: null, log: (m) => logs.push(m), marksFile: o.marks ?? marksNone,
			plans: o.plans ?? (() => []), lock: () => null, patchHeld: o.held ?? (() => false), hw: () => ({ a1: null, a2: null }),
			hostStart: o.hostStart ?? (() => null), inventory: o.inv ?? (() => []),
		});
		const col = createVmCollector({
			metrics: noMetrics, now: () => clock, log: (m) => logs.push(m),
			vms: async () => { xoCalls++; return o.xo(); },
			stats: async () => { statsCalls++; throw new Error("no stats in this test"); },
			patchHeld: o.held ?? (() => false),
			beat: (at, held) => step.beat(at, held), availability: (l, at) => step.availability(l, at),
		});
		return { av, step, col, calls: () => xoCalls, statsCalls: () => statsCalls };
	};
	try {
		{
			// Review focus 1: a host cycle (host_maintenance plan executing), XO unreadable for six runs, the broker restarted inside
			// it (store closed and reopened, a new step, a 4-minute gap without heartbeats), then XO back with new start times.
			const file = join(dir, "cycle.db");
			let down = false, hostStart = T0 - 10 * D;
			const plans: any[] = [];
			const S0 = T0 - 2 * D;
			let list = [row(A, "lab-a", "Running", S0), row(B, "lab-b", "Running", S0 + M), row(X, "xo-test", "Running", S0 + 2 * M)];
			const xo = () => { if (down) throw new Error("XO down"); return list; };
			let r = rig(file, { xo, plans: () => plans, hostStart: () => hostStart });
			await r.col.run(); clock += M; await r.col.run();
			plans.push({ id: "p-hostcycle0001", verb: "host_maintenance", status: "executing", decision: { kind: "approved", via: "passkey" }, resolved: {} });
			clock += M; await r.col.run();                       // T0+2m: plan logged, everyone still running
			down = true;
			for (let i = 0; i < 6; i++) { clock += M; await r.col.run(); } // T0+3..8m: XO unreadable
			r.av.close();
			clock += 4 * M;                                       // the broker is down 4 minutes
			plans[0].status = "resuming";                         // the host cycle re-taken after the restart
			hostStart = T0 + 10 * M;
			r = rig(file, { xo, plans: () => plans, hostStart: () => hostStart });
			clock += M; await r.col.run();                        // T0+13m, still down
			down = false;
			list = [row(A, "lab-a", "Running", T0 + 11 * M), row(B, "lab-b", "Running", T0 + 11 * M + 20e3), row(X, "xo-test", "Running", T0 + 10 * M + 30e3)];
			clock += M; await r.col.run();                        // T0+14m: back
			plans[0].status = "done";
			clock += M; await r.col.run(); clock += M; await r.col.run();
			const outs = r.av.outages({ from: 0, to: clock + D });
			const per = (u: string) => outs.filter((o) => o.uuid === u);
			const okVm = (u: string, end: number) => per(u).length === 1 && per(u)[0].start === T0 + 2 * M && per(u)[0].end === end && per(u)[0].endExact
				&& per(u)[0].cause.cls === "planned" && per(u)[0].cause.ref === "p-hostcycle0001"
				// the broker's own gap (last beat T0+8m, next T0+13m) inside the outage is "not watched"
				&& per(u)[0].notWatchedMs === Math.min(end, T0 + 13 * M) - (T0 + 8 * M);
			check("avail wire: host cycle with XO down and a broker restart gives one planned outage per VM",
				outs.length === 3 && okVm(A, T0 + 11 * M) && okVm(B, T0 + 11 * M + 20e3) && okVm(X, T0 + 10 * M + 30e3), j(outs));
			r.av.close();
		}
		{
			// Owner's decision 2026-12-12 (spec "Settled" item 1): while patch.lock is held the collector still reads the VM list
			// once a minute (power state and start time; no stats), so each patch reboot is timed by its own ticks. lab-a is halted
			// for a tick and comes back; lab-b reboots inside one tick. Both are recorded DURING the run with their real lengths,
			// caused by the patch run (before: one outage from the last tick before the run took the lock).
			clock = T0;
			let held = false;
			let list = [row(A, "lab-a", "Running", T0 - D), row(B, "lab-b", "Running", T0 - D)];
			const r = rig(join(dir, "patch.db"), { xo: () => list, held: () => held });
			await r.col.run(); clock += M; await r.col.run();
			held = true;
			const before = r.calls(), statsBefore = r.statsCalls();
			for (let i = 0; i < 5; i++) {
				clock += M; await r.col.run();                    // T0+2m .. T0+6m
				if (i === 0) list = [row(A, "lab-a", "Halted", null), row(B, "lab-b", "Running", T0 - D)];
				if (i === 1) list = [row(A, "lab-a", "Running", T0 + 3 * M + 40e3), row(B, "lab-b", "Running", T0 - D)];
				if (i === 2) list = [row(A, "lab-a", "Running", T0 + 3 * M + 40e3), row(B, "lab-b", "Running", T0 + 4 * M + 15e3)];
			}
			const during = r.av.outages({ from: 0, to: clock + D }).sort((x, y) => x.start - y.start);
			const callsHeld = r.calls() - before, statsHeld = r.statsCalls() - statsBefore;
			const alive = r.av.lastAlive();
			held = false;
			clock += M; await r.col.run();
			const o = r.av.outages({ from: 0, to: clock + D }).sort((x, y) => x.start - y.start);
			check("avail wire: while patch.lock is held the VM list (no stats) is read each run and each patch reboot is recorded with its real length",
				callsHeld === 5 && statsHeld === 0 && during.length === 2 && alive === T0 + 6 * M && o.length === 2
				&& o[0].uuid === A && o[0].start === T0 + 2 * M && o[0].end === T0 + 3 * M + 40e3 && o[0].endExact
				&& o[1].uuid === B && o[1].start === T0 + 4 * M && o[1].end === T0 + 4 * M + 15e3 && o[1].endExact
				&& o.every((x) => x.cause.kind === "patch" && x.cause.cls === "planned"), `xo calls while held ${callsHeld}, stats ${statsHeld}, alive ${alive}, ${j(o)}`);
			r.av.close();
		}
		{
			// Autopilot recovery vs a patch retry: only rb_start / rb_reboot are passed as "autopilot"; the via comes from decision.via.
			const s = W.buildSnapshot({ plans: [
				{ id: "p-ap1", verb: "rb_reboot", status: "executing", decision: { via: "autopilot" }, resolved: { vm: "lab-a" } },
				{ id: "p-ap2", verb: "rb_patch", status: "executing", decision: { via: "autopilot" }, resolved: { vm: "lab-b" } },
				{ id: "p-old", verb: "vm_reboot", status: "done", decision: { via: "passkey" }, resolved: { vm: "lab-a" } }, null, "junk"],
				lock: { holder: "claude-code:1", kind: "job", what: "x", targets: ["lab-b", "gone"] }, patch: false,
				list: [row(A, "lab-a", "Running", 1), row(B, "lab-b", "Paused", 1, ["contained"])], hw: { a1: null, a2: null }, hostStart: null });
			check("avail wire: snapshot plans by decision.via (autopilot only for rb_start/rb_reboot), lock names and contained to uuids",
				s.plans.length === 2 && s.plans[0].via === "autopilot" && j(s.plans[0].vms) === j([A]) && s.plans[1].via === "autopilot-other" && j(s.plans[1].vms) === j([B])
				&& j(s.lock?.vms) === j([B]) && j(s.contained) === j([B]), j(s));
			// The broker's own mapping of its VM list (up_since is XO's startTime in seconds made ISO by vmRuntimeFields).
			const cv = (o: object) => W.collectorVm({ uuid: A, name: "lab-a", tags: ["x"], ...o });
			check("avail wire: the broker's VM entry to the collector's: startTime in ms from up_since; not running, missing or odd gives null",
				cv({ power_state: "Running", up_since: new Date(1795983213_000).toISOString() }).startTime === 1795983213_000 && cv({ power_state: "Running", up_since: null }).startTime === null
				&& cv({ power_state: "Halted", up_since: new Date(1795983213_000).toISOString() }).startTime === null && cv({ power_state: "Running", up_since: "x" }).startTime === null
				&& cv({ power_state: "Paused", up_since: null }).power === "Paused" && cv({ power_state: "Running" }).running && cv({}).name === "lab-a");
		}
		{
			// Route bodies: badges (open, closed within 24 h, older), with a fixed HH:MM formatter so the check does not depend on the
			// time zone; the real formatter is checked against Date's local hours.
			clock = T0;
			const av = openAvailability(join(dir, "routes.db"), { now: () => clock, log: (m) => logs.push(m) });
			av.observe([vm(A, "Running", T0 - D), vm(B, "Running", T0 - D)], T0);
			av.observe([vm(A, "Halted", T0 - D), vm(B, "Halted", T0 - D)], T0 + M);
			av.observe([vm(A, "Halted", T0 - D), vm(B, "Running", T0 + 4 * M)], T0 + 5 * M);
			const list = async () => [{ uuid: A, name: "lab-a", tags: [] }, { uuid: B, name: "lab-b", tags: [] }, { uuid: C, name: "sbx-1", tags: ["sandbox"] }];
			const hh = (ms: number) => `@${new Date(ms).toISOString().slice(11, 16)}`;
			const deps = (now: number) => ({ av, off: false, list, now: () => now, hhmm: hh });
			const v1: any = await W.availabilityView(new URLSearchParams(), deps(T0 + 6 * M));
			const a = v1.vms.find((x: any) => x.uuid === A), b = v1.vms.find((x: any) => x.uuid === B);
			const v2: any = await W.availabilityView(new URLSearchParams("vm=lab-b&days=30"), deps(T0 + 26 * H));
			const t = new Date(T0 + 4 * M);
			check("avail route: badge texts open and closed",
				v1.vms.length === 2 && a.badge === "down 6 min, unexplained" && a.open?.uuid === A && b.badge === "back since @06:04, down 4 min, unexplained" && b.last?.end === T0 + 4 * M
				&& a.name === "lab-a" && typeof a.figures?.days === "number" && v2.vms.length === 1 && v2.vms[0].badge === null && v2.vms[0].figures.days === 30
				&& W.localHhmm(T0 + 4 * M) === `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`, j([a?.badge, b?.badge, v2.vms?.[0]?.badge]));
			let bad = 0;
			for (const q of ["days=9", "vm=nobody"]) { try { await W.availabilityView(new URLSearchParams(q), deps(T0)); } catch (e) { if (e instanceof W.AvailabilityQueryError) bad++; } }
			try { await W.outagesView(new URLSearchParams("from=yesterday"), deps(T0)); } catch (e) { if (e instanceof W.AvailabilityQueryError && e.status === 400) bad++; }
			check("avail route: bad days, an unknown name and a loose time are refused", bad === 3, String(bad));
			// A rename keeps the history under the uuid; a NEW VM given the old name starts empty.
			const renamed = async () => [{ uuid: A, name: "lab-a-old", tags: [] }, { uuid: C, name: "lab-a", tags: [] }];
			const d2 = { av, off: false, list: renamed, now: () => T0 + 6 * M, hhmm: hh };
			const byNew: any = await W.availabilityView(new URLSearchParams("vm=lab-a"), d2);
			const byOld: any = await W.availabilityView(new URLSearchParams("vm=lab-a-old"), d2);
			const ol: any = await W.outagesView(new URLSearchParams(`vm=${A}`), d2);
			check("avail route: a rename keeps the history, a new VM with an old name starts empty",
				byNew.vms.length === 1 && byNew.vms[0].uuid === C && byNew.vms[0].open === null && byNew.vms[0].last === null && byNew.vms[0].badge === null && byNew.vms[0].figures.upPct === null
				&& byOld.vms[0].uuid === A && byOld.vms[0].open !== null && ol.outages.length === 1 && ol.outages[0].name === "lab-a-old", j([byNew, ol]));
			// XO down: labels fall back to the last good list, then to the uuid.
			const ol2: any = await W.outagesView(new URLSearchParams(), { av, off: false, list: async () => { throw new Error("XO down"); }, now: () => T0 + 6 * M });
			check("avail route: with XO unreadable the outages are labelled by uuid", ol2.outages.length === 2 && ol2.outages.every((o: any) => o.name === o.uuid), j(ol2));
			// Arc gap ledger: A is an Arc guest (Connected, Disconnected x2, Connected; then Expired, still open); B has no agent (absent).
			av.recordArc(A, T0 - 3 * H, "Connected"); av.recordArc(A, T0 - 2 * H, "Disconnected"); av.recordArc(A, T0 - H, "Disconnected");
			av.recordArc(A, T0 + 2 * M, "Connected"); av.recordArc(A, T0 + 3 * M, "Expired"); av.recordArc(B, T0 - H, "absent");
			const csv: any = await W.arcGapsView(new URLSearchParams(`from=${new Date(T0 - 4 * H).toISOString()}&to=${new Date(T0 + H).toISOString()}&format=csv`), { av, off: false, list, now: () => T0 + 6 * M });
			const lines = String(csv.csv ?? "").trimEnd().split("\n");
			const js: any = await W.arcGapsView(new URLSearchParams(`from=${new Date(T0 - 4 * H).toISOString()}&to=${new Date(T0 + H).toISOString()}`), { av, off: false, list, now: () => T0 + 6 * M });
			const iso = (ms: number) => new Date(ms).toISOString();
			const rows = js.rows ?? [];
			check("avail route: arc-gaps CSV has a header and UTC times",
				csv.format === "csv" && lines[0] === "vm,uuid,from,to,minutes,cls,cause,source" && lines.length === 4
				&& lines.slice(1).every((l) => /^lab-a,/.test(l) && /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/.test(l))
				&& rows.length === 3 && rows.every((x: any) => x.uuid === A)
				&& rows.some((x: any) => x.source === "arc-disconnected" && x.from === iso(T0 - 3 * H) && x.to === iso(T0 + 2 * M) && /Disconnected x2/.test(x.cause))
				&& rows.some((x: any) => x.source === "arc-disconnected" && x.from === iso(T0 + 2 * M) && x.to === "")
				&& rows.some((x: any) => x.source === "outage" && x.from === iso(T0) && x.to === ""), j([lines, rows]));
			check("avail route: a formula-looking CSV field is neutralised and quoted",
				W.arcCsv([{ vm: "=cmd", uuid: A, from: "", to: "", minutes: 1, cls: "planned", cause: 'a,"b"', source: "outage" }]).split("\n")[1] === `'=cmd,${A},,,1,planned,"a,""b""",outage`);
			// AVAILABILITY_OFF (and no store): every route answers unavailable, nothing else.
			const offs = await Promise.all([W.availabilityView(new URLSearchParams(), { av, off: true, list }), W.outagesView(new URLSearchParams(), { av: null, off: false, list }), W.arcGapsView(new URLSearchParams(), { av, off: true, list })]);
			check("avail route: AVAILABILITY_OFF answers unavailable", offs.every((x: any) => x.error === W.AV_UNAVAILABLE && Object.keys(x).length === 1), j(offs));
			// Re-class requests: bad JSON, an unknown outage, an unknown class, a wrong author, a valid one, the same again, and a line
			// still being written (no newline yet). Applied once; the original cause is kept beside the mark; the offset moves past
			// complete lines only.
			const mf = join(dir, "marks.jsonl");
			const idA = (await W.outagesView(new URLSearchParams(`vm=${A}`), { av, off: false, list, now: () => T0 + 6 * M }) as any).outages[0].id;
			const req = (o: object) => JSON.stringify(o) + "\n";
			const good = req({ id: idA, cls: "planned", why: "owner restarted it by hand", at: "2026-12-02T07:00:00Z", by: "owner" });
			writeFileSync(mf, "{not json\n" + req({ id: 99999, cls: "planned", why: "x", at: "2026-12-02T07:00:00Z", by: "owner" }) + req({ id: idA, cls: "sideways", why: "x", at: "2026-12-02T07:00:00Z", by: "owner" })
				+ req({ id: idA, cls: "planned", why: "x", at: "2026-12-02T07:00:00Z", by: "agent" }) + good + good + '{"id":', { mode: 0o600 });
			chmodSync(mf, 0o600);
			const seen = new Set<string>();
			const r1 = W.ingestMarks(mf, av, seen);
			const after1 = av.marksOffset();
			const o1 = av.outages({ from: 0, to: T0 + D, uuid: A })[0];
			appendFileSync(mf, `${idA},"cls":"unexplained","why":"second thoughts","at":"2026-12-02T08:00:00Z","by":"owner"}\n`);
			const r2 = W.ingestMarks(mf, av, seen);
			const o2 = av.outages({ from: 0, to: T0 + D, uuid: A })[0];
			const r3 = W.ingestMarks(mf, av, seen); // nothing new
			check("avail marks: bad, unknown and repeated requests",
				r1.applied === 1 && r1.skipped === 5 && o1.mark?.cls === "planned" && o1.cause.cls === "unexplained" && after1 > 0
				&& r2.applied === 1 && o2.mark?.cls === "unexplained" && o2.mark?.why === "second thoughts" && o2.cause.cls === "unexplained"
				&& r3.applied === 0 && r3.skipped === 0 && r1.lines.every((l) => !l.includes("owner restarted it by hand")), j([r1, r2, o2.mark]));
			chmodSync(mf, 0o622);
			const r4 = W.ingestMarks(mf, av, seen);
			check("avail marks: a request file others may write is refused (a fault, logged hourly by the step)", r4.applied === 0 && r4.lines.length === 0 && /refused/.test(r4.fault ?? ""), j(r4));
			chmodSync(mf, 0o600);
			// A store fault never consumes a request: an unhealthy store (offset 0 is what it answers) reads nothing; a mark that
			// fails because the store went down stops before that request, which is tried again later.
			const off0 = av.marksOffset();
			appendFileSync(mf, req({ id: idA, cls: "unplanned", why: "third", at: "2026-12-02T09:00:00Z", by: "owner" }));
			const sick = { ...av, ok: () => false } as typeof av;
			const r5 = W.ingestMarks(mf, sick, seen);
			let healthy = true;
			const flaky = { ...av, ok: () => healthy, mark: () => { healthy = false; return false; } } as typeof av;
			const r6 = W.ingestMarks(mf, flaky, seen);
			const off6 = av.marksOffset();
			const r7 = W.ingestMarks(mf, av, seen);
			check("avail marks: a store fault never consumes a request",
				r5.applied === 0 && /wait/.test(r5.fault ?? "") && r6.applied === 0 && /wait/.test(r6.fault ?? "") && off6 === off0 && r7.applied === 1
				&& av.outages({ from: 0, to: T0 + D, uuid: A })[0].mark?.why === "third", j([r5, r6, r7, off0, off6]));
			av.close();
		}
		{
			// Fix round 1, ruling 1: causes first logged on the tick that SEES the VM back (or by the 5-minute host check after it)
			// still count. (a) A host restart with XO down, the new host start time read on the first readable list; (b) the same,
			// but the host start time learnt only two ticks after the close (re-attribution within 10 minutes); (c) an autopilot
			// rb_reboot first seen executing on the closing tick. Ruling 2: (d) a plan that starts and ends between two ticks.
			const caseRun = async (kind: "a" | "b" | "c" | "d") => {
				clock = T0;
				let down = false, hostStart: number | null = T0 - 10 * D;
				const plans: any[] = [];
				let list = [row(A, "lab-a", "Running", T0 - D)];
				const r = rig(join(dir, `r1-${kind}.db`), { xo: () => { if (down) throw new Error("XO down"); return list; }, plans: () => plans, hostStart: () => hostStart });
				await r.col.run(); clock += M; await r.col.run();
				if (kind === "a" || kind === "b") { down = true; for (let i = 0; i < 4; i++) { clock += M; await r.col.run(); } down = false; if (kind === "a") hostStart = T0 + 2 * M; }
				if (kind === "c") { clock += 3 * M; plans.push({ id: "p-apreboot01", verb: "rb_reboot", status: "executing", decision: { via: "autopilot" }, resolved: { vm: "lab-a" } }); }
				if (kind === "d") {
					// started T0+1m10s, VM restarted T0+1m40s, finished T0+1m50s: all between the ticks at T0+1m and T0+2m
					plans.push({ id: "p-quick00001", verb: "vm_reboot", status: "done", decision: { via: "passkey" }, resolved: { vm: "lab-a" }, job: { started: new Date(T0 + 70e3).toISOString(), finished: new Date(T0 + 110e3).toISOString() } });
				}
				list = [row(A, "lab-a", "Running", kind === "d" ? T0 + 100e3 : T0 + 4 * M)];
				clock += M; await r.col.run();
				if (kind === "b") { clock += M; await r.col.run(); hostStart = T0 + 2 * M; clock += M; await r.col.run(); }
				const o = r.av.outages({ from: 0, to: clock + D });
				r.av.close();
				return o;
			};
			const oa = await caseRun("a"), ob = await caseRun("b"), oc = await caseRun("c"), od = await caseRun("d");
			check("avail fix1: a host restart seen only once XO answers again reads host restarted (also when the start time comes a few ticks later)",
				oa.length === 1 && oa[0].cause.kind === "host-restart" && oa[0].cause.cls === "unplanned" && oa[0].end === T0 + 4 * M
				&& ob.length === 1 && ob[0].cause.kind === "host-restart", j([oa, ob]));
			check("avail fix1: an autopilot rb_reboot first seen on the closing tick reads unplanned, autopilot",
				oc.length === 1 && oc[0].cause.kind === "autopilot" && oc[0].cause.cls === "unplanned" && oc[0].cause.ref === "p-apreboot01", j(oc));
			check("avail fix1: a plan that starts and ends between two ticks, around an outage, reads planned",
				od.length === 1 && od[0].cause.cls === "planned" && od[0].cause.ref === "p-quick00001" && od[0].end === T0 + 100e3, j(od));
			const snapOld = W.buildSnapshot({ plans: [{ id: "p-old", verb: "vm_reboot", status: "done", decision: { via: "passkey" }, resolved: { vm: "lab-a" }, job: { finished: new Date(T0 - 121e3).toISOString() } }],
				lock: null, patch: false, list: [row(A, "lab-a", "Running", 1)], hw: { a1: null, a2: null }, hostStart: null, at: T0 });
			check("avail fix1: a plan finished more than 120 s ago is not in the snapshot", snapOld.plans.length === 0, j(snapOld));
			// Fix round 2: after the closing tick only a host start-time change may count. (e) the new host start time logged 4 min
			// after the close -> host restarted; (f) a vm_exec plan on the same VM starting 8 min after it came back -> no change.
			// Fix wave M6: (g) a host start time logged after the close whose VALUE is after the outage's end (the host restarted
			// after the VM was back: an unrelated event) does not relabel it. M5: (h) as (e), then a damaged cause row after the
			// close: the re-attribution keeps the good cause instead of storing the "cause unknown" fallback.
			const late = async (kind: "e" | "f" | "g" | "h") => {
				clock = T0;
				let down = false, hostStart: number | null = T0 - 10 * D;
				const plans: any[] = [];
				let list = [row(A, "lab-a", "Running", T0 - D)];
				const r = rig(join(dir, `r2-${kind}.db`), { xo: () => { if (down) throw new Error("XO down"); return list; }, plans: () => plans, hostStart: () => hostStart });
				await r.col.run(); clock += M; await r.col.run();
				if (kind !== "f") { down = true; for (let i = 0; i < 4; i++) { clock += M; await r.col.run(); } down = false; }
				list = [row(A, "lab-a", "Running", kind === "f" ? T0 + 90e3 : T0 + 4 * M)];
				clock += M; await r.col.run();                       // the closing tick
				const closeAt = clock;
				for (let i = 1; i <= 9; i++) {
					clock = closeAt + i * M;
					if ((kind === "e" || kind === "h") && i === 4) hostStart = T0 + 2 * M;
					if (kind === "g" && i === 4) hostStart = closeAt + 3 * M; // after the VM's own start time (T0+4m)
					if (kind === "h" && i === 6) {
						const raw = new DatabaseSync(join(dir, `r2-${kind}.db`));
						raw.prepare("INSERT INTO av_causes(at, host_start, snap) VALUES (?, NULL, ?)").run(clock - 1, "{not json");
						raw.close();
					}
					if (kind === "f" && i === 8) plans.push({ id: "p-later0001", verb: "vm_exec", status: "executing", decision: { via: "passkey" }, resolved: { vm: "lab-a", uuid: A } });
					await r.col.run();
				}
				const o = r.av.outages({ from: 0, to: clock + D });
				r.av.close();
				return o;
			};
			const oe = await late("e"), of = await late("f"), og = await late("g"), oh = await late("h");
			check("avail fix2: a host start time logged 4 min after the closing tick still reads host restarted",
				oe.length === 1 && oe[0].cause.kind === "host-restart" && oe[0].cause.cls === "unplanned", j(oe));
			check("avail fix2: a plan on the same VM starting 8 min after it came back does not re-class the outage",
				of.length === 1 && of[0].cause.cls === "unexplained" && of[0].cause.kind === "none", j(of));
			check("avail fix wave M6: a host start time logged after the close but later than the outage's end does not relabel it host restarted",
				og.length === 1 && og[0].cause.cls === "unexplained" && og[0].cause.kind === "none", j(og));
			check("avail fix wave M5: a damaged cause row after the close never replaces a good cause with the fallback",
				oh.length === 1 && oh[0].cause.kind === "host-restart" && oh[0].cause.cls === "unplanned", j(oh));
			// A re-class by the owner is never overwritten by the re-attribution.
			{
				clock = T0;
				let hostStart: number | null = T0 - 10 * D, down = false;
				let list = [row(A, "lab-a", "Running", T0 - D)];
				const r = rig(join(dir, "r1-mark.db"), { xo: () => { if (down) throw new Error("XO down"); return list; }, hostStart: () => hostStart });
				await r.col.run(); clock += M; await r.col.run();
				down = true; clock += M; await r.col.run(); down = false;
				list = [row(A, "lab-a", "Running", T0 + 2 * M)];
				clock += M; await r.col.run();
				const id = r.av.outages({ from: 0, to: clock + D })[0].id;
				r.av.mark(id, "planned", "owner says so", clock);
				hostStart = T0 + M; clock += M; await r.col.run();
				const o = r.av.outages({ from: 0, to: clock + D })[0];
				check("avail fix1: re-attribution leaves an owner-marked outage's cause and mark alone", o.mark?.cls === "planned" && o.cause.kind === "none", j(o));
				r.av.close();
			}
		}
		{
			// Fix round 1, item 4: a collector run held up 150 s by a slow XO does not stop the heartbeat.
			clock = T0;
			let release: () => void = () => {};
			let slow = false;
			const list = [row(A, "lab-a", "Running", T0 - D)];
			// A list source that, once `slow` is set, waits for `release` (XO answering after 150 s).
			const av = openAvailability(join(dir, "slow3.db"), { now: () => clock });
			const step = W.createAvailabilityStep({ av, metrics: null, log: () => {}, marksFile: marksNone, plans: () => [], lock: () => null, patchHeld: () => false, hw: () => ({ a1: null, a2: null }), hostStart: () => null, inventory: () => [] });
			const col = createVmCollector({ metrics: noMetrics, now: () => clock, log: () => {},
				vms: async () => { if (slow) await new Promise<void>((res) => { release = res; }); return list; },
				stats: async () => { throw new Error("none"); }, patchHeld: () => false,
				beat: (at, held) => step.beat(at, held), availability: (l, at) => step.availability(l, at) });
			await col.run();
			slow = true;
			clock += M; const p = col.run();
			const alive: (number | null)[] = [];
			for (let i = 0; i < 2; i++) { clock += M; const s = await col.run(); alive.push(s.skipped ? av.lastAlive() : -1); }
			clock += 30e3; release(); await p;
			slow = false;
			clock += 30e3; await col.run();
			const f = av.figures(A, 7, clock);
			check("avail fix1: a run held up 150 s by XO does not stop the heartbeat (no not-watched time)",
				alive[0] === T0 + 2 * M && alive[1] === T0 + 3 * M && av.lastAlive() === T0 + 4 * M && f.notWatchedMs === 0, j([alive, f]));
			av.close();
		}
		{
			// Fix round 1, item 3: an Arc read that failed ("unknown") is not recorded and opens no gap: Connected, unknown, Connected.
			clock = T0;
			let inv = [{ uuid: A, status: "ok", collected_at: new Date(T0 - 3 * H).toISOString(), arc: "Connected" }];
			const r = rig(join(dir, "arcu.db"), { xo: () => [row(A, "lab-a", "Running", 1)], inv: () => inv });
			await r.col.run();
			inv = [{ uuid: A, status: "ok", collected_at: new Date(T0 - 2 * H).toISOString(), arc: "unknown" }]; clock += M; await r.col.run();
			inv = [{ uuid: A, status: "ok", collected_at: new Date(T0 - H).toISOString(), arc: "Connected" }]; clock += M; await r.col.run();
			const reads = r.av.arcReads(0, T0 + D);
			const rowsU = W.arcGapRows([...reads, { uuid: A, at: T0 - 2 * H, status: "unknown" }], [], T0 - 4 * H, T0, T0, (u) => u);
			check("avail fix1: Connected, unknown, Connected gives no Arc gap (unknown is not recorded, nor counted)",
				reads.length === 2 && reads.every((x) => x.status === "Connected") && rowsU.length === 0, j([reads, rowsU]));
			r.av.close();
		}
		{
			// Arc reads from the inventory: only real ("ok") reads, one per VM per collection, also after a restart.
			clock = T0;
			const inv = [{ uuid: A, status: "ok", collected_at: new Date(T0 - H).toISOString(), arc: "Connected" },
				{ uuid: B, status: "unreachable", collected_at: new Date(T0 - H).toISOString(), arc: "unknown" }];
			const file = join(dir, "arc.db");
			let r = rig(file, { xo: () => [row(A, "lab-a", "Running", 1)], inv: () => inv });
			await r.col.run(); clock += M; await r.col.run();
			r.av.close();
			r = rig(file, { xo: () => [row(A, "lab-a", "Running", 1)], inv: () => inv });
			await r.col.run();
			const reads = r.av.arcReads(0, T0 + D);
			check("avail wire: Arc reads are recorded once per VM per collection, only from real reads", reads.length === 1 && reads[0].uuid === A && reads[0].status === "Connected", j(reads));
			r.av.close();
		}
		{
			// Backfill helpers (fix wave I1). Raw 60 s samples: a gap is a step over RAW_GAP_MS (three missed samples), from the last
			// sample before it to the first after; rollup points (or a mix): two whole empty 5-minute buckets. A broker-down overlap
			// keeps the gap with its not-watched time when the rest is still a gap; a hole that is all broker downtime is dropped.
			{
				const R = (at: number) => ({ at, raw: true }), F = (at: number) => ({ at, raw: false });
				const base = Date.UTC(2026, 11, 1, 0, 0, 0);
				const raw: { at: number; raw: boolean }[] = [];
				// 7-minute hole at +60 (a reboot); 3-minute hole at +120 (two missed samples: no gap); 20-minute hole at +180 of which
				// 18 min the broker was down (dropped); 15-minute hole at +240 of which 5 min the broker was down (kept, 5 min not watched).
				for (let t = base; t < base + 5 * H; t += M) {
					const k = (t - base) / M;
					if ((k > 60 && k < 67) || (k > 120 && k < 123) || (k > 180 && k < 200) || (k > 240 && k < 255)) continue;
					raw.push(R(t));
				}
				const down = [{ from: base + 181 * M, to: base + 199 * M }, { from: base + 241 * M, to: base + 246 * M }];
				const g = W.backfillGaps(raw, down);
				const rollup = [F(base), F(base + 5 * M), F(base + 20 * M), F(base + 25 * M), F(base + 35 * M)];
				const gr = W.backfillGaps(rollup, []);
				check("avail backfill: raw gaps of three or more missed samples are found exactly; a hole that is all broker downtime is dropped; a partly down one keeps its not-watched time",
					g.length === 2 && g[0].from === base + 60 * M && g[0].to === base + 67 * M && g[0].notWatchedMs === 0
					&& g[1].from === base + 240 * M && g[1].to === base + 255 * M && g[1].notWatchedMs === 5 * M, j(g));
				check("avail backfill: in the rollup tier a gap needs two whole empty buckets (one is not enough)",
					gr.length === 1 && gr[0].from === base + 10 * M && gr[0].to === base + 20 * M, j(gr));
				// Broker-down spans: only from start markers (back to the last sample of any series before each); a hole in the
				// samples with no start marker after it (the host in POST: the iLO answers nothing) is NOT broker downtime.
				const pts = [0, 30e3, 60e3, 90e3, 90e3 + 4 * M, 90e3 + 5 * M, 20 * M, 21 * M];
				const dn = W.brokerDownIntervals(pts, [-5e3, 20 * M - 10e3]);
				check("avail backfill: broker-down spans come from its start markers only, not from a sample hole",
					dn.length === 2 && dn[0].from === -Infinity && dn[0].to === -5e3 && dn[1].from === 90e3 + 5 * M && dn[1].to === 20 * M - 10e3
					&& !dn.some((x) => x.from === 90e3), j(dn));
				const al = W.aliveSpans([{ from: -Infinity, to: 0 }, { from: 10 * M, to: 12 * M }], 0, 30 * M);
				check("avail backfill: the running stretches are the complement of the down spans",
					al.length === 2 && al[0].from === 0 && al[0].to === 10 * M && al[1].from === 12 * M && al[1].to === 30 * M, j(al));
			}
			// End to end on a scratch metrics store (raw tier): hw.inlet every 30 s and two VMs every 60 s.
			//  - the host in POST: hw.inlet silent 10 min at +2 h, the VMs' samples too (a host reboot): one outage per VM, the boot
			//    marker inside gives "host restarted" (before the fix a hw.* hole read as broker downtime and dropped the gap);
			//  - lab-a down 20 min at +4 h with a host_maintenance plan finishing 12 min after it came back: planned (host-wide plan,
			//    within HOST_PLAN_SLACK_MS);
			//  - the broker down 20 min at +8 h (no sample of any series, then a "broker started" marker): lab-a's hole is all broker
			//    downtime (no outage); lab-b, which was also down 5 min either side, gets one outage with the 20 min not watched.
			// Each VM's first sample is kept for figures; the done version is set; a second run writes nothing.
			const phases = [0, 17e3, 61e3, 150e3, 299e3];
			const results: string[] = [];
			for (const ph of phases) {
			const now = Date.UTC(2026, 11, 12, 10, 0, 0) + ph;
			const mfile = join(dir, `bf-${ph}.db`);
			const ms = openMetrics(mfile, { now: () => now });
			const samples: { series: string; at: number; value: number }[] = [];
			const t0 = now - 20 * H;
			const post = (t: number) => t >= t0 + 2 * H && t < t0 + 2 * H + 10 * M;
			const brokerDown = (t: number) => t >= t0 + 8 * H && t < t0 + 8 * H + 20 * M;
			for (let t = t0; t < now - 10 * M; t += 30e3) if (!post(t) && !brokerDown(t)) samples.push({ series: "hw.inlet", at: t, value: 20 });
			for (let t = t0; t < now - 10 * M; t += M) {
				if (post(t) || brokerDown(t)) continue;
				if (!(t >= t0 + 4 * H && t < t0 + 4 * H + 20 * M)) samples.push({ series: `vm.${A}.cpu`, at: t, value: 5 });
				if (!(t >= t0 + 8 * H - 5 * M && t < t0 + 8 * H + 25 * M)) samples.push({ series: `vm.${B}.cpu`, at: t, value: 5 });
			}
			ms.add(samples);
			ms.mark({ at: t0 - 30e3, kind: "broker", label: "broker started" });
			ms.mark({ at: t0 + 2 * H + 8 * M, kind: "boot", label: "host booted" });
			ms.mark({ at: t0 + 4 * H + 32 * M, kind: "plan", label: "host_maintenance done" });
			ms.mark({ at: t0 + 8 * H + 20 * M, kind: "broker", label: "broker started" });
			clock = now;
			const av = openAvailability(mfile, { now: () => now, log: (m) => logs.push(m) });
			const bl: string[] = [];
			const step = W.createAvailabilityStep({ av, metrics: ms, log: (m) => bl.push(m), marksFile: marksNone, plans: () => [], lock: () => null, patchHeld: () => false,
				hw: () => ({ a1: null, a2: null }), hostStart: () => null, inventory: () => [] });
			step.beat(now, false); step.beat(now + M, false);
			const bo = av.outages({ from: 0, to: now + D }).sort((x, y) => x.start - y.start || x.uuid.localeCompare(y.uuid));
			const oa = bo.filter((o) => o.uuid === A), ob = bo.filter((o) => o.uuid === B);
			const fa = av.figures(A, 7, now + M);
			const okRun = bo.length === 4 && bo.every((o) => o.source === "backfill" && o.end !== null)
				&& oa.length === 2 && ob.length === 2
				&& oa[0].cause.kind === "host-restart" && ob[0].cause.kind === "host-restart" && oa[0].start === t0 + 2 * H - M && oa[0].end === t0 + 2 * H + 10 * M
				&& oa[1].cause.cls === "planned" && oa[1].cause.kind === "plan" && oa[1].start === t0 + 4 * H - M && oa[1].end === t0 + 4 * H + 20 * M
				&& ob[1].start === t0 + 8 * H - 6 * M && ob[1].end === t0 + 8 * H + 25 * M && ob[1].notWatchedMs > 19 * M && ob[1].notWatchedMs < 22 * M
				// figures start at lab-a's first sample (t0), and its broker-down 20 min count as not watched, not up
				&& fa.notWatchedMs > 19 * M && fa.notWatchedMs < 22 * M && fa.upPct !== null
				&& Math.abs(fa.upPct - 100 * (1 - (11 * M + 21 * M) / (now + M - t0 - fa.notWatchedMs))) < 1e-6
				&& av.backfillDone() && bl.filter((l) => /backfill done: 4 outage/.test(l)).length === 1;
			if (!okRun) results.push(`phase ${ph}: ${j([bo.map((o) => [o.uuid.slice(0, 2), o.start - t0, o.end! - t0, o.notWatchedMs, o.cause.kind]), fa, bl])}`);
			av.close(); ms.close();
			}
			check("avail backfill: from the metrics store once: a host reboot in POST, a host-wide plan and a broker restart read right (five bucket phases)",
				results.length === 0, results.join(" | ").slice(0, 900));
		}
	} catch (e) {
		check("avail wire: self-test ran without throwing", false, String((e as Error)?.stack ?? e).slice(0, 300));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	// Helper shared with the store tests above (same shape).
	function vm(uuid: string, power: string, startTime: number | null, tags: string[] = []): VmObs { return { uuid, power, startTime, tags }; }
}
