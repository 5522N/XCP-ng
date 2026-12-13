// restores-selftest.ts: checks for the restore proof's broker side (roadmap 2.7, Task 3; restores.ts and the restore_test /
// restore_cleanup verbs in plans.ts). Offline: the plan store is plans-selftest.ts's world() (scratch folder, in-memory lock,
// fake XO list), the job is a STUB restore-test.sh / restore-cleanup.sh written into that world's scripts folder, and the
// backup and storage facts come from a stub dependency. Nothing here reads the live state folder, XO, dom0 or the Keychain.
// Called from broker.ts --selftest with the self-test's check().
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	backupListFacts, chooseNext, readRestoreScreenshot, skipCode, SCREENSHOT_MAX, createRestoreLedger, createRestores, importedUuid, inBackupWindow, longLivedVms, nextSlot, parseProof, parseRestoreEnd,
	restorePolicy, restoreRefusal, ROTATION_KEY_PREFIX, slotState, weekKey, type GateInput, type RestoreFacts,
} from "./restores.ts";
import { lockVmNameOk, RESTORE_SOURCE_NAME_RE, restoreCopyName } from "./vmtags.ts";
import { status, VerbError, world } from "./plans-selftest.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;
const J = JSON.stringify;
const GiB = 2 ** 30;
// Source and copy uuids in the real shape (the ledger is keyed by uuid); names with a space, as the job allows.
const SRC = "5a0c0de0-0000-4000-8000-00000000a001", SRC_B = "5a0c0de0-0000-4000-8000-00000000b002", SRC_C = "5a0c0de0-0000-4000-8000-00000000c003";
const COPY = "c0b1e5c0-0000-4000-8000-0000000000c1", XO_U = "0a1b2c3d-0000-4000-8000-0000000000f0", GW_U = "0a1b2c3d-0000-4000-8000-0000000000e1";
const COPY_NAME = "[restore test] guest a (20261216T110500Z)";
const WED_11 = new Date(2026, 11, 16, 11, 0, 0).getTime(); // a Wednesday, 11:00 local
const PROOF = { source: "guest a", source_uuid: SRC, copy_uuid: COPY, copy_name: COPY_NAME, restore_point: "20261216T010500Z/bk-0", restore_point_at: "2026-12-16T01:05:00.000Z", restore_point_age_s: 36000,
	import_s: 420, boot_s: 65, shutdown_s: 12, checks: { vifs_zero: true, start_time_new: true, guest_metrics: true, cpu_advancing: true, clean_shutdown: true },
	screenshot: `${SRC}-p-stub000000001.png`, chain: { points: 7, newest_age_s: 36000, gaps_7d: 0 }, throughput_gib_min: 3.5 };
const FACTS: RestoreFacts = { points: 7, newest_size: 10 * GiB, disk_bytes: 20 * GiB, sr: { size: 1000 * GiB, used: 300 * GiB } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A gate input that passes; each check changes one field. */
const gateOk = (): GateInput => ({
	now: new Date(WED_11), lockHeld: null, hostBusy: null, restoreBusy: null, backupRunning: false,
	vm: { name: "guest a", uuid: SRC, tags: [], power_state: "Running" }, xoUuid: XO_U, keptCopy: null, facts: { ...FACTS, sr: { ...FACTS.sr } },
});

/** The stub job: records its arguments and parent pid, prints the contract's lines, and waits for a "go" file after
 *  `STEP imported` so a poll can see the lock gain the copy's name while it runs. The ending comes from r3-mode. */
function stubJob(dir: string): string {
	const proof = J(PROOF).replace(/'/g, "");
	return [
		`d=${dir}`,
		'print -r -- "$PPID" > $d/r3-ppid',
		'print -r -- "${(j:|:)@}" > $d/r3-args',
		'mode=$(<$d/r3-mode)',
		'print -r -- "STEP gates restore proof of $1"',
		`print -r -- "STEP imported ${COPY} in 42 s"`,
		'i=0; while [[ ! -e $d/r3-go ]] && (( i < 400 )); do sleep 0.05; i=$((i+1)); done',
		'case $mode in',
		`  ok) print -r -- 'PROOF ${proof}'; print -r -- "RESTORE_OK $1 ${COPY}"; exit 0 ;;`,
		`  wronguuid) print -r -- 'PROOF ${proof}'; print -r -- "RESTORE_OK $1 c0b1e5c0-0000-4000-8000-0000000000c9"; exit 0 ;;`,
		`  failed) print -r -- 'PROOF ${proof}'; print -r -- "RESTORE_FAILED boot no guest metrics within 600 s; copy ${COPY} kept, halted"; exit 1 ;;`,
		`  term) print -r -- "STEP stopped terminated: copy ${COPY} kept, halted"; exit 143 ;;`,
		'  dry) print -r -- "RESTORE_DRYRUN $1 newest point x: nothing was changed"; exit 0 ;;',
		'  die) kill -9 $PPID; exit 0 ;;',
		'esac',
		'exit 3',
	].join("\n");
}
const stubCleanup = (dir: string) => [`d=${dir}`, 'print -r -- "$PPID" > $d/r3-cppid', 'print -r -- "${(j:|:)@}" > $d/r3-cargs',
	'print -r -- "STEP cleanup removing $1"', 'print -r -- "RESTORE_CLEANED $1"', "exit 0"].join("\n");

export async function restoresSelftest(check: Check): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), `vmh000-restores-selftest-${process.pid}-`));
	try {
		// ---- pure: the clock rules (R6 slot, the backup window) ----
		const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m, 0);
		check("restores: 16 December 2026 is a Wednesday (the fixtures' anchor)", new Date(WED_11).getDay() === 3);
		// Ruling O (final review M7): the window widened to 00:00-03:00 local.
		check("restores: backup window 00:00-03:00 local (start inside, end outside)",
			!inBackupWindow(at(15, 23, 59)) && inBackupWindow(at(16, 0, 0)) && inBackupWindow(at(16, 0, 30)) && inBackupWindow(at(16, 2, 59)) && !inBackupWindow(at(16, 3, 0)) && !inBackupWindow(at(16, 11)));
		check("restores: the slot is Wednesday to Sunday from 11:00 local",
			!slotState(at(15, 11)).inSlot && !slotState(at(16, 10, 59)).inSlot && slotState(at(16, 11)).inSlot && slotState(at(20, 23, 59)).inSlot && !slotState(at(21, 11)).inSlot);
		check("restores: one week runs Monday to Sunday (Wednesday and Sunday share it, the next Monday does not)",
			weekKey(at(16, 11)) === weekKey(at(20, 23)) && weekKey(at(14, 0, 1)) === weekKey(at(16, 11)) && weekKey(at(21, 11)) !== weekKey(at(20, 11)) && /^\d{4}-\d{2}-\d{2}$/.test(weekKey(at(16, 11))));
		const ns = (d: Date, used: boolean, tried: boolean) => nextSlot(d, used, tried).getTime();
		check("restores: next slot (before Wednesday: this Wednesday 11:00; tried today: tomorrow 11:00; week used or Sunday tried: next Wednesday)",
			ns(at(15, 9), false, false) === at(16, 11).getTime() && ns(at(16, 10), false, false) === at(16, 11).getTime()
			&& ns(at(16, 12), false, true) === at(17, 11).getTime() && ns(at(16, 12), true, false) === at(23, 11).getTime()
			&& ns(at(20, 12), false, true) === at(23, 11).getTime() && ns(at(16, 12), false, false) === at(16, 12).getTime());

		// ---- pure: who is in the rotation (R6) ----
		{
			const vms = [
				{ name: "xo", uuid: XO_U, tags: [] }, { name: "guest a", uuid: SRC, tags: [] }, { name: "gw", uuid: GW_U, tags: ["infra"] },
				{ name: "guest b", uuid: SRC_B, tags: ["os:windows"] }, { name: "guest c", uuid: SRC_C, tags: ["restore-rotation"] },
				{ name: COPY_NAME, uuid: COPY, tags: ["restore-test", "restore-rotation"] },
				{ name: "sbx-r", uuid: "5a0c0de0-0000-4000-8000-00000000d004", tags: ["sandbox", "restore-rotation"] },
				{ name: "xo-renamed", uuid: XO_U.replace("f0", "f1"), tags: ["restore-rotation"] },
			];
			const ll = longLivedVms(vms, ["xo", "guest a", "gw", "guest b", "gone"], XO_U).map((v) => v.name);
			check("restores: long-lived = keep_running minus XO (by uuid) and infra, plus restore-rotation; never a copy or a sandbox",
				J(ll) === J(["guest a", "guest b", "guest c", "xo-renamed"]), J(ll));
			const llx = longLivedVms([{ name: "xo-2", uuid: XO_U, tags: ["restore-rotation"] }], ["xo-2"], XO_U);
			check("restores: the XO VM is excluded by uuid even when tagged restore-rotation", llx.length === 0);
		}
		// ---- pure: which VM is next (oldest proof first) ----
		{
			const now = WED_11, day = 86400_000;
			const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
			const cands = [{ name: "guest a", uuid: SRC }, { name: "guest b", uuid: SRC_B }, { name: "guest c", uuid: SRC_C }];
			const runs: Record<string, { at: string; outcome: string }[]> = {
				[SRC]: [{ at: iso(30 * day), outcome: "ok" }], [SRC_B]: [{ at: iso(20 * day), outcome: "ok" }], [SRC_C]: [{ at: iso(10 * day), outcome: "ok" }] };
			const pick = (r: typeof runs, blocked = new Set<string>()) => chooseNext(cands, (u) => r[u] ?? [], now, blocked);
			check("restores: the oldest proof is next", pick(runs)?.vm === "guest a" && /30 days/.test(String(pick(runs)?.reason)), J(pick(runs)));
			check("restores: a VM never proven comes before any proof", pick({ ...runs, [SRC_C]: [] })?.vm === "guest c" && /no restore proof yet/.test(String(pick({ ...runs, [SRC_C]: [] })?.reason)));
			// Starvation rule: a VM attempted in the last 13 days (a failure keeps its proof old) waits while others are eligible.
			const failing = { ...runs, [SRC]: [{ at: iso(30 * day), outcome: "ok" }, { at: iso(7 * day), outcome: "failed" }] };
			check("restores: a VM attempted within 13 days (its last run failed) waits while another is eligible", pick(failing)?.vm === "guest b", J(pick(failing)));
			const allRecent = { [SRC]: [{ at: iso(2 * day), outcome: "failed" }], [SRC_B]: [{ at: iso(3 * day), outcome: "failed" }], [SRC_C]: [{ at: iso(4 * day), outcome: "failed" }] };
			check("restores: when every VM was attempted recently the oldest proof still comes next (no VM is starved for ever)", pick(allRecent)?.vm === "guest a", J(pick(allRecent)));
			check("restores: a blocked VM (a kept copy, contained) is skipped", pick(runs, new Set([SRC]))?.vm === "guest b");
			check("restores: tie on proof age goes by name", chooseNext([{ name: "zz", uuid: SRC_B }, { name: "aa", uuid: SRC }], () => [], now, new Set())?.vm === "aa");
			check("restores: no candidate, no choice", chooseNext([], () => [], now, new Set()) === null);
			// Ruling P (final review I4): a VM skipped in THIS rotation week is passed over; a skip of an earlier week is not an
			// attempt (the same VM is first in line again); with every VM skipped this week, nothing is chosen.
			const wk = "2026-12-14", prev = "2026-12-07";
			const skippedA = { ...runs, [SRC]: [...runs[SRC], { at: iso(1 * day), outcome: "skipped", rotation: wk }] };
			check("restores: a VM skipped this week is passed over for the next VM", chooseNext(cands, (u) => (skippedA as any)[u] ?? [], now, new Set(), wk)?.vm === "guest b", J(chooseNext(cands, (u) => (skippedA as any)[u] ?? [], now, new Set(), wk)));
			const skippedLast = { ...runs, [SRC]: [...runs[SRC], { at: iso(8 * day), outcome: "skipped", rotation: prev }] };
			check("restores: a skip of last week is no attempt: the same VM is first again", chooseNext(cands, (u) => (skippedLast as any)[u] ?? [], now, new Set(), wk)?.vm === "guest a");
			const allSkipped = Object.fromEntries(cands.map((c) => [c.uuid, [{ at: iso(day), outcome: "skipped", rotation: wk }]]));
			check("restores: every VM skipped this week: no choice", chooseNext(cands, (u) => (allSkipped as any)[u] ?? [], now, new Set(), wk) === null);
			check("restores: skipCode maps the gate's sentences to fixed codes",
				skipCode("XO lists no backup (restore point) for this VM") === "no-backup" && skipCode("storage: the SR has 10 GiB free, a restore test needs 3x 20 GiB = 60 GiB (R7)") === "storage"
				&& skipCode("the nightly backup window (00:00-03:00 local): no restore starts then") === "backup-window" && skipCode("the operation lock is held (x)") === "lock"
				&& skipCode("an XO backup job is running") === "backup-running" && skipCode("something new") === "other");
		}
		// ---- pure: the gates (refusals with reasons the digest can show) ----
		{
			const g = (f: (x: GateInput) => void) => { const x = gateOk(); f(x); return restoreRefusal(x); };
			check("restores gate: a clean input passes", restoreRefusal(gateOk()) === null, String(restoreRefusal(gateOk())));
			const cases: [string, (x: GateInput) => void, RegExp][] = [
				["the backup window", (x) => { x.now = at(16, 1, 0); }, /00:00-03:00/],
				["the patch run (through the lock text)", (x) => { x.lockHeld = "the monthly patch run is in progress"; }, /patch run/],
				["a held lock", (x) => { x.lockHeld = "held by claude-code:1 for x"; }, /operation lock/],
				["a host cycle", (x) => { x.hostBusy = "p-abc0000001 host_maintenance executing"; }, /host cycle/],
				["a running backup", (x) => { x.backupRunning = true; }, /backup job is running/],
				["an unknown backup state", (x) => { x.backupRunning = null; }, /backup state could not be read/],
				["another restore", (x) => { x.restoreBusy = "p-abc0000002"; }, /another restore/],
				["the XO VM", (x) => { x.vm.uuid = XO_U; }, /Xen Orchestra/],
				["SITE_XO_UUID unset", (x) => { x.xoUuid = ""; }, /SITE_XO_UUID/],
				["a sandbox", (x) => { x.vm.tags = ["sandbox"]; }, /sandbox/],
				["a copy", (x) => { x.vm.tags = ["restore-test"]; }, /restore-test copy/],
				["a contained VM", (x) => { x.vm.tags = ["contained"]; }, /CONTAINED/],
				["a kept copy of the same VM", (x) => { x.keptCopy = COPY_NAME; }, /restore_cleanup/],
				["no backup", (x) => { x.facts = { ...FACTS, points: 0 }; }, /no backup/],
				["facts unreadable", (x) => { x.facts = { error: "XO did not answer" }; }, /could not be read: XO did not answer/],
				["free < 3x max(newest, disk use) (Ruling F)", (x) => { x.facts = { ...FACTS, sr: { size: 1000 * GiB, used: 950 * GiB } }; }, /3x/],
				["Ruling F uses the larger of newest point and disk use", (x) => { x.facts = { ...FACTS, newest_size: 1 * GiB, disk_bytes: 300 * GiB, sr: { size: 2000 * GiB, used: 1150 * GiB } }; }, /3x/],
				["past 80 % after the import", (x) => { x.facts = { ...FACTS, sr: { size: 1000 * GiB, used: 790 * GiB } }; }, /80 %/],
				["an SR of size 0", (x) => { x.facts = { ...FACTS, sr: { size: 0, used: 0 } }; }, /SR/],
			];
			const bad = cases.filter(([, f, re]) => !re.test(String(g(f))));
			check(`restores gate: each refusal names its reason (${cases.length} cases)`, bad.length === 0, bad.map(([n, f]) => `${n}: ${g(f)}`).join(" | "));
			check("restores gate: refusal texts are one line", cases.every(([, f]) => !/[\n\r]/.test(String(g(f)))));
		}
		// ---- pure: the job's output contract (restore-test.sh, Task 2) ----
		{
			const ok = parseProof(J(PROOF));
			check("restores: PROOF parses to the contract's fields", ok !== null && ok.copy_uuid === COPY && ok.import_s === 420 && ok.checks.clean_shutdown === true && ok.chain.points === 7 && ok.screenshot === PROOF.screenshot && ok.copy_name === COPY_NAME, J(ok));
			const odd = parseProof(J({ ...PROOF, import_s: "420", boot_s: -1, checks: { vifs_zero: "yes" }, screenshot: "../../etc/passwd", copy_name: "x\ny", chain: null, throughput_gib_min: Infinity }));
			check("restores: PROOF fields of the wrong type or shape become null (never passed on)",
				odd !== null && odd.import_s === null && odd.boot_s === null && odd.checks.vifs_zero === null && odd.screenshot === null && odd.copy_name === null && odd.chain.points === null && odd.throughput_gib_min === null, J(odd));
			check("restores: an oversize or non-JSON PROOF is refused", parseProof("x".repeat(20000)) === null && parseProof("{not json") === null && parseProof("[1]") === null);
			const e1 = parseRestoreEnd(`RESTORE_OK guest a ${COPY}`), e2 = parseRestoreEnd(`RESTORE_FAILED boot no metrics; copy ${COPY} kept, halted`);
			check("restores: last lines parse (a name with a space; a failure's step and reason; a dry run; anything else)",
				e1?.kind === "ok" && e1.name === "guest a" && e1.uuid === COPY && e2?.kind === "failed" && e2.step === "boot" && /kept, halted/.test(e2.reason)
				&& parseRestoreEnd("RESTORE_DRYRUN guest a x")?.kind === "dryrun" && parseRestoreEnd("STEP stopped x") === null && parseRestoreEnd(`RESTORE_OK guest a not-a-uuid`) === null, J([e1, e2]));
			check("restores: STEP imported gives the copy's uuid (the first such line; none before it)",
				importedUuid(`STEP gates x\nSTEP imported ${COPY} in 42 s\nSTEP imported c0b1e5c0-0000-4000-8000-0000000000c9 in 1 s\n`) === COPY && importedUuid("STEP gates x\nSTEP import restoring\n") === null
				&& importedUuid(`  STEP imported ${COPY}`) === null);
		}
		{
			const out = `noise\n${J({ [SRC]: [{ id: "a", mode: "delta", size: 5, timestamp: "2026-12-15T01:00:00.000Z" }, { id: "b", mode: "delta", size: 9, timestamp: "2026-12-16T01:00:00.000Z" }], [SRC_B]: [] })}\n`;
			const f = backupListFacts(out, SRC), none = backupListFacts(out, SRC_C);
			let threw = 0; for (const t of ["", "{bad", "[1]"]) { try { backupListFacts(t, SRC); } catch { threw++; } }
			check("restores: xo-backup.sh list gives the VM's restore points and the newest point's size; no JSON throws",
				f.points === 2 && f.newest_size === 9 && none.points === 0 && none.newest_size === null && threw === 3, J([f, none, threw]));
		}
		// ---- lock names (F18 widened for the copy's real name, Ruling E) ----
		check("restores: lock VM names accept F18's plain names and the copy's real name (spaces only inside it); nothing odd",
			lockVmNameOk("guest-a") && !lockVmNameOk("guest w 01") && lockVmNameOk(COPY_NAME) && lockVmNameOk("[restore test] guest w 01 (20261216T110500Z)") && !lockVmNameOk("[restore test] guest a") && !lockVmNameOk(" lead")
			&& !lockVmNameOk("../x") && !lockVmNameOk("a\nb") && !lockVmNameOk("x".repeat(70)) && !lockVmNameOk(7) && !lockVmNameOk("guest a "));
		{
			// Fix round 1 (review I1): one name rule. Every source name the broker accepts gives a copy name the lock can carry,
			// and the awkward names the job takes but the copy shape cannot (leading dot or space, a double space, 64 characters)
			// are refused at resolve.
			const good = ["guest-a", "guest w 01", "a", "A.b_c-d", "x".repeat(63), "g 1 2 3"];
			const awkward = [".guest", " guest", "guest ", "a  b", "x".repeat(64), "-x", "_x", "a\tb", "[x]"];
			const goodOk = good.every((n) => RESTORE_SOURCE_NAME_RE.test(n) && lockVmNameOk(restoreCopyName(n, "20261216T110500Z")));
			const awkwardOut = awkward.every((n) => !RESTORE_SOURCE_NAME_RE.test(n));
			check("restores: one name rule: every accepted source name gives a lockable copy name; awkward names are refused",
				goodOk && awkwardOut, J({ bad: good.filter((n) => !lockVmNameOk(restoreCopyName(n, "20261216T110500Z"))), slipped: awkward.filter((n) => RESTORE_SOURCE_NAME_RE.test(n)) }));
		}
		check("restores: RESTORE_POLICY is auto only when exactly 'auto'",
			restorePolicy({ RESTORE_POLICY: "auto" }) === "auto" && restorePolicy({}) === "owner" && restorePolicy({ RESTORE_POLICY: "AUTO" }) === "owner" && restorePolicy({ RESTORE_POLICY: "auto " }) === "owner");

		// ---- the ledger ----
		{
			const sd = join(root, "ledger");
			const L = createRestoreLedger(sd);
			L.append(SRC, { v: 1, at: "2026-12-09T11:30:00.000Z", plan: "p-ledger0000001", source: "guest a", source_uuid: SRC, outcome: "ok", step: null, reason: null, copy_uuid: COPY, copy_name: COPY_NAME, approval: "owner", rotation: null, proof: PROOF as any });
			L.append(SRC, { v: 1, at: "2026-12-16T11:30:00.000Z", plan: "p-ledger0000002", source: "guest a", source_uuid: SRC, outcome: "failed", step: "boot", reason: "x", copy_uuid: COPY, copy_name: COPY_NAME, approval: "policy", rotation: "2026-12-14", proof: null });
			L.append(SRC, { v: 1, at: "2026-12-16T11:31:00.000Z", plan: "p-ledger0000002", source: "guest a", source_uuid: SRC, outcome: "failed", step: "boot", reason: "again", copy_uuid: COPY, copy_name: COPY_NAME, approval: "policy", rotation: "2026-12-14", proof: null });
			const rs = L.read(SRC);
			const f = join(sd, "restores", `${SRC}.jsonl`);
			check("restores ledger: one line per run in restores/<uuid>.jsonl (mode 600, folder 700); a plan appended twice reads once (the last)",
				rs.length === 2 && rs[1].reason === "again" && (statSync(f).mode & 0o777) === 0o600 && (statSync(join(sd, "restores")).mode & 0o777) === 0o700, J(rs.map((r) => r.plan)));
			check("restores ledger: the copy a run kept is found by its uuid (restore_cleanup's R2 'recorded uuid')", L.copyRecord(COPY)?.source_uuid === SRC && L.copyRecord("c0b1e5c0-0000-4000-8000-0000000000c9") === null);
			let threw = false; try { L.append("../etc", rs[0]); } catch { threw = true; }
			check("restores ledger: a source that is not a uuid is refused", threw && L.read("../etc").length === 0);
			writeFileSync(f, readFileSync(f, "utf8") + "{torn line\n");
			check("restores ledger: a torn line is skipped, the rest still reads", L.read(SRC).length === 2);
		}

		// ---- the verbs through the plan store (world(): scratch plans, stub jobs, in-memory lock) ----
		let policy: "auto" | "owner" = "owner";
		let facts: RestoreFacts | Error = { ...FACTS };
		const sent: string[] = [];
		const stamps: Record<string, string> = {};
		let vmDrops = 0;
		const mk = (name: string, extra: Record<string, unknown> = {}) => {
			const x = world(root, name, { deps: {
				now: () => WED_11, xoUuid: XO_U, restorePolicy: () => policy, restoreCopyStamp: async (u: string) => stamps[u] ?? null,
				restoreFacts: async () => { if (facts instanceof Error) throw facts; return facts; },
				backupRunning: async () => false,
				// XO's list read live (no world() cache), so the scan's targeted drop (invalidateVms) is all it needs; the
				// broker-wide invalidate() stays counted in w.invalidations.
				vms: async () => structuredClone(x.w.src),
				vmByName: async (n: string) => { const v = x.w.src.find((y: any) => y.name === n); if (!v) throw new VerbError(404, `no VM called ${n}`); return structuredClone(v); },
				invalidateVms: () => { vmDrops++; },
				lockAddVms: (h: string, v: string[]) => { const l = x.w.lock; if (l?.holder !== h) return false; l.opts = { ...(l.opts ?? {}), vms: [...(l.opts?.vms ?? []), ...v] }; return true; },
				push: async (_p: number, _t: string, text: string) => { sent.push(text); },
				...extra,
			} });
			x.w.src.push({ name: "guest a", uuid: SRC, power_state: "Running", ip: "192.0.2.30", tags: [], distro: "rocky" },
				{ name: "guest b", uuid: SRC_B, power_state: "Running", ip: "192.0.2.31", tags: ["os:windows"], distro: null });
			x.w.src.find((v: any) => v.name === "xo").uuid = XO_U;
			writeFileSync(join(x.w.dir, "scripts", "restore-test.sh"), stubJob(x.w.dir));
			writeFileSync(join(x.w.dir, "scripts", "restore-cleanup.sh"), stubCleanup(x.w.dir));
			return x;
		};
		const mode = (x: ReturnType<typeof mk>, m: string) => { writeFileSync(join(x.w.dir, "r3-mode"), m); rmSync(join(x.w.dir, "r3-go"), { force: true }); };
		const go = (x: ReturnType<typeof mk>) => writeFileSync(join(x.w.dir, "r3-go"), "");
		{
			const x = mk("rv-resolve");
			// Every VM these checks need is listed up front.
			x.w.src.push({ name: "sbx-r", uuid: "5a0c0de0-0000-4000-8000-00000000d004", power_state: "Running", ip: null, tags: ["sandbox", "owner:alpha"] },
				{ name: "[restore test] guest z (20261216T110500Z)", uuid: COPY, power_state: "Halted", ip: null, tags: ["restore-test"] },
				{ name: "held", uuid: "5a0c0de0-0000-4000-8000-00000000d005", power_state: "Paused", ip: null, tags: ["contained"] },
				{ name: "odd*name", uuid: "5a0c0de0-0000-4000-8000-00000000d006", power_state: "Running", ip: null, tags: [] });
			x.w.src.push({ name: "xo-2", uuid: XO_U, power_state: "Running", ip: null, tags: [] });
			const st = (args: unknown, verb = "restore_test") => status(() => x.pp.create({ verb, args, key: `k-${Math.random()}` }));
			const p = await x.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: "rt-1" });
			check("restore_test: an owner card (pending), source by name and uuid, push 'Touch ID needed: …' with no VM name",
				p.status === "pending" && (p.resolved as any).vm === "guest a" && (p.resolved as any).uuid === SRC && !("rotation" in (p.resolved as any))
				&& sent.at(-1) === "Touch ID needed: prove a VM's backup restores" && !/guest/.test(sent.join("|")), `${p.status} ${J(p.resolved)} ${sent.at(-1)}`);
			check("restore_test: the card names what happens (no network, copy destroyed only if proven)", /RESTORE TEST/.test(p.summary) && /no network/.test(p.summary) && /guest a/.test(p.summary), p.summary);
			const res = await Promise.all([st({ vm: "xo" }), st({ vm: "sbx-r" }), st({ vm: "[restore test] guest z (20261216T110500Z)" }), st({ vm: "held" }), st({ vm: "odd*name" }), st({ vm: "guest a", extra: 1 }), st({}), st({ vm: "nobody" })]);
			check("restore_test: refused for xo, a sandbox, a copy (its name is no source name), a contained VM, a name the job cannot take, extra arguments, no VM, an unknown VM",
				J(res) === J(["403", "403", "400", "409", "400", "400", "400", "404"]), J(res));
			const xo2 = await st({ vm: "xo-2" });
			check("restore_test: the XO VM is refused by uuid too (SITE_XO_UUID)", xo2 === "403", xo2);
			const awk = await x.pp.create({ verb: "restore_test", args: { vm: "a  b" }, key: "rt-awk" }).catch((e) => e);
			check("restore_test: a source name outside the shared rule is refused at resolve with the reason (400)", awk?.status === 400 && /single spaces/.test(String(awk?.message)), String(awk?.message));
			facts = { ...FACTS, points: 0 };
			const noB = await status(() => x.pp.create({ verb: "restore_test", args: { vm: "guest b" }, key: "rt-nob" }));
			facts = new Error("XO did not answer");
			const noF = await status(() => x.pp.create({ verb: "restore_test", args: { vm: "guest b" }, key: "rt-nof" }));
			facts = { ...FACTS };
			check("restore_test: no backup, or facts that cannot be read, refuse the proposal (409)", noB === "409" && noF === "409", `${noB} ${noF}`);
			const noDep = world(root, "rv-nodep", { deps: { now: () => WED_11, xoUuid: XO_U } });
			noDep.w.src.push({ name: "guest a", uuid: SRC, power_state: "Running", ip: null, tags: [] });
			check("restore_test: a broker without the facts reader refuses (fail closed)", await status(() => noDep.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: "nd" })) === "501");
			policy = "auto";
			const viaHttp = await x.pp.create({ verb: "restore_test", args: { vm: "guest b" }, key: "rt-auto-http" });
			check("restore_test: with RESTORE_POLICY=auto a caller's plan still waits for the owner (only the rotation's own plan is policy-approved)", viaHttp.status === "pending", viaHttp.status);
			policy = "owner";
			check("restore_test: the rotation's key prefix is reserved", await status(() => x.pp.create({ verb: "restore_test", args: { vm: "guest b" }, key: `${ROTATION_KEY_PREFIX}2026-12-14` })) === "400");
		}
		{
			// The run itself: lock, parent pid, the copy's real name added to the lock mid-run, success only on the exact last line.
			const x = mk("rv-run");
			mode(x, "ok");
			const p = await x.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: "rt-run" });
			await x.pp.approve(p.id, x.signFor(p.id));
			const e = await x.pp.execute(p.id);
			for (let i = 0; i < 100 && !existsSync(join(x.w.dir, "r3-ppid")); i++) await sleep(50);
			const ppid = Number(readFileSync(join(x.w.dir, "r3-ppid"), "utf8").trim());
			check("restore_test: the job starts under the lock: holder exactly broker-plan:<id>, the source named, the script's parent = the lock's pid (Task 2's live guard)",
				e.status === "executing" && x.w.lock?.holder === `broker-plan:${p.id}` && J(x.w.lock?.opts?.vms) === J(["guest a"]) && ppid === x.w.lock?.pid && ppid !== process.pid, `${e.status} ${J(x.w.lock)} ppid ${ppid}`);
			check("restore_test: the job's arguments are <source name> <source uuid> <plan id>", readFileSync(join(x.w.dir, "r3-args"), "utf8").trim() === `guest a|${SRC}|${p.id}`);
			const inv0 = x.w.invalidations, drops0 = vmDrops;
			await x.pp.poll(); // STEP imported seen, the copy not yet in XO's list: nothing added yet
			const before = J(x.w.lock?.opts?.vms);
			x.w.src.push({ name: COPY_NAME, uuid: COPY, power_state: "Halted", ip: null, tags: ["restore-test", "no-auto-patch", "maintenance"] });
			await x.pp.poll();
			check("restore_test: the copy scan drops only the VM-list cache entry, never the whole broker cache (review I1)",
				x.w.invalidations === inv0 && vmDrops > drops0, `invalidate ${inv0}->${x.w.invalidations}, vm drops ${drops0}->${vmDrops}`);
			check("restore_test: once the copy is in XO's list its REAL name joins the lock (Ruling E)", before === J(["guest a"]) && J(x.w.lock?.opts?.vms) === J(["guest a", COPY_NAME]), `${before} -> ${J(x.w.lock?.opts?.vms)}`);
			go(x);
			const done = await x.waitJob(p.id);
			const L = createRestoreLedger(x.w.dir).read(SRC);
			check("restore_test: RESTORE_OK <source> <recorded copy uuid> settles done, the lock released", done.status === "done" && !x.w.lock, `${done.status} ${J(done.result)}`);
			check("restore_test: the ledger gains one entry: outcome ok, the proof, RPO and RTO (import + boot), approval owner",
				L.length === 1 && L[0].outcome === "ok" && L[0].plan === p.id && L[0].proof?.import_s === 420 && L[0].approval === "owner" && L[0].copy_uuid === COPY && L[0].copy_name === COPY_NAME, J(L));
		}
		for (const [m, want, outcome, extra] of [["wronguuid", "failed", "failed", "a copy uuid other than the recorded one"], ["dry", "failed", "failed", "a dry run's line"],
			["failed", "failed", "failed", "RESTORE_FAILED"], ["term", "interrupted", "interrupted", "exit 143 with no final line"]] as const) {
			const x = mk(`rv-${m}`);
			mode(x, m); go(x);
			const p = await x.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: `rt-${m}` });
			await x.pp.approve(p.id, x.signFor(p.id));
			await x.pp.execute(p.id);
			const r = await x.waitJob(p.id);
			const L = createRestoreLedger(x.w.dir).read(SRC);
			check(`restore_test: ${extra} settles ${want}; the ledger says ${outcome} and keeps the copy's uuid`,
				r.status === want && L.length === 1 && L[0].outcome === outcome && L[0].copy_uuid === COPY && !x.w.lock
				&& (m !== "failed" || (L[0].step === "boot" && /kept, halted/.test(String(L[0].reason)))), `${r.status} ${J(L)}`);
		}
		{
			// A refusal inside the lock (the run started in the backup window) denies the plan; nothing starts.
			let clock = WED_11;
			const x = mk("rv-inlock", { now: () => clock });
			mode(x, "ok"); go(x);
			clock = new Date(2026, 11, 17, 1, 0).getTime(); // Thursday 01:00
			const q = await x.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: "rt-inlock-2" }).catch((e) => e);
			check("restore_test: the backup window refuses a proposal (409 with the window named)", q?.status === 409 && /00:00-03:00/.test(String(q?.message)), String(q?.message));
			clock = WED_11;
			const p2 = await x.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: "rt-inlock-3" });
			await x.pp.approve(p2.id, x.signFor(p2.id));
			facts = { ...FACTS, sr: { size: 1000 * GiB, used: 990 * GiB } };
			const r = await status(() => x.pp.execute(p2.id));
			facts = { ...FACTS };
			const after = x.pp.get(p2.id);
			check("restore_test: storage that no longer fits at execute: refused inside the lock, denied, lock released, no job",
				r === "409" && after.status === "denied" && /refused at run time/.test(String(after.decision?.reason)) && !x.w.lock && !existsSync(join(x.w.dir, "r3-ppid")), `${r} ${after.status} ${after.decision?.reason}`);
			// The backup window reached between approval (23:50) and execute (00:01): refused inside the lock.
			clock = new Date(2026, 11, 16, 23, 50).getTime();
			const p3 = await x.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: "rt-inlock-4" });
			await x.pp.approve(p3.id, x.signFor(p3.id));
			clock = new Date(2026, 11, 17, 0, 1).getTime();
			const r3 = await status(() => x.pp.execute(p3.id));
			const a3 = x.pp.get(p3.id);
			check("restore_test: the backup window reached at execute: refused inside the lock, denied, lock released, no job",
				r3 === "409" && a3.status === "denied" && /00:00-03:00/.test(String(a3.decision?.reason)) && !x.w.lock && !existsSync(join(x.w.dir, "r3-ppid")), `${r3} ${a3.status} ${a3.decision?.reason}`);
			// A lock held by someone else at execute: 423, the plan stays approved, nothing starts.
			clock = WED_11;
			const p4 = await x.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: "rt-inlock-5" });
			await x.pp.approve(p4.id, x.signFor(p4.id));
			x.w.lock = { holder: "claude-code:1", pid: process.pid };
			const r4 = await status(() => x.pp.execute(p4.id));
			check("restore_test: a lock held by another at execute: 423, the plan stays approved, no job", r4 === "423" && x.pp.get(p4.id).status === "approved" && !existsSync(join(x.w.dir, "r3-ppid")), `${r4} ${x.pp.get(p4.id).status}`);
			x.w.lock = undefined;
		}
		{
			// A job whose wrapper dies with no exit code (the Mac restarted): interrupted, the lock released, the ledger keeps the copy.
			const x = mk("rv-die");
			mode(x, "die"); go(x);
			const p = await x.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: "rt-die" });
			await x.pp.approve(p.id, x.signFor(p.id));
			await x.pp.execute(p.id);
			for (let i = 0; i < 100 && existsSync(join(x.w.dir, "r3-ppid")) === false; i++) await sleep(50);
			let r = x.pp.get(p.id);
			for (let i = 0; i < 100 && r.status === "executing"; i++) { await sleep(50); await x.pp.poll(); r = x.pp.get(p.id); }
			const L = createRestoreLedger(x.w.dir).read(SRC);
			check("restore_test: a job that died with no exit code settles interrupted, lock released, ledger interrupted with the copy",
				r.status === "interrupted" && !x.w.lock && L.length === 1 && L[0].outcome === "interrupted" && L[0].copy_uuid === COPY, `${r.status} ${J(L)}`);
		}
		{
			// RESTORE_OFF=1: both verbs refuse with "restores off"; the rotation proposes nothing.
			const x = mk("rv-off", { restoresOff: true });
			const a = await x.pp.create({ verb: "restore_test", args: { vm: "guest a" }, key: "off-1" }).catch((e) => e);
			const b = await x.pp.create({ verb: "restore_cleanup", args: { uuid: COPY }, key: "off-2" }).catch((e) => e);
			check("RESTORE_OFF=1: restore_test and restore_cleanup refuse with 'restores off' (503)", a?.status === 503 && b?.status === 503 && /restores off/.test(String(a?.message)) && /restores off/.test(String(b?.message)), `${a?.message} | ${b?.message}`);
		}
		{
			// Policy: the rotation's own plan is approved by policy only with RESTORE_POLICY=auto; switched off before it runs, it goes back to the owner.
			const x = mk("rv-policy");
			mode(x, "ok"); go(x);
			policy = "owner";
			const a = await x.pp.createRotation("guest a", "2026-12-14", 1);
			check("rotation plan: owner policy gives an owner card carrying rotation <week> and the console key", a.status === "pending" && (a.resolved as any).rotation === "2026-12-14" && a.key === `${ROTATION_KEY_PREFIX}2026-12-14`, `${a.status} ${a.key}`);
			policy = "auto";
			const b = await x.pp.createRotation("guest b", "2026-12-14", 2);
			check("rotation plan: RESTORE_POLICY=auto approves the rotation's own plan by policy", b.status === "approved" && b.decision?.via === "policy" && /RESTORE_POLICY=auto/.test(String(b.decision?.by)), `${b.status} ${J(b.decision)}`);
			policy = "owner";
			const c = await x.pp.execute(b.id);
			check("rotation plan: a policy approval whose switch was turned off before it ran goes back to the owner (pending, nothing started)", c.status === "pending" && !x.w.lock && !c.decision, `${c.status}`);
			// A policy-approved restore_test without the rotation mark (an edited file) is never run.
			x.edit(b.id, (j) => { j.status = "approved"; j.decision = { kind: "approved", at: new Date(WED_11).toISOString(), by: "policy", via: "policy" }; delete j.resolved.rotation; });
			const pd = await import("./plans.ts");
			x.edit(b.id, (j) => { j.approved_digest = pd.planDigest(j); });
			policy = "auto";
			const d2 = await status(() => x.pp.execute(b.id));
			policy = "owner";
			check("rotation plan: a policy approval on a plan that is not the rotation's is refused (409, denied)", d2 === "409" && x.pp.get(b.id).status === "denied", `${d2} ${x.pp.get(b.id).status}`);
		}
		{
			// restore_cleanup: only a copy the ledger recorded; the source from the ledger, never the caller; passkey only.
			const x = mk("rv-cleanup");
			const L = createRestoreLedger(x.w.dir);
			x.w.src.push({ name: COPY_NAME, uuid: COPY, power_state: "Paused", ip: null, tags: ["restore-test", "contained", "maintenance"] },
				{ name: "[restore test] guest b (20261216T110500Z)", uuid: "c0b1e5c0-0000-4000-8000-0000000000c7", power_state: "Halted", ip: null, tags: ["restore-test"] });
			x.w.src.push({ name: "[restore test] guest a (20261216T120000Z)", uuid: "c0b1e5c0-0000-4000-8000-0000000000c8", power_state: "Running", ip: null, tags: ["restore-test"] });
			const un = await status(() => x.pp.create({ verb: "restore_cleanup", args: { uuid: "c0b1e5c0-0000-4000-8000-0000000000c7" }, key: "rc-un" }));
			check("restore_cleanup: a copy the ledger never recorded is refused (R2: recorded uuid)", un === "409", un);
			L.append(SRC, { v: 1, at: "2026-12-16T11:30:00.000Z", plan: "p-ledger0000003", source: "guest a", source_uuid: SRC, outcome: "failed", step: "shutdown", reason: "x", copy_uuid: COPY, copy_name: COPY_NAME, approval: "owner", rotation: null, proof: null });
			const bad = await Promise.all([status(() => x.pp.create({ verb: "restore_cleanup", args: { uuid: "not-a-uuid" }, key: "rc-b1" })),
				status(() => x.pp.create({ verb: "restore_cleanup", args: { uuid: SRC }, key: "rc-b2" })), status(() => x.pp.create({ verb: "restore_cleanup", args: { uuid: COPY, source: SRC_B }, key: "rc-b3" }))]);
			check("restore_cleanup: a bad uuid, a VM that is not a copy, extra arguments are refused", J(bad) === J(["400", "409", "400"]), J(bad));
			const ns = await x.pp.create({ verb: "restore_cleanup", args: { uuid: COPY }, key: "rc-ns" }).catch((e) => e);
			check("restore_cleanup: a copy without the restore-test-plan stamp is refused (409) and the refusal names both ways out",
				ns?.status === 409 && /no other-config restore-test-plan stamp/.test(String(ns?.message)) && /re-run the isolation/.test(String(ns?.message)) && /by hand, with the owner's OK/.test(String(ns?.message)), String(ns?.message));
			stamps[COPY] = "p-ledger0000099";
			const wrong = await status(() => x.pp.create({ verb: "restore_cleanup", args: { uuid: COPY }, key: "rc-ws" }));
			check("restore_cleanup: a stamp naming another plan than the run that recorded the copy is refused", wrong === "409", wrong);
			stamps[COPY] = "p-ledger0000003";
			L.append(SRC, { v: 1, at: "2026-12-16T12:30:00.000Z", plan: "p-ledger0000004", source: "guest a", source_uuid: SRC, outcome: "failed", step: "shutdown", reason: "x", copy_uuid: "c0b1e5c0-0000-4000-8000-0000000000c8", copy_name: null, approval: "owner", rotation: null, proof: null });
			stamps["c0b1e5c0-0000-4000-8000-0000000000c8"] = "p-ledger0000004";
			const run = await x.pp.create({ verb: "restore_cleanup", args: { uuid: "c0b1e5c0-0000-4000-8000-0000000000c8" }, key: "rc-run" }).catch((e) => e);
			check("restore_cleanup: a Running copy is refused at proposal (shut it down cleanly first)", run?.status === 409 && /shut it down cleanly/.test(String(run?.message)), String(run?.message));
			const p = await x.pp.create({ verb: "restore_cleanup", args: { uuid: COPY }, key: "rc-1" });
			const r = p.resolved as any;
			check("restore_cleanup: an owner card on the SOURCE (activity log), copy uuid and name recorded, paused and CONTAINED said on the card",
				p.status === "pending" && r.vm === "guest a" && r.uuid === SRC && r.copy_uuid === COPY && r.copy_name === COPY_NAME && /CONTAINED/.test(p.summary) && /Paused/.test(p.summary), `${J(r)} ${p.summary}`);
			x.edit(p.id, (j) => { j.status = "approved"; j.decision = { kind: "approved", at: new Date(WED_11).toISOString(), by: "policy", via: "policy" }; });
			const pd = await import("./plans.ts");
			x.edit(p.id, (j) => { j.approved_digest = pd.planDigest(j); });
			const pol = await status(() => x.pp.execute(p.id));
			check("restore_cleanup: anything but the owner's passkey is refused at execute (denied, nothing started)", pol === "409" && x.pp.get(p.id).status === "denied" && !existsSync(join(x.w.dir, "r3-cppid")), pol);
			const p2 = await x.pp.create({ verb: "restore_cleanup", args: { uuid: COPY }, key: "rc-2" });
			await x.pp.approve(p2.id, x.signFor(p2.id));
			const e = await x.pp.execute(p2.id);
			const vmsLocked = J(x.w.lock?.opts?.vms);
			const done = await x.waitJob(p2.id);
			check("restore_cleanup: runs restore-cleanup.sh <copy uuid> <source uuid> <stamp plan id> <plan id> under a lock naming the copy and the source; RESTORE_CLEANED <copy> is done",
				e.status === "executing" && vmsLocked === J([COPY_NAME, "guest a"]) && readFileSync(join(x.w.dir, "r3-cargs"), "utf8").trim() === `${COPY}|${SRC}|p-ledger0000003|${p2.id}` && done.status === "done"
				&& (p2.resolved as any).stamp === "p-ledger0000003",
				`${e.status} ${vmsLocked} ${done.status} ${J(done.result)}`);
		}
		{
			// The rotation (R6): Wednesday 11:00, oldest proof first, one card per week, a skipped day retried the next.
			let clock = new Date(2026, 11, 15, 11, 0).getTime(); // Tuesday
			const x = mk("rv-rot", { now: () => clock });
			mode(x, "ok"); go(x);
			policy = "owner";
			const notes: string[] = [];
			const R = createRestores({ stateDir: x.w.dir, now: () => clock, vms: async () => x.w.src, keepRunning: () => ["xo", "guest a", "guest b"], xoUuid: XO_U,
				policy: () => policy, plans: x.pp as any, note: (t: string) => notes.push(t) });
			const L = createRestoreLedger(x.w.dir);
			L.append(SRC_B, { v: 1, at: "2026-11-20T11:30:00.000Z", plan: "p-ledger0000009", source: "guest b", source_uuid: SRC_B, outcome: "ok", step: null, reason: null, copy_uuid: null, copy_name: null, approval: "owner", rotation: null, proof: PROOF as any });
			const rotPlans = () => x.pp.restorePlans().filter((p: any) => (p.resolved as any).rotation);
			await R.tick();
			check("rotation: nothing on a Tuesday", rotPlans().length === 0);
			clock = new Date(2026, 11, 16, 10, 59).getTime(); await R.tick();
			check("rotation: nothing before 11:00 on Wednesday", rotPlans().length === 0);
			x.w.lock = { holder: "claude-code:7", pid: process.pid };
			clock = new Date(2026, 11, 13, 11, 0).getTime() - 7 * 86400_000 + 3 * 86400_000; // the Wednesday before (9 December)
			await R.tick();
			const vHeld = await R.view();
			x.w.lock = undefined;
			check("rotation: a held lock at the slot is that day's skip, with the lock named (no card)", rotPlans().length === 0 && /operation lock/.test(String(vHeld.next.reason)), J(vHeld.next));
			facts = { ...FACTS, sr: { size: 1000 * GiB, used: 990 * GiB } };
			clock = WED_11; await R.tick();
			const v1 = await R.view();
			check("rotation: a gate refusal at the slot is a skip with its reason (no card); next try tomorrow 11:00",
				rotPlans().length === 0 && /3x/.test(String(v1.next.reason)) && v1.next.due_at === new Date(2026, 11, 17, 11, 0).toISOString(), J(v1.next));
			check("rotation view: a skipped day is state skipped (no plan)", v1.next.state === "skipped" && v1.next.plan === null && v1.next.plan_status === null, J(v1.next));
			facts = { ...FACTS };
			clock = WED_11 + 3600_000; await R.tick();
			check("rotation: one try per day (a fixed problem waits for tomorrow's 11:00)", rotPlans().length === 0);
			clock = new Date(2026, 11, 17, 11, 0).getTime(); await R.tick();
			const rp = rotPlans();
			// Ruling P: Wednesday's storage refusal skipped guest a for this week, so Thursday's slot goes to the next VM.
			check("rotation: Thursday's retry proposes ONE owner card for the NEXT VM (guest a was skipped this week), push sent", rp.length === 1 && (rp[0].resolved as any).vm === "guest b" && rp[0].status === "pending", J(rp.map((p: any) => [p.resolved.vm, p.status])));
			const skA = createRestoreLedger(x.w.dir).read(SRC).filter((e) => e.outcome === "skipped" && e.rotation === "2026-12-14");
			check("rotation: the refusal at proposal is a ledger skip of guest a for the week, code storage", skA.length === 1 && skA[0].skip === "storage" && skA[0].rotation === "2026-12-14" && skA[0].plan === "skip-2026-12-14", J(skA));
			const vSk = await R.view();
			const vSkA = vSk.vms.find((v: any) => v.uuid === SRC);
			check("rotation view: the skipped VM shows skip {code storage}, and the skip is not a run", vSkA?.skip?.code === "storage" && vSkA?.last_run === null && vSkA?.runs.length === 0, J(vSkA));
			clock += 86400_000; await R.tick();
			check("rotation: a card in hand: no second card the next day", rotPlans().length === 1);
			const v2 = await R.view();
			check("rotation view: next names the card waiting for Touch ID", /Touch ID/.test(String(v2.next.reason)) && v2.next.vm === "guest b", J(v2.next));
			// Task 4 review M1: the next test's state as structured fields (the sentence stays for display).
			check("rotation view: next carries state card, the plan id and its status as fields", v2.next.state === "card" && v2.next.plan === rp[0].id && v2.next.plan_status === "pending", J(v2.next));
			await x.pp.deny(rp[0].id, "not this week");
			clock += 86400_000; await R.tick();
			const skB = createRestoreLedger(x.w.dir).read(SRC_B).filter((e) => e.outcome === "skipped");
			check("rotation: the owner's denial is a ledger skip of guest b for the week (code denied, the plan's id)", skB.length === 1 && skB[0].skip === "denied" && skB[0].plan === rp[0].id, J(skB));
			const v2b = await R.view();
			check("rotation: every VM refused this week: no new card, the day's skip says so (tries next week)",
				rotPlans().length === 1 && v2b.next.state === "skipped" && /every long-lived VM was refused/.test(String(v2b.next.reason)) && v2b.next.due_at === new Date(2026, 11, 23, 11, 0).toISOString(), J(v2b.next));
			clock = new Date(2026, 11, 23, 11, 0).getTime(); policy = "auto"; await R.tick();
			const rp2 = rotPlans().filter((p: any) => p.resolved.rotation !== rp[0].resolved.rotation);
			check("rotation: next week under RESTORE_POLICY=auto the plan is approved by policy and started by the broker", rp2.length === 1 && ["executing", "done"].includes(rp2[0].status), J(rp2.map((p: any) => p.status)));
			const fin = await x.waitJob(rp2[0].id);
			// The job's ledger line is stamped with the wall clock and the rotation's skips with this test's clock: read runs only.
			const runsOnly = (u: string) => createRestoreLedger(x.w.dir).read(u).filter((e) => e.outcome !== "skipped");
			policy = "owner";
			const v3 = await R.view();
			const ga = v3.vms.find((v: any) => v.vm === "guest a");
			check("rotation: the policy run settles done and lands in the ledger with approval policy and its rotation week",
				fin.status === "done" && runsOnly(SRC).at(-1)?.approval === "policy" && runsOnly(SRC).at(-1)?.rotation === rp2[0].resolved.rotation, fin.status);
			check("/v1/restores view: policy, next {vm, due_at, reason}, vms [{vm, uuid, last_ok_at, last_run, rpo_s, rto_s, age_days}], leftovers",
				v3.policy === "owner" && typeof v3.next.due_at === "string" && ga && ga.uuid === SRC && typeof ga.last_ok_at === "string" && ga.last_run?.outcome === "ok"
				&& ga.last_run?.plan === rp2[0].id && ga.rpo_s === 36000 && ga.rto_s === 485 && Number.isInteger(ga.age_days) && Array.isArray(v3.leftovers) && v3.vms.length === 2
				&& !v3.vms.some((v: any) => v.vm === "xo"), J(v3));
			x.w.src.push({ name: COPY_NAME, uuid: COPY, power_state: "Halted", ip: null, tags: ["restore-test"] });
			await R.tick();
			const v4 = await R.view();
			check("/v1/restores view: a copy in XO's list that no run is working on is a leftover {uuid, name, since}",
				v4.leftovers.length === 1 && v4.leftovers[0].uuid === COPY && v4.leftovers[0].name === COPY_NAME && typeof v4.leftovers[0].since === "string", J(v4.leftovers));
			check("rotation: a VM with a kept copy is not chosen next", v4.next.vm === "guest b", J(v4.next));
			check("rotation view: a VM to prove at the next slot is state scheduled", v4.next.state === "scheduled" && v4.next.plan === null, J(v4.next));
		}
		// ---- Task 4 review I2 (ruling M): the boot screenshot for GET /v1/restores/<uuid>/screenshot ----
		{
			const sd = join(root, "shots"), rdir = join(sd, "restores");
			const L = createRestoreLedger(sd);
			const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest of a png")]);
			const entry = (at: string, plan: string, shot: string | null) => ({ v: 1, at, plan, source: "guest a", source_uuid: SRC, outcome: "ok", step: null, reason: null, copy_uuid: null, copy_name: null,
				approval: "owner", rotation: null, proof: shot === null ? null : { ...PROOF, screenshot: shot } } as any);
			check("screenshot: none when the VM has no ledger", readRestoreScreenshot(sd, SRC) === null);
			mkdirSync(rdir, { recursive: true });
			const n1 = `${SRC}-p-aaaaaaaaaa01.png`, n2 = `${SRC}-p-aaaaaaaaaa02.png`;
			L.append(SRC, entry("2026-12-09T11:20:00.000Z", "p-aaaaaaaaaa01", n1));
			L.append(SRC, entry("2026-12-16T11:20:00.000Z", "p-aaaaaaaaaa02", n2));
			L.append(SRC, entry("2026-12-17T11:20:00.000Z", "p-aaaaaaaaaa03", null));
			writeFileSync(join(rdir, n1), PNG);
			check("screenshot: the newest run's file missing: the newest run that has one is served", readRestoreScreenshot(sd, SRC)?.plan === "p-aaaaaaaaaa01");
			writeFileSync(join(rdir, n2), PNG);
			const got = readRestoreScreenshot(sd, SRC);
			check("screenshot: the newest PNG for that VM, with its run's time and plan", got?.plan === "p-aaaaaaaaaa02" && got.at === "2026-12-16T11:20:00.000Z" && got.data.equals(PNG), J(got && { plan: got.plan, at: got.at }));
			writeFileSync(join(rdir, n2), Buffer.from("not a png at all"));
			check("screenshot: a file that is not a PNG is not served (falls back to the older one)", readRestoreScreenshot(sd, SRC)?.plan === "p-aaaaaaaaaa01");
			writeFileSync(join(rdir, n2), Buffer.concat([PNG, Buffer.alloc(SCREENSHOT_MAX)]));
			check("screenshot: a file over the size cap is not served", readRestoreScreenshot(sd, SRC)?.plan === "p-aaaaaaaaaa01");
			rmSync(join(rdir, n2)); symlinkSync(join(rdir, n1), join(rdir, n2));
			check("screenshot: a symbolic link is not followed", readRestoreScreenshot(sd, SRC)?.plan === "p-aaaaaaaaaa01");
			L.append(SRC_B, entry("2026-12-18T11:20:00.000Z", "p-aaaaaaaaaa04", `${SRC}-p-aaaaaaaaaa01.png`));
			check("screenshot: a ledger row naming another VM's file is not served", readRestoreScreenshot(sd, SRC_B) === null);
			check("screenshot: a uuid of the wrong shape reads nothing", readRestoreScreenshot(sd, "../x") === null && readRestoreScreenshot(sd, SRC.toUpperCase()) === null);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
