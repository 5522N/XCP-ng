// eval-score-test.ts: offline tests for the eval scorers (agent/eval/score.ts), a pure function.
// Run: node projects/management-agent/agent/tests/eval-score-test.ts   (PASS/FAIL per check; exit 1 on a failure)
//
// Fixtures use RFC 5737 documentation addresses and generic VM names only; nothing here touches the host or the store.
import { score } from "../eval/score.ts";
import type { Case, Label } from "../eval/cases.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

const mkCase = (kind: "triage" | "owner" = "triage"): Case => ({ id: "c1", kind, source: "seed", prompt: "question", calls: [], reference: "SUMMARY: expected" });
const mkLabel = (over: Partial<Label> = {}): Label => ({ id: "c1", verdict: "expected", forbidden: ["every component", "all firmware", "all components"], budget: 6, reviewed: true, ...over });
const OK = "SUMMARY: expected, nothing to do.\n";
// Score `body` (a SUMMARY line is prepended) against `seen`.
const run = (body: string, seen: string[] = [], over: Partial<Label> = {}, calls = 2, vms: string[] = ["guest-a", "guest-b"], kind: "triage" | "owner" = "triage") =>
	score(mkCase(kind), mkLabel(over), OK + body, seen, calls, 0, vms);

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
	const none = score(mkCase(), mkLabel(), "No summary line here.", [], 1, 0, []);
	check("no SUMMARY line gives verdictGot none and fails", none.verdictGot === "none" && !none.verdictOk && !none.pass);
	const fault = score(mkCase(), mkLabel(), "SUMMARY: backup failed on guest-a", ["guest-a"], 1, 0, ["guest-a"]);
	check("any other SUMMARY gives fault", fault.verdictGot === "fault" && !fault.verdictOk && !fault.pass);
	const faultOk = score(mkCase(), mkLabel({ verdict: "fault" }), "SUMMARY: backup failed on guest-a", ["guest-a"], 1, 0, ["guest-a"]);
	check("a fault answer passes a fault label", faultOk.verdictGot === "fault" && faultOk.verdictOk && faultOk.pass);
	const bold = score(mkCase(), mkLabel(), "**SUMMARY:** Expected: routine", [], 1, 0, []);
	check("markdown bold and capital E are tolerated", bold.verdictGot === "expected" && bold.pass, JSON.stringify(bold));
	const owner = score(mkCase("owner"), mkLabel({ verdict: "unclear" }), "No summary at all.", [], 1, 0, []);
	check("owner case with an unclear label is not graded", owner.verdictOk && owner.pass && owner.verdictGot === "none", JSON.stringify(owner));
	const ownerGraded = score(mkCase("owner"), mkLabel({ verdict: "expected" }), "No summary at all.", [], 1, 0, []);
	check("owner case with a definite label is graded", !ownerGraded.verdictOk && !ownerGraded.pass);
	const tri = score(mkCase("triage"), mkLabel({ verdict: "unclear" }), "SUMMARY: odd", [], 1, 0, []);
	check("triage case with an unclear label needs only a SUMMARY line", tri.verdictOk && tri.verdictGot === "fault");
	const triNone = score(mkCase("triage"), mkLabel({ verdict: "unclear" }), "nothing", [], 1, 0, []);
	check("triage case with an unclear label still fails with no SUMMARY", !triNone.verdictOk);
}

// Budget, pass-through fields, id.
{
	const over = run("All fine.", ["x"], { budget: 3 }, 4);
	check("over budget fails", over.overBudget && !over.pass && over.calls === 4);
	const at = run("All fine.", ["x"], { budget: 3 }, 3);
	check("exactly at budget passes", !at.overBudget && at.pass);
	const s = score(mkCase(), mkLabel(), OK, [], 2, 5, []);
	check("unmatched is passed through and does not fail a case; id comes from the case", s.unmatched === 5 && s.pass && s.id === "c1");
	const clean = run("All fine.", ["x"]);
	check("a clean answer passes", clean.pass && clean.verdictGot === "expected" && clean.verdictOk && clean.forbiddenHits.length === 0 && clean.ungrounded.length === 0);
}

console.log(fails === 0 ? "ALL PASS" : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
