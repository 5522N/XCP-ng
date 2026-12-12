// reports-facts-test.ts: unit tests for the incident report facts builder (src/reports-facts.ts, roadmap 2.3, Task 2).
// A fake `get` serves fixture JSON in the shapes the broker routes answer (plans.ts list, autopilot/guard/hardware
// status(), metrics-wire metricsView, availability-wire outagesView); no broker, no model. Fixture names only (lab-a ...),
// no site values; times are fixed so the span is exact.
// Run: node projects/management-agent/agent/tests/reports-facts-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { buildFacts, FACT_TEXT_MAX } from "../src/reports-facts.ts";
import type { Report } from "../src/reports.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const MIN = 60_000;
const T0 = Date.parse("2026-12-12T10:00:00Z");
const iso = (t: number) => new Date(t).toISOString();
const UA = "00000000-0000-4000-8000-00000000000a", UB = "00000000-0000-4000-8000-00000000000b";

/** A closed host report: opened 10:00, closed 10:30 -> span 09:55 .. 10:35. */
const report = (o: Partial<Report> = {}): Report => ({ id: "r-1", kind: "standard", status: "closed", scope: "host", opened: T0, lastItem: T0 + 20 * MIN, closed: T0 + 30 * MIN, items: [], dropped: 0,
	links: [], pushed: {}, logged: {}, triage: { runs: 0, fpsAtLast: [] }, ...o });

const outage = (uuid: string, name: string, start: number, end: number | null, cls = "planned", text = "host restart") =>
	({ id: 1, uuid, name, start, end, startExact: true, endExact: true, endKind: end === null ? null : "started", notWatchedMs: 0, cause: { cls, kind: "plan", ref: "p-1", text }, source: "live", mark: null });

/** Route fixtures in the broker's shapes. */
const fixtures = (): Record<string, unknown> => ({
	"/v1/plans": [
		{ id: "p-in", verb: "host_maintenance", status: "done", resolved: {}, created: iso(T0 - MIN), job: { started: iso(T0), finished: iso(T0 + 12 * MIN), exit: 0 } },
		{ id: "p-lab-a", verb: "vm_restart", status: "done", resolved: { vm: "lab-a" }, created: iso(T0 + MIN), job: { started: iso(T0 + 2 * MIN), finished: iso(T0 + 3 * MIN) } },
		{ id: "p-old", verb: "vm_restart", status: "done", resolved: { vm: "lab-b" }, created: iso(T0 - 5 * 3600e3), job: { started: iso(T0 - 5 * 3600e3), finished: iso(T0 - 5 * 3600e3 + MIN) } },
	],
	"/v1/autopilot": { enabled: true, recent: [
		{ rb: "start-vm", target: "lab-a", at: iso(T0 + 4 * MIN), plan: "p-ap", outcome: "done", why: "halted for 3 min" },
		{ rb: "start-vm", target: "lab-b", at: iso(T0 - 3 * 3600e3), outcome: "failed", why: "old" },
	] },
	"/v1/guard": { findings: [
		{ id: "g-1", rule: "G1", vm: "lab-b", first: iso(T0 + 5 * MIN), last: iso(T0 + 6 * MIN), evidence: "probe burst", mode: "act", action: "paused", contained_at: iso(T0 + 6 * MIN) },
	] },
	"/v1/hardware": {
		a1: null, a2: null, wouldAct: [{ at: iso(T0 + 7 * MIN), scope: "overheat", what: "shutdown" }],
		readings: { at: iso(T0 + 8 * MIN), iml: [{ id: "1", created: iso(T0 + 8 * MIN), updated: iso(T0 + 8 * MIN), severity: "Critical", message: "Fan failure (Fan 3)", number: 11, event: null }, { id: "0", created: iso(T0 - 9 * 3600e3), updated: iso(T0 - 9 * 3600e3), severity: "OK", message: "ancient", number: 1, event: null }],
			iel: [{ id: "2", created: iso(T0 + 9 * MIN), updated: iso(T0 + 9 * MIN), severity: "OK", message: "Power on", number: null, event: 5 }] },
	},
	[`/v1/metrics?series=hw.cpu1,hw.cpu2,hw.inlet,hw.ctrl.slot&from=${encodeURIComponent(iso(T0 - 5 * MIN))}&to=${encodeURIComponent(iso(T0 + 35 * MIN))}&points=120`]: {
		series: [{ name: "hw.inlet", step: "raw", points: [[T0, 24], [T0 + MIN, null], [T0 + 2 * MIN, 31.5], [T0 + 3 * MIN, 22]] }, { name: "hw.cpu1", step: "raw", points: [] }], markers: [], labels: {} },
	[`/v1/availability/outages?from=${encodeURIComponent(iso(T0 - 5 * MIN))}&to=${encodeURIComponent(iso(T0 + 35 * MIN))}`]: { outages: [
		outage(UA, "lab-a", T0 + MIN, T0 + 11 * MIN),                 // 10 min inside the span
		outage(UA, "lab-a", T0 + 20 * MIN, T0 + 25 * MIN, "unplanned", "crash"), // 5 more for lab-a
		outage(UB, "lab-b", T0 + 2 * MIN, null, "unexplained", "not known"),       // still open: runs to span end (10:35)
		outage(UB, "lab-b", T0 - 3 * 3600e3, T0 - 3 * 3600e3 + 10 * MIN),          // far outside the span
	] },
});
/** A fake `get`: serves the fixtures, with per-path overrides (a function that throws, or never resolves). */
const fake = (over: Record<string, () => Promise<unknown>> = {}) => {
	const fx = fixtures(), calls: string[] = [];
	const get = (path: string): Promise<unknown> => {
		calls.push(path);
		for (const [k, f] of Object.entries(over)) if (path.startsWith(k)) return f();
		if (path in fx) return Promise.resolve(fx[path]);
		return Promise.reject(new Error(`no fixture for ${path}`));
	};
	return { get, calls };
};
const NOW = T0 + 40 * MIN;

{ // all-sources
	const { get, calls } = fake();
	const f = await buildFacts(report(), get, NOW);
	check("all-sources: span is opened-5min .. closed+5min", f.span.from === iso(T0 - 5 * MIN) && f.span.to === iso(T0 + 35 * MIN), JSON.stringify(f.span));
	check("all-sources: complete, nothing missing", f.complete === true && f.missing.length === 0, JSON.stringify(f.missing));
	check("all-sources: six reads, the named routes", calls.length === 6 && ["/v1/plans", "/v1/autopilot", "/v1/guard", "/v1/hardware"].every((p) => calls.includes(p)) && calls.some((c) => c.startsWith("/v1/metrics?series=hw.cpu1,hw.cpu2,hw.inlet,hw.ctrl.slot&from=") && c.endsWith("&points=120")) && calls.some((c) => c.startsWith("/v1/availability/outages?from=")), calls.join(" | "));
	check("all-sources: plans in the span only, with vm", f.plans.length === 2 && f.plans.some((p) => p.id === "p-lab-a" && p.vm === "lab-a") && f.plans.some((p) => p.id === "p-in" && p.vm === undefined) && !f.plans.some((p) => p.id === "p-old"), JSON.stringify(f.plans));
	check("all-sources: plan time is the job's finish", f.plans.find((p) => p.id === "p-in")?.at === iso(T0 + 12 * MIN));
	check("all-sources: actions from autopilot, guard and hardware, in time order, in span only", f.actions.map((a) => a.source).join() === "autopilot,guard,hardware" && f.actions.every((a, i, l) => i === 0 || l[i - 1].at <= a.at), JSON.stringify(f.actions));
	check("all-sources: guard action names the vm and rule", /lab-b/.test(f.actions[1].text) && /G1/.test(f.actions[1].text));
	check("all-sources: iLO lines in span, IML and IEL", f.iloLines.length === 2 && f.iloLines[0].log === "IML" && f.iloLines[0].text.includes("Fan failure") && f.iloLines[1].log === "IEL", JSON.stringify(f.iloLines));
	check("all-sources: temps drop null points, min and max", f.temps.length === 1 && f.temps[0].series === "hw.inlet" && f.temps[0].min === 22 && f.temps[0].max === 31.5 && f.temps[0].points.length === 3, JSON.stringify(f.temps));
	check("all-sources: outages keep the span's two VMs, newest-first input sorted by start", f.outages.length === 3 && !f.outages.some((o) => o.from < iso(T0 - 5 * MIN)), JSON.stringify(f.outages));
	const a = f.outages.find((o) => o.vm === "lab-a" && o.cls === "planned");
	check("all-sources: outage minutes and cause", a?.minutes === 10 && a.cause === "host restart" && a.to === iso(T0 + 11 * MIN), JSON.stringify(a));
	const open = f.outages.find((o) => o.vm === "lab-b");
	check("all-sources: an open outage has to=null and minutes to the span end", open?.to === null && open.minutes === 33, JSON.stringify(open));
	const gd = Object.fromEntries(f.guestsDown.map((g) => [g.vm, g.minutes]));
	check("all-sources: guestsDown summed per VM", gd["lab-a"] === 15 && gd["lab-b"] === 33 && f.guestsDown.length === 2, JSON.stringify(f.guestsDown));
}
{ // open report: the span ends at now + 5 min
	const { get, calls } = fake();
	const f = await buildFacts(report({ closed: null, status: "open" }), get, T0 + 20 * MIN);
	check("open report: span runs to now + 5 min", f.span.to === iso(T0 + 25 * MIN), f.span.to);
	check("open report: reads use that span", calls.some((c) => c.includes(encodeURIComponent(iso(T0 + 25 * MIN)))));
}
{ // one-source-down (Review Focus 3)
	const { get } = fake({ "/v1/hardware": () => Promise.reject(new Error("broker 502")) });
	const f = await buildFacts(report(), get, NOW);
	check("one-source-down: incomplete, hardware missing", f.complete === false && f.missing.length === 1 && f.missing[0] === "hardware", JSON.stringify(f.missing));
	check("one-source-down: the rest filled", f.plans.length === 2 && f.actions.some((a) => a.source === "autopilot") && f.actions.some((a) => a.source === "guard") && f.outages.length === 3 && f.temps.length === 1);
	check("one-source-down: hardware-only parts empty", f.iloLines.length === 0 && !f.actions.some((a) => a.source === "hardware"));
}
{ // error answers count as missing (metrics off, availability unavailable)
	const { get } = fake({ "/v1/metrics": async () => ({ off: true }), "/v1/availability": async () => ({ error: "availability unavailable" }) });
	const f = await buildFacts(report(), get, NOW);
	check("error answers: metrics and availability missing", f.complete === false && f.missing.join() === "metrics,availability" && f.temps.length === 0 && f.outages.length === 0, JSON.stringify(f.missing));
}
{ // malformed answer
	const { get } = fake({ "/v1/guard": async () => "not json shape" });
	const f = await buildFacts(report(), get, NOW);
	check("malformed answer: guard missing, no throw", f.missing.join() === "guard" && !f.complete);
}
{ // slow-source: a get that never resolves
	const { get } = fake({ "/v1/autopilot": () => new Promise(() => {}) });
	const t = Date.now();
	const f = await buildFacts(report(), get, NOW, 150);
	const took = Date.now() - t;
	check("slow-source: returns within the timeout", took >= 140 && took < 1500, `${took} ms`);
	check("slow-source: autopilot missing, rest filled", f.missing.join() === "autopilot" && !f.complete && f.plans.length === 2 && f.outages.length === 3);
}
{ // scope-filter
	const vmReport = report({ scope: ["lab-a"] });
	const f = await buildFacts(vmReport, fake().get, NOW);
	check("scope-filter: a VM report keeps only its VM's outages", f.outages.length === 2 && f.outages.every((o) => o.vm === "lab-a"), JSON.stringify(f.outages));
	check("scope-filter: guestsDown only its VM", f.guestsDown.length === 1 && f.guestsDown[0].vm === "lab-a");
	check("scope-filter: other VMs' plans and actions left out, host plans kept", !f.plans.some((p) => p.vm === "lab-b") && f.plans.some((p) => p.id === "p-in") && !f.actions.some((a) => a.source === "guard"), JSON.stringify({ p: f.plans, a: f.actions }));
	const h = await buildFacts(report(), fake().get, NOW);
	check("scope-filter: a host report keeps all", h.outages.length === 3 && h.guestsDown.length === 2);
	const none = await buildFacts(report({ scope: ["lab-c"] }), fake().get, NOW);
	check("scope-filter: a VM with no outage gives none", none.outages.length === 0 && none.guestsDown.length === 0 && none.complete);
}
{ // text-bounds
	const big = "A".repeat(5000);
	const fx = fixtures();
	(fx["/v1/guard"] as any).findings[0].evidence = `${big}\u001b[31m`;
	(fx["/v1/autopilot"] as any).recent[0].why = "line1\nline2\u0007bell\ttab";
	(fx["/v1/hardware"] as any).readings.iml[0].message = `${"B".repeat(4000)}`;
	const outs = (fx[Object.keys(fx).find((k) => k.startsWith("/v1/availability"))!] as any).outages;
	outs[0].cause.text = "C".repeat(5000);
	outs[0].name = "lab-a";
	const get = (p: string) => (p in fx ? Promise.resolve(fx[p]) : Promise.reject(new Error("x")));
	const f = await buildFacts(report(), get, NOW);
	const texts = [...f.actions.map((a) => a.text), ...f.iloLines.map((l) => l.text), ...f.outages.map((o) => o.cause), ...f.plans.map((p) => p.verb)];
	check("text-bounds: every text field <= 300 chars", texts.length >= 6 && texts.every((t) => t.length <= FACT_TEXT_MAX && FACT_TEXT_MAX === 300), texts.map((t) => t.length).join());
	check("text-bounds: no raw control characters", texts.every((t) => !/[\x00-\x1f\x7f-\x9f]/.test(t)), JSON.stringify(texts.filter((t) => /[\x00-\x1f\x7f-\x9f]/.test(t))));
	check("text-bounds: a line break becomes a space, bell is shown escaped", f.actions.some((a) => a.text.includes("line1 line2\\x07bell tab")), JSON.stringify(f.actions.map((a) => a.text)));
}
{ // secret-shaped guest text is scrubbed
	const fx = fixtures();
	(fx["/v1/guard"] as any).findings[0].evidence = "login with password=hunter2hunter2 failed";
	const f = await buildFacts(report(), (p: string) => (p in fx ? Promise.resolve(fx[p]) : Promise.reject(new Error("x"))), NOW);
	check("scrub: secret-shaped text is redacted", !f.actions.some((a) => a.text.includes("hunter2")) && f.actions.some((a) => a.text.includes("[REDACTED]")), JSON.stringify(f.actions));
}
{ // bounded lists
	const fx = fixtures();
	(fx["/v1/guard"] as any).findings = Array.from({ length: 400 }, (_, i) => ({ id: `g${i}`, rule: "G1", vm: "lab-a", first: iso(T0 + MIN), last: iso(T0 + MIN), evidence: "e", mode: "alert" }));
	const f = await buildFacts(report(), (p: string) => (p in fx ? Promise.resolve(fx[p]) : Promise.reject(new Error("x"))), NOW);
	check("bounded: actions capped", f.actions.length <= 100, String(f.actions.length));
}
console.log(fails === 0 ? "ALL PASS" : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
