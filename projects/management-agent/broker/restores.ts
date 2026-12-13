// restores.ts: the restore proof's broker side (roadmap 2.7, design docs/superpowers/specs/2026-12-13-restore-proof-design.md,
// rulings R1, R2, R6, R7, R8; Task 3). Three parts:
//
//   1. Pure rules, shared with plans.ts (the restore_test / restore_cleanup verbs): the backup window, the weekly slot, who is
//      in the rotation, which VM is next, the gates (restoreRefusal: every refusal is ONE line the digest can show), and the
//      readers of the job's output contract (scripts/restore-test.sh, Task 2: STEP lines, PROOF json, RESTORE_* last line).
//   2. The proof ledger: STATE_DIR/restores/<source-uuid>.jsonl, one line per run (its PROOF, flattened, plus the outcome).
//      Folder 700, files 600. Written by plans.ts when a restore_test plan reaches a final state. The screenshot the job
//      takes lies beside it (restores/<source-uuid>-<plan-id>.png, written by the job itself).
//   3. The rotation and the read model (createRestores): every minute the broker calls tick(); on the slot (Wednesday 11:00
//      local, retried daily to Sunday after a skip) it proposes ONE restore_test plan per week for the VM whose proof is oldest,
//      through plans.createRotation (an owner card; policy-approved only with RESTORE_POLICY=auto, R1). view() is GET
//      /v1/restores. Neither ever reads XO's backups (no xo-backup.sh): only the VM list, the plans and the ledger.
//      Ruling P (final review I4): a VM refused at its slot, for ANY reason (a gate at proposal, a refusal at run time, the
//      owner's denial, a card left unanswered until it expired), gets a ledger line with outcome "skipped" and a fixed reason
//      code (skipCode); for the rest of that rotation week chooseNext passes it over, so the next day's slot goes to the next
//      VM, and the same VM is first in line again the next week. Skips are not attempts (the 13-day rule ignores them) and
//      never count as runs: view() keeps them out of runs, last_run and the proof, and shows the newest as `skip`.
//
// Imports nothing from broker.ts (importing that starts a broker) and nothing from plans.ts (plans.ts imports this file).
import { appendFileSync, closeSync, constants as fsc, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRestoreCopy, isSandbox, RESTORE_COPY_NAME_RE, RESTORE_SOURCE_NAME_RE } from "./vmtags.ts";

/** The job scripts (in projects/xcpng-migration/scripts). restore-cleanup.sh (Ruling G) takes <copy uuid> <source uuid>
 *  <stamp plan id> <cleanup plan id>, the stamp being the copy's other-config restore-test-plan that host/restore-dom0.sh
 *  guard/uninstall take as their third argument; the same live guard as restore-test.sh (lock holder broker-plan:<cleanup
 *  plan id>, lock pid = its parent); last line `RESTORE_CLEANED <copy uuid>` exit 0, or `RESTORE_FAILED cleanup <reason>` exit 1. */
export const RESTORE_TEST_SCRIPT = "restore-test.sh";
export const RESTORE_CLEANUP_SCRIPT = "restore-cleanup.sh";
/** The copy's name prefix (R2) and the tag XO's import and the job put on it (R3, vmtags.ts). */
export const COPY_PREFIX = "[restore test] ";
/** A source name the broker accepts: vmtags.ts's one rule (fix round 1), a subset of what restore-test.sh takes, so its
 *  copy's real name always fits the lock's name rule. */
export const SOURCE_NAME_RE = RESTORE_SOURCE_NAME_RE;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The rotation's plan keys: "console-" so the agent's console runner executes the card once the owner approves it
 *  (agent/src/ui.ts runsAfterApproval); the whole prefix is reserved (plans.ts create() refuses it from callers). */
export const ROTATION_KEY_PREFIX = "console-restore-rotation-";
/** A long-lived VM's proof counts as current for this long (the roadmap's success line; the agent's duty alerts past it). */
export const PROOF_MAX_AGE_DAYS = 35;
/** The slot (R6): Wednesday 11:00 local, then 11:00 each day to Sunday while the week has no run. */
export const SLOT_HOUR = 11;
/** Starvation rule (Task 3 ruling): a VM attempted (any outcome) in the last 13 days waits while another VM is eligible. */
export const RECENT_ATTEMPT_MS = 13 * 86400_000;
/** The nightly XO backup window (R6/constraints; Ruling O widened it): no restore starts 00:00-03:00 local. The VM backup
 *  starts at 01:00 and a restore's import alone took about 8 minutes by hand, so an hour's margin on each side. */
export const BACKUP_FROM_MIN = 0, BACKUP_TO_MIN = 180;
/** The window as people read it (refusal texts, the console). */
export const BACKUP_WINDOW_TEXT = "00:00-03:00 local";

/** R1: the policy switch, from the broker's environment. Only the exact text "auto" switches it on. */
export function restorePolicy(env: Record<string, string | undefined>): "auto" | "owner" {
	return env.RESTORE_POLICY === "auto" ? "auto" : "owner";
}
/** Is local time inside the backup window, 00:00-03:00 (start inside, end outside)? */
export function inBackupWindow(d: Date): boolean {
	const m = d.getHours() * 60 + d.getMinutes();
	return m >= BACKUP_FROM_MIN && m < BACKUP_TO_MIN;
}
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** The week a local time belongs to, named by its Monday's local date (YYYY-MM-DD). */
export function weekKey(d: Date): string {
	const back = (d.getDay() + 6) % 7; // days since Monday
	return ymd(new Date(d.getFullYear(), d.getMonth(), d.getDate() - back));
}
/** The slot as of `d`: inSlot from Wednesday to Sunday at or after 11:00 local; `today` (YYYY-MM-DD) and `week` (weekKey). */
export function slotState(d: Date): { inSlot: boolean; today: string; week: string } {
	const dow = d.getDay(); // 0 Sunday … 6 Saturday
	const dayOk = dow === 0 || dow >= 3;
	return { inSlot: dayOk && d.getHours() >= SLOT_HOUR, today: ymd(d), week: weekKey(d) };
}
/** When the rotation next tries: `d` itself when it is in the slot and today is still open; otherwise the next 11:00 that is
 *  in the slot (tomorrow's while this week is open, else next Wednesday's). */
export function nextSlot(d: Date, weekUsed: boolean, triedToday: boolean): Date {
	if (slotState(d).inSlot && !weekUsed && !triedToday) return d;
	for (let i = 0; i < 14; i++) {
		const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, SLOT_HOUR, 0, 0);
		if (c.getTime() <= d.getTime()) continue;
		if (!slotState(c).inSlot) continue;
		if (weekUsed && weekKey(c) === weekKey(d)) continue;
		if (triedToday && ymd(c) === ymd(d)) continue;
		return c;
	}
	return new Date(d.getTime() + 7 * 86400_000); // not reached: a slot comes within a week
}

type VmLike = { name?: unknown; uuid?: unknown; tags?: unknown; power_state?: unknown };
/** R6: the long-lived VMs: remediation.json keep_running (by name) minus the XO VM (by uuid, SITE_XO_UUID) and VMs tagged
 *  infra, plus every VM tagged restore-rotation; never a restore-test copy (a copy inherits its source's tags, so a copy of
 *  a restore-rotation VM carries that tag too) and never a sandbox. Sorted by name. */
export function longLivedVms(vms: VmLike[], keepNames: string[], xoUuid: string): { name: string; uuid: string }[] {
	const keep = new Set(keepNames);
	const out = new Map<string, { name: string; uuid: string }>();
	for (const v of Array.isArray(vms) ? vms : []) {
		if (!v || typeof v.name !== "string" || typeof v.uuid !== "string") continue;
		const tags = Array.isArray(v.tags) ? (v.tags as unknown[]) : [];
		if (isRestoreCopy(tags) || isSandbox(tags)) continue;
		if (xoUuid && v.uuid.toLowerCase() === xoUuid.toLowerCase()) continue;
		const fromKeep = keep.has(v.name) && !tags.includes("infra");
		if (fromKeep || tags.includes("restore-rotation")) out.set(v.uuid, { name: v.name, uuid: v.uuid });
	}
	return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}
/** Which VM the rotation proves next: the one whose newest OK proof is oldest (never proven first), ties by name. A VM attempted
 *  in the last RECENT_ATTEMPT_MS waits while any other is eligible (so one VM that keeps failing does not take every week; the
 *  duty alerts on its failure); `blocked` VMs (a kept copy, contained) are never chosen. Ruling P: a VM with a "skipped" ledger
 *  line of rotation week `week` is passed over for the rest of that week; skipped lines are never attempts. null when nothing
 *  can be chosen. */
export function chooseNext(cands: { name: string; uuid: string }[], runsOf: (uuid: string) => { at: string; outcome: string; rotation?: string | null }[], now: number, blocked: Set<string>, week?: string):
	{ vm: string; uuid: string; reason: string } | null {
	const rows = cands.filter((c) => !blocked.has(c.uuid)).filter((c) => !week || !(runsOf(c.uuid) ?? []).some((r) => r.outcome === "skipped" && r.rotation === week)).map((c) => {
		const runs = (runsOf(c.uuid) ?? []).filter((r) => r.outcome !== "skipped");
		const okAt = Math.max(-Infinity, ...runs.filter((r) => r.outcome === "ok").map((r) => Date.parse(r.at)).filter(Number.isFinite));
		const lastAt = Math.max(-Infinity, ...runs.map((r) => Date.parse(r.at)).filter(Number.isFinite));
		return { c, okAt, recent: now - lastAt < RECENT_ATTEMPT_MS };
	});
	if (!rows.length) return null;
	const pool = rows.some((r) => !r.recent) ? rows.filter((r) => !r.recent) : rows;
	pool.sort((a, b) => (a.okAt - b.okAt) || a.c.name.localeCompare(b.c.name));
	const best = pool[0];
	const reason = Number.isFinite(best.okAt) ? `newest proof ${Math.floor((now - best.okAt) / 86400_000)} days old (oldest in the rotation)` : "no restore proof yet";
	return { vm: best.c.name, uuid: best.c.uuid, reason };
}

/** What the gate needs about the backups and the SR (broker.ts restoreFacts: xo-backup.sh list for the VM's restore points,
 *  XO's VDIs for the source's disk use, the "Local storage" SR). Bytes. */
export type RestoreFacts = { points: number; newest_size: number | null; disk_bytes: number; sr: { size: number; used: number } };
export type GateInput = {
	now: Date; lockHeld: string | null; hostBusy: string | null; restoreBusy: string | null; backupRunning: boolean | null;
	vm: { name: string; uuid: string; tags: unknown; power_state?: unknown }; xoUuid: string; keptCopy: string | null;
	facts: RestoreFacts | { error: string };
};
const gib = (b: number) => `${Math.round(b / 2 ** 30)} GiB`;
const oneLine = (s: unknown, n = 200) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, n);
/** Every refusal of a restore test (R1, R6, R7, Ruling F), or null. The same at proposal and inside the plan's lock (then
 *  lockHeld is null: the plan holds the lock). Order: identity first (what may never be restored), then the clock and the
 *  locks, then backups and storage. Each reason is one line. */
export function restoreRefusal(g: GateInput): string | null {
	const tags = Array.isArray(g.vm.tags) ? (g.vm.tags as unknown[]) : [];
	if (!g.xoUuid) return "SITE_XO_UUID is not set in site.conf: the Xen Orchestra VM cannot be told apart, so no restore test runs";
	if (String(g.vm.uuid).toLowerCase() === g.xoUuid.toLowerCase()) return "it is the Xen Orchestra VM: XO is not in the VM backup job and is never restored this way";
	if (isRestoreCopy(tags)) return "it is a restore-test copy itself";
	if (isSandbox(tags)) return "it is a sandbox: sandboxes are disposable and not backed up for restore proofs";
	if (tags.includes("contained")) return "it is CONTAINED (emergency stop): the owner releases it first";
	if (inBackupWindow(g.now)) return `the nightly backup window (${BACKUP_WINDOW_TEXT}): no restore starts then`;
	if (g.lockHeld) return /patch run/.test(g.lockHeld) ? `the monthly patch run is in progress (${oneLine(g.lockHeld, 120)})` : `the operation lock is held (${oneLine(g.lockHeld, 120)})`;
	if (g.hostBusy) return `a host cycle is running or queued (${oneLine(g.hostBusy, 120)})`;
	if (g.backupRunning === null) return "the XO backup state could not be read (a restore never starts beside a backup)";
	if (g.backupRunning) return "an XO backup job is running";
	if (g.restoreBusy) return `another restore plan is running (${oneLine(g.restoreBusy, 60)})`;
	if (g.keptCopy) return `a restore-test copy of this VM is still kept (${oneLine(g.keptCopy, 100)}): restore_cleanup it first`;
	if ("error" in g.facts) return `the backup and storage facts could not be read: ${oneLine(g.facts.error, 160)}`;
	const f = g.facts;
	if (!(Number.isInteger(f.points) && f.points > 0)) return "XO lists no backup (restore point) for this VM";
	const size = Number(f.sr?.size), used = Number(f.sr?.used);
	if (!(Number.isFinite(size) && size > 0 && Number.isFinite(used) && used >= 0)) return "the SR's size could not be read";
	// Ruling F: the restore's size is the larger of the newest point's size (a delta point is only last night's change) and
	// the source's disk use.
	const restore = Math.max(Number(f.newest_size) || 0, Number(f.disk_bytes) || 0);
	const free = size - used;
	if (free < 3 * restore) return `storage: the SR has ${gib(free)} free, a restore test needs 3x ${gib(restore)} = ${gib(3 * restore)} (R7)`;
	if ((used + restore) / size > 0.8) return `storage: the import would take the SR past 80 % used (${Math.round(((used + restore) / size) * 100)} %, R7)`;
	return null;
}

/** The PROOF line's fields as the ledger keeps them: numbers finite and >= 0 or null, checks true/false/null, strings of a
 *  fixed shape or null. The job never prints guest text, but the line is still read as data and bounded (AGENTS.md rule 4). */
export type Proof = {
	/** restore_point: XO's backup id (fromBackup); restore_point_at: that point's time, ISO-8601 (final review M2) */
	source: string | null; source_uuid: string | null; copy_uuid: string | null; copy_name: string | null; restore_point: string | null; restore_point_at: string | null;
	restore_point_age_s: number | null; import_s: number | null; boot_s: number | null; shutdown_s: number | null;
	checks: { vifs_zero: boolean | null; start_time_new: boolean | null; guest_metrics: boolean | null; cpu_advancing: boolean | null; clean_shutdown: boolean | null };
	screenshot: string | null; chain: { points: number | null; newest_age_s: number | null; gaps_7d: number | null }; throughput_gib_min: number | null;
};
const PROOF_MAX = 8192;
const COPY_NAME_RE = RESTORE_COPY_NAME_RE;
/** The JSON after "PROOF " (the line before the job's last), or null when it is too long, not JSON or not an object. */
export function parseProof(json: string): Proof | null {
	if (typeof json !== "string" || json.length > PROOF_MAX) return null;
	let o: any;
	try { o = JSON.parse(json); } catch { return null; }
	if (!o || typeof o !== "object" || Array.isArray(o)) return null;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
	const bool = (v: unknown) => (typeof v === "boolean" ? v : null);
	const str = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : null);
	const c = o.checks && typeof o.checks === "object" ? o.checks : {}, ch = o.chain && typeof o.chain === "object" ? o.chain : {};
	return {
		source: str(o.source, SOURCE_NAME_RE), source_uuid: str(o.source_uuid, UUID_RE), copy_uuid: str(o.copy_uuid, UUID_RE), copy_name: str(o.copy_name, COPY_NAME_RE),
		// Final review M2: restore-test.sh sends XO's backup id (its own shape check: [A-Za-z0-9._:/=+-]{1,255}) and the time.
		restore_point: str(o.restore_point, /^[A-Za-z0-9._:/=+-]{1,255}$/), restore_point_at: str(o.restore_point_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/),
		restore_point_age_s: num(o.restore_point_age_s), import_s: num(o.import_s), boot_s: num(o.boot_s), shutdown_s: num(o.shutdown_s),
		checks: { vifs_zero: bool(c.vifs_zero), start_time_new: bool(c.start_time_new), guest_metrics: bool(c.guest_metrics), cpu_advancing: bool(c.cpu_advancing), clean_shutdown: bool(c.clean_shutdown) },
		screenshot: str(o.screenshot, /^[0-9a-f-]{36}-p-[a-z0-9]{10,40}\.png$/),
		chain: { points: num(ch.points), newest_age_s: num(ch.newest_age_s), gaps_7d: num(ch.gaps_7d) }, throughput_gib_min: num(o.throughput_gib_min),
	};
}
/** The job's last line: ok (RESTORE_OK <name> <uuid>; the name may hold spaces), failed (RESTORE_FAILED <step> <reason>),
 *  dryrun, or null (anything else: no final line, a STEP, garbage). */
export function parseRestoreEnd(line: string): { kind: "ok"; name: string; uuid: string } | { kind: "failed"; step: string; reason: string } | { kind: "dryrun" } | null {
	const t = String(line ?? "");
	let m = /^RESTORE_OK (.{1,64}) ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(t);
	if (m && SOURCE_NAME_RE.test(m[1])) return { kind: "ok", name: m[1], uuid: m[2] };
	m = /^RESTORE_FAILED ([a-z]{1,20}) (.*)$/.exec(t);
	if (m) return { kind: "failed", step: m[1], reason: oneLine(m[2], 300) };
	if (/^RESTORE_DRYRUN /.test(t)) return { kind: "dryrun" };
	return null;
}
/** The copy's uuid from the job's first "STEP imported <uuid> …" line (at the start of a line), or null. */
export function importedUuid(text: string): string | null {
	const m = /(?:^|\n)STEP imported ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\s|$)/.exec(String(text ?? ""));
	return m ? m[1] : null;
}
/** The last "PROOF {…}" line of a log tail, parsed (null when none). */
export function proofFromLog(text: string): Proof | null {
	const lines = String(text ?? "").split("\n");
	for (let i = lines.length - 1; i >= 0; i--) if (lines[i].startsWith("PROOF ")) return parseProof(lines[i].slice(6));
	return null;
}

/** One run in the ledger. `proof` is the parsed PROOF (null when the job never printed one: a failure before the backup list
 *  was read, an interruption). rotation: the week (weekKey) when the rotation proposed it, else null. Ruling P: outcome
 *  "skipped" is a rotation slot refused for this VM (no run); `skip` is then its fixed reason code (skipCode), `plan` the
 *  refused plan's id or, for a refusal at proposal (no plan), "skip-<week>" (one per VM and week). */
export type LedgerEntry = {
	v: 1; at: string; plan: string; source: string; source_uuid: string; outcome: "ok" | "failed" | "interrupted" | "skipped";
	step: string | null; reason: string | null; copy_uuid: string | null; copy_name: string | null; approval: "owner" | "policy"; rotation: string | null;
	proof: Proof | null; skip?: SkipCode;
};
/** Ruling P: the fixed reason codes of a skipped slot (the agent maps each to a fixed sentence; no free text crosses). */
export const SKIP_CODES = ["denied", "expired", "backup-window", "lock", "host-cycle", "backup-running", "restore-busy", "kept-copy", "contained",
	"no-backup", "storage", "facts", "name", "not-found", "all-refused", "other"] as const;
export type SkipCode = (typeof SKIP_CODES)[number];
/** The code for a refusal text (restoreRefusal's sentences, plans.ts's run-time and verb refusals). */
export function skipCode(reason: string): SkipCode {
	const t = String(reason ?? "");
	if (/backup window/.test(t)) return "backup-window";
	if (/operation lock|patch run/.test(t)) return "lock";
	if (/host cycle/.test(t)) return "host-cycle";
	if (/XO backup (job is running|state)/.test(t)) return "backup-running";
	if (/another restore plan/.test(t)) return "restore-busy";
	if (/copy of this VM is still kept/.test(t)) return "kept-copy";
	if (/CONTAINED/.test(t)) return "contained";
	if (/no backup \(restore point\)/.test(t)) return "no-backup";
	if (/^storage:|storage: /.test(t)) return "storage";
	if (/facts could not be read|SR's size/.test(t)) return "facts";
	if (/^vm: |name|no longer the VM/.test(t)) return /no longer the VM|not found|no VM/.test(t) ? "not-found" : "name";
	if (/not found|no VM named|unknown VM/i.test(t)) return "not-found";
	return "other";
}
const LEDGER_READ_MAX = 1024 * 1024;
/** The ledger folder STATE_DIR/restores (700), one file per source uuid (600). Appends are one write each, flushed; reads take
 *  at most the last MiB, skip torn lines, and keep the LAST line per plan (a settle repeated after a crash appends again). */
export function createRestoreLedger(stateDir: string) {
	const dir = join(stateDir, "restores");
	const ensure = () => mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = (uuid: string) => { if (!UUID_RE.test(uuid)) throw new Error("ledger: the source must be a VM uuid"); return join(dir, `${uuid}.jsonl`); };
	function append(uuid: string, e: LedgerEntry) {
		const f = file(uuid); ensure();
		const fd = openSync(f, "a", 0o600);
		try { appendFileSync(fd, `${JSON.stringify(e)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
	}
	function read(uuid: string): LedgerEntry[] {
		let f: string;
		try { f = file(uuid); } catch { return []; }
		if (!existsSync(f)) return [];
		const fd = openSync(f, "r");
		let text = "";
		try {
			const size = fstatSync(fd).size, start = Math.max(0, size - LEDGER_READ_MAX), buf = Buffer.alloc(size - start);
			let n = 0; while (n < buf.length) { const r = readSync(fd, buf, n, buf.length - n, start + n); if (r === 0) break; n += r; }
			text = buf.toString("utf8", 0, n);
		} finally { closeSync(fd); }
		const byPlan = new Map<string, LedgerEntry>();
		for (const l of text.split("\n")) {
			if (!l.trim()) continue;
			try { const e = JSON.parse(l); if (e && typeof e.plan === "string" && typeof e.at === "string") { byPlan.delete(e.plan); byPlan.set(e.plan, e); } } catch { /* torn line */ }
		}
		return [...byPlan.values()].sort((a, b) => a.at.localeCompare(b.at));
	}
	/** Every source with a ledger file. */
	const sources = (): string[] => { try { return (existsSync(dir) ? readdirSync(dir) : []).filter((f) => /\.jsonl$/.test(f)).map((f) => f.slice(0, -6)).filter((u) => UUID_RE.test(u)); } catch { return []; } };
	/** The run that recorded `copyUuid` (R2's "recorded uuid": restore_cleanup takes its source from here, never from the caller). */
	function copyRecord(copyUuid: string): LedgerEntry | null {
		if (!UUID_RE.test(copyUuid)) return null;
		let hit: LedgerEntry | null = null;
		for (const s of sources()) for (const e of read(s)) if (e.copy_uuid === copyUuid && (!hit || e.at > hit.at)) hit = e;
		return hit;
	}
	return { dir, append, read, sources, copyRecord };
}

/** Task 4 review I2 (ruling M): the largest boot screenshot served (a console capture is a few hundred KiB). */
export const SCREENSHOT_MAX = 4 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/**
 * The newest boot screenshot of one source VM for GET /v1/restores/<uuid>/screenshot (ruling M), or null. Read only from the
 * ledger folder (STATE_DIR/restores), only a file a run of THIS VM recorded (its ledger, newest run first), only a name of the
 * job's shape that starts with the VM's own uuid, opened without following a symbolic link (O_NOFOLLOW), a regular file of at
 * most SCREENSHOT_MAX bytes that starts with the PNG signature. A run whose file is gone, oversize or not a PNG is skipped for
 * the next older one. The bytes are served as they are and never parsed (R5: the guest drew this picture).
 */
export function readRestoreScreenshot(stateDir: string, uuid: string): { data: Buffer; at: string; plan: string } | null {
	if (!UUID_RE.test(uuid)) return null;
	const L = createRestoreLedger(stateDir);
	const nameRe = /^[0-9a-f-]{36}-p-[a-z0-9]{10,40}\.png$/;
	for (const e of [...L.read(uuid)].reverse()) {
		const name = (e as any)?.proof?.screenshot;
		if (typeof name !== "string" || !nameRe.test(name) || !name.startsWith(`${uuid}-p-`)) continue;
		let fd: number | undefined;
		try {
			fd = openSync(join(L.dir, name), fsc.O_RDONLY | fsc.O_NOFOLLOW);
			const st = fstatSync(fd);
			if (!st.isFile() || st.size < PNG_MAGIC.length || st.size > SCREENSHOT_MAX) continue;
			const buf = Buffer.alloc(st.size);
			let n = 0; while (n < buf.length) { const r = readSync(fd, buf, n, buf.length - n, n); if (r === 0) break; n += r; }
			if (n !== buf.length || !buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) continue;
			return { data: buf, at: e.at, plan: e.plan };
		} catch { continue; } finally { if (fd !== undefined) closeSync(fd); }
	}
	return null;
}

/** RTO (R8): restore import time + time to guest metrics; RPO: the restore point's age at the start. */
const rtoOf = (p: Proof | null) => (p && p.import_s !== null && p.boot_s !== null ? p.import_s + p.boot_s : null);

type PlanView = { id: string; key: string; verb: string; status: string; created: string; resolved: Record<string, unknown>; decision?: { reason?: string }; copy?: { uuid?: string } };
export type RestoresDeps = {
	stateDir: string; now?: () => number;
	/** XO's full VM list (copies included; broker.ts vms()). */
	vms: () => Promise<any[]>;
	/** remediation.json keep_running names. */
	keepRunning: () => string[];
	xoUuid: string;
	policy: () => "auto" | "owner";
	plans: { restorePlans: () => PlanView[]; createRotation: (vm: string, week: string, n: number) => Promise<PlanView>; execute: (id: string) => Promise<PlanView> };
	note?: (line: string) => void;
};
/** A rotation plan denied at run time (a gate refusal inside the lock). */
const refusedAtRunTime = (p: PlanView) => /^refused at run time/.test(String(p.decision?.reason ?? ""));
/** Ruling P: the skip code of a rotation plan that ended without running (denied by the owner or refused, or expired). */
const planSkipCode = (p: PlanView): SkipCode => p.status === "expired" ? "expired" : refusedAtRunTime(p) ? skipCode(String(p.decision?.reason ?? "").replace(/^refused at run time: /, "")) : "denied";
/** The rotation and the read model behind GET /v1/restores. tick() never throws (a failure is a skip with its reason). */
export function createRestores(d: RestoresDeps) {
	const now = () => (d.now ? d.now() : Date.now());
	const ledger = createRestoreLedger(d.stateDir);
	const stateFile = join(ledger.dir, "rotation.json");
	/** When the leftovers' first-seen times were last refreshed from XO's list (ms; 0 = never in this process). */
	let lastSeenRead = 0;
	const SEEN_EVERY_MS = 3600_000;
	const note = (t: string) => { try { (d.note ?? ((l: string) => console.log(`${new Date().toISOString()} restores: ${l}`)))(oneLine(t, 400)); } catch { /* best effort */ } };
	type RotState = { week: string; days: Record<string, { at: string; plan?: string; vm?: string; skipped?: string }>; seen: Record<string, string> };
	const readState = (): RotState => {
		try { const s = JSON.parse(readFileSync(stateFile, "utf8")); if (s && typeof s.week === "string" && s.days && typeof s.days === "object") return { week: s.week, days: s.days, seen: s.seen && typeof s.seen === "object" ? s.seen : {} }; } catch { /* none yet */ }
		return { week: "", days: {}, seen: {} };
	};
	const writeState = (s: RotState) => {
		mkdirSync(ledger.dir, { recursive: true, mode: 0o700 });
		const tmp = `${stateFile}.tmp`;
		writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 }); renameSync(tmp, stateFile);
	};
	const rotationPlans = (week: string) => d.plans.restorePlans().filter((p) => p.verb === "restore_test" && p.resolved?.rotation === week);
	/** The week is used once a plan of it is in hand or has run (pending, approved, executing, done, failed, interrupted). Ruling P:
	 *  a denied (by the owner or at run time) or expired card does not use it: its VM is skipped for the week (syncSkips) and the
	 *  next day's slot goes to the next VM. */
	const weekUsed = (week: string) => rotationPlans(week).some((p) => ["pending", "approved", "executing", "resuming", "done", "failed", "interrupted"].includes(p.status));
	/** Ruling P: one ledger line per skip (append only when that plan id has none yet). */
	function recordSkip(uuid: string, vm: string, week: string, plan: string, code: SkipCode, reason: string, at: string) {
		if (!UUID_RE.test(uuid)) return;
		if (ledger.read(uuid).some((e) => e.plan === plan)) return;
		ledger.append(uuid, { v: 1, at, plan, source: vm, source_uuid: uuid, outcome: "skipped", step: null, reason: oneLine(reason, 300), copy_uuid: null, copy_name: null,
			approval: "owner", rotation: week, proof: null, skip: code });
		note(`rotation: ${vm} skipped for the week of ${week} (${code}); the next VM gets the next slot`);
	}
	/** Ruling P: every rotation card of `week` that was denied (owner, or refused at run time) or expired becomes a skip of its VM. */
	function syncSkips(week: string, nowIso: string) {
		for (const p of rotationPlans(week)) {
			if (p.status !== "denied" && p.status !== "expired") continue;
			const r = p.resolved as any;
			if (typeof r?.uuid !== "string") continue;
			recordSkip(r.uuid, String(r.vm ?? ""), week, p.id, planSkipCode(p), String(p.decision?.reason ?? p.status), nowIso);
		}
	}
	/** Copies being worked on by a running restore plan (not leftovers). */
	const busyCopies = () => new Set(d.plans.restorePlans().filter((p) => p.status === "executing").map((p) => String(p.copy?.uuid ?? (p.resolved as any)?.copy_uuid ?? "")).filter(Boolean));
	const leftoversOf = (vms: any[]) => vms.filter((v) => v && isRestoreCopy(v.tags) && typeof v.uuid === "string" && !busyCopies().has(v.uuid));
	/** Source uuids blocked from the rotation: a kept copy (its name "[restore test] <source> (…)") or contained. */
	function blockedOf(vms: any[], cands: { name: string; uuid: string }[]): Set<string> {
		const b = new Set<string>();
		const left = leftoversOf(vms).map((v) => String(v.name));
		for (const c of cands) {
			const v = vms.find((x) => x?.uuid === c.uuid);
			if ((Array.isArray(v?.tags) && v.tags.includes("contained")) || left.some((n) => n.startsWith(`${COPY_PREFIX}${c.name} (`))) b.add(c.uuid);
		}
		return b;
	}
	async function candidates(): Promise<{ vms: any[]; cands: { name: string; uuid: string }[] }> {
		const vms = await d.vms();
		return { vms: Array.isArray(vms) ? vms : [], cands: longLivedVms(Array.isArray(vms) ? vms : [], d.keepRunning(), d.xoUuid) };
	}
	async function tick(): Promise<void> {
		try {
			const t = new Date(now());
			const s0 = readState();
			const sl = slotState(t);
			let st: RotState = s0.week === sl.week ? s0 : { week: sl.week, days: {}, seen: s0.seen };
			// Leftover first-seen times (the "since" of /v1/restores when no run recorded the copy).
			// Read XO's list for this at most once an hour (review minor 1: no steady load every minute, all week).
			let vmsNow: any[] | null = null;
			if (t.getTime() - lastSeenRead >= SEEN_EVERY_MS) { lastSeenRead = t.getTime(); try { vmsNow = await d.vms(); } catch { vmsNow = null; } }
			if (vmsNow) {
				const left = leftoversOf(vmsNow).map((v) => String(v.uuid));
				const seen: Record<string, string> = {};
				for (const u of left) seen[u] = st.seen[u] ?? t.toISOString();
				st = { ...st, seen };
			}
			// Ruling P: denied or expired cards of this week become skips of their VM (whenever they happen).
			try { syncSkips(sl.week, t.toISOString()); } catch (e) { note(`rotation: skips could not be recorded: ${oneLine((e as Error)?.message ?? e, 200)}`); }
			if (!sl.inSlot || st.days[sl.today] || weekUsed(sl.week)) { if (JSON.stringify(st) !== JSON.stringify(s0)) writeState(st); return; }
			const record = (e: { plan?: string; vm?: string; skipped?: string }) => { st.days[sl.today] = { at: t.toISOString(), ...e }; writeState(st); };
			let c: Awaited<ReturnType<typeof candidates>>;
			try { c = await candidates(); } catch (e) { record({ skipped: `the VM list could not be read: ${oneLine((e as Error)?.message ?? e, 150)}` }); return; }
			const pick = chooseNext(c.cands, (u) => ledger.read(u), now(), blockedOf(c.vms, c.cands), sl.week);
			if (!pick) {
				const anyCand = c.cands.some((x) => !blockedOf(c.vms, c.cands).has(x.uuid));
				record({ skipped: anyCand ? "every long-lived VM was refused at its slot this week; the rotation tries again next week" : "no long-lived VM can be proven now (none listed, or each has a kept copy or is contained)" });
				return;
			}
			const n = rotationPlans(sl.week).length + 1;
			let p: PlanView;
			try { p = await d.plans.createRotation(pick.vm, sl.week, n); }
			catch (e) {
				const why = oneLine((e as Error)?.message ?? e, 300);
				record({ vm: pick.vm, skipped: why });
				// Ruling P: refused at proposal: this VM is skipped for the week, so tomorrow's slot goes to the next VM.
				try { recordSkip(pick.uuid, pick.vm, sl.week, `skip-${sl.week}`, skipCode(why.replace(/^restore_test refused: /, "")), why, t.toISOString()); } catch { /* the day's skip still stands */ }
				note(`rotation skipped today (${pick.vm}): ${(e as Error)?.message ?? e}`);
				return;
			}
			record({ plan: p.id, vm: pick.vm });
			note(`rotation proposed plan ${p.id} for ${pick.vm} (${pick.reason}; ${p.status})`);
			if (p.status === "approved") {
				// RESTORE_POLICY=auto: the broker starts its own plan. A 423 (lock busy) leaves it approved: the console's runner
				// (key console-…) and the next minute's start retry it until its run window lapses.
				try { await d.plans.execute(p.id); } catch (e) { note(`rotation plan ${p.id} not started yet: ${oneLine((e as Error)?.message ?? e, 200)}`); }
			}
		} catch (e) { note(`rotation tick failed: ${oneLine((e as Error)?.message ?? e, 200)}`); }
	}
	/** Start the rotation's own policy-approved plan if it is still approved (a 423 earlier); called by the broker each minute. */
	async function startApproved(): Promise<void> {
		for (const p of d.plans.restorePlans()) {
			if (p.verb !== "restore_test" || p.status !== "approved" || typeof p.resolved?.rotation !== "string" || d.policy() !== "auto") continue;
			try { await d.plans.execute(p.id); } catch { /* retried next minute */ }
		}
	}
	/** GET /v1/restores. */
	async function view() {
		const t = now(), td = new Date(t);
		let vms: any[] = [], cands: { name: string; uuid: string }[] = [], listError: string | null = null;
		try { const c = await candidates(); vms = c.vms; cands = c.cands; } catch (e) { listError = oneLine((e as Error)?.message ?? e, 200); }
		const st = readState();
		const sl = slotState(td);
		const rows = cands.map((c) => {
			const all = ledger.read(c.uuid);
			// Ruling P: skipped slots are not runs: kept out of runs, last_run and the proof; the newest is shown as `skip`.
			const runs = all.filter((r) => r.outcome !== "skipped");
			const lastSkip = all.filter((r) => r.outcome === "skipped").at(-1) ?? null;
			const oks = runs.filter((r) => r.outcome === "ok");
			const lastOk = oks.at(-1) ?? null, last = runs.at(-1) ?? null;
			return {
				vm: c.name, uuid: c.uuid, last_ok_at: lastOk?.at ?? null,
				// Ruling P: the newest skipped slot, when it is newer than the last run: its time, rotation week and fixed code.
				skip: lastSkip && (!last || lastSkip.at > last.at) ? { at: lastSkip.at, week: lastSkip.rotation, code: SKIP_CODES.includes(lastSkip.skip as SkipCode) ? lastSkip.skip : "other", plan: /^p-[a-z0-9]{10,40}$/.test(lastSkip.plan) ? lastSkip.plan : null } : null,
				last_run: last ? { at: last.at, outcome: last.outcome, ...(last.step ? { step: last.step } : {}), plan: last.plan, ...(last.reason ? { reason: last.reason } : {}) } : null,
				rpo_s: lastOk?.proof?.restore_point_age_s ?? null, rto_s: rtoOf(lastOk?.proof ?? null),
				age_days: lastOk ? Math.floor((t - Date.parse(lastOk.at)) / 86400_000) : null,
				// For the console's proof card and the digest (Ambitions 1, 2): the last 12 runs, compact.
				runs: runs.slice(-12).map((r) => ({ at: r.at, plan: r.plan, outcome: r.outcome, step: r.step, approval: r.approval, rpo_s: r.proof?.restore_point_age_s ?? null,
					import_s: r.proof?.import_s ?? null, boot_s: r.proof?.boot_s ?? null, shutdown_s: r.proof?.shutdown_s ?? null, rto_s: rtoOf(r.proof),
					throughput_gib_min: r.proof?.throughput_gib_min ?? null, screenshot: r.proof?.screenshot ?? null, chain: r.proof?.chain ?? null })),
			};
		});
		const leftovers = leftoversOf(vms).map((v) => {
			const rec = ledger.copyRecord(String(v.uuid));
			return { uuid: String(v.uuid), name: oneLine(v.name, 120), since: rec?.at ?? st.seen?.[v.uuid] ?? null, power_state: typeof v.power_state === "string" ? v.power_state : null,
				contained: Array.isArray(v.tags) && v.tags.includes("contained"), source: rec?.source ?? null, source_uuid: rec?.source_uuid ?? null, recorded: !!rec };
		});
		// next: a card in hand, else the VM chooseNext would pick and when the rotation next tries.
		const open = rotationPlans(sl.week).find((p) => ["pending", "approved", "executing"].includes(p.status));
		const pick = chooseNext(cands, (u) => ledger.read(u), t, blockedOf(vms, cands), sl.week);
		// Task 4 review M1: the state as structured fields (state card | skipped | scheduled | none, the plan id and its status);
		// `reason` stays as the sentence for display. Readers decide by the fields, never by the sentence.
		let next: { vm: string | null; due_at: string | null; reason: string; state: "card" | "skipped" | "scheduled" | "none"; plan: string | null; plan_status: string | null };
		if (open) {
			const vm = String(open.resolved?.vm ?? "");
			next = { vm, due_at: new Date(t).toISOString(), reason: open.status === "pending" ? `plan ${open.id} waits for the owner's Touch ID` : `plan ${open.id} is ${open.status}`,
				state: "card", plan: open.id, plan_status: open.status };
		} else {
			// Ruling P: when every candidate was refused at its slot this week, the next try is next week's slot.
			const blk = blockedOf(vms, cands);
			const used = weekUsed(sl.week) || (!pick && cands.some((c) => !blk.has(c.uuid)));
			const today = st.week === sl.week ? st.days[sl.today] : undefined;
			const due = nextSlot(td, used, !!today);
			const skip = today?.skipped ? `skipped today (${today.skipped}); tries again ${due.toISOString().slice(0, 10)} ${String(SLOT_HOUR).padStart(2, "0")}:00 local` : null;
			next = { vm: pick?.vm ?? null, due_at: due.toISOString(), reason: skip ?? (pick ? pick.reason : listError ? `the VM list could not be read: ${listError}` : "no long-lived VM can be proven now"),
				state: skip ? "skipped" : pick ? "scheduled" : "none", plan: null, plan_status: null };
		}
		return { policy: d.policy(), next, vms: rows, leftovers, proof_max_age_days: PROOF_MAX_AGE_DAYS, ...(listError ? { error: listError } : {}) };
	}
	return { tick, startApproved, view, ledger };
}

/** The restore points of one VM from `xo-backup.sh list`'s output (xo-vm/xo-backup.mjs prints ONE JSON line: {vm uuid:
 *  [{id, mode, size, timestamp}]}; the last line that starts with "{" is read). points = how many; newest_size = the size of
 *  the newest by timestamp (null when unknown). Throws when the output holds no such JSON (the gate then refuses). */
export function backupListFacts(out: string, uuid: string): { points: number; newest_size: number | null } {
	const line = String(out ?? "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{")).at(-1);
	if (!line) throw new Error("xo-backup.sh list printed no JSON");
	let o: any;
	try { o = JSON.parse(line); } catch { throw new Error("xo-backup.sh list printed JSON that does not parse"); }
	if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("xo-backup.sh list did not print an object");
	const list = Array.isArray(o[uuid]) ? (o[uuid] as any[]).filter((x) => x && Number.isFinite(Date.parse(String(x.timestamp)))) : [];
	const newest = [...list].sort((a, b) => Date.parse(String(b.timestamp)) - Date.parse(String(a.timestamp)))[0];
	const size = Number(newest?.size);
	return { points: list.length, newest_size: Number.isFinite(size) && size >= 0 ? size : null };
}
