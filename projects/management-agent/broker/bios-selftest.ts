// bios-selftest.ts: checks for bios.ts (roadmap 2.2 host_bios, Task 1): the catalogue and its validation, the back-out rule
// (over the shared fixtures file projects/xcpng-migration/bios-rule-fixtures.json, which scripts/bios-apply.sh's zsh copy of
// the rule runs too), the cycle budget and the latest-start rule. Offline: scratch folders and fixed clocks only; nothing
// reads the live state folder, the iLO, dom0 or XO. The lock hand-over (lockSetKind) lives in broker.ts and is checked in
// broker.ts's own self-test next to lockAddVms. Called from broker.ts --selftest with the self-test's check().
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendBiosLedger, BIOS_CATALOGUE_FILE, BIOS_REPORT_SAMPLING, biosMetricsFrom, BIOS_RULE_FIXTURES_FILE, biosBudgetMs, biosCycleTag, biosExperiments, biosHistory, biosLatestStartText, biosRuleWords, biosSummary, buildBiosReport,
	checkBiosCatalogue, cycleBudgetMs, evalBackout, HAND_RUNS, latestStart, loadBiosCatalogue, lockKindFromLog, parseBiosEnd, parseBiosLine, readBiosJobState, readCycleDurations, readingsFromLog,
	type BackoutRule, type BiosMetrics,
} from "./bios.ts";
import { openMetrics } from "./metrics.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;
const J = JSON.stringify;
const MIN = 60_000;

export async function biosSelftest(check: Check): Promise<void> {
	// ---- the catalogue ----------------------------------------------------------------------------------------
	const good = JSON.parse(readFileSync(BIOS_CATALOGUE_FILE, "utf8"));
	const clone = () => JSON.parse(JSON.stringify(good));
	check("bios catalogue: the tracked file is valid and says ThermalConfig with its three values", checkBiosCatalogue(good) === undefined
		&& J(loadBiosCatalogue().entries.ThermalConfig.values) === J(["OptimalCooling", "IncreasedCooling", "MaxCooling"]), String(checkBiosCatalogue(good)));
	const bo = loadBiosCatalogue().entries.ThermalConfig.backout;
	check("bios catalogue: the back-out numbers are the design's (30 min, 70 C, 2 readings, 5 min blind) and slot_c is pinned in the file",
		bo.watch_min === 30 && bo.ctrl_c === 70 && bo.consecutive === 2 && bo.blind_min === 5 && Number.isFinite(bo.slot_c) && bo.slot_c >= 60 && bo.slot_c <= 70, J(bo));
	const bad = (name: string, mut: (c: any) => void) => {
		const c = clone(); mut(c);
		const why = checkBiosCatalogue(c);
		check(`bios catalogue: refuses ${name}`, typeof why === "string" && why.length > 0 && !/[\n\r]/.test(why), String(why));
	};
	bad("an entries list instead of an object", (c) => { c.entries = []; });
	bad("an unknown setting key", (c) => { c.entries.FanSpeed = c.entries.ThermalConfig; });
	bad("a key that differs from its setting field", (c) => { c.entries.ThermalConfig.setting = "Other"; });
	bad("an empty values list", (c) => { c.entries.ThermalConfig.values = []; });
	bad("a duplicate value", (c) => { c.entries.ThermalConfig.values = ["MaxCooling", "MaxCooling"]; });
	bad("a value with odd characters", (c) => { c.entries.ThermalConfig.values = ["Max Cooling; reboot"]; });
	bad("an empty value", (c) => { c.entries.ThermalConfig.values = ["MaxCooling", ""]; });
	bad("an unknown back-out field", (c) => { c.entries.ThermalConfig.backout.extra = 1; });
	bad("a missing back-out number", (c) => { delete c.entries.ThermalConfig.backout.slot_c; });
	bad("watch_min 0", (c) => { c.entries.ThermalConfig.backout.watch_min = 0; });
	bad("watch_min 500", (c) => { c.entries.ThermalConfig.backout.watch_min = 500; });
	bad("ctrl_c 200", (c) => { c.entries.ThermalConfig.backout.ctrl_c = 200; });
	bad("slot_c as text", (c) => { c.entries.ThermalConfig.backout.slot_c = "67"; });
	bad("slot_c null", (c) => { c.entries.ThermalConfig.backout.slot_c = null; });
	bad("consecutive 0", (c) => { c.entries.ThermalConfig.backout.consecutive = 0; });
	bad("consecutive 1.5", (c) => { c.entries.ThermalConfig.backout.consecutive = 1.5; });
	bad("blind_min 0", (c) => { c.entries.ThermalConfig.backout.blind_min = 0; });
	bad("no entries at all", (c) => { c.entries = {}; });
	bad("a non-object top level", (c) => { for (const k of Object.keys(c)) delete c[k]; });
	let threw = false;
	try { loadBiosCatalogue(join(tmpdir(), "bios-selftest-no-such-file.json")); } catch { threw = true; }
	check("bios catalogue: loadBiosCatalogue throws on a missing file", threw);

	// ---- the back-out rule ------------------------------------------------------------------------------------
	const fx = JSON.parse(readFileSync(BIOS_RULE_FIXTURES_FILE, "utf8"));
	const rule: BackoutRule = fx.rule;
	check("bios rule: the fixtures file's rule is the catalogue's", J(rule) === J(bo), J(rule));
	let n = 0;
	for (const c of fx.cases) {
		const got = evalBackout(c.readings, rule, c.now, c.startedAt);
		const ok = c.expect.trip === false ? got.trip === false
			: got.trip === true && got.reason === c.expect.reason && typeof got.detail === "string" && got.detail.length > 0 && !/[\n\r]/.test(got.detail);
		check(`bios rule fixture: ${c.name}`, ok, J(got)); n++;
	}
	check("bios rule: the fixtures file carries at least the brief's cases", n >= 15, String(n));
	// A few things the fixtures cannot say in plain data.
	const nans = evalBackout([{ at: 1100, ctrl: NaN, slot: NaN }, { at: 1160, ctrl: NaN, slot: NaN }], rule, 1200, 1000);
	check("bios rule: NaN readings are ignored", nans.trip === false, J(nans));
	const unordered = evalBackout([{ at: 1160, ctrl: 71, slot: null }, { at: 1100, ctrl: 71, slot: null }], rule, 1200, 1000);
	check("bios rule: readings given out of order still count by time", unordered.trip === true, J(unordered));
	const future = evalBackout([{ at: 5000, ctrl: 90, slot: 90 }, { at: 5060, ctrl: 90, slot: 90 }], rule, 1200, 1000);
	check("bios rule: readings later than now are not used", future.trip === false, J(future));

	// ---- the cycle budget -------------------------------------------------------------------------------------
	const mins = (...m: number[]) => m.map((x) => x * MIN);
	check("bios budget: fewer than 3 samples gives the 20 min default", cycleBudgetMs([]) === 20 * MIN && cycleBudgetMs(mins(40, 50)) === 20 * MIN);
	const ten = mins(16, 17, 18, 19, 20, 21, 22, 23, 24, 40);
	check("bios budget: p90 of ten samples is the ninth (nearest rank), here 24 min", cycleBudgetMs(ten) === 24 * MIN, String(cycleBudgetMs(ten) / MIN));
	check("bios budget: three fast samples are floored at 15 min", cycleBudgetMs(mins(5, 6, 7)) === 15 * MIN);
	check("bios budget: garbage (NaN, negative, zero, Infinity, text) is ignored; too few good ones left gives the default",
		cycleBudgetMs([NaN, -5, 0, Infinity, "x" as any, 30 * MIN, 31 * MIN]) === 20 * MIN);
	check("bios budget: garbage among enough good samples does not move the answer", cycleBudgetMs([NaN, ...mins(16, 17, 18, 19, 20), -1]) === 20 * MIN,
		String(cycleBudgetMs([NaN, ...mins(16, 17, 18, 19, 20), -1]) / MIN));
	check("bios budget: the budget is capped at 60 min (one freak sample cannot make every start refuse)",
		cycleBudgetMs(mins(16, 17, 300)) === 60 * MIN && cycleBudgetMs(mins(90, 100, 120, 130)) === 60 * MIN, String(cycleBudgetMs(mins(16, 17, 300)) / MIN));
	const sd = mkdtempSync(join(tmpdir(), "bios-selftest-"));
	try {
		const rec = (plan: string, at: string, job = "maintenance") => J({ v: 1, step: "recorded", at, job, mode: "reboot", plan, boot0: "x", guests: [] });
		const step = (s: string, at: string) => J({ step: s, at });
		writeFileSync(join(sd, "p-a.json"), [rec("p-a", "2026-12-12T09:40:00Z"), step("host_off", "2026-12-12T09:45:00Z"), step("done", "2026-12-12T09:55:00Z")].join("\n") + "\n");
		writeFileSync(join(sd, "p-b.json"), [rec("p-b", "2026-12-11T10:00:00Z"), step("done", "2026-12-11T10:20:30Z")].join("\n") + "\n");
		// An experiment run's state file spans the watch too, so it is not a cycle duration.
		writeFileSync(join(sd, "p-bios.json"), [rec("p-bios", "2026-12-14T10:00:00Z", "bios"), step("done", "2026-12-14T10:50:00Z")].join("\n") + "\n");
		writeFileSync(join(sd, "p-torn.json"), "{\"v\":1,\"step\":\"rec");
		writeFileSync(join(sd, "p-empty.json"), "");
		writeFileSync(join(sd, "p-single.json"), rec("p-single", "2026-12-10T10:00:00Z") + "\n"); // no end yet (running or abandoned)
		// Not a fair sample: a power-off, a held or failed or interrupted cycle, a resumed one, an iLO-only firmware flash.
		const recM = (plan: string, at: string, mode: string, job = "maintenance") => J({ v: 1, step: "recorded", at, job, mode, plan, boot0: "x", guests: [] });
		writeFileSync(join(sd, "p-off.json"), [recM("p-off", "2026-12-11T09:00:00Z", "poweroff"), step("done", "2026-12-11T09:14:00Z")].join("\n") + "\n");
		writeFileSync(join(sd, "p-held.json"), [rec("p-held", "2026-12-11T11:00:00Z"), J({ step: "held_unhealthy", at: "2026-12-11T11:40:00Z", guests_held: true })].join("\n") + "\n");
		writeFileSync(join(sd, "p-heldmid.json"), [rec("p-heldmid", "2026-12-11T12:00:00Z"), J({ step: "host_back", at: "2026-12-11T12:10:00Z", guests_held: true }), step("done", "2026-12-11T12:30:00Z")].join("\n") + "\n");
		writeFileSync(join(sd, "p-failed.json"), [rec("p-failed", "2026-12-11T13:00:00Z"), step("failed", "2026-12-11T13:44:00Z")].join("\n") + "\n");
		writeFileSync(join(sd, "p-stopped.json"), [rec("p-stopped", "2026-12-11T14:00:00Z"), step("stopped", "2026-12-11T14:09:00Z")].join("\n") + "\n");
		writeFileSync(join(sd, "p-resumed.json"), [rec("p-resumed", "2026-12-11T15:00:00Z"), J({ run: { pid: 1, start: "a" }, at: "2026-12-11T15:01:00Z" }), J({ run: { pid: 2, start: "b" }, at: "2026-12-11T15:40:00Z" }), step("done", "2026-12-11T16:00:00Z")].join("\n") + "\n");
		writeFileSync(join(sd, "p-ilo.json"), [recM("p-ilo", "2026-12-11T17:00:00Z", "firmware", "firmware"), step("flashed", "2026-12-11T17:05:00Z"), step("done", "2026-12-11T17:09:00Z")].join("\n") + "\n");
		// A firmware dom0-rpm cycle that rebooted the host and ended done, one run line: counts (12 min).
		writeFileSync(join(sd, "p-fw.json"), [recM("p-fw", "2026-12-10T08:00:00Z", "firmware", "firmware"), J({ run: { pid: 1, start: "a" }, at: "2026-12-10T08:00:30Z" }), step("host_back", "2026-12-10T08:09:00Z"), step("done", "2026-12-10T08:12:00Z")].join("\n") + "\n");
		writeFileSync(join(sd, "notes.txt"), "not a state file");
		mkdirSync(join(sd, "sub.json"));
		const d = readCycleDurations(sd).sort((a, b) => a - b);
		check("bios budget: readCycleDurations reads finished cycles only (first to last line), counting reboot and firmware-reboot cycles that ended done, and skipping power-off, held, failed, stopped, resumed, iLO-only, bios-job, torn, empty, single-line, non-json files and folders",
			J(d) === J([12 * MIN, 15 * MIN, 20.5 * MIN]), J(d));
		check("bios budget: readCycleDurations on a missing folder is empty", readCycleDurations(join(sd, "nope")).length === 0);
	} finally { rmSync(sd, { recursive: true, force: true }); }

	// ---- the latest start -------------------------------------------------------------------------------------
	const at = (mo: number, d: number, h: number, mi: number) => new Date(2026, mo - 1, d, h, mi, 0, 0); // LOCAL time
	const B = 15 * MIN;
	// end = now + 2*15 + 30 = now + 60 min: with these numbers the last start is 20:29.
	const l1 = latestStart(at(12, 14, 19, 59), B, 30);
	check("bios latest start: 19:59 with a 15 min budget ends 20:59: ok, no hold", l1.ok && l1.holdUntil === undefined && l1.endsBy.getTime() === at(12, 14, 20, 59).getTime(), J(l1));
	const l2 = latestStart(at(12, 14, 20, 29), B, 30);
	check("bios latest start: 20:29 ends 21:29: ok", l2.ok && l2.endsBy.getTime() === at(12, 14, 21, 29).getTime());
	const l3 = latestStart(at(12, 14, 20, 30), B, 30);
	check("bios latest start: 20:30 ends exactly 21:30: refused (the end must be before 21:30), held to 09:00 next day",
		!l3.ok && l3.holdUntil?.getTime() === at(12, 15, 9, 0).getTime() && l3.endsBy.getTime() === at(12, 14, 21, 30).getTime(), J(l3));
	const l4 = latestStart(at(12, 14, 23, 50), B, 30);
	check("bios latest start: 23:50 (the end lands after midnight) is refused and held to 09:00 the next morning", !l4.ok && l4.holdUntil?.getTime() === at(12, 15, 9, 0).getTime(), J(l4));
	const l5 = latestStart(at(12, 14, 6, 0), B, 30);
	check("bios latest start: 06:00 is inside quiet hours: refused, held to 09:00 the same day", !l5.ok && l5.holdUntil?.getTime() === at(12, 14, 9, 0).getTime(), J(l5));
	const l6 = latestStart(at(12, 14, 9, 0), B, 30);
	check("bios latest start: 09:00 sharp is fine", l6.ok && l6.endsBy.getTime() === at(12, 14, 10, 0).getTime());
	check("bios latest start: a long budget (40 min: end = now + 110 min) is ok at 19:00 (ends 20:50) and refused at 19:45 (ends 21:35)",
		latestStart(at(12, 14, 19, 0), 40 * MIN, 30).ok && !latestStart(at(12, 14, 19, 45), 40 * MIN, 30).ok);
	// With the capped 60 min budget the worst case is 150 min: from 09:00 it ends 11:30, so a start is possible in the morning
	// and the hold at night is the next 09:00, never an endless refusal.
	const lc = latestStart(at(12, 14, 22, 0), 60 * MIN, 30);
	check("bios latest start: even the capped 60 min budget gives a hold to the next 09:00, and from 09:00 it fits", !lc.ok && lc.holdUntil?.getTime() === at(12, 15, 9, 0).getTime() && latestStart(lc.holdUntil!, 60 * MIN, 30).ok, J(lc));
	const l8 = latestStart(at(12, 31, 23, 0), B, 30);
	check("bios latest start: across a year end the hold is 09:00 on 1 January", !l8.ok && l8.holdUntil?.getTime() === new Date(2027, 0, 1, 9, 0, 0, 0).getTime(), J(l8));

	await biosLedgerSelftest(check);
}

// ---------------------------------------------------------------------------------------------------------------------
// Task 4 (the broker verb's pure parts): the job's progress lines, its final line, its state file, the per-plan cycle
// durations, the experiment ledger and its hand-run seed, the report maths over fixture metrics, the history line and the
// card. Scratch folders and fixed clocks only.
async function biosLedgerSelftest(check: Check): Promise<void> {
	const rule = loadBiosCatalogue().entries.ThermalConfig.backout;
	// ---- progress lines -------------------------------------------------------------------------------------------
	const lines = [
		"12:00:01 say text that mentions STEP watch-begin inside it",
		"STEP previous IncreasedCooling",
		"READING 1765800000 66 60",
		"READING 1765800030 - 61",
		"READING 1765800060 67 -",
		"READING 1765800090 0 255",           // sensors saying nothing: both null
		"READING 1765800120 abc 61",          // garbage: ignored
		"READING 17658 66",                   // too few fields: ignored
		"READING 1765800150 66 60 extra",     // too many fields: ignored
		" READING 1765800180 66 60",          // not at the start of the line: ignored
		"READING -5 66 60",                   // a negative time: ignored
		"STEP watch-begin 30 min; the lock becomes a job lock",
		"PUSH BIOS experiment started",
	];
	const rs = readingsFromLog(lines.join("\n") + "\n");
	check("bios lines: READING lines parse to epoch, ctrl, slot ('-' and out-of-range values are null); garbage, short, long, indented and negative lines are ignored",
		J(rs) === J([{ at: 1765800000, ctrl: 66, slot: 60 }, { at: 1765800030, ctrl: null, slot: 61 }, { at: 1765800060, ctrl: 67, slot: null }, { at: 1765800090, ctrl: null, slot: null }]), J(rs));
	// Final review item 8: the job's rule (bios-lib.zsh bios_valid) counts any plain decimal, so the broker keeps such a reading
	// (rounded to 2 decimals for storage) instead of dropping it; exponents and other shapes stay garbage.
	const fine = readingsFromLog("READING 1765800200 67.375 66.0625\nREADING 1765800230 70.006 -\nREADING 1765800260 -3.5 124.999\nREADING 1765800290 1e2 60\nREADING 1765800320 67. 60\n");
	check("bios lines: READING values with more than two decimals are kept (rounded to 2 for storage); a negative value is null; an exponent or a bare point is garbage",
		J(fine) === J([{ at: 1765800200, ctrl: 67.38, slot: 66.06 }, { at: 1765800230, ctrl: 70.01, slot: null }, { at: 1765800260, ctrl: null, slot: 125 }]), J(fine));
	check("bios lines: parseBiosLine knows STEP and READING lines only", parseBiosLine("STEP backout-begin ctrl")?.kind === "step" && (parseBiosLine("STEP backout-begin ctrl") as any).name === "backout-begin"
		&& parseBiosLine("STEP no_such-step x") === null && parseBiosLine("PUSH x") === null && parseBiosLine("") === null && parseBiosLine("READING 1 2 3")?.kind === "reading");
	// The lock kind the log asks for: the LAST complete watch-begin / backout-begin line; an unterminated last line counts
	// only when `final` says the job ended.
	const watch = "STEP previous X\nSTEP watch-begin 30 min\nREADING 1765800000 66 60\n";
	check("bios lines: lockKindFromLog: none before the watch, job after watch-begin, maintenance after backout-begin, job again after a later watch-begin (a resumed run)",
		lockKindFromLog("STEP previous X\nSTEP patched Y\n", false) === null && lockKindFromLog(watch, false) === "job"
		&& lockKindFromLog(watch + "STEP backout-begin ctrl\n", false) === "maintenance" && lockKindFromLog(watch + "STEP backout-begin ctrl\nSTEP watch-begin 30\n", false) === "job");
	check("bios lines: lockKindFromLog ignores an unterminated last line while the job runs, and a STEP inside another line",
		lockKindFromLog(watch + "STEP backout-begin ctrl", false) === "job" && lockKindFromLog(watch + "STEP backout-begin ctrl", true) === "maintenance"
		&& lockKindFromLog("x STEP watch-begin 30\n", false) === null);
	// ---- the final line -------------------------------------------------------------------------------------------
	const ends = [
		parseBiosEnd("BIOS_OK ThermalConfig OptimalCooling", "ThermalConfig", "OptimalCooling"),
		parseBiosEnd("BIOS_OK ThermalConfig MaxCooling", "ThermalConfig", "OptimalCooling"),
		parseBiosEnd("BIOS_BACKED_OUT ThermalConfig OptimalCooling -> IncreasedCooling (ctrl)", "ThermalConfig", "OptimalCooling"),
		parseBiosEnd("BIOS_BACKED_OUT ThermalConfig OptimalCooling -> IncreasedCooling (not-active)", "ThermalConfig", "OptimalCooling"),
		parseBiosEnd("BIOS_FAILED backout-dom0-timeout the host did not come back", "ThermalConfig", "OptimalCooling"),
		parseBiosEnd("BIOS_DRYRUN ThermalConfig OptimalCooling nothing changed", "ThermalConfig", "OptimalCooling"),
		parseBiosEnd("12:00:00 something else", "ThermalConfig", "OptimalCooling"),
	];
	check("bios end: OK only for this plan's setting and value; BACKED_OUT with its reason and previous; FAILED with its step; a dry run's or any other line is no ending",
		J(ends) === J([{ kind: "ok" }, null, { kind: "backed_out", previous: "IncreasedCooling", reason: "ctrl" }, { kind: "backed_out", previous: "IncreasedCooling", reason: "not-active" },
			{ kind: "failed", step: "backout-dom0-timeout", reason: "the host did not come back" }, null, null]), J(ends));

	const sd = mkdtempSync(join(tmpdir(), "bios-selftest-t4-"));
	try {
		// ---- the job's state file ---------------------------------------------------------------------------------
		const P = "p-biosselftest01";
		const bd = join(sd, "bios");
		mkdirSync(bd, { recursive: true, mode: 0o700 });
		const st = { v: 1, plan: P, setting: "ThermalConfig", value: "OptimalCooling", previous: "IncreasedCooling", phase: "watch", patched: true, watch_started: 1765800000,
			backout_reason: null, backout_patched: false, backout_attempt: 0, ctrl_slot: 4, final: null, code: null };
		const put = (o: unknown, mode = 0o600) => { const f = join(bd, `${P}.state.json`); rmSync(f, { force: true }); writeFileSync(f, typeof o === "string" ? o : J(o) + "\n", { mode }); chmodSync(f, mode); };
		check("bios state: missing", readBiosJobState(sd, P).ok === false && (readBiosJobState(sd, P) as any).why === "missing");
		put(st);
		const r1 = readBiosJobState(sd, P);
		check("bios state: a watch-phase file reads (phase, previous, watch_started)", r1.ok && r1.st.phase === "watch" && r1.st.previous === "IncreasedCooling" && r1.st.watch_started === 1765800000, J(r1));
		put(st, 0o644);
		check("bios state: a file other users can read is unreadable (the job makes it 600)", (readBiosJobState(sd, P) as any).why === "unreadable");
		put("{not json");
		check("bios state: torn text is invalid", (readBiosJobState(sd, P) as any).why === "invalid");
		put({ ...st, phase: "dancing" });
		check("bios state: an unknown phase is invalid", (readBiosJobState(sd, P) as any).why === "invalid");
		put({ ...st, plan: "p-someoneelse01" });
		check("bios state: another plan's record is invalid", (readBiosJobState(sd, P) as any).why === "invalid");
		check("bios state: a malformed plan id is refused before it becomes a path", (readBiosJobState(sd, "../x") as any).why === "invalid");

		// ---- the bios cycle files: the newest one, and this plan's clean durations ---------------------------------
		const rec = (at: string) => J({ v: 1, step: "recorded", at, job: "maintenance", mode: "reboot", plan: P, boot0: "x", guests: [] });
		const step = (s: string, at: string, held?: boolean) => J(held === undefined ? { step: s, at } : { step: s, at, guests_held: held });
		writeFileSync(join(bd, `${P}.experiment.json`), [rec("2026-12-14T10:00:00Z"), step("host_rebooting", "2026-12-14T10:05:00Z"), step("done", "2026-12-14T10:16:00Z")].join("\n") + "\n", { mode: 0o600 });
		check("bios cycle files: the newest is the experiment's while there is no back-out", biosCycleTag(sd, P) === "experiment");
		writeFileSync(join(bd, `${P}.backout-1.json`), [rec("2026-12-14T10:20:00Z"), step("done", "2026-12-14T10:38:00Z")].join("\n") + "\n", { mode: 0o600 });
		writeFileSync(join(bd, `${P}.backout-2.json`), [rec("2026-12-14T10:40:00Z"), step("failed", "2026-12-14T10:55:00Z", true)].join("\n") + "\n", { mode: 0o600 });
		writeFileSync(join(bd, "p-otherplan0001.experiment.json"), [rec("2026-12-13T10:00:00Z").replace(P, "p-otherplan0001"), step("done", "2026-12-13T10:30:00Z")].join("\n") + "\n", { mode: 0o600 });
		check("bios cycle files: the newest back-out wins (backout-2 over backout-1 over the experiment); none for an unknown plan", biosCycleTag(sd, P) === "backout-2" && biosCycleTag(sd, "p-nosuchplan001") === null);
		const mine = readCycleDurations(bd, (n) => n.startsWith(`${P}.`)).sort((a, b) => a - b);
		check("bios cycle files: readCycleDurations with a name filter counts only this plan's clean cycles (16 and 18 min; the held one and other plans' not)",
			J(mine) === J([16 * MIN, 18 * MIN]), J(mine));

		// ---- the ledger, its seed and the budget ------------------------------------------------------------------
		check("bios ledger: HAND_RUNS holds the two runs of 2026-12-10, by hand: Optimal backed out (12:17 to 12:31, readings 67/64 at 12:29 and 70/67 at 12:31, fans 11/8/6 %, inlet not recorded), Increased restored by 12:45",
			HAND_RUNS.length === 2 && HAND_RUNS.every((r) => r.by === "hand" && r.cycle_s.length === 0 && r.report === null)
			&& HAND_RUNS[0].to === "OptimalCooling" && HAND_RUNS[0].from === "IncreasedCooling" && HAND_RUNS[0].outcome === "backed_out" && HAND_RUNS[0].watched_s === 120
			&& J(HAND_RUNS[0].readings.map((x) => [x[1], x[2]])) === J([[67, 64], [70, 67]]) && J(HAND_RUNS[0].fans_pct) === J([11, 8, 6]) && HAND_RUNS[0].inlet === null
			&& HAND_RUNS[1].to === "IncreasedCooling" && HAND_RUNS[1].outcome === "ok" && HAND_RUNS[1].readings.length === 0
			&& HAND_RUNS[1].restore === true && /restored by hand/.test(String(HAND_RUNS[1].note)) && HAND_RUNS[0].restore !== true && /Times inferred/.test(String(HAND_RUNS[0].note)), J(HAND_RUNS));
		const sd2 = join(sd, "state2");
		mkdirSync(sd2);
		check("bios ledger: with no ledger file the experiments are the seed alone, oldest first", J(biosExperiments(sd2).map((r) => r.plan)) === J(HAND_RUNS.map((r) => r.plan)));
		const run = (plan: string, started: string, cycle_s: number[], extra: Record<string, unknown> = {}) => ({ plan, setting: "ThermalConfig", from: "IncreasedCooling", to: "OptimalCooling", started, ended: started,
			outcome: "ok" as const, quiet_hours_backout: false, readings: [], cycle_s, report: null, ...extra });
		appendBiosLedger(sd2, run("p-ledgerrun0001", "2026-12-14T10:00:00Z", [17 * 60, 19 * 60]));
		appendBiosLedger(sd2, run("p-ledgerrun0002", "2026-12-15T10:00:00Z", [25 * 60]));
		appendFileSync(join(sd2, "bios", "experiments.jsonl"), "{torn line\n");
		appendBiosLedger(sd2, HAND_RUNS[0] as any); // a seed run written to the file by mistake must not show twice
		const ex = biosExperiments(sd2);
		check("bios ledger: a torn line is skipped; the seed shows exactly once even when the file repeats a hand run; ledger runs follow, oldest first",
			J(ex.map((r) => r.plan)) === J([...HAND_RUNS.map((r) => r.plan), "p-ledgerrun0001", "p-ledgerrun0002"]) && ex.filter((r) => r.plan === HAND_RUNS[0].plan).length === 1, J(ex.map((r) => r.plan)));
		check("bios ledger: the file is private (600 in a 700 folder)", (statSync(join(sd2, "bios", "experiments.jsonl")).mode & 0o777) === 0o600 && (statSync(join(sd2, "bios")).mode & 0o777) === 0o700);
		// The budget: the maintenance folder's clean reboot cycles plus every ledger run's cycle_s (seconds).
		const md = join(sd2, "maintenance");
		mkdirSync(md, { mode: 0o700 });
		writeFileSync(join(md, "p-maintrun00001.json"), [rec("2026-12-12T09:40:00Z").replace(P, "p-maintrun00001"), step("done", "2026-12-12T10:00:00Z")].join("\n") + "\n");
		// samples 17, 19, 20, 25 min -> p90 (nearest rank) is the 4th = 25 min
		check("bios budget: biosBudgetMs = cycleBudgetMs(maintenance cycles ++ ledger cycle_s)", biosBudgetMs(sd2) === 25 * MIN, String(biosBudgetMs(sd2) / MIN));
		check("bios budget: with too few samples the default", biosBudgetMs(join(sd, "nostate")) === 20 * MIN);
	} finally { rmSync(sd, { recursive: true, force: true }); }

	// ---- the report maths over fixture metrics --------------------------------------------------------------------
	// The plan started at T0; the watch ran 10:20-10:30 (readings every 60 s); the fixture metrics hold the hour before.
	const T0 = Date.UTC(2026, 11, 14, 10, 0, 0) / 1000; // epoch s
	const readings: [number, number | null, number | null][] = [];
	for (let i = 0; i <= 10; i++) readings.push([T0 + 1200 + i * 60, 60 + i, 50 + (i >= 5 ? 2 : 0)]);
	const series: Record<string, [number, number | null][]> = {};
	const fill = (name: string, from: number, to: number, f: (t: number) => number | null) => { const a = (series[name] ??= []); for (let t = from; t <= to; t += 60) a.push([t * 1000, f(t)]); };
	// before the change (T0-600 .. T0): ctrl 58, slot 48, inlet 21, fans 20 % and 18 %
	fill("hw.ctrl", T0 - 3600, T0, () => 58); fill("hw.ctrl.slot", T0 - 3600, T0, () => 48); fill("hw.inlet", T0 - 3600, T0 + 1800, () => 21);
	fill("hw.fan.1", T0 - 3600, T0, () => 20); fill("hw.fan.2", T0 - 3600, T0, () => 18);
	// during the watch: fans 12 % and 10 % (quieter), inlet 21
	fill("hw.fan.1", T0 + 1200, T0 + 1800, () => 12); fill("hw.fan.2", T0 + 1200, T0 + 1800, () => 10);
	// the same window on each of the last 7 days: ctrl 59, slot 49, fans 19 %
	for (let k = 1; k <= 7; k++) { const s = T0 + 1200 - k * 86400; fill("hw.ctrl", s, s + 600, () => 59); fill("hw.ctrl.slot", s, s + 600, () => 49); fill("hw.fan.1", s, s + 600, () => 19); fill("hw.fan.2", s, s + 600, () => 19); }
	const metrics: BiosMetrics = {
		query: (name, from, to) => (series[name] ?? []).filter(([t]) => t >= from && t <= to),
		names: (prefix) => Object.keys(series).filter((n) => n.startsWith(prefix)).sort(),
	};
	const rep = buildBiosReport({ started: new Date(T0 * 1000).toISOString(), outcome: "ok", readings }, metrics);
	const near = (a: number | null | undefined, b: number) => typeof a === "number" && Math.abs(a - b) < 0.01;
	check("bios report: the watch window from the job's own readings: controller peak 70 / mean 65, slot peak 52, rise over the first 10 min 1 C/min (controller) and 0.2 (slot)",
		rep.watch.ctrl.peak === 70 && near(rep.watch.ctrl.mean, 65) && rep.watch.slot.peak === 52 && near(rep.watch.rise_ctrl, 1) && near(rep.watch.rise_slot, 0.2), J(rep.watch));
	check("bios report: the before window is the same length (10 min) ending at the plan's start: controller 58, slot 48, inlet 21, fans 20 and 18",
		rep.before.to === T0 * 1000 && rep.before.from === (T0 - 600) * 1000 && rep.before.ctrl.peak === 58 && near(rep.before.ctrl.mean, 58) && near(rep.before.inlet, 21)
		&& near(rep.before.fans["hw.fan.1"], 20) && near(rep.before.fans["hw.fan.2"], 18), J(rep.before));
	check("bios report: the 7-day band is the same clock window on each of the last 7 days: controller 59, slot 49, fans 19",
		rep.band7.days === 7 && near(rep.band7.ctrl.mean, 59) && rep.band7.ctrl.peak === 59 && near(rep.band7.slot.mean, 49) && near(rep.band7.fans["hw.fan.1"], 19), J(rep.band7));
	check("bios report: fan change -8 points on average, inlet unchanged, verdict 'quieter and within limits'",
		near(rep.fan_delta, -8) && near(rep.inlet_delta, 0) && rep.verdict === "quieter and within limits" && near(rep.watch.fans["hw.fan.1"], 12), J({ d: rep.fan_delta, i: rep.inlet_delta, v: rep.verdict }));
	// Fix round 1: "hotter" only for a thermal back-out (ctrl, slot); every other reason gets fixed words, one class each.
	const vd = (reason: string | undefined, rs: any[] = readings) => buildBiosReport({ started: new Date(T0 * 1000).toISOString(), outcome: "backed_out", reason, readings: rs }, metrics).verdict;
	const verdicts = { ctrl: vd("ctrl"), slot: vd("slot"), ctrlNoReadings: vd("ctrl", []), blind: vd("blind", []), stop: vd("stop"), lock: vd("lock"), guests: vd("guests"), a1: vd("a1"),
		notActive: vd("not-active", []), checks: vd("checks", []), late: vd("late"), none: vd(undefined), odd: vd("Bad Reason!") };
	check("bios report: back-out verdicts by reason: ctrl/slot 'quieter but hotter (<r>): backed out'; no readings 'backed out (ctrl): no readings'; blind 'backed out (blind): no readings'; stop, lock, guests, a1, not-active, checks, late 'backed out (<r>): no thermal verdict'; none or malformed 'reason not recorded'",
		J(verdicts) === J({ ctrl: "quieter but hotter (ctrl): backed out", slot: "quieter but hotter (slot): backed out", ctrlNoReadings: "backed out (ctrl): no readings", blind: "backed out (blind): no readings",
			stop: "backed out (stop): no thermal verdict", lock: "backed out (lock): no thermal verdict", guests: "backed out (guests): no thermal verdict", a1: "backed out (a1): no thermal verdict",
			notActive: "backed out (not-active): no thermal verdict", checks: "backed out (checks): no thermal verdict", late: "backed out (late): no thermal verdict",
			none: "backed out (reason not recorded): no thermal verdict", odd: "backed out (reason not recorded): no thermal verdict" }), J(verdicts));
	check("bios report: a thermal back-out that was not quieter is 'hotter and no quieter (ctrl): backed out'",
		buildBiosReport({ started: new Date(T0 * 1000).toISOString(), outcome: "backed_out", reason: "ctrl", readings }, { query: (n, f, t) => (/^hw\.fan/.test(n) ? [[f, 20]] : metrics.query(n, f, t)), names: metrics.names }).verdict === "hotter and no quieter (ctrl): backed out");
	check("bios report: the report states the sampling difference in one fixed sentence", rep.sampling === BIOS_REPORT_SAMPLING && /30 s/.test(rep.sampling) && /not like for like/.test(rep.sampling));
	const empty: BiosMetrics = { query: () => [], names: () => [] };
	const rn = buildBiosReport({ started: new Date(T0 * 1000).toISOString(), outcome: "ok", readings }, empty);
	check("bios report: with no metrics every figure from the store is null (never 0) and the verdict says the fan change was not measured",
		rn.before.ctrl.peak === null && rn.before.ctrl.mean === null && rn.before.inlet === null && rn.fan_delta === null && rn.inlet_delta === null && rn.band7.ctrl.mean === null
		&& rn.verdict === "within limits; fan change not measured" && rn.watch.ctrl.peak === 70, J(rn));
	const r0 = buildBiosReport({ started: new Date(T0 * 1000).toISOString(), outcome: "failed", readings: [] }, metrics);
	check("bios report: a run with no readings has a null watch and the verdict 'no watch readings: no verdict'", r0.watch.ctrl.peak === null && r0.watch.rise_ctrl === null && r0.verdict === "no watch readings: no verdict", J(r0));
	check("bios report: garbage samples (null, NaN, text) in the store are skipped", buildBiosReport({ started: new Date(T0 * 1000).toISOString(), outcome: "ok", readings },
		{ query: (n, f, t) => [...metrics.query(n, f, t), [f, null], [f, NaN], [f, "x" as any]], names: metrics.names }).before.ctrl.peak === 58);

	// ---- the adapter broker.ts wires (a real metrics.ts store in a scratch file) ----------------------------------------
	{
		const md = mkdtempSync(join(tmpdir(), "bios-selftest-metrics-"));
		const clock = Date.UTC(2026, 11, 14, 12, 0, 0);
		const store = openMetrics(join(md, "m.db"), { now: () => clock });
		try {
			const rows: { series: string; at: number; value: number }[] = [];
			for (let i = 0; i < 20; i++) { rows.push({ series: "hw.fan.1", at: clock - 600_000 + i * 30_000, value: 15 }, { series: "hw.fan.2", at: clock - 600_000 + i * 30_000, value: 13 }, { series: "hw.inlet", at: clock - 600_000 + i * 30_000, value: 21 }); }
			store.add(rows);
			const bm = biosMetricsFrom(store);
			const pts = bm.query("hw.fan.1", clock - 600_000, clock);
			const rep2 = buildBiosReport({ started: new Date(clock - 300_000).toISOString(), outcome: "ok", readings: [[(clock - 290_000) / 1000, 60, 50], [(clock - 10_000) / 1000, 61, 51]] }, bm);
			check("bios metrics adapter: a real metrics.ts store reads as BiosMetrics (epoch ms points, fan names by prefix, no answer for an unknown series) and feeds the report",
				pts.length === 20 && pts[0][0] === clock - 600_000 && pts[0][1] === 15 && J(bm.names("hw.fan.")) === J(["hw.fan.1", "hw.fan.2"]) && bm.query("hw.nothing", clock - 600_000, clock).length === 0
				&& near(rep2.before.fans["hw.fan.1"], 15) && near(rep2.before.inlet, 21), J({ n: pts.length, p0: pts[0], names: bm.names("hw.fan."), b: rep2.before }));
		} finally { store.close(); rmSync(md, { recursive: true, force: true }); }
	}

	// ---- the history line and the card ------------------------------------------------------------------------------
	const h = biosHistory(HAND_RUNS, "OptimalCooling", { fans: 3, inlet: 22 });
	check("bios history: the last run of the same value, in the brief's words",
		h?.line === "Last time (2026-12-10, by hand): backed out after 2 min at 70 C, 3 fans, inlet not recorded. Now: 3 fans, inlet 22 C.", String(h?.line));
	check("bios history: the return to IncreasedCooling reads as a restore by hand, never as a watched, kept experiment",
		biosHistory(HAND_RUNS, "IncreasedCooling", { fans: 3, inlet: 22 })?.line.startsWith("Last time (2026-12-10, by hand): restored by hand (not an experiment: nothing was watched)") === true && !/kept/.test(String(biosHistory(HAND_RUNS, "IncreasedCooling", { fans: 3, inlet: 22 })?.line)),
		String(biosHistory(HAND_RUNS, "IncreasedCooling", { fans: 3, inlet: 22 })?.line));
	check("bios history: a non-thermal back-out names its reason", biosHistory([{ ...HAND_RUNS[0], plan: "p-x", reason: "stop", started: "2026-12-11T10:00:00Z" } as any], "OptimalCooling", { fans: null, inlet: null })?.line.includes("backed out (stop) after 2 min") === true);
	check("bios history: unknown figures now are said as such; no run of that value gives no line",
		biosHistory(HAND_RUNS, "OptimalCooling", { fans: null, inlet: null })?.line.endsWith("Now: fans not read, inlet not read.") === true && biosHistory(HAND_RUNS, "MaxCooling", { fans: 3, inlet: 22 }) === null);
	const words = biosRuleWords(rule);
	check("bios card: the back-out rule in words", words === `back out when the controller reads ${rule.ctrl_c} C or more, or the slot sensor ${rule.slot_c} C or more, on ${rule.consecutive} readings in a row, or nothing usable is read for ${rule.blind_min} min, during a ${rule.watch_min} min watch`, words);
	const lst = biosLatestStartText(new Date(2026, 11, 14, 10, 0), 20 * MIN, 30);
	check("bios card: the latest start today: 21:30 minus (2 x budget + watch), as 'before HH:MM'", lst === "before 20:20" && biosLatestStartText(new Date(2026, 11, 14, 22, 0), 20 * MIN, 30) === "not today (quiet hours or too late): it would be held to 09:00", lst);
	const card = biosSummary({ setting: "ThermalConfig", from: "IncreasedCooling", to: "OptimalCooling", rule, budgetMs: 20 * MIN, now: new Date(2026, 11, 14, 10, 0), history: h?.line ?? null, guests: ["lab-1", "xo"] });
	check("bios card: current and new value, the rule, the second reboot without asking at any hour, the latest-start RULE (no fixed time: the card lives 24 h), the last-time line, one line, no unconditional 'starts at once'",
		card.includes("IncreasedCooling") && card.includes("OptimalCooling") && card.includes(words) && card.includes("second host reboot WITHOUT asking") && card.includes("at any hour")
		&& card.includes("It starts only if the worst case (two host cycles and the watch) can end before 21:30; otherwise, and in quiet hours, it is held to 09:00") && !card.includes("before 20:20")
		&& !card.includes("Approval starts it at once") && card.includes(h!.line) && !/[\n\r]/.test(card), card);
	check("bios card: with no earlier run the card says so", biosSummary({ setting: "ThermalConfig", from: "IncreasedCooling", to: "MaxCooling", rule, budgetMs: 20 * MIN, now: new Date(2026, 11, 14, 10, 0), history: null, guests: [] }).includes("Last time: no earlier run of MaxCooling."));
}
