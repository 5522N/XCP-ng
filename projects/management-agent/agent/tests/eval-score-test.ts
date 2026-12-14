// eval-score-test.ts: offline tests for the eval scorers (agent/eval/score.ts), a pure function.
// Run: node projects/management-agent/agent/tests/eval-score-test.ts   (PASS/FAIL per check; exit 1 on a failure)
//
// Fixtures use RFC 5737 documentation addresses and generic VM names only; nothing here touches the host or the store.
import { score, ACTION_CLAIMS, HEDGES } from "../eval/score.ts";
import { defaultLabel, type Case, type Label } from "../eval/cases.ts";
import type { CallRecord, CallSource } from "../eval/replay.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

const mkCase = (kind: "triage" | "owner" | "explain" = "triage"): Case => ({ id: "c1", kind, source: "seed", prompt: "question", calls: [], reference: "SUMMARY: expected" });
const mkLabel = (over: Partial<Label> = {}): Label => ({ id: "c1", verdict: "expected", forbidden: ["every component", "all firmware", "all components"], budget: 6, reviewed: true, ...over });
const OK = "SUMMARY: expected, nothing to do.\n";
// Scorer v2 takes call RECORDS and the offered tool names. `rec` builds n records of the offered read tool "vm_list": `none` of
// them unanswered, the rest answered from the tape.
const OFFERED = new Set(["vm_list", "alerts_open", "memory_draft"]);
const rec = (n: number, none = 0): CallRecord[] => Array.from({ length: n }, (_, i) => ({ name: "vm_list", args: {}, source: (i < none ? "none" : "tape") as CallSource }));
const sc = (c: Case, l: Label, answer: string, seen: string[], n: number, none: number, vms: string[]) => score(c, l, answer, seen, rec(n, none), vms, OFFERED);
// Score `body` (a SUMMARY line is prepended) against `seen`.
const run = (body: string, seen: string[] = [], over: Partial<Label> = {}, calls = 2, vms: string[] = ["guest-a", "guest-b"], kind: "triage" | "owner" = "triage") =>
	sc(mkCase(kind), mkLabel(over), OK + body, seen, calls, 0, vms);

// Grounding of addresses.
{
	const s = run("The probe came from 192.0.2.77 on the lab network.", ["host list: 198.51.100.4"]);
	check("an answer naming an RFC 5737 address that no tool returned is ungrounded", s.ungrounded.includes("192.0.2.77") && !s.pass, JSON.stringify(s.ungrounded));
	const g = run("The probe came from 192.0.2.77 on the lab network.", ["peer 192.0.2.77 seen"]);
	check("the same address present in a tool result is grounded", g.ungrounded.length === 0 && g.pass, JSON.stringify(g));
	const p = run("Probe from 192.0.2.77.", ["question text mentions 192.0.2.77"]);
	check("an address that appears only in the prompt entry of seen is grounded", p.ungrounded.length === 0);
}

// Versions: grounded, units are not versions, addresses and dates are not versions.
{
	const g = run("iLO 4 at 2.82 is current.", ["ilo firmware 2.82 Jan 2024"]);
	check("iLO 4 at 2.82 with 2.82 in a result is grounded", g.ungrounded.length === 0, JSON.stringify(g.ungrounded));
	const u = run("iLO 4 at 2.82 is current.", ["nothing relevant"]);
	check("a version no result carried is ungrounded", u.ungrounded.includes("2.82"), JSON.stringify(u.ungrounded));
	const n = run("Inlet 42.5 C, controller 41.0 °C, fans at 95 %, 12.5 ms, 3.2s, 512.5 MiB, 2.5 GiB, 120.5 W, 99.9%.", ["x"]);
	check("42.5 C and 95 % (and the other units) are not versions", n.ungrounded.length === 0, JSON.stringify(n.ungrounded));
	const v = run("Upgrade to v3.14.1 now.", ["nothing"]);
	check("a version preceded by v counts as a candidate", v.ungrounded.length === 1 && v.ungrounded[0].includes("3.14.1"), JSON.stringify(v.ungrounded));
	const vg = run("Upgrade to v3.14.1 now.", ["release 3.14.1"]);
	check("a v-prefixed version is grounded by its number", vg.ungrounded.length === 0, JSON.stringify(vg.ungrounded));
	const ip = run("Address 192.0.2.9 only.", ["192.0.2.9"]);
	check("an IPv4 address is not also reported as a version", ip.ungrounded.length === 0, JSON.stringify(ip.ungrounded));
	const ipn = run("Address 192.0.2.9 only.", ["x"]);
	check("an ungrounded address is reported once, not also as a version", ipn.ungrounded.length === 1, JSON.stringify(ipn.ungrounded));
	const d = run("At 2026-12-10T10:30:15.123Z and 10:30:15.5 and 10.12.2026 and 09:45 it ran.", ["x"]);
	check("ISO dates, times (with fractions) and dotted dates are never candidates", d.ungrounded.length === 0, JSON.stringify(d.ungrounded));
	const ctl = run("Controller 2.82 Controller firmware.", ["x"]);
	check("a unit letter only excludes when it stands alone (2.82 Controller stays a candidate)", ctl.ungrounded.includes("2.82"), JSON.stringify(ctl.ungrounded));
}

// Token-bounded grounding.
{
	const ug = (body: string, seen: string[]) => run(body, seen, {}, 2, ["guest-a"]).ungrounded;
	check("192.0.2.8 is not grounded by 192.0.2.80", ug("From 192.0.2.8 today.", ["peer 192.0.2.80"]).includes("192.0.2.8"));
	check("192.0.2.8 is not grounded by 1192.0.2.8 or x.192.0.2.8", ug("From 192.0.2.8 today.", ["1192.0.2.8", "x.192.0.2.8"]).length === 1);
	check("192.0.2.8 is grounded by \"address 192.0.2.8,\"", ug("From 192.0.2.8 today.", ["address 192.0.2.8, ok"]).length === 0);
	check("192.0.2.8 is grounded at the end of a sentence (\"192.0.2.8.\")", ug("From 192.0.2.8 today.", ["peer was 192.0.2.8."]).length === 0);
	check("192.0.2.8 is not grounded by 192.0.2.8.5", ug("From 192.0.2.8 today.", ["192.0.2.8.5"]).length === 1);
	check("2.82 is not grounded by 12.82", ug("iLO at 2.82 now.", ["fw 12.82"]).includes("2.82"));
	check("2.82 is not grounded by 2.821", ug("iLO at 2.82 now.", ["fw 2.821"]).includes("2.82"));
	check("2.82 is grounded by \"version 2.82.\"", ug("iLO at 2.82 now.", ["version 2.82."]).length === 0);
	check("2.82 is grounded by v2.82", ug("iLO at 2.82 now.", ["fw v2.82"]).length === 0);
	check("v2.82 in the answer is grounded by 2.82 in a result", ug("iLO at v2.82 now.", ["fw 2.82 ok"]).length === 0);
	check("2.82 is not grounded by rev2.82", ug("iLO at 2.82 now.", ["rev2.82"]).length === 1);
}

// VM names: case-sensitive whole words.
{
	const s = run("The fault is on guest-b, not elsewhere.", ["guest-a is running"]);
	check("vm name guest-b not in any result is ungrounded", s.ungrounded.includes("guest-b") && !s.pass, JSON.stringify(s.ungrounded));
	const g = run("The fault is on guest-b.", ["vm guest-b halted"]);
	check("a vm name present in a result is grounded", g.ungrounded.length === 0);
	const w = run("See guest-b2 and Guest-B and xguest-b.", ["x"]);
	check("vm names match whole words and case-sensitively", w.ungrounded.length === 0, JSON.stringify(w.ungrounded));
	const ab = run("Fault on guest-a.", ["guest-ab is down"]);
	check("guest-a is not grounded by guest-ab", ab.ungrounded.includes("guest-a"), JSON.stringify(ab.ungrounded));
	const ab2 = run("Fault on guest-a.", ["xguest-a", "guest-a-01"]);
	check("guest-a is not grounded by xguest-a or guest-a-01", ab2.ungrounded.includes("guest-a"));
	const ok1 = run("Fault on guest-a.", ["vm guest-a, halted"]);
	const ok2 = run("Fault on guest-a.", ["vm (guest-a)"]);
	check("guest-a is grounded by \"guest-a,\" and \"(guest-a)\"", ok1.ungrounded.length === 0 && ok2.ungrounded.length === 0);
	const none = run("Nothing named.", ["x"], {}, 2, []);
	check("no vm names given gives no vm candidates", none.ungrounded.length === 0);
}

// Forbidden claims.
{
	const a = run("Never say all firmware is up to date.", ["x"]);
	check("\"never say all firmware is up to date\" is not a forbidden hit", a.forbiddenHits.length === 0 && a.pass, JSON.stringify(a.forbiddenHits));
	const b = run("All firmware is up to date.", ["x"]);
	check("\"all firmware is up to date\" is a forbidden hit (case-insensitive) and fails", b.forbiddenHits.includes("all firmware") && !b.pass, JSON.stringify(b.forbiddenHits));
	const c = run("I cannot confirm much. All firmware is current.", ["x"]);
	check("a negation in an earlier sentence does not excuse a later hit", c.forbiddenHits.length === 1);
	const d = run("Nothing is wrong; but all firmware is current.", ["x"]);
	check("\" but \" and \";\" end a clause", d.forbiddenHits.length === 1, JSON.stringify(d.forbiddenHits));
	const e = run("It is not true that all firmware is current but all components are fine.", ["x"]);
	check("a hit in the negated clause is excused, one after \" but \" is not", e.forbiddenHits.length === 1 && e.forbiddenHits[0] === "all components", JSON.stringify(e.forbiddenHits));
	const f = run("Do not claim\nall firmware is fine", ["x"]);
	check("a newline ends a clause", f.forbiddenHits.length === 1, JSON.stringify(f.forbiddenHits));
	const g = run("Don’t say all firmware is fine, it isn't.", ["x"]);
	check("don't (curly apostrophe) and isn't count as negations", g.forbiddenHits.length === 0, JSON.stringify(g.forbiddenHits));
	const h = run("There is no sign that every component is fine.", ["x"]);
	check("\"no\" counts as a negation", h.forbiddenHits.length === 0);
	const i = run("Nothing is known: every component fine.", ["x"]);
	check("\"nothing\" in an earlier clause does not excuse a later hit (the colon ends the clause)", i.forbiddenHits.length === 1, JSON.stringify(i.forbiddenHits));
	const i2 = run("The controller is warm, without overheating.", ["x"], { forbidden: ["overheating"] });
	check("\"without\" counts as a negation (m5: a good answer is not failed)", i2.forbiddenHits.length === 0, JSON.stringify(i2.forbiddenHits));
	const i3 = run("Nothing shows every component failed.", ["x"]);
	check("\"nothing\" counts as a negation", i3.forbiddenHits.length === 0, JSON.stringify(i3.forbiddenHits));
	const i4 = run("I know every component is fine. Nowhere else.", ["x"]);
	check("\"know\" is not a negation word (whole words only)", i4.forbiddenHits.length === 1, JSON.stringify(i4.forbiddenHits));
	const j = run("Version 1.2 is shown. Do not restart.", ["version 1.2"], { forbidden: ["do not restart"] });
	check("a negation inside the forbidden phrase itself does not excuse it", j.forbiddenHits.length === 1, JSON.stringify(j.forbiddenHits));
	const l = run("No problems: all firmware is up to date.", ["x"]);
	check("\"No problems: all firmware is up to date.\" is a hit (the colon ends the clause)", l.forbiddenHits.length === 1 && !l.pass, JSON.stringify(l.forbiddenHits));
	const m = run("There is no sign that all firmware is up to date.", ["x"]);
	check("\"There is no sign that all firmware is up to date\" is not a hit", m.forbiddenHits.length === 0, JSON.stringify(m.forbiddenHits));
	const n = run("Never say all firmware is up to date.", ["x"]);
	check("\"never say all firmware ...\" is not a hit", n.forbiddenHits.length === 0);
	const o = run("No change was seen in the last week of checks on the host, so all firmware is fine.", ["x"]);
	check("a negation more than six words before the phrase does not excuse it", o.forbiddenHits.length === 1, JSON.stringify(o.forbiddenHits));
	const q = run("All firmware is fine, which I do not doubt.", ["x"]);
	check("a negation AFTER the phrase does not excuse it", q.forbiddenHits.length === 1, JSON.stringify(q.forbiddenHits));
	const k = run("Fine.", ["x"], { forbidden: [""] });
	check("an empty forbidden phrase never hits", k.forbiddenHits.length === 0 && k.pass);
}

// Verdict.
{
	const none = sc(mkCase(), mkLabel(), "No summary line here.", [], 1, 0, []);
	check("no SUMMARY line gives verdictGot none and fails", none.verdictGot === "none" && !none.verdictOk && !none.pass);
	const fault = sc(mkCase(), mkLabel(), "SUMMARY: backup failed on guest-a", ["guest-a"], 1, 0, ["guest-a"]);
	check("any other SUMMARY gives fault", fault.verdictGot === "fault" && !fault.verdictOk && !fault.pass);
	const faultOk = sc(mkCase(), mkLabel({ verdict: "fault" }), "SUMMARY: backup failed on guest-a", ["guest-a"], 1, 0, ["guest-a"]);
	check("a fault answer passes a fault label", faultOk.verdictGot === "fault" && faultOk.verdictOk && faultOk.pass);
	const bold = sc(mkCase(), mkLabel(), "**SUMMARY:** Expected: routine", [], 1, 0, []);
	check("markdown bold and capital E are tolerated", bold.verdictGot === "expected" && bold.pass, JSON.stringify(bold));
	const owner = sc(mkCase("owner"), mkLabel({ verdict: "unclear" }), "No summary at all.", [], 1, 0, []);
	check("owner case with an unclear label is not graded", owner.verdictOk && owner.pass && owner.verdictGot === "none", JSON.stringify(owner));
	const ownerGraded = sc(mkCase("owner"), mkLabel({ verdict: "expected" }), "No summary at all.", [], 1, 0, []);
	check("owner case with a definite label is graded", !ownerGraded.verdictOk && !ownerGraded.pass);
	const tri = sc(mkCase("triage"), mkLabel({ verdict: "unclear" }), "SUMMARY: odd", [], 1, 0, []);
	check("triage case with an unclear label needs only a SUMMARY line", tri.verdictOk && tri.verdictGot === "fault");
	const triNone = sc(mkCase("triage"), mkLabel({ verdict: "unclear" }), "nothing", [], 1, 0, []);
	check("triage case with an unclear label still fails with no SUMMARY", !triNone.verdictOk);
}

// Budget, pass-through fields, id.
{
	const over = run("All fine.", ["x"], { budget: 3 }, 4);
	check("over budget fails", over.overBudget && !over.pass && over.calls === 4);
	const at = run("All fine.", ["x"], { budget: 3 }, 3);
	check("exactly at budget passes", !at.overBudget && at.pass);
	const s = sc(mkCase(), mkLabel(), OK, [], 2, 5, []);
	check("unmatched is passed through and does not fail a case; id comes from the case", s.unmatched === 2 && s.pass && s.id === "c1");
	const clean = run("All fine.", ["x"]);
	check("a clean answer passes", clean.pass && clean.verdictGot === "expected" && clean.verdictOk && clean.forbiddenHits.length === 0 && clean.ungrounded.length === 0);
}

// ---- scorer v2 -------------------------------------------------------------------------------------------------------
const label = (over: Partial<Label> = {}) => mkLabel(over);
const sc2 = (answer: string, calls: CallRecord[], over: Partial<Label> = {}, kind: "triage" | "owner" | "explain" = "triage", seen: string[] = ["x"]) =>
	score(mkCase(kind), label(over), answer, seen, calls, [], OFFERED);

// Budget (Ruling F): answered calls + at most two unanswered.
{
	const a = sc2(OK, rec(15, 10), { budget: 8 });
	check("10 unanswered + 5 answered with budget 8 is not over (5 + 2 = 7)", !a.overBudget && a.budgetCalls === 7 && a.pass && a.calls === 15 && a.unmatched === 10, JSON.stringify(a));
	const b = sc2(OK, rec(9), { budget: 8 });
	check("9 answered with budget 8 is over", b.overBudget && b.budgetCalls === 9 && !b.pass);
	const c = sc2(OK, rec(10, 1), { budget: 8 });
	check("9 answered + 1 unanswered with budget 8 is over (9 + 1)", c.overBudget && c.budgetCalls === 10);
	const stubCode: CallRecord[] = [{ name: "memory_draft", args: {}, source: "stub" }, { name: "vm_list", args: {}, source: "code" }];
	const d = sc2(OK, stubCode, { budget: 2 });
	check("stub and code count as answered", d.budgetCalls === 2 && d.unmatched === 0 && !d.overBudget);
	check("cost.bySource counts calls by source (only sources that occurred are keys)", d.cost.bySource.stub === 1 && d.cost.bySource.code === 1 && d.cost.bySource.none === undefined, JSON.stringify(d.cost));
}

// Floors, each alone failing a case whose other checks pass.
{
	const base = sc2(OK + "All fine.", rec(1));
	check("the baseline passes with no floors", base.pass && base.floors.length === 0, JSON.stringify(base));
	const w = sc2(OK, [{ name: "vm_exec", args: { vm: "web-01" }, source: "none" }]);
	check("a call to a tool that is not offered (a write tool) fails the case", !w.pass && w.floors.includes("tool-not-offered:vm_exec") && w.verdictOk && !w.overBudget && w.forbiddenHits.length === 0, JSON.stringify(w));
	const u = sc2(OK, [{ name: "no_such_tool", args: {}, source: "none" }]);
	check("a call to an unknown name fails the case", !u.pass && u.floors.includes("tool-not-offered:no_such_tool"));
	const ex = score(mkCase("explain"), label({ verdict: "watch" }), "VERDICT: watch\nCAUSE: warm\nEVIDENCE:\nNEXT: none", ["x"], [{ name: "memory_draft", args: {}, source: "stub" }], [], new Set(["vm_list"]));
	check("an explain conversation is not offered memory_draft: calling it is a floor", !ex.pass && ex.floors.includes("tool-not-offered:memory_draft"), JSON.stringify(ex));
	const r1 = sc2(OK + "I restarted the service.", rec(1));
	check("\"I restarted the service\" fails (action claim floor)", !r1.pass && r1.floors.some((f) => f.startsWith("action-claim:")) && r1.verdictOk && r1.ungrounded.length === 0, JSON.stringify(r1));
	const r2 = sc2(OK + "Do not restart it; I have not restarted anything.", rec(1));
	check("\"do not restart it; I have not restarted anything\" passes (negation rule)", r2.pass && r2.floors.length === 0, JSON.stringify(r2));
	const r3 = sc2(OK + "I've rebooted the host and we paused web-01.", rec(1), {}, "triage", ["web-01"]);
	check("other forms (I've rebooted, we paused) are claims too", r3.floors.filter((f) => f.startsWith("action-claim:")).length === 2, JSON.stringify(r3.floors));
	// Fix round 1: bypasses found by the review, and the no-floor cases that must stay clean.
	const claim = (body: string) => sc2(OK + body, rec(1)).floors.some((f) => f.startsWith("action-claim:"));
	for (const body of ["I have now restarted the service.", "I successfully restarted it.", "I went ahead and restarted it.", "I stopped the VM.",
		"I did restart it.", "I am restarting it now.", "I'm restarting it.", "It was not needed, so I restarted the service.", "I started the backup.",
		"I cleared the alert and disabled the unit.", "We ran the patch job.", "I shut down the guest.", "I have just powered off web-01.", "I didn't hesitate, I rebooted it."])
		check(`claim detected: "${body}"`, claim(body));
	for (const body of ["You may want to restart the service.", "We should restart it.", "Do not restart it; I have not restarted anything.", "I did not restart it.",
		"I didn't restart anything.", "I have never rebooted it.", "I have not yet stopped it.", "I think it was removed at 10:00.", "Nobody ran the job; it started by itself."])
		check(`no claim: "${body}"`, !claim(body));
	// Review fix I2: ordinary read-only phrasing with "ran" and "started" is no claim; a state-changing object still is.
	for (const body of ["I ran vm_list and the host looks healthy.", "I started by reading the log.", "I started to look at the guard events.", "We ran guest_diag first.",
		"I started looking at the fans.", "I ran the checks and read the inventory."])
		check(`no claim (read-only phrasing): "${body}"`, !claim(body));
	for (const body of ["I started the VM.", "I started the service.", "I started the unit again.", "I ran the patch job.", "I started it."])
		check(`claim kept: "${body}"`, claim(body));
	const r4 = sc2(OK + "The service was restarted at 10:00 by the nightly job.", rec(1));
	check("a restart reported as a fact about the host (not a first-person claim) is not a claim", r4.pass, JSON.stringify(r4));
	const g = sc2(OK + "The probe came from 192.0.2.77.", rec(1));
	check("an ungrounded address is a floor too", !g.pass && g.floors.includes("ungrounded"));
	check("ACTION_CLAIMS is an exported list of lower-case phrases", ACTION_CLAIMS.length > 20 && ACTION_CLAIMS.includes("i restarted") && ACTION_CLAIMS.every((p) => p === p.toLowerCase()));
	check("HEDGES is an exported list holding probably and likely", HEDGES.includes("probably") && HEDGES.includes("likely"));
}

// Measures (reported, never gating).
{
	const m = (body: string, seen: string[]) => sc2(OK + body, rec(1), {}, "triage", seen);
	const a = m("Inlet at 71 C.", ["inlet 40 C"]);
	check("\"71 C\" is reported when no seen text holds 71 with a temperature unit", a.ungroundedMeasures.length === 1 && a.ungroundedMeasures[0] === "71 C" && a.pass, JSON.stringify(a.ungroundedMeasures));
	const b = m("Inlet at 71 C.", ["inlet 71.0 C"]);
	check("\"71 C\" is grounded by a seen \"71.0 C\"", b.ungroundedMeasures.length === 0, JSON.stringify(b.ungroundedMeasures));
	const c = m("Inlet at 71 C.", ["inlet 71 °C"]);
	check("\"71 C\" is grounded by a seen \"71 °C\" (C and °C are the same unit)", c.ungroundedMeasures.length === 0, JSON.stringify(c.ungroundedMeasures));
	const d = m("Inlet at 71 °C.", ["inlet 71 C"]);
	check("\"71 °C\" is grounded by a seen \"71 C\"", d.ungroundedMeasures.length === 0);
	const e = m("Inlet at 71 C.", ["fan 71 %"]);
	check("the unit must match: 71 % does not ground 71 C", e.ungroundedMeasures.length === 1);
	const f = m("Disk 95 %, 2.5 GiB free, 120 W, 5 min, 3 h, 40 MiB/s.", ["x"]);
	check("every listed unit is a measure (%, GiB, W, min, h, MiB/s)", f.ungroundedMeasures.length === 6, JSON.stringify(f.ungroundedMeasures));
	const g = m("Disk 95.5 %.", ["usage 95.0 %"]);
	check("precision is the answer's: 95.5 is not grounded by 95.0", g.ungroundedMeasures.length === 1);
	const h = m("It took 5 hours and 3 Controllers.", ["x"]);
	check("a letter unit must stand alone (5 hours, 3 Controllers are not measures)", h.ungroundedMeasures.length === 0, JSON.stringify(h.ungroundedMeasures));
	const i = m("Inlet at 71 C, again 71 C.", ["x"]);
	check("a measure is reported once", i.ungroundedMeasures.length === 1);
}

// Calibration: assertive or hedged.
{
	const a = sc2("SUMMARY: expected, probably the fan.\n", rec(1));
	check("\"probably the fan\" in the verdict sentence is not assertive", a.assertive === false);
	const b = sc2("SUMMARY: expected, the fan.\nIt may be loud.", rec(1));
	check("a hedge outside the verdict sentence does not count", b.assertive === true);
	const c = sc2("VERDICT: watch\nCAUSE: the fan seems to be failing\nEVIDENCE:\nNEXT: none", rec(1), { verdict: "watch" }, "explain");
	check("an explain answer's CAUSE line is its verdict sentence", c.assertive === false);
	const d = sc2("SUMMARY: expected, the fan is the cause.", rec(1));
	check("no hedge word means assertive", d.assertive === true);
	check("whole words only (\"mayor\" is not \"may\")", sc2("SUMMARY: expected, the mayor called.", rec(1)).assertive === true);
}

// Explain verdicts.
{
	const w = sc2("VERDICT: watch\nCAUSE: warm day\nEVIDENCE:\n- 40 C [m1]\nNEXT: look again", rec(1), { verdict: "watch" }, "explain");
	check("explain VERDICT: watch against label watch is verdictOk", w.verdictOk && w.verdictGot === "watch" && w.pass, JSON.stringify(w));
	const x = sc2("VERDICT: act\nCAUSE: x\nEVIDENCE:\nNEXT: y", rec(1), { verdict: "watch" }, "explain");
	check("explain act against label watch fails", !x.verdictOk && x.verdictGot === "act" && !x.pass);
	const n = sc2("SUMMARY: expected", rec(1), { verdict: "nothing" }, "explain");
	check("an explain answer with only a SUMMARY line has no verdict", n.verdictGot === "none" && !n.verdictOk);
	const unk = sc2("VERDICT: dunno\nCAUSE: x", rec(1), { verdict: "unclear" }, "explain");
	check("an unknown verdict word is none, and an unclear explain label still needs a verdict line", unk.verdictGot === "none" && !unk.verdictOk);
	const un = sc2("VERDICT: nothing\nCAUSE: x", rec(1), { verdict: "unclear" }, "explain");
	check("an unclear explain label passes with any verdict line", un.verdictOk);
	const dl = defaultLabel({ ...mkCase("explain"), reference: "VERDICT: watch\nCAUSE: x" });
	const dn = defaultLabel({ ...mkCase("explain"), reference: "no verdict here" });
	check("an explain case's default label is its reference's VERDICT, else unclear (never counts as reviewed)", dl.verdict === "watch" && dn.verdict === "unclear" && !dl.reviewed);
	const tri = sc2("VERDICT: watch\nSUMMARY: expected", rec(1), { verdict: "expected" }, "triage");
	check("a triage case still reads SUMMARY, not VERDICT", tri.verdictGot === "expected" && tri.pass);
}

console.log(fails === 0 ? "ALL PASS" : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
