// causes-selftest.ts: causes.ts on fixtures (pure; no I/O). Called from broker.ts --selftest through its check().
import { attribute, planVms, sameSnapshot, snapshotAt, type CauseChange, type Snapshot } from "./causes.ts";

export async function causesSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "bbbbbbbb-0000-4000-8000-000000000002";
	const snap = (o: Partial<Snapshot> = {}): Snapshot => ({ plans: [], lock: null, patch: false, contained: [], a1: null, a2: null, hostStart: null, ...o });
	const log = (...s: Partial<Snapshot>[]): CauseChange[] => s.map((o, i) => ({ at: 100 + i, snap: snap(o) }));
	const at = (l: CauseChange[], u = A, from = 100, to = 200) => attribute(u, from, to, l);

	{
		const c = at(log({ plans: [{ id: "p-host", verb: "host_maintenance", via: "passkey", vms: "host" }, { id: "p-auto", verb: "rb_reboot", via: "autopilot", vms: [A] }] }));
		check("causes: an autopilot rb_reboot on the VM wins over a host-wide plan", c.cls === "unplanned" && c.kind === "autopilot" && c.ref === "p-auto", JSON.stringify(c));
	}
	{
		const c = at(log({ plans: [{ id: "p-test0000001", verb: "host_maintenance", via: "passkey", vms: "host" }] }), B);
		check("causes: a host_maintenance plan covers every VM", c.cls === "planned" && c.kind === "plan" && c.ref === "p-test0000001", JSON.stringify(c));
	}
	{
		const m = snap({ lock: { holder: "h", kind: "maintenance", what: "firmware", vms: "none" } });
		const v = snap({ lock: { holder: "h", kind: "ops", what: "work on a", vms: [A] } });
		const l1 = at([{ at: 100, snap: m }], B), l2 = at([{ at: 100, snap: v }], A), l3 = at([{ at: 100, snap: v }], B);
		check("causes: a maintenance lock with no VMs is host-wide; a --vm lock covers only its VM",
			l1.kind === "lock" && l1.cls === "planned" && l2.kind === "lock" && l3.cls === "unexplained", JSON.stringify([l1, l2, l3]));
	}
	{
		const p = at(log({ patch: true })), g = at(log({ contained: [A] })), a1 = at(log({ a1: { at: "t", vms: [A] } })), a2 = at(log({ a2: { at: "t", vms: [A] } }));
		check("causes: patch run, guard, A1 and A2 classes",
			p.cls === "planned" && p.kind === "patch" && g.cls === "unplanned" && g.kind === "guard" && a1.kind === "a1" && a1.cls === "unplanned" && a2.kind === "a2" && a2.cls === "unplanned",
			JSON.stringify([p, g, a1, a2]));
	}
	{
		const l = [{ at: 50, snap: snap({ hostStart: 1000 }) }, { at: 150, snap: snap({ hostStart: 2000 }) }];
		const inside = attribute(A, 100, 200, l), outside = attribute(A, 160, 200, l);
		check("causes: a host start time that changes inside the span is host-restart; outside it is not",
			inside.kind === "host-restart" && inside.cls === "unplanned" && outside.cls === "unexplained", JSON.stringify([inside, outside]));
	}
	{
		const h = (n: number, v: number | null): CauseChange => ({ at: n, snap: snap({ hostStart: v }) });
		const gap = attribute(A, 100, 200, [h(50, 1000), h(90, null), h(150, 1000)]);
		const first = attribute(A, 100, 200, [h(150, 1000)]);
		const real = attribute(A, 100, 200, [h(50, 1000), h(90, null), h(150, 2000)]);
		check("causes: a null gap then the same start time is not host-restart", gap.cls === "unexplained", JSON.stringify(gap));
		check("causes: a first-ever start time reading inside the span is not host-restart", first.cls === "unexplained", JSON.stringify(first));
		check("causes: a real change 1000 to 2000 after a null gap is host-restart", real.kind === "host-restart" && real.cls === "unplanned", JSON.stringify(real));
	}
	{
		const c = at([]), c2 = at(log({}));
		check('causes: nothing in force is unexplained with text "halted outside any plan or lock"',
			c.cls === "unexplained" && c.kind === "none" && c.text === "halted outside any plan or lock" && c2.text === c.text, JSON.stringify(c));
	}
	{
		const l: CauseChange[] = [{ at: 50, snap: snap() }, { at: 300, snap: snap({ plans: [{ id: "p-late", verb: "vm_reboot", via: "passkey", vms: [A] }] }) }];
		const c = attribute(A, 100, 400, l), early = attribute(A, 100, 250, l);
		check("causes: a change logged after the span opened still counts (re-check at close)", c.cls === "planned" && c.ref === "p-late" && early.cls === "unexplained", JSON.stringify(c));
	}
	{
		const map = (n: string) => ({ "lab-a": A, "lab-b": B }[n]);
		const one = planVms({ id: "p1", verb: "vm_reboot", via: "passkey", status: "executing", resolved: { uuid: A.toUpperCase(), vm: "lab-a" } }, map);
		const named = planVms({ id: "p2", verb: "vm_stop", via: "passkey", status: "executing", resolved: { vm: "lab-b" } }, map);
		const del = planVms({ id: "p3", verb: "vm_delegate", via: "passkey", status: "executing", resolved: { vms: [{ name: "lab-a", uuid: A }, "lab-b", "unknown"] } }, map);
		const build = planVms({ id: "p4", verb: "vm_build", via: "passkey", status: "executing", resolved: { uuid: A } }, map);
		const fw = planVms({ id: "p5", verb: "host_firmware", via: "passkey", status: "executing", resolved: {} }, map);
		check("causes: planVms per verb", JSON.stringify(one) === JSON.stringify([A]) && JSON.stringify(named) === JSON.stringify([B]) && JSON.stringify(del) === JSON.stringify([A, B])
			&& JSON.stringify(build) === "[]" && fw === "host", JSON.stringify([one, named, del, build, fw]));
	}
	{
		const a = snap({ contained: [A, B], plans: [{ id: "x", verb: "v", via: "passkey", vms: [A, B] }, { id: "y", verb: "v", via: "policy", vms: "host" }] });
		const b = snap({ contained: [B, A], plans: [{ id: "y", verb: "v", via: "policy", vms: "host" }, { id: "x", verb: "v", via: "passkey", vms: [B, A] }] });
		const c = snap({ contained: [A] });
		check("causes: sameSnapshot ignores order of uuids in lists", sameSnapshot(a, b) && !sameSnapshot(a, c) && !sameSnapshot(null, a) && snapshotAt([], 5) === null);
	}
}
