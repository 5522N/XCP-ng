// reports-view-fixture.ts: a small incident-reports state for the surface tests (Task 6 of the incident reports plan):
// tools-test.ts (the console view routes and the MCP tool agent_reports) and cli-test.ts (`cli.ts reports [ID]`).
//
// Placeholder names only (lab-a, lab-b, lab-c). Every guest-derived text carries a MARKER word (GUESTSECRET, GUESTTEXT,
// ILOTEXT, OUTAGECAUSE, DROPPEDLINE, PASTCAUSE) so a test can prove it never reaches a reply that must carry lengths only.
// The stored fields follow the contract of src/reports-wire.ts (report.facts, report.insight with memory, next, spoken and
// causeDropped { count, reasons }, report.cause = the kept cause lines).
import type { Report, ReportsState } from "../src/reports.ts";

export const T0 = Date.parse("2026-12-11T19:18:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** The guest-derived marker words: none may appear in an MCP reply or in the CLI's output. */
export const GUEST_MARKERS = ["GUESTSECRET", "GUESTTEXT", "ILOTEXT", "OUTAGECAUSE", "DROPPEDLINE"];

const base = (over: Partial<Report>): Report => ({
	id: "r-x00000", kind: "standard", status: "open", scope: "host", opened: T0, lastItem: T0, closed: null, items: [], dropped: 0, links: [],
	pushed: { open: T0 }, logged: { open: T0 }, triage: { runs: 1, fpsAtLast: ["fp1"] }, overflowKeys: ["abcdef"], ...over,
});

/** A: a closed standard report on two VMs with complete facts, memory, a next step with a verb, one dropped cause line. */
export const REPORT_A = base({
	id: "r-mio0a1b20", kind: "standard", status: "closed", scope: ["lab-a", "lab-b"], opened: T0, lastItem: T0 + 8 * MIN, closed: T0 + 22 * MIN,
	items: [
		{ at: iso(T0), duty: "health", level: "alert", text: "lab-a is down GUESTSECRET \u001b[1A <b>x</b>", scope: "lab-a", fp: "fp1" },
		{ at: iso(T0 + 3 * MIN), duty: "autopilot", level: "alert", text: "autopilot restarted lab-b GUESTSECRET", scope: "lab-b", fp: "fp2" },
		{ at: iso(T0 + 12 * MIN), duty: "health", level: "recovered", text: "lab-a answers again GUESTSECRET", scope: "lab-a", fp: "fp1" },
	],
	dropped: 4,
	facts: {
		span: { from: iso(T0 - 5 * MIN), to: iso(T0 + 27 * MIN) }, complete: true, missing: [],
		plans: [{ id: "p-abcdefghij", verb: "vm_start", status: "done", at: iso(T0 + 6 * MIN), vm: "lab-a" }],
		actions: [{ at: iso(T0 + 3 * MIN), source: "autopilot", text: "GUESTTEXT restarted lab-b" }, { at: iso(T0 + 4 * MIN), source: "guard", text: "GUESTTEXT guard note" }],
		iloLines: [{ at: iso(T0 + 1 * MIN), log: "IML", text: "ILOTEXT Warning: fan" }],
		temps: [{ series: "hw.inlet", min: 20, max: 24, points: [[T0, 20], [T0 + 10 * MIN, 24], [T0 + 20 * MIN, 22]] },
			{ series: "hw.cpu1", min: 40, max: 58, points: [[T0, 40], [T0 + 10 * MIN, 58], [T0 + 20 * MIN, 45]] }],
		outages: [{ vm: "lab-a", from: iso(T0), to: iso(T0 + 9 * MIN), minutes: 9, cls: "unplanned", cause: "OUTAGECAUSE kernel panic" }],
		guestsDown: [{ vm: "lab-a", minutes: 9 }],
	},
	insight: {
		memory: { seen: 2, knownPattern: false, last: { id: "r-mhzzzzzz0", at: iso(T0 - 3 * 24 * 60 * MIN), minutes: 14, cause: "probably the PASTCAUSE disk", resolvedBy: "autopilot" } },
		next: { line: "a clean reboot worked 3 of 3 times on this kind of episode", verb: "vm_clean_reboot", record: { verb: "vm_clean_reboot", ok: 3, of: 3 } },
		spoken: "VM incident closed after 22 minutes: health and autopilot, one guest down, seen two times before.",
		causeDropped: { count: 1, reasons: ["named a VM outside this incident"] },
	},
	cause: ["probably <b>x</b> the disk on lab-a filled at 19:20"],
});

/** B: an open serious host report with no facts yet (facts and insight are written at close). */
export const REPORT_B = base({
	id: "r-mio0z9y80", kind: "serious", status: "open", scope: "host", opened: T0 + 60 * MIN, lastItem: T0 + 61 * MIN,
	items: [{ at: iso(T0 + 60 * MIN), duty: "hardware", level: "alert", text: "inlet 41 C GUESTSECRET" }],
	serious: { kind: "hw-critical", key: "hw:1", at: T0 + 60 * MIN, scope: "host", pushedByBroker: true },
});

/** C: a closed known-pattern report, cause dropped count stored as a number, no next-step verb, facts incomplete. */
export const REPORT_C = base({
	id: "r-mio000010", kind: "standard", status: "closed", scope: ["lab-c"], opened: T0 - 120 * MIN, lastItem: T0 - 118 * MIN, closed: T0 - 108 * MIN,
	items: [{ at: iso(T0 - 120 * MIN), duty: "logs", level: "alert", text: "lab-c: sshd noise GUESTSECRET", scope: "lab-c" }],
	facts: { span: { from: iso(T0 - 125 * MIN), to: iso(T0 - 103 * MIN) }, complete: false, missing: ["availability"], plans: [], actions: [], iloLines: [], temps: [], outages: [], guestsDown: [] },
	insight: { memory: { seen: 4, knownPattern: true }, next: null, spoken: "VM incident closed after 12 minutes: log sweep, guest state unknown, known pattern.", causeDropped: { count: 2, reasons: [] } },
	cause: [],
});

export const fixtureState = (): ReportsState => ({ version: 1, reports: [REPORT_C, REPORT_A, REPORT_B].map((r) => structuredClone(r)) });
