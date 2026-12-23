// plans.ts: the broker's write path (PHASE5.md). A change to vmh000 happens only through a PLAN:
//
//   create   POST /v1/plans {verb, args, key, ttl_s}  validated and resolved against XO now (VM uuid,
//            power state, exact spec); the `xo` VM and unknown names are refused; same key → same plan
//   approve  approveOptions(id), then approve(id, assertion) (since roadmap 3.2 stage 2 called only by the broker's own
//            approval page, ceremony.ts POST /ceremony/plans/<id>/options and /approve; the console's /v1 routes answer
//            410): a registered passkey with user verification (Touch ID) must sign a challenge issued for exactly this
//            plan's CONTENT
//            (W0.3: purpose approve:<id>:<planDigest>; the digest is kept as approved_digest and checked at execute)
//   deny     POST /v1/plans/<id>/deny: no passkey needed (denying is always safe)
//   expire   a pending plan past its expiry is expired, lazily, wherever it is read
//   execute  POST /v1/plans/<id>/execute: only an approved, unexecuted plan; takes the operation lock;
//            quick XO actions run inline, builds and patches run as JOBS; executing again returns the
//            same result or job, never a second run
//
// Jobs survive a broker restart: each runs detached (its own process group; the LaunchAgent also sets
// AbandonProcessGroup) through a tiny zsh wrapper that writes the script's exit code to a file. A poller
// (every 5 s, and once at start) settles finished jobs, releases the lock, and marks jobs whose process
// vanished without an exit code as "interrupted". Plans and job logs live in STATE_DIR/plans/.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalJson, planDigest } from "./canonical.ts";
import { SEAL_RE, sealPlan, sealText, sealVerifies } from "./policyseal.ts";
import { ORIGIN_BROKER, verifyStoredAssertion, type Credential, type RetiredCredential, type VerifiedAssertion } from "./webauthn.ts";
import { CONSOLE_ORIGIN, credentialTimeProblem, POLICY_RULES, policyRuleOf } from "./audit.ts";
import { unattendedPatchRefusal } from "./autopilot.ts";
import { checkSetup, describeSetup, EXEC_TIMEOUT_MIN, SETUP_DISTROS } from "./guestops.ts";
import { distroBlocked, loadProfiles } from "./sbxprofiles.ts";
import { ISO_KEY_RE, loadIsoCatalogue } from "./isocatalogue.ts";
import { WINDOW_MAX_VMS, WINDOW_MIN, type Delegations } from "./delegations.ts";
import { parseGuestOpMeta, type Activity, type ActivityRecord } from "./activity.ts";
import { FW_KEY_RE, type FwEntry } from "./firmwarecatalogue.ts";
import { fwLess, type FwComponentName } from "./firmware.ts";
import { pushText } from "./hardware.ts";
import { plansInWindow } from "./history-window.ts";
import { inQuietHours, nextQuietEnd, QUIET_FROM, QUIET_HOLD_MAX_MS, QUIET_TO, quietReason } from "./quiet-hours.ts";
import { COPY_PREFIX, createRestoreLedger, importedUuid, parseRestoreEnd, proofFromLog, RESTORE_CLEANUP_SCRIPT, RESTORE_TEST_SCRIPT, restoreRefusal, ROTATION_KEY_PREFIX, SOURCE_NAME_RE, UUID_RE as RESTORE_UUID_RE, type LedgerEntry, type RestoreFacts } from "./restores.ts";
import { isRestoreCopy, isSandbox, lockVmNameOk, RESTORE_SOURCE_NAME_RULE } from "./vmtags.ts";
import { cleanReason, FW_RESUME_LOOK_TEXT, guestsUpEligible, guestsUpRefusal, guestsUpSummary, MAINT_PUSH_MAX, MAINT_PUSH_TITLE, MAINT_RESUME_GIVEUP_TEXT, MAINT_RESUME_MAX, maintenanceRefusal, maintenanceSummary, readCycleState, readCycleStateAt, resumeDecision, type CycleState, type MaintHw } from "./maintenance.ts";
import {
	appendBiosLedger, BIOS_FINAL_RE, BIOS_HOLD_MAX_MS, BIOS_PUSH_TITLE, BIOS_SCRIPT, biosBudgetMs, biosCycleTag, biosDir, biosExperiments, biosHistory, biosLatestStartText, biosSummary,
	biosGuestsUpNote, buildBiosReport, latestStart, loadBiosCatalogue, lockKindFromLog, parseBiosEnd, readBiosJobState, readCycleDurations, readingsFromLog, type BackoutRule, type BiosCatalogue, type BiosMetrics, type BiosRun, type LedgerReading,
} from "./bios.ts";

// "resuming" (roadmap 2.1, Task 7): a host_maintenance or host_firmware plan whose job died with the Mac (no exit code) and
// whose cycle state says it may go on: the broker re-takes the lock and starts the job's resume (see resumeOrInterrupt).
// It is NOT final; it settles exactly as "executing" when the resumed job ends.
export type PlanStatus = "pending" | "approved" | "denied" | "expired" | "executing" | "resuming" | "done" | "failed" | "interrupted";
export type Plan = {
	id: string; key: string; verb: string; args: Record<string, unknown>;
	resolved: Record<string, unknown>; summary: string; created: string; expires: string; status: PlanStatus;
	// `via` says HOW a plan was approved (E031): "passkey" (the owner's Touch ID), "policy" (create()'s rules) or
	// "autopilot" (createInternal). Code decides from `via`, never from the text of `by`, whose passkey label is free
	// text chosen at registration. Plans approved before `via` existed are read by approvedByPolicy() below.
	// `assertion` (roadmap 3.2, Task 2): the owner's verified passkey assertion, kept exactly as received with its purpose,
	// nonce and the ceremony's origin (keepAssertion below), so the audit chain can prove the owner signed this content.
	// `policy_rule` (fix round 1): which of the broker's policy paths approved it (audit.ts POLICY_RULES). `prior` (fix round 1):
	// the approval a plan had when the broker denied it at run time, kept so the audit keeps the owner's approval evidence.
	decision?: PlanDecision & { prior?: PlanDecision };
	/** Roadmap 3.2 (Task 2): when the plan reached its final status (ISO), stamped by save() on that transition. The audit's
	 *  late replay orders by it, and a final plan WITHOUT it ended before the audit trail began (the genesis record counts it). */
	final_at?: string;
	lapsed?: string; // set when an approval was not used within RUN_WINDOW_MS (status becomes "expired")
	// pidStart: the job process's start time as ps prints it (E033), so a pid reused after a restart is not the job.
	// asked_by (phase 10 stage 4): the conversation that proposed the plan (the caller's as_owner), for the activity log.
	asked_by?: string;
	result?: unknown; job?: { pid: number; pidStart?: string; started: string; finished?: string; exit?: number; log: string; exitFile: string };
	/** R8 (the verbs pushSpec() names: host_firmware, host_maintenance, host_guests_up): how far the job log has been read
	 *  for PUSH lines (bytes) and how many pushes were sent. */
	pushes?: { offset: number; sent: number };
	/** W0.3: planDigest() of the plan at the moment it was approved (by any route: passkey, policy, window, autopilot).
	 *  execute() refuses a plan whose content no longer has this digest, and one approved before the field existed. Plan
	 *  files written before W0.3 simply lack it (still readable). */
	approved_digest?: string;
	/** Task 7: how many times the broker resumed this plan's job after it died with the Mac (at most MAINT_RESUME_MAX). */
	resumes?: number;
	/** Task 7: the owner's Stop of a host_maintenance cycle (who: one line, at most 60 characters). `pid` is the process
	 *  the Stop signal (SIGUSR1) went to, once one was found; while unset, settle() tries again (a Stop in the job's first
	 *  instant). */
	stop?: { at: string; by: string; pid?: number; unsent?: string };
	/** Task 7: the "start guests" card (host_guests_up) the broker proposed by itself for this cycle, and when. */
	guests_up_plan?: string; guests_up_at?: string;
	/** Quiet hours (quiet-hours.ts, owner's rule 2026-12-12): an approved plan that restarts the physical host, approved or
	 *  executed between 21:30 and 09:00, is HELD: it stays "approved" (the owner can still withdraw it), nothing is started
	 *  and no lock is taken, and the broker starts it itself at the first poll at or after `held_until` (the next 09:00 local,
	 *  ISO). `hold_reason` is the line shown with it. Neither is part of planDigest (they are not the approved content).
	 *  While held the plan does not lapse; its RUN_WINDOW_MS counts from held_until. */
	held_until?: string; hold_reason?: string;
	/** Quiet hours (fix round 1, minor 2): when the hold was set (ISO). QUIET_HOLD_MAX_MS is measured from it, not from the
	 *  approval, so a plan approved before 21:30 and held at its first execute after 21:30 keeps its hold on a 12.5 h DST night. */
	held_at?: string;
	/** Roadmap 2.7 (restore_test): the copy the job imported, from its "STEP imported <uuid>" line (uuid as soon as it is
	 *  printed; name once XO lists the copy, then added to the plan's lock: Ruling E); `tries` counts the name look-ups. */
	copy?: { uuid: string; at: string; name?: string; locked?: boolean; tries?: number };
	/** Roadmap 2.2 (host_bios, Task 4): when the first job started (the report's "before" window ends there) and when the
	 *  job's "STEP backout-begin" was first seen (ISO; the ledger's quiet_hours_backout). */
	bios?: { started: string; backout_at?: string };
};

/** Final review item 7: the script's own process among the processes whose command line matched (scriptSearch). A `$( )`
 *  subshell of the script shares its argv, so it matches too; it is a CHILD of a match. Prefer the matches whose parent is
 *  not itself a match (the outermost script), lowest pid first among them; when every match has a matching parent (a cycle
 *  in a damaged listing), the lowest pid. Null when nothing matched. `matched`: the pids of EVERY command-line match, taken
 *  before scriptSearch's start-time filter, so a subshell of an older matching script is never taken for an outermost one.
 *  Pure: scriptSearch reads pid and ppid in one ps call. */
export function pickScriptPid(found: readonly { pid: number; ppid: number }[], matched: readonly number[] = []): number | null {
	if (!found.length) return null;
	const pids = new Set([...found.map((f) => f.pid), ...matched]);
	const outer = found.filter((f) => !pids.has(f.ppid));
	const pool = outer.length ? outer : found;
	return pool.reduce((a, f) => (f.pid < a ? f.pid : a), pool[0].pid);
}
/** A plan's decision (approved, denied or expired). `unverified` (approval follow-up F8): the approval execute() could not
 *  verify, kept for the owner to look at when it refused the plan; never read as an approval (the audit records "none"). */
/** `seal` (approval follow-up 2, P1): on an approval the broker made by itself (via policy or autopilot), the HMAC of
 *  policyseal.ts sealText under the key derived from the broker's audit key; absent when the broker had no audit key. */
export type PlanDecision = { kind: "approved" | "denied" | "expired"; at: string; by?: string; via?: "passkey" | "policy" | "autopilot"; reason?: string; assertion?: KeptAssertion; policy_rule?: PolicyRuleId; seal?: string; unverified?: PlanDecision };
/** Fix round 1 (5): the broker's policy approval paths (audit.ts POLICY_RULES holds the verbs each may approve). */
export type PolicyRuleId = "sandbox-quota" | "window" | "containment" | "restore-rotation" | "autopilot";
/** Fix round 1 (6): the `prior` field for a decision that REPLACES an approval (a run-time denial or a withdrawal): the
 *  approval as it stood, assertion included; nothing when the plan was not approved. Spread into the new decision. */
export function priorOf(p: Pick<Plan, "decision">): { prior?: PlanDecision } {
	const dc = p.decision;
	return dc && dc.kind === "approved" ? { prior: { ...dc } } : {};
}
/** Roadmap 3.2 (Task 2): a verified passkey assertion as a plan keeps it (and the audit record copies it). */
export type KeptAssertion = { credential: string; purpose: string; nonce: string; origin: string; authenticatorData: string; clientDataJSON: string; signature: string };
/** Roadmap 3.2 (Task 2): keep the verified assertion (webauthn.ts verifyAssertion's result) on an APPROVED plan's decision:
 *  the credential's id, the purpose and nonce the challenge was derived from, the ceremony's origin and the three raw fields
 *  exactly as received. The one storing function for every passkey approval (since roadmap 3.2 stage 2 only the broker's own
 *  approval page approves; the console's path was removed in Task 5). Call it after markApproved (which replaces the decision). Throws if the plan is not approved. */
export function keepAssertion(p: Plan, v: VerifiedAssertion, origin: string): void {
	if (!p.decision || p.decision.kind !== "approved") throw new Error(`plan ${p.id} is not approved: no assertion to keep`);
	p.decision.assertion = { credential: v.credential.id, purpose: v.purpose, nonce: v.nonce, origin,
		authenticatorData: v.raw.authenticatorData, clientDataJSON: v.raw.clientDataJSON, signature: v.raw.signature };
}
/** Roadmap 3.2 (Task 2): a plan as it LEAVES the store (every route, the agent, its model): the kept assertion stays in the
 *  plan file (and the audit chain) only. Not secret and not replayable, but it has no use outside the broker. Anything that
 *  is not a plan with an assertion comes back as it is. */
export function withoutAssertion<T>(x: T): T {
	const p = x as any;
	if (!p || typeof p !== "object" || !p.decision || typeof p.decision !== "object") return x;
	const prior = p.decision.prior && typeof p.decision.prior === "object" ? p.decision.prior : null;
	// F8: an approval execute() refused as unverifiable is kept as decision.unverified: its assertion stays in the file too.
	const unv = p.decision.unverified && typeof p.decision.unverified === "object" ? p.decision.unverified : null;
	if (!("assertion" in p.decision) && !(prior && "assertion" in prior) && !(unv && "assertion" in unv)) return x;
	const { assertion: _a, ...dc } = p.decision;
	if (prior) { const { assertion: _b, ...pr } = prior; dc.prior = pr; } // fix round 1 (6): the kept prior approval too
	if (unv) { const { assertion: _c, ...uv } = unv; dc.unverified = uv; }
	return { ...p, decision: dc };
}
// canonicalJson and planDigest moved to canonical.ts (roadmap 3.2, Task 2: audit.ts needs them without this module's
// import graph); re-exported here so every caller keeps importing them from plans.ts.
export { canonicalJson, planDigest };
/** W0.3: the refusal texts (the brief's words; the self-test and the autopilot match them). */
export const BINDING_CHANGED = "plan changed after approval";
export const BINDING_OLD = "approved under the old binding: propose again";

type Deps = {
	stateDir: string; scripts: string; env: NodeJS.ProcessEnv;
	vmByName: (name: string) => Promise<any>; vms: () => Promise<any[]>;
	xoPost: (rel: string, body?: unknown) => Promise<any>; invalidate: () => void;
	/** `opts` (phase 13, ruling R3): written into owner.json as with-ops-lock.sh --maintenance / --vm would; only
	 *  host_firmware passes it. The takeover rule does not read it. */
	lockAcquire: (holder: string, op: string, opts?: { kind?: "maintenance"; vms?: string[] }) => { ok: boolean; reason?: string };
	lockRelease: (holder: string) => boolean;
	/** Points this holder's lock record at `pid`; true only when the record was this holder's and was rewritten (fix round 2, I-A). */
	lockSetPid: (holder: string, pid: number) => boolean;
	/** Verify the owner's assertion for `purpose` (throws on anything wrong). Returns the verified assertion (credential,
	 *  purpose, nonce, raw fields: roadmap 3.2) and the origin its ceremony ran at, which approve() keeps on the plan. */
	//  Roadmap 3.2: `origin` names the ceremony's page (the broker's approval page passes ORIGIN_BROKER); without it the
	//  dependency uses ORIGIN_BROKER too since stage 2 (Task 5), and the passkey store refuses every other origin.
	verifyApproval: (assertion: any, purpose: string, origin?: string) => VerifiedAssertion & { origin: string };
	approvalOptions: (purpose: string, origin?: string) => unknown;
	logmd: (text: string) => Promise<void>; scrub: (s: string) => string;
	VerbError: new (status: number, message: string) => Error;
	/** Sandbox VMs (tag `sandbox`) with owner, vCPUs, memory and disk, for the quotas (PHASE7.md S4). */
	sandboxes: () => Promise<{ name: string; owner: string | null; vcpus: number; memory_gib: number; disk_gib: number }[]>;
	pollMs?: number; // how often to settle jobs (default 5000; 0 = only when poll() is called, for the self-test)
	/** Phase 8: the guard's active finding for a VM (by uuid) in a scope where it acts, if any (guard.ts). */
	guardFinding?: (uuid: string) => { id: string; rule: string; evidence: string } | undefined;
	/** This site's LAN (site.conf): static VM addresses are <lanPrefix>.x/24; `reserved` are always in use (gateway, dom0, XO). */
	site: { lanPrefix: string; reserved: string[] };
	/** The shell that runs job wrappers (default /bin/zsh). Only the self-test changes it, to make a spawn fail (E030). */
	jobShell?: string;
	/** The ps program (default /bin/ps). Only the self-test changes it, to a stub that cannot answer (final review I1). */
	psCmd?: string;
	/** Phase 10 stage 3: delegated windows (delegations.ts). Without it vm_delegate is refused and no window applies. */
	delegations?: Delegations;
	/** The Xen Orchestra VM's address (site.conf): xo can never be put in a window. */
	xoAddr?: string;
	/** Phase 10 stage 4: the per-VM activity log (activity.ts). Without it no record is written. */
	activity?: Activity;
	/** Phase 10 stage 5: is an XO backup job running now? A change on the Xen Orchestra VM never starts during one; an
	 *  answer that cannot be had counts as "running" (fail closed). Without it a change on xo is refused at execute. */
	backupRunning?: () => Promise<boolean>;
	/** Phase 13 (host_firmware). Every one is optional: without it the verb refuses (fail closed). */
	/** The firmware catalogue (firmwarecatalogue.ts; throws when invalid) and a component's running version read FRESH
	 *  (firmware.ts runningVersion; null when it cannot be read, the H240's when the monitor's reading is over 15 min old). */
	firmware?: { catalogue: () => Record<string, FwEntry>; runningVersion: (c: FwComponentName) => Promise<string | null> };
	/** The hardware monitor (hardware.ts): its findings, open episodes and when its last complete tick was; null when the
	 *  monitor does not run in this broker. */
	hardwareStatus?: () => HwGate | null;
	/** The data behind GET /v1/backups: XO's backup jobs (kind "vm" for VM jobs) and the newest runs (any job). Throws when
	 *  XO cannot be read. */
	backups?: () => Promise<{ jobs: { name: string; kind: string }[]; recent_runs: { job: string; status: string; started: string }[] }>;
	/** Why the ops lock is held now (another plan, a script under with-ops-lock.sh, the monthly patch run), or null when free. */
	lockHeld?: () => string | null;
	/** R8: the broker's push sender (push.ts, as the hardware monitor uses it; it scrubs site values). Without it the PUSH
	 *  lines of a firmware job are read and dropped (the offset still moves, so nothing is sent late). */
	push?: (prio: 0 | 2, title: string, text: string) => Promise<void>;
	/** Approval follow-up F8: the passkeys' public keys, registered (`live`) and retired, that execute() re-verifies a kept
	 *  passkey approval against. Throws when they cannot be read. Without it a passkey-approved plan is not started (503). */
	approvalCredentials?: () => { live: Credential[]; retired: RetiredCredential[]; retiredError?: string };
	/** Fix round (review I3): true when the audit chain already holds a FINAL record of this plan id (audit.ts covers). A plan
	 *  that ended once never runs again, whatever its file says now (a replay). Without it only the file's own final_at counts. */
	alreadyFinal?: (id: string) => boolean;
	/** Approval follow-up 2 (P1): the policy seal key (policyseal.ts deriveSealKey of the broker's audit key), read at each
	 *  approval and each execute; null or absent when the broker started without an audit key: policy approvals are then
	 *  made unsealed, and execute() accepts an unsealed one only when THIS store made it (kept in memory, see markApproved).
	 *  A getter, never a value in `env` (a job inherits env). */
	sealKey?: () => Buffer | null;
	/** W0.6: where a plan's intermediate steps are written (one scrubbed line each; default: the broker's stdout log).
	 *  Only the self-test sets it, to read them back. */
	note?: (line: string) => void;
	/** W0.6 (snapshot_delete): XO's VM snapshots read FRESH (never the broker's 10 s cache): uuid, name and the VM each belongs
	 *  to; throws when XO cannot be read. Without it, or without xoDelete, the verb is refused (fail closed). */
	snapshots?: () => Promise<{ uuid: string; name_label?: unknown; $snapshot_of?: unknown }[]>;
	/** W0.6: an XO REST DELETE (path built here from a checked snapshot uuid only). */
	xoDelete?: (rel: string) => Promise<unknown>;
	/** The Xen Orchestra VM's uuid (site.conf SITE_XO_UUID; "" when unset): no snapshot of it is deleted through a plan. */
	xoUuid?: string;
	/** W0.6: the wait between the re-reads that prove a deleted snapshot is gone (default 2000 ms; the self-test sets 0). */
	snapshotGoneWaitMs?: number;
	/** Wave 1.1: one history marker (metrics.ts, kind "plan") when a plan reaches a final state; the label is
	 *  "<verb> <status>" only (never the summary: it can hold VM names and guest text). Without it nothing is marked. */
	mark?: (label: string) => void;
	/** Roadmap 3.2 (Task 2): the audit trail's hook (audit.ts onPlanFinal), called by save() once per transition INTO a final
	 *  status (done, failed, denied, expired or lapsed, interrupted), after the file is renamed into place. It must not throw
	 *  (a failure is caught here as well): an audit failure never stops a plan settling. Without it nothing is recorded. */
	onPlanFinal?: (p: Plan) => void;
	/** Quiet hours: the clock (ms since the epoch) for proposal and approval times, expiry, lapse and the quiet-hours hold.
	 *  Default Date.now; only the self-test sets it. Other timestamps (job start and finish, hardware freshness) stay real. */
	now?: () => number;
	/** Quiet hours: true switches the hold off (broker.ts sets it from QUIET_HOURS_OFF=1 at start; the self-test's world()
	 *  sets it so no other check depends on the hour it runs at). Anything but true enforces quiet hours (fail closed). */
	quietOff?: boolean;
	/** Roadmap 2.7 (restore proof). R1: the policy switch, read at each decision (broker.ts: RESTORE_POLICY=auto exactly);
	 *  without it, "owner". */
	restorePolicy?: () => "auto" | "owner";
	/** R7 / Ruling F: the VM's restore points and newest size (xo-backup.sh list), its disk use and the SR's figures. Throws
	 *  when they cannot be read. Without it restore_test is refused (fail closed). */
	restoreFacts?: (uuid: string) => Promise<RestoreFacts>;
	/** Ruling E: add VM names to this holder's lock record (owner.json "vms"); true only when the record was this holder's and
	 *  was rewritten. Without it the copy is not named in the lock (the guard then sees an unowned copy). */
	lockAddVms?: (holder: string, vms: string[]) => boolean;
	/** Roadmap 2.7 (Task 2 final): the copy's other-config "restore-test-plan" stamp (the plan id whose run isolated it), read
	 *  fresh; null when the copy has none; throws when it cannot be read. Without it restore_cleanup is refused (fail closed). */
	restoreCopyStamp?: (copyUuid: string) => Promise<string | null>;
	/** Fix round 1 (review I1): drop only the VM-list entry of the broker's XO cache (broker.ts: cache.delete("vms")), for the
	 *  restore copy scan; without it the scan falls back to invalidate() (the whole cache). */
	invalidateVms?: () => void;
	/** Fix round 1: RESTORE_OFF=1 in the broker's environment: both restore verbs refuse ("restores off"). */
	restoresOff?: boolean;
	/** Roadmap 2.2 (host_bios, Task 4). Without it host_bios is refused (fail closed).
	 *  read: the BIOS ACTIVE (Systems/1/Bios/) and PENDING (Systems/1/bios/Settings/) value of the catalogue's setting, read
	 *  LIVE from the iLO with the read-only monitor account (Ruling E: never cached for a gate); throws or gives null when it
	 *  cannot be read. lockSetKind: broker.ts lockSetKind (this holder's own lock record, maintenance <-> job, in place:
	 *  Ruling B); without it a job's watch backs out (the job waits 60 s for the change). metrics: the metrics store for the
	 *  report and the card's "now" figures (null when the store is off). catalogue: the BIOS catalogue (default the tracked file). */
	bios?: {
		read: () => Promise<{ active: string | null; pending: string | null }>;
		lockSetKind?: (holder: string, kind: "maintenance" | "job") => boolean;
		metrics?: () => BiosMetrics | null;
		catalogue?: () => BiosCatalogue;
	};
};
/** What host_firmware needs from the hardware monitor (broker.ts builds it from hardware.ts status() and openEpisodes()).
 *  host_reachable (roadmap 2.1, ruling 14): hardware.ts hostReachable(): true only when the last tick's probes are fresh,
 *  the power is On and dom0 or XAPI answered; false when fresh and not; null when there is no fresh reading. Only the
 *  host_maintenance and host_guests_up gates read it (they refuse unless it is true); firmwareGate does not. */
export type HwGate = { running: boolean; enabled: boolean; last_complete_tick: string | null; findings: { key: string; level: string; text?: string }[]; a1_open: boolean; a2_open: boolean; host_reachable: boolean | null };
/** Phase 13: a host-reboot firmware update needs a successful VM backup this recent (owner's design, 26 h: a nightly job plus slack). */
export const FW_BACKUP_MAX_AGE_MS = 26 * 3600_000;
/** Phase 13: the hardware monitor's readings count as "latest" for a host reboot only when its last complete tick is this recent
 *  (it ticks every 30 s; a stalled or disabled monitor shows no findings, which must not read as "nothing wrong"). */
export const FW_HW_FRESH_MS = 10 * 60_000;
/** Phase 13: the card text for a host reboot (the owner's words in the design, verbatim). */
export const FW_HOST_REBOOT_TEXT = "host reboot: every running guest is shut down and restarted (about 25 min; Sentinel heartbeat gaps)";
/** The host plans (roadmap 2.1): while any of them is executing or resuming, no new host_maintenance or host_firmware plan
 *  starts (fix round 1, M4). */
// Roadmap 2.2: host_bios too (its experiment and its back-out are host cycles).
const HOST_CYCLE_VERBS: ReadonlySet<string> = new Set(["host_maintenance", "host_firmware", "host_guests_up", "host_bios"]);
/** R8: a firmware job's pushes. firmware-apply.sh's push() prints "PUSH <text>" (normal priority) or "PUSH! <text>"
 *  (emergency: a failure, or a host that did not come back); only lines that START that way count. At most FW_PUSH_MAX per
 *  job (a runaway loop must not flood the owner's phone), at most FW_PUSH_READ bytes of new log read per pass. */
export const FW_PUSH_MAX = 10, FW_PUSH_READ = 1024 * 1024, FW_PUSH_TITLE = "Firmware update";
const FW_PUSH_RE = /^PUSH(!?) (.+)$/;
/** Which plans' job logs are read for PUSH lines, with the push title and the cap per plan (ruling 13): host_firmware as in
 *  phase 13 (FW_PUSH_TITLE, FW_PUSH_MAX); host_maintenance and host_guests_up as maintenance (MAINT_PUSH_TITLE,
 *  MAINT_PUSH_MAX: a multi-day power-off sends reminders). Every other verb: null, its log is never read for pushes (a
 *  guest's output could otherwise reach the owner's phone). */
export function pushSpec(verb: string): { title: string; max: number } | null {
	if (verb === "host_firmware") return { title: FW_PUSH_TITLE, max: FW_PUSH_MAX };
	if (verb === "host_maintenance" || verb === "host_guests_up") return { title: MAINT_PUSH_TITLE, max: MAINT_PUSH_MAX };
	// Roadmap 2.2: a BIOS experiment's job pushes at its start, a back-out and its end (bios-apply.sh push), under its own title.
	if (verb === "host_bios") return { title: BIOS_PUSH_TITLE, max: MAINT_PUSH_MAX };
	return null;
}
/** Why the latest VM backup does not allow a host reboot, or null when it does: the newest run of any job of kind "vm"
 *  (XO's backup log, newest first in /v1/backups but sorted again here) must be exactly "success" and have started within
 *  FW_BACKUP_MAX_AGE_MS. A run still pending or running is not a success (a reboot would cut it off). Pure, for the self-test. */
export function vmBackupRefusal(b: { jobs?: unknown; recent_runs?: unknown } | null | undefined, now: number): string | null {
	const jobs = Array.isArray(b?.jobs) ? (b!.jobs as any[]) : null, runs = Array.isArray(b?.recent_runs) ? (b!.recent_runs as any[]) : null;
	if (!jobs || !runs) return "the backup data could not be read";
	const vmJobs = new Set(jobs.filter((j) => j && j.kind === "vm" && typeof j.name === "string").map((j) => j.name));
	if (!vmJobs.size) return "XO lists no VM backup job";
	const vmRuns = runs.filter((r) => r && vmJobs.has(r.job) && Number.isFinite(Date.parse(String(r.started))))
		.sort((x, y) => Date.parse(String(y.started)) - Date.parse(String(x.started)));
	const last = vmRuns[0];
	if (!last) return "no VM backup run is in XO's recent backup log";
	const age = now - Date.parse(String(last.started)), when = String(last.started).slice(0, 16).replace("T", " ");
	if (String(last.status) !== "success") return `the latest VM backup run (${when} UTC) is ${String(last.status).slice(0, 20) || "of unknown status"}, not a success`;
	if (age > FW_BACKUP_MAX_AGE_MS) return `the latest successful VM backup run started ${when} UTC, more than ${FW_BACKUP_MAX_AGE_MS / 3600_000} h ago`;
	return null;
}

const DISTROS = new Set(["rocky9", "rocky10", "arch"]);
/** Sandboxes also come as Ubuntu 24.04. A long-lived VM does not: monthly patching and the VM setup know no Ubuntu. */
const SANDBOX_DISTROS = new Set([...DISTROS, "ubuntu2404"]);
export const LIMITS = { vcpus: [1, 8], memory_gib: [1, 32], disk_gib: [10, 200] } as const; // per-VM sanity caps; change here
// The same rule as scripts/new-vm.sh and scripts/sandbox-op.sh (3-32 characters, a letter first, a letter or digit
// last): a wider rule here let a plan the owner approved with Touch ID fail in the script afterwards (E018).
const NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const NAME_RULE = "name: 3-32 lower-case letters, digits or dashes, starting with a letter and not ending in a dash";
// An approval is for "now": an approved plan must START within this window, or it lapses (status "expired").
// It bounds what a lost wake-up signal can do (the agent would otherwise find the approval at the plan's
// expiry, up to a day later) and covers the agent's 30 min of retries while the operation lock is busy.
export const RUN_WINDOW_MS = 45 * 60_000;
// Sandbox quotas (owner's decision S4, 2026-11-30): all sandboxes together, and per owning agent.
export const QUOTA = { total: { vcpus: 16, memory_gib: 64, disk_gib: 600 }, owner: { vcpus: 8, memory_gib: 32, disk_gib: 300 } } as const;
// Approval policy (S5): these run without the owner's Touch ID when inside the quota; everything else waits.
// F16 (security scan 2026-12-02, owner's decision): ONLY for the caller's OWN sandboxes. The administrator ("ops")
// creating for, or resetting, ANOTHER owner's sandbox waits for the owner's Touch ID: text planted by one owner's sandbox
// (its guest agent's strings, its command output) must not be able to steer a model into wiping or growing another
// owner's sandboxes without a person deciding. create() checks `resolved.by === resolved.owner`.
const POLICY_APPROVED = new Set(["sandbox_create", "sandbox_reset"]);
/** Host-wide owner verbs whose unapproved card always lives 24 h (create()), whatever ttl_s asks. */
const OWNER_DAY_VERBS = new Set(["host_firmware", "host_maintenance", "host_guests_up", "restore_test", "restore_cleanup", "host_bios"]);
// F16: the most an administrator's cross-owner sandbox_exec plan may carry (the command and its working directory are
// shown to the owner in full before Touch ID; the agent runs exactly these, once).
// B2 (review of 2026-12-02): EXEC_COMMAND_MAX is also what the approval card shows: the whole command, never a cut one.
const EXEC_COMMAND_MAX = 2000, EXEC_CWD_MAX = 300;
/** Windows vm_exec (phase 10 stage 6): the default directory (the gate's work folder) and the rule for a given one: a
 *  drive path, no spaces (the gate splits its request on them), no quotes, wildcards, redirection or control characters.
 *  The gate on the guest checks the same shape again. */
const WIN_EXEC_CWD = "C:\\ProgramData\\vmh-agent\\work";
const WIN_CWD_RE = /^[A-Za-z]:\\[^\s"'*?<>|\u0000-\u001f\u007f]*$/;
/** B2: characters that can make the text the owner sees differ from what runs: control characters other than line feed
 *  and tab (\p{Cc}), invisible format characters (\p{Cf}: bidi overrides and isolates U+202A-202E and U+2066-2069, zero
 *  widths U+200B-200F, U+FEFF, …) and the Unicode line and paragraph separators. A command or cwd holding any is refused. */
const EXEC_UNSHOWABLE = /[\u2028\u2029\p{Cf}]|(?![\n\t])\p{Cc}/u;
export const execTextShowable = (t: string) => !EXEC_UNSHOWABLE.test(t);
export const OWNER_RE = /^[a-z][a-z0-9-]{0,30}$/;
// n3 (review of 2026-12-02): the agent's own system conversations are named "triage" and "watch". Neither may own or act
// on sandboxes: "triage" reads every owner's sandboxes (without their guest text), so an owner of that name would see
// the others'; "watch" runs the duties. Refused as as_owner for sandbox work and as a new sandbox's owner.
export const RESERVED_OWNERS: ReadonlySet<string> = new Set(["triage", "watch"]);
// The administrator (owner's decision, 2026-11-30): the agent's main conversation "ops" may create sandboxes for any
// owner and reset or destroy any owner's sandbox. No other conversation can be called "ops" (the name is the root's).
export const ADMIN_OWNER = "ops";
// The broker's own autopilot plans (createInternal): verbs no caller can propose (resolve() refuses them), and a key
// prefix no caller may use (F06). An internal plan is recognised by its verb, which create() can never produce.
const INTERNAL_VERB_RE = /^rb_(start|reboot|service|backup|snapshot|patch)$/;
const INTERNAL_KEY_PREFIX = "autopilot-";
const isInternal = (p: { verb: string }) => INTERNAL_VERB_RE.test(p.verb);
// Job output is guest-derived text (patch-linux.sh embeds guest output in its last line) of any size, and the broker's
// scrub() has patterns with quadratic worst cases that run on the single event loop (F05). So output is CUT to the
// kept size plus a margin BEFORE it is scrubbed; the margin lets a known secret that straddles the final cut still be
// matched whole. Cutting can split a private key: a BEGIN marker with no END after it is redacted to the end of the
// text, and an END marker with no BEGIN before it is redacted from the start. (The PEM marker is built from parts so
// this file never holds a literal key header: the workspace's secret-shield hook would rightly refuse it.)
const CUT_MARGIN = 4096;
const CUT_EDGE = 2048; // dropped at a cut edge after scrubbing: longer than any known (Keychain) value the broker redacts
const PEM_KIND = "[A-Z ]{0,40}" + "PRIV" + "ATE KEY-----";
const PEM_BEGIN = new RegExp(`-----BEGIN ${PEM_KIND}`, "g"), PEM_END = new RegExp(`-----END ${PEM_KIND}`, "g");
const KEY_CUT = "[REDACTED:private-key]";
const JOB_VIEW_MAX = 16_000; // characters of job output jobView returns (the agent shows its last 15 lines)
// A job log is never read whole (scan-F14: finding F14 of the 2026-12-02 security scan, not the earlier audit's F14 in
// agent/src/sandbox.ts): it holds guest output of any size, and a log longer than Node's longest string
// (about 512 MiB) made every poll throw, so its plan, and the plans listed after it, never settled; a log of very many
// lines could also (probably; not tested) abort the broker in split(). Only a bounded window at the END of the log is read:
//   LAST_LINE_WINDOW for settle(), which judges the START of the last line (the status token, the first 300 characters):
//     the scripts' own last lines are short, and a guest-filled *_FAILED line of up to 4 MiB is still read from its start.
//   JOB_VIEW_WINDOW for jobView(), which keeps at most JOB_VIEW_MAX + CUT_MARGIN (20,096) characters of the end: 64 KiB
//     decodes to at least 21,845 UTF-16 units, so the kept text is normally the same as from the whole log (a log that
//     ends in kilobytes of white space shows less; scrubCut's alreadyCut keeps that case safe).
export const LAST_LINE_WINDOW = 4 * 1024 * 1024;
const JOB_VIEW_WINDOW = 64 * 1024;
// settle()'s last line when the window holds no line break before it: the line began before the window, so its start
// cannot be judged. It never matches a success token, so such a job settles as failed (fail closed): a mid-line
// fragment that happens to begin with PATCH_OK must never count as the script's verdict.
export const LAST_LINE_UNREAD = `[the job log's last line starts more than ${LAST_LINE_WINDOW / 1024 / 1024} MiB before its end; not read]`;
/** The last `max` bytes of a file, decoded as UTF-8, and whether that is the whole file. When it is not, the text begins
 *  at an arbitrary byte: inside a line, maybe inside a character. One descriptor, so the size and the read agree; a short
 *  read (the file shrank meanwhile) returns what was read. Memory and time are bounded by `max`, whatever the file's size. */
function readLogTail(path: string, max: number): { text: string; whole: boolean } {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size, start = Math.max(0, size - max), buf = Buffer.alloc(size - start);
		let n = 0;
		while (n < buf.length) { const r = readSync(fd, buf, n, buf.length - n, start + n); if (r === 0) break; n += r; }
		return { text: buf.toString("utf8", 0, n), whole: start === 0 };
	} finally { closeSync(fd); }
}
/** The job log's last line exactly as readFileSync(log).trimEnd().split("\n").slice(-1)[0] gave it (the text after the
 *  last line break once trailing white space is trimmed), read from the final LAST_LINE_WINDOW bytes only (scan-F14). A line
 *  break inside the window means the whole last line is in it. Without one, and short of the file's start, the line
 *  began earlier: LAST_LINE_UNREAD comes back instead of a fragment. */
function lastLogLine(path: string): string {
	const { text, whole } = readLogTail(path, LAST_LINE_WINDOW);
	const t = text.trimEnd(), nl = t.lastIndexOf("\n");
	return whole || nl >= 0 ? t.slice(nl + 1) : LAST_LINE_UNREAD;
}
function firstMatch(re: RegExp, t: string, from = 0): RegExpExecArray | null { re.lastIndex = from; return re.exec(t); }
/** Cut, scrub, and return at most `keep` characters. When the text WAS cut and the cut edge is still raw text, an edge
 *  zone of CUT_EDGE characters at the cut is dropped AFTER scrubbing (REVIEW-2): scrub() cannot redact the part of a
 *  known value that the cut split off (nothing on the far side is left to match), and when redactions shrink the
 *  window the final slice would reach it. When cutWindow() already redacted across the edge (a key split by the cut),
 *  the edge holds only its label and nothing is dropped, so that label stays visible.
 *  `alreadyCut` (scan-F14): the caller read `text` from a window of a larger file, so it was already cut at its `side` edge
 *  however short it is; that edge then gets the same treatment as a cut made here. */
export function scrubCut(text: string, keep: number, side: "head" | "tail", scrub: (s: string) => string, alreadyCut = false): string {
	const w = cutWindow(text, keep, side, alreadyCut);
	const s = scrub(w.text);
	if (!w.cut || w.edgeRedacted) return side === "head" ? s.slice(0, keep) : s.slice(-keep);
	const out = side === "head" ? s.slice(0, Math.max(0, s.length - CUT_EDGE)).slice(0, keep) : s.slice(CUT_EDGE).slice(-keep);
	// plans REVIEW2 N1: when redaction shrank the window below the dropped edge, say so instead of returning "" (which
	// read as "the job printed nothing"). Nothing of the dropped text is shown.
	return out === "" && text !== "" ? "[cut]" : out;
}
/** `text` cut to at most keep + CUT_MARGIN characters (the head or the tail), with keys split by a cut redacted. */
export function cutForScrub(text: string, keep: number, side: "head" | "tail"): string { return cutWindow(text, keep, side).text; }
/** The cut window, whether a cut was made, and whether the cut edge lies inside a key redaction made here. */
function cutWindow(text: string, keep: number, side: "head" | "tail", alreadyCut = false): { text: string; cut: boolean; edgeRedacted: boolean } {
	const cut = alreadyCut || text.length > keep + CUT_MARGIN;
	let t = !cut ? text : side === "head" ? text.slice(0, keep + CUT_MARGIN) : text.slice(-(keep + CUT_MARGIN));
	let edgeRedacted = false;
	const b0 = firstMatch(PEM_BEGIN, t), e0 = firstMatch(PEM_END, t);
	if (e0 && (!b0 || e0.index < b0.index)) { t = KEY_CUT + t.slice(e0.index + e0[0].length); if (side === "tail") edgeRedacted = true; } // END without BEGIN
	let lastEnd = 0;
	for (let m = firstMatch(PEM_END, t); m; m = firstMatch(PEM_END, t, m.index + m[0].length)) lastEnd = m.index + m[0].length;
	const open = firstMatch(PEM_BEGIN, t, lastEnd);
	if (open) { t = t.slice(0, open.index) + KEY_CUT; if (side === "head") edgeRedacted = true; } // BEGIN without END
	return { text: t, cut, edgeRedacted };
}
// Verbs whose VM must not be contained, re-checked at execute (F08): the ones resolve() gates with notContained, the
// autopilot's patch retry, and sandbox_reset (which then needs the owner's Touch ID).
// The plan verbs that act through an XO call inline (no job script on dom0 to refuse a contained VM): re-checked
// once more right before the call (REVIEW-5).
const INLINE_XO_VERBS = new Set(["vm_start", "vm_clean_shutdown", "vm_clean_reboot"]);
/** W0.6: snapshot_delete. A snapshot is named by its uuid (as vm_detail lists it); XO names a backup job's base snapshot
 *  "[XO Backup <job>] <vm>": deleting it breaks the job's chain, so those are the owner's, by hand. The refusal texts are
 *  the controller's rulings, used verbatim (the self-test matches them). */
const SNAP_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SNAP_NOT_THIS_VM = "snapshot does not belong to that VM";
export const SNAP_BACKUP_BASE = "it is an XO backup job's base snapshot (named [XO Backup …]): deleting it breaks the backup chain; only the owner removes it, by hand";
export const SNAP_XO_VM = "it is a snapshot of the Xen Orchestra VM: ask the owner to do it by hand";
/** How many times the snapshot list is read again after the DELETE before the plan is failed as "still there". */
const SNAP_GONE_READS = 5;
/** Roadmap 2.7: why restore_cleanup refuses a copy with no restore-test-plan stamp, and the owner's two ways out. */
/** Roadmap 2.7 (fix round 1): the refusal of both restore verbs while RESTORE_OFF=1. */
export const RESTORES_OFF_TEXT = "restores off (RESTORE_OFF=1 in the broker's environment): no restore test or cleanup runs";
export const STAMP_MISSING_TEXT = "the copy carries no other-config restore-test-plan stamp (its run died before isolation), so the dom0 destroy guard cannot accept it. Two ways out: re-run the isolation with that run's plan id (host/restore-dom0.sh isolate <copy uuid> <source uuid> <plan id>, under the ops lock), then propose restore_cleanup again; or remove the copy by hand, with the owner's OK, after a look";
// Seam review (2026-12-03): sandbox_exec too. A command approved before the sandbox was contained is denied at execute,
// as creation refuses it on a contained sandbox.
// vm_setup and vm_exec (2026-12-03) too: a set-up or command approved before the VM was contained is denied at execute.
const RECHECK_CONTAINED = new Set(["vm_start", "vm_clean_shutdown", "vm_clean_reboot", "patch_vm", "rb_patch", "sandbox_reset", "sandbox_exec", "vm_setup", "vm_exec"]);
/** A process's start time as `ps -o lstart=` prints it (fixed at fork, unchanged by exec), or undefined when ps has no
 *  such process or cannot run. Recorded with a job's pid and compared in poll() (E033). Synchronous, but ps answers
 *  in milliseconds and it runs once per executing job per poll. */
export function processStart(pid: number, ps = "/bin/ps"): string | undefined {
	// A fixed locale and time zone (REVIEW-4): lstart is printed text, and a broker started from a Terminal (another
	// LANG) or after a time-zone change would otherwise read a live job as a different process.
	const r = spawnSync(ps, ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, env: { LC_ALL: "C", TZ: "UTC" } });
	const s = r.status === 0 ? String(r.stdout ?? "").trim() : "";
	return s || undefined;
}
/** Final review I1: what can be said of `pid` as the process that started at `start` (ps lstart text, as processStart
 *  prints it). "same": kill(0) reaches it (or EPERM) AND ps answered with exactly `start`, the only positive proof;
 *  "gone": no such pid, or ps answered with another start (a reused pid); "unknown": ps could not answer (non-zero exit,
 *  its 5 s timeout, or the process ended between the two reads), or no start was recorded to compare with. */
export function pidState(pid: unknown, start: string | undefined, ps = "/bin/ps"): "same" | "gone" | "unknown" {
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return "gone";
	try { process.kill(pid, 0); } catch (e: any) { if (e?.code !== "EPERM") return "gone"; }
	if (!start) return "unknown";
	const now = processStart(pid, ps);
	if (now === undefined) return "unknown";
	return now === start ? "same" : "gone";
}
/** True when nobody's passkey approved this plan (policy or autopilot). A plan saved before `via` existed (it can
 *  still be approved and unstarted for RUN_WINDOW_MS after an upgrade) is read from its text as before, except that
 *  a text ending in a passkey fingerprint "(xxxx:xxxx:xxxx:xxxx)" is the owner's, whatever its label says. */
function approvedByPolicy(p: Plan): boolean {
	const via = p.decision?.via;
	if (via) return via !== "passkey";
	const by = String(p.decision?.by ?? "");
	return by.startsWith("policy") && !/\([0-9a-f]{4}(?::[0-9a-f]{4}){3}\)$/.test(by);
}

/** Approval follow-up F8: the console's stage-1 origin, accepted on a kept approval only when it is dated before deploy 2
 *  (CONSOLE_ORIGIN_UNTIL, when the console's approve route was removed); every later passkey approval is the broker page's. */
export { CONSOLE_ORIGIN }; // audit.ts holds the one literal (fix round: no duplicate)
export const CONSOLE_ORIGIN_UNTIL = "2026-12-13T18:54:48Z";
/** F8: the fixed push when execute() refuses a plan whose approval does not verify (no plan id, verb or VM name). */
export const UNVERIFIED_PUSH_TITLE = "Plan refused";
export const UNVERIFIED_PUSH_TEXT = "An approved plan's approval could not be verified, so it was refused and nothing ran. Open the console.";
/** F8: why this APPROVED plan's approval does not hold up, or null when it does. Read from the plan file as it stands, so a
 *  hand edit of `decision` (which needs only write access to the state folder) cannot make a plan run:
 *    - approved by policy (approvedByPolicy: via policy or autopilot, or an old text-only decision): the rule id
 *      (policyRuleOf: the stored one, else derived from the verb) must be one of audit.ts POLICY_RULES AND be allowed to
 *      approve this verb; a verb no rule may approve (an owner-only verb) is refused;
 *    - approved by the owner's passkey: the kept assertion must verify (verifyStoredAssertion) for purpose
 *      approve:<id>:<the plan's CURRENT content digest>, at ORIGIN_BROKER (or the console's stage-1 origin for an approval
 *      dated before CONSOLE_ORIGIN_UNTIL), with a credential from the store or the retired file, registered and not yet
 *      retired at the decision's time (audit.ts credentialTimeProblem, the audit verifier's own rule).
 *  `creds` reads the passkeys; it throws (or is absent) when they cannot be read: that is NOT a verdict, and the caller answers
 *  503 without touching the plan. Pure apart from calling `creds`; exported for the self-test. */
export function approvalProofRefusal(p: Plan, creds: (() => { live: Credential[]; retired: RetiredCredential[]; retiredError?: string }) | undefined): { why: string } | { unavailable: string } | null {
	const dc = p.decision;
	if (!dc || dc.kind !== "approved") return { why: "it is not approved" };
	if (approvedByPolicy(p)) {
		const rule = policyRuleOf(p.verb, dc.via, dc.policy_rule);
		if (!Object.hasOwn(POLICY_RULES, rule)) return { why: `its policy approval names no policy path of the broker (${String(dc.policy_rule ?? dc.via ?? "none").replace(/[^\w-]/g, "").slice(0, 30)})` };
		if (!POLICY_RULES[rule](p.verb)) return { why: `policy ${rule} cannot approve ${p.verb}: it needs the owner's passkey` };
		return null;
	}
	const a = dc.assertion as Partial<KeptAssertion> | undefined;
	const str = (x: unknown) => typeof x === "string" && x.length > 0 && x.length <= 16384;
	if (!a || typeof a !== "object" || ![a.credential, a.purpose, a.nonce, a.origin, a.authenticatorData, a.clientDataJSON, a.signature].every(str)) {
		return { why: "it is marked approved by the owner's passkey, but no complete passkey assertion is kept" };
	}
	const at = typeof dc.at === "string" ? Date.parse(dc.at) : NaN;
	if (a.origin !== ORIGIN_BROKER && !(a.origin === CONSOLE_ORIGIN && Number.isFinite(at) && at < Date.parse(CONSOLE_ORIGIN_UNTIL))) {
		return { why: "its passkey approval was not made on the broker's approval page" };
	}
	const purpose = `approve:${p.id}:${planDigest(p)}`;
	if (a.purpose !== purpose) return { why: "its passkey approval is not for this plan's current content" };
	if (!creds) return { unavailable: "no passkey verifier in this plan store" };
	let c: { live: Credential[]; retired: RetiredCredential[]; retiredError?: string };
	try { c = creds(); } catch (e: any) { return { unavailable: `the passkeys cannot be read (${String(e?.message ?? e).slice(0, 120)})` }; }
	const live = (c.live ?? []).find((x) => x.id === a.credential);
	const cred: Credential & { retired_at?: string } | undefined = live ?? (c.retired ?? []).find((x) => x.id === a.credential);
	// A retired file that cannot be read is no verdict on a passkey the store does not hold (it may be in that file).
	if (!cred && c.retiredError) return { unavailable: `the retired passkey file cannot be read (${c.retiredError})` };
	if (!cred) return { why: "the passkey that approved it is neither registered nor retired" };
	if (!verifyStoredAssertion({ authenticatorData: a.authenticatorData!, clientDataJSON: a.clientDataJSON!, signature: a.signature! }, cred, purpose, a.nonce!, a.origin!)) {
		return { why: "the owner's passkey signature does not verify for this plan's content" };
	}
	const tp = credentialTimeProblem(live ? { created: live.created } : cred, typeof dc.at === "string" ? dc.at : null);
	return tp ? { why: tp.why } : null;
}

export function createPlans(d: Deps) {
	const PS = d.psCmd ?? "/bin/ps";
	/** Quiet hours: the clock this store decides with (see Deps.now), and whether the hold is enforced. */
	const now = (): number => (d.now ? d.now() : Date.now());
	const quietOff = d.quietOff === true;
	/** Task 7: is `pid` still the process that started at `start`? Fails OPEN towards "alive": a ps that cannot answer
	 *  (or a plan from before pidStart existed, where only kill(0) decides) counts as alive, so a doubtful reading never
	 *  starts a second job beside a live one. Final review I1: use it ONLY where "alive" blocks something (a resume, a
	 *  start-guests proposal); never to pick a process to signal or to point the lock at (pidProven). */
	const pidIs = (pid: unknown, start: string | undefined): boolean => pidState(pid, start, PS) !== "gone";
	/** Final review I1: positive proof that `pid` is the process that started at `start`: ps must answer with that exact
	 *  start. Every signal target (the owner's Stop is SIGUSR1, whose default action ENDS a process that does not trap it)
	 *  and every lock re-point uses this; a ps that cannot answer proves nothing, so nothing is sent and the next poll
	 *  tries again (a reused pid after a Mac restart is then never hit). */
	const pidProven = (pid: unknown, start: string | undefined): boolean => pidState(pid, start, PS) === "same";
	const dir = join(d.stateDir, "plans");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = (id: string) => join(dir, `${id}.json`);
	// Atomic write (E004): a plain writeFileSync truncates first, so a power cut, a kill or a full disk left an empty or
	// partial plan file, and one unreadable file stopped every listing, proposal, autopilot run and poll. The text goes
	// to <id>.json.tmp (not matched by the p-*.json listing), is flushed to disk, then renamed over the plan.
	// Wave 1.1: save() is the one place every status change passes through (about twenty sites set a final status), so the
	// history marker is made here: when the status being written is final and the file on disk held another status (or no
	// file), exactly once per transition, after the rename. A marker failure never stops a save.
	const FINAL = new Set<string>(["done", "failed", "denied", "expired", "interrupted"]);
	const save = (p: Plan) => {
		const target = file(p.id), tmp = `${target}.tmp`;
		let was: unknown;
		// The status on disk before this write: read whenever the new one is final (the transition decides the history
		// marker, the final_at stamp and the audit hook). Roadmap 3.2: no longer only when a marker store is wired.
		if (FINAL.has(p.status)) { try { was = JSON.parse(readFileSync(target, "utf8"))?.status; } catch { was = undefined; } }
		const transition = FINAL.has(p.status) && was !== p.status;
		// Roadmap 3.2 (Task 2): the moment the plan became final, stamped once (a final-to-final change keeps the first).
		if (transition && !p.final_at) p.final_at = new Date(now()).toISOString(); // the store's clock (fix round 1, 7)
		const fd = openSync(tmp, "w", 0o600);
		try { writeSync(fd, JSON.stringify(p, null, 1)); fsyncSync(fd); } finally { closeSync(fd); }
		renameSync(tmp, target);
		if (d.mark && transition) {
			try { d.mark(`${String(p.verb).replace(/[^a-z0-9_-]/g, "").slice(0, 40)} ${p.status}`); } catch { /* the history is best effort */ }
		}
		// Roadmap 3.2 (Task 2): the audit record, once per transition into a final status (the audit is idempotent per plan
		// besides). Every final status in this file is written through here: see the list in the task report.
		if (d.onPlanFinal && transition) {
			try { d.onPlanFinal(p); } catch (e: any) { console.error(`${new Date().toISOString()} plans: audit hook failed for ${p.id}: ${String(d.scrub(String(e?.message ?? e))).replace(/\s+/g, " ").slice(0, 200)}`); }
		}
	};
	const bad = (m: string) => new d.VerbError(400, m);
	/** Quiet hours (fix round 1, important 1): ONE push when a plan held for quiet hours does not start at 09:00 (it lapsed,
	 *  or the 09:00 start was refused or failed). Fixed text only (no plan summary, no VM names), at normal priority, with
	 *  the verb's existing host-plan title (pushSpec: "Host maintenance" / "Firmware update"); push.ts scrubs site values as
	 *  for every push. Each caller reaches it once per plan (a lapse or a refusal is a final status, saved first). Never throws. */
	const quietNotStarted = (p: Plan, how: "it lapsed" | "the start was refused" | "the start failed") => {
		try {
			if (!d.push) return;
			const title = pushSpec(p.verb)?.title ?? MAINT_PUSH_TITLE;
			void Promise.resolve(d.push(0, title, `Held for quiet hours, not started at ${QUIET_TO}: ${how}. Open the console.`)).catch(() => {});
		} catch { /* a push never stops the plan store */ }
	};
	const holder = (p: Plan) => `broker-plan:${p.id}`;
	/** W0.6 (roadmap hygiene): LOG.md gets ONE line per plan, its final state (done, failed, denied, expired, lapsed or
	 *  interrupted) with the summary and who approved it. The steps on the way (proposed, approved, executing, sent back to
	 *  the owner, an autopilot plan made) are kept in the plan file and go to the broker's own log here: one line, scrubbed,
	 *  control characters flattened. Never throws (a log line must not stop a plan). */
	const note = (t: string) => {
		try {
			const line = d.scrub(String(t)).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 600);
			if (d.note) d.note(line); else console.log(`${new Date().toISOString()} plans: ${line}`);
		} catch { /* the broker log is best effort */ }
	};
	/** W0.6: the approval, for the plan's final LOG.md line (the "Owner approved" line it replaces held the passkey's
	 *  fingerprint and the content digest). Only broker-made text: for a passkey, the fingerprint is taken from `by`
	 *  (never its label, which is free text chosen at registration). Empty when the plan was never approved. */
	const howApproved = (p: Plan): string => {
		const dc = p.decision;
		if (!dc || dc.kind !== "approved") return "";
		const digest = typeof p.approved_digest === "string" ? `; content ${p.approved_digest.slice(0, 8)}` : "";
		if (dc.via === "passkey") {
			const fp = /\(([0-9a-f]{4}(?::[0-9a-f]{4}){3})\)$/.exec(String(dc.by ?? ""))?.[1];
			return ` Approved by the owner (Touch ID${fp ? `, passkey ${fp}` : ""}${digest}).`;
		}
		return ` Approved by ${String(dc.by ?? dc.via ?? "?").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 160)}${digest}.`;
	};
	/** W0.3: every approval goes through here (passkey, policy, window, autopilot), so every approved plan carries the
	 *  digest of its content as approved. Call it AFTER the last change to resolved or summary. */
	const markApproved = (p: Plan, by: string, via: "passkey" | "policy" | "autopilot", rule?: PolicyRuleId) => {
		p.status = "approved"; p.decision = { kind: "approved", at: new Date(now()).toISOString(), by, via, ...(rule ? { policy_rule: rule } : {}) };
		p.approved_digest = planDigest(p);
		// Approval follow-up 2 (P1): the broker's own approvals (policy, window, containment, rotation, autopilot) are sealed,
		// AFTER the decision is written (the seal covers its time, via and rule). Without a seal key the sealed text is kept in
		// memory instead: execute() accepts that unsealed approval only from this store, and only for the same text.
		if (via !== "passkey") {
			const k = d.sealKey?.() ?? null;
			if (k) p.decision.seal = sealPlan(k, p);
			else unsealedHere.set(p.id, sealText(p));
		}
	};
	/** Approval follow-up 2 (P1): policy approvals this store made while it had no seal key: plan id -> the sealed text
	 *  (policyseal.ts sealText) at approval. Memory only: a restart forgets it, so such a plan is refused after a restart. */
	const unsealedHere = new Map<string, string>();
	/** Approval follow-up 2 (P1): why this policy approval's seal does not hold, or null (also null for a passkey approval).
	 *  With a seal key: the decision's seal must verify over the plan file AS IT STANDS (sealVerifies, timing-safe). Without
	 *  one: an unsealed approval made by this store, with the same sealed text, is accepted (the broker said at start that
	 *  policy approvals are not sealed); anything else is refused, a sealed one included (it cannot be checked). */
	function sealRefusal(p: Plan): string | null {
		const dc = p.decision;
		if (!dc || dc.kind !== "approved" || !approvedByPolicy(p)) return null;
		const k = d.sealKey?.() ?? null;
		if (k) return sealVerifies(k, p, dc.seal) ? null
			: dc.seal === undefined ? "its policy approval carries no broker seal" : "its policy approval's broker seal does not verify for this plan as it stands";
		if (dc.seal === undefined && unsealedHere.get(p.id) === sealText(p)) return null;
		return dc.seal !== undefined && typeof dc.seal === "string" && SEAL_RE.test(dc.seal)
			? "its policy approval is sealed, but this broker has no audit key to check the seal"
			: "its policy approval carries no broker seal, and this broker (started without an audit key) did not make it";
	}
	/** W0.3: an approval withdrawn at run time (contained, over quota, window closed): the plan waits for the owner again
	 *  and its old digest goes with the approval; the owner's next approval binds the changed card. */
	const backToOwner = (p: Plan) => { p.status = "pending"; p.decision = undefined; delete p.approved_digest; };
	/** W0.3: why this approved plan must not run, or null. `expect` is the digest checked earlier in the same execute():
	 *  a copy read again later (after an await) must be the SAME content, not merely self-consistent, since whoever can
	 *  rewrite a plan file can rewrite its approved_digest too. */
	const bindingRefusal = (p: Plan, expect?: string): string | null => {
		if (typeof p.approved_digest !== "string" || !/^[0-9a-f]{64}$/.test(p.approved_digest)) return BINDING_OLD;
		const now = planDigest(p);
		return now !== p.approved_digest || (expect !== undefined && now !== expect) ? BINDING_CHANGED : null;
	};
	/** W0.3: refuse a plan whose binding failed: lock released (when this plan holds it), plan denied, 409. Never returns. */
	const refuseBinding = (p: Plan, why: string, lockHeld: boolean): never => {
		if (lockHeld) d.lockRelease(holder(p));
		p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: `refused at run time: ${why}` }; save(p);
		d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Refused at run time: ${why}; nothing was changed.`).catch(() => {});
		throw new d.VerbError(409, `plan ${p.id} refused: ${why}`);
	};

	/** F8: refuse a plan whose approval does not verify (approvalProofRefusal, and since approval follow-up 2 a policy
	 *  approval's seal: sealRefusal): denied, LOG.md line, fixed-text push, 409.
	 *  The approval it could not verify is kept as decision.unverified, NOT as `prior`: the audit then records the plan as
	 *  denied with no approval (the reason in its final line), rather than as an unprovable approval for ever. Passkeys that
	 *  cannot be read are no verdict: 503, the plan stays approved and untouched. Returns only when the approval holds. */
	function refuseUnverified(p: Plan): void {
		const r = approvalProofRefusal(p, d.approvalCredentials);
		if (!r) {
			// Approval follow-up 2 (P1): a policy approval must also carry the broker's seal over the file as it stands.
			const sr = sealRefusal(p);
			if (sr) refuseApproval(p, sr);
			return;
		}
		if ("unavailable" in r) throw new d.VerbError(503, `plan ${p.id} not started: its passkey approval cannot be checked now (${r.unavailable})`);
		refuseApproval(p, r.why);
	}
	/** F8 (coordinator's ruling): a POLICY approval must still meet, NOW and in the broker's own state (never only the plan
	 *  file), the exact condition that let policy approve it at proposal. Null when it does (or when the plan is not approved
	 *  by policy), else why not. Per rule:
	 *    window            vm_exec / vm_setup: resolved.delegation names a window in the broker's delegation store, and when
	 *                      that window is open it must cover THIS plan's conversation (asked_by) and VM (uuid): covering()
	 *                      must return that same window. A window that has since closed is not a forgery: execute()'s own
	 *                      window check below sends the plan back to the owner (nothing runs). No delegation store: refused.
	 *    containment       vm_contain: re-evaluated as resolve() does it (on the cached VM list): never the XO VM, and either the
	 *                      caller's own sandbox (tag sandbox, owner tag = resolved.by) or a guard finding for that VM now
	 *                      (guardFinding: the broker's own evidence). The VM must still be the one approved (uuid).
	 *    restore-rotation  restore_test: only the rotation's own plan (its reserved key prefix ROTATION_KEY_PREFIX, which create()
	 *                      refuses over HTTP, and a rotation week in resolved). RESTORE_POLICY=auto (exactly) is checked by
	 *                      executeRestore, which sends a rotation plan back to the owner when it is not set (nothing runs).
	 *    sandbox-quota     sandbox_reset: a FRESH VM read: tagged sandbox, not contained, owner tag = resolved.owner =
	 *                      resolved.by (the caller's own sandbox). sandbox_create: resolved.by = resolved.owner (no VM exists
	 *                      yet; the quota is re-checked by execute() itself just below).
	 *    autopilot         rb_*: only the autopilot's own plan (its reserved key prefix INTERNAL_KEY_PREFIX, refused over HTTP).
	 *  A failed VM read is no verdict: it throws (503-like, the plan stays approved). */
	async function policyStateRefusal(p: Plan): Promise<string | { back: string } | null> {
		const dc = p.decision;
		if (!dc || dc.kind !== "approved" || !approvedByPolicy(p)) return null;
		const rule = policyRuleOf(p.verb, dc.via, dc.policy_rule);
		const r = p.resolved as any;
		const fresh = async (name: unknown) => { d.invalidate(); return d.vmByName(String(name)); };
		switch (rule) {
			case "window": {
				if (!d.delegations) return "a window approval, but this broker has no delegation store";
				const id = typeof r?.delegation === "string" ? r.delegation : "";
				const w = id ? d.delegations.get(id) : undefined;
				if (!w) return "a window approval that names no window of the broker's delegation store";
				const closed = !!w.ended || Date.parse(w.end) <= Date.now();
				if (closed) return null; // execute()'s window check sends it back to the owner
				const cov = typeof p.asked_by === "string" ? d.delegations.covering(p.asked_by, String(r?.uuid ?? "")) : undefined;
				return cov && cov.id === w.id ? null : "its window does not cover this plan's conversation and VM";
			}
			case "containment": {
				// The emergency path: the broker's cached VM list (at most 10 s old, read by create() moments ago), not a fresh XO
				// read, so a stop is not held up; the guard finding is read live from the guard.
				const vm = await d.vmByName(String(r?.vm));
				if (vm.uuid !== r?.uuid) return "the VM is not the one the containment was approved for";
				if (vm.name === "xo") return "the Xen Orchestra VM is never contained by policy";
				const owner = (vm.tags ?? []).find((t: string) => t.startsWith("owner:"))?.slice(6) ?? null;
				const own = (vm.tags ?? []).includes("sandbox") && typeof r?.by === "string" && r.by === owner;
				if (own || d.guardFinding?.(vm.uuid)) return null;
				// Fix round (review minor): a containment the guard's finding approved, whose finding has cleared since (the guard
				// paused it itself, 10 minutes passed, or it left act mode), is a state change, not a forgery: back to the owner.
				if (typeof r?.policy === "string" && r.policy.startsWith("policy (PHASE8.md 8c: guard finding")) return { back: "the guard finding has cleared; approve to pause anyway" };
				return "no policy allows this containment now (not the caller's own sandbox, and no guard finding for it)";
			}
			case "restore-rotation":
				return typeof p.key === "string" && p.key.startsWith(ROTATION_KEY_PREFIX) && typeof r?.rotation === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.rotation)
					? null : "a restore test approved by policy that is not the rotation's own plan";
			case "sandbox-quota": {
				if (typeof r?.by !== "string" || r.by !== r?.owner) return "a sandbox approved by policy that is not the caller's own";
				if (p.verb === "sandbox_create") return null;
				const vm = await fresh(r?.vm);
				const owner = (vm.tags ?? []).find((t: string) => t.startsWith("owner:"))?.slice(6) ?? null;
				// Fix round (review minor): the sandbox changed since (another VM under that name, no longer a sandbox, another owner):
				// a state change, not a forgery: back to the owner.
				// Approval follow-up 2 (P2): the card says what changed and what approving does: sandbox-op.sh resets the VM that
				// has this NAME when it runs, and refuses on dom0 when that VM's owner tag is not resolved.owner.
				const does = `approving resets the VM that has this name now, or is refused on dom0 if it is no longer ${String(r.owner)}'s`;
				if (vm.uuid === r?.uuid && (vm.tags ?? []).includes("sandbox") && owner !== r.owner) return { back: `the sandbox's owner tag changed since this reset was approved; ${does}` };
				if (vm.uuid !== r?.uuid || !(vm.tags ?? []).includes("sandbox") || owner !== r.owner) return { back: `the sandbox is not the same VM (or no longer a sandbox) since this reset was approved; ${does}` };
				return null; // a contained sandbox is handled by execute()'s containment re-check (back to the owner)
			}
			case "autopilot":
				return typeof p.key === "string" && p.key.startsWith(INTERNAL_KEY_PREFIX) ? null : "a runbook approved by policy that is not the autopilot's own plan";
			default: return null; // approvalProofRefusal already refused an unknown rule
		}
	}
	/** F8: deny a plan whose approval does not hold (LOG.md line, fixed-text push, 409). Never returns. */
	function refuseApproval(p: Plan, why: string): never {
		const r = { why };
		const unverified = p.decision ? { ...p.decision } : undefined;
		p.status = "denied"; p.decision = { kind: "denied", at: new Date().toISOString(), reason: `refused at run time: ${r.why}`, ...(unverified ? { unverified } : {}) }; save(p);
		d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Refused at run time: ${r.why}; nothing was changed.`).catch(() => {});
		if (d.push) { try { void Promise.resolve(d.push(0, UNVERIFIED_PUSH_TITLE, UNVERIFIED_PUSH_TEXT)).catch(() => {}); } catch { /* a push never stops the store */ } }
		throw new d.VerbError(409, `plan ${p.id} refused: ${r.why}`);
	}

	function load(id: string): Plan {
		if (!/^p-[a-z0-9]{10,40}$/.test(id) || !existsSync(file(id))) throw new d.VerbError(404, `no plan ${id}`);
		let p: Plan;
		try { p = JSON.parse(readFileSync(file(id), "utf8")); }
		catch (e: any) { throw new d.VerbError(500, `plan ${id} is unreadable (damaged file ${id}.json in the plans directory): ${d.scrub(String(e?.message ?? e)).slice(0, 120)}`); }
		if (p.status === "pending" && Date.parse(p.expires) < now()) {
			p.status = "expired"; p.decision = { kind: "expired", at: new Date().toISOString() }; save(p);
			d.logmd(`Agent plan expired** \`${p.id}\`: ${p.summary}. Nobody approved it in time; nothing was changed.`).catch(() => {});
		}
		// Quiet hours: a held plan's run window starts at held_until, not at the approval, so it does not lapse overnight. A
		// held_until is honoured only when it lies after the approval and at most QUIET_HOLD_MAX_MS later (a damaged or
		// edited file cannot keep an approval alive for ever); otherwise the window counts from the approval as before.
		// held_at (fix round 1, minor 2) must lie at or after the approval and is the base of the bound; a plan file without it
		// is measured from the approval as before.
		const approvedAt = Date.parse(p.decision?.at ?? ""), heldTo = Date.parse(String(p.held_until ?? ""));
		const heldAtRaw = Date.parse(String(p.held_at ?? "")), heldAt = Number.isFinite(heldAtRaw) && heldAtRaw >= approvedAt ? heldAtRaw : approvedAt;
		// Roadmap 2.2: a host_bios latest-start hold (set as early as the afternoon) may last longer than a quiet-hours hold.
		const holdMax = p.verb === "host_bios" ? BIOS_HOLD_MAX_MS : QUIET_HOLD_MAX_MS;
		const runFrom = Number.isFinite(heldTo) && heldTo > approvedAt && heldTo - heldAt <= holdMax ? heldTo : approvedAt;
		if (p.status === "approved" && runFrom + RUN_WINDOW_MS < now()) {
			p.status = "expired"; p.lapsed = new Date().toISOString(); save(p);
			// Quiet hours (fix round 1, important 1): the owner approved it at night expecting a 09:00 start, and the agent's
			// call already ended, so a held plan that lapses unstarted gets one push besides the LOG.md line.
			if (typeof p.held_until === "string") quietNotStarted(p, "it lapsed");
			d.logmd(`Approval lapsed** \`${p.id}\`: ${p.summary}. Approved but not started within ${RUN_WINDOW_MS / 60_000} min; nothing was changed.`).catch(() => {});
		}
		return p;
	}
	const inflight = new Set<string>(); // inline XO actions running in THIS process (see poll)
	// A plan file that cannot be read is skipped (and named once in the broker log) instead of failing the whole list
	// (E004). Its plan is then invisible: no idempotent replay, no settling, not counted in the sandbox quota; the owner
	// repairs or removes the file by hand.
	const unreadable = new Set<string>();
	const all = () => readdirSync(dir).filter((f) => /^p-.*\.json$/.test(f)).flatMap((f) => {
		try { const p = load(f.slice(0, -5)); unreadable.delete(f); return [p]; } catch (e: any) { // readable again: log it anew if damaged later (REVIEW-8)
			if (!unreadable.has(f)) { unreadable.add(f); console.error(`${new Date().toISOString()} plans: skipping ${f}: ${d.scrub(String(e?.message ?? e)).slice(0, 200)}`); }
			return [];
		}
	});

	/** Error text for a refusal reason: scrubbed, one line, short. */
	const clip = (x: unknown) => d.scrub(String((x as Error)?.message ?? x)).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 200);
	/** Phase 13: every refusal of a host_firmware plan, the SAME function at proposal (inLock false) and again inside the
	 *  lock just before the job starts (inLock true: this plan then holds the ops lock itself, so that one check is
	 *  skipped; lockAcquire was the check). Returns the catalogue entry, the running version (read fresh) and, for a host
	 *  reboot, the running guests (sorted; the XO VM included: the job shuts it down last), or the reason it is refused.
	 *  Never throws: a dependency that is missing or a read that fails is a refusal (fail closed). */
	async function firmwareGate(key: string, inLock: boolean): Promise<{ ok: true; e: FwEntry; from: string; guests: string[] } | { ok: false; why: string }> {
		const no = (why: string) => ({ ok: false as const, why });
		try {
			if (!d.firmware) return no("firmware updates are not enabled in this broker");
			let cat: Record<string, FwEntry>;
			try { cat = d.firmware.catalogue(); } catch (x) { return no(`the firmware catalogue is unreadable: ${clip(x)}`); }
			const e = Object.prototype.hasOwnProperty.call(cat, key) ? cat[key] : undefined;
			if (!e) return no(`${key} is not in the firmware catalogue (known: ${Object.keys(cat).join(", ") || "none"})`);
			if (!inLock) {
				const held = d.lockHeld ? d.lockHeld() : "its state is not available";
				if (held) return no(`the operation lock is held: ${clip(held)}`);
			}
			const hw = d.hardwareStatus ? d.hardwareStatus() : null;
			if (!hw) return no("the hardware monitor's status is not available (is the monitor running in this broker?)");
			if (hw.a1_open) return no("an overheat episode (A1) is open in the hardware monitor");
			if (hw.a2_open) return no("a hung-host record (A2) is open in the hardware monitor");
			const running = await d.firmware.runningVersion(e.component);
			if (running === null) return no(`the running ${e.component} version could not be read${e.component === "h240" ? " (the hardware monitor's controller reading must be under 15 min old)" : ""}`);
			const older = fwLess(running, e.version, e.component);
			if (older === null) return no(`the running ${e.component} version and the entry's ${e.version} cannot be compared`);
			if (!older) return no(`the running ${e.component} version ${clip(running)} is not older than ${e.version}`);
			let guests: string[] = [];
			if (e.reboot === "host") {
				// "The latest readings show no alert or critical finding": a monitor that is off, disabled or stalled shows no
				// findings at all, which must not read as "nothing wrong".
				if (!hw.running || !hw.enabled) return no("the hardware monitor is not running or is disabled: no recent readings to clear a host reboot");
				const t = Date.parse(String(hw.last_complete_tick ?? ""));
				if (!Number.isFinite(t) || Date.now() - t > FW_HW_FRESH_MS) return no(`the hardware monitor has no complete reading in the last ${FW_HW_FRESH_MS / 60_000} min`);
				const bad = (Array.isArray(hw.findings) ? hw.findings : []).filter((f) => f && (f.level === "alert" || f.level === "critical"));
				if (bad.length) return no(`the hardware monitor shows ${bad.length} alert or critical finding(s) (${bad.slice(0, 5).map((f) => `${clip(f.key).slice(0, 40)} ${f.level}`).join(", ")}): no host reboot on a host in trouble`);
				if (!d.backups) return no("the backup state is not available in this broker");
				let b: unknown;
				try { b = await d.backups(); } catch (x) { return no(`the backup state could not be read: ${clip(x)}`); }
				const why = vmBackupRefusal(b as any, Date.now());
				if (why) return no(why);
				const all = await d.vms();
				// R6 (controller, 2026-12-10): a Paused or Suspended VM would be cut off by the host reboot (a CONTAINED VM is paused:
				// the reboot would also discard its frozen evidence). The owner deals with it first; the job only handles running guests.
				const frozen = all.filter((v) => v && (v.power_state === "Paused" || v.power_state === "Suspended"));
				if (frozen.length) return no(`a host reboot would cut off ${frozen.length} paused or suspended VM(s) (${frozen.slice(0, 8).map((v) => `${clip(v.name).slice(0, 40)} ${v.power_state}`).join(", ")}): resume, shut down or release them first`);
				guests = all.filter((v) => v && v.power_state === "Running" && typeof v.name === "string").map((v) => String(v.name)).sort();
			}
			return { ok: true, e, from: running, guests };
		} catch (x) { return no(`could not check: ${clip(x)}`); }
	}

	/** Roadmap 2.1: the hardware monitor's flags as the maintenance gates read them, passed through UNTOUCHED: maintenance.ts
	 *  refuses anything but explicit booleans for A1/A2 and an explicit true for host_reachable, so no default is filled in
	 *  here. null when the monitor does not run in this broker (also a refusal). */
	const maintHw = (): MaintHw | null => {
		const hw = d.hardwareStatus ? d.hardwareStatus() : null;
		if (!hw || typeof hw !== "object") return null;
		return { a1_open: hw.a1_open, a2_open: hw.a2_open, host_reachable: hw.host_reachable };
	};
	/** Why the ops lock is held now, or null; a broker without the reader counts as held (fail closed). */
	const lockHeldNow = (): string | null => (d.lockHeld ? d.lockHeld() : "its state is not available in this broker");
	/** Roadmap 2.1: host_maintenance's gate (maintenance.ts maintenanceRefusal: lock, patch run through the lock text, A1, A2,
	 *  host reachable, paused or suspended VMs, the XO VM identified and listed), the SAME at proposal (inLock false) and again
	 *  inside the plan's own lock (inLock true: only the lock refusal is skipped). Reads XO's VM list; a read that fails is a
	 *  refusal. Returns the running guests by name, sorted, the XO VM included (the job shuts it down last, from dom0).
	 *  Deliberately NOT firmwareGate's host-reboot rules (alert findings, 26 h backup): ruling 14. Never throws. */
	async function maintGate(inLock: boolean): Promise<{ ok: true; guests: string[] } | { ok: false; why: string }> {
		const no = (why: string) => ({ ok: false as const, why });
		try {
			const lockHeld = inLock ? null : lockHeldNow();
			const hw = maintHw();
			let all: any[];
			try { all = await d.vms(); } catch (x) { return no(`XO's VM list could not be read: ${clip(x)}`); }
			if (!Array.isArray(all)) return no("XO's VM list is not a list");
			const why = maintenanceRefusal({ lockHeld, hw, vms: all, xoUuid: String(d.xoUuid ?? "") }, inLock);
			if (why) return no(clip(why));
			return { ok: true, guests: all.filter((v) => v && v.power_state === "Running" && typeof v.name === "string").map((v) => String(v.name)).sort() };
		} catch (x) { return no(`could not check: ${clip(x)}`); }
	}
	/** Roadmap 2.1: host_guests_up's gate for the cycle plan `cyc` (ruling 11: NOT maintenanceRefusal; XO's list is not read,
	 *  since XO may be the VM that is down): the cycle plan exists and is a host cycle (host_maintenance or host_firmware), its
	 *  state file is readable and of the matching job, then maintenance.ts guestsUpRefusal (lock unless inLock, A1, A2, host
	 *  reachable, the cycle's plan ended and its state is not done). Returns the state and its guests by name in RECORDED
	 *  order (the job starts them in its own order from the same file). Never throws. */
	function guestsUpCheck(cyc: string, inLock: boolean): { ok: true; st: CycleState; guests: string[]; tag?: string } | { ok: false; status: number; why: string } {
		try {
			let cp: Plan;
			try { cp = load(cyc); } catch (x: any) { return { ok: false, status: typeof x?.status === "number" ? x.status : 404, why: clip(x) }; }
			if (cp.verb !== "host_maintenance" && cp.verb !== "host_firmware" && cp.verb !== "host_bios") return { ok: false, status: 409, why: `plan ${cyc} is not a host maintenance, firmware or BIOS experiment cycle` };
			// Roadmap 2.2 (controller's ruling): a host_bios plan keeps one cycle file per host cycle in STATE_DIR/bios/; the
			// NEWEST (the last back-out's, else the experiment's) is the one whose guests may be held. `tag` names it for the job.
			let tag: string | undefined;
			let r: ReturnType<typeof readCycleState>;
			if (cp.verb === "host_bios") {
				tag = biosCycleTag(d.stateDir, cyc) ?? undefined;
				if (!tag) return { ok: false, status: 409, why: "the BIOS experiment left no cycle state file: nothing proves which guests it took down" };
				r = readCycleStateAt(biosDir(d.stateDir), `${cyc}.${tag}.json`, cyc, "bios");
			} else r = readCycleState(d.stateDir, cyc);
			if (!r.ok) return { ok: false, status: 409, why: `the cycle's state file is ${r.why}${r.detail ? ` (${clip(r.detail)})` : ""}: nothing proves which guests it took down` };
			const st = r.st, job = cp.verb === "host_firmware" ? "firmware" : "maintenance";
			if (st.job !== job) return { ok: false, status: 409, why: `the cycle's state file is a ${st.job} cycle, its plan a ${cp.verb}` };
			const why = guestsUpRefusal({ lockHeld: inLock ? null : lockHeldNow(), hw: maintHw() }, st, cp.status, inLock);
			if (why) return { ok: false, status: 409, why: clip(why) };
			return { ok: true, st, guests: st.guests.map((g) => g.name), ...(tag ? { tag } : {}) };
		} catch (x) { return { ok: false, status: 409, why: `could not check: ${clip(x)}` }; }
	}

	/** Roadmap 2.2 (host_bios, Task 4): every refusal of a BIOS experiment, the SAME at proposal (inLock false) and again inside
	 *  the plan's own lock (inLock true: the lock refusal is skipped; selfId leaves this plan out of "another cycle"). In order:
	 *  the BIOS reader wired, the catalogue entry, no other host cycle running or resuming, no restore test, no XO backup
	 *  running (unreadable counts as running), host_maintenance's gate (lock and the patch run, A1/A2, host reachable, no
	 *  paused or suspended VM, the XO VM identified), then ACTIVE and PENDING read LIVE (Ruling E): unreadable, pending not
	 *  equal to active (someone is mid-change) or the value already active refuses. Returns the rule, the active value and the
	 *  running guests (sorted, the XO VM included). Never throws. */
	async function biosGate(setting: string, value: string, inLock: boolean, selfId?: string): Promise<{ ok: true; rule: BackoutRule; active: string; guests: string[] } | { ok: false; why: string }> {
		const no = (why: string) => ({ ok: false as const, why });
		try {
			if (!d.bios) return no("BIOS changes are not enabled in this broker");
			let cat: BiosCatalogue;
			try { cat = (d.bios.catalogue ?? loadBiosCatalogue)(); } catch (x) { return no(`the BIOS catalogue is unreadable: ${clip(x)}`); }
			const e = Object.prototype.hasOwnProperty.call(cat.entries, setting) ? cat.entries[setting] : undefined;
			if (!e || !e.values.includes(value)) return no(`${clip(setting)} ${clip(value)} is not in the BIOS catalogue`);
			const other = all().find((x) => x.id !== selfId && HOST_CYCLE_VERBS.has(x.verb) && (x.status === "executing" || x.status === "resuming"));
			if (other) return no(`another host cycle is running (${other.id}, ${other.verb}, ${other.status})`);
			const rst = all().find((x) => (x.verb === "restore_test" || x.verb === "restore_cleanup") && x.status === "executing");
			if (rst) return no(`a restore test is running (${rst.id})`);
			if (!d.backupRunning) return no("the XO backup state is not available in this broker");
			let backup: boolean;
			try { backup = await d.backupRunning(); } catch { backup = true; }
			if (backup !== false) return no("an XO backup is running (or its state cannot be read)");
			const g = await maintGate(inLock);
			if (!g.ok) return no(g.why);
			let rd: { active: string | null; pending: string | null } | null;
			try { rd = await d.bios.read(); } catch (x) { return no(`cannot read the BIOS: ${clip(x)}`); }
			const active = rd?.active, pending = rd?.pending;
			if (typeof active !== "string" || !active || typeof pending !== "string" || !pending) return no("cannot read the BIOS (no active or pending value)");
			if (pending !== active) return no(`a BIOS change is already pending (${clip(pending).slice(0, 40)} while ${clip(active).slice(0, 40)} is active): someone else is mid-change`);
			if (active === value) return no(`${value} is already the active value`);
			return { ok: true, rule: e.backout, active, guests: g.guests };
		} catch (x) { return no(`could not check: ${clip(x)}`); }
	}
	/** The card's "now" figures (biosHistory): how many fans (hw.fan.N) gave a value in the last 10 min and the newest inlet
	 *  reading then, from the metrics store; null when the store is off or holds none. Never throws. */
	const biosNow = (): { fans: number | null; inlet: number | null } => {
		try {
			const m = d.bios?.metrics?.() ?? null;
			if (!m) return { fans: null, inlet: null };
			const t = now(), from = t - 10 * 60_000;
			const vals = (n: string) => (m.query(n, from, t) ?? []).map((x) => x?.[1]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
			const fans = m.names("hw.fan.").filter((n) => /^hw\.fan\.\d{1,2}$/.test(n)).filter((n) => vals(n).length > 0).length;
			const inlet = vals("hw.inlet").at(-1);
			return { fans: fans || null, inlet: typeof inlet === "number" ? inlet : null };
		} catch { return { fans: null, inlet: null }; }
	};
	/** The latest-start rule for a host_bios plan at `t` (bios.ts latestStart): the budget from the maintenance cycles and the
	 *  ledger, the watch from the approved rule (the catalogue's when the plan carries none). */
	const biosStartCheck = (p: Plan, t: number) => {
		const w = Number((p.resolved as any)?.rule?.watch_min);
		let watch = Number.isInteger(w) && w > 0 ? w : 30;
		if (!(Number.isInteger(w) && w > 0)) { try { watch = (d.bios?.catalogue ?? loadBiosCatalogue)().entries.ThermalConfig?.backout.watch_min ?? 30; } catch { /* keep 30 */ } }
		return latestStart(new Date(t), biosBudgetMs(d.stateDir), watch);
	};

	/** Roadmap 2.7: every refusal of a restore test of `vm` (restores.ts restoreRefusal), the SAME at proposal (inLock false)
	 *  and again inside the plan's own lock (inLock true: the lock refusal is skipped, the plan holds it). Reads XO's VM list (a
	 *  kept copy of the same source), the plans (a host cycle running, resuming or queued; another restore plan running), the
	 *  backup state and the restore facts; any read that fails is a refusal (fail closed). `selfId`: this plan, when it exists.
	 *  Never throws. */
	async function restoreGate(vm: any, inLock: boolean, selfId?: string): Promise<string | null> {
		try {
			let list: any[];
			try { list = await d.vms(); } catch (x) { return `XO's VM list could not be read: ${clip(x)}`; }
			if (!Array.isArray(list)) return "XO's VM list is not a list";
			const host = all().find((x) => HOST_CYCLE_VERBS.has(x.verb) && (x.status === "executing" || x.status === "resuming" || (x.status === "approved" && typeof x.held_until === "string")));
			const other = all().find((x) => x.id !== selfId && (x.verb === "restore_test" || x.verb === "restore_cleanup") && x.status === "executing");
			let backupRunning: boolean | null = null;
			if (d.backupRunning) { try { backupRunning = await d.backupRunning(); } catch { backupRunning = null; } }
			const kept = list.find((v) => v && isRestoreCopy(v.tags) && typeof v.name === "string" && v.name.startsWith(`${COPY_PREFIX}${vm.name} (`));
			let facts: RestoreFacts | { error: string };
			if (!d.restoreFacts) facts = { error: "restore facts are not available in this broker" };
			else { try { facts = await d.restoreFacts(String(vm.uuid)); } catch (x) { facts = { error: clip(x) }; } }
			return restoreRefusal({ now: new Date(now()), lockHeld: inLock ? null : lockHeldNow(), hostBusy: host ? `${host.id} ${host.verb} ${host.status}` : null,
				restoreBusy: other ? other.id : null, backupRunning, vm: { name: String(vm.name), uuid: String(vm.uuid), tags: vm.tags ?? [], power_state: vm.power_state },
				xoUuid: String(d.xoUuid ?? ""), keptCopy: kept ? String(kept.name) : null, facts });
		} catch (x) { return `could not check: ${clip(x)}`; }
	}

	/** W0.6: is snapshot `sid` one that may be deleted for the VM `vmUuid`? The SAME function at proposal and again inside
	 *  the operation lock just before the DELETE (then with the name that was approved: a snapshot renamed meanwhile is
	 *  refused). Reads XO's snapshots fresh; a read that fails throws (the caller refuses: fail closed). The name is XO data
	 *  (the owner's or a guest tool's text): flattened to one line and clipped before it reaches the card or LOG.md. */
	async function snapshotCheck(vmUuid: string, sid: string, expectName?: string): Promise<{ ok: true; name: string } | { ok: false; status: number; why: string }> {
		if (!d.snapshots) return { ok: false, status: 501, why: "snapshot deletion is not enabled in this broker" };
		const list = await d.snapshots();
		if (!Array.isArray(list)) return { ok: false, status: 502, why: "XO's snapshot list is not a list" };
		const s = list.find((x) => x && String(x.uuid).toLowerCase() === sid);
		if (!s) return { ok: false, status: 404, why: `no snapshot ${sid} in XO` };
		if (String(s.$snapshot_of ?? "").toLowerCase() !== vmUuid.toLowerCase()) return { ok: false, status: 403, why: SNAP_NOT_THIS_VM };
		const raw = typeof s.name_label === "string" ? s.name_label : "";
		if (raw.trimStart().startsWith("[XO Backup")) return { ok: false, status: 403, why: SNAP_BACKUP_BASE };
		const name = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 80);
		if (expectName !== undefined && name !== expectName) return { ok: false, status: 409, why: "the snapshot's name changed since approval: propose it again" };
		return { ok: true, name };
	}

	/** Validate and resolve a proposal into an exact, immutable plan. Throws 400/404/409 on anything doubtful. */
	async function resolve(verb: string, a: any, asOwner?: unknown): Promise<{ resolved: Record<string, unknown>; summary: string }> {
		// Per-owner isolation (PHASE7.md): sandbox verbs act for ONE owner, named by the caller in `as_owner` (the agent
		// sets it from the conversation's name in code; the model cannot choose it). A sandbox of another owner is refused.
		const actingOwner = () => {
			const o = String(asOwner ?? "");
			if (!OWNER_RE.test(o)) throw new d.VerbError(403, "sandbox work needs as_owner: the owner (lower-case letters, digits, dashes) the caller acts for");
			if (RESERVED_OWNERS.has(o)) throw new d.VerbError(403, `${o} is one of the agent's system conversations: it does no sandbox work`);
			return o;
		};
		// The Xen Orchestra VM ("xo") is refused by name for every verb except vm_setup / vm_exec (phase 10 stage 5, owner's
		// decision 2026-12-03: changes inside xo through the agent's gate, always with Touch ID, never in a window, never
		// during a backup). Power, patch and snapshot verbs on xo stay the owner's, by hand.
		const vmOfInner = async (name: unknown, xoOk: boolean, allowed: string[]) => {
			if (typeof name !== "string" || !name) throw bad("a VM name is required");
			if (name === "xo" && !xoOk) throw new d.VerbError(403, "the xo VM runs Xen Orchestra: only the owner changes it, by hand (set-ups and commands inside it go through vm_setup / vm_exec with Touch ID)");
			const vm = await d.vmByName(name);
			if (allowed.length && !allowed.includes(vm.power_state)) throw new d.VerbError(409, `${name} is ${vm.power_state}; this needs ${allowed.join(" or ")}`);
			return vm;
		};
		const vmOf = (name: unknown, ...allowed: string[]) => vmOfInner(name, false, allowed);
		const num = (k: keyof typeof LIMITS) => {
			const v = Number(a?.[k]);
			if (!Number.isInteger(v) || v < LIMITS[k][0] || v > LIMITS[k][1]) throw bad(`${k} must be a whole number from ${LIMITS[k][0]} to ${LIMITS[k][1]}`);
			return v;
		};
		// Phase 8: a CONTAINED VM (tag "contained", set by scripts/vm-contain.sh) is frozen: nothing starts, stops,
		// reboots or patches it until the owner releases it (vm_release, Touch ID).
		const notContained = (vm: any) => { if ((vm.tags ?? []).includes("contained")) throw new d.VerbError(409, `${vm.name} is CONTAINED (emergency stop): only the owner can release it first (vm_release, Touch ID)`); return vm; };
		switch (verb) {
			case "vm_contain": {
				// Emergency containment (PHASE8.md 8c). Policy (runs at once, no Touch ID) when the VM is a sandbox the caller
				// may act on (its own owner's, or the administrator "ops"), or when the guard has an active finding for it
				// in a scope where it acts. Anything else, and the xo VM always, waits for the owner's Touch ID.
				const name = a?.name;
				if (typeof name !== "string" || !name) throw bad("a VM name is required");
				const vm = await d.vmByName(name);
				if ((vm.tags ?? []).includes("contained")) throw new d.VerbError(409, `${vm.name} is already contained`);
				const mode = String(a?.mode ?? "pause");
				if (mode !== "pause" && mode !== "shutdown") throw bad("mode: pause (default: freeze it, memory kept) or shutdown (force it off)");
				const reason = String(a?.reason ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
				if (reason.length < 5) throw bad("reason: say what the VM is doing (5-200 characters)");
				const me = asOwner === undefined ? undefined : String(asOwner);
				const owner = vm.tags.find((t: string) => t.startsWith("owner:"))?.slice(6) ?? null;
				const f = vm.name !== "xo" ? d.guardFinding?.(vm.uuid) : undefined;
				// F16 (2026-12-02, owner's decision): policy only for the caller's OWN sandbox. The administrator's emergency stop
				// of ANOTHER owner's sandbox waits for the owner's Touch ID, unless the guard (the broker's own evidence, not the
				// model's) has a current finding for it: that path stays immediate for any VM but xo, as before.
				const policy = vm.name === "xo" ? undefined
					: vm.tags.includes("sandbox") && me && me === owner ? "policy (PHASE8.md 8c: own sandbox)"
					: f ? `policy (PHASE8.md 8c: guard finding ${f.id}, ${f.rule}: ${f.evidence.slice(0, 80)})` : undefined;
				return { resolved: { vm: vm.name, uuid: vm.uuid, mode, reason, by: me ?? null, owner, power_state: vm.power_state, ...(policy ? { policy } : {}) },
					summary: `EMERGENCY ${mode === "pause" ? "PAUSE" : "FORCED SHUTDOWN"} of ${vm.name}${owner ? ` (owner ${owner})` : ""}: ${reason}` };
			}
			case "vm_release": {
				const name = a?.name;
				if (typeof name !== "string" || !name) throw bad("a VM name is required");
				const vm = await d.vmByName(name);
				if (!(vm.tags ?? []).includes("contained")) throw new d.VerbError(409, `${vm.name} is not contained`);
				const reason = String(a?.reason ?? "released by the owner").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
				return { resolved: { vm: vm.name, uuid: vm.uuid, reason, power_state: vm.power_state }, summary: `RELEASE ${vm.name} from containment (${vm.power_state === "Paused" ? "unpause" : "start"} it): ${reason}` };
			}
			case "vm_start": { const vm = notContained(await vmOf(a?.name, "Halted")); return { resolved: { vm: vm.name, uuid: vm.uuid, from: vm.power_state }, summary: `Start ${vm.name} (now ${vm.power_state})` }; }
			case "vm_clean_shutdown": { const vm = notContained(await vmOf(a?.name, "Running")); return { resolved: { vm: vm.name, uuid: vm.uuid, ip: vm.ip }, summary: `Shut down ${vm.name} cleanly (${vm.ip ?? "no IP"}, now Running)` }; }
			case "vm_clean_reboot": { const vm = notContained(await vmOf(a?.name, "Running")); return { resolved: { vm: vm.name, uuid: vm.uuid, ip: vm.ip }, summary: `Reboot ${vm.name} cleanly (${vm.ip ?? "no IP"})` }; }
			case "snapshot_create": {
				const vm = await vmOf(a?.vm);
				const name = String(a?.name ?? "").trim();
				if (!/^[\w .:()-]{1,60}$/.test(name)) throw bad("snapshot name: 1-60 letters, digits, spaces or . : ( ) -");
				return { resolved: { vm: vm.name, uuid: vm.uuid, snapshot: name }, summary: `Snapshot ${vm.name} as "${name}"` };
			}
			case "snapshot_delete": {
				// W0.6: delete ONE snapshot of a VM, named by its uuid. Always the owner's Touch ID: not in POLICY_APPROVED, no window
				// rule, not an autopilot verb, and execute() refuses any approval but a passkey. Never the XO VM's (by name in vmOf, and
				// by SITE_XO_UUID here), never an XO backup's base snapshot, never a snapshot of another VM.
				if (!d.snapshots || !d.xoDelete) throw new d.VerbError(501, "snapshot deletion is not enabled in this broker");
				const extra = a && typeof a === "object" ? Object.keys(a).filter((k) => k !== "vm" && k !== "snapshot_uuid") : [];
				if (extra.length) throw bad("snapshot_delete takes { vm, snapshot_uuid } only");
				const vm = await vmOf(a?.vm);
				if (d.xoUuid && String(vm.uuid).toLowerCase() === d.xoUuid.toLowerCase()) throw new d.VerbError(403, `snapshot_delete refused: ${SNAP_XO_VM}`);
				const sid = String(a?.snapshot_uuid ?? "").trim().toLowerCase();
				if (!SNAP_UUID_RE.test(sid)) throw bad("snapshot_uuid: the snapshot's uuid exactly as vm_detail lists it");
				let c: Awaited<ReturnType<typeof snapshotCheck>>;
				try { c = await snapshotCheck(String(vm.uuid), sid); } catch (x) { throw new d.VerbError(502, `XO's snapshots could not be read: ${clip(x)}`); }
				if (!c.ok) throw new d.VerbError(c.status, `snapshot_delete refused: ${c.why}`);
				return { resolved: { vm: vm.name, uuid: vm.uuid, snapshot_uuid: sid, snapshot: c.name },
					summary: `DELETE the snapshot "${c.name}" (${sid}) of ${vm.name}: it cannot be undone` };
			}
			case "patch_vm": {
				const vm = notContained(await vmOf(a?.name, "Running"));
				const windows = vm.tags.includes("os:windows");
				if (!windows && !/^(rocky|rhel|almalinux|centos|arch)$/.test(String(vm.distro ?? ""))) throw new d.VerbError(409, `${vm.name}: no patch script for ${vm.distro ?? vm.os ?? "this OS"}`);
				return { resolved: { vm: vm.name, uuid: vm.uuid, script: windows ? "patch-windows.sh" : "patch-linux.sh" },
					summary: `Patch ${vm.name} now with ${windows ? "patch-windows.sh" : "patch-linux.sh"} (snapshot first, reboot if needed, checks; snapshot kept on failure)` };
			}
			case "vm_build": {
				const distro = String(a?.distro ?? "");
				if (!DISTROS.has(distro)) throw bad(SANDBOX_DISTROS.has(distro) ? `${distro} is for sandboxes only: there is no monthly patching or inventory for Ubuntu` : "distro must be rocky9, rocky10 or arch");
				const name = String(a?.name ?? "");
				if (!NAME_RE.test(name)) throw bad(NAME_RULE);
				if ((await d.vms()).some((v) => v.name.toLowerCase() === name.toLowerCase())) throw new d.VerbError(409, `a VM called ${name} already exists`);
				const vcpus = num("vcpus"), memory_gib = num("memory_gib"), disk_gib = num("disk_gib");
				const network = String(a?.network ?? "dhcp");
				const lan = d.site.lanPrefix;
				const m = network.startsWith(`${lan}.`) ? network.slice(lan.length + 1).match(/^(\d{1,3})\/24$/) : null;
				if (network !== "dhcp" && !(m && Number(m[1]) >= 2 && Number(m[1]) <= 254)) throw bad(`network: 'dhcp' or a static ${lan}.x/24 address (x from 2 to 254)`);
				// A static address already reported by another VM (or the host, dom0, XO) is refused outright.
				const ip = m ? `${lan}.${Number(m[1])}` : null;
				if (ip && (d.site.reserved.includes(ip) || (await d.vms()).some((v) => v.ip === ip))) throw new d.VerbError(409, `${ip} is already in use`);
				// Store and pass on the address in the normalised spelling that was checked above ("050" becomes "50"): the raw
				// text went to new-vm.sh, whose ping and cloud-init could read a leading-zero octet differently (E105).
				const net = ip ? `${ip}/24` : "dhcp";
				return { resolved: { distro, name, vcpus, memory_gib, disk_gib, network: net },
					summary: `Build a new ${distro} VM "${name}": ${vcpus} vCPU, ${memory_gib} GiB RAM, ${disk_gib} GiB disk, network ${net} (scripts/new-vm.sh, tagged agent-built)` };
			}
			case "vm_build_iso": {
				// A VM installed UNATTENDED from an installer ISO in the reviewed catalogue (iso-catalogue.json, isocatalogue.ts;
				// scripts/iso-vm.sh builds it). The model names a catalogue KEY only: URL, hashes, signing key, firmware and the
				// install method all come from the file. LAN, DHCP only (the installer configures the network itself).
				// Always the owner's Touch ID (never in POLICY_APPROVED).
				const iso = String(a?.iso ?? "");
				if (!ISO_KEY_RE.test(iso)) throw bad("iso: a key from the ISO catalogue (iso_catalogue lists them)");
				let cat;
				try { cat = loadIsoCatalogue(LIMITS); } catch (e) { throw new d.VerbError(500, `ISO catalogue unreadable: ${String((e as Error).message).slice(0, 300)}`); }
				const e = cat[iso];
				if (!e) throw bad(`iso: unknown ${iso} (known: ${Object.keys(cat).join(", ") || "none"})`);
				const name = String(a?.name ?? "");
				if (!NAME_RE.test(name)) throw bad(NAME_RULE);
				if ((await d.vms()).some((v) => v.name.toLowerCase() === name.toLowerCase())) throw new d.VerbError(409, `a VM called ${name} already exists`);
				const vcpus = num("vcpus"), memory_gib = num("memory_gib"), disk_gib = num("disk_gib");
				const small = ([["vcpus", vcpus], ["memory_gib", memory_gib], ["disk_gib", disk_gib]] as const).filter(([k, v]) => v < e.min[k]);
				if (small.length) throw bad(`${iso} needs at least ${small.map(([k]) => `${k} ${e.min[k]}`).join(", ")}`);
				if (a?.network !== undefined && a.network !== "dhcp") throw bad("network: an ISO-built VM takes its LAN address by DHCP (only 'dhcp')");
				return { resolved: { iso, file: e.file, sha256: e.sha256, recipe: e.recipe, name, vcpus, memory_gib, disk_gib, network: "dhcp" },
					summary: `Build a new VM "${name}" from the installer ISO ${iso} (${e.description}): ${vcpus} vCPU, ${memory_gib} GiB RAM, ${disk_gib} GiB disk, LAN by DHCP, unattended install (scripts/iso-vm.sh: ISO verified by its pinned SHA-256 and signature; encrypted disk with passwordless boot, passphrase in the Keychain, SSH by key only; tagged agent-built, iso:${iso}, no-auto-patch)` };
			}
			case "host_firmware": {
				// Phase 13: a firmware update of the HOST (iLO 4, Smart Array H240, system ROM) from the reviewed firmware catalogue
				// (firmwarecatalogue.ts; scripts/firmware-apply.sh flashes). The caller names a catalogue KEY and nothing else:
				// package, hash, method and target version all come from the file. Always the owner's Touch ID: not in
				// POLICY_APPROVED, no window rule (create() has one only for vm_setup/vm_exec), refused at execute if approved
				// otherwise. Every refusal is checked again inside the lock (firmwareGate), and the card lives 24 h (create()).
				const key = String(a?.key ?? "");
				const extra = a && typeof a === "object" ? Object.keys(a).filter((k) => k !== "key") : [];
				if (!FW_KEY_RE.test(key) || extra.length) throw bad("host_firmware takes { key } only: a key from the firmware catalogue (GET /v1/firmware names the one that installs an update)");
				const g = await firmwareGate(key, false);
				if (!g.ok) throw new d.VerbError(409, `host_firmware ${key} refused: ${g.why}`);
				const e = g.e, host = e.reboot === "host";
				const label = e.component === "ilo4" ? "iLO 4" : e.component === "h240" ? "Smart Array H240 controller" : "system ROM";
				return { resolved: { key, component: e.component, from: g.from, to: e.version, method: e.method, reboot: e.reboot, sha256: e.package.sha256, file: e.package.file, guests: g.guests },
					summary: `FIRMWARE UPDATE of the host's ${label}: ${g.from} → ${e.version} (catalogue ${key}: ${e.package.file}, SHA-256 ${e.package.sha256}; method ${e.method}). Approval starts it at once. ${host ? `${FW_HOST_REBOOT_TEXT}. Guests that go down: ${g.guests.join(", ") || "none"}` : "No host reboot: the iLO restarts itself (the console and the hardware monitor lose it for a few minutes)"}` };
			}
			case "host_maintenance": {
				// Roadmap 2.1: a whole host maintenance cycle (scripts/host-maintenance.sh): every running guest down, the host
				// reboots or powers off, everything back. Args exactly { mode, reason }; mode compared strictly (a list holding
				// "reboot" must not pass as one); reason cleaned by maintenance.ts cleanReason (control characters to spaces,
				// 3..200 characters, else refused). Always the owner's Touch ID (not in POLICY_APPROVED, no window rule, refused
				// at execute otherwise); the card lives 24 h (create()); the gate is checked again inside the lock.
				const extra = a && typeof a === "object" && !Array.isArray(a) ? Object.keys(a).filter((k) => k !== "mode" && k !== "reason") : ["(not an object)"];
				const mode = a?.mode;
				if (extra.length || (mode !== "reboot" && mode !== "poweroff")) throw bad("host_maintenance takes { mode, reason } only: mode \"reboot\" or \"poweroff\"");
				const reason = cleanReason(a.reason);
				if (reason === null) throw bad("host_maintenance: reason is required, 3 to 200 characters (why the host goes down)");
				const g = await maintGate(false);
				if (!g.ok) throw new d.VerbError(409, `host_maintenance refused: ${g.why}`);
				return { resolved: { mode, reason, guests: g.guests }, summary: maintenanceSummary(mode, reason, g.guests) };
			}
			case "host_guests_up": {
				// Roadmap 2.1: start the recorded guests of one ended, unfinished cycle (a health hold, a Stop while the host was
				// off, a failure after the guests went down). Args exactly { plan: <cycle plan id> }; the guests come from that
				// cycle's state file, never from the caller. Always the owner's Touch ID, card 24 h, checked again in the lock.
				const extra = a && typeof a === "object" && !Array.isArray(a) ? Object.keys(a).filter((k) => k !== "plan") : ["(not an object)"];
				const cyc = a?.plan;
				if (extra.length || typeof cyc !== "string" || !/^p-[a-z0-9]{10,40}$/.test(cyc)) throw bad("host_guests_up takes { plan } only: the id of the host_maintenance (or host_firmware, or host_bios) plan whose guests are down");
				const c = guestsUpCheck(cyc, false);
				if (!c.ok) throw new d.VerbError(c.status, `host_guests_up refused: ${c.why}`);
				// Roadmap 2.2: for a BIOS experiment the cycle file (experiment or backout-<n>) is part of the approved content.
				return { resolved: { plan: cyc, job: c.st.job, mode: c.st.mode, guests: c.guests, ...(c.tag ? { cycle_file: c.tag } : {}) },
					summary: guestsUpSummary(cyc, c.st, c.tag ? `BIOS experiment (its ${c.tag === "experiment" ? "experiment" : c.tag} cycle)` : undefined,
						// Final review item 1: what the BIOS probably is now, and that a host reboot must still apply the previous value.
						c.tag ? biosGuestsUpNote(c.tag, ((r) => (r.ok ? r.st : null))(readBiosJobState(d.stateDir, cyc))) : undefined) };
			}
			case "host_bios": {
				// Roadmap 2.2 (Task 4): a BIOS cooling experiment (scripts/bios-apply.sh): the value set pending, a clean host
				// reboot, the value proven active, a watch, and a back-out (a second reboot) by itself when the catalogue's rule
				// trips. Args exactly { setting, value } (strings; the catalogue's). Always the owner's Touch ID (not in
				// POLICY_APPROVED, refused at execute otherwise); the card lives 24 h; the gate runs again inside the lock.
				const extra = a && typeof a === "object" && !Array.isArray(a) ? Object.keys(a).filter((k) => k !== "setting" && k !== "value") : ["(not an object)"];
				const setting = a?.setting, value = a?.value;
				if (extra.length || typeof setting !== "string" || typeof value !== "string") throw bad("host_bios takes { setting, value } only: a setting and one of its values from the BIOS catalogue (GET /v1/bios lists them)");
				let cat: BiosCatalogue;
				try { cat = (d.bios?.catalogue ?? loadBiosCatalogue)(); } catch (x) { throw new d.VerbError(500, `BIOS catalogue unreadable: ${clip(x)}`); }
				const e = Object.prototype.hasOwnProperty.call(cat.entries, setting) ? cat.entries[setting] : undefined;
				if (!e) throw bad(`host_bios: ${clip(setting).slice(0, 40)} is not a setting of the BIOS catalogue (known: ${Object.keys(cat.entries).join(", ")})`);
				if (!e.values.includes(value)) throw bad(`host_bios: ${clip(value).slice(0, 40)} is not one of ${setting}'s values (${e.values.join(", ")})`);
				const g = await biosGate(setting, value, false);
				if (!g.ok) throw new d.VerbError(409, `host_bios refused: ${g.why}`);
				const h = biosHistory(biosExperiments(d.stateDir), value, biosNow());
				return { resolved: { setting, value, from: g.active, rule: g.rule, guests: g.guests, history: h ? { line: h.line, plan: h.run.plan } : null },
					summary: biosSummary({ setting, from: g.active, to: value, rule: g.rule, budgetMs: biosBudgetMs(d.stateDir), now: new Date(now()), history: h?.line ?? null, guests: g.guests }) };
			}
			case "sandbox_create": {
				const distro = String(a?.distro ?? "");
				if (!SANDBOX_DISTROS.has(distro)) throw bad("distro must be rocky9, rocky10, arch or ubuntu2404");
				const blocked = distroBlocked(distro);
				if (blocked) throw new d.VerbError(409, blocked);
				const name = String(a?.name ?? "");
				if (!NAME_RE.test(name)) throw bad(NAME_RULE);
				const me = actingOwner();
				// The administrator names the owner (default: itself); everyone else builds only for themselves.
				const owner = me === ADMIN_OWNER && a?.owner !== undefined ? String(a.owner) : me;
				if (!OWNER_RE.test(owner)) throw bad("owner: lower-case letters, digits or dashes, starting with a letter");
				if (RESERVED_OWNERS.has(owner)) throw bad(`owner: ${owner} is reserved for the agent's system conversations`);
				if (a?.owner !== undefined && a.owner !== owner) throw new d.VerbError(403, `a sandbox can only be created for the caller's own owner (${me}), not ${String(a.owner).slice(0, 40)}`);
				if ((await d.vms()).some((v) => v.name.toLowerCase() === name.toLowerCase())) throw new d.VerbError(409, `a VM called ${name} already exists`);
				const vcpus = num("vcpus"), memory_gib = num("memory_gib"), disk_gib = num("disk_gib");
				// Phase 11 (PHASE11.md): an optional profile (sandbox-profiles.json; new-vm.sh clones its newest template) and
				// an optional lifetime in whole hours (the sandbox is tagged expires:<time>; the sandboxes duty reports it).
				let profile: string | null = null, expires: string | null = null;
				if (a?.profile !== undefined) {
					profile = String(a.profile);
					if (!/^[a-z][a-z0-9-]{1,30}$/.test(profile)) throw bad("profile: lower-case letters, digits and dashes (see sandbox-profiles.json)");
					let known: string[];
					try { known = Object.keys(loadProfiles().profiles); } catch (e) { throw new d.VerbError(500, `sandbox profiles unreadable: ${String((e as Error).message).slice(0, 200)}`); }
					if (!known.includes(profile)) throw bad(`profile: unknown ${profile} (known: ${known.join(", ")})`);
				}
				if (a?.ttl_h !== undefined) {
					if (!Number.isInteger(a.ttl_h) || a.ttl_h < 1 || a.ttl_h > 720) throw bad("ttl_h: the sandbox's lifetime in whole hours, 1-720");
					expires = `${new Date(Date.now() + a.ttl_h * 3600_000).toISOString().slice(0, 16)}Z`;
				}
				// Quota: what all sandboxes (and builds in progress), and this owner's, would use with this one added.
				const { total, owner: mine, over } = await quotaWith({ name, owner, vcpus, memory_gib, disk_gib });
				return { resolved: { distro, name, owner, by: me, vcpus, memory_gib, disk_gib, network: `agents-${owner}`, profile, expires, quota_after: { total, owner: mine }, over_quota: over },
					summary: `Create sandbox "${name}" for ${owner}${me !== owner ? ` (by the administrator, ${me})` : ""}: ${distro}, ${vcpus} vCPU, ${memory_gib} GiB RAM, ${disk_gib} GiB disk on agents-${owner}${profile ? `, profile ${profile}` : ""}${expires ? `, expires ${expires}` : ""}${over.length ? ` (OVER QUOTA: ${over.join("; ")})` : ""}` };
			}
			case "sandbox_reset":
			case "sandbox_destroy": {
				const vm = await vmOf(a?.name);
				if (!vm.tags.includes("sandbox")) throw new d.VerbError(403, `${vm.name} is not a sandbox (no tag "sandbox"); only sandboxes can be ${verb === "sandbox_reset" ? "reset" : "destroyed"} this way`);
				const owner = vm.tags.find((t: string) => t.startsWith("owner:"))?.slice(6) ?? null;
				const me = actingOwner();
				if (!owner || !OWNER_RE.test(owner)) throw new d.VerbError(403, `${vm.name} has no valid owner tag; fix its tags by hand first`);
				if (owner !== me && me !== ADMIN_OWNER) throw new d.VerbError(403, `${vm.name} belongs to ${owner}, not ${me}: a conversation acts only on its own owner's sandboxes`);
				const by = me !== owner ? ` (by the administrator, ${me})` : "";
				// A contained sandbox: a reset would wipe the evidence, so it needs the owner's Touch ID (never policy).
				const contained = vm.tags.includes("contained");
				return { resolved: { vm: vm.name, uuid: vm.uuid, owner, by: me, ip: vm.ip, ...(contained ? { contained: true } : {}) },
					summary: verb === "sandbox_reset" ? `Reset sandbox ${vm.name} (owner ${owner})${by} to its "clean" snapshot (everything since is lost)${contained ? " — it is CONTAINED: the reset wipes the evidence, so it needs the owner" : ""}` : `DESTROY sandbox ${vm.name} (owner ${owner})${by}: delete the VM, its disks and snapshots${contained ? " — it is CONTAINED: destroying it also destroys the evidence" : ""}` };
			}
			case "sandbox_exec": {
				// F16 (2026-12-02, owner's decision): the administrator ("ops") running a command in ANOTHER owner's sandbox needs
				// the owner's Touch ID. The broker holds no sandbox key, so it only AUTHORISES: the plan names the sandbox, the
				// exact command and directory; once approved, execute() marks it done and the agent's sandbox_exec runs exactly
				// that, once (agent/src/sandbox.ts). An owner's own sandboxes need no plan, and nobody else may ask.
				const vm = await vmOf(a?.name);
				if (!vm.tags.includes("sandbox")) throw new d.VerbError(403, `${vm.name} is not a sandbox (no tag "sandbox")`);
				const owner = vm.tags.find((t: string) => t.startsWith("owner:"))?.slice(6) ?? null;
				const me = actingOwner();
				if (!owner || !OWNER_RE.test(owner)) throw new d.VerbError(403, `${vm.name} has no valid owner tag; fix its tags by hand first`);
				if (owner === me) throw bad(`${vm.name} is ${me}'s own sandbox: run the command directly, no plan is needed`);
				if (me !== ADMIN_OWNER) throw new d.VerbError(403, `${vm.name} belongs to ${owner}, not ${me}: a conversation acts only on its own owner's sandboxes`);
				if (vm.tags.includes("contained")) throw new d.VerbError(409, `${vm.name} is CONTAINED (emergency stop): only the owner can release it first (vm_release, Touch ID)`);
				const command = a?.command, cwd = a?.cwd ?? "/home/ops";
				if (typeof command !== "string" || !command.trim() || command.length > EXEC_COMMAND_MAX)
					throw bad(`command: a shell command line of 1-${EXEC_COMMAND_MAX} characters`);
				if (!execTextShowable(command) || (typeof cwd === "string" && !execTextShowable(cwd)))
					throw bad("command and cwd may not hold control characters (other than line feed and tab), invisible format characters (bidi overrides, zero-width) or Unicode line separators: the owner must see exactly what runs");
				if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.length > EXEC_CWD_MAX || /[\u0000-\u001f\u007f]/.test(cwd))
					throw bad(`cwd: an absolute directory of at most ${EXEC_CWD_MAX} characters, no control characters`);
				// The command is shown WHOLE with its line feeds and tabs as visible escapes (the only controls left), so what
				// the owner approves is what runs; the card also shows the raw command in a pre-wrap row (approvals.js).
				const shown = command.replace(/[\n\t]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
				return { resolved: { vm: vm.name, uuid: vm.uuid, owner, by: me, command, cwd },
					summary: `Run a command in ANOTHER OWNER'S sandbox ${vm.name} (owner ${owner}) for the administrator (${me}), in ${cwd}: ${shown}` };
			}
			case "vm_setup":
			case "vm_exec": {
				// Changes INSIDE an agent-built VM (guestops.ts; owner's decision 2026-12-03). Only a running VM tagged
				// agent-built, not a sandbox (sandbox_exec is for those), not contained; never by policy (create() has no rule
				// for these verbs, so they always wait for the owner's Touch ID).
				const vm = notContained(await vmOfInner(a?.name, true, ["Running"]));
				const tags: string[] = vm.tags ?? [];
				if (tags.includes("sandbox")) throw new d.VerbError(403, `${vm.name} is a sandbox: use sandbox_exec`);
				// Stage 5: besides the VMs it built, the agent may change a long-lived guest once that guest has the agent's own
				// logged account (agent-access.sh tags it vmh-agent): through the gate only, never the legacy root route. Never
				// the sandbox gateway (infra). Windows (stage 6, 2026-12-04): only with the agent's account (its gate,
				// guest/vmh-agent-gate.ps1), only vm_exec, and the command is a PowerShell script.
				const windows = tags.includes("os:windows");
				if (!tags.includes("agent-built") || windows) {
					if (!tags.includes("vmh-agent")) throw new d.VerbError(403, `${vm.name} is neither agent-built nor given the agent's logged account (tag "vmh-agent", scripts/agent-access.sh install): the agent cannot change its inside`);
					if (tags.includes("infra")) throw new d.VerbError(403, `${vm.name} is infrastructure (tag infra): its inside is changed by its own setup script, not by vm_setup/vm_exec`);
				}
				if (windows && verb === "vm_setup") throw new d.VerbError(409, `${vm.name} runs Windows: the typed set-up is for Linux; use vm_exec with a PowerShell script`);
				if (!vm.ip) throw new d.VerbError(409, `${vm.name} reports no IP address: is its guest agent running?`);
				// The Xen Orchestra VM: always the owner's Touch ID, never a window, never during a backup (checked at execute).
				const isXo = !!(d.xoAddr && vm.ip === d.xoAddr);
				const xoNote = isXo ? " — this is XEN ORCHESTRA (the console and the agent depend on it; snapshot through dom0; it must answer again afterwards)" : "";
				if (verb === "vm_setup") {
					if (!SETUP_DISTROS.test(String(vm.distro ?? ""))) throw new d.VerbError(409, `${vm.name}: set-up knows Rocky Linux, RHEL, Debian and Arch Linux, not ${vm.distro ?? "this OS"}`);
					const spec = checkSetup(a, bad);
					return { resolved: { vm: vm.name, uuid: vm.uuid, ip: vm.ip, distro: vm.distro, spec, ...(isXo ? { xo: true } : {}) }, summary: describeSetup(vm.name, spec) + xoNote };
				}
				// Windows: the agent's account IS an administrator (there is no lesser user), so it always runs "as root" (the gate's
				// run-root), whatever as_root says; the default directory is the gate's own work folder.
				const asRoot = a?.as_root === true || windows, built = tags.includes("agent-built") && !windows;
				// A long-lived guest has no ops account: "not as root" there means the agent's own account (through the gate).
				const command = a?.command, cwd = a?.cwd ?? (windows ? WIN_EXEC_CWD : built ? "/home/ops" : asRoot ? "/root" : "/home/vmh-agent");
				const tmin = a?.timeout_min === undefined ? EXEC_TIMEOUT_MIN.default : Number(a.timeout_min);
				if (typeof command !== "string" || !command.trim() || command.length > EXEC_COMMAND_MAX)
					throw bad(`command: a shell command line of 1-${EXEC_COMMAND_MAX} characters`);
				if (!execTextShowable(command) || (typeof cwd === "string" && !execTextShowable(cwd)))
					throw bad("command and cwd may not hold control characters (other than line feed and tab), invisible format characters (bidi overrides, zero-width) or Unicode line separators: the owner must see exactly what runs");
				if (windows) {
					// The gate splits its request on spaces and takes a drive path: no spaces, quotes or wildcard characters.
					if (typeof cwd !== "string" || cwd.length > EXEC_CWD_MAX || !WIN_CWD_RE.test(cwd))
						throw bad(`cwd: a Windows drive path (C:\\…) of at most ${EXEC_CWD_MAX} characters, without spaces, quotes, wildcards or control characters`);
				} else if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.length > EXEC_CWD_MAX || /[\u0000-\u001f\u007f]/.test(cwd))
					throw bad(`cwd: an absolute directory of at most ${EXEC_CWD_MAX} characters, no control characters`);
				if (!Number.isInteger(tmin) || tmin < EXEC_TIMEOUT_MIN.min || tmin > EXEC_TIMEOUT_MIN.max) throw bad(`timeout_min: a whole number of minutes from ${EXEC_TIMEOUT_MIN.min} to ${EXEC_TIMEOUT_MIN.max}`);
				// Shown WHOLE, line feeds and tabs as visible escapes, exactly as sandbox_exec's (B2): what is approved is what runs.
				const shown = command.replace(/[\n\t]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
				if (windows)
					return { resolved: { vm: vm.name, uuid: vm.uuid, ip: vm.ip, as: "root", cwd, timeout_min: tmin, command, windows: true },
						summary: `Run a POWERSHELL script on the WINDOWS guest ${vm.name} as the agent's administrator account vmh-agent (an administrator: treat it as full control) in ${cwd} (limit ${tmin} min; snapshot first, deleted only if it exits 0; logged in the guest's Application event log): ${shown}` };
				return { resolved: { vm: vm.name, uuid: vm.uuid, ip: vm.ip, as: asRoot ? "root" : "ops", cwd, timeout_min: tmin, command, ...(isXo ? { xo: true } : {}) },
					summary: `Run a shell command on ${vm.name} AS ${asRoot ? "ROOT" : built ? "ops (ops has passwordless sudo: treat it as root)" : "the agent's account vmh-agent (it has passwordless sudo: treat it as root)"} in ${cwd} (limit ${tmin} min; snapshot first, deleted only if it exits 0)${xoNote}: ${shown}` };
			}
			case "vm_delegate": {
				// Phase 10 stage 3: a delegated window (delegations.ts). Always the owner's Touch ID; never xo; one named
				// conversation (never triage, watch or ops: ops reads every owner's sandbox output, which must not steer
				// commands approved by policy, the F16 rule); 1-10 running agent-built VMs that are not sandboxes.
				if (!d.delegations) throw new d.VerbError(501, "delegated windows are not enabled in this broker");
				const conv = String(a?.conversation ?? "");
				if (!OWNER_RE.test(conv)) throw bad("conversation: the name of the ONE conversation that may use the window (lower-case letters, digits, dashes)");
				if (RESERVED_OWNERS.has(conv) || conv === ADMIN_OWNER) throw new d.VerbError(403, `${conv} cannot hold a window: name a dedicated conversation (triage and watch are the agent's own; ops reads every sandbox's output)`);
				const names = Array.isArray(a?.vms) ? [...new Set(a.vms.map((x: unknown) => String(x ?? "")))] as string[] : [];
				if (!names.length || names.length > WINDOW_MAX_VMS) throw bad(`vms: 1-${WINDOW_MAX_VMS} VM names`);
				const vms: { name: string; uuid: string }[] = [];
				for (const n of names) {
					const vm = notContained(await vmOf(n, "Running"));
					const tags: string[] = vm.tags ?? [];
					if (vm.ip && d.xoAddr && vm.ip === d.xoAddr) throw new d.VerbError(403, `${vm.name} runs Xen Orchestra: every change there needs the owner's Touch ID; it can never be in a window`);
					if (!tags.includes("agent-built")) throw new d.VerbError(403, `${vm.name} is not an agent-built VM: windows cover only VMs the agent's set-up tools can change`);
					if (tags.includes("sandbox")) throw new d.VerbError(403, `${vm.name} is a sandbox: sandboxes have their own rules`);
					vms.push({ name: vm.name, uuid: vm.uuid });
				}
				const minutes = a?.minutes === undefined ? WINDOW_MIN.default : Number(a.minutes);
				if (!Number.isInteger(minutes) || minutes < WINDOW_MIN.min || minutes > WINDOW_MIN.max) throw bad(`minutes: a whole number from ${WINDOW_MIN.min} to ${WINDOW_MIN.max}`);
				const note = String(a?.note ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
				return { resolved: { conversation: conv, vms, minutes, note },
					summary: `DELEGATE for ${minutes} min to conversation "${conv}": set-ups and commands on ${vms.map((v) => v.name).join(", ")} run WITHOUT asking you again (each VM snapshotted when the window opens; you can revoke it at any time)${note ? `. Note: ${note}` : ""}` };
			}
			case "restore_test": {
				// Roadmap 2.7 (R1): prove that `vm`'s newest XO backup restores and boots (scripts/restore-test.sh). An OWNER verb:
				// the owner's Touch ID per run; only the rotation's own plan (createRotation) may be approved by policy, and only with
				// RESTORE_POLICY=auto. Args exactly { vm }; the name must be one the job accepts. Never the XO VM (by name in vmOf
				// and by SITE_XO_UUID), a sandbox, a restore-test copy, or a contained VM. Gates: restoreGate (also inside the lock).
				if (d.restoresOff) throw new d.VerbError(503, RESTORES_OFF_TEXT);
				const extra = a && typeof a === "object" && !Array.isArray(a) ? Object.keys(a).filter((k) => k !== "vm") : ["(not an object)"];
				const name = a?.vm;
				if (extra.length || typeof name !== "string" || !name) throw bad("restore_test takes { vm } only: the name of a long-lived VM");
				if (!SOURCE_NAME_RE.test(name)) throw bad(`vm: ${RESTORE_SOURCE_NAME_RULE}`);
				if (!d.restoreFacts) throw new d.VerbError(501, "restore tests are not enabled in this broker");
				const vm = await vmOf(name);
				const tags: unknown[] = vm.tags ?? [];
				if (d.xoUuid && String(vm.uuid).toLowerCase() === d.xoUuid.toLowerCase()) throw new d.VerbError(403, "restore_test refused: it is the Xen Orchestra VM (SITE_XO_UUID)");
				if (isRestoreCopy(tags)) throw new d.VerbError(403, `${vm.name} is a restore-test copy itself`);
				if (isSandbox(tags)) throw new d.VerbError(403, `${vm.name} is a sandbox: sandboxes are not restore-tested`);
				notContained(vm);
				const why = await restoreGate(vm, false);
				if (why) throw new d.VerbError(409, `restore_test refused: ${why}`);
				return { resolved: { vm: vm.name, uuid: vm.uuid },
					summary: `RESTORE TEST of ${vm.name}: restore its newest XO backup as a copy "${COPY_PREFIX}${vm.name} (<time>)", remove every network interface, boot it with no network, check it boots, record the proof, shut it down cleanly, then destroy ONLY that copy and its disks (R2 guard); a failed run keeps the copy, halted, for you (restore_cleanup). scripts/${RESTORE_TEST_SCRIPT}` };
			}
			case "restore_cleanup": {
				// Roadmap 2.7 (R2): destroy a restore-test copy a failed run kept. An OWNER verb (passkey only, refused otherwise at
				// execute). Args exactly { uuid } (the copy's). Only a VM tagged restore-test with the name prefix, and only one a run
				// RECORDED (the ledger's copy_uuid): its source comes from that record, never from the caller. A paused or contained
				// copy is allowed (Ruling D: the guard may have paused an unowned copy filling the SR) and the card says so. The job
				// (restore-cleanup.sh) runs the same R2 guard on dom0 before it destroys anything.
				if (d.restoresOff) throw new d.VerbError(503, RESTORES_OFF_TEXT);
				const extra = a && typeof a === "object" && !Array.isArray(a) ? Object.keys(a).filter((k) => k !== "uuid") : ["(not an object)"];
				const cu = String(a?.uuid ?? "").trim().toLowerCase();
				if (extra.length || !RESTORE_UUID_RE.test(cu)) throw bad("restore_cleanup takes { uuid } only: the uuid of the restore-test copy (GET /v1/restores lists leftovers)");
				if (d.xoUuid && cu === d.xoUuid.toLowerCase()) throw new d.VerbError(403, "restore_cleanup refused: it is the Xen Orchestra VM");
				let list: any[];
				try { list = await d.vms(); } catch (x) { throw new d.VerbError(502, `XO's VM list could not be read: ${clip(x)}`); }
				const v = (Array.isArray(list) ? list : []).find((x) => x && String(x.uuid).toLowerCase() === cu);
				if (!v) throw new d.VerbError(404, `no VM with uuid ${cu}`);
				if (!isRestoreCopy(v.tags) || typeof v.name !== "string" || !v.name.startsWith(COPY_PREFIX)) throw new d.VerbError(409, `restore_cleanup refused: ${cu} is not a restore-test copy (tag restore-test and the name prefix "${COPY_PREFIX}")`);
				// Review minor 4: the dom0 guard destroys only a halted (or paused) copy; a running one would fail after Touch ID.
				if (v.power_state === "Running") throw new d.VerbError(409, "restore_cleanup refused: the copy is Running: shut it down cleanly first (it has no network), then propose the cleanup again");
				const rec = createRestoreLedger(d.stateDir).copyRecord(cu);
				if (!rec) throw new d.VerbError(409, "restore_cleanup refused: no restore run recorded this copy (R2 lets only a recorded copy be destroyed this way): remove it by hand after a look");
				const busy = all().find((x) => x.verb === "restore_test" && x.status === "executing" && x.copy?.uuid === cu);
				if (busy) throw new d.VerbError(409, `restore_cleanup refused: plan ${busy.id} is still working on this copy`);
				// Task 2 final: the dom0 guard requires the copy's other-config restore-test-plan stamp (set at isolation) and is
				// given that plan id; a copy without one (its run died before isolation) is refused here, fail closed.
				if (!d.restoreCopyStamp) throw new d.VerbError(501, "restore_cleanup is not enabled in this broker (no reader for the copy's plan stamp)");
				let stamp: string | null;
				try { stamp = await d.restoreCopyStamp(cu); } catch (x) { throw new d.VerbError(502, `the copy's restore-test-plan stamp could not be read: ${clip(x)}`); }
				if (stamp === null || stamp === undefined || stamp === "") throw new d.VerbError(409, `restore_cleanup refused: ${STAMP_MISSING_TEXT}`);
				if (!/^p-[a-z0-9]{10,40}$/.test(String(stamp))) throw new d.VerbError(409, "restore_cleanup refused: the copy's restore-test-plan stamp is not a plan id: remove it by hand, with the owner's OK, after a look");
				if (stamp !== rec.plan) throw new d.VerbError(409, `restore_cleanup refused: the copy's restore-test-plan stamp (${stamp}) is not the run that recorded it (${rec.plan}): remove it by hand, with the owner's OK, after a look`);
				const src = (list as any[]).find((x) => x && String(x.uuid) === rec.source_uuid);
				const srcName = typeof src?.name === "string" ? src.name : rec.source;
				const contained = Array.isArray(v.tags) && v.tags.includes("contained");
				const power = typeof v.power_state === "string" ? v.power_state : "unknown";
				const copyName = String(v.name).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 120);
				return { resolved: { vm: srcName, uuid: rec.source_uuid, copy_uuid: cu, copy_name: copyName, copy_power: power, recorded_by: rec.plan, stamp, ...(contained ? { contained: true } : {}) },
					summary: `DESTROY the restore-test copy "${copyName}" (${cu}, ${power}${contained ? ", CONTAINED: destroying it also destroys the evidence" : ""}) of ${srcName}, with its disks, after the R2 guard on dom0 (recorded by plan ${rec.plan}; tag restore-test, the name prefix, its disks its own and none of ${srcName}'s): it cannot be undone. scripts/${RESTORE_CLEANUP_SCRIPT}` };
			}
			default: throw bad(`unknown verb ${verb}`);
		}
	}

	/** Quota use with `r` added: tagged sandboxes in XO, PLUS sandbox_create plans approved or running but not yet
	 *  visible as tagged VMs (two creates close together must not both fit the same free space). */
	async function quotaWith(r: { name: string; owner: string; vcpus: number; memory_gib: number; disk_gib: number }, excludeId?: string) {
		const tagged = await d.sandboxes();
		const inflight = all().filter((p) => p.verb === "sandbox_create" && p.id !== excludeId && ["approved", "executing"].includes(p.status)
			&& !tagged.some((s) => s.name === (p.resolved as any).name)).map((p) => ({ owner: (p.resolved as any).owner, ...(p.resolved as any) }));
		const list = [...tagged, ...inflight];
		const sum = (l: any[]) => ({ vcpus: l.reduce((n, s) => n + s.vcpus, 0) + r.vcpus, memory_gib: l.reduce((n, s) => n + s.memory_gib, 0) + r.memory_gib, disk_gib: l.reduce((n, s) => n + s.disk_gib, 0) + r.disk_gib });
		const total = sum(list), mine = sum(list.filter((s) => s.owner === r.owner));
		const over = [...(["vcpus", "memory_gib", "disk_gib"] as const).filter((k) => total[k] > QUOTA.total[k]).map((k) => `all sandboxes ${k} ${total[k]} > ${QUOTA.total[k]}`),
			...(["vcpus", "memory_gib", "disk_gib"] as const).filter((k) => mine[k] > QUOTA.owner[k]).map((k) => `owner ${r.owner} ${k} ${mine[k]} > ${QUOTA.owner[k]}`)];
		return { total, owner: mine, over };
	}

	/** W0.4: the phone learns that a plan waits for Touch ID. Text: the verb and a role word only (never a VM name, address or
	 *  argument: the card in the console has those). Called once, when create() makes the plan: a repeat of the same key returns
	 *  the stored plan earlier and never reaches it, and a plan sent back to the owner (backToOwner) does not push again. Not
	 *  awaited and never throws: a failing push must not stop a proposal. */
	const PENDING_WORDS: Record<string, string> = {
		vm_contain: "contain a VM", vm_release: "release a VM", vm_start: "start a VM", vm_clean_shutdown: "shut down a VM", vm_clean_reboot: "reboot a VM",
		snapshot_create: "snapshot a VM", snapshot_delete: "delete a snapshot", patch_vm: "patch a VM", vm_build: "build a VM", vm_build_iso: "build a VM from an ISO", host_firmware: "flash the host firmware",
		host_maintenance: "maintain the host (all guests go down)", host_guests_up: "start the guests after maintenance",
		restore_test: "prove a VM's backup restores", restore_cleanup: "remove a restore-test copy", host_bios: "try a BIOS cooling setting (the host reboots)",
		sandbox_create: "create a sandbox", sandbox_reset: "reset a sandbox", sandbox_destroy: "destroy a sandbox", sandbox_exec: "run a command in a sandbox",
		vm_setup: "set up a VM", vm_exec: "run a command in a VM", vm_delegate: "open a window on a VM",
	};
	const pushPending = (p: Plan) => {
		try {
			if (!d.push) return;
			void Promise.resolve(d.push(0, "Touch ID needed", `Touch ID needed: ${PENDING_WORDS[p.verb] ?? "approve a change"}`)).catch(() => {});
		} catch { /* never stops the proposal */ }
	};

	async function create(body: any): Promise<Plan> {
		const key = String(body?.key ?? "");
		if (!/^[\w:.-]{1,120}$/.test(key)) throw bad("key is required (the caller's idempotency key)");
		// Caller keys and the autopilot's keys are separate namespaces (F06): the autopilot's keys are predictable, and a
		// caller plan stored under one made the autopilot's runbook fail and trip its breaker. The prefix is reserved,
		// and the lookup below never returns an internal (rb_*) plan, whatever its key.
		if (key.startsWith(INTERNAL_KEY_PREFIX)) throw bad(`keys starting with ${INTERNAL_KEY_PREFIX} are reserved for the broker's autopilot`);
		// Roadmap 2.7: the restore rotation's keys are the broker's own (createRotation); a caller's plan under one would be
		// taken for the week's rotation plan.
		if (key.startsWith(ROTATION_KEY_PREFIX)) throw bad(`keys starting with ${ROTATION_KEY_PREFIX} are reserved for the broker's restore rotation`);
		const same = all().find((p) => p.key === key && !isInternal(p));
		if (same) return same; // the same tool call asking again (replay, wake) gets the same plan
		const { resolved, summary } = await resolve(String(body?.verb ?? ""), body?.args ?? {}, body?.as_owner);
		// host_firmware (phase 13, owner's decision), host_maintenance and host_guests_up (roadmap 2.1): an unapproved card
		// expires after 24 h, whatever ttl_s asks.
		const ttl = OWNER_DAY_VERBS.has(String(body?.verb)) ? 86400 : Math.min(Math.max(Number(body?.ttl_s ?? 86400) || 86400, 60), 86400);
		const p: Plan = { id: `p-${Date.now().toString(36)}${randomBytes(5).toString("hex")}`, key, verb: String(body.verb), args: body.args ?? {},
			resolved, summary, created: new Date(now()).toISOString(), expires: new Date(now() + ttl * 1000).toISOString(), status: "pending" };
		if (typeof body?.as_owner === "string" && OWNER_RE.test(body.as_owner)) p.asked_by = body.as_owner;
		// Policy approval (S5): sandbox create inside the quota, and sandbox reset, need no Touch ID; since F16 (2026-12-02)
		// only for the caller's own sandbox (`by` is the acting owner, `owner` the sandbox's).
		if (POLICY_APPROVED.has(p.verb) && !((resolved as any).over_quota?.length) && !(resolved as any).contained && (resolved as any).by === (resolved as any).owner) {
			markApproved(p, "policy (PHASE7.md S5: sandbox within quota)", "policy", "sandbox-quota");
			save(p);
			note(`plan ${p.id} approved by policy (sandbox within quota, PHASE7.md S5): ${summary}`);
			return p;
		}
		// Phase 10 stage 3: a set-up or command from the conversation that holds an open window on this VM runs by policy.
		// A window with a contained VM ends first (resolve() already refused a contained target).
		if ((p.verb === "vm_setup" || p.verb === "vm_exec") && d.delegations && typeof body?.as_owner === "string" && !(resolved as any).xo) {
			const w = d.delegations.covering(body.as_owner, String((resolved as any).uuid));
			if (w) {
				const all = await d.vms();
				const held = w.vms.find((v) => (all.find((x) => x.uuid === v.uuid)?.tags ?? []).includes("contained"));
				if (held) { d.delegations.end(w.id, `${held.name} was contained`); await d.logmd(`Window ended** \`${w.id}\`: ${held.name} was contained.`); }
				else {
					(p.resolved as any).delegation = w.id;
					p.summary = `${summary} [inside window ${w.id} for "${w.conversation}", until ${w.end.slice(11, 16)} UTC]`;
					markApproved(p, `delegation ${w.id} (window approved by the owner: ${w.approved_by})`, "policy", "window"); // after resolved.delegation and summary
					save(p);
					note(`plan ${p.id} approved by the owner's window ${w.id}: ${p.summary}`);
					return p;
				}
			}
		}
		// Phase 8: an emergency containment the policy allows runs at once.
		if (p.verb === "vm_contain" && (resolved as any).policy) {
			markApproved(p, String((resolved as any).policy), "policy", "containment");
			save(p);
			note(`plan ${p.id} approved by ${(resolved as any).policy}: ${summary}`);
			return p;
		}
		save(p);
		pushPending(p);
		note(`plan ${p.id} proposed, waiting for the owner until ${p.expires.slice(0, 16).replace("T", " ")} UTC: ${summary}`);
		return p;
	}

	/** Phase 8b: an approved plan made by the broker's own autopilot (never reachable over HTTP: the routes call
	 *  create(), whose resolve() does not know the rb_* verbs). The autopilot checked the preconditions itself. */
	async function createInternal(verb: string, args: Record<string, unknown>, summary: string, key: string, by: string): Promise<Plan> {
		if (!INTERNAL_VERB_RE.test(verb)) throw bad(`not an internal verb: ${verb}`);
		// Only an internal plan of the SAME verb counts as "the same attempt" (F06). Any other plan under this key (a caller
		// plan stored before the prefix was reserved, or another runbook's) is ignored: a fresh rb_* plan is made. Throwing
		// instead would again count as a failed runbook and trip the autopilot's breaker.
		const same = all().find((p) => p.key === key && p.verb === verb && isInternal(p));
		if (same) return same;
		const p: Plan = { id: `p-${Date.now().toString(36)}${randomBytes(5).toString("hex")}`, key, verb, args, resolved: args, summary,
			created: new Date(now()).toISOString(), expires: new Date(now() + 3600_000).toISOString(), status: "pending" };
		markApproved(p, by, "autopilot", "autopilot");
		save(p);
		note(`autopilot plan ${p.id} approved by ${by}: ${summary}`);
		return p;
	}

	/** Roadmap 2.7 (R1, R6): the restore rotation's plan for `vm` in `week` (restores.ts weekKey), attempt `n` of the week.
	 *  Never reachable over HTTP (create() refuses the key prefix). resolve() runs every gate; `resolved.rotation` marks the plan
	 *  as the rotation's (part of the approved content). With RESTORE_POLICY=auto (read now) it is approved by policy; otherwise
	 *  an owner card (24 h) with the usual push. The key starts "console-", so the agent's console runner executes it once the
	 *  owner approves it. Throws the gate's refusal (the rotation records it as the day's skip). */
	async function createRotation(vm: string, week: string, n: number): Promise<Plan> {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || !Number.isInteger(n) || n < 1 || n > 7) throw bad("rotation: bad week or attempt");
		const key = `${ROTATION_KEY_PREFIX}${week}${n > 1 ? `-${n}` : ""}`;
		const same = all().find((p) => p.key === key);
		if (same) return same;
		const { resolved, summary } = await resolve("restore_test", { vm }, undefined);
		resolved.rotation = week;
		const p: Plan = { id: `p-${Date.now().toString(36)}${randomBytes(5).toString("hex")}`, key, verb: "restore_test", args: { vm }, resolved,
			summary: `${summary} [weekly restore rotation, week of ${week}]`, created: new Date(now()).toISOString(), expires: new Date(now() + 86400_000).toISOString(), status: "pending", asked_by: "restore-rotation" };
		if (d.restorePolicy?.() === "auto") {
			markApproved(p, "policy (RESTORE_POLICY=auto: the weekly restore rotation, R1)", "policy", "restore-rotation");
			save(p);
			note(`plan ${p.id} approved by policy (RESTORE_POLICY=auto, weekly restore rotation): ${p.summary}`);
			return p;
		}
		save(p);
		pushPending(p);
		note(`plan ${p.id} proposed by the restore rotation, waiting for the owner until ${p.expires.slice(0, 16).replace("T", " ")} UTC: ${p.summary}`);
		return p;
	}

	/** W0.3: the challenge is issued for this plan's CONTENT as it stands now (purpose approve:<id>:<digest>), and the reply
	 *  carries the digest, so the console can check it is the content its card shows before asking for Touch ID.
	 *  Roadmap 3.2 Task 3: `origin` is the ceremony's page (undefined: the console, as before; the broker page passes its own);
	 *  the challenge is accepted only at the origin it was issued for (webauthn.ts). */
	function approveOptions(id: string, origin?: string) {
		const p = load(id);
		if (p.status !== "pending") throw new d.VerbError(409, `plan ${id} is ${p.status}`);
		const digest = planDigest(p);
		return { plan: p, digest, ...(d.approvalOptions(`approve:${p.id}:${digest}`, origin) as object) };
	}
	/** The digest is recomputed from the plan file read NOW (never taken from the request): a plan edited after
	 *  approve-options no longer matches the challenge's purpose, and the assertion is refused.
	 *  Roadmap 3.2 Task 3: the ONE approve path for both pages; `origin` as in approveOptions (the assertion must come from the
	 *  page its challenge was issued for), and keepAssertion stores the origin the verification really used. */
	async function approve(id: string, assertion: any, origin?: string): Promise<Plan> {
		const p = load(id);
		if (p.status !== "pending") throw new d.VerbError(409, `plan ${id} is ${p.status}`);
		const digest = planDigest(p);
		const v = d.verifyApproval(assertion, `approve:${p.id}:${digest}`, origin); // throws on anything wrong
		const c = v.credential;
		// Roadmap 3.2 (Task 2): the verified assertion is kept on the plan, so its audit record proves the owner signed this digest.
		markApproved(p, `${c.label} (${c.fingerprint})`, "passkey"); keepAssertion(p, v, v.origin); save(p);
		note(`plan ${p.id} approved by the owner with passkey ${c.fingerprint} (Touch ID; content ${digest.slice(0, 8)}): ${p.summary}`);
		// Quiet hours: shown as held at once (execute() holds it too), also while another host plan is executing (fix round 1,
		// minor 3: the held plan then waits for it at 09:00 as usual). Not when another covered plan is already queued: that
		// one is refused at execute (423 "queued") instead of a second plan being queued behind the first (two queued plans
		// would each wait for the other at 09:00).
		if (HOST_CYCLE_VERBS.has(p.verb) && !queuedOther(p)) quietHold(p);
		return p;
	}
	/** `opts.pendingOnly` (H19, agent-tools REVIEW-4): a caller withdrawing its own proposal (the agent's triage contain)
	 *  asks to deny it only while it is still pending. An approval the owner gave in the meantime is then left in force
	 *  and the plan comes back unchanged (status "approved"), instead of being withdrawn milliseconds after the Touch ID.
	 *  Only the boolean true selects it; without it deny() is as before. It can only make a deny do less, never approve. */
	async function deny(id: string, reason: unknown, opts: { pendingOnly?: boolean } = {}): Promise<Plan> {
		const p = load(id);
		// Pending: a plain denial. Approved but not started: the owner withdraws the approval (unless pendingOnly).
		// Anything else is decided or running already: denying again changes nothing.
		if (p.status !== "pending" && p.status !== "approved") return p;
		if (opts.pendingOnly === true && p.status === "approved") return p;
		const withdrawn = p.status === "approved";
		// The reason is free text from the caller (any broker-token holder): flatten line breaks and control characters
		// (C0, DEL, C1, Unicode line and paragraph separators) to one space BEFORE it is stored or logged. One LOG.md
		// entry is one paragraph; a reason with blank lines or "## " lines could forge entries and days there (F07).
		const clean = String(reason ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 200);
		p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: (withdrawn ? "approval withdrawn: " : "") + clean || undefined }; save(p);
		await d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}${p.decision.reason ? ` (${p.decision.reason})` : ""}. Nothing was changed.`);
		return p;
	}

	/** Start a detached job: zsh runs the script with its arguments as positional parameters (no shell
	 *  string is built from the arguments) and writes the exit code to a file when it ends.
	 *  `run` (Task 7): 0 for the first run; n > 0 for the broker's n-th resume of a host cycle, which logs to <id>.r<n>.log
	 *  with exit file <id>.r<n>.exit (the first run's log is kept as it was) and starts reading PUSH lines from the new log's
	 *  start while the count of pushes already sent carries over (the per-plan cap counts every run). */
	function startJob(p: Plan, script: string, args: string[], extraEnv: Record<string, string> = {}, run = 0) {
		const base = run > 0 ? `${p.id}.r${run}` : p.id;
		const log = join(dir, `${base}.log`), exitFile = join(dir, `${base}.exit`);
		// A left-over exit file of the same name would settle the new run at once with an old code.
		if (run > 0) { rmSync(exitFile, { force: true }); rmSync(`${exitFile}.tmp`, { force: true }); }
		// The exit code goes to a temporary name and is renamed into place (E033): the redirection creates the file before
		// the code is written, and a poll in that instant read an empty file as exit 0.
		const child = spawn(d.jobShell ?? "/bin/zsh", ["-c", 's=$1; shift; zsh "$s" "$@" > "$JOB_LOG" 2>&1; print -r -- $? > "$JOB_EXIT.tmp"; /bin/mv -f "$JOB_EXIT.tmp" "$JOB_EXIT"', "job", join(d.scripts, script), ...args],
			{ env: { ...d.env, ...extraEnv, JOB_LOG: log, JOB_EXIT: exitFile }, detached: true, stdio: "ignore" });
		// A failure to start (ENOENT, EAGAIN at the process limit) arrives as an 'error' event; with no listener Node
		// throws it as an uncaught exception and the broker exits (E030). Log it here; the missing pid below is what
		// fails the plan, synchronously, so execute() marks it failed and releases the lock.
		child.once("error", (e) => { console.error(`${new Date().toISOString()} plans: job ${p.id} (${script}) could not run: ${d.scrub(String(e?.message ?? e)).slice(0, 300)}`); });
		if (child.pid === undefined) throw new Error(`could not start the job process for ${script}`);
		child.unref();
		p.job = { pid: child.pid, pidStart: processStart(child.pid, PS), started: new Date().toISOString(), log, exitFile };
		if (run > 0) p.pushes = { offset: 0, sent: p.pushes?.sent ?? 0 };
		d.lockSetPid(holder(p), child.pid!);
	}

	/** One host cycle at a time (fix round 1, M4): another host plan (host_maintenance, host_firmware, host_guests_up) that is
	 *  running or resuming. A cycle waiting in "resuming" for someone else's lock holds no lock itself, so the lock alone
	 *  would let a second cycle start beside it.
	 *  Quiet hours (controller ruling, 2026-12-12): a plan approved and HELD for the end of the window (queued, not started)
	 *  blocks only another COVERED plan (a second host restart: 423 "queued"). Plans quiet hours do not cover, host_guests_up
	 *  (starting guests an earlier cycle left down) and an iLO-only host_firmware, still run at night beside it. The held plan
	 *  re-checks everything when the broker starts it at 09:00: if such a plan is still running then, the held one gets the
	 *  normal 423 ("another host plan is running"), is tried again at every poll and starts once that plan has ended, or
	 *  lapses at the end of its run window (45 min from 09:00) and must be proposed again. It never starts beside a running
	 *  cycle. */
	const otherHostPlan = (p: Plan): Plan | undefined => {
		const covered = quietReason(p.verb, p.resolved) !== null;
		return all().find((x) => x.id !== p.id && HOST_CYCLE_VERBS.has(x.verb)
			&& (x.status === "executing" || x.status === "resuming" || (covered && x.status === "approved" && typeof x.held_until === "string")));
	};
	/** Another host plan held for quiet hours (queued), whatever `p` is (approve() uses it: one queued plan at a time). */
	const queuedOther = (p: Plan): Plan | undefined => all().find((x) => x.id !== p.id && HOST_CYCLE_VERBS.has(x.verb) && x.status === "approved" && typeof x.held_until === "string");
	const hostBusyError = (b: Plan) => new d.VerbError(423, b.status === "approved"
		? `another host plan is queued for the end of quiet hours (${b.id}, ${b.verb}, held until ${String(b.held_until).slice(0, 16)}): execute this one after it has ended, or withdraw that one`
		: `another host plan is running (${b.id}, ${b.verb}, ${b.status}): execute this one after it has ended`);
	/** Quiet hours: hold `p` (an approved host plan) when quiet-hours.ts covers it, the hold is enforced and the local time is
	 *  inside 21:30-09:00. Sets held_until (the next 09:00) and hold_reason unless a future held_until is already set, and saves.
	 *  True when held: the caller then starts nothing and takes no lock (a maintenance lock held overnight would keep the
	 *  hardware monitor from acting). A plan already running or resuming never comes here: the clock never stops a cycle. */
	function quietHold(p: Plan): boolean {
		const why = quietReason(p.verb, p.resolved);
		const t = now();
		if (!why || quietOff) return false;
		// Roadmap 2.2 (Task 4): a host_bios plan also must be able to END before 21:30 in the worst case (latest start, bios.ts
		// latestStart: the cycle, the watch and a back-out cycle); otherwise it is held to 09:00 like a quiet-hours plan (same
		// fields, same 09:00 start through startHeld, same lapse push). QUIET_HOURS_OFF=1 (quietOff) switches this off too.
		let until: Date | null = null, reason = why;
		if (p.verb === "host_bios") {
			const ls = biosStartCheck(p, t);
			if (!ls.ok) {
				until = ls.holdUntil ?? nextQuietEnd(new Date(t));
				if (!inQuietHours(new Date(t))) reason = `latest start: two host cycles and the watch could end as late as ${String(ls.endsBy.getHours()).padStart(2, "0")}:${String(ls.endsBy.getMinutes()).padStart(2, "0")}, after ${QUIET_FROM}; starts at ${QUIET_TO}`;
			}
		} else if (inQuietHours(new Date(t))) until = nextQuietEnd(new Date(t));
		if (!until) return false;
		if (!(Date.parse(String(p.held_until ?? "")) > t)) {
			p.held_until = until.toISOString(); p.hold_reason = reason; p.held_at = new Date(t).toISOString(); save(p);
			note(`plan ${p.id} approved and held: ${reason}; the broker starts it itself at ${p.held_until.slice(0, 16)}Z unless the owner withdraws it: ${p.summary}`);
		}
		return true;
	}
	const heldError = (p: Plan) => new d.VerbError(423, `plan ${p.id} is held: ${p.hold_reason ?? "quiet hours"}; the broker starts it itself then (${String(p.held_until).slice(0, 16)}Z), unless the owner withdraws it`);

	/** Phase 13: run an approved host_firmware plan. The ops lock is taken FIRST, with kind "maintenance" (the hardware
	 *  monitor then refuses to act, as for the owner's hand work) and the approved guests (the guard's busy list), then
	 *  every refusal is checked again inside it, plus: the catalogue entry still names the bytes that were approved, and
	 *  no guest runs now that is not on the approved list. Any refusal: lock released, plan denied, nothing started (409).
	 *  Otherwise firmware-apply.sh <key> <sha256> starts at once as a job; settle() calls it done only on exit 0 AND a last line of
	 *  exactly "FIRMWARE_OK <key> <to>". The job reads the catalogue again by key after this check; the approved SHA-256
	 *  it is given (R5) lets it refuse an entry changed in that instant. */
	async function executeFirmware(p0: Plan, bound: string): Promise<Plan> {
		let p = p0;
		const r = p.resolved as any;
		// Stricter than approvedByPolicy(), which reads a decision without `via` (a plan from before `via` existed) by its text:
		// this verb is newer than `via`, so anything but an explicit passkey approval is refused.
		if (p.decision?.via !== "passkey" || approvedByPolicy(p)) {
			p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: "a firmware update needs the owner's Touch ID" }; save(p);
			d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Not approved by the owner's passkey; nothing was changed.`).catch(() => {});
			throw new d.VerbError(409, `plan ${p.id}: a firmware update needs the owner's Touch ID`);
		}
		const guests: string[] = Array.isArray(r.guests) ? r.guests.map((x: unknown) => String(x)) : [];
		// Fix round 1 (M4): one host cycle at a time (otherHostPlan: running, resuming, or held for quiet hours). The plan
		// stays approved (as for 423).
		const busy = otherHostPlan(p);
		if (busy) throw hostBusyError(busy);
		// Quiet hours: a firmware update that reboots the host does not START between 21:30 and 09:00 (an iLO update does).
		if (quietHold(p)) throw heldError(p);
		const lock = d.lockAcquire(holder(p), p.summary, { kind: "maintenance", ...(guests.length ? { vms: guests } : {}) });
		if (!lock.ok) throw new d.VerbError(423, `operation lock: ${lock.reason}`);
		// From here every path that does not start the job releases the lock: a maintenance lock held by the broker's own
		// (living) pid never goes stale and would keep the hardware monitor from acting.
		let why: string | null = null;
		try {
			d.invalidate(); // the VM list fresh, not the 10 s cache
			const g = await firmwareGate(String(r.key ?? ""), true);
			if (!g.ok) why = g.why;
			else {
				const e = g.e, changed: string[] = [];
				for (const [k, now, then] of [["component", e.component, r.component], ["version", e.version, r.to], ["method", e.method, r.method], ["reboot", e.reboot, r.reboot],
					["sha256", e.package.sha256, r.sha256], ["file", e.package.file, r.file]] as const) if (now !== then) changed.push(k);
				if (changed.length) why = `the catalogue entry ${r.key} changed since approval (${changed.join(", ")}): propose it again`;
				else if (e.reboot === "host") {
					const extra = g.guests.filter((n) => !guests.includes(n));
					if (extra.length) why = `running now but not on the approved list of guests: ${extra.join(", ")}: propose it again`;
				}
			}
		} catch (x) { why = `could not check again: ${clip(x)}`; }
		// The checks awaited the iLO and XO: the owner may have withdrawn the approval meanwhile, or it lapsed (REVIEW-1).
		let again: Plan;
		try { again = load(p.id); } catch (x) { d.lockRelease(holder(p)); throw x; }
		if (again.status !== "approved") { d.lockRelease(holder(p)); return again; }
		p = again;
		// W0.3: the copy read inside the lock must be the content checked before it (`bound`); `r` (the job's arguments) is
		// from that first copy, so equal digests mean the job gets exactly what the owner approved.
		const nb = bindingRefusal(p, bound);
		if (nb) refuseBinding(p, nb, true);
		if (why) {
			d.lockRelease(holder(p));
			p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: `refused at run time: ${why}` }; save(p);
			d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Refused at run time: ${why}; nothing was changed.`).catch(() => {});
			throw new d.VerbError(409, `host_firmware ${r.key} refused at run time: ${why}`);
		}
		inflight.add(p.id); // before the status is saved, so poll() never mistakes it for a cut-off action
		try { p.status = "executing"; save(p); }
		catch (x) { inflight.delete(p.id); d.lockRelease(holder(p)); throw x; } // nothing started; the plan file still says approved
		// R5 (controller, 2026-12-10): the approved package SHA-256 goes along as the 2nd argument; firmware-apply.sh refuses
		// when the catalogue entry it reads by key names other bytes (closes the race after the in-lock check).
		// Task 7 (ruling 9): FWAPPLY_PLAN_ID names the cycle's state file; the arguments are unchanged (phase 13's two).
		try { startJob(p, "firmware-apply.sh", [String(r.key), String(r.sha256)], { FWAPPLY_PLAN_ID: p.id }); }
		catch (x) {
			// The job never started (E030): release the lock rather than hold it for ever.
			inflight.delete(p.id); d.lockRelease(holder(p));
			p.status = "failed"; p.result = { error: clip(x) };
			try { save(p); } catch {}
			d.logmd(`Plan failed** \`${p.id}\`: ${p.summary}. The firmware job could not be started.${howApproved(p)}`).catch(() => {});
			return p;
		}
		// The job RUNS now and holds the lock (lockSetPid). If its record cannot be saved, the lock is NOT released under it and
		// the plan stays in `inflight`, so this process never settles it as an interrupted inline action; the lock goes stale
		// when the job's process ends. Residual: that plan file stays "executing" without a job until a broker restart, which
		// then settles it as interrupted (the job's log is still in the plans directory).
		try { save(p); } catch (x) { console.error(`${new Date().toISOString()} plans: firmware job ${p.id} started but its plan could not be saved: ${clip(x)}`); return p; }
		inflight.delete(p.id);
		note(`plan ${p.id} executing under a maintenance lock: ${p.summary}`);
		return p;
	}

	/** Roadmap 2.1: run an approved host_maintenance or host_guests_up plan, shaped like executeFirmware. Only an explicit
	 *  passkey approval runs (anything else: denied, 409, nothing taken). The ops lock is taken FIRST with kind "maintenance"
	 *  (the hardware monitor refuses to act and does not count the host's silence) naming the approved guests (the guard's
	 *  busy list); 423 leaves the plan approved. Inside the lock the gate runs again (maintGate / guestsUpCheck with inLock),
	 *  plus: for host_maintenance no guest runs now that is not on the approved list; for host_guests_up the cycle's state
	 *  still names the approved job and guests. Then the plan is re-read and its binding checked (W0.3). Any refusal: lock
	 *  released, plan denied, nothing started (409). Otherwise host-maintenance.sh starts at once as a job:
	 *  `<mode> <plan id>` or `guests-up <cycle plan id> <plan id>`; settle() calls it done only on exit 0 AND a last line of
	 *  exactly `MAINT_OK <mode>` / `MAINT_OK guests-up`. Every path that does not start the job releases the lock. */
	async function executeHostCycle(p0: Plan, bound: string): Promise<Plan> {
		let p = p0;
		const r = p.resolved as any;
		const maint = p.verb === "host_maintenance";
		const what = maint ? "a host maintenance cycle" : "starting the guests after maintenance";
		if (p.decision?.via !== "passkey" || approvedByPolicy(p)) {
			p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: `${what} needs the owner's Touch ID` }; save(p);
			d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Not approved by the owner's passkey; nothing was changed.`).catch(() => {});
			throw new d.VerbError(409, `plan ${p.id}: ${what} needs the owner's Touch ID`);
		}
		const guests: string[] = Array.isArray(r.guests) ? r.guests.map((x: unknown) => String(x)) : [];
		// Fix round 1 (M4): one host cycle at a time. A cycle waiting in "resuming" for someone else's lock holds no lock
		// itself, so the lock alone would let a second cycle start when it frees. The plan stays approved (as for 423).
		// Final review I5: host_guests_up too. guestsUpEligible proves only that ITS OWN cycle has ended; another cycle
		// may be resuming (say from host_back after a power-off, health not yet run), and starting guests beside it would
		// put them on a host nobody has checked.
		// Quiet hours: a plan held for the end of the window counts as busy too (otherHostPlan).
		const busy = otherHostPlan(p);
		if (busy) throw hostBusyError(busy);
		// Quiet hours: host_maintenance does not START between 21:30 and 09:00 (host_guests_up is not covered).
		if (quietHold(p)) throw heldError(p);
		const lock = d.lockAcquire(holder(p), p.summary, { kind: "maintenance", ...(guests.length ? { vms: guests } : {}) });
		if (!lock.ok) throw new d.VerbError(423, `operation lock: ${lock.reason}`);
		let why: string | null = null;
		try {
			d.invalidate(); // the VM list fresh, not the 10 s cache
			if (maint) {
				if (r.mode !== "reboot" && r.mode !== "poweroff") why = "the plan's mode is neither reboot nor poweroff";
				else {
					const g = await maintGate(true);
					if (!g.ok) why = g.why;
					else {
						const extra = g.guests.filter((n) => !guests.includes(n));
						if (extra.length) why = `running now but not on the approved list of guests: ${clip(extra.join(", "))}: propose it again`;
					}
				}
			} else {
				const c = guestsUpCheck(String(r.plan ?? ""), true);
				if (!c.ok) why = c.why;
				else if (c.st.job !== r.job || c.st.mode !== r.mode || JSON.stringify(c.guests) !== JSON.stringify(guests)) why = "the cycle's recorded guests changed since approval: propose it again";
				// Roadmap 2.2: a BIOS experiment's newest cycle file must still be the one approved (a later back-out is another card).
				else if ((c.tag ?? null) !== (typeof r.cycle_file === "string" ? r.cycle_file : null)) why = "the BIOS experiment's newest cycle changed since approval: propose it again";
			}
		} catch (x) { why = `could not check again: ${clip(x)}`; }
		// The checks awaited XO: the owner may have withdrawn the approval meanwhile, or it lapsed (as executeFirmware).
		let again: Plan;
		try { again = load(p.id); } catch (x) { d.lockRelease(holder(p)); throw x; }
		if (again.status !== "approved") { d.lockRelease(holder(p)); return again; }
		p = again;
		const nb = bindingRefusal(p, bound);
		if (nb) refuseBinding(p, nb, true);
		if (why) {
			d.lockRelease(holder(p));
			p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: `refused at run time: ${why}` }; save(p);
			d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Refused at run time: ${why}; nothing was changed.`).catch(() => {});
			throw new d.VerbError(409, `${p.verb} refused at run time: ${why}`);
		}
		inflight.add(p.id); // before the status is saved, so poll() never mistakes it for a cut-off action
		try { p.status = "executing"; save(p); }
		catch (x) { inflight.delete(p.id); d.lockRelease(holder(p)); throw x; }
		// Roadmap 2.2: guests-up of a BIOS experiment's cycle names the cycle file (bios/<cycle plan>.<tag>.json) as a 4th argument.
		const tag = !maint && typeof r.cycle_file === "string" && /^(experiment|backout-[1-9])$/.test(r.cycle_file) ? [r.cycle_file] : [];
		try { startJob(p, "host-maintenance.sh", maint ? [String(r.mode), p.id] : ["guests-up", String(r.plan), p.id, ...tag]); }
		catch (x) {
			inflight.delete(p.id); d.lockRelease(holder(p));
			p.status = "failed"; p.result = { error: clip(x) };
			try { save(p); } catch {}
			d.logmd(`Plan failed** \`${p.id}\`: ${p.summary}. The maintenance job could not be started.${howApproved(p)}`).catch(() => {});
			return p;
		}
		// As executeFirmware: the job runs and holds the lock; an unsaved record keeps the plan in `inflight`.
		try { save(p); } catch (x) { console.error(`${new Date().toISOString()} plans: maintenance job ${p.id} started but its plan could not be saved: ${clip(x)}`); return p; }
		inflight.delete(p.id);
		note(`plan ${p.id} executing under a maintenance lock: ${p.summary}`);
		return p;
	}

	/** Roadmap 2.2 (Task 4): run an approved host_bios plan, shaped like executeHostCycle. Only an explicit passkey approval
	 *  runs. One host cycle at a time (otherHostPlan); quiet hours AND the latest start (quietHold) hold it to 09:00. The ops
	 *  lock is taken FIRST with kind "maintenance" naming the approved guests (the job changes it to "job" for the watch and
	 *  back through settle's biosScan: Ruling B). Inside the lock biosGate runs again (the BIOS read live again), plus: the
	 *  active value is still the approved `from`, the catalogue's rule unchanged, no guest running that is not on the card.
	 *  Then the plan is re-read and its binding checked. Any refusal: lock released, denied, 409. Otherwise
	 *  `bios-apply.sh <setting> <value> <plan id>` starts at once as a job; settle() calls it done only on exit 0 AND the
	 *  whole last line `BIOS_OK <setting> <value>`. */
	async function executeBios(p0: Plan, bound: string): Promise<Plan> {
		let p = p0;
		const r = p.resolved as any;
		if (p.decision?.via !== "passkey" || approvedByPolicy(p)) {
			p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: "a BIOS experiment needs the owner's Touch ID" }; save(p);
			d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Not approved by the owner's passkey; nothing was changed.`).catch(() => {});
			throw new d.VerbError(409, `plan ${p.id}: a BIOS experiment needs the owner's Touch ID`);
		}
		const guests = planGuests(p);
		const busy = otherHostPlan(p);
		if (busy) throw hostBusyError(busy);
		if (quietHold(p)) throw heldError(p);
		const lock = d.lockAcquire(holder(p), p.summary, { kind: "maintenance", ...(guests.length ? { vms: guests } : {}) });
		if (!lock.ok) throw new d.VerbError(423, `operation lock: ${lock.reason}`);
		let why: string | null = null;
		try {
			d.invalidate(); // the VM list fresh, not the 10 s cache
			const g = await biosGate(String(r.setting ?? ""), String(r.value ?? ""), true, p.id);
			if (!g.ok) why = g.why;
			else if (g.active !== r.from) why = `the active value is now ${clip(g.active).slice(0, 40)}, not ${clip(r.from).slice(0, 40)} as approved: propose it again`;
			else if (JSON.stringify(g.rule) !== JSON.stringify(r.rule)) why = "the catalogue's back-out rule changed since approval: propose it again";
			else {
				const extra = g.guests.filter((n) => !guests.includes(n));
				if (extra.length) why = `running now but not on the approved list of guests: ${clip(extra.join(", "))}: propose it again`;
			}
		} catch (x) { why = `could not check again: ${clip(x)}`; }
		let again: Plan;
		try { again = load(p.id); } catch (x) { d.lockRelease(holder(p)); throw x; }
		if (again.status !== "approved") { d.lockRelease(holder(p)); return again; }
		p = again;
		const nb = bindingRefusal(p, bound);
		if (nb) refuseBinding(p, nb, true);
		if (why) {
			d.lockRelease(holder(p));
			p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: `refused at run time: ${why}` }; save(p);
			d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Refused at run time: ${why}; nothing was changed.`).catch(() => {});
			throw new d.VerbError(409, `host_bios refused at run time: ${why}`);
		}
		inflight.add(p.id);
		try { p.status = "executing"; p.bios = { started: new Date().toISOString() }; save(p); }
		catch (x) { inflight.delete(p.id); d.lockRelease(holder(p)); throw x; }
		try { startJob(p, BIOS_SCRIPT, [String(r.setting), String(r.value), p.id]); }
		catch (x) {
			inflight.delete(p.id); d.lockRelease(holder(p));
			p.status = "failed"; p.result = { error: clip(x) };
			try { save(p); } catch {}
			d.logmd(`Plan failed** \`${p.id}\`: ${p.summary}. The BIOS job could not be started.${howApproved(p)}`).catch(() => {});
			return p;
		}
		try { save(p); } catch (x) { console.error(`${new Date().toISOString()} plans: BIOS job ${p.id} started but its plan could not be saved: ${clip(x)}`); return p; }
		inflight.delete(p.id);
		note(`plan ${p.id} executing under a maintenance lock: ${p.summary}`);
		return p;
	}

	/** Roadmap 2.7: run an approved restore_test or restore_cleanup plan, shaped like executeHostCycle.
	 *  Approval (R1): restore_cleanup only by the owner's passkey; restore_test by passkey, or by policy only when it is the
	 *  rotation's own plan (resolved.rotation) AND RESTORE_POLICY=auto still holds now (switched off since: back to the owner,
	 *  pending, nothing taken). Anything else: denied, 409.
	 *  The ops lock (a plain job lock, not maintenance) names the source (restore_test) or the copy and its source
	 *  (restore_cleanup); 423 leaves the plan approved. Inside the lock: the VM list read fresh, the source still has the
	 *  approved uuid, restoreGate again (window, host cycle, backup, storage, kept copy…), or for a cleanup the copy still a
	 *  recorded restore-test copy with the approved name. Then the plan is re-read and its binding checked (W0.3). Any refusal:
	 *  lock released, plan denied ("refused at run time", which the rotation retries the next day), 409. Otherwise the job
	 *  starts at once: restore-test.sh <source name> <source uuid> <plan id> (its live guard needs the lock holder
	 *  "broker-plan:<id>" and the lock pid = its parent: startJob's wrapper keeps a command after the script, so zsh never
	 *  execs it, and lockSetPid points the lock at that wrapper), or restore-cleanup.sh <copy uuid> <source uuid> <stamp plan
	 *  id> <this plan id> (the stamp: the copy's other-config restore-test-plan, which the dom0 guard requires).
	 *  The broker never signals a restore job (no Stop, no TERM, no KILL): a TERM from a Mac shutdown is the job's own to
	 *  handle (it may need about 80 s), and its exit 143 with no final line settles "interrupted". */
	async function executeRestore(p0: Plan, bound: string): Promise<Plan> {
		let p = p0;
		const r = p.resolved as any;
		const test = p.verb === "restore_test";
		if (d.restoresOff) throw new d.VerbError(503, RESTORES_OFF_TEXT); // the plan stays approved; nothing taken
		const viaPasskey = p.decision?.via === "passkey" && !approvedByPolicy(p);
		const rotationPolicy = test && p.decision?.via === "policy" && typeof r.rotation === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.rotation);
		if (rotationPolicy && d.restorePolicy?.() !== "auto") {
			backToOwner(p); p.expires = new Date(now() + 86400_000).toISOString(); save(p);
			note(`plan ${p.id} back to the owner (RESTORE_POLICY is no longer auto): ${p.summary}`);
			pushPending(p);
			return p;
		}
		if (!viaPasskey && !rotationPolicy) {
			const what = test ? "a restore test needs the owner's Touch ID (or the rotation's own plan with RESTORE_POLICY=auto)" : "destroying a restore-test copy needs the owner's Touch ID";
			p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: what }; save(p);
			d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Not approved by the owner's passkey; nothing was changed.`).catch(() => {});
			throw new d.VerbError(409, `plan ${p.id}: ${what}`);
		}
		const vmsLocked = test ? [String(r.vm)] : [String(r.copy_name), String(r.vm)];
		const lock = d.lockAcquire(holder(p), p.summary, { vms: vmsLocked });
		if (!lock.ok) throw new d.VerbError(423, `operation lock: ${lock.reason}`);
		let why: string | null = null;
		try {
			d.invalidate(); // the VM list fresh, not the 10 s cache
			const list = await d.vms();
			if (test) {
				const hits = (Array.isArray(list) ? list : []).filter((v) => v && v.name === r.vm);
				if (hits.length !== 1 || String(hits[0].uuid) !== String(r.uuid)) why = `${r.vm} is no longer the VM that was approved (name or uuid changed): propose it again`;
				else if ((hits[0].tags ?? []).includes("contained")) why = `${r.vm} is CONTAINED since this plan was approved`;
				else why = await restoreGate(hits[0], true, p.id);
			} else {
				const v = (Array.isArray(list) ? list : []).find((x) => x && String(x.uuid).toLowerCase() === String(r.copy_uuid));
				const rec = createRestoreLedger(d.stateDir).copyRecord(String(r.copy_uuid));
				if (!v) why = "the copy is no longer in XO's list";
				else if (!isRestoreCopy(v.tags) || !String(v.name).startsWith(COPY_PREFIX)) why = "the VM is no longer a restore-test copy (tag or name prefix gone)";
				else if (String(v.name).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 120) !== r.copy_name) why = "the copy's name changed since approval: propose it again";
				else if (!rec || rec.source_uuid !== r.uuid) why = "the ledger no longer records this copy for that source";
				else if (d.xoUuid && String(r.copy_uuid) === d.xoUuid.toLowerCase()) why = "it is the Xen Orchestra VM";
				else {
					let st: string | null = null;
					try { st = d.restoreCopyStamp ? await d.restoreCopyStamp(String(r.copy_uuid)) : null; } catch { st = null; }
					if (st !== r.stamp) why = `the copy's restore-test-plan stamp is no longer ${r.stamp}`;
				}
			}
		} catch (x) { why = `could not check again: ${clip(x)}`; }
		let again: Plan;
		try { again = load(p.id); } catch (x) { d.lockRelease(holder(p)); throw x; }
		if (again.status !== "approved") { d.lockRelease(holder(p)); return again; }
		p = again;
		const nb = bindingRefusal(p, bound);
		if (nb) refuseBinding(p, nb, true);
		if (why) {
			d.lockRelease(holder(p));
			p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: `refused at run time: ${why}` }; save(p);
			d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Refused at run time: ${why}; nothing was changed.`).catch(() => {});
			throw new d.VerbError(409, `${p.verb} refused at run time: ${why}`);
		}
		inflight.add(p.id);
		try { p.status = "executing"; save(p); }
		catch (x) { inflight.delete(p.id); d.lockRelease(holder(p)); throw x; }
		try {
			if (test) startJob(p, RESTORE_TEST_SCRIPT, [String(r.vm), String(r.uuid), p.id]);
			else startJob(p, RESTORE_CLEANUP_SCRIPT, [String(r.copy_uuid), String(r.uuid), String(r.stamp), p.id]);
		} catch (x) {
			inflight.delete(p.id); d.lockRelease(holder(p));
			p.status = "failed"; p.result = { error: clip(x) };
			try { save(p); } catch {}
			d.logmd(`Plan failed** \`${p.id}\`: ${p.summary}. The restore job could not be started.${howApproved(p)}`).catch(() => {});
			return p;
		}
		try { save(p); } catch (x) { console.error(`${new Date().toISOString()} plans: restore job ${p.id} started but its plan could not be saved: ${clip(x)}`); return p; }
		inflight.delete(p.id);
		note(`plan ${p.id} executing: ${p.summary}`);
		return p;
	}
	/** Roadmap 2.7 (Ruling E): while a restore_test job runs, find its copy. The uuid from the job's "STEP imported" line (the
	 *  log's first 256 KiB; the line comes early), recorded at once; then the copy's REAL name (XO's import adds a time suffix)
	 *  from a fresh VM list, accepted only for a VM with that uuid, tagged restore-test, with the name prefix, not the source,
	 *  and a name the lock can carry (vmtags.ts lockVmNameOk); then added to the plan's lock, so the guard counts the copy as
	 *  this job's. Looked up at most COPY_NAME_TRIES times (10 min at the 5 s poll), then said once. `final`: the job has
	 *  ended: only the uuid is read (no XO call, no lock change). Saves the plan when it changed. Never throws. */
	const COPY_NAME_TRIES = 120, LOG_HEAD = 256 * 1024;
	async function restoreScan(p: Plan, final: boolean): Promise<void> {
		try {
			const j = p.job, r = p.resolved as any;
			if (p.verb !== "restore_test" || !j || !existsSync(j.log)) return;
			if (!p.copy) {
				const fd = openSync(j.log, "r");
				let text = "";
				try { const buf = Buffer.alloc(Math.min(fstatSync(fd).size, LOG_HEAD)); const n = readSync(fd, buf, 0, buf.length, 0); text = buf.toString("utf8", 0, n); } finally { closeSync(fd); }
				const u = importedUuid(text);
				if (!u || u === String(r.uuid).toLowerCase() || (d.xoUuid && u === d.xoUuid.toLowerCase())) return;
				p.copy = { uuid: u, at: new Date().toISOString() };
				save(p);
			}
			if (final || p.copy.locked || (p.copy.tries ?? 0) >= COPY_NAME_TRIES) return;
			p.copy.tries = (p.copy.tries ?? 0) + 1;
			// Review I1: drop only the VM-list entry (every other cached XO read stays), not the whole broker cache.
			if (d.invalidateVms) d.invalidateVms(); else d.invalidate();
			let list: any[] = [];
			try { list = await d.vms(); } catch { list = []; }
			const v = (Array.isArray(list) ? list : []).find((x) => x && String(x.uuid).toLowerCase() === p.copy!.uuid);
			if (v && isRestoreCopy(v.tags) && typeof v.name === "string" && v.name.startsWith(COPY_PREFIX) && lockVmNameOk(v.name) && String(v.uuid) !== String(r.uuid)) {
				p.copy.name = v.name;
				p.copy.locked = d.lockAddVms ? d.lockAddVms(holder(p), [v.name]) : false;
				if (p.copy.locked) note(`plan ${p.id}: the copy ${p.copy.uuid} ("${v.name}") is named in the operation lock`);
				else noteOnce(`copylock:${p.id}`, `plan ${p.id}: the copy ${p.copy.uuid} could NOT be named in the operation lock (the guard sees it as unowned)`);
			} else if (p.copy.tries >= COPY_NAME_TRIES) noteOnce(`copyname:${p.id}`, `plan ${p.id}: the copy ${p.copy.uuid} did not appear in XO's list as a restore-test copy; not named in the lock`);
			save(p);
		} catch (e) { noteOnce(`copyscan:${p.id}`, `plan ${p.id}: the copy could not be looked for: ${clip(e)}`); }
	}
	/** Roadmap 2.7: the ledger line for a restore_test plan that reached a final state (restores.ts createRestoreLedger), from
	 *  its log's last 64 KiB (the PROOF line and the last line). Never throws: a failed append is logged; the plan file stays. */
	function restoreRecord(p: Plan) {
		try {
			if (p.verb !== "restore_test" || !["done", "failed", "interrupted"].includes(p.status)) return;
			const r = p.resolved as any;
			const tail = p.job && existsSync(p.job.log) ? readLogTail(p.job.log, JOB_VIEW_WINDOW).text : "";
			const lastLine = tail.trimEnd().split("\n").at(-1) ?? "";
			const end = parseRestoreEnd(lastLine);
			const proof = proofFromLog(tail);
			const e: LedgerEntry = {
				v: 1, at: p.job?.finished ?? new Date().toISOString(), plan: p.id, source: String(r.vm), source_uuid: String(r.uuid),
				outcome: p.status === "done" ? "ok" : p.status === "interrupted" ? "interrupted" : "failed",
				step: end?.kind === "failed" ? end.step : null,
				reason: end?.kind === "failed" ? scrubCut(end.reason, 300, "head", d.scrub) : p.status === "done" ? null : end?.kind === "dryrun" ? "a dry run's ending (never a proof)" : end?.kind === "ok" ? "RESTORE_OK did not name this plan's source and recorded copy" : p.status === "interrupted" ? "the job ended without a final line (a TERM, or the Mac restarted)" : `exit ${p.job?.exit ?? "none"} without a final line`,
				copy_uuid: p.copy?.uuid ?? proof?.copy_uuid ?? null, copy_name: p.copy?.name ?? proof?.copy_name ?? null,
				approval: p.decision?.via === "passkey" && !approvedByPolicy(p) ? "owner" : "policy", rotation: typeof r.rotation === "string" ? r.rotation : null, proof,
			};
			createRestoreLedger(d.stateDir).append(String(r.uuid), e);
		} catch (x) { console.error(`${new Date().toISOString()} plans: restore ledger for ${p.id} not written: ${clip(x)}`); }
	}

	// ---- Roadmap 2.2 (host_bios, Task 4): the job's lock kind, its ledger line, its resume, the status view ----
	/** How much of a BIOS job's log is read at a time (its lines are short: a 30 min watch is about 60 READING lines). */
	const BIOS_LOG_WINDOW = 1024 * 1024;
	/** The lock kind last set for each running BIOS plan, as "<log>|<kind>" (a resumed run logs to a new file and starts
	 *  under a fresh maintenance lock, so its kind is set again). In memory only: after a broker restart it is set once more. */
	const biosKinds = new Map<string, string>();
	/** Ruling B: change THIS plan's own lock record (holder broker-plan:<id>) to the kind its job's log asks for (bios.ts
	 *  lockKindFromLog: job after the last complete "STEP watch-begin", maintenance after "STEP backout-begin"), once per log
	 *  and kind; the job waits up to 60 s for the change and reads it from owner.json. The first back-out line seen is
	 *  recorded (bios.backout_at). A failed change is tried again at the next poll and said once. Never throws. */
	function biosScan(p: Plan) {
		try {
			const j = p.job;
			if (!j || !existsSync(j.log)) return;
			const kind = lockKindFromLog(readLogTail(j.log, BIOS_LOG_WINDOW).text, false);
			if (!kind) return;
			const key = `${j.log}|${kind}`;
			if (biosKinds.get(p.id) === key) return;
			if (kind === "maintenance" && !p.bios?.backout_at) { p.bios = { started: p.bios?.started ?? j.started, backout_at: new Date(now()).toISOString() }; save(p); }
			const ok = d.bios?.lockSetKind ? d.bios.lockSetKind(holder(p), kind) : false;
			if (ok) { biosKinds.set(p.id, key); note(`plan ${p.id}: the operation lock is now a ${kind} lock (${kind === "job" ? "the watch: the hardware monitor can act" : "the back-out's host cycle"})`); }
			else noteOnce(`bioskind:${key}`, `plan ${p.id}: the operation lock could NOT be made a ${kind} lock (its record is not this plan's, or lockSetKind is not wired); tried again at every poll`);
		} catch (e) { noteOnce(`biosscan:${p.id}`, `plan ${p.id}: the BIOS job's log could not be read for its lock kind: ${clip(e)}`); }
	}
	/** The logs of every run of a plan's job (the first, then each resume's), oldest first. */
	const runLogs = (p: Plan) => [p.id, ...Array.from({ length: Math.max(0, p.resumes ?? 0) }, (_, i) => `${p.id}.r${i + 1}`)].map((b) => join(dir, `${b}.log`));
	/** The ledger line for a host_bios plan that reached a final state: outcome from its final line (ok only when the plan is
	 *  done), every READING of every run, this plan's clean cycle durations (s), whether its back-out began inside quiet
	 *  hours, and the report (when the metrics store is wired). Never throws: a failed append is logged; the plan file stays. */
	function biosRecord(p: Plan) {
		try {
			if (p.verb !== "host_bios" || !["done", "failed", "interrupted"].includes(p.status)) return;
			const r = p.resolved as any;
			const readings: LedgerReading[] = [];
			let lastRun: LedgerReading[] = [];
			for (const f of runLogs(p)) {
				if (!existsSync(f)) continue;
				const these = readingsFromLog(readLogTail(f, BIOS_LOG_WINDOW).text).map((x) => [x.at, x.ctrl, x.slot] as LedgerReading);
				readings.push(...these);
				if (these.length) lastRun = these;
			}
			const end = parseBiosEnd(p.job && existsSync(p.job.log) ? lastLogLine(p.job.log) : "", String(r.setting), String(r.value));
			const outcome: BiosRun["outcome"] = p.status === "done" ? "ok" : end?.kind === "backed_out" ? "backed_out" : "failed";
			const reason = p.status === "done" ? undefined : end?.kind === "backed_out" ? end.reason : end?.kind === "failed" ? end.step
				: p.status === "interrupted" ? "interrupted"
				// BIOS_OK of this plan's value but a non-zero exit: the code is the reason (the line alone is not success).
				: end?.kind === "ok" ? `BIOS_OK with exit ${p.job?.exit ?? "unknown"}` : "no final line of this plan";
			const detail = end?.kind === "failed" ? scrubCut(end.reason, 300, "head", d.scrub) : undefined;
			const started = p.bios?.started ?? p.job?.started ?? p.created;
			const run: BiosRun & { detail?: string } = {
				plan: p.id, setting: String(r.setting), from: typeof r.from === "string" ? r.from : null, to: String(r.value), started, ended: p.job?.finished ?? new Date().toISOString(),
				outcome, ...(reason ? { reason } : {}), ...(detail ? { detail } : {}),
				// When the back-out began (first seen by biosScan) or, when no poll saw it running (a short back-out), when it was
				// settled: either inside quiet hours means a back-out ran at night (the owner's Ruling D allows it; LOG.md says so).
				quiet_hours_backout: (typeof p.bios?.backout_at === "string" && inQuietHours(new Date(p.bios.backout_at)))
					|| (outcome === "backed_out" && !p.bios?.backout_at && inQuietHours(new Date(now()))),
				readings: readings.slice(-600), cycle_s: readCycleDurations(biosDir(d.stateDir), (n) => n.startsWith(`${p.id}.`)).map((ms) => Math.round(ms / 1000)),
				report: null, watched_s: lastRun.length > 1 ? lastRun[lastRun.length - 1][0] - lastRun[0][0] : null,
			};
			let m: BiosMetrics | null = null;
			try { m = d.bios?.metrics?.() ?? null; } catch { m = null; }
			if (m) run.report = buildBiosReport({ started, outcome, reason, readings: run.readings }, m);
			appendBiosLedger(d.stateDir, run);
		} catch (x) { console.error(`${new Date().toISOString()} plans: BIOS ledger for ${p.id} not written: ${clip(x)}`); }
	}
	/** Fixed push texts (no values, no names) for a BIOS job that died with no final line. */
	const BIOS_EARLY_TEXT = "BIOS experiment interrupted before any change: nothing to undo";
	const BIOS_STATE_BAD_TEXT = "BIOS experiment interrupted and its state file is unreadable: look at the host and the BIOS";
	const BIOS_GIVEUP_TEXT = "BIOS experiment interrupted: could not resume; look at the host and the BIOS";
	/** Final review item 10: its own text for a state file that reads fine but records another setting or value. */
	const BIOS_MISMATCH_TEXT = "BIOS experiment interrupted and its state file recorded a different setting or value: not resumed; look at the host and the BIOS";
	/** A host_bios job that died with no final line (the wrapper gone, or a TERM/HUP/INT exit with none: the Mac shut down).
	 *  The job's own resume is the SAME command run again (bios-apply.sh reads bios/<plan>.state.json and goes on from its
	 *  phase: the experiment's cycle, the watch from zero, the back-out; never the experiment again after a back-out began).
	 *  Order: a live script of this plan (exact command line, ps-proven) → left as it is, the lock re-pointed at it; ps cannot
	 *  answer → tried again; no state file → the job died at its gates before any change: interrupted, one normal push; an
	 *  unreadable or invalid state file → interrupted, an emergency push; MAINT_RESUME_MAX resumes used → interrupted, an
	 *  emergency push; otherwise "resuming" under a NEW maintenance lock naming the approved guests (the job re-reads the kind
	 *  it needs and asks for it with its STEP lines). Never held by quiet hours (Ruling D: a back-out runs at any hour; the
	 *  hold applies only to a plan's START). Returns as resumeOrInterrupt. */
	function resumeBios(p: Plan): "interrupted" | "kept" {
		const j = p.job!;
		const interrupted = (error?: string): "interrupted" => { p.status = "interrupted"; j.finished = new Date().toISOString(); if (error) p.result = { error }; return "interrupted"; };
		const live = scriptSearch(p, p.job?.pidStart);
		if (live === "unknown") { noteOnce(`ps:${p.id}`, `plan ${p.id}: the job wrapper is gone and the process list could not be read; not resumed, tried again at the next poll`); return "kept"; }
		if (live !== null) return keepForLiveScript(p, live, planGuests(p));
		const rs = readBiosJobState(d.stateDir, p.id);
		if (!rs.ok) {
			if (rs.why === "missing") { brokerPush(p, 0, BIOS_PUSH_TITLE, BIOS_EARLY_TEXT); return interrupted("the job died before it changed anything (no state file): nothing to resume"); }
			brokerPush(p, 2, BIOS_PUSH_TITLE, BIOS_STATE_BAD_TEXT);
			return interrupted(`the job's state file is ${rs.why}: not resumed; the host may run the trial value unwatched`);
		}
		// The state file must be this plan's experiment: the same setting and value the owner approved (the job checks it too).
		const rv = p.resolved as any;
		if (rs.st.setting !== rv?.setting || rs.st.value !== rv?.value) {
			brokerPush(p, 2, BIOS_PUSH_TITLE, BIOS_MISMATCH_TEXT);
			p.status = "failed"; j.finished = new Date().toISOString();
			p.result = { error: `the job's state file records ${clip(rs.st.setting).slice(0, 40)} ${clip(rs.st.value).slice(0, 40)}, not the approved ${clip(rv?.setting).slice(0, 40)} ${clip(rv?.value).slice(0, 40)}: not resumed` };
			return "interrupted"; // settled by the caller (lock released, saved, logged) with status failed
		}
		if ((p.resumes ?? 0) >= MAINT_RESUME_MAX) {
			brokerPush(p, 2, BIOS_PUSH_TITLE, BIOS_GIVEUP_TEXT);
			return interrupted(`the job died again after ${MAINT_RESUME_MAX} resumes (phase ${rs.st.phase}): not resumed again`);
		}
		const was = p.status;
		p.status = "resuming";
		d.lockRelease(holder(p));
		const guests = planGuests(p);
		const lock = d.lockAcquire(holder(p), p.summary, { kind: "maintenance", ...(guests.length ? { vms: guests } : {}) });
		if (!lock.ok) {
			if (was !== "resuming") save(p);
			noteOnce(`lock:${p.id}`, `plan ${p.id} resuming: waiting for the operation lock (${clip(lock.reason)}); tried again at every poll`);
			return "kept";
		}
		notedOnce.delete(`lock:${p.id}`);
		biosKinds.delete(p.id);
		p.resumes = (p.resumes ?? 0) + 1;
		if (p.stop) { p.stop = { at: p.stop.at, by: p.stop.by }; stopRequests.set(p.id, p.stop); }
		try { save(p); } catch (x) { d.lockRelease(holder(p)); throw x; }
		const r = p.resolved as any;
		try { startJob(p, BIOS_SCRIPT, [String(r.setting), String(r.value), p.id], {}, p.resumes); }
		catch (x) {
			d.lockRelease(holder(p));
			brokerPush(p, 2, BIOS_PUSH_TITLE, BIOS_GIVEUP_TEXT);
			return interrupted(`the resumed job could not be started: ${clip(x)}`);
		}
		resumeInflight.set(p.id, { job: p.job!, resumes: p.resumes, pushes: p.pushes });
		try { save(p); resumeInflight.delete(p.id); }
		catch (x) { console.error(`${new Date().toISOString()} plans: resumed job ${p.id} started but its plan could not be saved (kept in memory): ${clip(x)}`); }
		note(`plan ${p.id} resuming (run ${p.resumes} of at most ${MAINT_RESUME_MAX}) in phase ${rs.st.phase}: ${p.summary}`);
		d.logmd(`Plan resuming** \`${p.id}\`: ${p.summary}. The job died with no final line (the Mac restarted?); resumed in phase ${rs.st.phase} (run ${p.resumes} of at most ${MAINT_RESUME_MAX}) under the maintenance lock; job log \`~/.local/share/vmh000-xcpng/plans/${basename(p.job!.log)}\`.`).catch(() => {});
		return "kept";
	}
	/** GET /v1/bios: the setting's active and pending values (read through d.bios.read at most once a minute for this view;
	 *  the gates always read live), the catalogue, a running experiment (plan, status, the job's phase, its last 20
	 *  readings), the last 10 experiments newest first (the hand-run seed once, the ledger), the cycle budget and today's
	 *  latest start. Figures that cannot be read are null with the reason (read_error), never guessed. */
	let biosReadCache: { at: number; active: string; pending: string } | null = null;
	async function biosView() {
		let catalogue: Record<string, { values: string[]; backout: BackoutRule }> | null = null, catalogue_error: string | undefined;
		try { const c = (d.bios?.catalogue ?? loadBiosCatalogue)(); catalogue = Object.fromEntries(Object.entries(c.entries).map(([k, e]) => [k, { values: [...e.values], backout: { ...e.backout } }])); }
		catch (x) { catalogue_error = clip(x); }
		let active: string | null = null, pending: string | null = null, read_error: string | undefined;
		if (!d.bios) read_error = "BIOS reads are not enabled in this broker";
		else if (biosReadCache && now() - biosReadCache.at >= 0 && now() - biosReadCache.at < 60_000) ({ active, pending } = biosReadCache);
		else {
			try {
				const rd = await d.bios.read();
				if (typeof rd?.active === "string" && rd.active && typeof rd?.pending === "string" && rd.pending) { active = rd.active; pending = rd.pending; biosReadCache = { at: now(), active, pending }; }
				else read_error = "cannot read the BIOS (no active or pending value)";
			} catch (x) { read_error = `cannot read the BIOS: ${clip(x)}`; }
		}
		const run = all().find((x) => x.verb === "host_bios" && (x.status === "executing" || x.status === "resuming"));
		let running: Record<string, unknown> | null = null;
		if (run) {
			const st = readBiosJobState(d.stateDir, run.id);
			const tail = run.job && existsSync(run.job.log) ? readingsFromLog(readLogTail(run.job.log, BIOS_LOG_WINDOW).text).slice(-20).map((x) => [x.at, x.ctrl, x.slot]) : [];
			running = { plan: run.id, status: run.status, setting: (run.resolved as any)?.setting ?? null, value: (run.resolved as any)?.value ?? null, phase: st.ok ? st.st.phase : null,
				// Task 5: when the current watch began (epoch s, from the job's state file; it stays set after the watch, through a
				// back-out; null only before the first watch or when the file is unreadable), so the
				// console can count the watch down (the readings tail holds only the last 20 readings, about 10 minutes).
				watch_started: st.ok ? st.st.watch_started : null, readings_tail: tail };
		}
		const budget = biosBudgetMs(d.stateDir);
		const watch = catalogue?.ThermalConfig?.backout.watch_min ?? 30;
		return { active, pending, ...(read_error ? { read_error } : {}), catalogue, ...(catalogue_error ? { catalogue_error } : {}), running,
			experiments: biosExperiments(d.stateDir).slice(-10).reverse(), budget_ms: budget, latest_start_today: biosLatestStartText(new Date(now()), budget, watch) };
	}

	async function execute(id: string): Promise<Plan> {
		let p = load(id);
		if (["executing", "resuming", "done", "failed", "interrupted"].includes(p.status)) return p; // idempotent: never a second run
		if (p.status !== "approved") throw new d.VerbError(409, `plan ${id} is ${p.status}; only an approved plan runs`);
		// Fix round (review I3): a plan that ended once never runs again. Its file set back to "approved" (with its genuine kept
		// assertion and a redated decision) would otherwise pass every check below; the audit chain's record of its end (or the
		// file's own final_at stamp) refuses it. No plan legitimately leaves a final status.
		if (typeof p.final_at === "string" || d.alreadyFinal?.(p.id)) refuseApproval(p, "this plan already ended once (its end is recorded): a replay");
		// W0.3: whoever approved it (passkey, policy, window, autopilot), the plan runs only with the content it was approved
		// with. A plan approved before approved_digest existed is never run: it is denied and must be proposed again.
		// `bound` is checked again on every later re-read of the file in this call.
		{ const nb = bindingRefusal(p); if (nb) refuseBinding(p, nb, false); }
		// Approval follow-up F8: the approval itself is checked from the plan file before ANY path runs (the host, restore and
		// owner-only verbs below included): a policy approval only by a rule allowed for this verb, a passkey approval only with
		// a kept assertion that verifies for this plan's current content.
		refuseUnverified(p);
		// F8 (ruling): a policy approval re-proves its proposal-time condition in the broker's own state. The look-up may await
		// XO: the plan is read again afterwards and must still be approved with the same content (as the containment re-check).
		if (approvedByPolicy(p)) {
			// Fix round (review I1): the digest checked BEFORE the await; the re-read file must have exactly that content, and its
			// approval is checked again (a file swapped during the look-up is refused, never run).
			const expect = p.approved_digest as string;
			// Approval follow-up 2 (P2): the decision as checked (seal included) before the await; the re-read one must be the
			// same approval, not merely another that also verifies.
			const sameDecision = (x: Plan) => { const c = x.decision; return c ? canonicalJson([c.kind, c.via ?? null, c.policy_rule ?? null, c.seal ?? null, c.at ?? null]) : "none"; };
			const checked = sameDecision(p);
			const why = await policyStateRefusal(p);
			const again = load(id);
			if (again.status !== "approved") return again;
			p = again;
			{ const nb = bindingRefusal(p, expect); if (nb) refuseBinding(p, nb, false); }
			refuseUnverified(p);
			if (!approvedByPolicy(p) || sameDecision(p) !== checked) refuseApproval(p, "its approval changed while it was checked");
			if (why && typeof why === "object") {
				// A state change since the policy approved it: the owner decides (a card, Touch ID), nothing runs now.
				backToOwner(p); p.summary = `${p.summary} — ${why.back}`;
				p.expires = new Date(now() + 86400_000).toISOString(); save(p);
				note(`plan ${p.id} back to the owner (${why.back}): ${p.summary}`);
				pushPending(p);
				return p;
			}
			if (why) refuseApproval(p, why);
		}
		const bound = p.approved_digest as string;
		if (p.verb === "host_firmware") return executeFirmware(p, bound);
		if (p.verb === "host_maintenance" || p.verb === "host_guests_up") return executeHostCycle(p, bound);
		if (p.verb === "host_bios") return executeBios(p, bound);
		if (p.verb === "restore_test" || p.verb === "restore_cleanup") return executeRestore(p, bound);
		// W0.6: snapshot_delete is the owner's alone. No policy, window or autopilot path creates an approved one, but a plan
		// file says how it was approved, so anything but an explicit passkey approval is refused here as well (as host_firmware).
		if (p.verb === "snapshot_delete" && (p.decision?.via !== "passkey" || approvedByPolicy(p))) {
			p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: "deleting a snapshot needs the owner's Touch ID" }; save(p);
			d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Not approved by the owner's passkey; nothing was changed.`).catch(() => {});
			throw new d.VerbError(409, `plan ${p.id}: deleting a snapshot needs the owner's Touch ID`);
		}
		// Containment is re-checked NOW (F08), not only at proposal: a plan approved before its VM was contained must not
		// run on the contained VM without the owner. The broker's VM list is cached (10 s) and a containment done by hand
		// with vm-contain.sh does not clear it, so the cache is dropped first; a failed look-up stops the run (the plan
		// stays approved, nothing is touched). snapshot_create and sandbox_destroy are not re-checked: creation allows
		// both on a contained VM (destroy always needs the owner's Touch ID).
		if (RECHECK_CONTAINED.has(p.verb)) {
			const rc = p.resolved as any;
			d.invalidate();
			const vmNow = await d.vmByName(String(rc.vm));
			// The look-up awaited XO: the owner may have denied (withdrawn) the plan meanwhile. Read it again and go on only
			// while it is still approved, so a stale copy is never saved over that decision (REVIEW-1).
			const again = load(id);
			if (again.status !== "approved") return again;
			p = again;
			{ const nb = bindingRefusal(p, bound); if (nb) refuseBinding(p, nb, false); } // W0.3: the same content after the await
			if ((vmNow.tags ?? []).includes("contained")) {
				if (p.verb === "sandbox_reset" && (!rc.contained || approvedByPolicy(p))) {
					// A reset proposed while the sandbox was free (approved by policy, or by the owner not knowing it would be
					// contained) loses its approval and goes back to the owner, flagged contained, exactly as a reset
					// proposed after the containment does: the owner approves it knowingly with Touch ID, or not at all.
					backToOwner(p); p.resolved = { ...rc, contained: true };
					p.summary = `${p.summary} — CONTAINED since it was approved: the reset wipes the evidence, so it needs the owner`;
					p.expires = new Date(Date.now() + 86400_000).toISOString(); save(p);
					note(`plan ${p.id} back to the owner (approval withdrawn at run time: ${rc.vm} is contained now): ${p.summary}`);
					return p;
				}
				if (p.verb !== "sandbox_reset") {
					// Creation refuses these verbs on a contained VM outright, so the approval is void: deny the plan.
					p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: `${rc.vm} was contained after this plan was approved` }; save(p);
					await d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. ${rc.vm} was contained after the approval; nothing was changed.`);
					throw new d.VerbError(409, `${rc.vm} is CONTAINED (emergency stop) since this plan was approved: only the owner can release it first (vm_release, Touch ID)`);
				}
				// Otherwise: a reset proposed while contained and approved by the owner's passkey, knowingly. It runs.
			}
			// F37 (2026-12-02): the autopilot's patch retry (rb_patch) is approved by policy, not by the owner, so it runs
			// only on the VM the failed monthly run patched (its uuid, carried in the plan) and never on a VM the owner has
			// excluded since (no-auto-patch) or a sandbox. The autopilot checks this before it makes the plan, but a plan
			// left approved behind a busy lock (423) can be executed later, by the autopilot or over POST
			// /v1/plans/<id>/execute, after the VM was tagged or its name given to another VM: so the check is repeated
			// here, on the fresh read above, and a refused plan is denied (its approval is void). The patch script checks
			// once more when it acts (--unattended, --expect-uuid). An owner-approved patch_vm is not affected.
			if (p.verb === "rb_patch") {
				const no = unattendedPatchRefusal(vmNow, rc.uuid);
				if (no) {
					p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: `unattended patch refused at run time: ${rc.vm} ${no}` }; save(p);
					await d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. Refused at run time: ${rc.vm} ${no}; nothing was changed.`);
					throw new d.VerbError(409, `unattended patch of ${rc.vm} refused: ${no}`);
				}
			}
		}
		// A policy-approved sandbox create is checked against the quota AGAIN, now: if another create was approved
		// in the meantime and this one no longer fits, it goes back to the owner instead of running.
		if (p.verb === "sandbox_create" && approvedByPolicy(p)) {
			const q = await quotaWith(p.resolved as any, p.id);
			const again = load(id); // the same after this await (REVIEW-1)
			if (again.status !== "approved") return again;
			p = again;
			{ const nb = bindingRefusal(p, bound); if (nb) refuseBinding(p, nb, false); } // W0.3
			if (q.over.length) {
				backToOwner(p); p.summary = `${p.summary} (OVER QUOTA at run time: ${q.over.join("; ")})`;
				p.expires = new Date(Date.now() + 86400_000).toISOString(); save(p);
				note(`plan ${p.id} back to the owner (policy approval withdrawn: the quota no longer fits): ${p.summary}`);
				return p;
			}
		}
		// Emergency containment and its release never wait for the operation lock (PHASE8.md 8c).
		const r0 = p.resolved as any;
		// F16: an approved cross-owner sandbox_exec changes nothing here: it is marked done (authorised) at once, without the
		// operation lock, and the agent's sandbox_exec, which holds the sandbox key, runs the approved command once. A
		// policy approval can never reach this (sandbox_exec is not in POLICY_APPROVED), but it is checked anyway.
		if (p.verb === "sandbox_exec") {
			if (approvedByPolicy(p)) throw new d.VerbError(409, `plan ${id}: a command in another owner's sandbox needs the owner's Touch ID`);
			// Seam review (2026-12-03): single use is the BROKER's property. Only the call that moves the plan approved→done
			// gets `authorised_now: true` (in the reply only, never saved); every later execute() finds it done and returns
			// it without the flag (the idempotent return at the top), and the agent runs only on the flag. There is no await
			// between the last load() (after the containment re-check) and this save, so two concurrent calls cannot both
			// see "approved".
			p.status = "done"; p.result = { authorised: true, vm: r0.vm, note: "the agent runs the approved command itself, once" }; save(p);
			const reply = { ...p, authorised_now: true } as Plan & { authorised_now: true };
			await d.logmd(`Plan done** \`${p.id}\`: ${p.summary} (authorised by the owner; the agent runs it).${howApproved(p)}`);
			return reply;
		}
		if (p.verb === "vm_contain" || p.verb === "vm_release") {
			// Start the job FIRST and write LOG.md afterwards, without waiting for it (E032): the log write is a python3
			// process that can take seconds, and an emergency stop must not wait for it. The plan is in `inflight` from
			// before its status says "executing" until its job is saved, so a poll() in between never mistakes it for an
			// inline action cut off by a restart (which would mark it "interrupted").
			const byOwner = !approvedByPolicy(p);
			inflight.add(p.id);
			try {
				p.status = "executing"; save(p);
				startJob(p, "vm-contain.sh", [p.verb === "vm_release" ? "release" : r0.mode, r0.vm, `${r0.reason} (plan ${p.id})`],
					r0.vm === "xo" && byOwner ? { VMC_ALLOW_XO: "1" } : {});
				save(p);
			} catch (e: any) {
				// The job never started (E030): say so rather than leave the plan "executing" with no process.
				p.status = "failed"; p.result = { error: d.scrub(String(e?.message ?? e)).slice(0, 300) }; save(p);
				d.logmd(`Plan failed** \`${p.id}\`: ${p.summary}. The containment job could not be started.${howApproved(p)}`).catch(() => {});
				return p;
			} finally { inflight.delete(p.id); }
			note(`plan ${p.id} executing (no operation lock: emergency path): ${p.summary}`);
			return p;
		}
		// Phase 10: a plan approved by a window runs only while that window is still open (revoked, timed out, ended by a
		// restart or a containment: the plan goes back to the owner, as a policy approval that no longer holds).
		if ((p.verb === "vm_setup" || p.verb === "vm_exec") && (p.resolved as any).delegation) {
			const w = d.delegations?.get(String((p.resolved as any).delegation));
			if (!w || w.ended || Date.parse(w.end) <= Date.now()) {
				backToOwner(p); p.summary = `${p.summary} — its WINDOW CLOSED before it ran: it needs the owner now`;
				delete (p.resolved as any).delegation;
				p.expires = new Date(Date.now() + 86400_000).toISOString(); save(p);
				note(`plan ${p.id} back to the owner (its window closed): ${p.summary}`);
				return p;
			}
		}
		// Stage 5: a change on the Xen Orchestra VM runs only with the owner's Touch ID and never while a backup job runs (the
		// approval may come hours after the proposal, so this is checked now). The plan stays approved; run it again later.
		if ((p.verb === "vm_setup" || p.verb === "vm_exec") && (p.resolved as any).xo) {
			if (approvedByPolicy(p)) {
				p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: "a change on Xen Orchestra needs the owner's Touch ID" }; save(p);
				d.logmd(`Plan denied** \`${p.id}\`: ${p.summary}. A change on Xen Orchestra needs the owner's Touch ID; nothing was changed.`).catch(() => {});
				throw new d.VerbError(409, "a change on Xen Orchestra needs the owner's Touch ID: denied");
			}
			let busy = true;
			try { busy = d.backupRunning ? await d.backupRunning() : true; } catch { busy = true; }
			if (busy) throw new d.VerbError(409, "an XO backup job is running (or its state could not be read): a change on Xen Orchestra waits; execute the plan again later");
		}
		// W0.6: snapshot_delete names its VM in the lock (the guard then knows the VM is being worked on, as with-ops-lock.sh --vm).
		const lock = d.lockAcquire(holder(p), p.summary, p.verb === "snapshot_delete" ? { vms: [String((p.resolved as any).vm)] } : undefined);
		if (!lock.ok) throw new d.VerbError(423, `operation lock: ${lock.reason}`);
		inflight.add(p.id); // before the status is saved, so poll() never mistakes it for a cut-off action
		p.status = "executing"; save(p);
		note(`plan ${p.id} executing: ${p.summary}`);
		const r = p.resolved as any;
		// The LOG.md write above is awaited (a python3 process): a containment can land meanwhile. The inline XO actions
		// have no second layer on dom0, so the VM is read once more right before XO is called (REVIEW-5); contained now,
		// or not readable, means nothing is done and the lock is released.
		if (INLINE_XO_VERBS.has(p.verb)) {
			let stop: string | undefined, contained = false;
			try { d.invalidate(); contained = ((await d.vmByName(String(r.vm))).tags ?? []).includes("contained"); }
			catch (e: any) { stop = `could not read ${r.vm} again before acting: ${d.scrub(String(e?.message ?? e)).slice(0, 200)}`; }
			if (contained || stop) {
				inflight.delete(p.id);
				if (contained) { p.status = "denied"; p.decision = { ...priorOf(p), kind: "denied", at: new Date().toISOString(), reason: `${r.vm} was contained after this plan was approved` }; }
				else { p.status = "failed"; p.result = { error: stop }; }
				d.lockRelease(holder(p)); save(p);
				await d.logmd(`Plan ${p.status}** \`${p.id}\`: ${p.summary}. ${contained ? `${r.vm} was contained just before the action` : "The VM could not be read again"}; nothing was changed.`);
				if (contained) throw new d.VerbError(409, `${r.vm} is CONTAINED (emergency stop) since this plan was approved: only the owner can release it first (vm_release, Touch ID)`);
				return p;
			}
		}
		try {
			switch (p.verb) {
				case "vm_start": p.result = await d.xoPost(`vms/${r.uuid}/actions/start?sync=true`); break;
				case "vm_clean_shutdown": p.result = await d.xoPost(`vms/${r.uuid}/actions/clean_shutdown?sync=true`); break;
				case "vm_clean_reboot": p.result = await d.xoPost(`vms/${r.uuid}/actions/clean_reboot?sync=true`); break;
				case "snapshot_create": p.result = await d.xoPost(`vms/${r.uuid}/actions/snapshot?sync=true`, { name_label: r.snapshot }); break;
				case "snapshot_delete": {
					// W0.6: inside the lock, the snapshot is checked again (still this VM's, not a backup base, the approved name),
					// then deleted, then the list is read again until it is gone: "done" only on that re-read, never on XO's reply.
					const sid = String(r.snapshot_uuid);
					if (!SNAP_UUID_RE.test(sid) || !d.xoDelete) throw new Error("the plan's snapshot uuid is not valid, or deletion is not enabled");
					const c = await snapshotCheck(String(r.uuid), sid, String(r.snapshot));
					if (!c.ok) throw new Error(`refused inside the lock: ${c.why}; nothing was deleted`);
					await d.xoDelete(`vm-snapshots/${sid}`);
					let gone = false;
					for (let i = 0; i < SNAP_GONE_READS && !gone; i++) {
						if (i) await new Promise((res) => setTimeout(res, d.snapshotGoneWaitMs ?? 2000));
						const list = await d.snapshots!();
						gone = Array.isArray(list) && !list.some((x) => x && String(x.uuid).toLowerCase() === sid);
					}
					if (!gone) throw new Error(`XO accepted the delete, but snapshot ${sid} is still listed after ${SNAP_GONE_READS} reads: check it in XO`);
					p.result = { deleted: sid, snapshot: r.snapshot, vm: r.vm };
					break;
				}
				case "patch_vm": startJob(p, r.script, [r.vm]); save(p); return p;
				case "vm_build": {
					const args = [r.distro, r.name, String(r.vcpus), String(r.memory_gib), String(r.disk_gib), r.network];
					startJob(p, "new-vm.sh", args); save(p); return p;
				}
				// The catalogue key and the sizes as checked above; iso-vm.sh reads the catalogue again and re-checks everything.
				case "vm_build_iso": startJob(p, "iso-vm.sh", [r.iso, r.name, String(r.vcpus), String(r.memory_gib), String(r.disk_gib)]); save(p); return p;
				// Phase 11: the profile is new-vm.sh's 8th argument; the expiry reaches it as NEWVM_EXPIRES (both checked above).
				case "sandbox_create": startJob(p, "new-vm.sh", [r.distro, r.name, String(r.vcpus), String(r.memory_gib), String(r.disk_gib), "sandbox", r.owner, ...(r.profile ? [r.profile] : [])],
					r.expires ? { NEWVM_EXPIRES: r.expires } : {}); save(p); return p;
				// vm_setup / vm_exec (guestops.ts): what was approved goes to the job as a JSON file next to the plan (mode 600),
				// never through a shell string; vm-guest-op.sh checks every value again and the VM's identity before acting.
				case "vm_setup":
				case "vm_exec": {
					// ".spec", not ".spec.json": the plan listing reads every p-*.json as a plan (it logged each spec file as damaged).
					const spec = join(dir, `${p.id}.spec`);
					const fd = openSync(spec, "w", 0o600);
					try { writeSync(fd, JSON.stringify(p.verb === "vm_setup" ? r.spec : { as: r.as, cwd: r.cwd, timeout_min: r.timeout_min, command: r.command })); fsyncSync(fd); } finally { closeSync(fd); }
					// Inside a window the window's own snapshot (taken when it opened) covers the action: none per action.
					const meta = join(dir, `${p.id}.meta`);
					if (existsSync(meta)) rmSync(meta, { force: true });
					startJob(p, "vm-guest-op.sh", [p.verb === "vm_setup" ? "setup" : "exec", r.vm, r.uuid, spec, p.id, ...(r.delegation ? ["no-snapshot"] : [])], { VMGOP_META: meta }); save(p); return p;
				}
				case "vm_delegate": {
					// Open the window: one snapshot per VM first (the undo for the whole window), then the record.
					if (!d.delegations) throw new Error("delegated windows are not enabled in this broker");
					if (approvedByPolicy(p)) throw new Error("a window needs the owner's Touch ID");
					const snaps: { vm: string; id: string | null }[] = [];
					for (const v of r.vms as { name: string; uuid: string }[]) {
						const res: any = await d.xoPost(`vms/${v.uuid}/actions/snapshot?sync=true`, { name_label: `window ${p.id} ${new Date().toISOString().slice(0, 10)}` });
						const sid = String(typeof res === "object" && res ? res.id ?? "" : res ?? "").split("/").pop() ?? "";
						snaps.push({ vm: v.name, id: /^[0-9a-f-]{36}$/.test(sid) ? sid : null });
					}
					const now = Date.now();
					const w = d.delegations.add({ id: `w-${now.toString(36)}${randomBytes(3).toString("hex")}`, plan: p.id, conversation: r.conversation, vms: r.vms,
						start: new Date(now).toISOString(), end: new Date(now + r.minutes * 60_000).toISOString(), note: r.note ?? "",
						approved_by: String(p.decision?.by ?? "the owner"), snapshots: snaps });
					p.result = { window: w.id, until: w.end, snapshots: snaps };
					break;
				}
				// sandbox-op.sh refuses a contained VM on dom0 unless told "allow-contained" (4th argument; package host-vm,
				// 2026-12-01; an older script ignores it). It is passed only for what the owner approved with Touch ID: a
				// reset or a destroy proposed while contained. Never for a policy approval.
				case "sandbox_reset": startJob(p, "sandbox-op.sh", ["reset", r.vm, r.owner, ...(r.contained && !approvedByPolicy(p) ? ["allow-contained"] : [])]); save(p); return p;
				// A destroy only when proposed while contained (its summary says so) and approved by the owner (REVIEW-6): a destroy
				// approved before a containment then fails closed on dom0 and has to be proposed again, knowingly.
				case "sandbox_destroy": startJob(p, "sandbox-op.sh", ["destroy", r.vm, r.owner, ...(r.contained && !approvedByPolicy(p) ? ["allow-contained"] : [])]); save(p); return p;
				// Phase 8b runbooks (autopilot): scripts/runbook.sh does the work and verifies it.
				case "rb_start": startJob(p, "runbook.sh", ["start", r.vm, String(r.probe)]); save(p); return p;
				case "rb_reboot": startJob(p, "runbook.sh", ["reboot", r.vm, String(r.probe)]); save(p); return p;
				case "rb_service": startJob(p, "runbook.sh", ["service", r.vm, r.unit]); save(p); return p;
				case "rb_backup": startJob(p, "runbook.sh", ["backup", r.schedule, r.job]); save(p); return p;
				case "rb_snapshot": startJob(p, "runbook.sh", ["snapshot", r.uuid, r.name]); save(p); return p;
				// F37: the script refuses on its own too when the VM is excluded or no longer the one meant (at the moment of acting).
				case "rb_patch": startJob(p, r.script, [r.vm, "--unattended", `--expect-uuid=${String(r.uuid ?? "")}`]); save(p); return p;
			}
			p.status = "done";
		} catch (e: any) {
			p.status = "failed"; p.result = { error: d.scrub(String(e?.message ?? e)) };
		} finally { inflight.delete(p.id); }
		d.lockRelease(holder(p)); d.invalidate(); save(p); record(p);
		await d.logmd(`Plan ${p.status}** \`${p.id}\`: ${p.summary}.${howApproved(p)}`);
		return p;
	}

	// When the poll last succeeded, and its last error (E004: errors were swallowed, so a stuck poll was invisible).
	const health: { last_ok?: string; last_error?: string; last_error_at?: string } = {};
	async function pollOnce() {
		try { await settle(); health.last_ok = new Date().toISOString(); }
		catch (e: any) { health.last_error = d.scrub(String(e?.message ?? e)).slice(0, 300); health.last_error_at = new Date().toISOString(); throw e; }
		finally { await proposeHeldGuests(); await startHeld(); } // neither throws; both run after a failed settle too (another plan's fault)
	}
	// Task 7: polls never overlap. A resume releases the plan's OWN lock record by holder name and starts a job, so two
	// settles working from copies read at different moments could release the lock the first had just re-taken and start
	// a second job. A poll asked for while one runs waits for it and then runs once more (several callers in that time
	// share that one further run), so "await poll()" still means "settled after this call".
	let pollRunning: Promise<void> | null = null, pollQueued: Promise<void> | null = null;
	function poll(): Promise<void> {
		if (!pollRunning) { pollRunning = pollOnce().finally(() => { pollRunning = null; }); return pollRunning; }
		pollQueued ??= pollRunning.catch(() => {}).then(() => { pollQueued = null; return poll(); });
		return pollQueued;
	}
	const pollLogged = (e: any) => {
		// Log a failing poll, but only when its message changes (it runs every few seconds).
		const m = d.scrub(String(e?.message ?? e)).slice(0, 300);
		if (m !== lastLogged) { lastLogged = m; console.error(`${new Date().toISOString()} plans: poll failed: ${m}`); }
	};
	let lastLogged = "";
	/** R8: forward the new PUSH lines of a job's log (the verbs pushSpec() names; title and cap from it), from the offset kept in the plan record. Only COMPLETE
	 *  lines are read while the job runs; when it has ended (`final`), the unterminated last line counts too. The new offset
	 *  and count are SAVED BEFORE any push is sent, so a line is pushed at most once, also across a broker restart (a crash
	 *  in between loses that push rather than repeating it). Sending does not block the poll; a failed send is logged.
	 *  Text: hardware.ts pushText (one line, no link, no address, 200 characters), then push.ts scrubs site values. */
	function forwardPushes(p: Plan, final: boolean) {
		const j = p.job;
		const spec = pushSpec(p.verb);
		if (!spec || !j || !existsSync(j.log)) return;
		const st = p.pushes ?? { offset: 0, sent: 0 };
		let buf: Buffer;
		const fd = openSync(j.log, "r");
		try {
			const size = fstatSync(fd).size;
			if (size <= st.offset) return;
			buf = Buffer.alloc(Math.min(size - st.offset, FW_PUSH_READ));
			let n = 0;
			while (n < buf.length) { const r = readSync(fd, buf, n, buf.length - n, st.offset + n); if (r === 0) break; n += r; }
			buf = buf.subarray(0, n);
			// A whole read window without a line break (one huge line) is skipped, so the reader never stalls on it.
			const nl = buf.lastIndexOf(0x0a);
			const atEnd = st.offset + n >= size;
			const take = final && atEnd ? n : nl >= 0 ? nl + 1 : n === FW_PUSH_READ ? n : 0;
			if (take === 0) return;
			buf = buf.subarray(0, take);
		} finally { closeSync(fd); }
		const out: { prio: 0 | 2; text: string }[] = [];
		for (const line of buf.toString("utf8").split("\n")) {
			const m = FW_PUSH_RE.exec(line.replace(/\r$/, ""));
			if (!m || st.sent + out.length >= spec.max) continue;
			const text = pushText(m[2]);
			if (text) out.push({ prio: m[1] === "!" ? 2 : 0, text });
		}
		p.pushes = { offset: st.offset + buf.length, sent: st.sent + out.length };
		save(p);
		for (const x of out) {
			if (!d.push) { console.error(`${new Date().toISOString()} plans: ${p.verb} job ${p.id}: no push sender; dropped a push`); continue; }
			d.push(x.prio, spec.title, x.text).catch((e) => console.error(`${new Date().toISOString()} plans: ${p.verb} job ${p.id}: push failed: ${clip(e)}`));
		}
	}
	/** Settle jobs: finished (exit file) → done/failed; process gone without an exit code → interrupted, except a
	 *  host_maintenance or host_firmware cycle, which resumeOrInterrupt() may resume ("resuming") from its state file (Task 7).
	 *  Also settles an INLINE action that a broker restart cut off (executing, no job, not running in this
	 *  process) as interrupted: XO may or may not have done it, so the result says to check the VM. */
	async function settle() {
		for (const p of all().filter((x) => x.status === "executing" && !x.job && !inflight.has(x.id))) {
			p.status = "interrupted"; p.result = { error: "the broker restarted while this XO action ran; whether XO finished it is unknown: check the VM" };
			d.lockRelease(holder(p)); d.invalidate(); save(p);
			await d.logmd(`Plan interrupted** \`${p.id}\`: ${p.summary}. The broker restarted during the XO call; outcome unknown, check the VM.${howApproved(p)}`);
		}
		// Each job is settled on its own (scan-F14): one that throws (its log unreadable, a failed save) no longer stops the
		// jobs listed after it. The first error still fails this poll, so poll health and the broker log report it (E004).
		const errors: unknown[] = [];
		for (const p0 of all().filter((x) => (x.status === "executing" || x.status === "resuming") && x.job)) {
			try {
				// Read again (Task 7): an earlier plan's settling awaited LOG.md, and a Stop may have been saved meanwhile.
				const p = load(p0.id);
				if (!((p.status === "executing" || p.status === "resuming") && p.job)) continue;
				const asked = stopRequests.get(p.id);
				if (asked && !p.stop) p.stop = asked;
				// I2: a resume that started but could not be saved: the job in memory is the real one; write it back first,
				// and leave the plan alone until that succeeds.
				const rj = resumeInflight.get(p.id);
				if (rj && p.job?.log !== rj.job.log) {
					p.job = rj.job; p.resumes = rj.resumes; p.pushes = rj.pushes; p.status = "resuming";
					try { save(p); resumeInflight.delete(p.id); } catch { continue; }
				} else if (rj) resumeInflight.delete(p.id); // M-H: the file already names the new job
				const j = p.job!;
				let alive = true;
				try { process.kill(j.pid, 0); } catch (e: any) { alive = e.code === "EPERM"; }
				// A live pid is the job only if it started when the job did (E033): after the Mac restarts (it does so by
				// itself after a power cut) the recorded pid can belong to any other process, which kept the plan
				// "executing" and the lock held. A ps that cannot answer leaves the old reading (alive).
				if (alive && j.pidStart) { const now = processStart(j.pid, PS); if (now !== undefined && now !== j.pidStart) alive = false; }
				const code = existsSync(j.exitFile) ? readFileSync(j.exitFile, "utf8").trim() : "";
				// Roadmap 2.7: the restore copy's uuid (and, while the job runs, its real name into the lock: Ruling E).
				if (p.verb === "restore_test") await restoreScan(p, /^\d+$/.test(code) || !alive);
				// Task 7: a Stop that found no script to signal (pressed in the job's first instant) is tried again while it runs.
				if (alive && !/^\d+$/.test(code) && (p.verb === "host_maintenance" || p.verb === "host_bios") && p.stop && p.stop.pid === undefined) { if (sendStop(p)) save(p); }
				// Roadmap 2.2: a running BIOS job's lock kind follows its STEP lines (Ruling B), at every poll until it has ended.
				if (p.verb === "host_bios" && !/^\d+$/.test(code)) biosScan(p);
				// R8: a firmware or maintenance job's PUSH lines (pushSpec), while it runs and once more at its end (the whole
				// rest, the last line too).
				if (pushSpec(p.verb)) {
					// Final review m6: an unterminated last line is read as a whole line only once the job WROTE its exit code.
					// A dead wrapper alone (no code) may leave its script running and still writing that line, so only complete
					// lines are forwarded then (a line cut by a real death is lost, never pushed half-written).
					const hasCode = /^\d+$/.test(code);
					const ended = hasCode || !alive;
					try { for (let i = 0; i < 64; i++) { const before = p.pushes?.offset ?? 0; forwardPushes(p, hasCode); if (!ended || (p.pushes?.offset ?? 0) === before) break; } }
					catch (e) { console.error(`${new Date().toISOString()} plans: ${p.verb} job ${p.id}: PUSH lines not read: ${clip(e)}`); }
				}
				// Fix round 2 (M-C, ruling I3): a host cycle's script that ended on an EXTERNAL signal (SIGHUP 129, SIGINT 130,
				// SIGTERM 143: a clean Mac shutdown) writes no final state line and stays resumable, even when its wrapper lived
				// long enough to write the exit code. It is settled through resumeOrInterrupt like a dead wrapper, not as failed.
				let external = false;
				// Roadmap 2.2: every deliberate ending of bios-apply.sh prints a BIOS_ final line, so a BIOS job that exited with ANY
				// code and none (a TERM at a Mac shutdown: 143; a SIGKILL: 137; zsh itself dying) is an abnormal death: it goes to
				// resumeBios like a dead wrapper (the same command again, or interrupted with a push), never a silent "failed" that
				// would leave the trial value active with nobody watching.
				if (p.verb === "host_bios" && /^\d+$/.test(code)) external = !BIOS_FINAL_RE.test(existsSync(j.log) ? lastLogLine(j.log) : "");
				else if (RESUME_VERBS.has(p.verb) && ["129", "130", "143"].includes(code)) {
					const rs = readCycleState(d.stateDir, p.id);
					external = rs.ok && !rs.st.ended;
				}
				// Roadmap 2.7: a restore job ended by a signal (129/130/143) prints no RESTORE_ line: "interrupted" (not resumed:
				// the job has no resume; the ledger keeps the copy's uuid and the duty reports the kept copy).
				const restoreSignalled = (p.verb === "restore_test" || p.verb === "restore_cleanup") && ["129", "130", "143"].includes(code)
					&& !/^RESTORE_/.test(existsSync(j.log) ? lastLogLine(j.log) : "");
				// Only a complete, numeric exit code counts as finished; an empty file (a job started before the rename was
				// introduced, caught mid-write) is "not finished yet" while the process lives.
				if (/^\d+$/.test(code) && !external) {
					j.exit = Number(code); j.finished = new Date().toISOString();
					// The scripts' own contract: the last line is NEWVM_OK / PATCH_OK on success, *_FAILED otherwise.
					// Read from a bounded window at the end of the log, never the whole log (scan-F14).
					const tail = existsSync(j.log) ? lastLogLine(j.log) : "";
					// host_firmware (phase 13): done only on the WHOLE line "FIRMWARE_OK <this plan's key> <its target version>".
					const rf = p.resolved as any;
					// host_maintenance (roadmap 2.1): only the WHOLE line "MAINT_OK <this plan's mode>"; host_guests_up only
					// "MAINT_OK guests-up" (its resolved.mode is the CYCLE's, so it is never used here). A dry run's
					// MAINT_DRYRUN line never settles done.
					const okLine = p.verb === "host_firmware"
						? typeof rf?.key === "string" && typeof rf?.to === "string" && tail === `FIRMWARE_OK ${rf.key} ${rf.to}`
						: p.verb === "host_maintenance" ? (rf?.mode === "reboot" || rf?.mode === "poweroff") && tail === `MAINT_OK ${rf.mode}`
						: p.verb === "host_guests_up" ? tail === "MAINT_OK guests-up"
						// Roadmap 2.2: only the WHOLE line "BIOS_OK <this plan's setting> <its value>"; a back-out or a failure is failed.
						: p.verb === "host_bios" ? typeof rf?.setting === "string" && typeof rf?.value === "string" && tail === `BIOS_OK ${rf.setting} ${rf.value}`
						// Roadmap 2.7: only the WHOLE line "RESTORE_OK <this plan's source> <the copy uuid STEP imported gave>";
						// RESTORE_DRYRUN never settles done. restore_cleanup: "RESTORE_CLEANED <this plan's copy uuid>".
						: p.verb === "restore_test" ? typeof rf?.vm === "string" && typeof p.copy?.uuid === "string" && tail === `RESTORE_OK ${rf.vm} ${p.copy.uuid}`
						: p.verb === "restore_cleanup" ? typeof rf?.copy_uuid === "string" && tail === `RESTORE_CLEANED ${rf.copy_uuid}`
						: /^(NEWVM_OK|PATCH_OK|SANDBOX_OK|CONTAIN_OK|RUNBOOK_OK|VMSETUP_OK|VMEXEC_OK)\b/.test(tail);
					p.status = restoreSignalled ? "interrupted" : j.exit === 0 && okLine ? "done" : "failed";
					p.result = { last_line: scrubCut(tail, 300, "head", d.scrub) }; // cut BEFORE scrub (F05), edge dropped (REVIEW-2)
				} else if (external || !alive) {
					// Task 7: a host cycle whose job died with the Mac may be resumed (or wait for the lock, or be left to a
					// script that still runs); only an "interrupted" outcome falls through to the release below.
					if (external) j.exit = Number(code);
					if (RESUME_VERBS.has(p.verb)) { if (resumeOrInterrupt(p) !== "interrupted") continue; }
					else { p.status = "interrupted"; j.finished = new Date().toISOString(); }
				}
				else continue;
				d.lockRelease(holder(p)); d.invalidate(); save(p); flushPushes(p); record(p); restoreRecord(p); biosRecord(p);
				const stopped = p.stop ? ` Stop requested by ${p.stop.by} at ${p.stop.at}.` : "";
				await d.logmd(`Plan ${p.status}** \`${p.id}\`: ${p.summary}. Exit ${j.exit ?? "none (process gone)"}; job log \`~/.local/share/vmh000-xcpng/plans/${basename(j.log)}\`.${stopped}${howApproved(p)}`);
			} catch (e) { queuedPushes.delete(p0.id); errors.push(e); }
		}
		if (errors.length) throw errors[0];
	}
	/** Phase 10 stage 4: append the finished plan to the activity log of each VM it acted on (activity.ts). Every free
	 *  text is cut THEN scrubbed (F05); the guest-op facts come from the side file, never the job log. Never throws: a
	 *  failed append is logged and the plan stays settled (the plan file is the fallback record). */
	function record(p: Plan) {
		if (!d.activity || !["done", "failed", "interrupted"].includes(p.status)) return;
		try {
			const r = p.resolved as any;
			const targets: { name: string; uuid: string }[] = p.verb === "vm_delegate" && Array.isArray(r.vms) ? r.vms
				: typeof r.uuid === "string" && typeof r.vm === "string" ? [{ name: r.vm, uuid: r.uuid }] : [];
			if (!targets.length) return; // a plan with no VM yet (a build) or none at all (a backup job)
			const cut = (t: unknown, n: number) => scrubCut(String(t ?? ""), n, "head", d.scrub);
			let what = cut(p.summary, 2000);
			if (p.verb === "vm_exec") what = `as ${r.as} in ${r.cwd}, limit ${r.timeout_min} min:\n${cut(r.command, 6000)}`;
			let output = "", m = parseGuestOpMeta("");
			if (p.job) {
				if (existsSync(p.job.log)) {
					const { text, whole } = readLogTail(p.job.log, JOB_VIEW_WINDOW);
					const kept = text.trimEnd().split("\n").slice(-60);
					output = scrubCut(kept.join("\n"), 4000, "tail", d.scrub, !whole);
				}
				const metaFile = join(dir, `${p.id}.meta`);
				if ((p.verb === "vm_setup" || p.verb === "vm_exec") && existsSync(metaFile)) m = parseGuestOpMeta(readLogTail(metaFile, 8192).text);
			}
			const res: any = p.result;
			const resultText = res && typeof res === "object" ? (typeof res.last_line === "string" ? res.last_line : typeof res.error === "string" ? res.error : res.window ? `window ${res.window} until ${res.until}` : null) : null;
			for (const t of targets) {
				const snap = p.verb === "vm_delegate" ? (res?.snapshots ?? []).find((s: any) => s?.vm === t.name)?.id ?? null : m.snapshot;
				const rec: ActivityRecord = {
					at: p.job?.finished ?? new Date().toISOString(), plan: p.id, verb: p.verb, vm: t.name, uuid: t.uuid, status: p.status,
					exit: typeof p.job?.exit === "number" ? p.job.exit : null,
					approval: { via: p.decision?.via ?? null, by: p.decision?.by ? cut(p.decision.by, 200) : null, window: typeof r.delegation === "string" ? r.delegation : null },
					asked_by: p.asked_by ?? null, what, route: m.route, snapshot: snap, snapshot_deleted: m.snapshot_deleted,
					payload_sha256: m.payload_sha256, output, result: resultText === null ? null : cut(resultText, 300),
				};
				d.activity.append(rec);
			}
		} catch (e: any) { console.error(`${new Date().toISOString()} plans: activity record for ${p.id} not written: ${d.scrub(String(e?.message ?? e)).slice(0, 200)}`); }
	}
	// ---- Task 7 (roadmap 2.1): resume after a Mac restart, the owner's Stop, the auto-proposed "start guests" card ----
	/** Verbs whose dead job may be resumed from the cycle's state file (host_guests_up never is: one tap again is the owner's). */
	const RESUME_VERBS = new Set(["host_maintenance", "host_firmware", "host_bios"]);
	/** Stops asked for in this process, by plan id: merged into a copy of the plan that settle() read before the Stop was
	 *  saved, so a save of that older copy can never drop it. */
	const stopRequests = new Map<string, NonNullable<Plan["stop"]>>();
	/** Broker-log lines already written once per plan (a live script left alone, a resume waiting for the lock): the poll
	 *  runs every 5 s and must not repeat them. */
	const notedOnce = new Set<string>();
	const noteOnce = (k: string, t: string) => { if (!notedOnce.has(k)) { notedOnce.add(k); note(t); } };
	/** A push the broker makes itself (not a job's PUSH line). It counts in the plan's push total and is QUEUED: the caller
	 *  sends it with flushPushes() only after the plan (with the new count) is saved, so a failing save never repeats it
	 *  at every poll (fix round 1, I2; forwardPushes follows the same order). It is sent even past the cap, since each is a
	 *  one-off ending that the owner must see. */
	const queuedPushes = new Map<string, { prio: 0 | 2; title: string; text: string }[]>();
	const brokerPush = (p: Plan, prio: 0 | 2, title: string, text: string) => {
		p.pushes = { offset: p.pushes?.offset ?? 0, sent: (p.pushes?.sent ?? 0) + 1 };
		queuedPushes.set(p.id, [...(queuedPushes.get(p.id) ?? []), { prio, title, text }]);
	};
	const flushPushes = (p: Plan) => {
		const q = queuedPushes.get(p.id) ?? [];
		queuedPushes.delete(p.id);
		for (const x of q) {
			if (!d.push) { console.error(`${new Date().toISOString()} plans: ${p.verb} ${p.id}: no push sender; dropped a push`); continue; }
			d.push(x.prio, x.title, x.text).catch((e) => console.error(`${new Date().toISOString()} plans: ${p.verb} ${p.id}: push failed: ${clip(e)}`));
		}
	};

	/** Fix round 1 (I2): a resume whose job STARTED but whose plan record could not be saved afterwards. Kept in this process
	 *  so no later poll re-evaluates that plan from its stale file (which still names the dead wrapper) and starts a second
	 *  job beside the first; settle() writes the in-memory job back as soon as a save succeeds. */
	const resumeInflight = new Map<string, { job: NonNullable<Plan["job"]>; resumes: number; pushes?: Plan["pushes"] }>();
	// Final review I2 (controller's ruling, supersedes fix round 1's M1): a Stop recorded before the Mac restarted no longer
	// blocks a resume before the power action. A resume from recorded or guests_down never sends a power action (it backs
	// out: the guests are started again), and the pending Stop is re-sent to the resumed script (I-B), which then ends
	// `stopped`. Blocking it instead left the guests half down with the autopilot off, no push and sometimes no card.
	/** Final review m10: fixed text pushed when a host cycle's job died before its script recorded itself (no state file,
	 *  or a recorded line with no run line): no guest had gone down, but the job may already have switched the autopilot
	 *  off, and nothing else would say so. */
	const EARLY_DEATH_TEXT = "host cycle interrupted before any guest went down: the autopilot may be off";
	/** Fixed text (no guest names, no addresses) for a cycle whose state file exists but cannot be read (fix round 1, M3). */
	const STATE_BAD_TEXT = "host cycle interrupted and its state file is unreadable: look at the host";
	/** ps lstart text as a time. ps runs with LC_ALL=C TZ=UTC everywhere here (processStart, the writer's run line), so the
	 *  text is UTC and is parsed as UTC (fix round 2, M-F: parsed as local time, the spring-forward hour inverted the order).
	 *  Whole seconds only; NaN when unparsable. */
	const lstartMs = (s: string | undefined) => (s ? Date.parse(`${s.replace(/\s+/g, " ").trim()} GMT`) : NaN);
	/** Fix round 2 (M-E): the plan's script in the process list, matched by EXACT argument tokens, not substrings:
	 *  `zsh <…>/host-maintenance.sh <reboot|poweroff|resume> <plan id>` or `zsh <…>/firmware-apply.sh <key> <sha256>` (the
	 *  wrapper's `zsh -c …` line, a grep or a shell naming the script has other tokens), started no earlier than `notBefore`
	 *  (the start of the job's wrapper as the plan file records it; when unparsable no time filter applies, which can only
	 *  keep a plan, never resume one). Since Task 10 (N1) a match is also a Stop's target (keepForLiveScript): still safe
	 *  without the time filter, because the plan's own id (or its firmware key and sha256) is one of the exact tokens. The LOWEST matching pid is taken: forked subshells of the script repeat its command
	 *  line and are younger; since the final review (item 7) a match whose PARENT is itself a match (a `$( )` subshell, which
	 *  shares the script's argv) is passed over first (pickScriptPid: ppid read in the same ps call), so the lowest pid wins
	 *  only among the outermost matches, and a recycled lower pid of a subshell can never be preferred. Parent pid 1 is NOT required: while a resumed job's record is held only in memory (I2), its
	 *  script's parent is the new, living wrapper, and requiring launchd as parent would miss exactly that script (M-B).
	 *  Returns a pid, null (no such process) or "unknown" (ps did not answer). */
	function scriptSearch(p: Plan, notBefore: string | undefined): number | null | "unknown" {
		const r = spawnSync(PS, ["-A", "-o", "pid=,ppid=,lstart=,command="], { encoding: "utf8", timeout: 5000, env: { LC_ALL: "C", TZ: "UTC" } });
		if (r.status !== 0) return "unknown";
		const rv = p.resolved as any;
		const nb = lstartMs(notBefore);
		const found: { pid: number; ppid: number }[] = [], matched: number[] = [];
		for (const line of String(r.stdout ?? "").split("\n")) {
			const m = /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
			if (!m) continue;
			const pid = Number(m[1]);
			if (pid === process.pid || pid === p.job?.pid) continue;
			const t = m[4].trim().split(/\s+/);
			// Roadmap 2.2: `zsh <…>/bios-apply.sh <setting> <value> <plan id>` has five tokens.
			if (t.length !== (p.verb === "host_bios" ? 5 : 4) || basename(t[0]) !== "zsh") continue;
			const ok = p.verb === "host_maintenance"
				? basename(t[1]) === "host-maintenance.sh" && ["reboot", "poweroff", "resume"].includes(t[2]) && t[3] === p.id
				: p.verb === "host_bios"
				? basename(t[1]) === BIOS_SCRIPT && t[2] === String(rv?.setting) && t[3] === String(rv?.value) && t[4] === p.id
				: basename(t[1]) === "firmware-apply.sh" && t[2] === String(rv?.key) && t[3] === String(rv?.sha256);
			if (!ok) continue;
			matched.push(pid);
			if (!Number.isNaN(nb) && !(lstartMs(m[3]) >= nb)) continue;
			found.push({ pid, ppid: Number(m[2]) });
		}
		return pickScriptPid(found, matched);
	}
	/** Is a script of this plan still running, now that the job's wrapper is gone? (fix rounds 1 and 2: I1, M2, M-B)
	 *  1. The state's run line names a live process with the recorded start (pid AND start time must match: pidIs) → it.
	 *  2. Otherwise the process list is ALWAYS searched as well (scriptSearch): a dead run line proves only that run dead.
	 *     It may be an earlier run's line (the window right after a job starts, before its script appends its own), or
	 *     the plan file may still name an older, dead wrapper while a newer job lives (a resume whose second save failed
	 *     and whose in-memory record was lost with a broker restart: M-B). Searching every time is the cheap guard for both:
	 *     a run line is never taken as proof that THIS plan has no live script.
	 *  Returns a pid, null (proven gone) or "unknown" (ps did not answer: fail closed, nothing is resumed). A returned pid is
	 *  always PROVEN (final review I1: the run line's pid only when ps answered with its recorded start, a scriptSearch match
	 *  only from a ps that answered), because the caller signals it (a pending Stop) and points the lock at it; a run line
	 *  whose process ps cannot vouch for gives "unknown": neither resumed nor signalled. */
	function liveScript(p: Plan, st: CycleState | null): number | null | "unknown" {
		if (st?.run) {
			const s = pidState(st.run.pid, st.run.start, PS);
			if (s === "same") return st.run.pid;
			if (s === "unknown") return "unknown";
		}
		return scriptSearch(p, p.job?.pidStart);
	}
	/** The guests the plan recorded when it was approved (resolved.guests of host_maintenance and host_firmware), as the
	 *  lock first named them; [] when absent. */
	const planGuests = (p: Plan): string[] => { const g = (p.resolved as any)?.guests; return Array.isArray(g) ? g.map((x: unknown) => String(x)) : []; };
	/** Fix round 2 (I-A): point this plan's lock record at a live script `pid` (the wrapper that held it is gone). When the
	 *  record is gone or someone else's, take the lock again if it is free, then point it; if that pointing fails, the
	 *  broker's own record (on its own live pid, never stale) is released again. True when the lock now names the script. */
	function holdLockFor(p: Plan, pid: number, guests: string[]): boolean {
		if (d.lockSetPid(holder(p), pid)) return true;
		const a = d.lockAcquire(holder(p), p.summary, { kind: "maintenance", ...(guests.length ? { vms: guests } : {}) });
		if (!a.ok) return false;
		biosKinds.delete(p.id); // a BIOS job's lock taken anew is a maintenance lock: its kind is set again from the log
		if (d.lockSetPid(holder(p), pid)) return true;
		d.lockRelease(holder(p));
		return false;
	}
	/** Kept for a live script: re-point the lock (tried at every poll) and say so once; the "names the script" note only on
	 *  success, the "unprotected" one once while it fails. Task 10 (T7 review N1): a recorded Stop not yet delivered
	 *  (stop.pid unset) goes to that script here, since settle()'s own re-send runs only while the wrapper lives. `pid` is
	 *  proven to be this plan's script (liveScript: the run line's pid with its start time, or an exact-token process match
	 *  started after the wrapper), never a wrapper; the plan is saved when the Stop was sent. */
	function keepForLiveScript(p: Plan, pid: number, guests: string[]): "kept" {
		if ((p.verb === "host_maintenance" || p.verb === "host_bios") && p.stop && p.stop.pid === undefined && sendStop(p, pid)) save(p);
		if (holdLockFor(p, pid, guests)) noteOnce(`live-ok:${p.id}:${pid}`, `plan ${p.id}: the job wrapper is gone but its script still runs (pid ${pid}); not resumed, left as it is; the lock now names the script`);
		else noteOnce(`live-unprotected:${p.id}:${pid}`, `plan ${p.id}: the job wrapper is gone but its script still runs (pid ${pid}); not resumed; the operation lock could NOT be moved to it: the cycle runs unprotected (tried again at every poll)`);
		return "kept";
	}

	/** A host_maintenance or host_firmware job with no exit code whose wrapper is gone (the Mac restarted, or someone killed
	 *  it). Decides from the cycle's state file (maintenance.ts readCycleState / resumeDecision), in this order:
	 *   1. no readable state → interrupted (as before Task 7), unless a live script of the plan is found (M-D: kept, lock
	 *      re-pointed); when the file exists but is invalid or unreadable (a torn line after a power cut) one emergency push
	 *      asks the owner to look (M3);
	 *   2. the CURRENT job's script still runs (liveScript) → left as it is, and the lock record is pointed at the script's
	 *      pid (I1) so the patch run, the autopilot and the hardware monitor still see a live maintenance lock; a ps that
	 *      cannot answer also leaves it (fail closed);
	 *   3. no run line at all → interrupted: nothing proves the script is dead (ruling 12, fail closed; M2);
	 *   4. (removed by final review I2: a pending Stop no longer blocks the resume; it is re-sent to the resumed script)
	 *   5. resumeDecision: none → interrupted; look → interrupted and an emergency push asking the owner to look;
	 *      resume after MAINT_RESUME_MAX resumes → interrupted and an emergency push; otherwise "resuming": the plan's own old
	 *      lock record is released by holder name (its pid may be dead or reused), the maintenance lock is taken again
	 *      naming the recorded guests, the attempt is SAVED (I2: a failed save starts nothing), and only then the resume
	 *      starts as run n (host-maintenance.sh resume <id>, or firmware-apply.sh with FWAPPLY_RESUME=1 and its arguments
	 *      unchanged). While someone else holds the lock the plan stays "resuming" and the next poll tries again.
	 *  Broker pushes are queued (brokerPush) and sent by the caller only after the plan is saved. Returns "interrupted"
	 *  (status and finish time set; the caller releases the lock, saves and logs) or "kept" (saved here when changed).
	 *  Synchronous from the lock to the save, so no other settle can act in between. */
	function resumeOrInterrupt(p: Plan): "interrupted" | "kept" {
		if (p.verb === "host_bios") return resumeBios(p);
		const j = p.job!;
		const interrupted = (error?: string): "interrupted" => { p.status = "interrupted"; j.finished = new Date().toISOString(); if (error) p.result = { error }; return "interrupted"; };
		const rs = readCycleState(d.stateDir, p.id);
		if (!rs.ok) {
			// Fix round 2 (M-D): before ending the plan (and releasing its lock), look for a live script: a wrapper killed
			// before its script wrote `recorded`, or a state folder whose mode changed while the script runs.
			const live = liveScript(p, null);
			if (live === "unknown") { noteOnce(`ps:${p.id}`, `plan ${p.id}: the job wrapper is gone and the process list could not be read; not resumed, tried again at the next poll`); return "kept"; }
			// Task 10 (T7 review N3): with no state file the lock, if it must be taken again, names the guests the plan
			// recorded at approval (resolved.guests), as executeHostCycle/executeFirmware did, so the guard keeps its list.
			if (live !== null) return keepForLiveScript(p, live, planGuests(p));
			if (rs.why !== "missing") brokerPush(p, 2, pushSpec(p.verb)?.title ?? MAINT_PUSH_TITLE, STATE_BAD_TEXT);
			else brokerPush(p, 0, pushSpec(p.verb)?.title ?? MAINT_PUSH_TITLE, EARLY_DEATH_TEXT); // m10
			return interrupted();
		}
		const st = rs.st;
		const live = liveScript(p, st);
		if (live === "unknown") {
			noteOnce(`ps:${p.id}`, `plan ${p.id}: the job wrapper is gone and the process list could not be read; not resumed, tried again at the next poll`);
			return "kept";
		}
		if (live !== null) return keepForLiveScript(p, live, st.guests.map((g) => g.name));
		if (!st.run) {
			// Final review m10: the writer puts the run line right after `recorded`, so a file that stops at recorded is a job
			// that died in that instant (nothing down, the autopilot maybe off). Any later step without a run line is not
			// the writer's order: guests may be down, so the owner is told at emergency priority.
			if (st.last === "recorded") brokerPush(p, 0, pushSpec(p.verb)?.title ?? MAINT_PUSH_TITLE, EARLY_DEATH_TEXT);
			else brokerPush(p, 2, pushSpec(p.verb)?.title ?? MAINT_PUSH_TITLE, MAINT_RESUME_GIVEUP_TEXT);
			return interrupted("the job died before its script recorded itself: nothing proves it stopped, so it is not resumed");
		}
		const decision = resumeDecision(p.verb, st);
		if (decision === "none") return interrupted();
		if (decision === "look") { brokerPush(p, 2, FW_PUSH_TITLE, FW_RESUME_LOOK_TEXT); return interrupted(); }
		if ((p.resumes ?? 0) >= MAINT_RESUME_MAX) {
			brokerPush(p, 2, MAINT_PUSH_TITLE, MAINT_RESUME_GIVEUP_TEXT);
			return interrupted(`the job died again after ${MAINT_RESUME_MAX} resumes: not resumed again; the guests may be down`);
		}
		const was = p.status;
		p.status = "resuming";
		d.lockRelease(holder(p)); // its OWN old record only (by holder name): a dead or reused wrapper pid never keeps it
		const guests = st.guests.map((g) => g.name);
		const lock = d.lockAcquire(holder(p), p.summary, { kind: "maintenance", ...(guests.length ? { vms: guests } : {}) });
		if (!lock.ok) {
			if (was !== "resuming") save(p);
			noteOnce(`lock:${p.id}`, `plan ${p.id} resuming: waiting for the operation lock (${clip(lock.reason)}); tried again at every poll`);
			return "kept";
		}
		notedOnce.delete(`lock:${p.id}`);
		p.resumes = (p.resumes ?? 0) + 1;
		// Fix round 2 (I-B, controller's ruling): a Stop recorded before the restart survives the resume. Its pid named the
		// dead script, so it is cleared (the request, who and when are kept) and settle() sends SIGUSR1 once to the NEW
		// script, after that script's own run line appears (stopTarget). The script then decides by its step (ruling 6).
		if (p.stop) { p.stop = { at: p.stop.at, by: p.stop.by }; stopRequests.set(p.id, p.stop); }
		// I2: the attempt reaches the disk BEFORE anything starts; a failed save releases the lock just taken and starts
		// nothing (the error fails this plan's settling, so the poll reports it; the next poll tries again).
		try { save(p); } catch (x) { d.lockRelease(holder(p)); throw x; }
		const r = p.resolved as any;
		try {
			if (p.verb === "host_maintenance") startJob(p, "host-maintenance.sh", ["resume", p.id], {}, p.resumes);
			else startJob(p, "firmware-apply.sh", [String(r.key), String(r.sha256)], { FWAPPLY_PLAN_ID: p.id, FWAPPLY_RESUME: "1" }, p.resumes);
		} catch (x) {
			// The lock record holds the broker's own live pid now: release it, or it would never go stale.
			d.lockRelease(holder(p));
			brokerPush(p, 2, MAINT_PUSH_TITLE, MAINT_RESUME_GIVEUP_TEXT);
			return interrupted(`the resumed job could not be started: ${clip(x)}`);
		}
		resumeInflight.set(p.id, { job: p.job!, resumes: p.resumes, pushes: p.pushes });
		try { save(p); resumeInflight.delete(p.id); }
		catch (x) { console.error(`${new Date().toISOString()} plans: resumed job ${p.id} started but its plan could not be saved (kept in memory): ${clip(x)}`); }
		note(`plan ${p.id} resuming (run ${p.resumes} of at most ${MAINT_RESUME_MAX}) from step ${st.last}: ${p.summary}`);
		d.logmd(`Plan resuming** \`${p.id}\`: ${p.summary}. The job died with no exit code (the Mac restarted?); resumed from step ${st.last} (run ${p.resumes} of at most ${MAINT_RESUME_MAX}) under the maintenance lock; job log \`~/.local/share/vmh000-xcpng/plans/${basename(p.job!.log)}\`.`).catch(() => {});
		return "kept";
	}

	/** The process a Stop must signal: (a) while the job's wrapper lives (same pid and start time), its child running
	 *  host-maintenance.sh, found by parent pid (the wrapper's own command line names the script too, so only ppid counts);
	 *  this works from the job's first instant, before any state file exists; (b) otherwise the state file's run pid when
	 *  that process is alive with the recorded start time. null when neither is found. Final review I1: both the wrapper
	 *  (a) and the run pid (b) must be PROVEN (pidProven: ps answered with the recorded start); a ps that cannot answer, or
	 *  a wrapper whose start was not recorded, gives null, and settle() tries again at the next poll. Never the wrapper itself: a signal
	 *  to the wrapper would end it without an exit file while the script ran on. (M11: in the instant between the child's
	 *  fork and its exec, the child's command line is still the wrapper's, which names the script too; a Stop then ends
	 *  that subshell before the script starts, the job exits non-zero and the plan settles failed with nothing changed.) */
	function stopTarget(p: Plan): number | null {
		const j = p.job;
		// Fix round 2 (I-B): a resumed job's Stop goes only to the script named by its OWN run line: a line that started no
		// earlier than the current wrapper (parsed as UTC) and whose pid is alive with that start time. Never the wrapper,
		// never an earlier run's pid (dead, or reused by another process). Until that line appears, nothing is sent and
		// settle() tries again at the next poll.
		// Roadmap 2.2: a resumed BIOS job has no run line of its own: its script is the process with exactly its command line
		// started after the current wrapper (scriptSearch: ps-proven, the plan id among the tokens).
		if ((p.resumes ?? 0) > 0 && p.verb === "host_bios") { const s = scriptSearch(p, j?.pidStart); return typeof s === "number" ? s : null; }
		if ((p.resumes ?? 0) > 0) {
			const rs = readCycleState(d.stateDir, p.id);
			const run = rs.ok ? rs.st.run : null;
			if (!run || !j || !(lstartMs(run.start) >= lstartMs(j.pidStart))) return null;
			return pidProven(run.pid, run.start) ? run.pid : null;
		}
		if (j && pidProven(j.pid, j.pidStart)) {
			const r = spawnSync(PS, ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", timeout: 5000, env: { LC_ALL: "C", TZ: "UTC" } });
			if (r.status === 0) {
				for (const line of String(r.stdout ?? "").split("\n")) {
					const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
					if (m && Number(m[2]) === j.pid && Number(m[1]) !== j.pid && m[3].includes(p.verb === "host_bios" ? BIOS_SCRIPT : "host-maintenance.sh")) return Number(m[1]);
				}
			}
		}
		if (p.verb === "host_bios") return null; // no run line of its own (its cycle files' run lines are the same pid, read above)
		const rs = readCycleState(d.stateDir, p.id);
		if (rs.ok && rs.st.run && pidProven(rs.st.run.pid, rs.st.run.start)) return rs.st.run.pid;
		return null;
	}
	/** Fixed text on a Stop that can never be sent (N2): shown in the plan's stop record. */
	const STOP_UNSENT_TEXT = "the Stop cannot be sent: the resumed job's start time was not recorded, so its script cannot be identified; to stop it by hand send SIGUSR1 to the script's pid (TERM would only end it for a resume)";
	/** Send the owner's Stop if a target is found (or to `known`, a pid the caller has proven to be this plan's script);
	 *  records its pid in p.stop (the caller saves). True when sent, or when the plan changed (N2: marked unsendable).
	 *  Fix round 1 (I3, controller's ruling): the owner's Stop is SIGUSR1. SIGTERM, SIGHUP and SIGINT to the script mean
	 *  an EXTERNAL ending (a clean Mac shutdown sends SIGTERM to every process): the script then exits 143 with no final
	 *  state line, so the broker resumes it after the restart instead of reading it as the owner's Stop. */
	function sendStop(p: Plan, known?: number): boolean {
		if (!p.stop) return false;
		const pid = known ?? stopTarget(p);
		if (pid === null) {
			// Task 10 (T7 review N2): a resumed job whose wrapper start was not recorded (ps did not answer at startJob) can
			// never prove its run line current (stopTarget compares with that start), so the Stop could never go out while
			// the wrapper lives. Said once in the broker log and on the plan (stop.unsent; true = changed, the caller saves).
			if ((p.resumes ?? 0) > 0 && p.job && !p.job.pidStart) {
				noteOnce(`stop-unsent:${p.id}`, `plan ${p.id}: Stop requested by ${p.stop.by} but it cannot be sent: the resumed job's start time was not recorded, so its script cannot be told from another process; to stop it by hand send SIGUSR1 to the script's pid (TERM would only end it for a resume)`);
				if (p.stop.unsent !== STOP_UNSENT_TEXT) { p.stop.unsent = STOP_UNSENT_TEXT; stopRequests.set(p.id, p.stop); return true; }
			}
			return false;
		}
		try { process.kill(pid, "SIGUSR1"); }
		// Final review m8 (T10 M2): said once per plan and pid, not at every poll while the signal keeps failing.
		catch (e: any) { noteOnce(`stop-fail:${p.id}:${pid}`, `plan ${p.id}: Stop could not signal pid ${pid}: ${clip(e)}`); return false; }
		p.stop.pid = pid;
		delete p.stop.unsent;
		stopRequests.set(p.id, p.stop);
		note(`plan ${p.id}: Stop requested by ${p.stop.by}; SIGUSR1 (the owner's Stop) sent to the cycle's script (pid ${pid})`);
		return true;
	}
	/** The owner's Stop of a running host_maintenance cycle (console or CLI through the agent; never MCP or a model tool).
	 *  No passkey: it only asks the job to end at its next safe point (the script decides what that means at each step).
	 *  409 for any other verb and any status but executing or resuming. The Stop is recorded first and saved, then SIGUSR1
	 *  goes to the script (stopTarget); when no script is found it stays recorded and settle() tries again while the job
	 *  runs. A plan whose job dies is still resumed (final review I2), and the Stop is re-sent to the resumed script. A second
	 *  call never signals again (stop.pid is set). Returns the plan's view. */
	function stop(id: string, by: unknown): ReturnType<typeof view> {
		const p = load(id);
		// Roadmap 2.2 (Ruling C): a BIOS experiment too: in the watch the job backs out at once, in a cycle it acts as
		// host-maintenance.sh does, in the back-out it refuses (the job decides; the broker only delivers SIGUSR1).
		if (p.verb !== "host_maintenance" && p.verb !== "host_bios") throw new d.VerbError(409, `plan ${id} is ${clip(p.verb)}: only a host_maintenance cycle or a host_bios experiment can be stopped`);
		if (p.status !== "executing" && p.status !== "resuming") throw new d.VerbError(409, `plan ${id} is ${p.status}: only a running cycle can be stopped`);
		if (!p.stop) {
			const who = (typeof by === "string" ? by : "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60).trim() || "owner";
			p.stop = { at: new Date().toISOString(), by: who };
			stopRequests.set(p.id, p.stop);
			save(p);
			note(`plan ${p.id}: Stop requested by ${who} (${p.status})`);
		}
		if (p.stop.pid === undefined && sendStop(p)) save(p);
		return view(p);
	}

	/** At the end of each poll: propose the "start guests" card (host_guests_up, key console-guests-up-<id>[-n], so the
	 *  console runs it once approved) for a host_maintenance cycle that ended with its guests held down. Which cycles: final
	 *  plan (however long ago it ended: final review I6, controller's ruling; a host off for a week or more for a part on
	 *  order must still get the card the Stop push promised once it is back), readable maintenance state, guestsUpEligible, and the guests held: the last final line's
	 *  guests_held when the job wrote one; when it wrote none (the broker ended the plan interrupted, Task 5's M6), any cycle
	 *  that reached guests_down; never while a run line names a live script. Firmware cycles never. The proposal goes
	 *  through create(), so its gate (lock, A1/A2, host reachable) applies: a refusal is quiet and retried at the next
	 *  poll. A card that expires unapproved, or that ran and failed or was interrupted (final review m4), is proposed again
	 *  (suffix -2 … -7), at most once per 24 h; a denied card is the owner's answer and is not. Never throws. */
	// No end date (final review I6): the cards stop when the guests are no longer held (guestsUpEligible: the state reaches
	// done once a start-guests job has run), when the owner denies one, or after GUESTS_UP_MAX cards 24 h apart.
	const GUESTS_UP_EVERY_MS = 86400_000, GUESTS_UP_MAX = 7;
	async function proposeHeldGuests(): Promise<void> {
		let cycles: Plan[];
		// Roadmap 2.2 (controller's ruling): a BIOS experiment's cycle too (its newest cycle file in STATE_DIR/bios/).
		try { cycles = all().filter((x) => (x.verb === "host_maintenance" || x.verb === "host_bios") && ["done", "failed", "interrupted"].includes(x.status)); } catch { return; }
		for (const c of cycles) {
			try {
				const base = `console-guests-up-${c.id}`;
				let n = 1; // the card number this proposal would be
				if (c.guests_up_plan) {
					let prev: Plan;
					try { prev = load(c.guests_up_plan); }
					catch { noteOnce(`gu-missing:${c.id}`, `plan ${c.id}: its start-guests card ${c.guests_up_plan} cannot be read; no new card is proposed for this cycle`); continue; }
					// Final review m4: a card that ran and failed (host still off, addresses, Arc) or was interrupted (the Mac
					// died under it) is proposed again too, as an expired one is, while the cycle's guests stay held; a denied
					// card is the owner's answer, and a pending, approved or executing one is still in hand.
					if (!["expired", "failed", "interrupted"].includes(prev.status)) continue;
					if (!(Date.now() - Date.parse(c.guests_up_at ?? "") >= GUESTS_UP_EVERY_MS)) continue;
					const m = new RegExp(`^${base}(?:-(\\d+))?$`).exec(prev.key);
					n = (m?.[1] ? Number(m[1]) : 1) + 1;
					if (n > GUESTS_UP_MAX) continue;
				}
				let rs: ReturnType<typeof readCycleState>;
				if (c.verb === "host_bios") {
					const tag = biosCycleTag(d.stateDir, c.id);
					if (!tag) continue; // the job never began a cycle: no guest went down
					rs = readCycleStateAt(biosDir(d.stateDir), `${c.id}.${tag}.json`, c.id, "bios");
				} else rs = readCycleState(d.stateDir, c.id);
				if (!rs.ok) continue;
				const st = rs.st;
				if (st.job !== "maintenance" || guestsUpEligible(st, c.status) !== null) continue;
				if (!(st.ended ? st.guests_held : st.reached_down)) continue;
				if (st.run && pidIs(st.run.pid, st.run.start)) continue;
				let card: Plan;
				try { card = await create({ verb: "host_guests_up", args: { plan: c.id }, key: n === 1 ? base : `${base}-${n}` }); } catch { continue; }
				if (card.verb !== "host_guests_up") {
					noteOnce(`gu-key:${c.id}`, `plan ${c.id}: the key ${card.key} already names plan ${card.id} (${clip(card.verb)}): no start-guests card can be proposed for this cycle`);
					continue;
				}
				const fresh = load(c.id); // read again: create() awaited
				if (fresh.guests_up_plan === card.id) continue;
				fresh.guests_up_plan = card.id; fresh.guests_up_at = new Date().toISOString(); save(fresh);
				note(`plan ${c.id}: guests held down after the cycle; proposed "start guests" ${card.id} (card ${n} of at most ${GUESTS_UP_MAX})`);
			} catch (e) { console.error(`${new Date().toISOString()} plans: start-guests proposal for ${c.id} skipped: ${clip(e)}`); }
		}
	}
	/** Quiet hours: start every held host plan whose held_until has come, through execute(), so every check it makes today
	 *  runs again at the start (passkey approval, binding, one host cycle at a time, the lock, the in-lock gate, lapse,
	 *  withdrawal). Oldest approval first. A plan inside quiet hours again (a Mac asleep through the day) is held again by
	 *  execute(); a busy lock (423) is tried again at the next poll until the plan's run window (from held_until) lapses.
	 *  Never throws. */
	const pushedNotStarted = new Set<string>();
	// Fix round 1, minor 4 (documented, not changed): QUIET_HOURS_OFF=1 stops NEW holds; plans already held still wait for
	// their held_until (09:00) and start then.
	async function startHeld(): Promise<void> {
		let held: Plan[];
		try {
			held = all().filter((x) => x.status === "approved" && typeof x.held_until === "string" && HOST_CYCLE_VERBS.has(x.verb))
				.sort((a, b) => String(a.decision?.at ?? "").localeCompare(String(b.decision?.at ?? "")));
		} catch { return; }
		for (const p of held) {
			if (!(now() >= Date.parse(String(p.held_until)))) continue;
			try {
				const r = await execute(p.id);
				if (r.status === "executing") note(`plan ${p.id}: quiet hours over, started by the broker: ${p.summary}`);
				// The job could not be started (execute marks the plan failed and returns it): one push (important 1).
				else if (r.status === "failed") quietNotStarted(r, "the start failed");
			} catch (e: any) {
				noteOnce(`held:${p.id}:${e?.status ?? "x"}`, `plan ${p.id}: quiet hours over but not started yet (${clip(e)}); tried again at the next poll`);
				// 423 (lock busy, another host plan running) is retried at the next poll; a lapse then pushes from load(). Any
				// other answer (409: refused at run time and denied, binding changed; or an unexpected error) ends the plan's
				// 09:00 start: one push per plan (pushedNotStarted), as the plan may stay approved after an unexpected error.
				if (e?.status !== 423 && !pushedNotStarted.has(p.id)) { pushedNotStarted.add(p.id); quietNotStarted(p, "the start was refused"); }
			}
		}
	}
	function jobView(id: string, lines = 40) {
		const p = load(id);
		// Only the final JOB_VIEW_WINDOW bytes of the log are read (scan-F14). When that is not the whole log and the kept lines
		// reach back to the window's first (partial) line, the text was cut there, and scrubCut is told so (alreadyCut):
		// a known value split by the window's edge is then dropped with the edge, exactly as for a cut made by scrubCut.
		let out = "", cutAtStart = false;
		if (p.job && existsSync(p.job.log)) {
			const { text, whole } = readLogTail(p.job.log, JOB_VIEW_WINDOW);
			const inWindow = text.trimEnd().split("\n"), kept = inWindow.slice(-lines);
			out = kept.join("\n"); cutAtStart = !whole && kept.length === inWindow.length;
		}
		// The last lines, but at most JOB_VIEW_MAX characters of them, cut BEFORE scrubbing (F05): one guest line can be megabytes.
		// `verb` (Task 7, task 9 review M2): the agent's console route serves host plans' lines only and checks it.
		return { id: p.id, verb: p.verb, status: p.status, summary: p.summary, job: p.job ? { started: p.job.started, finished: p.job.finished, exit: p.job.exit } : null, result: p.result,
			output: scrubCut(out, JOB_VIEW_MAX, "tail", d.scrub, cutAtStart) };
	}
	// `digest` (W0.3) is computed for the reader (the console's card shows its first 8 hex), never saved.
	// Quiet hours (computed for the reader, never saved): `held` for an approved plan waiting for 09:00, and `starts` on a
	// pending card that quiet hours cover, saying when it would start if approved now. Plain text: the console renders it
	// with textContent, the CLI and MCP print it.
	const quietView = (p: Plan): { held?: string; starts?: string } => {
		// Roadmap 2.2: a host_bios latest-start hold says so (it may be set in the afternoon, outside quiet hours).
		if (p.status === "approved" && typeof p.held_until === "string") return { held: `held until ${QUIET_TO} (${/^latest start/.test(String(p.hold_reason ?? "")) ? `would not end before ${QUIET_FROM}` : "quiet hours"})` };
		if (p.status === "pending" && quietReason(p.verb, p.resolved)) {
			// Roadmap 2.2: a host_bios card also says when the latest start would hold it.
			const later = p.verb === "host_bios" ? !biosStartCheck(p, now()).ok : inQuietHours(new Date(now()));
			return { starts: !quietOff && later ? `at ${QUIET_TO} if approved now (quiet hours ${QUIET_FROM}-${QUIET_TO}${p.verb === "host_bios" ? ", or too late to end before them" : ""})` : `at once if approved now (quiet hours ${QUIET_FROM}-${QUIET_TO} would hold it)` };
		}
		return {};
	};
	const view = (p: Plan) => withoutAssertion({ ...p, digest: planDigest(p), job: p.job ? { started: p.job.started, finished: p.job.finished, exit: p.job.exit } : undefined, ...quietView(p) });

	// Settle at once (jobs that ended or died while the broker was down), then every few seconds.
	poll().catch(pollLogged);
	if (d.pollMs !== 0) setInterval(() => { poll().catch(pollLogged); }, d.pollMs ?? 5000).unref();
	// Roadmap 3.2 (Task 2): approve, deny and execute return the plan itself, so the kept assertion is taken off on the way out
	// (view() does the same for every read).
	return { create, createInternal, createRotation, approveOptions,
		approve: async (id: string, assertion: any, origin?: string) => withoutAssertion(await approve(id, assertion, origin)),
		deny: async (id: string, reason: unknown, opts: { pendingOnly?: boolean } = {}) => withoutAssertion(await deny(id, reason, opts)),
		execute: async (id: string) => withoutAssertion(await execute(id)), stop, poll, jobView, pollHealth: () => ({ ...health }), get: (id: string) => view(load(id)),
		// Roadmap 2.2: GET /v1/bios (biosView).
		bios: biosView,
		// Roadmap 2.7: every restore_test and restore_cleanup plan (views), for the rotation and GET /v1/restores.
		restorePlans: () => all().filter((p) => p.verb === "restore_test" || p.verb === "restore_cleanup").map(view),
		list: (status?: string) => all().filter((p) => !status || p.status === status).map(view).sort((a, b) => b.created.localeCompare(a.created)).slice(0, 50),
		// Digest (roadmap 2.4, ruling 5): the plans touching [from, to] (history-window.ts plansInWindow), at most 200, newest
		// first, with truncated_before when the cap cut. Read-only, like list().
		listWindow: (from: number, to: number, status?: string) => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString(),
			...plansInWindow(all().filter((p) => !status || p.status === status).map(view), from, to) }) };
}
