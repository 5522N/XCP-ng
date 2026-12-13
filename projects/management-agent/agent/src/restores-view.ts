// restores-view.ts: the agent's ONE reading of the broker's GET /v1/restores (roadmap 2.7, restore proofs, Task 4; spec
// docs/superpowers/specs/2026-12-13-restore-proof-design.md, Goals and Ambitions 1-4). PURE: no clock (callers pass `now`),
// no I/O, no model; importing it starts nothing.
//
// Who reads it: the `restores` duty (duties.ts), the digest's wiring (digest-wire.ts, then digest.ts / digest-extra.ts),
// the MCP tool agent_restores (mcp.ts) and `cli.ts restores`. Each takes restoresFacts()'s output, never the raw answer.
//
// The broker's shape (broker/restores.ts view(), Task 3): { policy, next: { vm, due_at, reason }, vms: [{ vm, uuid,
// last_ok_at, last_run: { at, outcome, step?, plan, reason? }, rpo_s, rto_s, age_days, runs: [last 12: { at, plan, outcome,
// step, approval, rpo_s, import_s, boot_s, shutdown_s, rto_s, throughput_gib_min, screenshot, chain }] }], leftovers: [{ uuid,
// name, since, power_state, contained, source, source_uuid, recorded }], proof_max_age_days, error? }.
//
// Text safety (AGENTS.md rule 4): the mapping is FIELD BY FIELD into fixed shapes. Numbers must be finite and >= 0, times
// must parse (re-written as ISO), states are fixed words, ids and uuids must match their pattern. Free text is never copied:
// last_run.reason and next.reason (a job's RESTORE_FAILED reason, a skip reason that may quote an error) are dropped; the
// next test's state is read from next.reason only by exact patterns of the broker's own fixed sentences, into a fixed word.
// The boot screenshot is a PNG on the Mac that nothing parses (R5): only WHETHER a run kept one is passed on.
// A VM's name is kept only when it is of the broker's source-name shape (letters, digits, space, ".", "_", "-"; 1 to 64),
// else the VM is labelled by its uuid, so an odd name is still counted, never dropped.

/** The proof's age limit in days (spec success measure; the broker sends its own as proof_max_age_days). */
export const PROOF_MAX_AGE_DAYS = 35;
/** The unusual rule (ambition 4): the latest RTO above this multiple of the VM's own median, with at least UNUSUAL_MIN_RUNS
 *  measured runs in all (the latest included). */
export const UNUSUAL_FACTOR = 2, UNUSUAL_MIN_RUNS = 3;

export type Outcome = "ok" | "failed" | "interrupted";
export type RestoreRun = {
	at: string; plan: string | null; outcome: Outcome; step: string | null; approval: "owner" | "policy" | null;
	rpo_s: number | null; import_s: number | null; boot_s: number | null; shutdown_s: number | null; rto_s: number | null; throughput_gib_min: number | null;
	/** true when the job kept a boot screenshot on the Mac (its file is never read or served by the agent) */
	screenshot: boolean;
	chain: { points: number | null; newest_age_s: number | null; gaps_7d: number | null } | null;
};
export type RestoreVm = {
	/** the VM's name, or its uuid when the name is not of the safe shape */ vm: string; uuid: string;
	last_ok_at: string | null; age_days: number | null; rpo_s: number | null; rto_s: number | null;
	last_run: { at: string; outcome: Outcome; step: string | null; plan: string | null } | null;
	/** oldest first, at most 12 (as the broker sends them) */ runs: RestoreRun[];
	/** Ruling P (final review I4): the newest rotation slot this VM was refused at (newer than its last run), as a fixed code;
	 *  the broker's reason text never crosses. null when none. */
	skip: RestoreSkip | null;
};
/** Ruling P: why a VM's slot was skipped (broker restores.ts SKIP_CODES); the rotation moved to the next VM that week. */
export type SkipCode = "denied" | "expired" | "backup-window" | "lock" | "host-cycle" | "backup-running" | "restore-busy" | "kept-copy" | "contained"
	| "no-backup" | "storage" | "facts" | "name" | "not-found" | "all-refused" | "other";
export type RestoreSkip = { at: string; week: string | null; code: SkipCode; plan: string | null };
/** Ruling P: each skip code in fixed words (the only text a skip carries to the duty, the digest and MCP). */
export const SKIP_TEXT: Record<SkipCode, string> = {
	denied: "its card was denied", expired: "its card was not answered in time", "backup-window": "the nightly backup window", lock: "the operation lock was held",
	"host-cycle": "a host cycle was running or queued", "backup-running": "an XO backup was running or its state unreadable", "restore-busy": "another restore was running",
	"kept-copy": "a restore copy of it is still kept", contained: "it is contained", "no-backup": "XO lists no backup of it", storage: "not enough storage (R7)",
	facts: "its backup or storage figures could not be read", name: "its name is not one a restore test accepts", "not-found": "it was not found as approved",
	"all-refused": "every VM was refused this week", other: "another refusal",
};
export type RestoreLeftover = { uuid: string; source: string | null; since: string | null; power_state: string | null; contained: boolean; recorded: boolean };
/** next.state: card = a rotation plan is in hand (plan_status pending, approved or executing); scheduled = the next slot;
 *  skipped = today's slot was skipped, the next try is due_at; none = no long-lived VM can be proven now (or unknown). */
/** off (fix round 1, ruling L): the broker's RESTORE_OFF=1 switch is on: no rotation runs, so there is no next test. */
export type RestoreNext = { vm: string | null; due_at: string | null; state: "card" | "scheduled" | "skipped" | "none" | "off"; plan: string | null; plan_status: "pending" | "approved" | "executing" | null };
export type RestoresFacts = {
	policy: "auto" | "owner"; next: RestoreNext; vms: RestoreVm[]; leftovers: RestoreLeftover[]; max_age_days: number;
	/** ruling L: restore tests switched off in the broker (RESTORE_OFF=1); the ledger is still served */ off: boolean;
	/** the broker could not read the VM list: vms and leftovers are empty because UNKNOWN, not because there are none */ error: boolean;
};

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
const iso = (x: unknown): string | null => (typeof x === "string" && x.length <= 40 && Number.isFinite(Date.parse(x)) ? new Date(Date.parse(x)).toISOString() : null);
const pick = (x: unknown, re: RegExp): string | null => (typeof x === "string" && re.test(x) ? x : null);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PLAN_RE = /^p-[a-z0-9]{6,40}$/;
const STEP_RE = /^[a-z]{1,20}$/;
/** The broker's source-name shape (restores.ts SOURCE_NAME_RE), first character not a space. */
const NAME_RE = /^[A-Za-z0-9._-][A-Za-z0-9 ._-]{0,63}$/;
const outcomeOf = (x: unknown): Outcome | null => (x === "ok" || x === "failed" || x === "interrupted" ? x : null);
const skipOf = (x: unknown): RestoreSkip | null => {
	if (!isObj(x)) return null;
	const at = iso(x.at), code = typeof x.code === "string" && Object.hasOwn(SKIP_TEXT, x.code) ? (x.code as SkipCode) : null;
	return at && code ? { at, week: pick(x.week, /^\d{4}-\d{2}-\d{2}$/), code, plan: pick(x.plan, PLAN_RE) } : null;
};
/** A VM's label: its name when safe (trailing spaces trimmed), else its uuid. */
export const vmLabel = (name: unknown, uuid: string): string => { const n = typeof name === "string" ? name.trim() : ""; return NAME_RE.test(n) ? n : uuid; };

/** The broker's 200 answer when it has no restore proofs to give (no restores object, or its VM list unreadable): neutral
 *  words for every reader (review M3). */
export const UNAVAILABLE = "the broker could not give the restore proofs now";
const STATES = new Set(["card", "scheduled", "skipped", "none"]);
const PLAN_STATUS = new Set(["pending", "approved", "executing"]);
/** The next test's state. Review M1: the broker's structured fields (state, plan, plan_status) when it sends them; an older
 *  broker's fixed sentences otherwise ("plan <id> waits for the owner's Touch ID", "plan <id> is <status>", "skipped today (");
 *  anything else with a VM is "scheduled", no VM is "none". Ruling L: while off there is no next test (state off). */
function nextOf(n: unknown, off: boolean): RestoreNext {
	if (off) return { vm: null, due_at: null, state: "off", plan: null, plan_status: null };
	if (!isObj(n)) return { vm: null, due_at: null, state: "none", plan: null, plan_status: null };
	const reason = typeof n.reason === "string" ? n.reason : "";
	const vm = typeof n.vm === "string" && n.vm ? vmLabel(n.vm, "an unnamed VM") : null;
	const due = iso(n.due_at);
	if (typeof n.state === "string" && STATES.has(n.state)) {
		const plan = n.state === "card" ? pick(n.plan, PLAN_RE) : null, ps = n.state === "card" && PLAN_STATUS.has(n.plan_status) ? n.plan_status : null;
		if (n.state === "card" && plan && ps) return { vm, due_at: due, state: "card", plan, plan_status: ps };
		if (n.state === "skipped" || n.state === "scheduled") return vm ? { vm, due_at: due, state: n.state, plan: null, plan_status: null } : { vm: null, due_at: due, state: "none", plan: null, plan_status: null };
		return { vm: null, due_at: due, state: "none", plan: null, plan_status: null };
	}
	let m = /^plan (p-[a-z0-9]{6,40}) waits for the owner's Touch ID$/.exec(reason);
	if (m) return { vm, due_at: due, state: "card", plan: m[1], plan_status: "pending" };
	m = /^plan (p-[a-z0-9]{6,40}) is (approved|executing)$/.exec(reason);
	if (m) return { vm, due_at: due, state: "card", plan: m[1], plan_status: m[2] as "approved" | "executing" };
	if (!vm) return { vm: null, due_at: due, state: "none", plan: null, plan_status: null };
	return { vm, due_at: due, state: /^skipped today \(/.test(reason) ? "skipped" : "scheduled", plan: null, plan_status: null };
}

/**
 * The broker's answer as RestoresFacts. Throws (a fixed message) when the answer is not the expected object at all; a row of
 * the wrong shape is skipped (a VM row without a uuid) or its field set to null.
 */
export function restoresFacts(raw: unknown): RestoresFacts {
	if (!isObj(raw)) throw new Error("the restores answer was malformed");
	// A string (the broker's own) or true (the console view built here, read again by the CLI).
	const error = typeof raw.error === "string" || raw.error === true;
	if (!error && (!Array.isArray(raw.vms) || !Array.isArray(raw.leftovers))) throw new Error("the restores answer was malformed");
	const vms: RestoreVm[] = [];
	for (const v of Array.isArray(raw.vms) ? raw.vms : []) {
		const uuid = isObj(v) ? pick(v.uuid, UUID_RE) : null;
		if (!uuid) continue;
		const runs: RestoreRun[] = [];
		for (const r of Array.isArray(v.runs) ? v.runs.slice(-12) : []) {
			const at = isObj(r) ? iso(r.at) : null, outcome = isObj(r) ? outcomeOf(r.outcome) : null;
			if (!at || !outcome) continue;
			const ch = isObj(r.chain) ? { points: num(r.chain.points), newest_age_s: num(r.chain.newest_age_s), gaps_7d: num(r.chain.gaps_7d) } : null;
			runs.push({ at, plan: pick(r.plan, PLAN_RE), outcome, step: pick(r.step, STEP_RE), approval: r.approval === "owner" || r.approval === "policy" ? r.approval : null,
				rpo_s: num(r.rpo_s), import_s: num(r.import_s), boot_s: num(r.boot_s), shutdown_s: num(r.shutdown_s), rto_s: num(r.rto_s), throughput_gib_min: num(r.throughput_gib_min),
				screenshot: (typeof r.screenshot === "string" && r.screenshot.length > 0) || r.screenshot === true, chain: ch });
		}
		const lr = isObj(v.last_run) ? v.last_run : null;
		const lrAt = lr ? iso(lr.at) : null, lrOut = lr ? outcomeOf(lr.outcome) : null;
		vms.push({ vm: vmLabel(v.vm, uuid), uuid, last_ok_at: iso(v.last_ok_at), age_days: num(v.age_days), rpo_s: num(v.rpo_s), rto_s: num(v.rto_s),
			last_run: lrAt && lrOut ? { at: lrAt, outcome: lrOut, step: pick(lr!.step, STEP_RE), plan: pick(lr!.plan, PLAN_RE) } : null, runs, skip: skipOf(v.skip) });
	}
	const leftovers: RestoreLeftover[] = [];
	for (const l of Array.isArray(raw.leftovers) ? raw.leftovers : []) {
		const uuid = isObj(l) ? pick(l.uuid, UUID_RE) : null;
		if (!uuid) continue;
		const su = pick(l.source_uuid, UUID_RE);
		leftovers.push({ uuid, source: typeof l.source === "string" && l.source ? vmLabel(l.source, su ?? "an unknown VM") : null, since: iso(l.since),
			power_state: pick(l.power_state, /^[A-Za-z]{1,20}$/), contained: l.contained === true, recorded: l.recorded === true });
	}
	const maxAge = num(raw.proof_max_age_days ?? raw.max_age_days);
	const off = raw.off === true;
	return { policy: raw.policy === "auto" ? "auto" : "owner", next: nextOf(raw.next, off), vms, leftovers, max_age_days: maxAge !== null && maxAge > 0 ? maxAge : PROOF_MAX_AGE_DAYS, off, error };
}

// ------------------------------------------------------------------------------------------------ the duty's findings

/** One standing problem: a fixed key per VM and condition (never a count or a date), the VM it concerns, and its text. */
export type RestoreProblem = { key: string; vm: string; text: string };
/** A local date and 24-hour time ("2026-12-16 11:00") in the process's zone (the container's TZ; the Mac's for the CLI); "?"
 *  when absent (review M4: no bare UTC anywhere a person reads it). */
export function localTime(t: string | null | undefined): string {
	const ms = typeof t === "string" ? Date.parse(t) : NaN;
	if (!Number.isFinite(ms)) return "?";
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
		.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
	return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
const day = (t: string | null) => (t ? localTime(t).slice(0, 10) : "an unknown day");
/** A proof's state by the duty's rule (shared with the console view, review M8): none, ok (at most the limit old), stale. */
export function proofState(lastOkAt: string | null, maxAgeDays: number, now: number): "ok" | "stale" | "none" {
	const ok = lastOkAt ? Date.parse(lastOkAt) : NaN;
	return !Number.isFinite(ok) ? "none" : now - ok > maxAgeDays * 86400_000 ? "stale" : "ok";
}

/**
 * The duty's findings at `now` (epoch ms): per long-lived VM, "proof:<uuid>" when its newest proof is older than the limit, or
 * when it has none AND the feature first ran (opts.graceFrom, the duty's persisted first run) more than the limit ago (ruling J:
 * no "missing" alert before the rotation could have proven it; none at all without a first-run time); "run:<uuid>:<plan>" when
 * its last run failed or was interrupted (review M2: keyed per run, so a second failure alerts anew); per leftover copy,
 * "leftover:<uuid>". While the broker's RESTORE_OFF switch is on (ruling L) there are no proof findings at all: failed runs and
 * leftovers still count.
 */
export function restoreProblems(f: RestoresFacts, now: number, opts: { graceFrom?: number } = {}): RestoreProblem[] {
	const out: RestoreProblem[] = [];
	const graceOver = typeof opts.graceFrom === "number" && now - opts.graceFrom > f.max_age_days * 86400_000;
	for (const v of f.vms) {
		const st = f.off ? "ok" : proofState(v.last_ok_at, f.max_age_days, now);
		if (st === "none" && graceOver) out.push({ key: `proof:${v.uuid}`, vm: v.vm, text: `restore proof: ${v.vm} has no restore proof yet (each long-lived VM needs one under ${f.max_age_days} days old)` });
		else if (st === "stale") out.push({ key: `proof:${v.uuid}`, vm: v.vm, text: `restore proof: ${v.vm}'s newest proof is ${Math.floor((now - Date.parse(v.last_ok_at!)) / 86400_000)} days old (${day(v.last_ok_at)}; the limit is ${f.max_age_days} days)` });
		if (v.last_run && v.last_run.outcome !== "ok")
			out.push({ key: `run:${v.uuid}:${v.last_run.plan ?? v.last_run.at}`, vm: v.vm, text: `restore proof: the last restore test of ${v.vm} ${v.last_run.outcome === "failed" ? `failed${v.last_run.step ? ` at step ${v.last_run.step}` : ""}` : "was interrupted"} (${day(v.last_run.at)}${v.last_run.plan ? `, plan ${v.last_run.plan}` : ""})` });
	}
	// The broker lists a copy only while no plan works on it (restores.ts leftoversOf skips busy copies), so a copy mid-test is
	// never reported here. What removes it depends on whether a run recorded it (R2): restore_cleanup accepts only a recorded copy.
	for (const l of f.leftovers)
		out.push({ key: `leftover:${l.uuid}`, vm: l.source ?? "host", text: `restore proof: a restore copy was left behind (${l.uuid}${l.source ? `, of ${l.source}` : ""}${l.power_state ? `, ${l.power_state.toLowerCase()}` : ""}${l.contained ? ", contained" : ""}); ${l.recorded
			? "it is never removed automatically: ask the agent for restore_cleanup of its uuid (your Touch ID approves it)"
			: "no restore run recorded it, so it may still have network interfaces and restore_cleanup refuses it: remove it by hand after a look"}` });
	return out;
}

/** Ruling P (final review I4): the VMs whose rotation slot was skipped within `withinDays` of `now` (newest skip newer than
 *  their last run), each as one finding "skip:<uuid>:<week>" in fixed words (the duty reports them as info, the digest lists
 *  them). The broker moves the rotation to the next VM for the rest of that week and tries this VM again the next week. */
export function skipFindings(f: RestoresFacts, now: number, withinDays = 7): RestoreProblem[] {
	const out: RestoreProblem[] = [];
	for (const v of f.vms) {
		const s = v.skip;
		if (!s || now - Date.parse(s.at) > withinDays * 86400_000) continue;
		out.push({ key: `skip:${v.uuid}:${s.week ?? s.at.slice(0, 10)}`, vm: v.vm, text: `restore proof: ${v.vm}'s restore test was skipped at its slot (${day(s.at)}: ${SKIP_TEXT[s.code]}); the rotation moved on to the next VM and tries ${v.vm} again next week` });
	}
	return out;
}

/** Ruling N (Ambition 3): the backup chain the latest run read, when it has a gap in the last 7 days or its newest restore point
 *  was over CHAIN_STALE_H hours old. One finding per VM ("chain:<uuid>"); watch level (the duty reports them as info). */
export const CHAIN_STALE_H = 36;
export function chainFindings(f: RestoresFacts): RestoreProblem[] {
	const out: RestoreProblem[] = [];
	for (const v of f.vms) {
		const c = [...v.runs].reverse().find((r) => r.chain)?.chain;
		if (!c) continue;
		const bits = [c.gaps_7d !== null && c.gaps_7d > 0 ? `${c.gaps_7d} gap${c.gaps_7d === 1 ? "" : "s"} in the last 7 days` : "",
			c.newest_age_s !== null && c.newest_age_s > CHAIN_STALE_H * 3600 ? `newest restore point ${Math.round(c.newest_age_s / 3600)} h old (over ${CHAIN_STALE_H} h)` : ""].filter(Boolean);
		if (bits.length) out.push({ key: `chain:${v.uuid}`, vm: v.vm, text: `restore proof: ${v.vm}'s backup chain: ${bits.join(", ")}` });
	}
	return out;
}

/**
 * The console's restores view (review M8), served by ui.ts at /api/view/restores: the facts (no reason text, no copy names, a
 * screenshot flag only) plus each VM's proof state by the duty's rule, so the browser re-implements neither the staleness rule
 * nor the next-test sentences. restoresFacts reads it again unchanged (the CLI does).
 */
export function restoresConsoleView(f: RestoresFacts, now: number) {
	return { policy: f.policy, off: f.off, error: f.error, max_age_days: f.max_age_days, next: f.next, leftovers: f.leftovers,
		vms: f.vms.map((v) => ({ ...v, proof: f.error ? "none" : proofState(v.last_ok_at, f.max_age_days, now) })) };
}

// ------------------------------------------------------------------------------------------------ figures

/** The median of a non-empty list. */
export function median(xs: number[]): number {
	const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
/** A VM's measured runs: outcome ok with an RTO, oldest first. */
const measured = (v: RestoreVm) => v.runs.filter((r) => r.outcome === "ok" && r.rto_s !== null);

/** Ambition 4's unusual rule: the VMs whose LATEST measured RTO is more than UNUSUAL_FACTOR times the median of their earlier
 *  measured runs, with at least UNUSUAL_MIN_RUNS measured runs in all. Failed, interrupted and unmeasured runs never count. */
export function rtoDepartures(f: RestoresFacts): { vm: string; uuid: string; rto_s: number; median_s: number; earlier: number }[] {
	const out: { vm: string; uuid: string; rto_s: number; median_s: number; earlier: number }[] = [];
	for (const v of f.vms) {
		const m = measured(v);
		if (m.length < UNUSUAL_MIN_RUNS) continue;
		const last = m[m.length - 1].rto_s!, med = median(m.slice(0, -1).map((r) => r.rto_s!));
		if (med > 0 && last > UNUSUAL_FACTOR * med) out.push({ vm: v.vm, uuid: v.uuid, rto_s: last, median_s: med, earlier: m.length - 1 });
	}
	return out;
}

/** Ambition 2: the whole-host restore estimate. Each long-lived VM's latest MEASURED run (import + boot, from its own import
 *  throughput) summed one after another; null when no VM has a measured run. Never extrapolated to VMs without one: `measured`
 *  of `total` says how complete it is. `throughput` is the median import throughput of those runs (GiB/min), or null. */
export function wholeHostEstimate(f: RestoresFacts): { minutes: number; measured: number; total: number; throughput: number | null } | null {
	const latest = f.vms.map((v) => measured(v).filter((r) => r.import_s !== null && r.boot_s !== null).at(-1)).filter((r): r is RestoreRun => !!r);
	if (!latest.length) return null;
	const secs = latest.reduce((a, r) => a + r.import_s! + r.boot_s!, 0);
	const tp = latest.map((r) => r.throughput_gib_min).filter((x): x is number => x !== null);
	return { minutes: Math.max(1, Math.ceil(secs / 60)), measured: latest.length, total: f.vms.length, throughput: tp.length ? median(tp) : null };
}

/** Proofs passed under the policy switch (R1, RESTORE_POLICY=auto) in [from, to): runs approved by "policy" with outcome ok. */
export function policyProofs(f: RestoresFacts, from: number, to: number): number {
	let n = 0;
	for (const v of f.vms) for (const r of v.runs) { const t = Date.parse(r.at); if (r.approval === "policy" && r.outcome === "ok" && t >= from && t < to) n++; }
	return n;
}

// ------------------------------------------------------------------------------------------------ MCP

const MCP_MAX = 8 * 1024;
/**
 * agent_restores: the facts only, as an allow-list (numbers, ISO times, fixed words, uuids and plan ids; names of the safe
 * shape). No reason text, no screenshot file name. Capped at 8 KiB as sent (pretty-printed with one space): runs are cut to
 * the last 6 and then VMs dropped from the end, with `truncated: true`. A broker that could not read its VM list says so.
 */
export function restoresMcpView(f: RestoresFacts) {
	const res: any = {
		policy: f.policy, off: f.off, proof_max_age_days: f.max_age_days, next: f.next,
		...(f.error ? { unavailable: true, note: `${UNAVAILABLE}: the VMs and leftovers are unknown` } : {}),
		vms: f.vms.map((v) => ({ ...v, runs: v.runs.map((r) => ({ ...r })) })), leftovers: f.leftovers,
	};
	const size = () => JSON.stringify(res, null, 1).length;
	if (size() > MCP_MAX) { for (const v of res.vms) v.runs = v.runs.slice(-6); res.truncated = true; }
	while (res.vms.length > 0 && size() > MCP_MAX) { res.vms = res.vms.slice(0, Math.floor(res.vms.length * 0.8)); res.truncated = true; }
	return res;
}
