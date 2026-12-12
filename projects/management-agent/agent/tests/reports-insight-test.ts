// reports-insight-test.ts: unit tests for the incident report insight (src/reports-insight.ts, roadmap 2.3, Task 3: the
// spec's "Ambitions"): episode memory, the next step with a track record, the fact-check of the model's cause lines and
// the spoken line. No broker, no model, no durable store: reports and facts are fixtures, every input is frozen (the
// module must never change its inputs). Fixture names only (lab-a, lab-b ...), no site values.
// Run: node projects/management-agent/agent/tests/reports-insight-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAUSE_LINE_MAX, CAUSE_LINES_MAX, checkCause, episodeMemory, type FactsLike, type Memory, NEXT_STEP_VERBS, nextStep, spokenLine } from "../src/reports-insight.ts";
import type { Report, ReportItem } from "../src/reports.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const deepFreeze = <T>(o: T): T => { if (o && typeof o === "object") { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o); } return o; };
const T0 = Date.parse("2026-12-12T10:00:00Z"), MIN = 60_000, DAY = 24 * 3600_000;
const iso = (t: number) => new Date(t).toISOString();
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/** Facts in the shape Task 2's buildFacts returns (only the fields the insight reads). span = opened-5 min .. closed+5 min. */
function facts(opened: number, closed: number, o: Partial<FactsLike> = {}): FactsLike {
	return { span: { from: iso(opened - 5 * MIN), to: iso(closed + 5 * MIN) }, complete: true, plans: [], actions: [], guestsDown: [], ...o };
}
type R = { id: string; fps?: string[]; duties?: string[]; opened?: number; minutes?: number; status?: Report["status"]; kind?: Report["kind"];
	scope?: Report["scope"]; f?: FactsLike | null | "auto"; cause?: string[]; serious?: boolean; links?: string[]; items?: ReportItem[] };
/** A report fixture: one alert item per fingerprint (duty from `duties`, cycling), closed after `minutes` by default. */
function rep(o: R): Report {
	const opened = o.opened ?? T0, minutes = o.minutes ?? 20, status = o.status ?? "closed";
	const closed = status === "closed" ? opened + minutes * MIN : null;
	const duties = o.duties ?? ["hardware"];
	const items: ReportItem[] = o.items ?? (o.fps ?? []).map((fp, i) => ({ at: iso(opened + i * 1000), duty: duties[i % duties.length], level: "alert", text: `alert ${fp}`, fp }));
	const f = o.f === undefined || o.f === "auto" ? facts(opened, closed ?? opened + minutes * MIN) : o.f;
	return deepFreeze({ id: o.id, kind: o.kind ?? "standard", status, scope: o.scope ?? "host", opened, lastItem: opened, closed, items, dropped: 0,
		links: o.links ?? [], ...(o.serious ? { serious: { kind: "hw-critical", key: `k-${o.id}`, at: opened, scope: "host", pushedByBroker: true } } : {}),
		pushed: {}, logged: {}, triage: { runs: 0, fpsAtLast: [] }, ...(f === null ? {} : { facts: f }), ...(o.cause ? { cause: o.cause } : {}) } as Report);
}
const DAYS = (n: number) => T0 - n * DAY;

// ===================================================================================== episode memory
{
	const cur = rep({ id: "r-cur", fps: ["a", "b"], status: "open" });
	const past = deepFreeze([
		rep({ id: "r1", fps: ["a", "b"], opened: DAYS(9), minutes: 12, cause: ["fans ramped after power-on"] }), // Jaccard 1
		rep({ id: "r2", fps: ["a", "c", "d"], opened: DAYS(8) }),                                                     // 1/4: no
		rep({ id: "r3", fps: ["a", "b", "c"], opened: DAYS(3), minutes: 22 }),                                         // 2/3: yes
		rep({ id: "r4", fps: ["x"], opened: DAYS(2) }),                                                                // none shared
		rep({ id: "r-cur", fps: ["a", "b"], opened: DAYS(1) }),                                                        // itself: excluded
		rep({ id: "r6", fps: ["a", "b"], opened: DAYS(1), status: "open" }),                                           // not closed: excluded
		rep({ id: "r7", fps: [], opened: DAYS(1) }),                                                                   // no fps: never matches
	]);
	const m = episodeMemory(cur, past);
	check("memory: seen counts Jaccard >= 0.5 matches only (closed, not itself, at least one fp shared)", m.seen === 2, JSON.stringify(m));
	check("memory: last is the newest match (r3), with its opening time and minutes", m.last?.id === "r3" && m.last.at === iso(DAYS(3)) && m.last.minutes === 22, JSON.stringify(m.last));
	check("memory: last.resolvedBy 'itself' for a complete-facts report with no plans or actions", m.last?.resolvedBy === "itself");
	check("memory: last.cause absent when the matched report had none", m.last?.cause === undefined);
	const m1 = episodeMemory(cur, deepFreeze([past[0]]));
	check("memory: last.cause is the matched report's first (checked) cause line", m1.last?.cause === "fans ramped after power-on");
	{
		const long = episodeMemory(cur, deepFreeze([rep({ id: "rl", fps: ["a", "b"], opened: DAYS(1), cause: ["x".repeat(900) + "\u0007"] })]));
		check("memory: last.cause is cut to 200 printable characters", (long.last?.cause?.length ?? 999) <= 200 && !/[\u0000-\u001f]/.test(long.last?.cause ?? ""));
	}
	check("memory: two matches are not a known pattern", m.knownPattern === false);
	check("memory: a report with no fingerprints matches nothing", episodeMemory(rep({ id: "r-none", fps: [] }), past).seen === 0);
	check("memory: no past -> seen 0, no last", (() => { const e = episodeMemory(cur, []); return e.seen === 0 && e.last === undefined && !e.knownPattern; })());

	// resolvedBy, from the matched report's facts
	const by = (f: FactsLike | null) => episodeMemory(cur, deepFreeze([rep({ id: "rb", fps: ["a", "b"], opened: DAYS(1), f })])).last?.resolvedBy;
	const fo = DAYS(1), fc = DAYS(1) + 20 * MIN;
	check("memory: resolvedBy 'plan' when an owner plan finished in the span",
		by(facts(fo, fc, { plans: [{ id: "p-abc1", verb: "vm_clean_reboot", status: "done", at: iso(fo + 5 * MIN), vm: "lab-a" }] })) === "plan");
	check("memory: resolvedBy 'autopilot' when an autopilot (rb_*) plan ran", by(facts(fo, fc, { plans: [{ id: "p-abc2", verb: "rb_reboot", status: "done", at: iso(fo + 5 * MIN) }] })) === "autopilot");
	check("memory: resolvedBy 'autopilot' for an autopilot action", by(facts(fo, fc, { actions: [{ at: iso(fo + 5 * MIN), source: "autopilot", text: "restarted" }] })) === "autopilot");
	check("memory: resolvedBy 'unknown' without facts", by(null) === "unknown");
	check("memory: resolvedBy 'unknown' when the facts are incomplete", by(facts(fo, fc, { complete: false, missing: ["plans"] } as any)) === "unknown");

	// known pattern: >= 3 past matches, all closed by themselves, none with guests down, none serious
	const selfish = (id: string, d: number, extra: Partial<R> = {}) => rep({ id, fps: ["a", "b"], opened: DAYS(d), ...extra });
	const three = deepFreeze([selfish("k1", 10), selfish("k2", 7), selfish("k3", 4)]);
	check("memory: knownPattern after 3 self-closing matches", episodeMemory(cur, three).knownPattern === true);
	const gd = (d: number) => facts(DAYS(d), DAYS(d) + 20 * MIN, { guestsDown: [{ vm: "lab-a", minutes: 4 }] });
	check("memory: not a known pattern when one match had guests down",
		episodeMemory(cur, deepFreeze([selfish("k1", 10), selfish("k2", 7), selfish("k3", 4, { f: gd(4) })])).knownPattern === false);
	check("memory: not a known pattern when one match was serious",
		episodeMemory(cur, deepFreeze([selfish("k1", 10), selfish("k2", 7), selfish("k3", 4, { kind: "serious", serious: true })])).knownPattern === false);
	check("memory: not a known pattern when one match was linked to a serious report",
		episodeMemory(cur, deepFreeze([selfish("k1", 10), selfish("k2", 7), selfish("k3", 4, { links: ["s1"] }), rep({ id: "s1", kind: "serious", serious: true, fps: ["z"], opened: DAYS(4) })])).knownPattern === false);
	check("memory: not a known pattern when one match was resolved by a plan",
		episodeMemory(cur, deepFreeze([selfish("k1", 10), selfish("k2", 7), selfish("k3", 4, { f: facts(DAYS(4), DAYS(4) + 20 * MIN, { plans: [{ id: "p-x1", verb: "vm_start", status: "done", at: iso(DAYS(4) + MIN) }] }) })])).knownPattern === false);
	check("memory: not a known pattern when one match's facts are missing (unknown is not 'itself')",
		episodeMemory(cur, deepFreeze([selfish("k1", 10), selfish("k2", 7), selfish("k3", 4, { f: null })])).knownPattern === false);
	check("memory: a serious current report is never a known pattern", episodeMemory(rep({ id: "r-s", kind: "serious", serious: true, fps: ["a", "b"], status: "open" }), three).knownPattern === false);
	check("memory: rubbish in facts is read as unknown, never throws",
		episodeMemory(cur, deepFreeze([selfish("k1", 10, { f: { span: 5, plans: "x" } as any }), selfish("k2", 7), selfish("k3", 4)])).knownPattern === false);
}

// ===================================================================================== next step with a track record
{
	const plansTs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../broker/plans.ts"), "utf8");
	check("next step: every candidate verb is a case label of the broker's plans.ts", NEXT_STEP_VERBS.every((v) => plansTs.includes(`case "${v}":`)), NEXT_STEP_VERBS.join(","));
	check("next step: host_guests_up is not a candidate (no cycle id in the facts yet)", !NEXT_STEP_VERBS.includes("host_guests_up"));
	check("next step: no destructive, build, free-form or internal verb among the candidates",
		NEXT_STEP_VERBS.every((v) => !/destroy|delete|build|exec|setup|delegate|^rb_|firmware|sandbox/.test(v)), NEXT_STEP_VERBS.join(","));

	const cur = rep({ id: "n-cur", fps: ["a", "b"], scope: ["lab-a"], status: "open" });
	const curF = deepFreeze(facts(T0, T0 + 10 * MIN));
	const withPlan = (id: string, d: number, verb: string, status = "done", extra: Partial<R> = {}) =>
		rep({ id, fps: ["a", "b"], opened: DAYS(d), f: facts(DAYS(d), DAYS(d) + 20 * MIN, { plans: [{ id: `p-${id}`, verb, status, at: iso(DAYS(d) + 5 * MIN), vm: "lab-a" }] }), ...extra });
	const past = deepFreeze([withPlan("n1", 9, "vm_clean_reboot"), withPlan("n2", 6, "vm_clean_reboot"), withPlan("n3", 3, "vm_clean_reboot"), rep({ id: "n4", fps: ["q"], opened: DAYS(2) })]);
	const s = nextStep(cur, past, curF);
	check("next step: 3 of 3 for a verb that ran in three matching episodes that then closed",
		!!s && s.verb === "vm_clean_reboot" && s.record?.ok === 3 && s.record.of === 3 && /3 of 3/.test(s.line), JSON.stringify(s));
	check("next step: the line names no VM and no item text", !!s && !/lab-|alert /.test(s.line), s?.line);
	const p4 = deepFreeze([...past, withPlan("n5", 1, "vm_clean_reboot", "failed")]);
	const s4 = nextStep(cur, p4, curF);
	check("next step: a failed run counts in 'of' but not in 'ok' (3 of 4)", s4?.record?.ok === 3 && s4.record.of === 4 && /3 of 4/.test(s4.line), JSON.stringify(s4));
	const offList = deepFreeze([withPlan("o1", 9, "vm_exec"), withPlan("o2", 6, "sandbox_destroy"), withPlan("o3", 3, "rb_reboot"), withPlan("o4", 2, "snapshot_delete"), withPlan("o5", 1, "vm_build")]);
	check("next step: never a verb outside the list (vm_exec, sandbox_destroy, rb_reboot, snapshot_delete, vm_build) -> null", nextStep(cur, offList, curF) === null);
	check("next step: no matching past -> null", nextStep(cur, deepFreeze([rep({ id: "z", fps: ["q"] })]), curF) === null);
	check("next step: not offered while the same verb is already pending or running in this report",
		nextStep(cur, past, deepFreeze(facts(T0, T0 + 10 * MIN, { plans: [{ id: "p-now1", verb: "vm_clean_reboot", status: "pending", at: iso(T0 + MIN) }] }))) === null);
	check("next step: no suggestion when this report's plans could not be read",
		nextStep(cur, past, deepFreeze(facts(T0, T0 + 10 * MIN, { complete: false, missing: ["plans"] } as any))) === null
		&& nextStep(cur, past, deepFreeze({ span: curF.span, complete: false } as any)) === null);
	check("next step: incomplete facts with the plans read still give a suggestion",
		nextStep(cur, past, deepFreeze(facts(T0, T0 + 10 * MIN, { complete: false, missing: ["hardware"] } as any)))?.record?.ok === 3);
	const stillOpen = deepFreeze([withPlan("u1", 9, "vm_clean_reboot", "done", { status: "open" }), withPlan("u2", 6, "vm_clean_reboot"), withPlan("u3", 3, "vm_clean_reboot")]);
	const su = nextStep(cur, stillOpen, curF);
	check("next step: a past report that never closed does not count", su?.record?.of === 2 && su.record.ok === 2, JSON.stringify(su));
	const late = deepFreeze([rep({ id: "l1", fps: ["a", "b"], opened: DAYS(9), f: facts(DAYS(9), DAYS(9) + 20 * MIN, { plans: [{ id: "p-l1", verb: "vm_clean_reboot", status: "done", at: iso(DAYS(9) + 60 * MIN) }] }) })]);
	check("next step: a plan outside the past report's span is not counted", nextStep(cur, late, curF) === null);
	const bestOf = deepFreeze([withPlan("b1", 9, "vm_start", "failed"), withPlan("b2", 8, "vm_start", "failed"), withPlan("b3", 6, "vm_clean_reboot"), withPlan("b4", 5, "vm_clean_reboot")]);
	check("next step: the verb with the better record wins", nextStep(cur, bestOf, curF)?.verb === "vm_clean_reboot");
	check("next step: no verb that never worked is proposed", nextStep(cur, deepFreeze([withPlan("f1", 9, "vm_start", "failed")]), curF) === null);
}

// ===================================================================================== cause fact-check
{
	const vms = deepFreeze(["lab-a", "lab-a2", "lab-b"]);
	const items: ReportItem[] = [{ at: iso(T0), duty: "hardware", level: "alert", text: "fan 3 at 90 %", fp: "a" }, { at: iso(T0 + MIN), duty: "logs", level: "alert", text: "x", scope: "lab-a2", fp: "b" }];
	const host = rep({ id: "c-host", items, minutes: 30 });
	const vmRep = rep({ id: "c-vm", items, scope: ["lab-a2"], minutes: 30 });
	const f = deepFreeze(facts(T0, T0 + 30 * MIN, { plans: [{ id: "p-mx1abc", verb: "vm_clean_reboot", status: "done", at: iso(T0 + 3 * MIN) }] })); // span 09:55-10:35Z
	const one = (line: string, r = host) => checkCause(deepFreeze([line]), r, f, vms);
	const kept = (line: string, r = host) => { const c = one(line, r); return c.kept.length === 1 && c.dropped.length === 0; };
	const why = (line: string, r = host) => one(line, r).dropped[0]?.why ?? "";

	check("cause: a clean line is kept", kept("The fans ramped up after power-on at 10:05Z (hardware duty)."));
	check("cause: constants are 3 lines of at most 200 characters", CAUSE_LINES_MAX === 3 && CAUSE_LINE_MAX === 200);
	check("cause: a VM outside a VM report's scope is dropped", /VM outside/.test(why("lab-b ran out of memory", vmRep)), why("lab-b ran out of memory", vmRep));
	check("cause: a VM in scope is kept, and lab-a does not match inside lab-a2", kept("lab-a2 restarted its service", vmRep));
	check("cause: a VM name matches case-insensitively", /VM outside/.test(why("LAB-B was slow", vmRep)));
	check("cause: in a host report every listed VM is in scope", kept("lab-b was slow to answer"));
	check("cause: a plan id not in the facts is dropped", /plan id/.test(why("plan p-zz9999 rebooted it")));
	check("cause: a plan id in the facts is kept", kept("plan p-mx1abc rebooted it cleanly"));
	check("cause: a plan id is matched case-insensitively", kept("plan P-MX1ABC rebooted it"));
	check("cause: a distinctive duty name not among the items is dropped", /duty/.test(why("the autopilot restarted the service")));
	check("cause: a duty among the items is kept", kept("the hardware readings rose"));
	{
		const fa = (at: number, source: "autopilot" | "guard" | "hardware") => deepFreeze({ ...f, actions: [{ at: iso(at), source, text: "acted" }] });
		const k = (line: string, ff: FactsLike) => checkCause(deepFreeze([line]), host, ff, vms);
		check("cause (ruling K): an autopilot action in the span vouches for 'the autopilot'", k("the autopilot restarted the service", fa(T0 + 4 * MIN, "autopilot")).kept.length === 1);
		check("cause (ruling K): a guard action in the span vouches for 'the guard'", k("the guard paused it", fa(T0 + 4 * MIN, "guard")).kept.length === 1);
		check("cause (ruling K): an autopilot action outside the span vouches for nothing", /duty/.test(k("the autopilot restarted the service", fa(T0 + 90 * MIN, "autopilot")).dropped[0]?.why ?? ""));
		check("cause (ruling K): a guard action does not vouch for 'the autopilot'", k("the autopilot restarted the service", fa(T0 + 4 * MIN, "guard")).kept.length === 0);
		check("cause (ruling K): rubbish actions never throw", k("the autopilot restarted it", deepFreeze({ ...f, actions: [null, { at: 5, source: "autopilot" }] } as any)).kept.length === 0);
	}
	check("cause: an ordinary-word duty name in prose is kept ('the storage array')", kept("the storage array was slow"));
	check("cause: an ordinary-word duty named as a duty is dropped ('storage duty')", /duty/.test(why("the storage duty failed")));
	check("cause: 'logs' named as a duty is kept when it is among the items", kept("the logs duty saw sshd errors"));
	check("cause: a time outside the span +-5 min is dropped", /time/.test(why("it began at 11:00Z")));
	check("cause: a time inside the +-5 min margin is kept (10:39Z, span ends 10:35Z)", kept("it settled at 10:39Z"));
	check("cause: a time just past the margin is dropped (10:41Z)", /time/.test(why("it settled at 10:41Z")));
	check("cause: an impossible time is dropped", /time/.test(why("it began at 25:61")));
	{
		const mid = rep({ id: "c-mid", items, opened: Date.parse("2026-12-12T23:50:00Z"), minutes: 20 });
		const fm = deepFreeze(facts(mid.opened, mid.opened + 20 * MIN)); // span 23:45 - 00:15Z
		const c = checkCause(deepFreeze(["it began at 00:03Z", "it ended at 01:00"]), mid, fm, vms);
		check("cause: the span wraps over midnight (00:03Z kept, 01:00 dropped)", c.kept.length === 1 && c.kept[0].includes("00:03") && c.dropped.length === 1, JSON.stringify(c));
	}
	check("cause: a time with an unparseable span is dropped", (() => { const c = checkCause(deepFreeze(["at 10:05Z"]), host, deepFreeze({ ...f, span: { from: "x", to: "y" } }), vms); return c.kept.length === 0; })());
	check("cause: a line with no letters is dropped", /letters/.test(why("12345 -- 678")));
	check("cause: a line over 200 characters is dropped", /long/.test(why("a".repeat(201))));
	check("cause: a line of exactly 200 characters is kept", kept("a".repeat(200)));
	check("cause: a control or format character drops the line", /control/.test(why("fans\u0007 rose")) && /control/.test(why("fans‮ rose")));
	{
		const c = checkCause(deepFreeze(["fans rose", "fans fell", "fans rose again", "fans fell again"]), host, f, vms);
		check("cause: at most 3 lines kept, the 4th dropped", c.kept.length === 3 && c.dropped.length === 1 && /more than/.test(c.dropped[0].why), JSON.stringify(c));
	}
	{
		const c = checkCause(deepFreeze(["", "x".repeat(5000), "\u0007"]), host, f, vms);
		check("cause: Review Focus 4 (empty, 5000 x, a bell) -> all dropped", c.kept.length === 0 && c.dropped.length === 3, JSON.stringify(c).slice(0, 200));
		check("cause: a dropped line is stored cut and printable", c.dropped.every((d) => d.line.length <= CAUSE_LINE_MAX && !/[\u0000-\u001f\u007f]/.test(d.line)));
	}
	{
		const c = checkCause(deepFreeze([42, null, { a: 1 }] as any), host, f, vms);
		check("cause: non-string lines are dropped, never thrown on", c.kept.length === 0 && c.dropped.length === 3);
		const big = checkCause(deepFreeze(Array.from({ length: 10_000 }, () => "fans rose")), host, f, vms);
		check("cause: a huge list is bounded (3 kept, dropped capped)", big.kept.length === 3 && big.dropped.length <= 20, String(big.dropped.length));
		check("cause: a non-array is dropped as a whole, never thrown on", checkCause("fans rose" as any, host, f, vms).kept.length === 0);
	}
	{
		const c = checkCause(deepFreeze(["lab-b ran out of memory SECRET-TEXT", "plan p-zz9999 SECRET-TEXT"]), vmRep, f, vms);
		check("cause: why is fixed text from code, never the line's content", c.dropped.every((d) => !/SECRET|lab-b|p-zz/.test(d.why)), JSON.stringify(c.dropped.map((d) => d.why)));
	}
	check("cause: missing facts.plans means any plan id is dropped",
		checkCause(deepFreeze(["plan p-mx1abc did it"]), host, deepFreeze({ span: f.span } as any), vms).kept.length === 0);
}

// ===================================================================================== spoken line
{
	const duties = ["health", "backups", "storage", "patching", "sandboxes", "guard", "autopilot", "logs", "hardware", "firmware", "inventory", "self"];
	const items: ReportItem[] = Array.from({ length: 50 }, (_, i) => ({ at: iso(T0 + i * 10_000), duty: duties[i % duties.length], level: "alert" as const,
		text: `GUESTTEXT lab-b said something ${i}`, scope: i % 2 ? "lab-a" : "lab-b", fp: `f${i}` }));
	const big = rep({ id: "s-big", items, minutes: 1234, scope: "host" });
	const fb = deepFreeze(facts(T0, T0 + 1234 * MIN, { guestsDown: [{ vm: "lab-a", minutes: 30 }, { vm: "lab-b", minutes: 12 }, { vm: "lab-c", minutes: 0 }] }));
	const mem: Memory = deepFreeze({ seen: 9, last: { id: "old", at: iso(DAYS(3)), minutes: 20, cause: "GUESTCAUSE lab-b", resolvedBy: "itself" }, knownPattern: true });
	const line = spokenLine(big, fb, mem);
	check("spoken: fewer than 25 words for a 50-item, all-duty fixture", words(line) < 25, `${words(line)}: ${line}`);
	check("spoken: one sentence ending in a full stop", /^[A-Z][^.]*\.$/.test(line), line);
	check("spoken: no guest text, cause text or VM names", !/GUEST|lab-|said/.test(line), line);
	check("spoken: closed duration and guests down counted (minutes > 0 only)", /closed after 1234 minutes/.test(line) && /two guests down/.test(line), line);
	check("spoken: known pattern said", /known pattern/.test(line), line);
	const small = rep({ id: "s-small", fps: ["a"], duties: ["hardware"], minutes: 22 });
	const ls = spokenLine(small, deepFreeze(facts(T0, T0 + 22 * MIN, { guestsDown: [{ vm: "lab-a", minutes: 3 }, { vm: "lab-b", minutes: 3 }] })), deepFreeze({ seen: 1, knownPattern: false }));
	check("spoken: the brief's example shape", /^Host incident closed after 22 minutes: hardware, two guests down, seen before\.$/.test(ls), ls);
	const open = rep({ id: "s-open", fps: ["a"], duties: ["guard"], status: "open", scope: ["lab-a"], kind: "serious", serious: true });
	const lo = spokenLine(open, deepFreeze(facts(T0, T0)), deepFreeze({ seen: 0, knownPattern: false }));
	check("spoken: an open serious VM report", /^Serious VM incident still open: guard, no guests down\.$/.test(lo), lo);
	check("spoken: rubbish facts never throw, never leak, and never claim no guests down", (() => { const x = spokenLine(small, { guestsDown: "lab-b" } as any, deepFreeze({ seen: 0, knownPattern: false })); return words(x) < 25 && !/lab-/.test(x) && /guest state unknown/.test(x) && !/no guests/.test(x); })());
	const li = spokenLine(small, deepFreeze(facts(T0, T0 + 22 * MIN, { complete: false, missing: ["availability"] } as any)), deepFreeze({ seen: 0, knownPattern: false }));
	check("spoken: incomplete facts (Review Focus 3) say the guest state is unknown", /^Host incident closed after 22 minutes: hardware, guest state unknown\.$/.test(li), li);
}

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
