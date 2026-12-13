// maintenance.ts: pure helpers for host maintenance cycles (roadmap 2.1, plan task 5). The verbs `host_maintenance`
// (reboot or power off the host with every guest shut down and brought back) and `host_guests_up` (start the guests a
// held cycle left down) are wired into plans.ts and broker.ts by later tasks; this module holds what they share and
// can be tested without a host:
//   - the reader of a cycle's state file, written ONLY by scripts/lib/cycle-state.py (JSON Lines; line 1 is the
//     `recorded` record, then step lines and run lines). The reader accepts exactly the writer's keys and step names
//     and nothing else: a file it cannot vouch for is "invalid", and the broker then does not resume from it;
//   - the resume decision after a Mac restart, for both jobs (maintenance and firmware);
//   - the two gates (host_maintenance: the spec's refusals; host_guests_up: lock, A1/A2, host reachable, eligibility);
//   - the plan card texts and the reason cleaner.
// No imports from plans.ts (plans.ts imports this module: no cycle). Nothing here touches the network, XO or the host;
// the only side effect is reading one state file.
import { closeSync, constants as FS, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** Step names in cycle order (firmware writes `flashed`; maintenance writes `host_off` or `host_rebooting`). */
export const MAINT_STEPS: readonly string[] = Object.freeze(["recorded", "guests_down", "flashed", "host_off", "host_rebooting", "host_back", "guests_up", "checks_ok"]);
/** Final states: a cycle whose last step is one of these is over and is never resumed. */
export const MAINT_FINAL: readonly string[] = Object.freeze(["done", "failed", "stopped", "held_unhealthy"]);
/** Push title, cap per plan (ruling 13: also for host_guests_up) and resumes per plan (ruling 12). */
export const MAINT_PUSH_TITLE = "Host maintenance", MAINT_PUSH_MAX = 40, MAINT_RESUME_MAX = 3;
/** Pushed when a firmware cycle is interrupted between guests_down and host_back (ruling 8: never resumed). */
export const FW_RESUME_LOOK_TEXT = "Firmware update interrupted while the guests were down: look at the host";
/** Pushed when a resumable maintenance plan cannot be resumed (resume cap reached, or the start failed). */
export const MAINT_RESUME_GIVEUP_TEXT = "maintenance interrupted: could not resume; guests may be down";
/** The power-off card's promise to the owner (spec, "Agent side"). */
export const MAINT_POWEROFF_TEXT = "you press the power button when done; the agent then brings everything back";

export type CycleState = {
	job: "maintenance" | "firmware"; mode: "reboot" | "poweroff" | "firmware"; plan: string; steps: string[];
	/** final: the LAST step is a final state (the writer's FINAL). ended: ANY final line was ever written (fix round 1,
	 *  M1): an ended cycle is never resumed, whatever was appended after its final line (stopped is sticky). */
	last: string | null; final: boolean; ended: boolean; reached_down: boolean; guests_held: boolean; guests: { uuid: string; name: string }[];
	run: { pid: number; start: string } | null; host_off_at: string | null; key?: string; version?: string;
};
export type MaintHw = { a1_open: boolean; a2_open: boolean; host_reachable: boolean | null };
export type MaintGateInput = { lockHeld: string | null; hw: MaintHw | null; vms: { uuid: string; name: string; power_state: string }[]; xoUuid: string };

/** The writer's plan id shape (cycle-state.py): checked before the id becomes part of a path. */
const PLAN_RE = /^p-[a-z0-9]{10,40}$/;
/** XAPI uuids as xe prints them (lower case). boot0 uses the writer's looser shape (dom0's boot id file). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BOOT_RE = /^[0-9a-f-]{36}$/;
/** `at` exactly as the writer stamps it (cycle-state.py now_iso(): strftime "%Y-%m-%dT%H:%M:%SZ", whole seconds, Z).
 *  Fix round 1 (M3): the reader mirrors the writer's own load rules, so a file the broker would resume from is never
 *  one the resumed script then refuses (which would waste a resume slot with the guests still down). */
const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
/** What the writer strips from guest names (C0, DEL, C1). Format characters and U+2028/9 are NOT refused in a stored
 *  name (the writer keeps them too); the card functions flatten them for display. */
const NAME_BAD = /[\u0000-\u001f\u007f-\u009f]/;
/** The writer's firmware field shapes (cycle-state.py FW_KEY, FW_VERSION, PKG_NAME, UP_DIR, COMPONENTS). pkg_name and
 *  up_dir are "" until the package is on dom0 (and the iLO component never has them). */
const FW_KEY_RE = /^[a-z0-9][a-z0-9.-]{1,40}$/;
const FW_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,29}$/;
const PKG_NAME_RE = /^firmware-[a-z0-9._-]+$/;
const UP_DIR_RE = /^\/tmp\/fwapply\.[A-Za-z0-9]+$/;
const FW_COMPONENTS = ["ilo4", "h240", "system-rom"];
/** The writer's run start shape (`ps -o lstart=` under LC_ALL=C, trimmed). */
const RUN_START_RE = /^[A-Za-z0-9: ]{1,40}$/;
/** Steps that prove the guests were (being) taken down (the writer's DOWN_OR_LATER: REACHED_DOWN 1 once any is seen). */
const DOWN_OR_LATER = ["guests_down", "flashed", "host_off", "host_rebooting", "host_back", "guests_up", "checks_ok"];
/** Control characters (C0, DEL, C1), Unicode line and paragraph separators and invisible format characters (bidi
 *  overrides, zero-width): anything that can break a line or make shown text differ from stored text. */
const UNSHOWABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]+/gu;
/** At most this much of a state file is read (a cycle writes a few dozen lines; anything bigger is not ours). */
const READ_MAX = 1024 * 1024;

const RECORDED_KEYS = ["v", "step", "at", "job", "mode", "plan", "boot0", "xo_uuid", "agw_uuid", "ap_prior", "guests"];
const FW_KEYS = ["key", "component", "version", "pkg_name", "up_dir"];
const STEP_KEYS = new Set(["step", "at", "guests_held", "rc"]);

/** One line of untrusted text for a refusal or a card: control characters flattened to a space, trimmed, cut. */
const flat = (s: unknown, max: number) => String(s ?? "").replace(UNSHOWABLE, " ").trim().slice(0, max);
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const full = (re: RegExp, x: unknown) => typeof x === "string" && re.test(x);
const isNat = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/** `<stateDir>/maintenance/<plan id>.json` (stateDir is ~/.local/share/vmh000-xcpng in the live broker). */
export function cycleStatePath(stateDir: string, planId: string): string {
	return join(stateDir, "maintenance", `${planId}.json`);
}

type ReadResult = { ok: true; st: CycleState } | { ok: false; why: "missing" | "unreadable" | "invalid"; detail?: string };

/** Reads and validates a cycle's state file. Never throws.
 *  - missing: no file (a Stop in the first seconds, or a job that died before `recorded`).
 *  - unreadable: not a regular file (a symlink is refused, O_NOFOLLOW), not owned by this user, or any group or other
 *    permission bit set (the writer makes it 600; a looser file may have been written by someone else), or a read error.
 *  - invalid: over 1 MiB, a line that is not JSON, an unknown key or step, a value of the wrong shape, a plan id that
 *    differs from the file name, or no `recorded` first line.
 *  The file is opened once and checked and read through the same descriptor, so it cannot be swapped in between.
 *  Fix round 1 (I2): opened with O_NONBLOCK, so a FIFO at the path cannot block the broker's event loop in open()
 *  (a blocking open waits for a writer); fstat then refuses it as not a regular file. O_NONBLOCK changes nothing for a
 *  regular file. Fix round 1 (M5): the `maintenance` folder itself must be a real directory (lstat: not a symlink),
 *  owned by this user, with no group or other bits (the writer makes it 700). The components above it are the broker's
 *  own state folder, fixed in code, and are not checked: a full realpath comparison would refuse the self-test's
 *  temporary folder on macOS (/var is a symlink to /private/var). The lstat and the open are two steps, so a folder
 *  swapped in between is not caught; the file's own owner and mode checks still apply. */
export function readCycleState(stateDir: string, planId: string): ReadResult {
	if (!PLAN_RE.test(planId)) return { ok: false, why: "invalid", detail: "bad plan id" };
	return readCycleStateAt(join(stateDir, "maintenance"), `${planId}.json`, planId, "maintenance");
}
/** Roadmap 2.2 (host_bios, Task 4): the same reader for a cycle state file elsewhere: a host_bios job keeps one cycle file
 *  per host cycle in STATE_DIR/bios/ (`<plan>.experiment.json`, `<plan>.backout-<n>.json`, written by the same
 *  lib/cycle-state.py, job maintenance, mode reboot). `folder` gets the same checks as the maintenance folder (a real
 *  directory of this user, mode 700; `label` names it in a refusal); `name` must be a plain file name (no path). */
export function readCycleStateAt(folder: string, name: string, planId: string, label: string): ReadResult {
	if (!PLAN_RE.test(planId)) return { ok: false, why: "invalid", detail: "bad plan id" };
	if (!/^p-[a-z0-9]{10,40}(\.[a-z0-9-]{1,20})?\.json$/.test(name)) return { ok: false, why: "invalid", detail: "bad file name" };
	try {
		const d = lstatSync(folder);
		if (d.isSymbolicLink() || !d.isDirectory()) return { ok: false, why: "unreadable", detail: `the ${label} folder is not a real directory` };
		const uid = typeof process.getuid === "function" ? process.getuid() : -1;
		if (d.uid !== uid) return { ok: false, why: "unreadable", detail: `the ${label} folder is not owned by this user` };
		if ((d.mode & 0o077) !== 0) return { ok: false, why: "unreadable", detail: `${label} folder mode ${(d.mode & 0o777).toString(8)} (expected 700)` };
	} catch (e: any) {
		return e?.code === "ENOENT" ? { ok: false, why: "missing" } : { ok: false, why: "unreadable", detail: flat(e?.code ?? e, 60) };
	}
	let fd: number;
	try { fd = openSync(join(folder, name), FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK); } catch (e: any) {
		return e?.code === "ENOENT" ? { ok: false, why: "missing" } : { ok: false, why: "unreadable", detail: flat(e?.code ?? e, 60) };
	}
	let text: string;
	try {
		const s = fstatSync(fd);
		if (!s.isFile()) return { ok: false, why: "unreadable", detail: "not a regular file" };
		const uid = typeof process.getuid === "function" ? process.getuid() : -1;
		if (s.uid !== uid) return { ok: false, why: "unreadable", detail: "not owned by this user" };
		// Refuse any group or other bit, not only write bits: the writer creates 600, and the self-test pins that a 0644
		// file is refused. A file with other bits was not made (or was since changed) by the writer.
		if ((s.mode & 0o077) !== 0) return { ok: false, why: "unreadable", detail: `mode ${(s.mode & 0o777).toString(8)} (expected 600)` };
		// Read one byte beyond the cap so an over-size file is told apart from one of exactly 1 MiB.
		const buf = Buffer.alloc(READ_MAX + 1);
		let n = 0;
		for (;;) { const r = readSync(fd, buf, n, buf.length - n, null); if (r <= 0) break; n += r; if (n >= buf.length) break; }
		if (n > READ_MAX) return { ok: false, why: "invalid", detail: "larger than 1 MiB" };
		// Invalid UTF-8 is refused, as the writer's load does (a lenient decode would hide damage behind U+FFFD).
		try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, n)); } catch { return { ok: false, why: "invalid", detail: "not UTF-8" }; }
	} catch (e: any) {
		return { ok: false, why: "unreadable", detail: flat(e?.code ?? e, 60) };
	} finally { try { closeSync(fd); } catch { /* already closed */ } }
	return parseCycleState(text, planId);
}

/** Validates the JSON Lines text (shapes of cycle-state.py, task 1) and derives the state. Exported for the self-test. */
export function parseCycleState(text: string, planId: string): ReadResult {
	const bad = (detail: string): ReadResult => ({ ok: false, why: "invalid", detail });
	// The writer ends every line with "\n": a file that does not end with one is a cut write and is refused (as load does).
	if (!text.length) return bad("empty file");
	if (!text.endsWith("\n")) return bad("does not end with a newline (cut write)");
	const lines = text.slice(0, -1).split("\n");
	const objs: Record<string, unknown>[] = [];
	for (let i = 0; i < lines.length; i++) {
		let o: unknown;
		try { o = JSON.parse(lines[i]); } catch { return bad(`line ${i + 1}: not JSON`); }
		if (!isObj(o)) return bad(`line ${i + 1}: not an object`);
		objs.push(o);
	}
	// Line 1: the recorded record, exactly the writer's keys (plus the five firmware fields for a firmware job).
	const r = objs[0];
	const job = r.job, mode = r.mode;
	if (job !== "maintenance" && job !== "firmware") return bad("line 1: job");
	const want = job === "firmware" ? [...RECORDED_KEYS, ...FW_KEYS] : RECORDED_KEYS;
	const keys = Object.keys(r);
	if (keys.length !== want.length || !want.every((k) => Object.prototype.hasOwnProperty.call(r, k))) return bad("line 1: keys");
	if (r.v !== 1 || r.step !== "recorded") return bad("line 1: not a version 1 recorded record");
	if (typeof r.at !== "string" || !AT_RE.test(r.at)) return bad("line 1: at");
	// The mode belongs to the job: a maintenance cycle reboots or powers off, a firmware cycle is a firmware cycle.
	if (job === "maintenance" ? mode !== "reboot" && mode !== "poweroff" : mode !== "firmware") return bad("line 1: mode");
	if (r.plan !== planId) return bad("line 1: plan differs from the file name");
	if (typeof r.boot0 !== "string" || !BOOT_RE.test(r.boot0)) return bad("line 1: boot0");
	if (typeof r.xo_uuid !== "string" || !UUID_RE.test(r.xo_uuid)) return bad("line 1: xo_uuid");
	if (typeof r.agw_uuid !== "string" || (r.agw_uuid !== "" && !UUID_RE.test(r.agw_uuid))) return bad("line 1: agw_uuid");
	if (r.ap_prior !== "on" && r.ap_prior !== "off") return bad("line 1: ap_prior");
	if (!Array.isArray(r.guests)) return bad("line 1: guests");
	const guests: { uuid: string; name: string }[] = [];
	const seen = new Set<string>();
	for (const g of r.guests) {
		if (!isObj(g) || Object.keys(g).length !== 2 || typeof g.uuid !== "string" || typeof g.name !== "string") return bad("line 1: a guest entry");
		// The writer's name_ok(): 1..60 characters, not blank, no C0/DEL/C1; uuids unique.
		if (!UUID_RE.test(g.uuid) || seen.has(g.uuid)) return bad("line 1: a guest uuid is malformed or repeated");
		if (g.name.length < 1 || g.name.length > 60 || g.name.trim() === "" || NAME_BAD.test(g.name)) return bad("line 1: a guest name is empty, too long or holds a control character");
		seen.add(g.uuid);
		guests.push({ uuid: g.uuid, name: g.name });
	}
	// Final review m7: the writer's load refuses a record whose XO VM is not among the recorded guests (the job records
	// only while the XO VM runs); the reader does too, so the broker never resumes a file the resumed script then
	// refuses (MAINT_FAILED state), which would waste a resume slot with the guests still down.
	if (!seen.has(r.xo_uuid as string)) return bad("line 1: the XO VM is not among the recorded guests");
	if (job === "firmware") {
		// I1 (fix round 1): exactly the writer's shapes; pkg_name and up_dir may be "" (package not on dom0 yet).
		if (!full(FW_KEY_RE, r.key)) return bad("line 1: key");
		if (typeof r.component !== "string" || !FW_COMPONENTS.includes(r.component)) return bad("line 1: component");
		if (!full(FW_VERSION_RE, r.version)) return bad("line 1: version");
		if (r.pkg_name !== "" && !full(PKG_NAME_RE, r.pkg_name)) return bad("line 1: pkg_name");
		if (r.up_dir !== "" && !full(UP_DIR_RE, r.up_dir)) return bad("line 1: up_dir");
	}

	// Later lines: step lines ({step, at, guests_held?, rc?}) and run lines ({run: {pid, start}, at}).
	const steps: string[] = ["recorded"];
	let run: CycleState["run"] = null, hostOffAt: string | null = null, reachedDown = false, held = false, ended = false;
	for (let i = 1; i < objs.length; i++) {
		const o = objs[i], at = `line ${i + 1}`;
		if (typeof o.at !== "string" || !AT_RE.test(o.at)) return bad(`${at}: at`);
		if (Object.prototype.hasOwnProperty.call(o, "run")) {
			const ru = o.run;
			if (Object.keys(o).length !== 2 || !isObj(ru) || Object.keys(ru).length !== 2) return bad(`${at}: run line keys`);
			if (typeof ru.pid !== "number" || !Number.isSafeInteger(ru.pid) || ru.pid < 1) return bad(`${at}: run pid`);
			if (!full(RUN_START_RE, ru.start)) return bad(`${at}: run start`);
			run = { pid: ru.pid, start: ru.start as string }; // the LAST run line wins (a resumed job writes its own)
			continue;
		}
		for (const k of Object.keys(o)) if (!STEP_KEYS.has(k)) return bad(`${at}: unknown key`);
		const s = o.step;
		if (typeof s !== "string" || !(MAINT_STEPS.includes(s) || MAINT_FINAL.includes(s))) return bad(`${at}: unknown step`);
		if (s === "recorded") return bad(`${at}: a second recorded line`);
		if (o.guests_held !== undefined && typeof o.guests_held !== "boolean") return bad(`${at}: guests_held`);
		// rc: a non-negative JSON integer, as the writer stores it.
		if (o.rc !== undefined && !isNat(o.rc)) return bad(`${at}: rc`);
		// M2 (fix round 1): a step the job never writes is not from its script (maintenance never flashes; firmware never
		// powers off). Stricter than the writer, which checks names only: such a file is never resumed.
		if (job === "maintenance" && s === "flashed") return bad(`${at}: flashed in a maintenance cycle`);
		if (job === "firmware" && s === "host_off") return bad(`${at}: host_off in a firmware cycle`);
		steps.push(s);
		if (DOWN_OR_LATER.includes(s)) reachedDown = true;
		if (s === "host_off") hostOffAt = o.at;
		// guests_held comes from the LAST final line: a host_guests_up run may append steps (and a final) after a held end.
		if (MAINT_FINAL.includes(s)) { held = o.guests_held === true; ended = true; }
	}
	const last = steps[steps.length - 1] ?? null;
	const st: CycleState = {
		job, mode: mode as CycleState["mode"], plan: planId, steps, last, final: last !== null && MAINT_FINAL.includes(last),
		ended, reached_down: reachedDown, guests_held: held, guests, run, host_off_at: hostOffAt,
	};
	if (job === "firmware") { st.key = r.key as string; st.version = r.version as string; }
	return { ok: true, st };
}

/** What the broker does with an unfinished plan whose job died (Mac restart). "resume" = start the job again with
 *  resume; "look" = end the plan interrupted and push the owner to look; "none" = nothing to resume (settle as today).
 *  - host_maintenance (maintenance state): any non-final step resumes (the script backs out before guests_down).
 *  - host_firmware (firmware state): from recorded (back-out) or host_back onwards resumes; between guests_down and
 *    host_back the flash state is unknown, so the owner looks (ruling 8). host_off is not a firmware step: look.
 *  - host_guests_up: never resumed (one tap again is the owner's).
 *  - A cycle that has EVER written a final line (`ended`) is never resumed, even if later lines follow it.
 *  - A verb whose job does not match the state file (or an unknown verb with a known job): "look" while the cycle is
 *    unfinished, since guests may be down and nothing proves what ran; "none" once it is final. */
export function resumeDecision(verb: string, st: CycleState): "resume" | "look" | "none" {
	if (verb === "host_guests_up") return "none";
	// M1: `ended` (any final line ever, e.g. a stopped line followed by later lines) pins none: never resumed.
	if (st.last === null || st.final || st.ended) return "none";
	const match = (verb === "host_maintenance" && st.job === "maintenance") || (verb === "host_firmware" && st.job === "firmware");
	if (!match) return "look";
	if (st.job === "maintenance") return "resume";
	if (st.last === "recorded" || st.last === "host_back" || st.last === "guests_up" || st.last === "checks_ok") return "resume";
	return "look";
}

/** May host_guests_up run for this cycle? null = eligible, otherwise the reason. Only the two rules of ruling 2:
 *  the cycle's plan has ended (done, failed or interrupted) and its state is not `done` (guests already up). The
 *  auto-proposal policy (guests_held, firmware, 24 h, 7 times) is the broker's, not this gate's. */
export function guestsUpEligible(st: CycleState, cyclePlanStatus: string): string | null {
	if (!["done", "failed", "interrupted"].includes(cyclePlanStatus)) return `the cycle's plan is ${flat(cyclePlanStatus, 40) || "in no state"}: start guests only after it has ended (done, failed or interrupted)`;
	if (st.last === "done") return "the cycle ended done: its guests are already up";
	return null;
}

/** The hardware refusals both gates share (fail closed: no status, an open A1/A2, or a host not proven reachable). */
function hwRefusal(hw: MaintHw | null): string | null {
	if (!hw || typeof hw !== "object") return "the hardware monitor's status is not available (is the monitor running in this broker?)";
	// M4 (fix round 1): fail closed on the flags' type too: only an explicit false clears A1 and A2 (a missing or
	// renamed field from an adapter must refuse, not pass).
	if (hw.a1_open !== false) return "an overheat episode (A1) is open in the hardware monitor";
	if (hw.a2_open !== false) return "a hung-host record (A2) is open in the hardware monitor";
	if (hw.host_reachable === false) return "the hardware monitor reports the host unreachable";
	if (hw.host_reachable !== true) return "the hardware monitor has no fresh reading of the host";
	return null;
}

/** Power states that cannot be cut off by the host going down (compared in lower case). */
const CLEAN_POWER = ["running", "halted"];
/** The lock refusal. M4 (fix round 1): only null (or a missing value) means free; any other value, even "", is held
 *  (the broker's lockHeld returns null when free). Skipped inside the plan's own lock. */
function lockRefusal(lockHeld: unknown, inLock: boolean): string | null {
	if (inLock || lockHeld === null || lockHeld === undefined) return null;
	return `the operation lock is held: ${flat(lockHeld, 200) || "(no holder text)"}`;
}

/** host_maintenance's gate, in the spec's order. `inLock` = the job is already inside its own lock (dispatch time),
 *  so only the lock refusal is skipped. The patch run's patch.lock reaches this through lockHeld's text. */
export function maintenanceRefusal(x: MaintGateInput, inLock: boolean): string | null {
	const l = lockRefusal(x.lockHeld, inLock);
	if (l) return l;
	const h = hwRefusal(x.hw);
	if (h) return h;
	const vms = Array.isArray(x.vms) ? x.vms : [];
	// Phase 13 R6: a paused or suspended VM would be cut off by the host going down (a contained VM is paused).
	// M4 (fix round 1): fail closed: only Running and Halted (any case) are clean; Paused, Suspended, a missing or an
	// unknown power state, or an entry that is not an object, refuses.
	const frozen = vms.filter((v) => !v || typeof v !== "object" || !CLEAN_POWER.includes(String(v.power_state ?? "").toLowerCase()));
	if (frozen.length) return `${frozen.length} VM(s) are paused, suspended or in an unknown power state (${frozen.slice(0, 8).map((v) => `${flat(v?.name, 40) || "?"} ${flat(v?.power_state, 20) || "no state"}`).join(", ")}): resume, shut down or release them first`;
	const xo = String(x.xoUuid ?? "").trim().toLowerCase();
	if (!xo) return "SITE_XO_UUID is not set in site.conf: the XO VM cannot be told apart";
	if (!vms.some((v) => v && String(v.uuid ?? "").toLowerCase() === xo)) return "the XO VM (SITE_XO_UUID) is not in XO's list";
	return null;
}

/** host_guests_up's gate (ruling 11): lock, A1/A2, host reachable, then eligibility. XO's list is not needed (XO may
 *  be the very VM that is down); the guests come from the state file. */
export function guestsUpRefusal(x: { lockHeld: string | null; hw: MaintHw | null }, st: CycleState, cyclePlanStatus: string, inLock: boolean): string | null {
	return lockRefusal(x.lockHeld, inLock) ?? hwRefusal(x.hw) ?? guestsUpEligible(st, cyclePlanStatus);
}

/** The agent's `reason`: control characters (C0, C1, U+2028/9, invisible format characters) become one space each
 *  run, trimmed; 3..200 characters, else null (the verb then refuses). */
export function cleanReason(s: unknown): string | null {
	if (typeof s !== "string") return null;
	const t = s.replace(UNSHOWABLE, " ").trim();
	return t.length >= 3 && t.length <= 200 ? t : null;
}

const names = (guests: string[]) => (Array.isArray(guests) ? guests : []).map((g) => flat(g, 60)).filter(Boolean).join(", ") || "none";
/** The reason as the card shows it: flattened (cleanReason has normally run already) and without a closing full stop. */
const reasonText = (r: string) => flat(r, 200).replace(/[.\s]+$/, "") || "(none given)";

/** The host_maintenance plan card, in plain words. One line, no control characters. */
export function maintenanceSummary(mode: "reboot" | "poweroff", reason: string, guests: string[]): string {
	const down = "every running guest is shut down cleanly (the agent gateway last but one, the XO VM last)";
	const back = "the guests are started again (the XO VM first) and checked (addresses, Azure Arc, host health), and the autopilot is put back as it was";
	const body = mode === "poweroff"
		? `HOST MAINTENANCE (power off): ${down}, then the host powers off and a push tells you when it is safe to work on it; ${MAINT_POWEROFF_TEXT}. When the host is back, ${back}; if the host is unhealthy when it comes back, the guests stay down until you approve 'start guests'.`
		: `HOST MAINTENANCE (reboot): ${down}, then the host reboots. When it is back, ${back}.`;
	return `${body} Approval starts it at once. Reason: ${reasonText(reason)}. Guests that go down: ${names(guests)}`;
}

/** Steps after which the host may have gone down and come back with nobody running host-health since (final review m3;
 *  the start-guests job runs no host-health itself). Firmware's guests_down and flashed are also mid-flash: the flash
 *  may not have finished (the T6 deferred minor). */
const UNCHECKED_AFTER = ["guests_down", "flashed", "host_off", "host_rebooting", "host_back"];
/** The card's warning, or "". A cycle that ended with its guests started again (guests_held false: a back-out, the host
 *  never went down) needs none. held_unhealthy after host_back = host-health ran and failed (held_unhealthy straight
 *  after host_off is XO's API not answering: health never ran, the generic text below). Otherwise the cycle's last step
 *  before its ending (or its last step, for an interrupted cycle with no final line) in UNCHECKED_AFTER = never checked.
 *  Fixed text plus a step name from the reader's fixed list. */
function guestsUpWarning(st: CycleState): string {
	if (st.ended && !st.guests_held) return "";
	const at = [...st.steps].reverse().find((s) => !MAINT_FINAL.includes(s)) ?? "";
	if (st.last === "held_unhealthy" && at === "host_back") return " WARNING: host-health did NOT pass when the host came back: look at the host before approving.";
	if (!UNCHECKED_AFTER.includes(at)) return "";
	const flash = st.job === "firmware" && (at === "guests_down" || at === "flashed") ? " and the firmware flash may not have finished" : "";
	return ` WARNING: host health has not been checked since the host went down (the cycle stopped at ${at})${flash}: look at the host before approving.`;
}

/** The host_guests_up plan card: starts the recorded guests of one held cycle; touches nothing else. */
export function guestsUpSummary(cyclePlanId: string, st: CycleState, label?: string, note?: string): string {
	// Task 4 (host_bios): a BIOS experiment's cycle is a maintenance-shaped file; the caller names it ("BIOS experiment …").
	// Final review item 1: `note` (bios.ts biosGuestsUpNote) says what the BIOS is probably set to and that a host reboot is
	// still needed; it goes before "Approval starts it at once".
	const what = label ? flat(label, 80) : st.job === "firmware" ? `firmware update${st.key ? ` ${flat(st.key, 60)}` : ""}` : `host maintenance (${st.mode === "poweroff" ? "power off" : "reboot"})`;
	return `START GUESTS after ${what}, plan ${flat(cyclePlanId, 50)} (last step: ${flat(st.last ?? "none", 20)}): every recorded guest that is not running is started (the XO VM first, then the agent gateway, then the others), then their addresses and Azure Arc are checked and the autopilot is put back as it was before the cycle. Nothing is shut down and the host is not touched; no host-health check is run.${guestsUpWarning(st)}${note ? ` ${flat(note, 900)}` : ""} Approval starts it at once. Guests: ${names(st.guests.map((g) => g.name))}`;
}
