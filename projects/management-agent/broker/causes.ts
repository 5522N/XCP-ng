// causes.ts: why was a VM down? Pure helpers for the availability history (roadmap 2.5/2.6).
// The broker logs a CauseChange whenever the "reasons a VM may legitimately be down" (executing plans, the ops lock,
// a patch run, guard containment, an open A1/A2 record, the host's start time) change. When an outage closes,
// attribute() looks at every snapshot in force during the outage and names the cause. A cause that appears only
// after the outage opened (a plan approved a moment later) still counts, because the check runs at close.
// Pure on purpose: no I/O, no clock, no imports. Callers pass the log (sorted by `at`, ascending) in.

export type CauseClass = "planned" | "unplanned" | "unexplained";
export type Cause = { cls: CauseClass; kind: "autopilot" | "plan" | "lock" | "patch" | "guard" | "a1" | "a2" | "host-restart" | "none"; ref: string; text: string };
export type PlanLite = { id: string; verb: string; via: string; status: string; resolved: any };
export type Snapshot = {
	plans: { id: string; verb: string; via: string; vms: string[] | "host" }[]; // executing only; vms = uuids
	lock: { holder: string; kind: string; what: string; vms: string[] | "host" | "none" } | null;
	patch: boolean; contained: string[]; // uuids
	a1: { at: string; vms: string[] } | null; a2: { at: string; vms: string[] } | null;
	hostStart: number | null; // epoch ms
};
export type CauseChange = { at: number; snap: Snapshot };

// Verbs that name no VM that exists yet (or none at all): they never explain an outage of an existing VM.
const NO_VM_VERBS = new Set(["vm_build", "vm_build_iso", "sandbox_create"]);
// Verbs that act on the whole host: every VM may be down because of them. Exported for the backfill (availability.ts),
// which can match a plan marker ("<verb> <status>", no VM named) to an outage only through a host-wide verb.
// Roadmap 2.2: host_bios (its experiment and back-out reboot the host: a guest outage during one is planned).
export const HOST_VERBS = new Set(["host_maintenance", "host_firmware", "host_guests_up", "host_bios"]);

/** One line, at most 120 characters, control characters replaced (guest-influenced words never reach here, but plan
 *  and lock text is free text). */
function clean(s: unknown): string {
	return String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 120);
}

/** The VMs a plan acts on, as lower-case uuids, or "host" for a host-wide plan. `nameToUuid` maps a VM name; a name it
 *  cannot map is dropped. Verbs that name no existing VM give []. */
export function planVms(p: PlanLite, nameToUuid: (n: string) => string | undefined): string[] | "host" {
	if (HOST_VERBS.has(p.verb)) return "host";
	if (NO_VM_VERBS.has(p.verb)) return [];
	const r = (p.resolved ?? {}) as any;
	const out: string[] = [];
	const add = (u: unknown) => { if (typeof u === "string" && u && !out.includes(u.toLowerCase())) out.push(u.toLowerCase()); };
	if (p.verb === "vm_delegate") {
		// resolved.vms holds {name, uuid} objects (plans.ts); bare names are mapped, for robustness.
		for (const v of Array.isArray(r.vms) ? r.vms : []) {
			if (v && typeof v === "object") add(v.uuid ?? (typeof v.name === "string" ? nameToUuid(v.name) : undefined));
			else if (typeof v === "string") add(nameToUuid(v));
		}
		return out;
	}
	if (typeof r.uuid === "string" && r.uuid) add(r.uuid);
	else if (typeof r.vm === "string" && r.vm) add(nameToUuid(r.vm));
	return out;
}

const sortedKey = (l: string[] | "host" | "none") => (typeof l === "string" ? l : [...l].map((x) => x.toLowerCase()).sort().join(","));

/** True when two snapshots say the same thing (order of uuids in lists does not matter). null never equals a snapshot. */
export function sameSnapshot(a: Snapshot | null, b: Snapshot): boolean {
	if (!a) return false;
	const plans = (s: Snapshot) => s.plans.map((p) => `${p.id}|${p.verb}|${p.via}|${sortedKey(p.vms)}`).sort().join(";");
	const rec = (r: Snapshot["a1"]) => (r ? `${r.at}|${sortedKey(r.vms)}` : "-");
	return plans(a) === plans(b)
		&& (a.lock ? `${a.lock.holder}|${a.lock.kind}|${a.lock.what}|${sortedKey(a.lock.vms)}` : "-") === (b.lock ? `${b.lock.holder}|${b.lock.kind}|${b.lock.what}|${sortedKey(b.lock.vms)}` : "-")
		&& a.patch === b.patch
		&& sortedKey(a.contained) === sortedKey(b.contained)
		&& rec(a.a1) === rec(b.a1) && rec(a.a2) === rec(b.a2)
		&& a.hostStart === b.hostStart;
}

/** The snapshot in force at `at`: the last change at or before it, or null when there is none. `log` is sorted ascending. */
export function snapshotAt(log: CauseChange[], at: number): Snapshot | null {
	let found: Snapshot | null = null;
	for (const c of log) { if (c.at <= at) found = c.snap; else break; }
	return found;
}

/** Why was `uuid` down during [from, to]? Looks at the snapshot in force at `from` and every change inside (from, to],
 *  and applies the order: autopilot plan, other plan, lock, patch run, guard, A1/A2, host restart, else unexplained. */
export function attribute(uuid: string, from: number, to: number, log: CauseChange[]): Cause {
	const id = uuid.toLowerCase();
	const snaps: Snapshot[] = [];
	const start = snapshotAt(log, from);
	if (start) snaps.push(start);
	for (const c of log) if (c.at > from && c.at <= to) snaps.push(c.snap);
	const covers = (v: string[] | "host" | "none") => v === "host" || (Array.isArray(v) && v.map((x) => x.toLowerCase()).includes(id));

	// 1. An autopilot plan on this very VM (rb_start / rb_reboot): the host acted by itself, so it is unplanned.
	for (const s of snaps) for (const p of s.plans) {
		if (p.via === "autopilot" && Array.isArray(p.vms) && covers(p.vms)) return { cls: "unplanned", kind: "autopilot", ref: p.id, text: clean(`autopilot ${p.verb} on this VM`) };
	}
	// 2. Any other executing plan that names the VM or the whole host.
	for (const s of snaps) for (const p of s.plans) {
		if (p.via !== "autopilot" && covers(p.vms)) return { cls: "planned", kind: "plan", ref: p.id, text: clean(`plan ${p.verb} (${p.id})`) };
	}
	// 3. The ops lock: names the VM, or is a maintenance lock that names no VMs (host-wide).
	for (const s of snaps) {
		const l = s.lock;
		if (!l) continue;
		const hostWide = l.kind === "maintenance" && (l.vms === "none" || l.vms === "host" || (Array.isArray(l.vms) && l.vms.length === 0));
		if (hostWide || (l.vms !== "none" && covers(l.vms))) return { cls: "planned", kind: "lock", ref: clean(l.holder), text: clean(`lock: ${l.what}`) };
	}
	// 4. A patch run (patching reboots guests).
	if (snaps.some((s) => s.patch)) return { cls: "planned", kind: "patch", ref: "patch", text: "monthly patch run" };
	// 5. Contained by the guard.
	if (snaps.some((s) => s.contained.map((x) => x.toLowerCase()).includes(id))) return { cls: "unplanned", kind: "guard", ref: id, text: "paused by the guard (containment)" };
	// 6. Hardware monitor recoveries that list the VM.
	for (const s of snaps) if (s.a1 && s.a1.vms.map((x) => x.toLowerCase()).includes(id)) return { cls: "unplanned", kind: "a1", ref: clean(s.a1.at), text: "overheat shutdown (A1)" };
	for (const s of snaps) if (s.a2 && s.a2.vms.map((x) => x.toLowerCase()).includes(id)) return { cls: "unplanned", kind: "a2", ref: clean(s.a2.at), text: "hung-host recovery (A2)" };
	// 7. The host's start time changed inside the span (an unplanned host restart). Compare non-null values only:
	//    `prev` is the last NON-NULL start time at or before `from` (a null reading in between, a failed read or a broker
	//    restart, must not hide it). With no earlier known value at all, a first reading proves nothing and is not a restart.
	let prev: number | null = null;
	for (const c of log) { if (c.at > from) break; if (c.snap.hostStart !== null) prev = c.snap.hostStart; }
	for (const c of log) {
		if (c.at <= from || c.at > to || c.snap.hostStart === null) continue;
		if (prev !== null && c.snap.hostStart !== prev) return { cls: "unplanned", kind: "host-restart", ref: String(c.snap.hostStart), text: "the host restarted" };
		prev = c.snap.hostStart;
	}
	return { cls: "unexplained", kind: "none", ref: "", text: "halted outside any plan or lock" };
}
