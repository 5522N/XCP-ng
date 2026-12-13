// autopilot.ts: the ROUTINE FIXES that run without the owner (PLAN.md phase 8, PHASE8.md 8b). Runs in the broker.
//
// Every 60 s it looks at the host itself (dom0, and TCP probes from the Mac), decides deterministically whether one of
// six runbooks is due, checks its preconditions and limits, and runs it as a policy-approved plan (plans.ts
// createInternal: the operation lock, a job, LOG.md). The model is NOT in this loop: the routine load does not depend
// on it, and nothing it reads can trigger a fix. (The agent investigates and reports; PHASE8.md 8a.)
//   start     a keep-running VM is halted, NOT through the API (no XAPI audit line for a shutdown of it in 24 h:
//             the guest halted itself), not tagged maintenance/contained: announced, then started after a grace time
//   reboot    a keep-running VM is running but its probe port has failed for 15 min after passing before, while
//             most other probes pass (otherwise the problem is the Mac's network, not the VM)
//   service   a unit on the VM's explicit list (remediation.json) is `failed`
//   backup    an XO backup job's latest run in the last 26 h failed or was interrupted
//   snapshot  a snapshot the agent's own plans created is older than the limit (14 days): only UUIDs it recorded
//   patch     a VM failed in this month's patch run (not xo), retried once per month, in working hours
// Limits: start 3/day/VM, reboot 1/day/VM, service 3/day/unit, backup 1/day/job, patch 1/month/VM. Circuit breaker:
// 2 failures in a row of one runbook on one target stop it there until the owner resets it (autopilot-ctl.sh).
// Switch: autopilot.json in the state directory {enabled}, changed only on the Mac (autopilot-ctl.sh), never over HTTP.
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isRestoreCopy, RESTORE_TEST_TAG } from "./vmtags.ts";

export type Rb = "start" | "reboot" | "service" | "backup" | "snapshot" | "patch";
export type RemediationConfig = {
	keep_running: Record<string, { probe: number }>; services: Record<string, string[]>;
	start_grace_min: number; reboot_after_min: number; snapshot_max_age_days: number; patch_retry_hours: [number, number];
};
/** What dom0 says about one keep-running VM. */
export type KrVm = { name: string; uuid: string; power: string; tags: string[]; ip?: string; apiShutdownAt?: number; startedAt?: number };
type Ledger = { rb: Rb; target: string; at: string; plan?: string; outcome?: "done" | "failed" | "interrupted"; why: string };
type State = {
	ledger: Ledger[]; breaker: Record<string, number>; haltSeen: Record<string, number>; announced: Record<string, string>;
	live: Record<string, { lastOk?: number; failingSince?: number }>; lastSnapshotDay?: string; running: Record<string, string>; // key -> plan id
	lapsed: Record<string, number>; // attempt key -> how many of its approved plans lapsed while the lock was busy (E086)
	unknownSince: Record<string, number>; // plan id -> when its status first could not be read (E024)
	lastServiceCheck?: number; lastBackupCheck?: number; // when those periodic checks last ran (E089)
	// The monthly patch trigger (observe mode, 2026-12-04): this month, when the run first counted as due, and when the
	// month marker was first seen set afterwards (the LaunchAgent's run finished).
	patchTrigger?: { month: string; dueSince?: string; doneSeen?: string };
};

/** The MONTHLY PATCH TRIGGER's rule (housekeeping, owner's decision 2026-12-03 "move patching into the agent"). The run is
 *  due when this month's marker is not set, the local date is on or after the run day (the Wednesday after Patch
 *  Tuesday, the same rule as patch-monthly.sh), and it is 04:00 or later local time (after the LaunchAgent's 03:30 slot,
 *  so in the side-by-side month the LaunchAgent always goes first). OBSERVE MODE ONLY: the autopilot reports when it
 *  WOULD start the run and when the run was done, and starts nothing; patch-monthly.sh, the LaunchAgent and the month
 *  marker are unchanged. Acting is a later step, after the first real run (2026-12-09) has been read. */
export function patchTriggerDue(pm: { month: string; last: string | null; runDay: string }, local: { day: string; hour: number }): boolean {
	return pm.last !== pm.month && local.day.slice(0, 7) === pm.month && local.day >= pm.runDay && local.hour >= 4;
}
export const LIMITS: Record<Rb, { n: number; per: "day" | "month" }> = {
	start: { n: 3, per: "day" }, reboot: { n: 1, per: "day" }, service: { n: 3, per: "day" }, backup: { n: 1, per: "day" }, snapshot: { n: 50, per: "day" }, patch: { n: 1, per: "month" },
};
const MIN = 60_000;

/** Write a whole file atomically (H02, guard E027; the same as guard.ts writeAtomic): a temporary file in the same
 *  directory, then a rename over the old one, so a reader or a crash mid-write never meets half a file. Mode 0600. */
function writeAtomic(f: string, text: string) {
	const tmp = `${f}.tmp-${process.pid}`;
	try { writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, f); }
	catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}
/** Why a remediation.json (already merged over the defaults) cannot be used, or undefined when it can (H02, guard
 *  E027). Only the shape the autopilot relies on is checked; unknown extra keys are allowed. */
export function remediationProblem(c: any): string | undefined {
	const obj = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
	if (!obj(c)) return "not a JSON object";
	if (!obj(c.keep_running)) return "keep_running is not an object";
	for (const [n, k] of Object.entries(c.keep_running)) if (!obj(k) || !Number.isInteger((k as any).probe) || (k as any).probe < 1 || (k as any).probe > 65535) return `keep_running.${n}.probe is not a port number`;
	if (!obj(c.services)) return "services is not an object";
	for (const [n, u] of Object.entries(c.services)) if (!Array.isArray(u) || !u.every((x) => typeof x === "string")) return `services.${n} is not a list of unit names`;
	for (const k of ["start_grace_min", "reboot_after_min", "snapshot_max_age_days"]) if (typeof c[k] !== "number" || !(c[k] > 0)) return `${k} is not a positive number`;
	const h = c.patch_retry_hours;
	if (!Array.isArray(h) || h.length !== 2 || !h.every((x: unknown) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 24)) return "patch_retry_hours is not two hours of the day";
	return undefined;
}

/** The dom0 script for the keep-running VMs: power, tags, address, and the latest API shutdown in XAPI's audit log. */
export function krScript(names: string[]): string {
	// Names go in ONLY as single-quoted literals (name-label='…' and the start of each echoed KR line): they come from
	// remediation.json (the owner's repo), single quotes, backslashes, slashes and control characters are refused, and
	// inside single quotes nothing else is special. Double quotes are never used around a name: there $, backticks and
	// " would still be live, and a name such as "lab-$(cmd)" would run cmd on dom0 (E084).
	const safe = names.filter((n) => /^[^'\\/\u0000-\u001f]{1,200}$/.test(n));
	return safe.map((n) => `u=$(xe vm-list name-label='${n}' is-a-snapshot=false is-control-domain=false --minimal)
case "$u" in ""|*,*) echo 'KR|${n}|-|missing||||';; *)
  ip=$(xe vm-param-get uuid=$u param-name=networks 2>/dev/null | grep -o '0/ipv4/0: [0-9.]*' | awk '{print $2}')
  a=$(grep -h -E "audit\\] VM\\.(clean_shutdown|hard_shutdown|shutdown|suspend): VM = '$u" /var/log/xensource.log.1 /var/log/xensource.log 2>/dev/null | tail -1 | cut -c1-15)
  e=; [ -n "$a" ] && e=$(date -d "$a" +%s 2>/dev/null)
  echo 'KR|${n}|'"$u|$(xe vm-param-get uuid=$u param-name=power-state)|$(xe vm-param-get uuid=$u param-name=tags | tr -d ' ')|$ip|$a|$(xe vm-param-get uuid=$u param-name=start-time 2>/dev/null)|$e";;
esac`).join("\n");
}
/** Parse krScript output. The audit timestamp ("Nov 30 12:51:07", no year) is in dom0's local time, so dom0 also prints
 *  it as epoch seconds (date -d, in dom0's own zone: the last field) and that is used (E022: parsing the text here took
 *  it in the Mac's zone, so a deliberate shutdown could shift before the last start when the two zones differ). An
 *  epoch in the future means the stamp was last year's (date -d assumes the current year). Only when dom0 printed no
 *  epoch (date failed) is the text parsed here as before: in the current year, or the previous one when that would
 *  be in the future. */
export function parseKr(text: string, now: number): KrVm[] {
	const out: KrVm[] = [];
	for (const l of text.split("\n")) {
		const f = l.split("|");
		if (f[0] !== "KR" || f.length < 7) continue;
		let apiShutdownAt: number | undefined;
		const ep = (f[8] ?? "").trim();
		if (f[6] && /^\d{9,11}$/.test(ep)) {
			const e = new Date(Number(ep) * 1000);
			// Same calendar date and UTC time a year earlier (the zone offset on one date is the same in both years).
			if (e.getTime() > now + MIN) e.setUTCFullYear(e.getUTCFullYear() - 1);
			apiShutdownAt = e.getTime();
		} else if (f[6]) {
			const y = new Date(now).getFullYear();
			let t = Date.parse(`${f[6]} ${y}`);
			if (t > now + MIN) t = Date.parse(`${f[6]} ${y - 1}`);
			if (Number.isFinite(t)) apiShutdownAt = t;
		}
		// XAPI's start-time of the latest boot ("20261130T16:00:44Z"), kept while the VM is halted.
		const sm = (f[7] ?? "").match(/^(\d{4})(\d{2})(\d{2})T(\d{2}:\d{2}:\d{2})Z$/);
		const startedAt = sm ? Date.parse(`${sm[1]}-${sm[2]}-${sm[3]}T${sm[4]}Z`) : undefined;
		out.push({ name: f[1], uuid: f[2], power: f[3], tags: f[4] ? f[4].split(",") : [], ip: f[5] || undefined, apiShutdownAt, startedAt });
	}
	return out;
}

/** The VM names that failed in a monthly patch run, from the run's machine-readable line
 *  `=== <date> result {"failed":["<vm>", ...]}` (written by scripts/patch-monthly.sh since 2026-12-01). The
 *  human summary line ("failed: <vm>: <reason>; ...") is NOT parsed: a reason may contain ";" and ",", so names
 *  cannot be split out of it (the old parser returned "<vm>: <reason>" and never matched a VM).
 *  No result line (an older log) or a malformed one: no names, so nothing is retried. */
export function failedVmsFromPatchLog(text: string): string[] {
	return failedTargetsFromPatchLog(text).map((t) => t.vm);
}
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The result line's form: the time stamp patch-monthly.sh writes, then " result " and the JSON (F37, 2026-12-02). It
 *  used to be `^=== .* result \{.*\}`, which also took any "=== …" line that merely CONTAINED " result {" further on
 *  (the "done." summary carries guest text). Shared with broker.ts patchResultAt(). */
export const PATCH_RESULT_RE = /^=== \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} result (\{.*\})\s*$/;
/** The failed VMs of the latest monthly run with the uuid the run patched (`failed_uuids`, the same order as `failed`,
 *  written since 2026-12-02 for F37). A name without a well-formed uuid there (an older line, or a name two VMs shared)
 *  has `uuid` undefined: the autopilot does not retry it. Names that are not non-empty strings are dropped, as before. */
export function failedTargetsFromPatchLog(text: string): { vm: string; uuid?: string }[] {
	const m = text.split("\n").filter((l) => PATCH_RESULT_RE.test(l)).at(-1)?.match(PATCH_RESULT_RE);
	if (!m) return [];
	try {
		const r = JSON.parse(m[1]);
		if (!Array.isArray(r?.failed)) return [];
		const uu: unknown[] = Array.isArray(r.failed_uuids) ? r.failed_uuids : [];
		const out: { vm: string; uuid?: string }[] = [];
		r.failed.forEach((x: unknown, i: number) => {
			if (typeof x !== "string" || !x.length) return;
			const u = uu[i];
			out.push(typeof u === "string" && UUID_RE.test(u) ? { vm: x, uuid: u.toLowerCase() } : { vm: x });
		});
		return out;
	} catch { return []; }
}
/** Why an unattended patch (the autopilot's retry, an rb_patch plan) must not run on this VM now, or undefined when it
 *  may (F37, 2026-12-02). `vm` is the VM as XO shows it NOW; `uuid` the one the failed run patched. Refused: tagged
 *  no-auto-patch (the owner excluded it), sandbox (never patched unattended), contained (frozen) or restore-test (a
 *  restored backup booted only to prove it boots, roadmap 2.7 R4: not a guest); no uuid to compare
 *  (fail closed); or another uuid (the name was given to another VM since the run: renamed, rebuilt, or a sandbox named
 *  after a removed VM). Used by the autopilot before it makes a plan and by plans.ts execute() before the job starts. */
export function unattendedPatchRefusal(vm: { uuid?: unknown; tags?: unknown }, uuid: unknown): string | undefined {
	const tags = Array.isArray(vm?.tags) ? vm.tags : [];
	const excl = ["no-auto-patch", "sandbox", "contained", RESTORE_TEST_TAG].filter((t) => tags.includes(t));
	if (excl.length) return `tagged ${excl.join(", ")}`;
	if (typeof uuid !== "string" || !UUID_RE.test(uuid)) return "no uuid of the VM the run patched to compare with";
	if (typeof vm?.uuid !== "string" || vm.uuid.toLowerCase() !== uuid.toLowerCase()) return `the name now belongs to another VM (uuid ${String(vm?.uuid).slice(0, 36)}, the run patched ${uuid})`;
	return undefined;
}

export type AutopilotDeps = {
	stateDir: string; configFile: string;
	dom0: (script: string) => Promise<string>;
	probe: (ip: string, port: number) => Promise<boolean>;
	failedUnits: (vm: KrVm, units: string[]) => Promise<string[]>;
	backupState: () => Promise<{ job: string; schedule?: string; status: string; start: number }[]>; // latest run per job
	/** broker: failedTargetsFromPatchLog() of the latest monthly log: the names, and (F37) the uuid each failed VM had in
	 *  the run (`uuids`, by name; a name without one is not retried). */
	patchFailed: () => Promise<{ month: string; vms: string[]; uuids?: Record<string, string | undefined> }>;
	agentSnapshots: () => Promise<{ uuid: string; name: string; vm: string; created: number }[]>;
	/** The VM called `vm` as XO shows it now (cache dropped): its OS family, uuid and tags (F37: the retry checks all
	 *  three). Throws with .status 404 (no such VM), 409 (several) or another status (XO unreachable). */
	patchVmOf: (vm: string) => Promise<{ os: "windows" | "linux"; uuid: string; tags: string[] }>;
	/** F37: deny every approved, not yet started rb_patch plan for `vm` (one left approved behind a busy lock), with the
	 *  reason; returns how many. Optional: without it the plans lapse after their run window, and execute refuses them. */
	withdrawPatchPlans?: (vm: string, reason: string) => Promise<number>;
	/** The monthly patch run: this local month (YYYY-MM), the month marker (patch-last-month, or null) and this month's run
	 *  day (YYYY-MM-DD). Optional: without it the trigger is not evaluated. */
	patchMonth?: () => { month: string; last: string | null; runDay: string };
	/** Create an approved internal plan and execute it; throws with .status 423 when the operation lock is busy. */
	runPlan: (verb: string, args: Record<string, unknown>, summary: string, key: string, by: string) => Promise<{ id: string; status: string }>;
	planStatus: (id: string) => string | undefined;
	busy: () => Promise<{ all: boolean; vms: string[] }>;
	logmd: (t: string) => Promise<void>; notify: (title: string, text: string) => Promise<void>;
	now?: () => number;
};

export function createAutopilot(d: AutopilotDeps) {
	const now = () => (d.now ? d.now() : Date.now());
	const swFile = join(d.stateDir, "autopilot.json"), stFile = join(d.stateDir, "autopilot-state.json");
	if (!existsSync(swFile)) writeFileSync(swFile, JSON.stringify({ enabled: true }, null, 1), { mode: 0o600 });
	const freshState = (): State => ({ ledger: [], breaker: {}, haltSeen: {}, announced: {}, live: {}, running: {}, lapsed: {}, unknownSince: {} });
	let st: State = freshState();
	// H02 (guard E027): "absent" (a first start: the empty state is right) is told apart from "present but unreadable"
	// (damaged; before H02 the file was rewritten in place, so a crash could leave half of it). The second used to be
	// silent: the breaker counts, the daily limits and the running fixes were forgotten without a word. Now a copy of
	// the bad file is kept, the owner is told, and the status shows state_lost (until the broker restarts). The
	// autopilot then carries on with an empty state, as before (whether it should rather stay off is the owner's call).
	// Fields missing from a readable file still take their defaults, so a state file of the previous version loads.
	let stateLost: string | undefined;
	if (existsSync(stFile)) {
		try {
			const raw = JSON.parse(readFileSync(stFile, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
			st = { ...st, ...raw };
		} catch (e: any) {
			const when = new Date(now()).toISOString();
			const keep = `${stFile}.unreadable-${when.replace(/[:.]/g, "-")}`;
			try { copyFileSync(stFile, keep); } catch {}
			stateLost = when;
			const text = `autopilot-state.json could not be read (${String(e?.message ?? e).slice(0, 120)}); a copy was kept as ${basename(keep)}. The autopilot starts a new record: its circuit breakers, daily limits and running fixes are forgotten.`;
			// Not awaited (this is the constructor), and wrapped so a dependency that throws cannot stop the autopilot being made.
			Promise.resolve().then(() => d.logmd(`Autopilot state unreadable** (PHASE8.md 8b): ${text}`)).catch(() => {});
			Promise.resolve().then(() => d.notify("vmh000 autopilot", text.slice(0, 240))).catch(() => {});
		}
	}
	st.lapsed ??= {}; st.unknownSince ??= {}; // a state file from before E086/E024 has none
	const save = () => writeAtomic(stFile, JSON.stringify(st, null, 1));
	// H02 (guard E027): remediation.json is the owner's hand-edited file. One that cannot be read, or whose shape is
	// wrong, used to become the built-in defaults without a word. Now the last good settings read since the broker
	// started stay in force (none yet: the defaults, which keep nothing running and restart nothing), and the reason is
	// in status().config_error; three bad cycles in a row are reported once a day (see tick). A missing file is the
	// defaults, as before.
	const DEFAULT_CFG: RemediationConfig = { keep_running: {}, services: {}, start_grace_min: 10, reboot_after_min: 15, snapshot_max_age_days: 14, patch_retry_hours: [10, 20] };
	let lastGoodCfg: RemediationConfig | undefined, lastGoodAt: string | undefined, cfgError: string | undefined, cfgBad = 0;
	const cfg = (): RemediationConfig => {
		if (!existsSync(d.configFile)) { cfgError = undefined; return structuredClone(DEFAULT_CFG); }
		try {
			const raw = JSON.parse(readFileSync(d.configFile, "utf8"));
			// REVIEW-2: checked BEFORE the merge: spread over the defaults, null, a list, a string or a number became the
			// defaults (keep nothing running) and passed remediationProblem's own object test.
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
			const c = { ...structuredClone(DEFAULT_CFG), ...raw };
			const why = remediationProblem(c);
			if (why) throw new Error(why);
			lastGoodCfg = c; lastGoodAt = new Date(now()).toISOString(); cfgError = undefined;
			return c;
		} catch (e: any) {
			cfgError = String(e?.message ?? e).slice(0, 200);
			return lastGoodCfg ?? structuredClone(DEFAULT_CFG);
		}
	};
	let running = false;
	let lockWasBusy = false; // set by run() when its last attempt met a busy operation lock (423)
	/** The switch (E023). A file that exists but cannot be read (autopilot-ctl.sh rewrites it in place, so a read can
	 *  meet it empty or half-written; or a crash damaged it) does NOT fall back to the default ON: the last value read
	 *  successfully is kept, and with none read since the broker started it counts as OFF (acting is the risky side).
	 *  A missing file is the first start's default ON (the file is created above), or the last value read. */
	let lastSwitch: boolean | undefined;
	function switchState(): { on: boolean; unreadable: boolean } {
		if (!existsSync(swFile)) return { on: lastSwitch ?? true, unreadable: false };
		try {
			const j = JSON.parse(readFileSync(swFile, "utf8"));
			if (typeof j?.enabled === "boolean") { lastSwitch = j.enabled; return { on: j.enabled, unreadable: false }; }
		} catch { /* unreadable: below */ }
		return { on: lastSwitch ?? false, unreadable: true };
	}
	// One clock for "a day" and "a month": the Mac's LOCAL date (E091). The limits, the attempt keys and the once-a-day
	// notes used the UTC date while the snapshot (06:00) and patch (working hours) windows use local hours, so in a zone
	// away from UTC the daily limits reset in the middle of the local day and the snapshot run could be skipped or
	// doubled. The monthly patch log is named by the local month too (patch-monthly.sh's date).
	const two = (n: number) => String(n).padStart(2, "0");
	const day = (t: number) => { const x = new Date(t); return `${x.getFullYear()}-${two(x.getMonth() + 1)}-${two(x.getDate())}`; };
	const month = (t: number) => day(t).slice(0, 7);

	/** May runbook `rb` run on `target` now? (switch, breaker, limit, already running) */
	function allowed(rb: Rb, target: string): string | undefined {
		if (!switchState().on) return "the autopilot is switched off";
		const key = `${rb}:${target}`;
		if (st.running[key]) return "already running";
		if ((st.breaker[key] ?? 0) >= 2) return "stopped after 2 failures in a row (circuit breaker): needs the owner";
		const t = now(), lim = LIMITS[rb];
		const used = st.ledger.filter((l) => l.rb === rb && l.target === target && (lim.per === "day" ? day(Date.parse(l.at)) === day(t) : month(Date.parse(l.at)) === month(t))).length;
		if (used >= lim.n) return `limit reached (${lim.n} per ${lim.per})`;
		return undefined;
	}
	/** Returns true when the runbook's plan started (false: not allowed now, or the operation lock was busy). */
	async function run(rb: Rb, target: string, verb: string, args: Record<string, unknown>, summary: string, why: string): Promise<boolean> {
		lockWasBusy = false; // first, so a refused call never leaves an earlier call's busy flag behind
		const no = allowed(rb, target);
		if (no) {
			// E085: "already running" is the normal state on the cycles after a runbook started (a start, reboot or patch
			// takes longer than a minute), not news for the owner. A limit is said once per its own period (a monthly
			// limit once a month, not every day until the month ends); everything else once a day as before.
			if (no === "already running") return false;
			const per = no.startsWith("limit reached") && LIMITS[rb].per === "month" ? month(now()) : day(now());
			await once(`${rb}:${target}:${no}`, `autopilot did NOT ${rb} ${target}: ${no} (${why})`, per);
			return false;
		}
		const t = now();
		// The key is stable for this attempt (target, day, how many ran today): when the operation lock is busy the
		// same approved plan is picked up again next cycle instead of a new one each minute.
		const n = st.ledger.filter((l) => l.rb === rb && l.target === target && day(Date.parse(l.at)) === day(t)).length;
		// An approved plan that waited for the lock longer than plans.ts's run window (45 min) lapses ("expired"), and
		// createInternal keeps returning that lapsed plan for the same key, which execute refuses with 409. That is not
		// a failed fix (nothing ran): the attempt gets a fresh key ("-r<k>") and a new plan, and the breaker and the
		// ledger are left alone (E086/E012: two lapses behind a long patch night or backup re-run opened the breaker).
		const base = `autopilot-${rb}-${target}-${day(t)}-${n}`.replace(/[^\w:.-]/g, "_");
		for (const k of Object.keys(st.lapsed)) if (!k.includes(`-${day(t)}-`)) delete st.lapsed[k]; // keys of past days are dead
		const key = st.lapsed[base] ? `${base}-r${st.lapsed[base]}` : base;
		try {
			const p = await d.runPlan(verb, args, summary, key, `policy (PHASE8.md 8b autopilot: ${why})`);
			delete st.lapsed[base];
			st.running[`${rb}:${target}`] = p.id;
			st.ledger.push({ rb, target, at: new Date(t).toISOString(), plan: p.id, why });
			await d.notify("vmh000 autopilot", `${summary} (${why})`.slice(0, 240));
			return true;
		} catch (e: any) {
			if (e?.status === 423) { lockWasBusy = true; return false; } // the operation lock is busy: try again next cycle, nothing counted
			// Only a LAPSED plan is remade. A plan the owner denied (withdrew) also answers 409, but that stays a
			// failure as before, so the breaker stops it after the second denial instead of asking again each minute.
			// A lapse means the lock was busy for the whole run window: report it as busy too, so a caller that waits for
			// a free lock (the snapshot part) tries again next cycle instead of ending its day (REVIEW-3).
			// W0.3: a plan approved before content-bound approvals (one waiting behind the lock when the broker was upgraded)
			// is refused at execute with plans.ts BINDING_OLD and denied; nothing ran, so it is remade like a lapse. The text
			// is matched here rather than imported (plans.ts imports this module); autopilot-selftest.ts uses the constant.
			if (e?.status === 409 && /\bis expired\b|approved under the old binding/.test(String(e?.message ?? ""))) { st.lapsed[base] = (st.lapsed[base] ?? 0) + 1; lockWasBusy = true; return false; }
			st.ledger.push({ rb, target, at: new Date(t).toISOString(), outcome: "failed", why: `could not start: ${String(e?.message ?? e).slice(0, 160)}` });
			st.breaker[`${rb}:${target}`] = (st.breaker[`${rb}:${target}`] ?? 0) + 1;
			return false;
		}
	}
	/** Say something once per period (default: per day) to the owner and the log. */
	async function once(key: string, text: string, period = day(now())) {
		if (st.announced[key] === period) return;
		st.announced[key] = period;
		await d.logmd(`Autopilot** ${text}`); await d.notify("vmh000 autopilot", text.slice(0, 240));
	}
	/** W0.6: true the first time `key` comes up in a period (default: per day), and marks it announced; the caller then
	 *  says it in a combined line (see the keep-running loop) instead of once() saying it in a line of its own. */
	function firstToday(key: string, period = day(now())): boolean {
		if (st.announced[key] === period) return false;
		st.announced[key] = period;
		return true;
	}
	/** W0.6 (roadmap hygiene): the per-VM "does not exist" and "halted by itself" notes of ONE tick as ONE LOG.md line and one
	 *  notification (a host restart made one line per keep-running VM). Each VM is still named once a day at most
	 *  (firstToday); `total` is the number of keep-running VMs, so "all of them absent" can say what it probably means. */
	async function sayKeepRunning(absent: string[], halted: string[], total: number) {
		const list = (l: string[]) => `${l.slice(0, 8).join(", ")}${l.length > 8 ? ` and ${l.length - 8} more` : ""}`;
		const vms = (n: number) => `${n} keep-running VM${n === 1 ? "" : "s"}`;
		const parts: string[] = [];
		if (absent.length) parts.push(`${vms(absent.length)} absent (${list(absent)})${absent.length === total && total > 1 ? ": probably the host restarting, or remediation.json names VMs that do not exist" : ": not found on the host (remediation.json)"}`);
		if (halted.length) parts.push(`${vms(halted.length)} halted by itself, with no shutdown through XO/xe (${list(halted)}): started when the grace time ends unless tagged maintenance`);
		if (!parts.length) return;
		const text = parts.join("; ");
		await d.logmd(`Autopilot** ${text}`); await d.notify("vmh000 autopilot", text.slice(0, 240));
	}
	/** Settle the outcomes of runbook plans started earlier. */
	async function settle() {
		for (const [key, id] of Object.entries(st.running)) {
			let s = d.planStatus(id);
			// No status: the plan file is gone or unreadable (planStatus answers undefined). A moment's unreadable file
			// (caught mid-write) is waited out; after 10 min the runbook is settled as interrupted, outcome unknown, so it
			// no longer blocks that runbook on that target as "already running" for ever (E024).
			let lost = false;
			if (!s) {
				st.unknownSince[id] ??= now();
				if (now() - st.unknownSince[id] < 10 * MIN) continue;
				s = "interrupted"; lost = true;
			}
			delete st.unknownSince[id];
			if (s === "approved" || s === "executing") continue;
			delete st.running[key];
			const l = [...st.ledger].reverse().find((x) => x.plan === id);
			if (l) l.outcome = s === "done" ? "done" : s === "interrupted" ? "interrupted" : "failed";
			if (s === "done") { st.breaker[key] = 0; await d.notify("vmh000 autopilot", `done: ${key.replace(":", " ")}`); }
			else {
				st.breaker[key] = (st.breaker[key] ?? 0) + 1;
				const stop = st.breaker[key] >= 2;
				await d.logmd(`Autopilot runbook ${s}** ${key} (plan \`${id}\`${lost ? ": its plan record has been missing or unreadable for 10 min, outcome unknown, check the target" : ""}).${stop ? " Second failure in a row: the circuit breaker stops it there until the owner resets it (autopilot-ctl.sh reset)." : ""}`);
				await d.notify(stop ? "vmh000 autopilot NEEDS YOU" : "vmh000 autopilot", `${key.replace(":", " ")} ${s}${stop ? "; stopped trying (2 failures)" : ""}`);
			}
		}
	}

	async function tick() {
		if (running) return; running = true;
		// Each part of the cycle runs in its own try (E090): one shared try let a failed dom0 read (SSH down) skip the
		// backup re-run and the patch retry, which do not use dom0 (XO and guest SSH only). The snapshot runbook DOES use
		// dom0 (runbook.sh snapshot runs xe over ssh), so it waits while the dom0 read fails (REVIEW-1: it would fail on the
		// host and open its breaker). A failure in any part is still counted ("cannot check the host" after 5 cycles in a
		// row) and the first one is rethrown at the end, as before.
		const failures: unknown[] = [];
		let dom0Failed = false;
		const part = async (fn: () => Promise<void>) => { try { await fn(); } catch (e) { failures.push(e); } };
		try {
			await part(async () => {
				await settle();
				const sw = switchState();
				// Reported after 3 unreadable cycles in a row (REVIEW-4): one read that meets autopilot-ctl.sh mid-write is
				// not news; the safe reading (last value, or OFF) applies from the first unreadable cycle regardless.
				switchUnreadable = sw.unreadable ? switchUnreadable + 1 : 0;
				if (switchUnreadable >= 3) await once("switch-unreadable", `the switch file autopilot.json cannot be read: treated as ${sw.on ? "ON (the last value read)" : "OFF"} until it reads again (autopilot-ctl.sh on|off rewrites it)`);
				// Breaker resets requested by the owner on the Mac (autopilot-ctl.sh reset writes this file).
				const resetFile = join(d.stateDir, "autopilot-reset.json");
				// The file is deleted only after it parsed (E087): autopilot-ctl.sh rewrites it in place, so a read can meet it
				// empty or half-written, and deleting it then lost a reset the script had already logged as requested. An
				// unreadable file stays for the next cycle; one that stays unreadable for 3 cycles is reported (once a day).
				if (existsSync(resetFile)) {
					let req: { keys?: unknown } | undefined;
					try { req = JSON.parse(readFileSync(resetFile, "utf8")); } catch { req = undefined; }
					if (req && Array.isArray(req.keys)) {
						for (const k of req.keys) if (typeof k === "string") delete st.breaker[k];
						rmSync(resetFile, { force: true });
						resetUnreadable = 0;
					} else if (++resetUnreadable >= 3) await once("reset-unreadable", "the breaker reset request autopilot-reset.json cannot be read: no breaker was reset (fix or delete the file, then run autopilot-ctl.sh reset again)");
				} else resetUnreadable = 0; // file gone (applied, or deleted by the owner): the count starts again (REVIEW-5)
			});
			const c = cfg(), t = now();
			// REVIEW-4: state_lost is news for a day (as the guard's), then cleared, so an alert on it can clear too.
			if (stateLost && t - Date.parse(stateLost) >= 24 * 60 * MIN) stateLost = undefined;
			// H02: an unusable remediation.json is reported once a day from its third cycle in a row (one read caught
			// while an editor saves it is not news); the last good settings are in force meanwhile.
			cfgBad = cfgError ? cfgBad + 1 : 0;
			// REVIEW-1: the note says what is really in force (it used to say "nothing is kept running" even when the last
			// good settings, and their keep-running VMs, were still being acted on).
			if (cfgBad >= 3) {
				const n = lastGoodCfg ? Object.keys(lastGoodCfg.keep_running).length : 0;
				const inForce = lastGoodCfg ? `the settings last read at ${lastGoodAt?.slice(0, 16)}Z stay in force (${n} keep-running VM${n === 1 ? "" : "s"})` : "none was read since the broker started, so nothing is kept running and no service is restarted";
				await once("config-unreadable", `remediation.json cannot be used (${cfgError}): ${inForce} until it is fixed`).catch(() => {});
			}
			// Periodic checks run when their interval has passed since they last ran (E089). "minute % 5 === 0" ran them
			// only in a tick that started inside that exact minute; a tick skipped while the previous one still ran, or
			// delayed by slow probes or interval drift, missed the slot until the next one.
			const serviceDue = t - (st.lastServiceCheck ?? 0) >= 5 * MIN, backupDue = t - (st.lastBackupCheck ?? 0) >= 10 * MIN;
			await part(async () => {
				const names = Object.keys(c.keep_running);
				// Roadmap 2.7 (R4): a restore-test copy is never a keep-running VM, even if it carries a keep-running name (the
				// restore job names it "[restore test] <name>", but a rename by hand must not make the autopilot start, probe or
				// reboot it): dropped here, before the probes, by its tag (the restore job sets it before the first start).
				const krAll = names.length ? parseKr(await d.dom0(krScript(names)).catch((e) => { dom0Failed = true; throw e; }), t) : [];
				// Said once a day per name in LOG.md (fix round 1): a copy renamed by hand to a keep-running name must be visible.
				for (const v of krAll) if (isRestoreCopy(v.tags) && firstToday(`rstcopy:${v.name}`)) await d.logmd(`Autopilot** ${v.name} is tagged restore-test (a restore copy): not treated as a keep-running VM (never started, probed or rebooted)`);
				const vms = krAll.filter((v) => !isRestoreCopy(v.tags));
				const busy = await d.busy().catch(() => ({ all: false, vms: [] as string[] }));
				// Liveness first, for every running keep-running VM with an address.
				let probed = 0, failing = 0;
				for (const v of vms) {
					const live = (st.live[v.name] ??= {});
					if (v.power !== "running" || !v.ip) { live.failingSince = undefined; continue; }
					probed++;
					const ok = await d.probe(v.ip, c.keep_running[v.name].probe) || await d.probe(v.ip, c.keep_running[v.name].probe);
					if (ok) { live.lastOk = t; live.failingSince = undefined; } else { failing++; live.failingSince ??= t; }
				}
				// Half or more of the probes fail: taken for the Mac's network, not the VMs, so nothing is rebooted. Review item
				// E088 wants "strictly more than half" (today one dead VM of two is never rebooted, and two silent VMs of four
				// are not either). That change makes the autopilot reboot MORE by itself, so it is HELD for the owner's decision
				// (2026-12-01): the fix is on branch fix/autopilot, commit a33d539 (this line with "> 0.5", plus its check).
				const netSuspect = probed >= 2 && failing / probed >= 0.5;
				if (netSuspect) await once("net-suspect", `${failing} of ${probed} keep-running VMs do not answer: probably the Mac's network or the host, so no VM is rebooted`);
				const absent: string[] = [], halted: string[] = []; // W0.6: said in one line after the loop
				for (const v of vms) {
					const hold = v.tags.includes("maintenance") ? "maintenance" : v.tags.includes("contained") ? "contained" : undefined;
					if (v.power === "missing") { if (firstToday(`missing:${v.name}`)) absent.push(v.name); continue; }
					// start
					if (v.power === "halted") {
						if (hold) { delete st.haltSeen[v.name]; continue; }
						// Deliberate = an API shutdown AFTER the latest boot (an older one, before a later start, does not count:
						// the first live test, 2026-11-30 16:06, took a 12:51 shutdown for a guest that powered itself off at 16:05).
						if (v.apiShutdownAt && v.apiShutdownAt > t - 24 * 60 * MIN && (!v.startedAt || v.apiShutdownAt >= v.startedAt - MIN)) {
							await once(`deliberate:${v.name}`, `${v.name} was shut down through XO/xe at ${new Date(v.apiShutdownAt).toISOString().slice(0, 16)}: treated as deliberate, not restarted (tag it maintenance to silence this)`);
							continue;
						}
						st.haltSeen[v.name] ??= t;
						const due = st.haltSeen[v.name] + c.start_grace_min * MIN;
						if (t < due) { if (firstToday(`halt:${v.name}`)) halted.push(`${v.name} at ${new Date(due).toTimeString().slice(0, 5)}`); continue; }
						// The grace clock restarts only once a start actually ran (a busy lock retries next cycle).
						if (await run("start", v.name, "rb_start", { vm: v.name, uuid: v.uuid, probe: c.keep_running[v.name].probe }, `Start ${v.name} (keep-running; it halted by itself)`, "halted without a shutdown through XO/xe"))
							delete st.haltSeen[v.name];
						continue;
					}
					delete st.haltSeen[v.name];
					if (v.power !== "running" || hold) continue;
					// reboot
					const live = st.live[v.name] ?? {};
					if (live.failingSince && live.lastOk && t - live.failingSince >= c.reboot_after_min * MIN && !netSuspect && !busy.all && !busy.vms.includes(v.name))
						await run("reboot", v.name, "rb_reboot", { vm: v.name, uuid: v.uuid, probe: c.keep_running[v.name].probe }, `Reboot ${v.name} (port ${c.keep_running[v.name].probe} silent for ${Math.round((t - live.failingSince) / MIN)} min)`, `probe failing since ${new Date(live.failingSince).toISOString().slice(11, 16)}Z`);
					// service (every 5 min)
					const units = (c.services[v.name] ?? []).filter((u) => /^[A-Za-z0-9@._-]{1,80}$/.test(u));
					if (units.length && serviceDue) {
						// H08 (broker E006): a check that fails (SSH refused, the guest busy) is not "no failed units". It
						// used to be mapped to [] silently, so an allow-listed unit that had failed was never restarted and
						// nobody knew. Now nothing is restarted on a failed check (as before), but the failure is kept per VM
						// in the status (service_check_errors) and noted once a day; the next good check clears it.
						let failedNow: string[] = [];
						try { failedNow = await d.failedUnits(v, units); delete svcErrors[v.name]; }
						catch (e: any) {
							svcErrors[v.name] = { at: new Date(t).toISOString(), error: String(e?.message ?? e).slice(0, 200) };
							await once(`svc-check:${v.name}`, `the service check of ${v.name} failed (${svcErrors[v.name].error}): its allow-listed units are not checked or restarted until it works again`);
						}
						for (const u of failedNow)
							if (units.includes(u)) await run("service", `${v.name}/${u}`, "rb_service", { vm: v.name, unit: u }, `Restart ${u} on ${v.name} (failed)`, "unit failed, on the allow-list");
					}
				}
				await sayKeepRunning(absent, halted, names.length);
				if (serviceDue) st.lastServiceCheck = t;
			});
			await part(async () => {
				// backup (every 10 min)
				if (backupDue) {
					st.lastBackupCheck = t;
					for (const b of await d.backupState().catch(() => [])) {
						if (!/failure|interrupted|skipped/i.test(b.status) || b.start < t - 26 * 60 * MIN) continue;
						if (!b.schedule) { await once(`nosched:${b.job}`, `backup ${b.job} failed but has no schedule to run`); continue; }
						await run("backup", b.job, "rb_backup", { schedule: b.schedule, job: b.job }, `Re-run backup "${b.job}" (last run ${b.status})`, `last run ${b.status} at ${new Date(b.start).toISOString().slice(0, 16)}`);
					}
				}
			});
			await part(async () => {
				// snapshots (once a day, from 06:00 local), ONE deletion per cycle (E092). Each deletion is a job that holds
				// the operation lock, so starting them all in one cycle made one run and left the others as approved plans
				// that met the busy lock and lapsed; and the day was marked done before any of them started (E090), so the
				// rest waited for the next day. Now the day is marked done only when no due snapshot is left to start today.
				// Skipped: a snapshot whose deletion is done (the plan list still names it; trying again would fail with
				// "no such snapshot" and trip the breaker) or was already tried today (a failed one is tried again tomorrow,
				// as before).
				if (dom0Failed) return; // dom0 unreachable this cycle: the deletion would fail there; the day stays open
				if (st.lastSnapshotDay !== day(t) && new Date(t).getHours() >= 6) {
					const all = await d.agentSnapshots().catch(() => undefined);
					if (!all) return; // the list could not be read: try again next cycle, the day is not marked done
					const due = all.filter((s) => s.created <= t - c.snapshot_max_age_days * 24 * 60 * MIN
						&& !st.ledger.some((l) => l.rb === "snapshot" && l.target === s.uuid && (l.outcome === "done" || day(Date.parse(l.at)) === day(t))));
					if (Object.keys(st.running).some((k) => k.startsWith("snapshot:"))) return; // one at a time: wait for it
					let left = false;
					for (const s of due) {
						const started = await run("snapshot", s.uuid, "rb_snapshot", { uuid: s.uuid, name: s.name, vm: s.vm }, `Delete snapshot "${s.name}" of ${s.vm} (made by the agent, ${Math.floor((t - s.created) / 86400_000)} days old)`, `older than ${c.snapshot_max_age_days} days`);
						if (started || lockWasBusy) { left = true; break; } // started, or the lock is busy: the rest next cycle
						// Refused (switched off, breaker, limit): run() said why; that one is not left for today.
					}
					if (!left) st.lastSnapshotDay = day(t);
				}
			});
			await part(async () => {
				// patch retry (working hours)
				const h = new Date(t).getHours();
				if (h >= c.patch_retry_hours[0] && h < c.patch_retry_hours[1]) {
					const pf = await d.patchFailed().catch(() => ({ month: "", vms: [] as string[] }));
					if (pf.month === month(t)) for (const vm of pf.vms) {
						if (vm === "xo") continue;
						// E085: the monthly log still names a VM whose retry this month succeeded (only patch-monthly.sh writes
						// the result line); the ledger knows better, so that VM is done for the month, silently.
						if (st.ledger.some((l) => l.rb === "patch" && l.target === vm && l.outcome === "done" && month(Date.parse(l.at)) === month(t))) continue;
						// A name that is no VM any more (removed since the run) is skipped: it must not end the tick. Only XO's
						// "no VM called …" (404) means that; any other error (XO or the host unreachable) just waits for a later
						// cycle, without a false "is not a VM now" note (REVIEW-2). M2 (autopilot REVIEW2): a name that matches several
						// VMs (409 "more than one VM is called …") cannot be retried safely either, but unlike an outage it will not go
						// away by itself, so the owner is told once a day instead of the retry being skipped silently every cycle.
						const v = await d.patchVmOf(vm).catch((e: any) => (e?.status === 404 ? null : e?.status === 409 ? "several" as const : undefined));
						if (v === undefined) continue;
						if (v === "several") { await once(`patchdup:${pf.month}:${vm}`, `patch retry: ${vm} matches several VMs; not retried`); continue; }
						if (!v) { await once(`patchgone:${pf.month}:${vm}`, `patch retry: ${vm} failed in the ${pf.month} run but is not a VM now`); continue; }
						// F37 (2026-12-02): an unattended patch only for the VM the run patched, and never for one the owner excluded
						// since (no-auto-patch), a sandbox or a contained VM. Checked here, before a plan exists, so a refusal never
						// counts against the breaker; plans.ts execute() checks the same again before the job starts, and the patch
						// script once more (--unattended, --expect-uuid). An approved plan for this VM that is still waiting (left
						// behind a busy lock) is withdrawn, so no route can run it. Said once a month per VM and reason.
						const no = unattendedPatchRefusal(v, pf.uuids?.[vm]);
						if (no) {
							const n = await (d.withdrawPatchPlans?.(vm, `patch retry refused: ${vm} ${no}`) ?? Promise.resolve(0)).catch(() => 0);
							await once(`patchno:${pf.month}:${vm}:${no.split(" ")[0]}`, `patch retry: ${vm} failed in the ${pf.month} run but is not retried: ${no}${n ? ` (${n} waiting plan${n > 1 ? "s" : ""} withdrawn)` : ""}`, pf.month);
							continue;
						}
						const os = v.os;
						await run("patch", vm, "rb_patch", { vm, uuid: v.uuid, script: os === "windows" ? "patch-windows.sh" : "patch-linux.sh" }, `Retry this month's failed patch of ${vm} (snapshot first)`, `failed in the ${pf.month} patch run`);
					}
				}
			});
			await part(async () => {
				// The monthly patch trigger, OBSERVE MODE (patchTriggerDue above): it says when it would start the run, and when
				// the run is done, once each per month. It starts nothing.
				const pm = d.patchMonth?.();
				if (!pm) return;
				const x = new Date(t), local = { day: day(t), hour: x.getHours() };
				if (st.patchTrigger?.month !== pm.month) st.patchTrigger = { month: pm.month };
				const pt = st.patchTrigger!;
				if (patchTriggerDue(pm, local)) {
					pt.dueSince ??= new Date(t).toISOString();
					await once(`patchtrigger:${pm.month}`, `monthly patch trigger (observe mode, starts nothing): the ${pm.month} run is due (run day ${pm.runDay}) and not done yet; the LaunchAgent starts it`, pm.month);
				} else if (pm.last === pm.month && pt.dueSince && !pt.doneSeen) {
					pt.doneSeen = new Date(t).toISOString();
					await once(`patchtriggerdone:${pm.month}`, `monthly patch trigger (observe mode): the ${pm.month} run is done (month marker set); the trigger counted it due from ${pt.dueSince}`, pm.month);
				}
			});
			st.ledger = st.ledger.slice(-500);
			if (!failures.length) { errors = 0; return; }
			errors++;
			const e: any = failures[0];
			lastError = String(e?.message ?? e).slice(0, 300); lastErrorAt = new Date(t).toISOString(); // REVIEW-5: when it happened
			if (errors === 5) await d.notify("vmh000 autopilot", `the autopilot cannot check the host: ${String(e?.message ?? e).slice(0, 160)}`).catch(() => {});
			throw e;
		} finally {
			// H03 (guard E103): the flag first, then the save in its own try. A save that threw here used to leave
			// `running` set, so every later tick returned at once: the autopilot stopped for good with no trace.
			running = false;
			lastRun = new Date(now()).toISOString();
			try { save(); saveError = undefined; }
			catch (e: any) {
				const first = saveError === undefined;
				saveError = String(e?.message ?? e).slice(0, 300);
				console.error(`autopilot: cannot save its state: ${saveError}`);
				// Told once per run of failures (not awaited: the tick is over and must not wait on a notification).
				if (first) d.notify("vmh000 autopilot", `the autopilot cannot save its state file: ${saveError}`.slice(0, 240)).catch(() => {});
			}
		}
	}
	let errors = 0, resetUnreadable = 0, switchUnreadable = 0;
	// H03: shown in status(): when the last tick ended, the last tick error, and a state save that is failing now.
	let lastRun: string | undefined, lastError: string | undefined, lastErrorAt: string | undefined, saveError: string | undefined;
	// H08: the VMs whose last service check failed, and why (cleared by the next good check). In memory only.
	const svcErrors: Record<string, { at: string; error: string }> = {};
	function status() {
		return { enabled: switchState().on, config: cfg(), running: st.running, breaker: Object.fromEntries(Object.entries(st.breaker).filter(([, n]) => n > 0)),
			liveness: st.live, halted_waiting: st.haltSeen, recent: st.ledger.slice(-30).reverse(),
			last_run: lastRun, errors, last_error: lastError, last_error_at: lastErrorAt, save_error: saveError, config_error: cfgError, state_lost: stateLost, service_check_errors: svcErrors,
			patch_trigger: { mode: "observe (starts nothing; the LaunchAgent runs the monthly patch)", ...(st.patchTrigger ?? {}) } };
	}
	// A rejected tick is logged (H03: it used to be discarded without a trace); the count is in status().errors.
	const go = () => { tick().catch((e: any) => console.error(`autopilot: tick failed: ${String(e?.message ?? e).slice(0, 300)}`)); };
	return { tick, status, start: (ms = 60_000) => { go(); return setInterval(go, ms).unref(); } };
}
