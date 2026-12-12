// reports-test.ts: unit tests for the incident report engine (src/reports.ts, roadmap 2.3, Task 1), with no broker, no
// model and no durable store: feed items, serious events, windows, ledger and duty status are fixtures, the clock is a
// parameter. Fixture names only (lab-a, lab-b ...), no site values.
// Run: node projects/management-agent/agent/tests/reports-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLEAR_MS, emptyReports, EPISODE_GAP_MS, isSerious, ITEMS_MAX, KEEP_REPORTS_MS, loadReports, MAX_REPORTS, NEEDS_YOU_MS, reportStep, saveReports,
	seriousFromBroker, STANDARD_PUSH_DELAY_MS, type Report, type ReportAction, type ReportsState, type SeriousEvent } from "../src/reports.ts";
import type { FeedItem } from "../src/duties.ts";
import type { PlanView, Window } from "../src/incidents.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
/** The caller may hand over frozen state (and the module must never change its inputs): every input below is frozen. */
const deepFreeze = <T>(o: T): T => { if (o && typeof o === "object") { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o); } return o; };
const T0 = Date.parse("2026-12-12T10:00:00Z"), MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const item = (t: number, duty: string, text: string, scope?: string, level: FeedItem["level"] = "alert", fp?: string): FeedItem =>
	deepFreeze({ at: iso(t), duty, level, text, ...(scope !== undefined ? { scope } : {}), ...(fp !== undefined ? { fp } : {}) });
const frozen = (s: ReportsState) => deepFreeze(structuredClone(s));
const bad = (...duties: string[]) => deepFreeze(Object.fromEntries(duties.map((d) => [d, { ok: false }])));
const good = (...duties: string[]) => deepFreeze(Object.fromEntries(duties.map((d) => [d, { ok: true }])));
type In = Parameters<typeof reportStep>[1];
const input = (o: Partial<In> = {}): In => deepFreeze({ items: [], serious: [], windows: [], ledger: undefined, status: {}, ...o }) as In;
/** One step on a frozen copy of the state; checks the input state is not changed. */
function step(s: ReportsState, o: Partial<In>, now: number) {
	const f = frozen(s), before = JSON.stringify(f);
	const r = reportStep(f, input(o), now);
	if (JSON.stringify(f) !== before) { fails++; console.log("FAIL  reportStep changed its (frozen) input state"); }
	return r;
}
const kinds = (acts: ReportAction[], kind: ReportAction["kind"]) => acts.filter((a) => a.kind === kind);

// ---- constants (the plan's Global Constraints)
check("constants: gap 15 min, clear 10 min, push delay 5 min, needs-you 24 h, keep 90 days, 500 reports, 200 items",
	EPISODE_GAP_MS === 15 * MIN && CLEAR_MS === 10 * MIN && STANDARD_PUSH_DELAY_MS === 5 * MIN && NEEDS_YOU_MS === 24 * 3600_000
	&& KEEP_REPORTS_MS === 90 * 24 * 3600_000 && MAX_REPORTS === 500 && ITEMS_MAX === 200);

// ---- storm: 50 alerts over 20 minutes from four duties on three scopes (VM scopes first) -> one standard report.
{
	// the brief's duties, in their ordinary (lesser) wordings: none of these is serious
	const duties = ["logs", "hardware", "guard", "autopilot"], scopes = ["lab-a", "lab-b", "host"];
	const text = (d: string, k: number) => d === "hardware" ? `hardware alert fan:${k}: fan ${k} degraded` : d === "guard" ? `guard G2 lab-a: pause (probe ${k})`
		: d === "autopilot" ? `autopilot restart lab-a: failed (storm ${k})` : `storm journal line ${k}`;
	let s = emptyReports(); const acts: ReportAction[] = []; const pushAt: number[] = [];
	const status = bad(...duties);
	for (let k = 0; k < 50; k++) {
		const t = T0 + Math.round(k * (20 * MIN) / 49);
		const r = step(s, { items: [item(t, duties[k % 4], text(duties[k % 4], k), scopes[k % 3])], status }, t);
		s = r.state; acts.push(...r.actions);
		if (kinds(r.actions, "push-open").length) pushAt.push(t);
	}
	const rep = s.reports[0];
	check("storm: exactly one standard report (ordinary hardware, guard, logs, autopilot alerts are lesser)", s.reports.length === 1 && rep.kind === "standard", JSON.stringify(s.reports.map((r) => [r.kind, r.scope])));
	check("storm: all 50 items kept (cap not hit), none dropped", rep.items.length === 50 && rep.dropped === 0);
	check("storm: one opened and one log-open", kinds(acts, "opened").length === 1 && kinds(acts, "log-open").length === 1);
	check("storm: the report's scope widened to host (a host item joined)", rep.scope === "host", JSON.stringify(rep.scope));
	check("storm: push-open once, at the first step at least 5 min after it opened", pushAt.length === 1 && pushAt[0] >= rep.opened + STANDARD_PUSH_DELAY_MS
		&& pushAt[0] - (rep.opened + STANDARD_PUSH_DELAY_MS) < 30_000 && rep.pushed.open === pushAt[0], JSON.stringify({ pushAt, opened: rep.opened }));
	check("storm: one triage at open, no further triage while open", kinds(acts, "triage").length === 1 && rep.triage.runs === 1);
	check("storm: opened and lastItem come from step time", rep.opened === T0 && rep.lastItem === T0 + 20 * MIN);
}

// ---- storm with only VM scopes: lab-a then lab-b alerts in one episode share the report.
{
	let s = emptyReports();
	s = step(s, { items: [item(T0, "logs", "a on lab-a", "lab-a")], status: bad("logs") }, T0).state;
	s = step(s, { items: [item(T0 + MIN, "logs", "b on lab-b", "lab-b")], status: bad("logs") }, T0 + MIN).state;
	check("episode: a lab-b alert joins the open lab-a standard report (scope widened to both)", s.reports.length === 1
		&& Array.isArray(s.reports[0].scope) && s.reports[0].scope.join(",") === "lab-a,lab-b", JSON.stringify(s.reports.map((r) => r.scope)));
}

// ---- gap: next alert 16 min later -> two reports; 14 min later -> one.
{
	const status = bad("logs");
	let s = step(emptyReports(), { items: [item(T0, "logs", "first", "lab-a")], status }, T0).state;
	const s16 = step(s, { items: [item(T0 + 16 * MIN, "logs", "second", "lab-a")], status }, T0 + 16 * MIN).state;
	const s14 = step(s, { items: [item(T0 + 14 * MIN, "logs", "second", "lab-a")], status }, T0 + 14 * MIN).state;
	check("gap: an alert 16 min after the last one opens a second report", s16.reports.length === 2, String(s16.reports.length));
	check("gap: an alert 14 min after the last one joins the first", s14.reports.length === 1 && s14.reports[0].items.length === 2);
}

// ---- serious-own: a serious item while a standard report is open opens its own, linked both ways.
{
	const status = bad("logs", "hardware");
	let s = step(emptyReports(), { items: [item(T0, "logs", "journal error", "lab-a")], status }, T0).state;
	const crit = item(T0 + 2 * MIN, "hardware", "hardware critical temp:cpu1: CPU 1 at 96 C (limits 80/90/95 C)");
	const ev = isSerious(crit);
	check("isSerious: a hardware critical alert is hw-critical, host scope, pushed by the broker", ev?.kind === "hw-critical" && ev.scope === "host" && ev.pushedByBroker === true, JSON.stringify(ev));
	const r = step(s, { items: [crit], status }, T0 + 2 * MIN);
	const std = r.state.reports.find((x) => x.kind === "standard")!, ser = r.state.reports.find((x) => x.kind === "serious")!;
	check("serious-own: a second report of kind serious", r.state.reports.length === 2 && !!ser && !!std);
	check("serious-own: both links set to each other", std.links.includes(ser.id) && ser.links.includes(std.id), JSON.stringify([std.links, ser.links]));
	check("serious-own: the serious item is in the serious report, not the standard one", ser.items.length === 1 && std.items.length === 1);
	check("serious-own: push-open suppressed when pushedByBroker", !r.actions.some((a) => a.kind === "push-open" && a.id === ser.id) && ser.pushed.open === undefined);
	check("serious-own: the serious report opens with opened, log-open and triage", ["opened", "log-open", "triage"].every((k) => r.actions.some((a) => a.kind === k && a.id === ser.id)));
	// a serious event NOT pushed by the broker (a failed plan) pushes at once
	const plan: SeriousEvent = deepFreeze({ kind: "plan-failed", key: "plan-failed:p-abc0000001", at: T0 + 3 * MIN, scope: ["lab-a"], pushedByBroker: false });
	// (from the state before the hardware critical: with that host-wide serious report open, the plan would join it)
	const r2 = step(s, { serious: [plan], status }, T0 + 3 * MIN);
	const pr = r2.state.reports.find((x) => x.serious?.key === plan.key)!;
	check("serious-own: a serious event not pushed by the broker pushes at once", !!pr && r2.actions.some((a) => a.kind === "push-open" && a.id === pr.id) && pr.pushed.open === T0 + 3 * MIN);
	// re-presented serious event: no second report
	const r3 = step(r2.state, { serious: [plan], status }, T0 + 4 * MIN);
	check("serious-own: the same serious event again opens nothing", r3.state.reports.length === r2.state.reports.length && !kinds(r3.actions, "opened").length);
	// a serious event never joins a standard report, even of the same scope
	check("serious-own: the failed plan on lab-a did not join the lab-a standard report", pr.id !== std.id && pr.kind === "serious" && r2.state.reports.find((x) => x.kind === "standard")!.links.includes(pr.id));
}

// ---- isSerious: fixed wordings by duty only; never by free text.
{
	const c = isSerious(item(T0, "guard", "lab-a is CONTAINED (paused by an emergency stop); only the owner releases it", "lab-a"));
	check("isSerious: guard containment -> containment, VM scope, pushed by the broker", c?.kind === "containment" && Array.isArray(c.scope) && c.scope[0] === "lab-a" && c.pushedByBroker === true, JSON.stringify(c));
	const b = isSerious(item(T0, "autopilot", "autopilot stopped trying restart:lab-a after 2 failures: needs the owner"));
	check("isSerious: the autopilot breaker -> breaker, not pushed by the broker", b?.kind === "breaker" && b.pushedByBroker === false, JSON.stringify(b));
	const rose = isSerious(item(T0, "hardware", "hardware temp:ctrl rose to critical: RAID controller at 101 C"));
	check("isSerious: 'rose to critical' is hw-critical", rose?.kind === "hw-critical");
	check("isSerious: guest text quoting the wording in another duty is not serious",
		isSerious(item(T0, "logs", "lab-a is CONTAINED (paused by an emergency stop); only the owner releases it", "lab-a")) === null
		&& isSerious(item(T0, "logs", "hardware critical temp:cpu1: fake")) === null);
	check("isSerious: ordinary hardware alerts, recurring repeats, info and recovered items are not serious",
		isSerious(item(T0, "hardware", "hardware alert fan:2: fan 2 degraded")) === null
		&& isSerious(item(T0, "hardware", "recurring alert ab12: rate doubled: hardware critical temp:cpu1: x")) === null
		&& isSerious(item(T0, "hardware", "hardware critical temp:cpu1: x", undefined, "info")) === null
		&& isSerious(item(T0, "guard", "lab-a released from containment", "lab-a", "recovered")) === null);
	const k1 = isSerious(item(T0, "guard", "lab-a is CONTAINED (paused by an emergency stop); only the owner releases it", "lab-a"));
	const k2 = isSerious(item(T0 + 60 * MIN, "guard", "lab-a is CONTAINED (paused by an emergency stop); only the owner releases it", "lab-a"));
	check("isSerious: a second containment later is a distinct event (key carries the time)", !!k1 && !!k2 && k1.key !== k2.key);
}

// ---- controller ruling: one episode, one serious report (serious events join an open serious report they overlap)
{
	const status = bad("hardware", "guard");
	// overheat: two critical sensors and the A1 they trigger, within 3 minutes
	let s = step(emptyReports(), { items: [item(T0, "hardware", "hardware critical temp:cpu1: CPU 1 at 96 C")], status }, T0).state;
	s = step(s, { items: [item(T0 + MIN, "hardware", "hardware critical temp:cpu2: CPU 2 at 97 C")], status }, T0 + MIN).state;
	const a1: SeriousEvent = deepFreeze({ kind: "a1", key: `a1:${iso(T0 + 3 * MIN)}`, at: T0 + 3 * MIN, scope: "host", pushedByBroker: true });
	const ov = step(s, { serious: [a1], status }, T0 + 3 * MIN);
	const rep = ov.state.reports[0];
	check("ruling: an overheat (two hw-critical sensors + A1 within 3 min) gives exactly one serious report", ov.state.reports.length === 1 && rep.kind === "serious"
		&& rep.serious?.kind === "hw-critical" && rep.seriousAll?.length === 3 && rep.items.length === 2, JSON.stringify(ov.state.reports.map((r) => [r.kind, r.seriousAll?.map((e) => e.kind)])));
	check("ruling: the joining A1 emits no opened, push-open or triage", !ov.actions.some((a) => ["opened", "push-open", "triage", "log-open"].includes(a.kind)) && kinds(ov.actions, "joined").length === 1);
	// it closes only when every standing serious condition is gone (A1 still in the broker read: open)
	const still = step(ov.state, { serious: [a1], status: good("hardware", "guard") }, T0 + 20 * MIN);
	check("ruling: the merged report stays open while the A1 still stands", still.state.reports[0].status === "open");
	const cl = step(ov.state, { serious: [], status: good("hardware", "guard") }, T0 + 20 * MIN);
	check("ruling: ... and closes, with one push-close, once every condition has cleared", cl.state.reports[0].status === "closed" && kinds(cl.actions, "push-close").length === 1);
	// host hang: host-silent, then A2
	const hs: SeriousEvent = deepFreeze({ kind: "host-silent", key: `host-silent:${iso(T0)}`, at: T0, scope: "host", pushedByBroker: true });
	const a2: SeriousEvent = deepFreeze({ kind: "a2", key: `a2:${iso(T0 + 5 * MIN)}`, at: T0 + 5 * MIN, scope: "host", pushedByBroker: true });
	let h = step(emptyReports(), { serious: [hs] }, T0).state;
	h = step(h, { serious: [hs, a2] }, T0 + 5 * MIN).state;
	check("ruling: a host hang (host-silent + A2) gives one serious report", h.reports.length === 1 && h.reports[0].seriousAll?.map((e) => e.kind).join() === "host-silent,a2");
	const h2 = step(h, { serious: [a2] }, T0 + 30 * MIN);
	check("ruling: the hang report stays open while the A2 stands (host-silent gone)", h2.state.reports[0].status === "open");
	// a containment of lab-a joins an open host-wide serious report; 20 min after its last item it opens a new one
	const cont = (t: number) => item(t, "guard", "lab-a is CONTAINED (paused by an emergency stop); only the owner releases it", "lab-a");
	const j = step(h, { serious: [hs, a2], items: [cont(T0 + 6 * MIN)], status }, T0 + 6 * MIN);
	check("ruling: a containment of lab-a while a host-wide serious report is open joins it", j.state.reports.length === 1 && j.state.reports[0].seriousAll?.length === 3
		&& j.state.reports[0].items.length === 1);
	const n = step(h, { serious: [hs, a2], items: [cont(T0 + 25 * MIN)], status }, T0 + 25 * MIN);
	check("ruling: a containment of lab-a 20 min after the last item opens a new serious report", n.state.reports.length === 2 && n.state.reports[1].kind === "serious"
		&& n.state.reports[1].serious?.kind === "containment");
	// a serious event still never joins a standard report
	const st = step(step(emptyReports(), { items: [item(T0, "logs", "x")], status: bad("logs") }, T0).state, { serious: [a1] }, T0 + MIN);
	check("ruling: a serious event never joins a standard report (own report, linked)", st.state.reports.length === 2 && st.state.reports[1].kind === "serious" && st.state.reports[0].links.includes(st.state.reports[1].id));
}

// ---- ruling H: a serious event not pushed by the broker that JOINS a serious report pushes at once and is triaged
{
	const a1: SeriousEvent = deepFreeze({ kind: "a1", key: `a1:${iso(T0)}`, at: T0, scope: "host", pushedByBroker: true });
	const plan: SeriousEvent = deepFreeze({ kind: "plan-failed", key: "plan-failed:p-joins00001", at: T0 + 2 * MIN, scope: ["lab-a"], pushedByBroker: false });
	const s = step(emptyReports(), { serious: [a1] }, T0).state;
	const j = step(s, { serious: [a1, plan] }, T0 + 2 * MIN);
	const id = j.state.reports[0].id;
	check("ruling H: a failed plan joining an A1 report -> one push-serious-join and one triage for that report, no second report",
		j.state.reports.length === 1 && j.actions.filter((a) => a.kind === "push-serious-join" && a.id === id).length === 1 && j.actions.filter((a) => a.kind === "triage" && a.id === id).length === 1
		&& j.state.reports[0].triage.runs === 2, JSON.stringify(j.actions));
	const again = step(j.state, { serious: [a1, plan] }, T0 + 3 * MIN);
	check("ruling H: the same joining event again pushes nothing more", !kinds(again.actions, "push-serious-join").length && !kinds(again.actions, "triage").length);
	const hw = step(s, { serious: [a1], items: [item(T0 + 2 * MIN, "hardware", "hardware critical temp:cpu1: CPU 1 at 96 C")], status: bad("hardware") }, T0 + 2 * MIN);
	check("ruling H: a joining event the broker pushed itself gives no push-serious-join", !kinds(hw.actions, "push-serious-join").length && hw.state.reports[0].seriousAll?.length === 2);
}

// ---- lesser-joins-serious
{
	const status = bad("guard", "logs");
	const cont = item(T0, "guard", "lab-a is CONTAINED (paused by an emergency stop); only the owner releases it", "lab-a");
	let s = step(emptyReports(), { items: [cont], status }, T0).state;
	const r = step(s, { items: [item(T0 + 3 * MIN, "logs", "journal error on lab-a", "lab-a")], status }, T0 + 3 * MIN);
	check("lesser-joins-serious: a logs alert on lab-a joins the open serious report", r.state.reports.length === 1 && r.state.reports[0].kind === "serious"
		&& r.state.reports[0].items.length === 2 && kinds(r.actions, "joined").length === 1, JSON.stringify(r.state.reports.map((x) => [x.kind, x.items.length])));
	const r2 = step(r.state, { items: [item(T0 + 4 * MIN, "logs", "journal error on lab-b", "lab-b")], status }, T0 + 4 * MIN);
	check("lesser-joins-serious: a lab-b alert does not join a lab-a serious report (opens a standard one)", r2.state.reports.length === 2 && r2.state.reports[1].kind === "standard");
}

// ---- close
{
	// long episode: an alert at T0, duty bad until T0+20, last alert at T0+15; closes at T0+25 (10 clear min, all ok).
	let s = emptyReports(); const acts: ReportAction[] = [];
	for (let t = T0; t <= T0 + 30 * MIN; t += MIN) {
		const items = t === T0 ? [item(t, "logs", "first")] : t === T0 + 15 * MIN ? [item(t, "logs", "second")] : [];
		const r = step(s, { items, status: t < T0 + 20 * MIN ? bad("logs") : good("logs") }, t); s = r.state; acts.push(...r.actions);
	}
	const rep = s.reports[0];
	check("close: all duties ok and nothing new for 10 min -> closed", rep.status === "closed" && rep.closed === T0 + 25 * MIN, JSON.stringify({ st: rep.status, closed: rep.closed && (rep.closed - T0) / MIN }));
	check("close: closed and log-close once", kinds(acts, "closed").length === 1 && kinds(acts, "log-close").length === 1 && rep.logged.close === T0 + 25 * MIN);
	check("close: a report that pushed open and lasted >= 15 min pushes close", kinds(acts, "push-close").length === 1 && !kinds(acts, "notify-mac-close").length && rep.pushed.close === T0 + 25 * MIN);
	// a blip: the duty is ok again 2 min after the alert -> no push at all, a Mac-only close
	let b = emptyReports(); const bacts: ReportAction[] = [];
	for (let t = T0; t <= T0 + 12 * MIN; t += MIN) {
		const its = t === T0 ? [item(t, "inventory", "lab-a needs a reboot", "lab-a", "alert", "fpBlip")] : t === T0 + 2 * MIN ? [item(t, "inventory", "inventory: resolved: lab-a needs a reboot", "lab-a", "recovered", "fpBlip")] : [];
		const r = step(b, { items: its, status: t < T0 + 2 * MIN ? bad("inventory") : good("inventory") }, t); b = r.state; bacts.push(...r.actions);
	}
	check("close: a standard report whose alert recovered within 5 min emits no push-open and no push-close", b.reports[0].status === "closed"
		&& !kinds(bacts, "push-open").length && !kinds(bacts, "push-close").length && b.reports[0].pushed.open === undefined);
	check("close: ... and its close is a Mac notification (notify-mac-close)", kinds(bacts, "notify-mac-close").length === 1);
	// pushed open but lasted under 15 min -> Mac-only close (ruling D)
	let c = emptyReports(); const cacts: ReportAction[] = [];
	for (let t = T0; t <= T0 + 14 * MIN; t += MIN) {
		const r = step(c, { items: t === T0 ? [item(t, "logs", "short")] : [], status: t < T0 + 6 * MIN ? bad("logs") : good("logs") }, t); c = r.state; cacts.push(...r.actions);
	}
	check("close: a standard report that pushed open but lasted under 15 min closes Mac-only", c.reports[0].status === "closed" && kinds(cacts, "push-open").length === 1
		&& !kinds(cacts, "push-close").length && kinds(cacts, "notify-mac-close").length === 1, JSON.stringify(cacts));
	// a one-shot alert whose duty stays ok (an autopilot run that failed) still reaches the phone after 5 min, as today
	let o = emptyReports(); const oacts: ReportAction[] = [];
	for (let t = T0; t <= T0 + 12 * MIN; t += MIN) {
		const r = step(o, { items: t === T0 ? [item(t, "autopilot", "autopilot restart lab-a: failed (no answer)", "lab-a", "alert", "fpAP")] : [], status: good("autopilot") }, t); o = r.state; oacts.push(...r.actions);
	}
	check("close: a one-shot alert with its duty ok from the start pushes open at 5 min (no recovery evidence)", kinds(oacts, "push-open").length === 1 && o.reports[0].pushed.open === T0 + 5 * MIN, JSON.stringify(oacts));
	check("close: ... and closes after 10 clear minutes (duty ok), Mac-only (under 15 min)", o.reports[0].status === "closed" && kinds(oacts, "notify-mac-close").length === 1);
	// no close while the duty is still not ok, nor with unknown status
	const n = step(step(emptyReports(), { items: [item(T0, "logs", "x")], status: bad("logs") }, T0).state, { status: {} }, T0 + 30 * MIN);
	check("close: an alert whose duty status is unknown keeps the report open", n.state.reports[0].status !== "closed");
	// a ledger "fixed" mark after the report opened clears an fp item even without a status
	const l = step(step(emptyReports(), { items: [item(T0, "logs", "x", undefined, "alert", "fp1")], status: bad("logs") }, T0).state,
		{ status: {}, ledger: deepFreeze({ byId: { fp1: { state: "fixed", state_at: iso(T0 + MIN) } } }) }, T0 + 11 * MIN);
	check("close: a ledger fixed mark (after the report opened) clears an fp alert", l.state.reports[0].status === "closed");
	// serious report pushed by the broker: close pushes (ruling D: serious always pushes its close)
	let sr = step(emptyReports(), { items: [item(T0, "guard", "lab-a is CONTAINED (paused by an emergency stop); only the owner releases it", "lab-a")], status: bad("guard") }, T0).state;
	const srClose = step(sr, { status: good("guard") }, T0 + 11 * MIN);
	check("close: a serious report (pushed by the broker) closes with push-close even under 15 min", srClose.state.reports[0].status === "closed" && kinds(srClose.actions, "push-close").length === 1);
	// a standing broker condition keeps a serious report open until it is gone; an unknown read holds it
	const a1: SeriousEvent = deepFreeze({ kind: "a1", key: `a1:${iso(T0)}`, at: T0, scope: "host", pushedByBroker: true });
	let ar = step(emptyReports(), { serious: [a1] }, T0).state;
	const held = step(ar, { serious: [a1] }, T0 + 30 * MIN);
	check("close: a serious report stays open while its broker condition stands", held.state.reports[0].status === "open");
	const unknown = step(held.state, { serious: [], seriousKnown: false } as any, T0 + 31 * MIN);
	check("close: a failed broker read (seriousKnown false) does not count as the condition cleared", unknown.state.reports[0].status === "open");
	const gone = step(held.state, { serious: [] }, T0 + 31 * MIN);
	check("close: the condition gone -> the serious report closes", gone.state.reports[0].status === "closed");
	// triage again at close only when a new duty or fingerprint joined after the first run
	let tr = step(emptyReports(), { items: [item(T0, "logs", "x", undefined, "alert", "fpA")], status: bad("logs", "backups") }, T0).state;
	tr = step(tr, { items: [item(T0 + MIN, "backups", "y", undefined, "alert", "fpB")], status: bad("logs", "backups") }, T0 + MIN).state;
	const trc = step(tr, { status: good("logs", "backups") }, T0 + 12 * MIN);
	check("close: a new fingerprint joined after the first triage -> one more triage at close", kinds(trc.actions, "triage").length === 1 && trc.state.reports[0].triage.runs === 2);
	const nc = step(step(emptyReports(), { items: [item(T0, "logs", "x", undefined, "alert", "fpA")], status: bad("logs") }, T0).state, { status: good("logs") }, T0 + 11 * MIN);
	check("close: nothing new joined -> no triage at close", !kinds(nc.actions, "triage").length);
}

// ---- recovered items
{
	const status = bad("inventory");
	let s = step(emptyReports(), { items: [item(T0, "inventory", "lab-a needs a reboot", "lab-a", "alert", "fpR")], status }, T0).state;
	const r = step(s, { items: [item(T0 + 2 * MIN, "inventory", "resolved: lab-a needs a reboot", "lab-a", "recovered", "fpR")], status }, T0 + 2 * MIN);
	check("recovered: attaches to the report holding its fp, and does not move lastItem", r.state.reports.length === 1 && r.state.reports[0].items.length === 2
		&& r.state.reports[0].lastItem === T0);
	const lone = step(emptyReports(), { items: [item(T0, "inventory", "resolved: x", "lab-a", "recovered", "fpZ"), item(T0, "logs", "just info", undefined, "info")] }, T0);
	check("recovered and info items never open a report", lone.state.reports.length === 0 && lone.actions.length === 0);
}

// ---- ledger repeats: never open a report; join an open one without a joined action or a triage key
{
	const rp = (t: number, text: string, scope?: string) => deepFreeze({ ...item(t, "logs", text, scope, "alert", "fpRep"), repeat: true }) as FeedItem;
	const none = step(emptyReports(), { items: [rp(T0, "old trouble again")], status: bad("logs") }, T0);
	check("repeat: a ledger repeat alone opens no report and emits nothing", none.state.reports.length === 0 && none.actions.length === 0);
	let s = step(emptyReports(), { items: [item(T0, "logs", "new trouble", undefined, "alert", "fpNew")], status: bad("logs") }, T0).state;
	const j = step(s, { items: [rp(T0 + MIN, "old trouble again")], status: bad("logs") }, T0 + MIN);
	check("repeat: a repeat joins an open report, with no joined action", j.state.reports.length === 1 && j.state.reports[0].items.length === 2 && j.state.reports[0].items[1].repeat === true && !kinds(j.actions, "joined").length);
	const c = step(j.state, { status: good("logs") }, T0 + 12 * MIN);
	check("repeat: a repeat is not a new kind for the triage at close", c.state.reports[0].status === "closed" && !kinds(c.actions, "triage").length);
	// a report holding only a repeat besides a recovered alert does not push for the repeat
	let p = step(emptyReports(), { items: [item(T0, "logs", "x", undefined, "alert", "fpP")], status: bad("logs") }, T0).state;
	p = step(p, { items: [item(T0 + MIN, "logs", "x resolved", undefined, "recovered", "fpP"), rp(T0 + MIN, "again")], status: bad("logs") }, T0 + MIN).state;
	const pp = step(p, { status: bad("logs") }, T0 + 6 * MIN);
	check("repeat: a repeat is no reason to push", !kinds(pp.actions, "push-open").length);
	// Final review I4: a repeat from a duty the BROKER pushes for (hardware: the monitor pushes each time a finding appears
	// again, and its gate holds that push for the report) opens a standard report when no report is open; it is not
	// triaged (the ledger's decision stands) and pushes after 5 minutes when still open and not recovered.
	const hrp = (t: number) => deepFreeze({ ...item(t, "hardware", "hardware alert fan:Fan 3: Fan 3 health Degraded", undefined, "alert", "fpHw"), repeat: true }) as FeedItem;
	const h0 = step(emptyReports(), { items: [hrp(T0)], status: bad("hardware") }, T0);
	const hr = h0.state.reports[0];
	check("I4: a repeat hardware alert with no open report opens a standard report (host scope), not triaged",
		h0.state.reports.length === 1 && hr.kind === "standard" && hr.scope === "host" && hr.items.length === 1 && hr.items[0].repeat === true
		&& kinds(h0.actions, "opened").length === 1 && !kinds(h0.actions, "triage").length && hr.triage.runs === 0, JSON.stringify(h0));
	const h5 = step(h0.state, { status: bad("hardware") }, T0 + 5 * MIN);
	check("I4: that report pushes once 5 minutes after it opened (the broker's held push reaches the phone)", kinds(h5.actions, "push-open").length === 1, JSON.stringify(h5.actions));
	const hc = step(h5.state, { status: good("hardware") }, T0 + 16 * MIN);
	check("I4: it closes when the duty reads ok, with no triage at close", hc.state.reports[0].status === "closed" && !kinds(hc.actions, "triage").length, JSON.stringify(hc.actions));
	// With a report open, the hardware repeat only joins it (no second report, no push of its own).
	const sO = step(emptyReports(), { items: [item(T0, "logs", "new trouble", undefined, "alert", "fpNew2")], status: bad("logs") }, T0).state;
	const hj = step(sO, { items: [hrp(T0 + MIN)], status: bad("logs", "hardware") }, T0 + MIN);
	check("I4: with a report open, a hardware repeat joins it (no new report)", hj.state.reports.length === 1 && hj.state.reports[0].items.length === 2, JSON.stringify(hj.state.reports.map((x) => x.items.length)));
	// A report a repeat opened still triages the first non-repeat alert that joins it: the ledger's "rate doubled" item in
	// the same step, or a later alert (a backups failure): exactly one triage each time, never masked without one.
	const dbl = item(T0, "hardware", "recurring alert fpHw: rate doubled to 4/h (was 2/h at its last investigation; seen 6 times since 2026-12-10): hardware alert fan:Fan 3: Fan 3 health Degraded", undefined, "alert", "fpHw");
	const rd = step(emptyReports(), { items: [hrp(T0), dbl], status: bad("hardware") }, T0);
	check("I4: a repeat plus the ledger's rate-doubled item in one step: one report, exactly one triage",
		rd.state.reports.length === 1 && kinds(rd.actions, "triage").length === 1 && rd.state.reports[0].triage.runs === 1, JSON.stringify(rd.actions));
	const later = step(h0.state, { items: [item(T0 + 2 * MIN, "backups", "backup nightly failed", undefined, "alert", "fpBk")], status: bad("hardware", "backups") }, T0 + 2 * MIN);
	const again2 = step(later.state, { items: [item(T0 + 3 * MIN, "logs", "another", undefined, "alert", "fpLg")], status: bad("hardware", "backups", "logs") }, T0 + 3 * MIN);
	check("I4: a backups alert joining a repeat-opened report gets that report's one triage; the next joiner adds none",
		later.state.reports.length === 1 && kinds(later.actions, "triage").length === 1 && later.state.reports[0].triage.runs === 1 && !kinds(again2.actions, "triage").length,
		JSON.stringify([later.actions, again2.actions]));
	// The guard is never marked repeat (ledger EXEMPT_DUTIES); other agent-pushed duties keep the old rule (checked above).
}

// ---- stale recovered items presented again never attach to a later, unrelated report
{
	const lone = item(T0, "inventory", "inventory: resolved: lab-a disk", "lab-a", "recovered", "fpOld");
	let s = step(emptyReports(), { items: [lone], status: good("inventory") }, T0).state;
	// the new alert first, so the report exists when the stale item comes round again in the same step
	s = step(s, { items: [item(T0 + 3 * 3600_000, "logs", "fresh trouble on lab-a", "lab-a"), lone], status: bad("logs") }, T0 + 3 * 3600_000).state;
	check("stale recovered: a recovered item hours older than a new report does not attach to it", s.reports.length === 1 && s.reports[0].items.length === 1, JSON.stringify(s.reports[0].items.map((i) => i.text)));
}

// ---- a serious item folded by a maintenance window opens its serious report holding it; the window report never holds it
{
	const brk = { at: iso(T0 + MIN), duty: "autopilot", text: "autopilot stopped trying restart:lab-a after 2 failures: needs the owner", fp: "fpBrk" };
	const other = { at: iso(T0 + MIN), duty: "inventory", text: "lab-a does not answer", scope: "lab-a", fp: "fpO" };
	const w: Window = deepFreeze({ id: "lock:host-test", from: T0, to: null, scope: "host", why: "bios", folded: [brk, other], recovered: null });
	const r = step(emptyReports(), { windows: [w], status: bad("autopilot", "inventory") }, T0 + 2 * MIN);
	const m = r.state.reports.find((x) => x.kind === "maintenance"), sr = r.state.reports.find((x) => x.kind === "serious");
	check("folded serious: the breaker opens a serious report holding its item; the maintenance report holds only the other",
		!!m && !!sr && sr.items.length === 1 && sr.items[0].duty === "autopilot" && m.items.length === 1 && m.items[0].duty === "inventory", JSON.stringify(r.state.reports.map((x) => [x.kind, x.items.length])));
	const only = step(emptyReports(), { windows: [deepFreeze({ ...w, folded: [brk] })], status: bad("autopilot") }, T0 + 2 * MIN);
	check("folded serious: a window that folded only a serious item makes no maintenance report", only.state.reports.length === 1 && only.state.reports[0].kind === "serious");
	const again = step(r.state, { items: [deepFreeze({ ...brk, level: "alert" }) as FeedItem], windows: [w], status: bad("autopilot", "inventory") }, T0 + 3 * MIN);
	check("folded serious: the same item from the feed later opens nothing more", again.state.reports.length === 2 && !kinds(again.actions, "opened").length);
}

// ---- maintenance
{
	const win = (to: number | null, folded: any[], recovered: number | null = null): Window => deepFreeze({ id: "plan:p-mainttest01", from: T0, to, scope: ["lab-a"], why: "vm_patch", folded, recovered });
	const f1 = { at: iso(T0 + MIN), duty: "inventory", text: "lab-a does not answer", scope: "lab-a", fp: "fpM" };
	const fi = item(T0 + MIN, "inventory", "lab-a does not answer", "lab-a", "alert", "fpM");
	let s = emptyReports(); const acts: ReportAction[] = [];
	let r = step(s, { items: [fi], windows: [win(null, [f1])], status: bad("inventory") }, T0 + 2 * MIN); s = r.state; acts.push(...r.actions);
	check("maintenance: a window with folded items -> one maintenance report holding them; the folded feed item opens no standard report",
		s.reports.length === 1 && s.reports[0].kind === "maintenance" && s.reports[0].windowId === "plan:p-mainttest01" && s.reports[0].items.length === 1, JSON.stringify(s.reports.map((x) => [x.kind, x.items.length])));
	check("maintenance: opened and log-open, no triage, no push", kinds(acts, "opened").length === 1 && kinds(acts, "log-open").length === 1 && !kinds(acts, "triage").length && !acts.some((a) => a.kind.startsWith("push")));
	// window closes at T0+10; an alert at T0+15 (inside the 10 min after `to`) joins the maintenance report
	r = step(s, { items: [item(T0 + 15 * MIN, "logs", "lab-a journal error after reboot", "lab-a")], windows: [win(T0 + 10 * MIN, [f1])], status: bad("inventory", "logs") }, T0 + 15 * MIN);
	s = r.state; acts.push(...r.actions);
	check("maintenance: an alert within 10 min after the window's end joins it", s.reports.length === 1 && s.reports[0].items.length === 2);
	const outside = step(s, { items: [item(T0 + 15 * MIN, "logs", "lab-b error", "lab-b")], windows: [win(T0 + 10 * MIN, [f1])], status: bad("inventory", "logs") }, T0 + 15 * MIN);
	check("maintenance: an alert outside the window's scope does not join it", outside.state.reports.length === 2 && outside.state.reports[1].kind === "standard");
	// recovery at to+10: all fine -> closed quietly
	const ok = step(s, { windows: [win(T0 + 10 * MIN, [f1])], status: good("inventory", "logs"), ledger: deepFreeze({ byId: { fpM: { state: "fixed", state_at: iso(T0 + 12 * MIN) } } }) }, T0 + 20 * MIN);
	check("maintenance: nothing still wrong at to+10 min -> closed, log-close, no push or Mac notice", ok.state.reports[0].status === "closed" && ok.state.reports[0].kind === "maintenance"
		&& kinds(ok.actions, "log-close").length === 1 && !ok.actions.some((a) => a.kind.startsWith("push") || a.kind === "notify-mac-close"));
	const early = step(s, { windows: [win(T0 + 10 * MIN, [f1])], status: good("inventory", "logs") }, T0 + 19 * MIN);
	check("maintenance: not closed before to+10 min", early.state.reports[0].status === "open");
	// still wrong at to+10 -> becomes standard, then pushes under the normal rules
	const wrong = step(s, { windows: [win(T0 + 10 * MIN, [f1])], status: bad("inventory", "logs") }, T0 + 20 * MIN);
	check("maintenance: still wrong at to+10 min -> the report becomes standard, open, triaged once, no push yet", wrong.state.reports[0].kind === "standard" && wrong.state.reports[0].status === "open"
		&& kinds(wrong.actions, "triage").length === 1 && !wrong.actions.some((a) => a.kind.startsWith("push") || a.kind === "closed") && wrong.state.reports[0].converted === T0 + 20 * MIN, JSON.stringify(wrong.actions));
	let wst = wrong.state; const wacts: ReportAction[] = [];
	for (let t = T0 + 21 * MIN; t <= T0 + 26 * MIN; t += MIN) { const r = step(wst, { windows: [win(T0 + 10 * MIN, [f1])], status: bad("inventory", "logs") }, t); wst = r.state; wacts.push(...r.actions); }
	check("maintenance: once standard, push-open 5 min after the conversion (not at once)", kinds(wacts, "push-open").length === 1 && wst.reports[0].pushed.open === T0 + 25 * MIN, JSON.stringify(wacts));
	// review Important 1: a folded alert with NO fingerprint whose duty is ok is judged by one rule throughout: clear
	const nf = { at: iso(T0 + MIN), duty: "inventory", text: "lab-a slow to answer", scope: "lab-a" };
	let q = step(emptyReports(), { windows: [win(null, [nf])], status: bad("inventory") }, T0 + 2 * MIN).state;
	const qd = step(q, { windows: [win(T0 + 10 * MIN, [nf])], status: good("inventory") }, T0 + 20 * MIN);
	check("maintenance: an fp-less folded alert whose duty is ok closes quietly at to+10 (one rule: clear), never standard + Mac close",
		qd.state.reports[0].kind === "maintenance" && qd.state.reports[0].status === "closed" && !kinds(qd.actions, "notify-mac-close").length && !qd.actions.some((a) => a.kind.startsWith("push")), JSON.stringify(qd.actions));
	// ... and the same alert with its duty still not ok: standard, no close in that step even though lastItem was old
	const qw = step(q, { windows: [win(T0 + 10 * MIN, [nf])], status: bad("inventory") }, T0 + 20 * MIN);
	check("maintenance: still wrong -> standard and NOT closed in the converting step", qw.state.reports[0].kind === "standard" && qw.state.reports[0].status === "open" && !kinds(qw.actions, "closed").length);
	const qok = step(qw.state, { windows: [win(T0 + 10 * MIN, [nf])], status: good("inventory") }, T0 + 21 * MIN);
	check("maintenance: a converted report needs its own CLEAR_MS before closing", qok.state.reports[0].status === "open");
	// never any push while maintenance, even after 24 h
	const day = step(s, { windows: [win(null, [f1])], status: bad("inventory", "logs") }, T0 + 25 * 3600_000);
	check("maintenance: an open window for 24 h -> no needs-you push", !day.actions.some((a) => a.kind.startsWith("push")) && day.state.reports[0].kind === "maintenance");
	// a window already recovered before reports existed makes no report
	const old = step(emptyReports(), { windows: [win(T0 + 10 * MIN, [f1], T0 + 20 * MIN)] }, T0 + 30 * MIN);
	check("maintenance: a window already recovered opens no report", old.state.reports.length === 0);
}

// ---- needs-you (the brief's case): one alert, its duty not ok for 24 h, nothing new
{
	let s = step(emptyReports(), { items: [item(T0, "logs", "stuck")], status: bad("logs") }, T0).state;
	const acts: ReportAction[] = [];
	for (const t of [T0 + 23 * 3600_000, T0 + 24 * 3600_000, T0 + 25 * 3600_000, T0 + 30 * 3600_000]) { const r = step(s, { status: bad("logs") }, t); s = r.state; acts.push(...r.actions); }
	check("needs-you: a duty not ok for 24 h (nothing new) -> needs-you once and push-still-open once", kinds(acts, "needs-you").length === 1 && kinds(acts, "push-still-open").length === 1
		&& s.reports[0].status === "needs-you" && s.reports[0].pushed.stillOpen === T0 + 24 * 3600_000);
}
// ---- needs-you (recurring): the alert keeps coming back for 30 h, one episode
{
	let s = step(emptyReports(), { items: [item(T0, "logs", "stuck")], status: bad("logs") }, T0).state;
	const acts: ReportAction[] = [];
	// the alert keeps coming back every 10 minutes (one episode); the duty never reports ok
	for (let t = T0 + 10 * MIN; t <= T0 + 30 * 3600_000; t += 10 * MIN) { const r = step(s, { items: [item(t, "logs", `stuck again ${t}`)], status: bad("logs") }, t); s = r.state; acts.push(...r.actions); }
	check("needs-you (recurring): needs-you once and push-still-open once", kinds(acts, "needs-you").length === 1 && kinds(acts, "push-still-open").length === 1
		&& s.reports[0].status === "needs-you" && s.reports[0].pushed.stillOpen === T0 + 24 * 3600_000);
	const j = step(s, { items: [item(T0 + 30 * 3600_000 + MIN, "logs", "more")], status: bad("logs") }, T0 + 30 * 3600_000 + MIN);
	check("needs-you: still open: a new alert within the gap joins it", j.state.reports.length === 1 && j.state.reports[0].dropped + j.state.reports[0].items.length === s.reports[0].dropped + s.reports[0].items.length + 1);
	check("needs-you: one report for the whole episode", s.reports.length === 1);
	const cl = step(s, { status: good("logs") }, T0 + 31 * 3600_000);
	check("needs-you: it can still close", cl.state.reports[0].status === "closed");
}

// ---- restart-idempotent
{
	const dir = mkdtempSync(join(tmpdir(), "rep-t1-")), file = join(dir, "reports.json");
	const items = [item(T0, "logs", "a", "lab-a"), item(T0 + MIN, "backups", "b")];
	const status = bad("logs", "backups");
	let s = step(emptyReports(), { items, status }, T0 + MIN).state;
	s = step(s, { items, status }, T0 + 6 * MIN).state; // push-open
	saveReports(file, s);
	check("save: the file is mode 0600", (statSync(file).mode & 0o777) === 0o600);
	const logs: string[] = [];
	const back = loadReports(file, (m) => logs.push(m));
	check("load: the round trip is exact", JSON.stringify(back) === JSON.stringify(s) && logs.length === 0);
	const acts: ReportAction[] = [];
	for (const t of [T0 + 7 * MIN, T0 + 8 * MIN]) { const r = step(back, { items, status }, t); acts.push(...r.actions); }
	check("restart: the same items again -> no second opened, log-open or push-open, no joined", !acts.some((a) => ["opened", "log-open", "push-open", "joined"].includes(a.kind)), JSON.stringify(acts));
	// the items of a closed report fed again do not open a new report
	const closed = step(back, { items, status: good("logs", "backups") }, T0 + 20 * MIN).state;
	const again = step(closed, { items, status }, T0 + 21 * MIN);
	check("restart: a closed report's items fed again open nothing", again.state.reports.length === 1 && !again.actions.length);
	check("load: a missing file is an empty state, silently", JSON.stringify(loadReports(join(dir, "none.json"), (m) => logs.push(m))) === JSON.stringify(emptyReports()) && logs.length === 0);
	writeFileSync(file, "{not json");
	check("load: a malformed file is an empty state with one log line", loadReports(file, (m) => logs.push(m)).reports.length === 0 && logs.length === 1);
	const mixed = structuredClone(s) as any;
	mixed.reports[0].cause = ["probably the backup"]; mixed.reports[0].facts = { span: 1 }; mixed.reports[0].insight = { seen: 2 };
	mixed.reports.push({ id: "bogus" });
	writeFileSync(file, JSON.stringify(mixed));
	const lm: string[] = [];
	const m = loadReports(file, (x) => lm.push(x));
	check("load: facts, insight and cause are kept; a malformed report is dropped with one log line", m.reports.length === 1 && (m.reports[0] as any).facts.span === 1
		&& (m.reports[0] as any).insight.seen === 2 && m.reports[0].cause?.[0] === "probably the backup" && lm.length === 1, JSON.stringify(lm));
	mixed.reports.pop(); mixed.reports[0].cause = [{ x: 1 }];
	writeFileSync(file, JSON.stringify(mixed));
	check("load: a cause that is not a string array is dropped (the report kept)", loadReports(file, () => {}).reports[0].cause === undefined);
}

// ---- future-and-order (Review Focus 5)
{
	const now = T0 + 60 * MIN;
	const r = step(emptyReports(), { items: [item(now + 120 * MIN, "logs", "from the future"), item(now - 5 * 3600_000, "logs", "very old")], status: bad("logs") }, now);
	const rep = r.state.reports[0];
	check("future-and-order: one report, placed by step time; never opened before now - gap", r.state.reports.length === 1 && rep.opened >= now - EPISODE_GAP_MS && rep.opened <= now && rep.lastItem <= now, JSON.stringify({ o: rep.opened - now, l: rep.lastItem - now }));
	const r2 = step(r.state, { items: [item(now - 30 * MIN, "logs", "out of order")], status: bad("logs") }, now + MIN);
	check("future-and-order: an out-of-order item joins the open episode (placed by step time)", r2.state.reports.length === 1 && r2.state.reports[0].items.length === 3 && r2.state.reports[0].lastItem === now + MIN);
}

// ---- bounded (Review Focus 1)
{
	const items = Array.from({ length: 300 }, (_, k) => item(T0, "logs", `burst ${k}`));
	const r = step(emptyReports(), { items, status: bad("logs") }, T0);
	check("bounded: 300 items in one step -> 200 kept, 100 dropped", r.state.reports.length === 1 && r.state.reports[0].items.length === ITEMS_MAX && r.state.reports[0].dropped === 100);
	const again = step(r.state, { items, status: bad("logs") }, T0 + 2 * MIN);
	check("bounded: the same 300 again -> dropped stays 100, no joined, lastItem unchanged", again.state.reports[0].dropped === 100 && !kinds(again.actions, "joined").length
		&& again.state.reports[0].lastItem === T0, JSON.stringify({ d: again.state.reports[0].dropped, l: again.state.reports[0].lastItem - T0 }));
	const big = step(emptyReports(), { items: [item(T0, "logs", "x".repeat(5000))], status: bad("logs") }, T0);
	check("bounded: an item's text is capped", big.state.reports[0].items[0].text.length <= 500);
}

// ---- keep
{
	const DAY = 24 * 3600_000;
	const mk = (k: number, closed: number | null): Report => ({ id: `rep-keep-${k}`, kind: "standard", status: closed === null ? "open" : "closed", scope: "host", opened: (closed ?? T0) - 20 * MIN,
		lastItem: (closed ?? T0) - 15 * MIN, closed, items: [], dropped: 0, links: [], pushed: {}, logged: {}, triage: { runs: 1, fpsAtLast: [] } });
	const now = T0;
	const s: ReportsState = { version: 1, reports: [mk(0, now - 91 * DAY), mk(1, now - 89 * DAY), mk(2, null)] };
	s.reports[2].opened = now - 200 * DAY; s.reports[2].lastItem = now - 2 * MIN;
	const r = step(s, { status: bad("x") }, now);
	check("keep: closed reports older than 90 days dropped; younger and open ones kept", r.state.reports.map((x) => x.id).join() === "rep-keep-1,rep-keep-2", r.state.reports.map((x) => x.id).join());
	const many: ReportsState = { version: 1, reports: [] };
	for (let k = 0; k < 590; k++) many.reports.push(mk(k, now - (600 - k) * MIN));
	for (let k = 590; k < 600; k++) many.reports.push(mk(k, null));
	const r2 = step(many, {}, now);
	const ids = new Set(r2.state.reports.map((x) => x.id));
	check("keep: 600 reports -> 500, the oldest closed dropped first, every open one kept", r2.state.reports.length === MAX_REPORTS && !ids.has("rep-keep-0") && !ids.has("rep-keep-99")
		&& ids.has("rep-keep-100") && [590, 595, 599].every((k) => ids.has(`rep-keep-${k}`)), String(r2.state.reports.length));
}

// ---- seriousFromBroker
{
	const plans: PlanView[] = deepFreeze([
		{ id: "p-failed00001", verb: "vm_patch", status: "failed", resolved: { vm: "lab-a" }, job: { started: iso(T0), finished: iso(T0 + 5 * MIN), exit: 1 } },
		{ id: "p-failed00002", verb: "host_maintenance", status: "failed", resolved: {}, job: { started: iso(T0 - 90 * MIN), finished: iso(T0 - 60 * MIN), exit: 1 } },
		{ id: "p-done0000003", verb: "vm_patch", status: "done", resolved: { vm: "lab-b" }, job: { finished: iso(T0 + 5 * MIN), exit: 0 } },
		{ id: "p-failed00004", verb: "host_firmware", status: "failed", resolved: {}, job: { finished: iso(T0 + 6 * MIN), exit: 1 }, pushes: { offset: 900, sent: 2 } },
	]) as any;
	const ev = seriousFromBroker(plans, undefined, T0);
	check("seriousFromBroker: failed plans finished after since; VM or host scope",
		ev.length === 2 && ev[0].kind === "plan-failed" && ev[0].key === "plan-failed:p-failed00001" && (ev[0].scope as string[])[0] === "lab-a" && ev[1].scope === "host", JSON.stringify(ev));
	// Final review I2: a failed plan of a verb the broker pushes for itself (pushSpec: host_firmware, host_maintenance,
	// host_guests_up) is pushedByBroker; any other verb is not.
	check("I2: seriousFromBroker: a failed host_firmware plan whose record shows pushes sent is pushedByBroker; a failed vm_patch is not",
		ev[0].pushedByBroker === false && ev[1].pushedByBroker === true, JSON.stringify(ev));
	// Re-review N2: the verb alone is not enough; a host-cycle ending that printed no PUSH line (a refusal, a Stop before any
	// guest went down) left pushes.sent at 0, so the report pushes. A missing or malformed count counts as none.
	const n2 = (id: string, verb: string, pushes?: unknown) => ({ id, verb, status: "failed", resolved: {}, job: { finished: iso(T0 + 7 * MIN), exit: 1 }, ...(pushes !== undefined ? { pushes } : {}) });
	const e2 = seriousFromBroker(deepFreeze([
		n2("p-n2sent00001", "host_maintenance", { offset: 0, sent: 0 }), n2("p-n2none00002", "host_guests_up"),
		n2("p-n2junk00003", "host_firmware", { offset: 10, sent: "3" }), n2("p-n2nan000004", "host_firmware", { sent: Number.NaN }),
		n2("p-n2sent00005", "host_guests_up", { offset: 40, sent: 1 }), n2("p-n2vmpt00006", "vm_patch", { offset: 40, sent: 4 }),
	]) as any, undefined, T0);
	check("N2: a failed host-cycle plan with no push sent (0, missing, malformed) is NOT pushedByBroker; one with a push sent is; another verb never is",
		e2.length === 6 && e2.map((e) => e.pushedByBroker).join(",") === "false,false,false,false,true,false", JSON.stringify(e2.map((e) => [e.key, e.pushedByBroker])));
	const r2 = step(emptyReports(), { serious: [e2[0]] as SeriousEvent[] }, T0 + 7 * MIN);
	check("N2: so the report of a failed host_maintenance plan that sent no push pushes at open",
		r2.actions.some((a) => a.kind === "push-open"), JSON.stringify(r2.actions));
	check("seriousFromBroker: undefined plans and hardware -> nothing", seriousFromBroker(undefined, undefined, T0).length === 0 && seriousFromBroker(undefined, "junk", T0).length === 0);
	const hw = deepFreeze({ a1: { at: iso(T0), stopped: [], phase: "down" }, a2: { at: iso(T0 + MIN), phase: "booting", running: [] }, silentSince: null, last_complete_tick: iso(T0 + 2 * MIN), config: { silentMin: 15 } });
	const h = seriousFromBroker(undefined, hw, T0);
	check("seriousFromBroker: open A1 and A2 records -> a1 and a2, host scope, pushed by the broker", h.length === 2 && h.some((e) => e.kind === "a1" && e.key === `a1:${iso(T0)}`) && h.some((e) => e.kind === "a2") && h.every((e) => e.pushedByBroker && e.scope === "host"), JSON.stringify(h));
	check("seriousFromBroker: a2 in phase done and a1 with a1_open false are not events",
		seriousFromBroker(undefined, deepFreeze({ ...hw, a1_open: false, a2: { at: iso(T0), phase: "done" } }), T0).length === 0);
	const silent = seriousFromBroker(undefined, deepFreeze({ a1: null, a2: null, silentSince: iso(T0), last_complete_tick: iso(T0 + 16 * MIN), config: { silentMin: 15 } }), T0);
	const brief = seriousFromBroker(undefined, deepFreeze({ a1: null, a2: null, silentSince: iso(T0), last_complete_tick: iso(T0 + 3 * MIN), config: { silentMin: 15 } }), T0);
	check("seriousFromBroker: host silent for silentMin by the monitor's own last tick -> host-silent; shorter -> nothing",
		silent.length === 1 && silent[0].kind === "host-silent" && silent[0].key === `host-silent:${iso(T0)}` && brief.length === 0, JSON.stringify([silent, brief]));
}

// ---- Final review I2: pushes for failed plans: at most ONE push per failure.
{
	const mine: SeriousEvent = deepFreeze({ kind: "plan-failed", key: "plan-failed:p-vmpatch0001", at: T0, scope: ["lab-a"], pushedByBroker: false });
	const host: SeriousEvent = deepFreeze({ kind: "plan-failed", key: "plan-failed:p-hostmnt0001", at: T0, scope: "host", pushedByBroker: true });
	const a = step(emptyReports(), { serious: [mine] }, T0);
	const ac = step(a.state, { serious: [] }, T0 + 11 * MIN);
	const ida = a.state.reports[0].id;
	check("I2: a failed vm plan's report pushes at open (one push) and closes to the Mac only (no push-close)",
		kinds(a.actions, "push-open").length === 1 && ac.state.reports[0].status === "closed" && !kinds(ac.actions, "push-close").length
		&& ac.actions.some((x) => x.kind === "notify-mac-close" && x.id === ida), JSON.stringify(ac.actions));
	const h = step(emptyReports(), { serious: [host] }, T0);
	const hc = step(h.state, { serious: [] }, T0 + 11 * MIN);
	check("I2: a failed host-cycle plan's report (pushed by the broker) adds no push at open and closes to the Mac only",
		!kinds(h.actions, "push-open").length && !kinds(hc.actions, "push-close").length && kinds(hc.actions, "notify-mac-close").length === 1, JSON.stringify([h.actions, hc.actions]));
	// A host-cycle failure joining an A1 report: no join push (the broker pushed it); the A1 report's close still pushes.
	const a1: SeriousEvent = deepFreeze({ kind: "a1", key: `a1:${iso(T0)}`, at: T0, scope: "host", pushedByBroker: true });
	const s1 = step(emptyReports(), { serious: [a1] }, T0).state;
	const j = step(s1, { serious: [a1, deepFreeze({ ...host, at: T0 + MIN })] }, T0 + MIN);
	const jc = step(j.state, { serious: [] }, T0 + 12 * MIN);
	check("I2: a host-cycle failure joining an A1 report gives no push-serious-join; the A1 report's close still pushes",
		!kinds(j.actions, "push-serious-join").length && kinds(jc.actions, "push-close").length === 1, JSON.stringify([j.actions, jc.actions]));
}

// ---- Final review I2: the engine's copy of the broker's push verbs agrees with plans.ts pushSpec for every verb plans.ts names.
{
	const { readFileSync } = await import("node:fs");
	const { BROKER_PUSH_VERBS } = await import("../src/reports.ts");
	const { pushSpec } = await import("../../broker/plans.ts");
	const src = readFileSync(new URL("../../broker/plans.ts", import.meta.url), "utf8");
	const verbs = [...new Set([...src.matchAll(/"([a-z][a-z0-9]*(?:_[a-z0-9]+)+)"/g)].map((m) => m[1]))];
	const wrong = verbs.filter((v) => (pushSpec(v) !== null) !== BROKER_PUSH_VERBS.has(v));
	check("I2: BROKER_PUSH_VERBS equals the verbs broker plans.ts pushSpec pushes for (every snake_case name in plans.ts checked)",
		verbs.length > 20 && wrong.length === 0 && [...BROKER_PUSH_VERBS].every((v) => pushSpec(v) !== null), JSON.stringify({ n: verbs.length, wrong }));
}

// ---- ids: unique and in a tight character set, also for two reports opened in one step
{
	const r = step(emptyReports(), { serious: [deepFreeze({ kind: "plan-failed", key: "plan-failed:p-a", at: T0, scope: ["lab-a"], pushedByBroker: false }), deepFreeze({ kind: "plan-failed", key: "plan-failed:p-b", at: T0, scope: ["lab-b"], pushedByBroker: false })] as SeriousEvent[] }, T0);
	const ids = r.state.reports.map((x) => x.id);
	// Ruling Q: ONE id everywhere: the engine's id is the broker LOG route's id (^r-[a-z0-9]{6,24}$), shown as is by LOG.md,
	// the console, MCP and the CLI.
	check("ids: two reports opened in one step get distinct ids the broker's LOG route accepts (r-<base36 time><n>)", ids.length === 2 && ids[0] !== ids[1] && ids.every((i) => /^r-[a-z0-9]{6,24}$/.test(i)), ids.join());
}

// ---- the engine's copy of duties.ts PUSHES_ITSELF agrees with it (pushedByBroker for feed-item serious events)
{
	for (const [k, v] of Object.entries({ SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" }))
		process.env[k] ??= v;
	const { PUSHES_ITSELF } = await import("../src/duties.ts");
	const at = iso(T0);
	const forDuty = (duty: string, text: string) => isSerious({ at, duty, level: "alert", text })?.pushedByBroker;
	check("pushedByBroker follows duties.ts PUSHES_ITSELF (guard and hardware push themselves, autopilot does not)",
		[...PUSHES_ITSELF].sort().join() === "guard,hardware" && forDuty("guard", "lab-a is CONTAINED (paused by an emergency stop)") === PUSHES_ITSELF.has("guard")
		&& forDuty("hardware", "hardware critical t: x") === PUSHES_ITSELF.has("hardware") && forDuty("autopilot", "autopilot stopped trying x after 2 failures: needs the owner") === PUSHES_ITSELF.has("autopilot"));
}

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
