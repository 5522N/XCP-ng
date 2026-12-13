// bios-selftest.ts: checks for bios.ts (roadmap 2.2 host_bios, Task 1): the catalogue and its validation, the back-out rule
// (over the shared fixtures file projects/xcpng-migration/bios-rule-fixtures.json, which scripts/bios-apply.sh's zsh copy of
// the rule runs too), the cycle budget and the latest-start rule. Offline: scratch folders and fixed clocks only; nothing
// reads the live state folder, the iLO, dom0 or XO. The lock hand-over (lockSetKind) lives in broker.ts and is checked in
// broker.ts's own self-test next to lockAddVms. Called from broker.ts --selftest with the self-test's check().
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BIOS_CATALOGUE_FILE, BIOS_RULE_FIXTURES_FILE, checkBiosCatalogue, cycleBudgetMs, evalBackout, latestStart, loadBiosCatalogue, readCycleDurations, type BackoutRule } from "./bios.ts";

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
}
