// maintenance-selftest.ts: checks for maintenance.ts (host maintenance cycles, roadmap 2.1, plan task 5). Offline and
// pure: the state files are the hand-written JSON Lines fixtures in fixtures/maintenance/ (the shapes of
// scripts/lib/cycle-state.py; task 10 cross-checks them against the writer), copied into a temporary folder of this
// process with mode 600 (git checks them out 644, which the reader refuses). Nothing here reads the live state folder.
// Called from broker.ts --selftest with the self-test's check().
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	cleanReason, cycleStatePath, FW_RESUME_LOOK_TEXT, guestsUpEligible, guestsUpRefusal, guestsUpSummary, MAINT_FINAL, MAINT_POWEROFF_TEXT,
	MAINT_PUSH_MAX, MAINT_PUSH_TITLE, MAINT_RESUME_GIVEUP_TEXT, MAINT_RESUME_MAX, MAINT_STEPS, maintenanceRefusal, maintenanceSummary,
	readCycleState, resumeDecision, type CycleState, type MaintGateInput,
} from "./maintenance.ts";
import { FW_PUSH_TITLE, processStart, pushSpec } from "./plans.ts";
import { status, world } from "./plans-selftest.ts";
import { quietHoursPlanChecks, quietHoursPureChecks } from "./quiet-hours-selftest.ts";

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
			// I1 (fix round 1): pkg_name and up_dir are "" until the package is on dom0; the record still reads.
			["f-host_back-nopkg.json", "firmware", "firmware", "host_back", false, true, false, null],
			// Task 4 review m1: what firmware-apply.sh really writes after a smart component's exit 0 (nothing to reboot):
			// "flashed" rc 0, then host_back at once, no host_rebooting. The other f-* fixtures past "flashed" carry rc 1.
			["f-host_back-rc0.json", "firmware", "firmware", "host_back", false, true, false, null],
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
			wrong.length === 0 && runOk && table.length === 24, wrong.join(" | ") || (rl.ok ? J(rl.st.run) : rl.why));

		// The rc-0 sequence on its own: the steps as the writer lays them down, and a broker restart there resumes the job
		// (ruling 8: from host_back a resumed firmware job reads the version back, starts the guests and checks).
		const rc0 = st("f-host_back-rc0.json");
		const fwRcRaw = readdirSync(FIX).filter((f) => f.startsWith("f-") && f !== "f-flashed.json" && f !== "f-host_back-rc0.json")
			.filter((f) => /"step":"flashed"[^\n]*"rc":0/.test(readFileSync(join(FIX, f), "utf8")));
		check("maintenance: a firmware rc-0 flash reads flashed -> host_back (no host_rebooting) and resumes; no other fixture shows rc 0 before a reboot",
			J(rc0.steps) === J(["recorded", "guests_down", "flashed", "host_back"]) && resumeDecision("host_firmware", rc0) === "resume" && fwRcRaw.length === 0,
			`${J(rc0.steps)} ${resumeDecision("host_firmware", rc0)} ${fwRcRaw.join()}`);

		// ---- Task 10: the writer and the reader agree ----
		// cycle-state.py (the scripts' only writer) lays a state file down with init, run and step; readCycleState must
		// read back the same steps, guests (order and names), run pid and start text (as processStart gives it, which the
		// broker compares against), and the firmware fields. A missing writer FAILS the check: the fixtures above are
		// hand-written, so without this the two sides could drift apart unnoticed.
		{
			const writer = join(HERE, "../../xcpng-migration/scripts/lib/cycle-state.py");
			const got: Record<string, unknown> = {};
			let ok = existsSync(writer);
			if (!ok) got.why = `missing: ${writer}`;
			const lay = (name: string, plan: string, rec: Record<string, unknown>, steps: string[][]) => {
				const sd = join(root, `xc_${name}`);
				mkdirSync(join(sd, "maintenance"), { recursive: true, mode: 0o700 });
				const f = cycleStatePath(sd, plan);
				const cs = (...a: string[]) => execFileSync("/usr/bin/python3", ["-I", writer, ...a], { encoding: "utf8", timeout: 15_000 });
				cs("init", f, J(rec));
				cs("run", f, String(process.pid));
				for (const s of steps) cs("step", f, ...s);
				return { sd, f };
			};
			const G = [
				{ uuid: "0a1b2c3d-0000-4000-8000-00000000000c", name: "guest zeta" },
				{ uuid: "0a1b2c3d-0000-4000-8000-00000000000a", name: "guest-alpha" },
				{ uuid: XO, name: "guest-xo" },
			];
			const base = { boot0: "11111111-2222-4333-8444-555555555555", xo_uuid: XO, agw_uuid: "", ap_prior: "on", guests: G };
			if (ok) {
				try {
					const pm = "p-hmcrosscheck01", pf = "p-hmcrosscheck02";
					const m = lay("m", pm, { job: "maintenance", mode: "poweroff", plan: pm, ...base }, [["guests_down"], ["host_off"], ["host_back"]]);
					const f = lay("f", pf, { job: "firmware", mode: "firmware", plan: pf, ...base, key: "fixture-h240-9.99", component: "h240", version: "9.99", pkg_name: "", up_dir: "" },
						[["guests_down"], ["flashed", "rc=1"], ["host_rebooting"], ["host_back"], ["guests_up"], ["checks_ok"], ["done", "guests_held=0"]]);
					const rm = readCycleState(m.sd, pm), rf = readCycleState(f.sd, pf);
					const want = processStart(process.pid);
					// host_off_at: the "at" the writer put on the host_off line
					const offAt = readFileSync(m.f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((o) => o.step === "host_off")?.at;
					got.m = rm.ok ? { steps: rm.st.steps, last: rm.st.last, final: rm.st.final, down: rm.st.reached_down, guests: rm.st.guests, run: rm.st.run, off: rm.st.host_off_at } : rm.why;
					got.f = rf.ok ? { steps: rf.st.steps, final: rf.st.final, held: rf.st.guests_held, key: rf.st.key, version: rf.st.version, run: rf.st.run?.pid } : rf.why;
					ok = rm.ok && rf.ok && typeof want === "string" && want.length > 0
						&& J(rm.st.steps) === J(["recorded", "guests_down", "host_off", "host_back"]) && rm.st.last === "host_back" && !rm.st.final && rm.st.reached_down
						&& rm.st.job === "maintenance" && rm.st.mode === "poweroff" && rm.st.plan === pm && J(rm.st.guests) === J(G)
						&& rm.st.run?.pid === process.pid && rm.st.run?.start === want && typeof offAt === "string" && rm.st.host_off_at === offAt
						&& J(rf.st.steps) === J(["recorded", "guests_down", "flashed", "host_rebooting", "host_back", "guests_up", "checks_ok", "done"])
						&& rf.st.final && !rf.st.guests_held && rf.st.key === "fixture-h240-9.99" && rf.st.version === "9.99" && rf.st.run?.pid === process.pid
						&& resumeDecision("host_maintenance", rm.st) === "resume" && resumeDecision("host_firmware", rf.st) === "none";
					got.want = want;
				} catch (e: any) { ok = false; got.why = String(e?.stdout ?? e?.message ?? e).slice(0, 300); }
			}
			check("maintenance: cycle-state.py and readCycleState agree (steps, guests, run pid and start text as processStart gives, firmware fields)", ok, J(got));
		}

		// ---- refusals of the reader ----
		const why = (r: ReturnType<typeof readCycleState>) => (r.ok ? "ok" : r.why);
		const res: Record<string, string> = {
			uuid: why(read("bad-uuid.json")), step: why(read("bad-step.json")), json: why(read("bad-json.json")),
			missing: why(readCycleState(join(root, "nowhere"), PLAN)), m644: why(read("m-done.json", 0o644)), m620: why(read("m-done.json", 0o620)),
		};
		// More shapes the writer never makes: an unknown key on a step line, a run line with an extra key, a plan id
		// that differs from the file name, a firmware record without its fields, a bad id argument, a symlink, > 1 MiB.
		const custom = (name: string, text: string) => { const sd = join(root, `c_${name}`); mkdirSync(join(sd, "maintenance"), { recursive: true, mode: 0o700 }); const f = cycleStatePath(sd, PLAN); writeFileSync(f, text, { mode: 0o600 }); return sd; };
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
			const sd = join(root, "c_link"); mkdirSync(join(sd, "maintenance"), { recursive: true, mode: 0o700 });
			symlinkSync(cycleStatePath(place("m-done.json"), PLAN), cycleStatePath(sd, PLAN));
			res.link = why(readCycleState(sd, PLAN));
		}
		check("maintenance: bad uuid, unknown step, a broken JSON line → invalid; no file → missing; a 0644 file → unreadable",
			res.uuid === "invalid" && res.step === "invalid" && res.json === "invalid" && res.missing === "missing" && res.m644 === "unreadable" && res.m620 === "unreadable"
			&& res.key === "invalid" && res.runkey === "invalid" && res.plan === "invalid" && res.fwkeys === "invalid" && res.badid === "invalid"
			&& res.big === "invalid" && res.link === "unreadable", J(res));

		// ---- fix round 1: the reader mirrors the writer's load rules and refuses what is not a plain state file ----
		{
			const fr: Record<string, string> = {};
			const r0 = JSON.parse(lines[0]);
			const rest = lines.slice(1);
			const doc = (first: unknown, more: string[] = rest) => [J(first), ...more].join("\n") + "\n";
			fr.torn = why(readCycleState(custom("torn", base.trimEnd()), PLAN)); // whole JSON, but no final newline: a cut write
			{
				// A 0xff byte inside a guest name: a lenient decode would read it as U+FFFD, a valid name, so only a fatal
				// UTF-8 decode refuses this file.
				const sd = custom("utf8", base), b = Buffer.from(base, "utf8"), i = b.indexOf("guest-zeta") + 6;
				writeFileSync(cycleStatePath(sd, PLAN), Buffer.concat([b.subarray(0, i), Buffer.from([0xff]), b.subarray(i)]), { mode: 0o600 });
				fr.utf8 = why(readCycleState(sd, PLAN));
			}
			fr.dupuuid = why(readCycleState(custom("dupuuid", doc({ ...r0, guests: [r0.guests[0], { ...r0.guests[1], uuid: r0.guests[0].uuid }] })), PLAN));
			fr.blank = why(readCycleState(custom("blank", doc({ ...r0, guests: [{ ...r0.guests[0], name: "   " }] })), PLAN));
			fr.empty = why(readCycleState(custom("emptyname", doc({ ...r0, guests: [{ ...r0.guests[0], name: "" }] })), PLAN));
			fr.rcstr = why(readCycleState(custom("rcstr", base + J({ step: "failed", at: "2026-12-11T11:00:00Z", rc: "1" }) + "\n"), PLAN));
			fr.start = why(readCycleState(custom("start", base + J({ run: { pid: 9, start: "Fri; rm" }, at: "2026-12-11T11:00:00Z" }) + "\n"), PLAN));
			fr.mflash = why(readCycleState(custom("mflash", base + J({ step: "flashed", at: "2026-12-11T11:00:00Z" }) + "\n"), PLAN));
			const f0 = JSON.parse(fwBase[0]), fdoc = (first: unknown, more: string[] = fwBase.slice(1)) => [J(first), ...more].join("\n") + "\n";
			fr.fhostoff = why(readCycleState(custom("fhostoff", fdoc(f0, [...fwBase.slice(1), J({ step: "host_off", at: "2026-12-11T11:00:00Z" })])), PLAN));
			fr.fcomp = why(readCycleState(custom("fcomp", fdoc({ ...f0, component: "nic" })), PLAN));
			fr.fupdir = why(readCycleState(custom("fupdir", fdoc({ ...f0, up_dir: "/etc" })), PLAN));
			fr.fpkg = why(readCycleState(custom("fpkg", fdoc({ ...f0, pkg_name: "evil.rpm" })), PLAN));
			fr.fkey = why(readCycleState(custom("fkey", fdoc({ ...f0, key: "Bad Key" })), PLAN));
			// The maintenance folder: a symlink to a good folder, and a folder with group/other bits, are both refused.
			{ const sd = join(root, "c_dirlink"); mkdirSync(sd, { recursive: true, mode: 0o700 }); symlinkSync(join(place("m-done.json"), "maintenance"), join(sd, "maintenance")); fr.dirlink = why(readCycleState(sd, PLAN)); }
			{ const sd = place("m-host_back.json"); chmodSync(join(sd, "maintenance"), 0o755); fr.dir755 = why(readCycleState(sd, PLAN)); chmodSync(join(sd, "maintenance"), 0o700); fr.dir700 = why(readCycleState(sd, PLAN)); }
			// I2: a FIFO at the state path. Read in a child process with a hard 10 s limit, so a regression shows as a FAIL
			// here instead of hanging the whole self-test (the broker's event loop in real life).
			{
				const sd = join(root, "c_fifo"); mkdirSync(join(sd, "maintenance"), { recursive: true, mode: 0o700 });
				execFileSync("/usr/bin/mkfifo", ["-m", "600", cycleStatePath(sd, PLAN)]);
				const mod = pathToFileURL(join(HERE, "maintenance.ts")).href;
				const code = `const m = await import(${J(mod)}); const r = m.readCycleState(${J(sd)}, ${J(PLAN)}); process.stdout.write(r.ok ? "ok" : r.why);`;
				const c = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { encoding: "utf8", timeout: 10_000 });
				fr.fifo = c.error || c.signal ? `hung or killed (${c.signal ?? c.error?.message})` : String(c.stdout).trim() || `no output (exit ${c.status})`;
			}
			const inv = ["torn", "utf8", "dupuuid", "blank", "empty", "rcstr", "start", "mflash", "fhostoff", "fcomp", "fupdir", "fpkg", "fkey"];
			check("maintenance: fix round 1: cut write, bad UTF-8, repeated uuid, blank name, string rc, bad run start, a step the job never writes and bad firmware fields → invalid; a symlinked or 755 maintenance folder and a FIFO → unreadable without hanging",
				inv.every((k) => fr[k] === "invalid") && fr.dirlink === "unreadable" && fr.dir755 === "unreadable" && fr.dir700 === "ok" && fr.fifo === "unreadable", J(fr));
		}

		// ---- what the writer may legitimately write and the reader must accept (fail closed only on real damage) ----
		{
			// Python's isoformat() writes "+00:00" for UTC; a cycle without an agent gateway records agw_uuid ""; a zero-width
			// space in an XO name label survives the writer (it strips only C0, DEL and C1). A newline in a name must not.
			const ZWSP = String.fromCharCode(0x200b), NL = String.fromCharCode(10);
			const r0 = JSON.parse(lines[0]);
			const no3 = readCycleState(custom("offset", [J({ ...r0, at: "2026-12-11T10:00:00+00:00" }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const no4 = readCycleState(custom("fraction", [J({ ...r0, at: "2026-12-11T10:00:00.5Z" }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const ok2 = readCycleState(custom("noagw", [J({ ...r0, agw_uuid: "" }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const ok3 = readCycleState(custom("zwsp", [J({ ...r0, guests: [{ ...r0.guests[0], name: `guest${ZWSP}-zeta` }, ...r0.guests.slice(1)] }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const no1 = readCycleState(custom("nlname", [J({ ...r0, guests: [{ ...r0.guests[0], name: `guest${NL}-zeta` }, ...r0.guests.slice(1)] }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const no2 = readCycleState(custom("badtz", [J({ ...r0, at: "2026-12-11T10:00:00+01:00" }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			const sumZw = ok3.ok ? guestsUpSummary(PLAN, ok3.st) : "";
			check("maintenance: the reader accepts an empty agw_uuid and a zero-width character in a name; refuses a newline in a name, any offset but Z and a fraction (the writer's stamp)",
				!no3.ok && !no4.ok && ok2.ok && ok3.ok && ok3.st.guests[0].name === `guest${ZWSP}-zeta` && !sumZw.includes(ZWSP)
				&& !no1.ok && no1.why === "invalid" && !no2.ok && no2.why === "invalid", J({ no3: no3.ok, no4: no4.ok, ok2: ok2.ok || ok2.detail, ok3: ok3.ok || ok3.detail, no1: no1.ok, no2: no2.ok }));
		}

		// ---- final review m7: the XO VM must be among the recorded guests (as cycle-state.py's load rule) ----
		{
			const r0 = JSON.parse(lines[0]);
			const noXo = readCycleState(custom("noxo", [J({ ...r0, guests: r0.guests.filter((g: any) => g.uuid !== r0.xo_uuid) }), ...lines.slice(1)].join("\n") + "\n"), PLAN);
			check("final review m7: a recorded line whose XO VM is not among the guests → invalid (the writer's own load refuses it, so a resume would only waste a slot)",
				!noXo.ok && noXo.why === "invalid" && noXo.detail === "line 1: the XO VM is not among the recorded guests" && r0.guests.some((g: any) => g.uuid === r0.xo_uuid),
				J(noXo.ok ? "ok" : [noXo.why, noXo.detail]));
		}

		// ---- resumeDecision: every step × both jobs × the three verbs (and an unknown verb) ----
		const steps = [...MAINT_STEPS, ...MAINT_FINAL];
		const mk = (job: "maintenance" | "firmware", last: string | null): CycleState => ({
			job, mode: job === "firmware" ? "firmware" : "reboot", plan: PLAN, steps: last ? ["recorded", last] : [], last,
			final: last !== null && MAINT_FINAL.includes(last), ended: last !== null && MAINT_FINAL.includes(last), reached_down: false, guests_held: false, guests: [], run: null, host_off_at: null });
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
			&& resumeDecision("host_firmware", st("f-flashed.json")) === "look" && resumeDecision("host_maintenance", st("m-held_unhealthy.json")) === "none"
			// I1: an empty-package firmware record at host_back resumes. M1: a stopped line followed by more lines never does.
			&& resumeDecision("host_firmware", st("f-host_back-nopkg.json")) === "resume"
			&& st("m-stopped-then-more.json").last === "guests_up" && st("m-stopped-then-more.json").ended === true
			&& resumeDecision("host_maintenance", st("m-stopped-then-more.json")) === "none" && resumeDecision("host_firmware", st("m-stopped-then-more.json")) === "none";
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
			/^the hardware monitor has no fresh reading of the host$/, /^10 VM\(s\) are paused, suspended or in an unknown power state \(frozen-0 x Suspended, .*frozen-7 x Paused\)/, /^SITE_XO_UUID is not set/, /not in XO's list/];
		const orderOk = want.every((re, i) => re.test(seq[i] ?? "")) && seq[9] === null && !(seq[6] ?? "").includes("frozen-8");
		const inLockOnly = maintenanceRefusal({ ...clean, lockHeld: "someone" }, true) === null && maintenanceRefusal({ ...clean, lockHeld: "someone", hw: null }, true) !== null;
		check("maintenance: maintenanceRefusal names each refusal in order; inLock skips only the lock; a clean input → null",
			orderOk && inLockOnly && maintenanceRefusal(clean, false) === null && seq.every((s) => s === null || !CTRL.test(s)), J(seq));
		// M4 (fix round 1): fail closed on types. Missing A1/A2 flags, a lower-case "paused", a power state the gate does
		// not know, a VM with none, a non-object entry and an empty lock text all refuse; lower-case "running" passes.
		{
			const g4 = {
				noflags: maintenanceRefusal({ ...clean, hw: { host_reachable: true } as any }, false),
				a1str: maintenanceRefusal({ ...clean, hw: { ...hwOk, a1_open: "no" as any } }, false),
				lower: maintenanceRefusal({ ...clean, vms: [...vms, { uuid: "0a1b2c3d-0000-4000-8000-000000000201", name: "guest-p", power_state: "paused" }] }, false),
				unknown: maintenanceRefusal({ ...clean, vms: [...vms, { uuid: "0a1b2c3d-0000-4000-8000-000000000202", name: "guest-u", power_state: "Migrating" }] }, false),
				nostate: maintenanceRefusal({ ...clean, vms: [...vms, { uuid: "0a1b2c3d-0000-4000-8000-000000000203", name: "guest-n" } as any] }, false),
				notobj: maintenanceRefusal({ ...clean, vms: [...vms, null as any] }, false),
				emptylock: maintenanceRefusal({ ...clean, lockHeld: "" }, false),
				gEmptyLock: guestsUpRefusal({ lockHeld: "", hw: hwOk }, held, "failed", false),
				gNoFlags: guestsUpRefusal({ lockHeld: null, hw: { host_reachable: true } as any }, held, "failed", false),
				lowerOk: maintenanceRefusal({ ...clean, vms: vms.map((v) => ({ ...v, power_state: v.power_state.toLowerCase() })) }, false),
				halted: maintenanceRefusal({ ...clean, vms: [...vms, { uuid: "0a1b2c3d-0000-4000-8000-000000000204", name: "guest-h", power_state: "Halted" }] }, false),
			};
			check("maintenance: fix round 1: the gates fail closed on missing or unknown hardware flags, power states and an empty lock text",
				/A1/.test(g4.noflags ?? "") && /A1/.test(g4.a1str ?? "") && /guest-p paused/.test(g4.lower ?? "") && /guest-u Migrating/.test(g4.unknown ?? "")
				&& /guest-n no state/.test(g4.nostate ?? "") && /1 VM\(s\)/.test(g4.notobj ?? "") && /^the operation lock is held: \(no holder text\)$/.test(g4.emptylock ?? "")
				&& /^the operation lock is held/.test(g4.gEmptyLock ?? "") && /A1/.test(g4.gNoFlags ?? "") && g4.lowerOk === null && g4.halted === null, J(g4));
		}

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
		// Final review m3 (and the T6 deferred minor): the start-guests card says when host-health has not passed or not run
		// since the host went down, and for firmware when the flash may not have finished; a cycle that never went down
		// (recorded) or ended done carries no warning. The job itself runs no host-health.
		{
			const w = (fx: string) => guestsUpSummary(PLAN, st(fx));
			const ws = { held: w("m-held_unhealthy.json"), off: w("m-host_off.json"), reb: w("m-host_rebooting.json"), back: w("m-host_back.json"), fflash: w("f-flashed.json"),
				fdown: w("f-guests_down.json"), rec: w("m-recorded.json"), done: w("m-done.json"), up: w("m-guests_up.json"),
				// held_unhealthy straight after host_off (XO's API never answered: health never ran), and a back-out that
				// restarted the guests (ended, guests_held false) from guests_down
				heldXo: guestsUpSummary(PLAN, { ...st("m-held_unhealthy.json"), steps: ["recorded", "guests_down", "host_off", "held_unhealthy"] }),
				backout: guestsUpSummary(PLAN, { ...st("m-guests_down.json"), steps: ["recorded", "guests_down", "failed"], last: "failed", final: true, ended: true, guests_held: false }) };
			check("final review m3: start-guests card warnings: held_unhealthy after host_back → 'host-health did NOT pass' (after host_off: 'not been checked'); stopped at host_off / host_rebooting / host_back → 'not been checked'; firmware at flashed or guests_down → also 'flash may not have finished'; recorded, guests_up, done and a back-out that restarted the guests → no warning; every card says no host-health is run",
				ws.held.includes("WARNING: host-health did NOT pass when the host came back") && !ws.held.includes("not been checked")
				&& ws.off.includes("WARNING: host health has not been checked since the host went down (the cycle stopped at host_off)") && !ws.off.includes("flash")
				&& ws.reb.includes("(the cycle stopped at host_rebooting)") && ws.back.includes("(the cycle stopped at host_back)")
				&& ws.fflash.includes("(the cycle stopped at flashed) and the firmware flash may not have finished") && ws.fdown.includes("the firmware flash may not have finished")
				&& !ws.rec.includes("WARNING") && !ws.done.includes("WARNING") && !ws.up.includes("WARNING")
				&& ws.heldXo.includes("(the cycle stopped at host_off)") && !ws.heldXo.includes("did NOT pass") && !ws.backout.includes("WARNING")
				&& Object.values(ws).every((x) => x.includes("no host-health check is run") && !CTRL.test(x)), J(ws));
		}
		// ---- Task 6 (roadmap 2.1): the broker verbs host_maintenance and host_guests_up, through plans.ts with world() ----
		// hostWorld: plans-selftest.ts world() plus the hardware monitor's flags (hs.hw), the XO VM's uuid "u-xo", a lock
		// reader that can report the monthly patch run, a recording push sender, and a stub host-maintenance.sh that prints
		// its arguments and then MAINT_OK <mode> (or MAINT_OK guests-up). Nothing here reaches a host or the live state.
		const hostWorld = (name: string, extra: Record<string, unknown> = {}) => {
			const hs = { hw: { running: true, enabled: true, last_complete_tick: new Date().toISOString(), findings: [] as any[], a1_open: false, a2_open: false, host_reachable: true as boolean | null } as any, patch: false };
			const sent: { prio: number; title: string; text: string }[] = [];
			const ref: { w?: any } = {};
			// Task 7 fix round 1 (review I1/M10): the fake lock judges staleness by its pid, as broker.ts lockJudge does: a
			// record whose pid is dead is free (taken over by the next claimant), so a plan that leaves its lock on a dead pid
			// is caught. lockSetPid answers whether the holder matched, as the real one does.
			const lockAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };
			const x = world(root, name, { deps: {
				hardwareStatus: () => hs.hw, xoUuid: "u-xo",
				lockHeld: () => (hs.patch ? "the monthly patch run is in progress" : ref.w?.lock && lockAlive(ref.w.lock.pid) ? `held by ${ref.w.lock.holder}` : null),
				lockAcquire: (h: string, _o: string, lo?: { kind?: string; vms?: string[] }) => {
					const cur = ref.w.lock;
					if (cur && lockAlive(cur.pid)) return { ok: false, reason: `held by ${cur.holder}` };
					ref.w.lock = { holder: h, pid: process.pid, ...(lo ? { opts: lo } : {}) };
					return { ok: true };
				},
				lockSetPid: (h: string, pid: number) => { if (ref.w.lock?.holder !== h) return false; ref.w.lock.pid = pid; return true; },
				push: async (prio: number, title: string, text: string) => { sent.push({ prio, title, text }); },
				...extra } });
			ref.w = x.w;
			writeFileSync(join(x.w.dir, "scripts", "host-maintenance.sh"), 'print -r -- "args $#  $*"\nif [[ $1 == guests-up ]]; then print -r -- "MAINT_OK guests-up"; else print -r -- "MAINT_OK $1"; fi\n');
			return { ...x, hs, sent };
		};
		/** A cycle plan file (hand-written, id PLAN) and, optionally, its state file from a fixture (600 in a 700 folder). */
		const cycle = (x: ReturnType<typeof hostWorld>, planStatus: string, fixture: string | null, verb = "host_maintenance") => {
			writeFileSync(join(x.w.dir, "plans", `${PLAN}.json`), J({ id: PLAN, key: "hm6-cycle", verb, args: {}, resolved: { mode: "poweroff", reason: "fixture", guests: [] }, summary: "fixture cycle",
				created: new Date().toISOString(), expires: new Date(Date.now() + 86400_000).toISOString(), status: planStatus }));
			const md = join(x.w.dir, "maintenance");
			mkdirSync(md, { recursive: true, mode: 0o700 }); chmodSync(md, 0o700);
			rmSync(cycleStatePath(x.w.dir, PLAN), { force: true });
			if (fixture) { copyFileSync(join(FIX, fixture), cycleStatePath(x.w.dir, PLAN)); chmodSync(cycleStatePath(x.w.dir, PLAN), 0o600); }
		};
		const guarded = async (name: string, f: () => Promise<void>) => { try { await f(); } catch (e: any) { check(`${name}: crashed`, false, String(e?.stack ?? e).slice(0, 400)); } };
		const created = (x: { pp: any; w: any }) => readdirOf(join(x.w.dir, "plans")).filter((f) => /^p-.*\.json$/.test(f) && f !== `${PLAN}.json`).length;
		const readdirOf = (d: string) => { try { return readdirSync(d); } catch { return [] as string[]; } };
		let hk = 0;
		const propose = (x: { pp: any }, args: unknown, extra: Record<string, unknown> = {}) => status(() => x.pp.create({ verb: "host_maintenance", args, key: `hm6-${++hk}`, ...extra }));

		await guarded("host_maintenance args", async () => {
			const H = hostWorld("hm6-args");
			const bad = [
				{ mode: "shutdown", reason: "fit a fan" }, { mode: ["reboot"], reason: "fit a fan" }, { mode: "Reboot", reason: "fit a fan" }, { reason: "fit a fan" },
				{ mode: "reboot" }, { mode: "reboot", reason: "ab" }, { mode: "reboot", reason: " \n\u0007 " }, { mode: "reboot", reason: "x".repeat(201) }, { mode: "reboot", reason: 42 },
				{ mode: "reboot", reason: "fit a fan", key: "x" }, ["reboot", "fit a fan"],
			];
			const got: string[] = [];
			for (const a of bad) got.push(await propose(H, a));
			check("host_maintenance: a bad mode, a missing/short/long reason and an extra key → 400", got.every((s) => s === "400") && created(H) === 0, got.join(","));
		});

		await guarded("host_maintenance refusals", async () => {
			const out: Record<string, string> = {};
			const ok = { mode: "reboot", reason: "fit a fan" };
			const H = hostWorld("hm6-ref");
			H.w.lock = { holder: "someone-else", pid: process.pid }; out.lock = await propose(H, ok); H.w.lock = undefined;
			H.hs.patch = true; out.patch = await propose(H, ok); H.hs.patch = false;
			const hw0 = H.hs.hw;
			H.hs.hw = null; out.nohw = await propose(H, ok);
			H.hs.hw = { ...hw0, a1_open: true }; out.a1 = await propose(H, ok);
			H.hs.hw = { ...hw0, a2_open: true }; out.a2 = await propose(H, ok);
			H.hs.hw = { ...hw0, host_reachable: false }; out.unreach = await propose(H, ok);
			H.hs.hw = { ...hw0, host_reachable: null }; out.off = await propose(H, ok);
			H.hs.hw = { ...hw0 }; delete H.hs.hw.host_reachable; out.noflag = await propose(H, ok);
			H.hs.hw = { ...hw0 }; delete H.hs.hw.a1_open; out.noA1 = await propose(H, ok);
			H.hs.hw = hw0;
			const n0 = created(H);
			// VM states and the XO VM: each in a fresh world (the world's VM list is cached until an execute invalidates it).
			for (const ps of ["Paused", "Suspended"]) { const P = hostWorld(`hm6-ref-${ps}`); P.w.src.find((v: any) => v.name === "lab-off").power_state = ps; out[ps] = await propose(P, ok); }
			const E = hostWorld("hm6-ref-noxouuid", { xoUuid: "" }); out.xoEmpty = await propose(E, ok);
			const N = hostWorld("hm6-ref-noxo"); N.w.src.splice(N.w.src.findIndex((v: any) => v.name === "xo"), 1); out.xoMissing = await propose(N, ok);
			const X = hostWorld("hm6-ref-xofail", { vms: async () => { throw new Error("XO down"); } }); out.xoDown = await propose(X, ok);
			check("host_maintenance: refused (409) for: lock held, patch run, no hardware status, A1, A2, host_reachable false, host_reachable null (a powered-off host), a Paused VM, a Suspended VM, xoUuid empty, XO VM not listed",
				Object.values(out).every((s) => s === "409") && n0 === 0, J(out));
		});

		await guarded("host_maintenance no firmware rules", async () => {
			const H = hostWorld("hm6-nofw", { backups: async () => { throw new Error("backups unreadable"); } });
			H.hs.hw = { ...H.hs.hw, findings: [{ key: "temp:ctrl", level: "alert" }, { key: "psu:1", level: "critical" }], last_complete_tick: "2026-01-01T00:00:00Z" };
			const s1 = await propose(H, { mode: "reboot", reason: "fit a fan" });
			check("host_maintenance: NOT refused for an alert finding or a stale backup (no firmware-only rules)", s1 === "ok", s1);
		});

		await guarded("host_maintenance resolved", async () => {
			const H = hostWorld("hm6-res");
			const pr = await H.pp.create({ verb: "host_maintenance", args: { mode: "reboot", reason: "  BIOS\ncooling  " }, key: "hm6-res-1", ttl_s: 60, as_owner: "ops" });
			const po = await H.pp.create({ verb: "host_maintenance", args: { mode: "poweroff", reason: "replace fan 2" }, key: "hm6-res-2", ttl_s: 999999 });
			const life = (p: any) => Date.parse(p.expires) - Date.parse(p.created);
			check("host_maintenance: resolved {mode, reason, guests}; always pending; ttl 24 h whatever ttl_s; the poweroff card holds the press-the-button sentence",
				J(pr.resolved) === J({ mode: "reboot", reason: "BIOS cooling", guests: ["lab-1", "sbx-a", "xo"] }) && pr.status === "pending" && po.status === "pending"
				&& Math.abs(life(pr) - 86400_000) < 5000 && Math.abs(life(po) - 86400_000) < 5000
				&& po.summary.includes(MAINT_POWEROFF_TEXT) && po.summary.includes("you press the power button when done; the agent then brings everything back")
				&& !pr.summary.includes(MAINT_POWEROFF_TEXT) && po.summary === maintenanceSummary("poweroff", "replace fan 2", ["lab-1", "sbx-a", "xo"]),
				J({ pr: pr.resolved, s: [pr.status, po.status], l: [life(pr), life(po)], po: po.summary }));
			const pend = H.sent.filter((x) => x.title === "Touch ID needed").map((x) => x.text);
			check("pending pushes: 'Touch ID needed: maintain the host (all guests go down)'",
				pend.length === 2 && pend.every((t) => t === "Touch ID needed: maintain the host (all guests go down)") && H.sent.filter((x) => x.title === "Touch ID needed").every((x) => x.prio === 0), J(H.sent));
		});

		await guarded("host_maintenance via", async () => {
			const H = hostWorld("hm6-via");
			const out: string[] = [];
			for (const how of ["policy", "none"]) {
				const p = await H.pp.create({ verb: "host_maintenance", args: { mode: "reboot", reason: "fit a fan" }, key: `hm6-via-${how}` });
				await H.pp.approve(p.id, H.signFor(p.id));
				H.edit(p.id, (j: any) => { if (how === "policy") j.decision.via = "policy"; else delete j.decision.via; });
				const s = await status(() => H.pp.execute(p.id));
				out.push(`${s} ${H.disk(p.id).status} ${H.disk(p.id).job ? "job" : "nojob"} ${H.w.lock ? "locked" : "free"}`);
			}
			check("host_maintenance: policy or no-via approval → denied at execute, nothing started", out.every((s) => s === "409 denied nojob free"), J(out));
		});

		await guarded("host_maintenance in-lock", async () => {
			const H = hostWorld("hm6-inlock");
			const approved = async (k: string) => { const p = await H.pp.create({ verb: "host_maintenance", args: { mode: "reboot", reason: "fit a fan" }, key: k }); await H.pp.approve(p.id, H.signFor(p.id)); return p.id; };
			const run = async (id: string) => { const s = await status(() => H.pp.execute(id)); return `${s} ${H.disk(id).status} ${H.disk(id).job ? "job" : "nojob"} ${H.w.lock ? "locked" : "free"}`; };
			const out: Record<string, string> = {};
			let id = await approved("hm6-il-1"); H.hs.hw = { ...H.hs.hw, a1_open: true }; out.a1 = await run(id); H.hs.hw = { ...H.hs.hw, a1_open: false };
			id = await approved("hm6-il-2"); H.hs.hw = { ...H.hs.hw, host_reachable: false }; out.unreach = await run(id); H.hs.hw = { ...H.hs.hw, host_reachable: true };
			id = await approved("hm6-il-3"); H.w.src.find((v: any) => v.name === "lab-off").power_state = "Running"; out.started = await run(id);
			H.w.src.find((v: any) => v.name === "lab-off").power_state = "Halted";
			id = await approved("hm6-il-4"); H.w.lock = { holder: "someone-else", pid: process.pid }; const l = await status(() => H.pp.execute(id)); out.held = `${l} ${H.disk(id).status}`; H.w.lock = undefined;
			check("host_maintenance: in-lock refusals (A1 opened, host_reachable turned false, a guest started) → denied, lock released, no job",
				out.a1 === "409 denied nojob free" && out.unreach === "409 denied nojob free" && out.started === "409 denied nojob free" && out.held === "423 approved", J(out));
		});

		await guarded("host_maintenance run", async () => {
			const H = hostWorld("hm6-run");
			const p = await H.pp.create({ verb: "host_maintenance", args: { mode: "reboot", reason: "fit a fan" }, key: "hm6-run-1" });
			await H.pp.approve(p.id, H.signFor(p.id));
			const ex = await H.pp.execute(p.id);
			const lk = structuredClone(H.w.lock);
			const dn = await H.waitJob(p.id);
			const first = readFileSync(join(H.w.dir, "plans", `${p.id}.log`), "utf8").split("\n")[0];
			// Settling: done ONLY on exit 0 AND the last line exactly MAINT_OK <this plan's mode>.
			let n = 0;
			const settled = async (mode: string, lines: string, exit: string) => {
				const q = await H.pp.create({ verb: "host_maintenance", args: { mode, reason: "fit a fan" }, key: `hm6-set-${++n}` });
				const log = join(H.w.dir, "plans", `${q.id}.log`), exitFile = join(H.w.dir, "plans", `${q.id}.exit`);
				writeFileSync(log, lines); writeFileSync(exitFile, exit);
				H.edit(q.id, (j: any) => { j.status = "executing"; j.job = { pid: process.pid, started: new Date().toISOString(), log, exitFile }; });
				await H.pp.poll(); return H.disk(q.id).status;
			};
			const s = [
				await settled("reboot", "steps\nMAINT_OK poweroff\n", "0\n"),
				await settled("reboot", "steps\nMAINT_OK reboot extra\n", "0\n"),
				await settled("reboot", "steps\nMAINT_FAILED reboot health: host-health did not pass\n", "0\n"),
				await settled("reboot", "steps\nMAINT_OK reboot\n", "1\n"),
				await settled("reboot", "steps\nMAINT_DRYRUN reboot nothing changed\n", "0\n"),
				await settled("reboot", "steps\nMAINT_OK guests-up\n", "0\n"),
				await settled("reboot", "steps\nMAINT_OK reboot\n", "0\n"),
				await settled("poweroff", "steps\nMAINT_OK poweroff\n", "0\n"),
			];
			check("host_maintenance: runs under a maintenance lock naming the guests; job args `reboot <id>`; done only on exactly `MAINT_OK reboot`",
				ex.status === "executing" && lk?.opts?.kind === "maintenance" && J(lk?.opts?.vms) === J(["lab-1", "sbx-a", "xo"]) && first === `args 2  reboot ${p.id}`
				&& dn.status === "done" && (dn.result as any)?.last_line === "MAINT_OK reboot" && H.w.lock === undefined
				&& s.join(",") === "failed,failed,failed,failed,failed,failed,done,done",
				J({ ex: ex.status, lk, first, dn: dn.status, r: dn.result, s }));
		});

		await guarded("host_guests_up", async () => {
			const out: Record<string, string> = {};
			const G = hostWorld("hm6-gu");
			const gu = (x: { pp: any }, args: unknown, k: string) => status(() => x.pp.create({ verb: "host_guests_up", args, key: k }));
			cycle(G, "failed", "m-held_unhealthy.json");
			out.badArgs = [await gu(G, {}, "g1"), await gu(G, { plan: PLAN, x: 1 }, "g2"), await gu(G, { plan: 5 }, "g3"), await gu(G, { plan: "bad" }, "g4"), await gu(G, [PLAN], "g4b")].join("/");
			out.noPlan = await gu(G, { plan: "p-hmfixture0009" }, "g5");
			cycle(G, "failed", null); out.missing = await gu(G, { plan: PLAN }, "g6");
			cycle(G, "executing", "m-held_unhealthy.json"); out.executing = await gu(G, { plan: PLAN }, "g7");
			cycle(G, "failed", "m-done.json"); out.done = await gu(G, { plan: PLAN }, "g8");
			cycle(G, "failed", "m-held_unhealthy.json", "host_firmware"); out.jobMismatch = await gu(G, { plan: PLAN }, "g8b");
			cycle(G, "failed", "m-held_unhealthy.json");
			G.hs.hw = { ...G.hs.hw, host_reachable: false }; out.unreach = await gu(G, { plan: PLAN }, "g9"); G.hs.hw = { ...G.hs.hw, host_reachable: true };
			G.w.lock = { holder: "someone-else", pid: process.pid }; out.lock = await gu(G, { plan: PLAN }, "g10"); G.w.lock = undefined;
			const refusedOk = out.badArgs === "400/400/400/400/400" && out.noPlan === "404" && ["missing", "executing", "done", "jobMismatch", "unreach", "lock"].every((k) => out[k] === "409");
			// XO down (its VM list throws) and a paused VM: the gate never reads XO's list.
			const X = hostWorld("hm6-gu-xo", { vms: async () => { throw new Error("XO down"); } });
			X.w.src.find((v: any) => v.name === "lab-off").power_state = "Paused";
			cycle(X, "failed", "m-held_unhealthy.json");
			const p = await X.pp.create({ verb: "host_guests_up", args: { plan: PLAN }, key: "hm6-gu-run" });
			await X.pp.approve(p.id, X.signFor(p.id));
			const ex = await X.pp.execute(p.id);
			const lk = structuredClone(X.w.lock);
			const dn = await X.waitJob(p.id);
			const first = readFileSync(join(X.w.dir, "plans", `${p.id}.log`), "utf8").split("\n")[0];
			// Settling: only MAINT_OK guests-up (never the cycle's mode).
			const settled = async (lines: string) => {
				const q = await X.pp.create({ verb: "host_guests_up", args: { plan: PLAN }, key: `hm6-gus-${++hk}` });
				const log = join(X.w.dir, "plans", `${q.id}.log`), exitFile = join(X.w.dir, "plans", `${q.id}.exit`);
				writeFileSync(log, lines); writeFileSync(exitFile, "0\n");
				X.edit(q.id, (j: any) => { j.status = "executing"; j.job = { pid: process.pid, started: new Date().toISOString(), log, exitFile }; });
				await X.pp.poll(); return X.disk(q.id).status;
			};
			const s = [await settled("MAINT_OK poweroff\n"), await settled("MAINT_OK guests-up extra\n"), await settled("MAINT_OK guests-up\n")];
			// Owner only, as host_maintenance: a policy approval is denied at execute and nothing starts.
			const q = await X.pp.create({ verb: "host_guests_up", args: { plan: PLAN }, key: "hm6-gu-pol" });
			await X.pp.approve(q.id, X.signFor(q.id)); X.edit(q.id, (j: any) => { j.decision.via = "policy"; });
			const pol = `${await status(() => X.pp.execute(q.id))} ${X.disk(q.id).status} ${X.disk(q.id).job ? "job" : "nojob"}`;
			const pend = X.sent.filter((x) => x.title === "Touch ID needed").map((x) => x.text);
			check("host_guests_up: args {plan} only; refused for a missing state, a cycle still executing, a done state, host_reachable false; NOT refused when XO is down or a VM is paused (its gate ignores XO's list); guests taken from the state file; job args `guests-up <cycle> <id>`; done only on `MAINT_OK guests-up`",
				refusedOk && p.status === "pending" && Math.abs(Date.parse(p.expires) - Date.parse(p.created) - 86400_000) < 5000
				&& J(p.resolved) === J({ plan: PLAN, job: "maintenance", mode: "poweroff", guests: ORDER }) && p.summary === guestsUpSummary(PLAN, st("m-held_unhealthy.json"))
				&& ex.status === "executing" && lk?.opts?.kind === "maintenance" && J(lk?.opts?.vms) === J(ORDER)
				&& first === `args 3  guests-up ${PLAN} ${p.id}` && dn.status === "done" && X.w.lock === undefined
				&& s.join(",") === "failed,failed,done" && pol === "409 denied nojob" && pend[0] === "Touch ID needed: start the guests after maintenance",
				J({ out, r: p.resolved, ex: ex.status, lk, first, dn: dn.status, s, pol, pend: pend[0] }));
		});

		await guarded("maintenance pushes", async () => {
			const H = hostWorld("hm6-push");
			const p = await H.pp.create({ verb: "host_maintenance", args: { mode: "reboot", reason: "fit a fan" }, key: "hm6-push-1" });
			H.sent.length = 0;
			const log = join(H.w.dir, "plans", `${p.id}.log`), exitFile = join(H.w.dir, "plans", `${p.id}.exit`);
			writeFileSync(log, "PUSH maintenance: guests shutting down\nPUSH! maintenance FAILED: health\n" + Array.from({ length: 45 }, (_, i) => `PUSH host still off: guests are down ${i}`).join("\n") + "\nMAINT_OK reboot\n");
			writeFileSync(exitFile, "0\n");
			H.edit(p.id, (j: any) => { j.status = "executing"; j.job = { pid: process.pid, started: new Date().toISOString(), log, exitFile }; });
			await H.pp.poll();
			const d = H.disk(p.id);
			check("pushes: host_maintenance PUSH lines go out titled 'Host maintenance', PUSH! at priority 2; at most 40 per plan; host_firmware's title and cap unchanged",
				H.sent.length === 40 && H.sent.every((x) => x.title === "Host maintenance") && H.sent[0].prio === 0 && H.sent[0].text === "maintenance: guests shutting down"
				&& H.sent[1].prio === 2 && H.sent[1].text === "maintenance FAILED: health" && d.pushes?.sent === 40 && d.status === "done"
				&& J(pushSpec("host_firmware")) === J({ title: "Firmware update", max: 10 }) && J(pushSpec("host_guests_up")) === J({ title: MAINT_PUSH_TITLE, max: MAINT_PUSH_MAX })
				&& pushSpec("patch_vm") === null && pushSpec("vm_exec") === null,
				J({ n: H.sent.length, first: H.sent.slice(0, 2), pushes: d.pushes, status: d.status }));
		});

		// ---- Task 7 (roadmap 2.1): resume after a Mac restart, Stop, the auto-proposed "start guests" card, firmware resume ----
		await task7Checks(check, { root, hostWorld, guarded });

		// ---- Quiet hours (owner's rule, 2026-12-12): no host restart 21:30-09:00; covered plans are held, not refused ----
		quietHoursPureChecks(check);
		await quietHoursPlanChecks(check, { hostWorld, guarded });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** Task 7 (roadmap 2.1): the broker's side of a Mac restart (resume), Stop, the auto-proposed "start guests" card and the
 *  firmware resume, through plans.ts with the Task 6 hostWorld(). Every job is a stub script in the world's own folder; a
 *  "dead wrapper" is the pid of a child that has already exited; a "live run pid" is this process (with its real start
 *  time). Nothing here reaches a host, the live state folder or the live lock. */
async function task7Checks(check: Check, ctx: { root: string; hostWorld: (name: string, extra?: Record<string, unknown>) => any; guarded: (name: string, f: () => Promise<void>) => Promise<void> }) {
	const { hostWorld, guarded } = ctx;
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	/** A pid that no longer runs: a child that has exited and been reaped. */
	const deadPid = () => spawnSync("/usr/bin/true").pid as number;
	/** A process's start time exactly as plans.ts processStart and cycle-state.py read it. */
	const lstart = (pid: number) => String(spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" } }).stdout ?? "").trim();
	/** The writer's stamp: whole seconds, Z (the reader refuses a fraction). */
	const stamp = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
	const holderOf = (id: string) => `broker-plan:${id}`;
	const FIX_RUN = '"pid":4242,"start":"Fri Dec 11 10:00:00 2026"';
	/** The cycle state file of plan `id`: a fixture with its plan id replaced, its run line pointing at `run` (default: a dead
	 *  pid), plus extra lines; mode 600 in a 700 folder, as the writer leaves it. */
	const writeState = (x: any, id: string, fixture: string, run?: { pid: number; start: string }, extra: string[] = []) => {
		const r = run ?? { pid: deadPid(), start: "Thu Jan  1 00:00:00 1970" };
		let text = readFileSync(join(FIX, fixture), "utf8").split(PLAN).join(id).split(FIX_RUN).join(`"pid":${r.pid},"start":${J(r.start)}`);
		for (const l of extra) text += `${l}\n`;
		const md = join(x.w.dir, "maintenance");
		mkdirSync(md, { recursive: true, mode: 0o700 }); chmodSync(md, 0o700);
		const f = cycleStatePath(x.w.dir, id);
		writeFileSync(f, text); chmodSync(f, 0o600);
	};
	/** A plan file written by hand (verb, status and extra fields as given). */
	const planFile = (x: any, id: string, verb: string, planStatus: string, extra: Record<string, unknown> = {}) => {
		writeFileSync(join(x.w.dir, "plans", `${id}.json`), J({ id, key: `hm7-${id}`, verb, args: {}, resolved: { mode: "poweroff", reason: "fixture", guests: [] }, summary: `fixture ${verb}`,
			created: new Date().toISOString(), expires: new Date(Date.now() + 86400_000).toISOString(), status: planStatus, ...extra }));
	};
	/** Turn a proposed plan into one the broker ran before a Mac restart: executing (or `st`), approved by passkey, its job
	 *  wrapper dead, no exit file, and the plan's own old lock record left behind (unless `lock` is false). */
	const orphan = (x: any, id: string, more: Record<string, unknown> = {}, lock = true) => {
		const log = join(x.w.dir, "plans", `${id}.log`), exitFile = join(x.w.dir, "plans", `${id}.exit`);
		writeFileSync(log, "the first run's lines\n");
		x.edit(id, (j: any) => {
			j.status = "executing"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "owner (abcd:abcd:abcd:abcd)", via: "passkey" };
			j.job = { pid: deadPid(), pidStart: "Thu Jan  1 00:00:00 1970", started: new Date().toISOString(), log, exitFile }; Object.assign(j, more);
		});
		if (lock) x.w.lock = { holder: holderOf(id), pid: deadPid(), opts: { kind: "maintenance" } };
	};
	const waitFor = async (f: string, ms = 10_000) => { for (let i = 0; i < ms / 50 && !existsSync(f); i++) await sleep(50); return existsSync(f); };
	const waitText = async (f: string, re: RegExp, ms = 10_000) => { for (let i = 0; i < ms / 50; i++) { if (existsSync(f) && re.test(readFileSync(f, "utf8"))) return true; await sleep(50); } return false; };
	const plansDir = (x: any) => join(x.w.dir, "plans");
	const r1 = (x: any, id: string, n = 1) => ({ log: join(plansDir(x), `${id}.r${n}.log`), exit: join(plansDir(x), `${id}.r${n}.exit`) });
	/** host-maintenance.sh for resume tests: prints its arguments; a resume ends MAINT_OK poweroff after one PUSH line. */
	const resumeStub = (x: any) => writeFileSync(join(x.w.dir, "scripts", "host-maintenance.sh"),
		'print -r -- "args $#  $*"\nif [[ $1 == resume ]]; then print -r -- "PUSH host back: starting guests"; print -r -- "MAINT_OK poweroff"; else print -r -- "MAINT_OK $1"; fi\n');
	const propose = async (x: any, mode = "poweroff") => (await x.pp.create({ verb: "host_maintenance", args: { mode, reason: "fit a fan" }, key: `hm7-${mode}-${Math.random().toString(36).slice(2, 10)}` })).id as string;

	await guarded("t7 resume", async () => {
		const H = hostWorld("hm7-resume");
		resumeStub(H);
		const id = await propose(H);
		orphan(H, id, { pushes: { offset: 999, sent: 5 } });
		writeState(H, id, "m-host_off.json");
		await H.pp.poll();
		const d1 = H.disk(id), lk = structuredClone(H.w.lock);
		const ended = await waitFor(r1(H, id).exit);
		await H.pp.poll();
		const d2 = H.disk(id);
		const first = existsSync(r1(H, id).log) ? readFileSync(r1(H, id).log, "utf8").split("\n")[0] : "";
		check("resume: executing host_maintenance, wrapper pid dead, state host_off → resuming, lock re-taken kind maintenance, job `resume <id>` logging to <id>.r1.log, pushes offset 0 sent kept; settles done on `MAINT_OK poweroff`",
			d1.status === "resuming" && d1.resumes === 1 && String(d1.job?.log).endsWith(`${id}.r1.log`) && String(d1.job?.exitFile).endsWith(`${id}.r1.exit`)
			&& J(d1.pushes) === J({ offset: 0, sent: 5 }) && lk?.holder === holderOf(id) && lk?.opts?.kind === "maintenance" && J(lk?.opts?.vms) === J(ORDER)
			&& ended && first === `args 2  resume ${id}` && d2.status === "done" && d2.result?.last_line === "MAINT_OK poweroff" && H.w.lock === undefined
			&& d2.pushes?.sent === 6 && H.sent.some((s: any) => s.text === "host back: starting guests" && s.title === MAINT_PUSH_TITLE)
			&& H.w.logs.some((l: string) => l.startsWith("Plan resuming**") && l.includes(id)),
			J({ d1: { s: d1.status, r: d1.resumes, log: d1.job?.log, pushes: d1.pushes }, lk, first, d2: { s: d2.status, r: d2.result, pushes: d2.pushes } }));
	});

	await guarded("t7 not resumable", async () => {
		const H = hostWorld("hm7-noresume");
		resumeStub(H);
		const ids: Record<string, string> = {};
		for (const [k, fx] of [["done", "m-done.json"], ["failed", "m-failed.json"], ["missing", null], ["invalid", "bad-json.json"], ["stoppedThenMore", "m-stopped-then-more.json"]] as const) {
			ids[k] = await propose(H);
			orphan(H, ids[k], {}, false);
			if (fx) writeState(H, ids[k], fx);
		}
		H.w.lock = undefined;
		await H.pp.poll();
		await sleep(300);
		const out = Object.entries(ids).map(([k, id]) => { const d = H.disk(id); return `${k}:${d.status}:${existsSync(r1(H, id).log) ? "r1" : "-"}:${d.result === undefined ? "noresult" : "result"}:${d.job?.finished ? "fin" : "-"}`; });
		const look = H.sent.filter((x: any) => x.prio === 2);
		check("resume: final state, missing state, invalid state → interrupted (as before); fix round 1 (M3): only the invalid file sends one priority-2 look push, fixed text",
			out.every((o) => o.endsWith(":interrupted:-:noresult:fin")) && H.w.lock === undefined
			&& look.length === 1 && look[0].text === "host cycle interrupted and its state file is unreadable: look at the host" && look[0].title === MAINT_PUSH_TITLE
			&& Object.values(ids).every((id) => H.w.logs.some((l: string) => l.startsWith(`Plan interrupted** \`${id}\``) && l.includes("Exit none (process gone)"))), J(out));
	});

	await guarded("t7 live run pid", async () => {
		const H = hostWorld("hm7-live");
		resumeStub(H);
		const id = await propose(H);
		orphan(H, id);
		writeState(H, id, "m-host_off.json", { pid: process.pid, start: lstart(process.pid) });
		await H.pp.poll(); await H.pp.poll();
		await sleep(200);
		const d = H.disk(id);
		const said = H.w.notes.filter((n: string) => n.includes(id) && n.includes("the job wrapper is gone but its script still runs")).length;
		// Fix round 1 (I1): the lock record is pointed at the live script, so with the liveness rule it stays held.
		check("Review Focus 4: a live run pid in the state file blocks the resume (status stays executing, no job started); the lock now names the script's pid",
			d.status === "executing" && !existsSync(r1(H, id).log) && !d.resumes && H.w.lock?.holder === holderOf(id) && H.w.lock?.pid === process.pid && said === 1, J({ s: d.status, lock: H.w.lock, said }));
	});

	await guarded("t7 lock held", async () => {
		const H = hostWorld("hm7-lockheld");
		resumeStub(H);
		const id = await propose(H);
		orphan(H, id, {}, false);
		writeState(H, id, "m-host_off.json");
		H.w.lock = { holder: "someone-else", pid: process.pid };
		await H.pp.poll(); await H.pp.poll();
		await sleep(200);
		const held = H.disk(id), lockThen = H.w.lock?.holder, noJob = !existsSync(r1(H, id).log);
		H.w.lock = undefined;
		await H.pp.poll();
		const started = H.disk(id), lk = structuredClone(H.w.lock);
		await waitFor(r1(H, id).exit);
		await H.pp.poll();
		const fin = H.disk(id);
		check("Review Focus 5: lock held at resume (by a DIFFERENT holder): stays resuming, no job; released → next poll starts it",
			held.status === "resuming" && !held.resumes && noJob && String(held.job?.log).endsWith(`${id}.log`) && lockThen === "someone-else"
			&& started.status === "resuming" && started.resumes === 1 && lk?.holder === holderOf(id) && fin.status === "done",
			J({ held: [held.status, held.resumes, held.job?.log], lockThen, started: [started.status, started.resumes], lk, fin: fin.status }));
	});

	await guarded("t7 own lock", async () => {
		const out: string[] = [];
		for (const live of [false, true]) {
			const H = hostWorld(`hm7-ownlock-${live}`);
			resumeStub(H);
			const id = await propose(H);
			orphan(H, id);
			// with a live owner pid, the job's wrapper pid is reused too (this process, another start time): the realistic
			// case after a Mac restart
			if (live) H.edit(id, (j: any) => { j.job.pid = process.pid; });
			// the plan's own old record: its dead wrapper's pid, or a pid now reused by a live process (this one)
			H.w.lock = { holder: holderOf(id), pid: live ? process.pid : deadPid(), opts: { kind: "maintenance" } };
			writeState(H, id, "m-host_off.json");
			await H.pp.poll();
			const d = H.disk(id), lk = structuredClone(H.w.lock);
			await waitFor(r1(H, id).exit); await H.pp.poll();
			out.push(`${d.status}:${d.resumes}:${lk?.holder === holderOf(id) ? "own" : "other"}:${lk?.pid === d.job?.pid ? "newpid" : "oldpid"}:${H.disk(id).status}`);
		}
		check("resume: the plan's own old lock record (dead wrapper pid, or a pid now reused by a live process) is released, then re-taken",
			out.every((o) => o === "resuming:1:own:newpid:done"), J(out));
	});

	await guarded("t7 resume max", async () => {
		const H = hostWorld("hm7-max");
		resumeStub(H);
		const id = await propose(H);
		orphan(H, id, { resumes: 3 });
		writeState(H, id, "m-host_off.json");
		H.sent.length = 0;
		await H.pp.poll(); await H.pp.poll();
		await sleep(100);
		const d = H.disk(id);
		const pushes = H.sent.filter((s: any) => s.text === MAINT_RESUME_GIVEUP_TEXT);
		// The plan ends interrupted with the guests possibly down, so the "start guests" card follows (its Touch ID push is
		// the only other one).
		check("resume: after 3 resumes → interrupted and one priority-2 push MAINT_RESUME_GIVEUP_TEXT",
			d.status === "interrupted" && !existsSync(r1(H, id, 4).log) && pushes.length === 1 && pushes[0].prio === 2 && pushes[0].title === MAINT_PUSH_TITLE
			&& H.sent.filter((s: any) => s.prio === 2).length === 1 && H.sent.filter((s: any) => s.title !== "Touch ID needed").length === 1 && H.w.lock === undefined,
			J({ s: d.status, sent: H.sent }));
	});

	// ---- firmware ----
	const FWCAT = {
		"ilo4-2.82": { component: "ilo4", match: { redfish_id: "SystemBMC" }, version: "2.82", package: { file: "firmware-ilo4-2.82-1.1.i386.rpm", folder: "fwpp-gen9/current", sha256: "a".repeat(64), size: 1000 },
			signer: "b".repeat(40), signature_checked: "2026-12-10", method: "ilo-uri", reboot: "none", image: "ilo4_282.bin", description: "iLO 4 2.82" },
	};
	const fwWorld = (name: string) => {
		const x = hostWorld(name, { firmware: { catalogue: () => structuredClone(FWCAT), runningVersion: async () => "2.70 May 07 2019" },
			backups: async () => ({ jobs: [{ name: "vm-nightly", kind: "vm" }], recent_runs: [{ job: "vm-nightly", status: "success", started: new Date(Date.now() - 3600_000).toISOString() }] }) });
		writeFileSync(join(x.w.dir, "scripts", "firmware-apply.sh"), 'print -r -- "args $# $1 $2"\nprint -r -- "env ${FWAPPLY_PLAN_ID:-none} ${FWAPPLY_RESUME:-none}"\nprint -r -- "FIRMWARE_OK $1 2.82"\n');
		return x;
	};
	const proposeFw = async (x: any) => (await x.pp.create({ verb: "host_firmware", args: { key: "ilo4-2.82" }, key: `hm7-fw-${Math.random().toString(36).slice(2, 10)}` })).id as string;

	await guarded("t7 firmware env", async () => {
		const F = fwWorld("hm7-fw-env");
		const id = await proposeFw(F);
		await F.pp.approve(id, F.signFor(id));
		await F.pp.execute(id);
		const d = await F.waitJob(id);
		const lines = readFileSync(join(plansDir(F), `${id}.log`), "utf8").split("\n");
		check("firmware: executeFirmware passes FWAPPLY_PLAN_ID; the stub's first line is still `args 2 <key> <sha>`",
			lines[0] === `args 2 ilo4-2.82 ${"a".repeat(64)}` && lines[1] === `env ${id} none` && d.status === "done", J({ lines: lines.slice(0, 3), s: d.status }));
	});

	await guarded("t7 firmware resume", async () => {
		const out: Record<string, string> = {};
		const sent: Record<string, any[]> = {};
		for (const [k, fx] of [["host_back", "f-host_back.json"], ["flashed", "f-flashed.json"], ["recorded", "f-recorded.json"]] as const) {
			const F = fwWorld(`hm7-fw-${k}`);
			const id = await proposeFw(F);
			orphan(F, id);
			writeState(F, id, fx);
			F.sent.length = 0;
			await F.pp.poll();
			const d1 = F.disk(id), lk = structuredClone(F.w.lock);
			const ran = await waitFor(r1(F, id).exit, k === "flashed" ? 300 : 10_000);
			await F.pp.poll();
			const d2 = F.disk(id);
			const lines = ran ? readFileSync(r1(F, id).log, "utf8").split("\n") : [];
			out[k] = `${d1.status}:${lk?.opts?.kind ?? "-"}:${J(lk?.opts?.vms ?? null)}:${lines[0] ?? "-"}:${lines[1] ?? "-"}:${d2.status}:${d2.result?.last_line ?? "-"}`.split(id).join("ID");
			sent[k] = F.sent;
		}
		const sha = "a".repeat(64);
		const resumed = (k: string) => out[k] === `resuming:maintenance:${J(ORDER)}:args 2 ilo4-2.82 ${sha}:env ID 1:done:FIRMWARE_OK ilo4-2.82 2.82`;
		check("firmware resume: state host_back → resuming with env FWAPPLY_RESUME=1 and FWAPPLY_PLAN_ID (the stub prints them), done on FIRMWARE_OK; state flashed → interrupted + priority-2 push FW_RESUME_LOOK_TEXT; state recorded → resumed",
			resumed("host_back") && resumed("recorded") && out.flashed === "interrupted:-:null:-:-:interrupted:-"
			&& sent.flashed.length === 1 && sent.flashed[0].prio === 2 && sent.flashed[0].title === FW_PUSH_TITLE && sent.flashed[0].text === FW_RESUME_LOOK_TEXT,
			J({ out, sent: sent.flashed }));
	});

	// ---- Stop ----
	/** host-maintenance.sh for Stop tests: traps USR1, the owner's Stop (fix round 1, I3: writes a marker next to itself and
	 *  exits 7), else runs for ~30 s. */
	const termStub = (x: any) => writeFileSync(join(x.w.dir, "scripts", "host-maintenance.sh"),
		'trap \'print -r -- usr1 > ${0:A:h}/term-$2.mark; exit 7\' USR1\nprint -r -- "started"\ninteger i=0\nwhile (( i < 300 )); do sleep 0.1; i=i+1; done\nprint -r -- "MAINT_OK $1"\n');
	const runCycle = async (x: any, mode = "reboot") => {
		const id = await propose(x, mode);
		await x.pp.approve(id, x.signFor(id));
		await x.pp.execute(id);
		return id;
	};
	const mark = (x: any, id: string) => join(x.w.dir, "scripts", `term-${id}.mark`);

	await guarded("t7 stop", async () => {
		const H = hostWorld("hm7-stop");
		termStub(H);
		const id = await runCycle(H);
		writeState(H, id, "m-guests_down.json"); // a state file whose run pid is dead: the target must be the wrapper's child
		const up = await waitText(join(plansDir(H), `${id}.log`), /started/);
		const v = H.pp.stop(id, "owner (console)");
		const got = await waitFor(mark(H, id), 5000);
		const exitOk = await waitText(join(plansDir(H), `${id}.exit`), /^7\s*$/, 5000);
		const d = H.disk(id);
		await H.pp.poll();
		const fin = H.disk(id);
		check("stop: host_maintenance executing → SIGTERM reaches the script (the stub traps TERM and writes a marker); the wrapper is not signalled; p.stop recorded; no passkey asked",
			up && v.status === "executing" && got && exitOk && d.stop?.by === "owner (console)" && typeof d.stop?.at === "string" && fin.status === "failed" && H.w.lock === undefined
			&& H.w.logs.some((l: string) => l.includes(id) && l.includes("Stop requested by owner (console)")),
			J({ up, v: v.status, got, exitOk, stop: d.stop, fin: fin.status }));
	});

	await guarded("t7 stop before recorded", async () => {
		const H = hostWorld("hm7-stop-early");
		termStub(H);
		const id = await runCycle(H);
		const up = await waitText(join(plansDir(H), `${id}.log`), /started/);
		const noState = !existsSync(cycleStatePath(H.w.dir, id));
		const v = H.pp.stop(id, "a\nlong\u0085name " + "x".repeat(80));
		const got = await waitFor(mark(H, id), 5000);
		const exitOk = await waitText(join(plansDir(H), `${id}.exit`), /^7\s*$/, 5000);
		const d = H.disk(id);
		await H.pp.poll();
		check("Stop before recorded reaches the script: a stub that traps TERM and has written no state file yet still gets the TERM (found as the wrapper's child)",
			up && noState && v.status === "executing" && got && exitOk && d.stop?.by.length === 60 && !/[\u0000-\u001f\u007f-\u009f]/.test(d.stop?.by) && H.disk(id).status === "failed",
			J({ up, noState, got, exitOk, stop: d.stop }));
	});

	await guarded("t7 stop wrapper gone", async () => {
		const H = hostWorld("hm7-stop-orphan");
		termStub(H);
		const id = await runCycle(H);
		await waitText(join(plansDir(H), `${id}.log`), /started/);
		const wrapper = H.disk(id).job.pid as number;
		const ps = String(spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", env: { LC_ALL: "C" } }).stdout ?? "");
		const script = ps.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).find((m) => m && Number(m[2]) === wrapper && m[3].includes("host-maintenance.sh"));
		const spid = script ? Number(script[1]) : 0;
		writeState(H, id, "m-guests_down.json", { pid: spid, start: lstart(spid) });
		process.kill(wrapper, "SIGKILL"); // someone killed the wrapper: the script runs on
		await sleep(200);
		const v = H.pp.stop(id);
		const got = await waitFor(mark(H, id), 5000);
		await sleep(200);
		await H.pp.poll();
		const d = H.disk(id);
		// Final review I2 (changed deliberately from "the next poll ends it interrupted"): the script ended on the Stop with no
		// final line and the cycle is before its power action, so the next poll RESUMES it (the resume backs out and the
		// Stop request, kept with its pid cleared, is re-sent to the new script once its run line appears).
		const nw = d.job?.pid as number | undefined;
		const r1log = await waitFor(r1(H, id).log, 5000); // the wrapper's shell creates the log just after the spawn
		check("stop: wrapper gone → the state file's live run pid gets the Stop; by defaults to 'owner'; the next poll resumes it (final review I2), the Stop request kept for the new script",
			spid > 0 && v.status === "executing" && got && d.stop?.by === "owner" && d.stop?.pid === undefined && d.status === "resuming" && d.resumes === 1 && r1log,
			J({ spid, got, stop: d.stop, s: d.status, r: d.resumes, r1log }));
		// The resumed stub writes no run line (so the Stop is never re-sent to it) and would run ~30 s: end it and its wrapper.
		if (nw) {
			const kids = String(spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "").split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter((x) => x[1] === nw).map((x) => x[0]);
			for (const k of kids) { try { process.kill(k, "SIGKILL"); } catch {} }
			try { process.kill(nw, "SIGKILL"); } catch {}
		}
	});

	await guarded("t7 stop retry", async () => {
		const H = hostWorld("hm7-stop-retry");
		termStub(H);
		const id = await runCycle(H);
		const up = await waitText(join(plansDir(H), `${id}.log`), /started/);
		// A Stop recorded while no script could be found yet (no pid): the next poll finds the script and sends the TERM once.
		H.edit(id, (j: any) => { j.stop = { at: new Date().toISOString(), by: "owner" }; });
		await H.pp.poll();
		const pid1 = H.disk(id).stop?.pid;
		const got = await waitFor(mark(H, id), 5000);
		await H.pp.poll();
		const pid2 = H.disk(id).stop?.pid;
		check("stop: a Stop recorded before any script was found is sent by the next poll, once (stop.pid set and kept)",
			up && typeof pid1 === "number" && pid1 !== H.disk(id).job?.pid && got && pid2 === pid1, J({ up, pid1, pid2, got }));
	});

	await guarded("t7 stop refused", async () => {
		const H = hostWorld("hm7-stop-409");
		planFile(H, "p-hm7stopfw001", "host_firmware", "executing");
		planFile(H, "p-hm7stopgu001", "host_guests_up", "executing");
		planFile(H, "p-hm7stopdone1", "host_maintenance", "done");
		planFile(H, "p-hm7stoppend1", "host_maintenance", "pending");
		const got = [
			await status(() => H.pp.stop("p-hm7stopfw001", "owner")), await status(() => H.pp.stop("p-hm7stopgu001", "owner")),
			await status(() => H.pp.stop("p-hm7stopdone1", "owner")), await status(() => H.pp.stop("p-hm7stoppend1", "owner")),
			await status(() => H.pp.stop("p-hm7nosuchone", "owner")),
		];
		const untouched = ["p-hm7stopfw001", "p-hm7stopgu001", "p-hm7stopdone1", "p-hm7stoppend1"].every((id) => H.disk(id).stop === undefined);
		check("stop: host_firmware, host_guests_up, a done plan → 409", got.join(",") === "409,409,409,409,404" && untouched, got.join(","));
	});

	await guarded("t7 stop resuming", async () => {
		// Final review I2 (controller's ruling, supersedes fix round 1's M1; this check changed deliberately): a Stop on a
		// plan whose cycle has not passed its power action no longer ends it interrupted. The resume starts (it never sends
		// a power action from guests_down: it backs out), and the Stop is re-sent once to the NEW script after its own run
		// line appears; the script then ends stopped (host-maintenance-stubtest R12).
		const H = hostWorld("hm7-stop-resuming");
		writeFileSync(join(H.w.dir, "scripts", "host-maintenance.sh"), [
			'cnt=${0:A:h}/usr1-$2.count; f=${0:A:h}/../maintenance/$2.json',
			'if [[ $1 == resume ]]; then',
			"  trap 'print -r -- usr1 >> $cnt' USR1",
			"  s=$(LC_ALL=C TZ=UTC /bin/ps -o lstart= -p $$ | /usr/bin/sed 's/^ *//;s/ *$//')",
			'  print -r -- "{\\"run\\":{\\"pid\\":$$,\\"start\\":\\"$s\\"},\\"at\\":\\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\\"}" >> $f',
			'  integer i=0; while (( i < 30 )); do sleep 0.1; i=i+1; done',
			'fi', 'print -r -- "MAINT_FAILED reboot stopped: stop requested while the resumed job backed out"', 'exit 1', ''].join("\n"));
		const id = await propose(H);
		orphan(H, id, {}, false);
		writeState(H, id, "m-guests_down.json");
		H.w.lock = { holder: "someone-else", pid: process.pid };
		await H.pp.poll();
		const before = H.disk(id).status;
		const v = H.pp.stop(id, "owner (console)");
		H.w.lock = undefined;
		await H.pp.poll();
		const d1 = H.disk(id);
		let sentTo: number | undefined;
		for (let i = 0; i < 40 && sentTo === undefined; i++) { await sleep(100); await H.pp.poll(); sentTo = H.disk(id).stop?.pid; }
		const rs = readCycleState(H.w.dir, id);
		await waitFor(r1(H, id).exit, 8000);
		await H.pp.poll();
		const cntFile = join(H.w.dir, "scripts", `usr1-${id}.count`);
		const n = existsSync(cntFile) ? readFileSync(cntFile, "utf8").trim().split("\n").length : 0;
		const d = H.disk(id);
		check("final review I2: a Stop on a resuming plan before the power action (guests_down) → the resume starts (not interrupted), the Stop is re-sent exactly once to the new script after its run line, the plan settles from the script's own last line",
			before === "resuming" && v.status === "resuming" && d1.status === "resuming" && d1.resumes === 1 && d1.stop?.by === "owner (console)" && existsSync(r1(H, id).log)
			&& rs.ok && sentTo === rs.st.run?.pid && n === 1 && d.status === "failed" && d.result?.error !== "stopped by the owner before it resumed",
			J({ before, v: v.status, d1: [d1.status, d1.resumes, d1.stop], sentTo, n, s: d.status, r: d.result }));
	});

	// ---- fix round 1 ----
	await guarded("t7f1 stop after power action", async () => {
		const H = hostWorld("hm7f1-stop-late");
		resumeStub(H);
		const id = await propose(H);
		orphan(H, id, { stop: { at: new Date().toISOString(), by: "owner", pid: 12345 } });
		writeState(H, id, "m-host_off.json");
		await H.pp.poll();
		const d = H.disk(id);
		await waitFor(r1(H, id).exit); await H.pp.poll();
		check("fix round 1 (M1): a Stop recorded before the Mac restarted does not block the resume once the cycle has passed its power action (host_off)",
			d.status === "resuming" && d.resumes === 1 && H.disk(id).status === "done", J({ s: d.status, r: d.resumes, fin: H.disk(id).status }));
	});

	await guarded("t7f1 no run line", async () => {
		const H = hostWorld("hm7f1-norun");
		resumeStub(H);
		const id = await propose(H);
		orphan(H, id);
		writeState(H, id, "m-guests_down.json");
		const f = cycleStatePath(H.w.dir, id);
		writeFileSync(f, readFileSync(f, "utf8").split("\n").filter((l) => !l.startsWith('{"run"')).join("\n")); chmodSync(f, 0o600);
		await H.pp.poll();
		await sleep(200);
		const d = H.disk(id);
		check("fix round 1 (M2): no run line in the state file → interrupted, never resumed (nothing proves the script dead)",
			d.status === "interrupted" && !existsSync(r1(H, id).log) && /recorded itself/.test(d.result?.error ?? "") && H.w.lock === undefined, J({ s: d.status, r: d.result }));
	});

	await guarded("t7f1 resume window", async () => {
		const H = hostWorld("hm7f1-window");
		// a resume that runs for a while without writing its own run line (the window right after a resume starts)
		writeFileSync(join(H.w.dir, "scripts", "host-maintenance.sh"), 'print -r -- "args $#  $*"\nif [[ $1 == resume ]]; then integer i=0; while (( i < 300 )); do sleep 0.1; i=i+1; done; fi\nprint -r -- "MAINT_OK poweroff"\n');
		const id = await propose(H);
		orphan(H, id);
		writeState(H, id, "m-host_off.json");
		await H.pp.poll();
		const up = await waitText(r1(H, id).log, /args/);
		const wrapper = H.disk(id).job.pid as number;
		const ps = String(spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", env: { LC_ALL: "C" } }).stdout ?? "");
		const m = ps.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).find((x) => x && Number(x[2]) === wrapper && x[3].includes("host-maintenance.sh"));
		const spid = m ? Number(m[1]) : 0;
		process.kill(wrapper, "SIGKILL"); // the resumed job's wrapper dies; its script runs on and has written no run line yet
		await sleep(200);
		await H.pp.poll(); await H.pp.poll();
		const d = H.disk(id), lk = structuredClone(H.w.lock);
		if (spid) { try { process.kill(spid, "SIGKILL"); } catch { /* already gone */ } }
		check("fix round 1 (M2): right after a resume starts (the state's run line is still the dead earlier run), a killed wrapper with a live script → no second resume; the lock names the script",
			up && spid > 0 && d.status === "resuming" && d.resumes === 1 && !existsSync(r1(H, id, 2).log) && lk?.holder === holderOf(id) && lk?.pid === spid, J({ up, spid, s: d.status, r: d.resumes, lk }));
	});

	await guarded("t7f1 save before start", async () => {
		const H = hostWorld("hm7f1-savefirst");
		resumeStub(H);
		const id = await propose(H);
		orphan(H, id);
		writeState(H, id, "m-host_off.json");
		chmodSync(plansDir(H), 0o500); // the plan record cannot be written
		let threw = false;
		try { await H.pp.poll(); } catch { threw = true; }
		chmodSync(plansDir(H), 0o700);
		await sleep(200);
		const d1 = H.disk(id), lock1 = H.w.lock, noJob = !existsSync(r1(H, id).log);
		await H.pp.poll();
		const d2 = H.disk(id);
		await waitFor(r1(H, id).exit); await H.pp.poll();
		check("fix round 1 (I2): a resume whose attempt cannot be saved starts nothing and releases the lock; the next poll (save works) resumes once",
			threw && noJob && d1.status === "executing" && !d1.resumes && lock1 === undefined && d2.status === "resuming" && d2.resumes === 1 && H.disk(id).status === "done",
			J({ threw, noJob, d1: [d1.status, d1.resumes], lock1, d2: [d2.status, d2.resumes], fin: H.disk(id).status }));
	});

	await guarded("t7f1 concurrent polls", async () => {
		const H = hostWorld("hm7f1-concurrent");
		resumeStub(H);
		const id = await propose(H);
		orphan(H, id);
		writeState(H, id, "m-host_off.json");
		await Promise.all([H.pp.poll(), H.pp.poll(), H.pp.poll()]);
		const d = H.disk(id);
		await waitFor(r1(H, id).exit); await H.pp.poll();
		check("fix round 1 (M10): three concurrent poll() calls with a resumable plan start exactly one job",
			d.resumes === 1 && existsSync(r1(H, id).log) && !existsSync(r1(H, id, 2).log) && H.disk(id).status === "done", J({ r: d.resumes, fin: H.disk(id).status }));
	});

	await guarded("t7f1 one cycle at a time", async () => {
		const H = hostWorld("hm7f1-onecycle");
		resumeStub(H);
		const a = await propose(H);
		orphan(H, a, {}, false);
		writeState(H, a, "m-host_off.json");
		const b = await propose(H, "reboot");
		await H.pp.approve(b, H.signFor(b));
		H.w.lock = { holder: "someone-else", pid: process.pid };
		await H.pp.poll(); // a waits in resuming
		H.w.lock = undefined; // the lock frees before a's next poll
		const got = await status(() => H.pp.execute(b));
		const db = H.disk(b);
		check("fix round 1 (M4): a host_maintenance plan cannot start while another host plan is resuming (423, stays approved, no job)",
			H.disk(a).status === "resuming" && got === "423" && db.status === "approved" && !db.job, J({ a: H.disk(a).status, got, b: db.status }));
	});

	await guarded("t7f1 second stop", async () => {
		const H = hostWorld("hm7f1-stop2");
		termStub(H);
		const id = await runCycle(H);
		await waitText(join(plansDir(H), `${id}.log`), /started/);
		const v1 = H.pp.stop(id, "owner (console)");
		const v2 = H.pp.stop(id, "owner (CLI)");
		const sent = H.w.notes.filter((n: string) => n.includes(id) && n.includes("SIGUSR1")).length;
		await waitFor(mark(H, id), 5000);
		await waitText(join(plansDir(H), `${id}.exit`), /^7\s*$/, 5000);
		await H.pp.poll();
		check("fix round 1 (M10): a second stop() records nothing new and does not signal again",
			typeof v1.stop?.pid === "number" && v2.stop?.pid === v1.stop?.pid && v2.stop?.by === "owner (console)" && sent === 1, J({ v1: v1.stop, v2: v2.stop, sent }));
	});

	// ---- fix round 2 ----
	await guarded("t7f2 lock taken over", async () => {
		const H = hostWorld("hm7f2-takeover");
		resumeStub(H);
		const id = await propose(H);
		orphan(H, id);
		writeState(H, id, "m-host_off.json", { pid: process.pid, start: lstart(process.pid) }); // the script lives
		H.w.lock = { holder: "someone-else", pid: process.pid }; // took the stale record over before the poll
		await H.pp.poll(); await H.pp.poll();
		const lk1 = structuredClone(H.w.lock);
		const unprot = H.w.notes.filter((n: string) => n.includes(id) && n.includes("could NOT be moved")).length;
		const okBefore = H.w.notes.filter((n: string) => n.includes(id) && n.includes("the lock now names the script")).length;
		H.w.lock = undefined; // the other holder finished
		await H.pp.poll();
		const lk2 = structuredClone(H.w.lock);
		const okAfter = H.w.notes.filter((n: string) => n.includes(id) && n.includes("the lock now names the script")).length;
		check("fix round 2 (I-A): a lock record taken over before the poll → 'unprotected' noted once, no success note; once free the lock is re-taken and names the script",
			lk1?.holder === "someone-else" && unprot === 1 && okBefore === 0 && lk2?.holder === holderOf(id) && lk2?.pid === process.pid && okAfter === 1 && H.disk(id).status === "executing",
			J({ lk1, unprot, okBefore, lk2, okAfter }));
	});

	await guarded("t7f2 stop survives resume", async () => {
		const H = hostWorld("hm7f2-stop-resume");
		// the resumed script records its own run line, counts every SIGUSR1 and runs ~3 s
		writeFileSync(join(H.w.dir, "scripts", "host-maintenance.sh"), [
			'cnt=${0:A:h}/usr1-$2.count; f=${0:A:h}/../maintenance/$2.json',
			'if [[ $1 == resume ]]; then',
			"  trap 'print -r -- usr1 >> $cnt' USR1",
			"  s=$(LC_ALL=C TZ=UTC /bin/ps -o lstart= -p $$ | /usr/bin/sed 's/^ *//;s/ *$//')",
			'  print -r -- "{\\"run\\":{\\"pid\\":$$,\\"start\\":\\"$s\\"},\\"at\\":\\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\\"}" >> $f',
			'  integer i=0; while (( i < 30 )); do sleep 0.1; i=i+1; done',
			'fi', 'print -r -- "MAINT_OK poweroff"', ''].join("\n"));
		const id = await propose(H);
		orphan(H, id, { stop: { at: "2026-12-11T10:00:00.000Z", by: "owner (console)", pid: 12345 } });
		writeState(H, id, "m-host_off.json");
		await H.pp.poll();
		const d1 = H.disk(id);
		let sentTo: number | undefined;
		for (let i = 0; i < 40 && sentTo === undefined; i++) { await sleep(100); await H.pp.poll(); sentTo = H.disk(id).stop?.pid; }
		const rs = readCycleState(H.w.dir, id);
		await waitFor(r1(H, id).exit, 8000);
		await H.pp.poll();
		const cntFile = join(H.w.dir, "scripts", `usr1-${id}.count`);
		const n = existsSync(cntFile) ? readFileSync(cntFile, "utf8").trim().split("\n").length : 0;
		check("fix round 2 (I-B): a Stop recorded before the Mac restarted survives a resume past the power action: stop.pid cleared at resume (request kept), then exactly one SIGUSR1 to the NEW script, after its run line appears",
			d1.status === "resuming" && d1.stop?.pid === undefined && d1.stop?.by === "owner (console)" && rs.ok && sentTo === rs.st.run?.pid && n === 1,
			J({ d1: [d1.status, d1.stop], sentTo, run: rs.ok ? rs.st.run : null, n }));
	});

	await guarded("t7f2 exit 143", async () => {
		const H = hostWorld("hm7f2-143");
		resumeStub(H);
		const out: string[] = [];
		for (const fx of ["m-host_off.json", "m-failed.json"]) {
			const id = await propose(H);
			orphan(H, id, {}, false);
			writeFileSync(join(plansDir(H), `${id}.exit`), "143\n"); // the wrapper lived to write the code of a TERMed script
			writeState(H, id, fx);
			await H.pp.poll();
			await waitFor(r1(H, id).exit, fx === "m-failed.json" ? 300 : 10_000);
			await H.pp.poll();
			out.push(`${fx}:${H.disk(id).status}:${H.disk(id).resumes ?? 0}`);
			H.w.lock = undefined;
		}
		check("fix round 2 (M-C): exit 143 with no final state line → resumed (not failed); exit 143 after a final line → failed",
			out.join(" ") === "m-host_off.json:done:1 m-failed.json:failed:0", out.join(" "));
	});

	await guarded("t7f2 missing state, live script", async () => {
		const H = hostWorld("hm7f2-missing-live");
		writeFileSync(join(H.w.dir, "scripts", "host-maintenance.sh"), 'integer i=0; while (( i < 50 )); do sleep 0.1; i=i+1; done\n');
		const id = await propose(H);
		orphan(H, id);
		// a decoy naming the script and the id with other tokens (a shell line), and the real script with exact tokens
		const decoy = spawn("/bin/zsh", ["-c", "sleep 5", "host-maintenance.sh", "resume", id], { stdio: "ignore" });
		await H.pp.poll();
		const onlyDecoy = H.disk(id).status;
		const id2 = await propose(H);
		orphan(H, id2);
		const real = spawn("/bin/zsh", [join(H.w.dir, "scripts", "host-maintenance.sh"), "resume", id2], { stdio: "ignore" });
		await sleep(300);
		await H.pp.poll();
		const d2 = H.disk(id2), lk = structuredClone(H.w.lock);
		try { decoy.kill("SIGKILL"); } catch {} try { real.kill("SIGKILL"); } catch {}
		check("fix round 2 (M-D, M-E): no state file and only a decoy process (same words, other tokens) → interrupted; no state file but the plan's script running (exact tokens) → kept, lock pointed at it",
			onlyDecoy === "interrupted" && d2.status === "executing" && lk?.holder === holderOf(id2) && lk?.pid === real.pid, J({ onlyDecoy, d2: d2.status, lk, real: real.pid }));
	});

	// ---- Task 10: deferred Task 7 review items N1, N2, N3 ----
	await guarded("t10 stop pending, wrapper gone", async () => {
		const H = hostWorld("hm10-stop-orphan");
		termStub(H);
		const id = await runCycle(H);
		await waitText(join(plansDir(H), `${id}.log`), /started/);
		const wrapper = H.disk(id).job.pid as number;
		const ps = String(spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", env: { LC_ALL: "C" } }).stdout ?? "");
		const script = ps.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).find((m) => m && Number(m[2]) === wrapper && m[3].includes("host-maintenance.sh"));
		const spid = script ? Number(script[1]) : 0;
		writeState(H, id, "m-guests_down.json", { pid: spid, start: lstart(spid) });
		process.kill(wrapper, "SIGKILL"); // the wrapper dies; the script runs on
		await sleep(200);
		// A Stop recorded but never delivered (stop.pid unset), as after a resume or a Stop pressed when no script was found.
		H.edit(id, (j: any) => { j.stop = { at: new Date().toISOString(), by: "owner (console)" }; });
		await H.pp.poll();
		const got = await waitFor(mark(H, id), 5000);
		const d = H.disk(id);
		check("N1: a pending Stop reaches the live script when the wrapper is dead (kept for a live script → SIGUSR1 to it; stop.pid saved)",
			spid > 0 && got && d.stop?.pid === spid && H.w.notes.some((n: string) => n.includes(id) && n.includes("SIGUSR1")), J({ spid, got, stop: d.stop, s: d.status }));
	});

	await guarded("t10 stop unsendable", async () => {
		const H = hostWorld("hm10-stop-unsent");
		// the resumed job runs ~3 s and never writes its own run line
		writeFileSync(join(H.w.dir, "scripts", "host-maintenance.sh"), 'if [[ $1 == resume ]]; then integer i=0; while (( i < 30 )); do sleep 0.1; i=i+1; done; fi\nprint -r -- "MAINT_OK poweroff"\n');
		const id = await propose(H);
		orphan(H, id);
		writeState(H, id, "m-host_off.json");
		await H.pp.poll(); // resumed: run 1, a live wrapper
		const d1 = H.disk(id);
		// ps did not answer when the resumed job started: no pidStart. Then the owner presses Stop.
		H.edit(id, (j: any) => { delete j.job.pidStart; });
		const v = H.pp.stop(id, "owner (console)");
		await H.pp.poll(); await H.pp.poll();
		const d2 = H.disk(id);
		const notes = H.w.notes.filter((n: string) => n.includes(id) && n.includes("cannot be sent")).length;
		await waitFor(r1(H, id).exit, 8000); await H.pp.poll();
		check("N2: a resumed job with no recorded wrapper start → the Stop is never sent; said once in the broker log and on the plan (stop.unsent)",
			d1.status === "resuming" && d1.resumes === 1 && v.stop?.pid === undefined && d2.stop?.pid === undefined && typeof d2.stop?.unsent === "string" && /cannot be sent/.test(d2.stop.unsent) && notes === 1,
			J({ d1: [d1.status, d1.resumes], v: v.stop, d2: d2.stop, notes }));
	});

	await guarded("t10 missing state re-take", async () => {
		const H = hostWorld("hm10-missing-retake");
		writeFileSync(join(H.w.dir, "scripts", "host-maintenance.sh"), 'integer i=0; while (( i < 50 )); do sleep 0.1; i=i+1; done\n');
		const id = await propose(H);
		orphan(H, id);
		H.w.lock = undefined; // the plan's lock record is gone (released or taken over and freed): it must be taken again
		const real = spawn("/bin/zsh", [join(H.w.dir, "scripts", "host-maintenance.sh"), "resume", id], { stdio: "ignore" });
		await sleep(300);
		await H.pp.poll();
		const d = H.disk(id), lk = structuredClone(H.w.lock);
		try { real.kill("SIGKILL"); } catch {}
		const want = d.resolved?.guests ?? [];
		check("N3: no state file, live script, lock taken again → the lock names the plan's recorded guests (resolved.guests), not an empty list",
			d.status === "executing" && lk?.holder === holderOf(id) && lk?.pid === real.pid && want.length > 0 && J(lk?.opts?.vms) === J(want), J({ s: d.status, lk, want }));
	});

	// ---- the auto-proposed "start guests" card ----
	const cards = (x: any) => readdirSync(plansDir(x)).filter((f) => /^p-.*\.json$/.test(f)).map((f) => x.disk(f.slice(0, -5))).filter((p: any) => p.verb === "host_guests_up");
	const ended = (x: any, id: string, planStatus: string) => x.edit(id, (j: any) => {
		const now = new Date().toISOString();
		j.status = planStatus; j.job = { pid: deadPid(), started: now, finished: now, exit: planStatus === "failed" ? 1 : undefined, log: join(plansDir(x), `${id}.log`), exitFile: join(plansDir(x), `${id}.exit`) };
	});

	await guarded("t7 auto-proposal", async () => {
		const H = hostWorld("hm7-auto");
		const id = await propose(H);
		ended(H, id, "failed");
		writeState(H, id, "m-held_unhealthy.json");
		H.hs.hw = { ...H.hs.hw, host_reachable: false };
		await H.pp.poll();
		const whileDown = cards(H).length;
		H.hs.hw = { ...H.hs.hw, host_reachable: true };
		await H.pp.poll();
		const one = cards(H);
		await H.pp.poll();
		const stillOne = cards(H).length;
		const c1 = H.disk(id);
		// the card expires unapproved (and 24 h have passed since it was made): a second one, suffix -2
		H.edit(one[0].id, (j: any) => { j.expires = new Date(Date.now() - 1000).toISOString(); });
		H.edit(id, (j: any) => { j.guests_up_at = new Date(Date.now() - 25 * 3600_000).toISOString(); });
		await H.pp.poll();
		const two = cards(H), c2 = H.disk(id);
		const second = two.find((p: any) => p.id !== one[0]?.id);
		check("auto-proposal: a failed host_maintenance with held_unhealthy → one pending host_guests_up with key console-guests-up-<id>; a second poll adds none; while host_reachable is false none is made, and one is made after; when the card expires, a second one (suffix -2) is made",
			whileDown === 0 && one.length === 1 && one[0].status === "pending" && one[0].key === `console-guests-up-${id}` && J(one[0].args) === J({ plan: id })
			&& stillOne === 1 && c1.guests_up_plan === one[0].id && typeof c1.guests_up_at === "string"
			&& two.length === 2 && second?.key === `console-guests-up-${id}-2` && second?.status === "pending" && c2.guests_up_plan === second?.id,
			J({ whileDown, one: one.map((p: any) => [p.key, p.status]), stillOne, two: two.map((p: any) => [p.key, p.status]), c2: [c2.guests_up_plan, c2.guests_up_at] }));
	});

	await guarded("t7 auto-proposal scope", async () => {
		const H = hostWorld("hm7-auto-scope");
		const out: Record<string, number> = {};
		// a back-out that restarted the guests (final failed line, guests_held false): no card
		const backout = await propose(H); ended(H, backout, "failed");
		writeState(H, backout, "m-guests_down.json", undefined, [J({ step: "failed", at: stamp(), guests_held: false })]);
		// a cycle that ended done: no card
		const done = await propose(H); ended(H, done, "done"); writeState(H, done, "m-done.json");
		// a firmware cycle held down: never auto-proposed
		planFile(H, "p-hm7autofw001", "host_firmware", "failed", { job: { pid: deadPid(), started: stamp(), finished: new Date().toISOString(), log: "x", exitFile: "y" } });
		writeState(H, "p-hm7autofw001", "f-host_back.json", undefined, [J({ step: "failed", at: stamp(), guests_held: true })]);
		// finished 30 days ago, guests still held: a card (final review I6: no 7-day end; this case changed deliberately)
		const old = await propose(H); ended(H, old, "failed"); writeState(H, old, "m-held_unhealthy.json");
		H.edit(old, (j: any) => { j.job.finished = new Date(Date.now() - 30 * 86400_000).toISOString(); });
		// an interrupted plan (the broker gave up: no final line) that reached guests_down: a card (Task 5's M6)
		const intr = await propose(H); ended(H, intr, "interrupted"); writeState(H, intr, "m-host_off.json");
		await H.pp.poll(); await H.pp.poll();
		for (const p of cards(H)) { const k = String((p.args as any).plan); out[k] = (out[k] ?? 0) + 1; }
		check("auto-proposal: none for a back-out that restarted the guests, a done cycle or a firmware cycle; one for an interrupted cycle with no final line that reached guests_down, and (final review I6) one for a held cycle that ended 30 days ago",
			Object.keys(out).length === 2 && out[intr] === 1 && out[old] === 1, J({ out, intr, old }));
	});

	// ---- final review (2026-12-11): I1, I5, I6, m4, m10 ----
	/** A ps that cannot answer (exit 1, no output), as a ps that timed out under login load looks to the broker. */
	const psFail = join(ctx.root, "fin-ps-fail.sh");
	writeFileSync(psFail, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	chmodSync(psFail, 0o755);
	const aliveP = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

	await guarded("fin I1 ps fails: no signal", async () => {
		const H = hostWorld("fin-i1", { psCmd: psFail });
		// An unrelated process that has the old run line's pid (pid reuse after a Mac restart). It does not trap SIGUSR1, so
		// a Stop sent to it would END it.
		const victim = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
		await sleep(100);
		const vpid = victim.pid as number;
		try {
			// (a) the dead-wrapper path (resumeOrInterrupt → liveScript): a pending Stop and a run line naming the victim
			const a = await propose(H);
			orphan(H, a, { stop: { at: new Date().toISOString(), by: "owner (console)" } });
			const lockBefore = structuredClone(H.w.lock);
			writeState(H, a, "m-host_off.json", { pid: vpid, start: "Thu Jan  1 00:00:00 1970" });
			await H.pp.poll(); await H.pp.poll();
			await sleep(200);
			const da = H.disk(a);
			// (b) the owner's Stop pressed directly (stop() → stopTarget's run-line branch)
			const b = await propose(H);
			orphan(H, b, {}, false);
			writeState(H, b, "m-host_off.json", { pid: vpid, start: "Thu Jan  1 00:00:00 1970" });
			const vb = H.pp.stop(b, "owner (console)");
			await sleep(200);
			const alive = aliveP(vpid) && victim.exitCode === null && victim.signalCode === null;
			const said = H.w.notes.filter((x: string) => x.includes(a) && x.includes("process list could not be read")).length;
			check("final review I1: a ps that cannot answer proves nothing: the pending Stop is not sent to the run line's pid (an unrelated live process stays alive), the lock is not pointed at it, the plan is neither resumed nor ended; a Stop pressed then is recorded but not sent",
				alive && da.status === "executing" && da.stop?.pid === undefined && !existsSync(r1(H, a).log) && H.w.lock?.pid !== vpid && J(H.w.lock) === J(lockBefore) && said === 1
				&& vb.stop?.pid === undefined && H.disk(b).stop?.pid === undefined && !H.w.notes.some((x: string) => x.includes("SIGUSR1")),
				J({ alive, a: [da.status, da.stop], lock: H.w.lock, said, b: vb.stop }));
		} finally { try { victim.kill("SIGKILL"); } catch {} }
	});

	await guarded("fin I1 ps answers: proven target", async () => {
		// The same set-up with a ps that answers: the run line's start differs from the victim's, so it is proven NOT the
		// script (a reused pid): nothing is signalled and the cycle resumes.
		const H = hostWorld("fin-i1-ok");
		resumeStub(H);
		const victim = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
		await sleep(100);
		const vpid = victim.pid as number;
		try {
			const a = await propose(H);
			orphan(H, a, { stop: { at: new Date().toISOString(), by: "owner (console)" } });
			writeState(H, a, "m-host_off.json", { pid: vpid, start: "Thu Jan  1 00:00:00 1970" });
			await H.pp.poll();
			const d = H.disk(a);
			await waitFor(r1(H, a).exit, 8000); await sleep(100);
			check("final review I1: with ps answering, a reused pid (other start time) is proven gone: not signalled (still alive), the cycle resumes",
				aliveP(vpid) && victim.signalCode === null && d.status === "resuming" && d.resumes === 1, J({ s: d.status, r: d.resumes, sig: victim.signalCode }));
		} finally { try { victim.kill("SIGKILL"); } catch {} }
	});

	await guarded("fin I5 guests-up one cycle", async () => {
		const H = hostWorld("fin-i5");
		resumeStub(H);
		// cycle A waits in resuming (another holder's lock); cycle C is held, with its start-guests card approved
		const a = await propose(H);
		orphan(H, a, {}, false);
		writeState(H, a, "m-host_off.json");
		const c = await propose(H);
		ended(H, c, "failed");
		writeState(H, c, "m-held_unhealthy.json");
		const q = await H.pp.create({ verb: "host_guests_up", args: { plan: c }, key: "fin-i5-gu" });
		await H.pp.approve(q.id, H.signFor(q.id));
		H.w.lock = { holder: "someone-else", pid: process.pid };
		await H.pp.poll();
		H.w.lock = undefined; // the lock frees before A's next poll
		const got = await status(() => H.pp.execute(q.id));
		const dq = H.disk(q.id);
		check("final review I5: host_guests_up cannot start while another host cycle is resuming (423, stays approved, no job)",
			H.disk(a).status === "resuming" && got === "423" && dq.status === "approved" && !dq.job, J({ a: H.disk(a).status, got, q: dq.status }));
	});

	await guarded("fin m4 failed card proposed again", async () => {
		const H = hostWorld("fin-m4");
		const out: string[] = [];
		for (const how of ["failed", "interrupted", "denied", "cap"]) {
			const c = await propose(H);
			ended(H, c, "failed");
			writeState(H, c, "m-held_unhealthy.json");
			await H.pp.poll();
			const first = cards(H).filter((p: any) => (p.args as any).plan === c);
			// "cap": the card in hand is the seventh (suffix -7) and it failed: no eighth (GUESTS_UP_MAX, the only bound now)
			H.edit(first[0].id, (j: any) => { j.status = how === "cap" ? "failed" : how; if (how === "cap") j.key = `console-guests-up-${c}-7`; });
			H.edit(c, (j: any) => { j.guests_up_at = new Date(Date.now() - 25 * 3600_000).toISOString(); });
			await H.pp.poll();
			const now = cards(H).filter((p: any) => (p.args as any).plan === c);
			out.push(`${how}:${first.length}:${now.length}:${now.some((p: any) => p.key === `console-guests-up-${c}-2`)}`);
		}
		check("final review m4: a start-guests card that ran and failed, or was interrupted, is proposed again after 24 h (suffix -2) while the guests stay held; a denied one is not, nor an eighth after a failed seventh (the cap)",
			out.join(" ") === "failed:1:2:true interrupted:1:2:true denied:1:1:false cap:1:1:false", out.join(" "));
	});

	await guarded("fin m10 early death push", async () => {
		const H = hostWorld("fin-m10");
		resumeStub(H);
		const ids = { missing: await propose(H), recorded: await propose(H), downNoRun: await propose(H) };
		for (const id of Object.values(ids)) orphan(H, id, {}, false);
		const norun = (id: string, fx: string) => {
			writeState(H, id, fx);
			const f = cycleStatePath(H.w.dir, id);
			writeFileSync(f, readFileSync(f, "utf8").split("\n").filter((l) => !l.startsWith('{"run"')).join("\n")); chmodSync(f, 0o600);
		};
		norun(ids.recorded, "m-recorded.json");
		norun(ids.downNoRun, "m-guests_down.json");
		H.sent.length = 0;
		await H.pp.poll();
		await sleep(200);
		const st = Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, H.disk(id).status]));
		const early = H.sent.filter((x: any) => x.text === "host cycle interrupted before any guest went down: the autopilot may be off");
		const give = H.sent.filter((x: any) => x.text === MAINT_RESUME_GIVEUP_TEXT);
		check("final review m10: a cycle whose job died before its run line → interrupted with one normal push 'host cycle interrupted before any guest went down: the autopilot may be off' (no state file, or recorded only); a later step with no run line → the emergency 'could not resume' push (and, as it reached guests_down, its start-guests card)",
			Object.values(st).every((x) => x === "interrupted") && early.length === 2 && early.every((x: any) => x.prio === 0 && x.title === MAINT_PUSH_TITLE)
			&& give.length === 1 && give[0].prio === 2 && H.sent.filter((x: any) => x.title === MAINT_PUSH_TITLE).length === 3, J({ st, sent: H.sent }));
	});
}
