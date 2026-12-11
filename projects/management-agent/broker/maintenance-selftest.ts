// maintenance-selftest.ts: checks for maintenance.ts (host maintenance cycles, roadmap 2.1, plan task 5). Offline and
// pure: the state files are the hand-written JSON Lines fixtures in fixtures/maintenance/ (the shapes of
// scripts/lib/cycle-state.py; task 10 cross-checks them against the writer), copied into a temporary folder of this
// process with mode 600 (git checks them out 644, which the reader refuses). Nothing here reads the live state folder.
// Called from broker.ts --selftest with the self-test's check().
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	cleanReason, cycleStatePath, FW_RESUME_LOOK_TEXT, guestsUpEligible, guestsUpRefusal, guestsUpSummary, MAINT_FINAL, MAINT_POWEROFF_TEXT,
	MAINT_PUSH_MAX, MAINT_PUSH_TITLE, MAINT_RESUME_GIVEUP_TEXT, MAINT_RESUME_MAX, MAINT_STEPS, maintenanceRefusal, maintenanceSummary,
	readCycleState, resumeDecision, type CycleState, type MaintGateInput,
} from "./maintenance.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;
const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, "fixtures/maintenance");
const PLAN = "p-hmfixture0001"; // the plan id every fixture records
const J = JSON.stringify;
const ORDER = ["guest-zeta", "guest-alpha", "guest-gw", "guest-xo"]; // recorded order (deliberately not sorted)
const XO = "0a1b2c3d-0000-4000-8000-0000000000f0";
const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export async function maintenanceSelftest(check: Check): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), `vmh000-maint-selftest-${process.pid}-`));
	/** Copies one fixture into its own state folder as <stateDir>/maintenance/<PLAN>.json with the given mode. */
	const place = (fixture: string, mode = 0o600) => {
		const sd = join(root, fixture.replace(/\W/g, "_"));
		mkdirSync(join(sd, "maintenance"), { recursive: true, mode: 0o700 });
		const f = cycleStatePath(sd, PLAN);
		copyFileSync(join(FIX, fixture), f);
		chmodSync(f, mode);
		return sd;
	};
	const read = (fixture: string, mode = 0o600) => readCycleState(place(fixture, mode), PLAN);
	const st = (fixture: string): CycleState => { const r = read(fixture); if (!r.ok) throw new Error(`${fixture}: ${r.why} ${r.detail ?? ""}`); return r.st; };
	try {
		check("maintenance: constants are the plan's", MAINT_PUSH_TITLE === "Host maintenance" && MAINT_PUSH_MAX === 40 && MAINT_RESUME_MAX === 3
			&& J(MAINT_STEPS) === J(["recorded", "guests_down", "flashed", "host_off", "host_rebooting", "host_back", "guests_up", "checks_ok"])
			&& J(MAINT_FINAL) === J(["done", "failed", "stopped", "held_unhealthy"])
			&& FW_RESUME_LOOK_TEXT === "Firmware update interrupted while the guests were down: look at the host"
			&& MAINT_RESUME_GIVEUP_TEXT === "maintenance interrupted: could not resume; guests may be down"
			&& MAINT_POWEROFF_TEXT === "you press the power button when done; the agent then brings everything back");

		// ---- the reader on every fixture ----
		// [fixture, job, mode, last, final, reached_down, guests_held, host_off_at]
		const table: [string, string, string, string, boolean, boolean, boolean, string | null][] = [
			["m-recorded.json", "maintenance", "reboot", "recorded", false, false, false, null],
			["m-guests_down.json", "maintenance", "reboot", "guests_down", false, true, false, null],
			["m-host_rebooting.json", "maintenance", "reboot", "host_rebooting", false, true, false, null],
			["m-host_back.json", "maintenance", "reboot", "host_back", false, true, false, null],
			["m-guests_up.json", "maintenance", "reboot", "guests_up", false, true, false, null],
			["m-checks_ok.json", "maintenance", "reboot", "checks_ok", false, true, false, null],
			["m-done.json", "maintenance", "reboot", "done", true, true, false, null],
			["m-host_off.json", "maintenance", "poweroff", "host_off", false, true, false, "2026-12-11T10:03:00Z"],
			["m-failed.json", "maintenance", "reboot", "failed", true, true, true, null],
			["m-stopped.json", "maintenance", "poweroff", "stopped", true, true, true, "2026-12-11T10:03:00Z"],
			["m-held_unhealthy.json", "maintenance", "poweroff", "held_unhealthy", true, true, true, "2026-12-11T10:03:00Z"],
			["m-guests-up-after-held.json", "maintenance", "poweroff", "done", true, true, false, "2026-12-11T10:03:00Z"],
			["f-recorded.json", "firmware", "firmware", "recorded", false, false, false, null],
			["f-guests_down.json", "firmware", "firmware", "guests_down", false, true, false, null],
			["f-flashed.json", "firmware", "firmware", "flashed", false, true, false, null],
			["f-host_rebooting.json", "firmware", "firmware", "host_rebooting", false, true, false, null],
			["f-host_back.json", "firmware", "firmware", "host_back", false, true, false, null],
			["f-guests_up.json", "firmware", "firmware", "guests_up", false, true, false, null],
			["f-checks_ok.json", "firmware", "firmware", "checks_ok", false, true, false, null],
			["f-done.json", "firmware", "firmware", "done", true, true, false, null],
			["f-failed.json", "firmware", "firmware", "failed", true, true, false, null],
			["f-stopped.json", "firmware", "firmware", "stopped", true, false, false, null],
		];
		const wrong: string[] = [];
		for (const [f, job, mode, last, final, down, held, offAt] of table) {
			const r = read(f);
			if (!r.ok) { wrong.push(`${f}: ${r.why} ${r.detail ?? ""}`); continue; }
			const s = r.st;
			const fw = job === "firmware" ? s.key === "fixture-h240-9.99" && s.version === "9.99" : s.key === undefined && s.version === undefined;
			const ok = s.job === job && s.mode === mode && s.plan === PLAN && s.last === last && s.final === final && s.reached_down === down
				&& s.guests_held === held && s.host_off_at === offAt && J(s.guests.map((g) => g.name)) === J(ORDER)
				&& s.steps[0] === "recorded" && s.steps[s.steps.length - 1] === last && J(s.run) === J({ pid: 4242, start: "Fri Dec 11 10:00:00 2026" }) && fw;
			if (!ok) wrong.push(`${f}: ${J({ ...s, guests: s.guests.length })}`);
		}
		const rl = read("run-line.json");
		const runOk = rl.ok && rl.st.run?.pid === 5151 && rl.st.last === "host_off";
		check("maintenance: each fixture step reads with the right last, final, reached_down, guests_held, guests order, run",
			wrong.length === 0 && runOk && table.length === 22, wrong.join(" | ") || (rl.ok ? J(rl.st.run) : rl.why));

		// ---- refusals of the reader ----
		const why = (r: ReturnType<typeof readCycleState>) => (r.ok ? "ok" : r.why);
		const res: Record<string, string> = {
			uuid: why(read("bad-uuid.json")), step: why(read("bad-step.json")), json: why(read("bad-json.json")),
			missing: why(readCycleState(join(root, "nowhere"), PLAN)), m644: why(read("m-done.json", 0o644)), m620: why(read("m-done.json", 0o620)),
		};
		// More shapes the writer never makes: an unknown key on a step line, a run line with an extra key, a plan id
		// that differs from the file name, a firmware record without its fields, a bad id argument, a symlink, > 1 MiB.
		const custom = (name: string, text: string) => { const sd = join(root, `c_${name}`); mkdirSync(join(sd, "maintenance"), { recursive: true }); const f = cycleStatePath(sd, PLAN); writeFileSync(f, text, { mode: 0o600 }); return sd; };
		const base = readFileSync(join(FIX, "m-guests_down.json"), "utf8");
		const lines = base.trimEnd().split("\n");
		res.key = why(readCycleState(custom("key", [...lines, J({ step: "host_rebooting", at: "2026-12-11T11:00:00Z", note: "x" })].join("\n") + "\n"), PLAN));
		res.runkey = why(readCycleState(custom("runkey", [...lines, J({ run: { pid: 9, start: "x", extra: 1 }, at: "2026-12-11T11:00:00Z" })].join("\n") + "\n"), PLAN));
		res.plan = why(readCycleState(custom("plan", base.replaceAll(PLAN, "p-someotherplan01")), PLAN));
		const fwBase = readFileSync(join(FIX, "f-recorded.json"), "utf8").trimEnd().split("\n");
		const r0 = JSON.parse(fwBase[0]); delete r0.up_dir;
		res.fwkeys = why(readCycleState(custom("fwkeys", [J(r0), ...fwBase.slice(1)].join("\n") + "\n"), PLAN));
		res.badid = why(readCycleState(root, "../../etc/passwd"));
		res.big = why(readCycleState(custom("big", base + "\n".repeat(1024 * 1024)), PLAN));
		{
			const sd = join(root, "c_link"); mkdirSync(join(sd, "maintenance"), { recursive: true });
			symlinkSync(cycleStatePath(place("m-done.json"), PLAN), cycleStatePath(sd, PLAN));
			res.link = why(readCycleState(sd, PLAN));
		}
		check("maintenance: bad uuid, unknown step, a broken JSON line → invalid; no file → missing; a 0644 file → unreadable",
			res.uuid === "invalid" && res.step === "invalid" && res.json === "invalid" && res.missing === "missing" && res.m644 === "unreadable" && res.m620 === "unreadable"
			&& res.key === "invalid" && res.runkey === "invalid" && res.plan === "invalid" && res.fwkeys === "invalid" && res.badid === "invalid"
			&& res.big === "invalid" && res.link === "unreadable", J(res));

		// ---- what the writer may legitimately write and the reader must accept (fail closed only on real damage) ----
		{
			// Python's isoformat() writes "+00:00" for UTC; a cycle without an agent gateway records agw_uuid ""; a zero-width
			// space in an XO name label survives the writer (it strips only C0, DEL and C1). A newline in a name must not.
			const ZWSP = String.fromCharCode(0x200b), NL = String.fromCharCode(10);
			const r0 = JSON.parse(lines[0]);
			const ok1 = readCycleState(custom("offset", [J({ ...r0, at: "2026-12-11T10:00:00.123456+00:00" }), ...lines.slice(1).map((l) => l.replace(/Z"/, '+00:00"'))].join("\n") + "\n"), PLAN);
			const ok2 = readCycleState(custom("noagw", [J({ ...r0, agw_uuid: "" }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const ok3 = readCycleState(custom("zwsp", [J({ ...r0, guests: [{ ...r0.guests[0], name: `guest${ZWSP}-zeta` }, ...r0.guests.slice(1)] }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const no1 = readCycleState(custom("nlname", [J({ ...r0, guests: [{ ...r0.guests[0], name: `guest${NL}-zeta` }, ...r0.guests.slice(1)] }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const no2 = readCycleState(custom("badtz", [J({ ...r0, at: "2026-12-11T10:00:00+01:00" }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const sumZw = ok3.ok ? guestsUpSummary(PLAN, ok3.st) : "";
			check("maintenance: the reader accepts +00:00 stamps, an empty agw_uuid and a zero-width character in a name; refuses a newline in a name and a non-UTC offset",
				ok1.ok && ok1.st.last === "guests_down" && ok2.ok && ok3.ok && ok3.st.guests[0].name === `guest${ZWSP}-zeta` && !sumZw.includes(ZWSP)
				&& !no1.ok && no1.why === "invalid" && !no2.ok && no2.why === "invalid", J({ ok1: ok1.ok || ok1.detail, ok2: ok2.ok || ok2.detail, ok3: ok3.ok || ok3.detail, no1: no1.ok, no2: no2.ok }));
		}

		// ---- resumeDecision: every step × both jobs × the three verbs (and an unknown verb) ----
		const steps = [...MAINT_STEPS, ...MAINT_FINAL];
		const mk = (job: "maintenance" | "firmware", last: string | null): CycleState => ({
			job, mode: job === "firmware" ? "firmware" : "reboot", plan: PLAN, steps: last ? ["recorded", last] : [], last,
			final: last !== null && MAINT_FINAL.includes(last), reached_down: false, guests_held: false, guests: [], run: null, host_off_at: null });
		const expect = (verb: string, job: string, last: string | null): string => {
			if (verb === "host_guests_up" || last === null || MAINT_FINAL.includes(last)) return "none";
			if (!((verb === "host_maintenance" && job === "maintenance") || (verb === "host_firmware" && job === "firmware"))) return "look"; // mismatch: owner looks
			if (job === "maintenance") return "resume";
			return ["recorded", "host_back", "guests_up", "checks_ok"].includes(last) ? "resume" : "look";
		};
		const bad: string[] = [];
		let cells = 0;
		for (const verb of ["host_maintenance", "host_firmware", "host_guests_up", "vm_reboot"]) for (const job of ["maintenance", "firmware"] as const) for (const last of [...steps, null]) {
			cells++;
			const got = resumeDecision(verb, mk(job, last)), want = expect(verb, job, last);
			if (got !== want) bad.push(`${verb}/${job}/${last}: ${got} != ${want}`);
		}
		// The rulings in plain values, so the table above cannot drift with its own helper.
		const pinned = resumeDecision("host_firmware", mk("firmware", "guests_down")) === "look" && resumeDecision("host_firmware", mk("firmware", "flashed")) === "look"
			&& resumeDecision("host_firmware", mk("firmware", "host_rebooting")) === "look" && resumeDecision("host_firmware", mk("firmware", "host_back")) === "resume"
			&& resumeDecision("host_firmware", mk("firmware", "recorded")) === "resume" && resumeDecision("host_maintenance", mk("maintenance", "host_off")) === "resume"
			&& resumeDecision("host_maintenance", mk("maintenance", "guests_down")) === "resume" && resumeDecision("host_maintenance", mk("maintenance", "stopped")) === "none"
			&& resumeDecision("host_guests_up", mk("maintenance", "host_back")) === "none" && resumeDecision("host_maintenance", st("m-host_off.json")) === "resume"
			&& resumeDecision("host_firmware", st("f-flashed.json")) === "look" && resumeDecision("host_maintenance", st("m-held_unhealthy.json")) === "none";
		check("maintenance: resumeDecision table", bad.length === 0 && pinned && cells === 4 * 2 * 13, bad.slice(0, 6).join(" | "));

		// ---- guestsUpEligible ----
		const held = st("m-held_unhealthy.json"), done = st("m-done.json"), early = st("m-recorded.json");
		const gu = {
			executing: guestsUpEligible(held, "executing"), resuming: guestsUpEligible(held, "resuming"), approved: guestsUpEligible(held, "approved"),
			doneState: guestsUpEligible(done, "done"), afterHeld: guestsUpEligible(st("m-guests-up-after-held.json"), "done"),
			heldFailed: guestsUpEligible(held, "failed"), stopped: guestsUpEligible(st("m-stopped.json"), "failed"),
			early: guestsUpEligible(early, "interrupted"), fwLook: guestsUpEligible(st("f-flashed.json"), "interrupted"),
		};
		check("maintenance: guestsUpEligible refuses executing/resuming plans and done states, and accepts a cycle that never reached guests_down",
			!!gu.executing && !!gu.resuming && !!gu.approved && !!gu.doneState && !!gu.afterHeld && gu.heldFailed === null && gu.stopped === null
			&& gu.early === null && gu.fwLook === null && !gu.executing.includes("\n"), J(gu));

		// ---- guestsUpRefusal ----
		const hwOk = { a1_open: false, a2_open: false, host_reachable: true as boolean | null };
		const g = (lockHeld: string | null, hw: any, inLock = false, status = "failed") => guestsUpRefusal({ lockHeld, hw }, held, status, inLock);
		const gr = {
			lock: g("broker-plan:p-other0000001 (plan)", hwOk), lockIn: g("broker-plan:p-mine00000001 (plan)", hwOk, true), none: g(null, null),
			a1: g(null, { ...hwOk, a1_open: true }), a2: g(null, { ...hwOk, a2_open: true }), unreach: g(null, { ...hwOk, host_reachable: false }),
			nofresh: g(null, { ...hwOk, host_reachable: null }), clean: g(null, hwOk), notEnded: g(null, hwOk, false, "executing"),
		};
		// "Ignores VM state and XO": the signature has no VM list or XO uuid, so a paused VM or an absent XO cannot refuse it.
		check("maintenance: guestsUpRefusal refuses lock held (not in lock), A1, A2, host_reachable false and null; ignores VM state and XO",
			/^the operation lock is held: /.test(gr.lock ?? "") && gr.lockIn === null && /not available/.test(gr.none ?? "") && /A1/.test(gr.a1 ?? "")
			&& /A2/.test(gr.a2 ?? "") && gr.unreach === "the hardware monitor reports the host unreachable" && gr.nofresh === "the hardware monitor has no fresh reading of the host"
			&& gr.clean === null && /executing/.test(gr.notEnded ?? "") && guestsUpRefusal.length === 4, J(gr));

		// ---- maintenanceRefusal, in order ----
		const vms = [{ uuid: XO, name: "guest-xo", power_state: "Running" }, { uuid: "0a1b2c3d-0000-4000-8000-00000000000a", name: "guest-alpha", power_state: "Running" }];
		const clean: MaintGateInput = { lockHeld: null, hw: { ...hwOk }, vms, xoUuid: XO };
		const frozen = Array.from({ length: 10 }, (_, i) => ({ uuid: `0a1b2c3d-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`, name: `frozen-${i}\u2028x`, power_state: i % 2 ? "Paused" : "Suspended" }));
		// Everything wrong at once, then each fault cleared in turn: the refusal must name the earliest remaining one.
		let x: MaintGateInput = { lockHeld: "patch run (patch.lock)\nsecond line", hw: null, vms: [...frozen], xoUuid: "" };
		const seq: (string | null)[] = [];
		seq.push(maintenanceRefusal(x, false)); x = { ...x, lockHeld: null };
		seq.push(maintenanceRefusal(x, false)); x = { ...x, hw: { a1_open: true, a2_open: true, host_reachable: false } };
		seq.push(maintenanceRefusal(x, false)); x = { ...x, hw: { a1_open: false, a2_open: true, host_reachable: false } };
		seq.push(maintenanceRefusal(x, false)); x = { ...x, hw: { a1_open: false, a2_open: false, host_reachable: false } };
		seq.push(maintenanceRefusal(x, false)); x = { ...x, hw: { a1_open: false, a2_open: false, host_reachable: null } };
		seq.push(maintenanceRefusal(x, false)); x = { ...x, hw: { ...hwOk } };
		seq.push(maintenanceRefusal(x, false)); x = { ...x, vms: [{ uuid: "0a1b2c3d-0000-4000-8000-00000000000a", name: "guest-alpha", power_state: "Running" }] };
		seq.push(maintenanceRefusal(x, false)); x = { ...x, xoUuid: XO.toUpperCase() };
		seq.push(maintenanceRefusal(x, false)); x = { ...x, vms };
		seq.push(maintenanceRefusal(x, false));
		const want = [/^the operation lock is held: patch run \(patch\.lock\) second line$/, /not available/, /A1/, /A2/, /^the hardware monitor reports the host unreachable$/,
			/^the hardware monitor has no fresh reading of the host$/, /^10 VM\(s\) are paused or suspended \(frozen-0 x Suspended, .*frozen-7 x Paused\)/, /^SITE_XO_UUID is not set/, /not in XO's list/];
		const orderOk = want.every((re, i) => re.test(seq[i] ?? "")) && seq[9] === null && !(seq[6] ?? "").includes("frozen-8");
		const inLockOnly = maintenanceRefusal({ ...clean, lockHeld: "someone" }, true) === null && maintenanceRefusal({ ...clean, lockHeld: "someone", hw: null }, true) !== null;
		check("maintenance: maintenanceRefusal names each refusal in order; inLock skips only the lock; a clean input → null",
			orderOk && inLockOnly && maintenanceRefusal(clean, false) === null && seq.every((s) => s === null || !CTRL.test(s)), J(seq));

		// ---- cleanReason ----
		const cr = {
			breaks: cleanReason("  swap the\r\nfan\u0085tray\u2028now\u2029 "), tabs: cleanReason("a\tb\u0007c"), two: cleanReason("ab"), three: cleanReason("abc"),
			k200: cleanReason("x".repeat(200)), k201: cleanReason("x".repeat(201)), padded: cleanReason("  ab  "), num: cleanReason(42), bidi: cleanReason("fan\u202etray"),
		};
		check("maintenance: cleanReason strips line breaks and C1/U+2028 and returns null for 2 or 201 characters",
			cr.breaks === "swap the fan tray now" && cr.tabs === "a b c" && cr.two === null && cr.three === "abc" && cr.k200 === "x".repeat(200)
			&& cr.k201 === null && cr.padded === null && cr.num === null && cr.bidi === "fan tray", J(cr));

		// ---- card texts ----
		const evil = ["guest-a\nINJECTED", "guest-b\u2028x", "guest-c\u0085y"];
		const po = maintenanceSummary("poweroff", "replace the\nPSU.", evil), rb = maintenanceSummary("reboot", "kernel update", ["guest-a", "guest-b"]);
		const gs = guestsUpSummary(PLAN, held), gf = guestsUpSummary(PLAN, st("f-flashed.json"));
		const noCtrl = [po, rb, gs, gf].every((s) => !CTRL.test(s));
		check("maintenance: the poweroff summary contains MAINT_POWEROFF_TEXT; neither summary contains a control character",
			noCtrl && po.startsWith("HOST MAINTENANCE (power off): ") && po.includes(MAINT_POWEROFF_TEXT)
			&& po.includes("if the host is unhealthy when it comes back, the guests stay down until you approve 'start guests'")
			&& po.includes("Approval starts it at once.") && po.includes("Reason: replace the PSU. ") && po.endsWith("Guests that go down: guest-a INJECTED, guest-b x, guest-c y")
			&& rb.startsWith("HOST MAINTENANCE (reboot): ") && !rb.includes(MAINT_POWEROFF_TEXT) && rb.includes("the XO VM last") && rb.includes("agent gateway last but one")
			&& rb.includes("Approval starts it at once.") && rb.includes("Reason: kernel update.") && rb.endsWith("Guests that go down: guest-a, guest-b")
			&& gs.includes(PLAN) && gs.endsWith(`Guests: ${ORDER.join(", ")}`) && gf.includes("fixture-h240-9.99"), J({ po, rb, gs }));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
