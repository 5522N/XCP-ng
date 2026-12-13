// digest-extra-test.ts: unit tests for the digest's ambitions (src/digest-extra.ts and their sections in src/digest.ts;
// roadmap 2.4 + 2.8, Task 6b; spec docs/superpowers/specs/2026-12-12-digest-capacity-design.md, "Ambitions" 1-7).
// Pure: facts in, sections and markers out. No broker, no model, no clock, no store. Made-up names only (vm-alpha ...).
// Run: node projects/management-agent/agent/tests/digest-extra-test.ts   (PASS/FAIL per check; exit 1 on a failure)
// The zone is fixed BEFORE any Date is formatted: the digest prints local clock times (the container's TZ, Europe/London).
process.env.TZ = "Europe/London";
import { buildDigest, checkSummary, summaryPrompt, type DigestSources } from "../src/digest.ts";
import { decisionsSection, handledWithoutYou, isFiller, isoDateOk, lineText, markLines, runwaySection, startHere, trendsOf, unusualSection, DECISION_SEED } from "../src/digest-extra.ts";
import type { Report } from "../src/reports.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const j = (x: unknown) => JSON.stringify(x);
const FROM = Date.parse("2026-12-11T09:00:00Z"), TO = Date.parse("2026-12-12T09:00:00Z"), H = 3600_000, DAY = 24 * H, MIN = 60_000;
const texts = (s: any) => (s?.lines ?? []).map(lineText);

const report = (o: Partial<Report> & { id: string; opened: number }): Report => ({ kind: "standard", status: "closed", scope: ["vm-alpha"], lastItem: o.opened, closed: null, items: [], dropped: 0, links: [],
	pushed: {}, logged: {}, triage: { runs: 0, fpsAtLast: [] }, ...o });
/** Facts that show a report closed by itself (reports-insight.ts resolvedBy: complete, nothing ran, no action). */
const selfFacts = (from: number, to: number) => ({ span: { from: new Date(from).toISOString(), to: new Date(to).toISOString() }, complete: true, missing: [], plans: [], actions: [], guestsDown: [] });

// ------------------------------------------------------------------------------------------------ fixtures

const CAP = (o: Record<string, unknown> = {}) => ({
	version: 1, from: FROM, to: TO,
	temperature: { inlet: { min: 20, max: 24, mean: 22, prev_mean: 21.5, change: 0.5 }, cpu1: { min: 40, max: 50, mean: 45, prev_mean: 44, change: 1 }, cpu2: { min: 40, max: 50, mean: 45, prev_mean: 44, change: 1 }, ctrl: { min: 50, max: 55, mean: 52, prev_mean: 52, change: 0 } },
	ram: { total_gib: 128, configured_gib: 96, measured_gib: 90, headroom_gib: 38 }, vcpu: { host_threads: 32, vm_vcpus: 40, ratio: 1.3, cpu_p95: 20 },
	storage: [{ name: "sr-main", uuid: "00000000-0000-4000-8000-000000000001", size_gib: 1000, used_gib: 400, used_pct: 40, allocated_gib: 500, forecast: { growth_per_day: 2 * 1024 ** 3, days_to_full: 300 } }],
	watts: { meter: null, why: "no meter: iLO reports 0 W" },
	unusual: [
		{ series: "vm.00000000-0000-4000-8000-0000000000aa.cpu", label: "vm-alpha CPU", z: 5.43, since: Date.parse("2026-12-12T03:00:00Z"), direction: "up", hours: 6 },
		{ series: "hw.inlet", label: "inlet\u001b[31m temperature", z: -3.4, since: Date.parse("2026-12-10T09:00:00Z"), direction: "down", hours: 48, since_clamped: true },
	],
	unusual_status: { state: "judged", judged: 25 },
	runway: {
		storage: [{ uuid: "00000000-0000-4000-8000-000000000001", name: "sr-main", full_on: "2027-02-03" }, { uuid: "00000000-0000-4000-8000-000000000002", name: "sr-fast", full_on: null, why: "not enough history" }],
		vm_slots: { n: 5, size_gib: 8, vcpus: 2, bound: "ram" },
		thermal_margin: { sensor: "hw.cpu1", critical_c: 80, p95_c: 70, margin_c: 10, change_4w: -8 },
	},
	...o,
});

function sources(o: Partial<DigestSources> = {}): DigestSources {
	return {
		reports: [
			report({ id: "r-sevopen", kind: "serious", status: "open", scope: "host", opened: Date.parse("2026-12-12T02:00:00Z"), closed: null, triage: { runs: 1, fpsAtLast: [] } }),
			report({ id: "r-selfclose", opened: Date.parse("2026-12-11T10:00:00Z"), closed: Date.parse("2026-12-11T10:20:00Z"), facts: selfFacts(Date.parse("2026-12-11T10:00:00Z"), Date.parse("2026-12-11T10:20:00Z")), triage: { runs: 2, fpsAtLast: [] }, cause: ["GUESTTEXT from a cause line"] }),
			report({ id: "r-needsyou", opened: Date.parse("2026-12-10T11:00:00Z"), closed: Date.parse("2026-12-11T12:00:00Z"), pushed: { stillOpen: Date.parse("2026-12-11T11:00:00Z") }, facts: selfFacts(Date.parse("2026-12-10T11:00:00Z"), Date.parse("2026-12-11T12:00:00Z")) }),
		],
		plans: { items: [
			{ id: "p-aaaa1111", verb: "rb_start", vm: "vm-beta", status: "done", at: "2026-12-11T20:00:00Z", approver: "autopilot" },
			{ id: "p-aaaa2222", verb: "rb_backup", status: "done", at: "2026-12-12T01:00:00Z", approver: "autopilot" },
			{ id: "p-aaaa3333", verb: "rb_reboot", vm: "vm-gamma", status: "failed", at: "2026-12-12T02:00:00Z", approver: "autopilot" },
			{ id: "p-aaaa4444", verb: "vm_clean_reboot", vm: "vm-alpha", status: "done", at: "2026-12-11T14:10:00Z", approver: "owner" },
		] },
		patch: { runs: [] },
		autopilot: { items: [{ at: "2026-12-11T21:00:00Z", runbook: "service", vm: "vm-alpha" }, { at: "2026-12-11T22:00:00Z", runbook: "patch", vm: "vm-beta" }, { at: "2026-12-11T23:00:00Z", runbook: "snapshot" }] },
		guard: { items: [{ at: "2026-12-12T01:00:00Z", vm: "sbx-one" }] },
		waiting: { plans: [{ id: "p-bbbb2222", verb: "host_maintenance" }] },
		heldPlans: [], ledgerOpen: [], dutiesNotOk: [],
		availability: { vms: [{ vm: "vm-alpha", up_pct: 100, outages: [] }] }, arcGaps: { gaps: [] },
		backups: { jobs: [{ name: "nightly-vm", ok: true, at: "2026-12-12T01:00:00Z" }] },
		capacity: CAP() as any,
		due: { patchDay: "2027-01-13", firmware: [{ key: "ilo4" }], xoUpdates: { xo_behind: false, node_behind: false }, sandboxesExpiring: [], inventory: [] },
		decisions: [
			{ id: "d-later1", due: "2026-12-30", text: "Later decision" },
			{ id: "d-soon01", due: "2026-12-15", text: "Hardware act-mode review" },
			{ id: "d-over01", due: "2026-12-10", text: "Overdue choice" },
			{ id: "d-done01", due: "2026-12-11", text: "Done already", done: "2026-12-11T10:00:00Z" },
		],
		...o,
	} as DigestSources;
}

// ------------------------------------------------------------------------------------------------ ambition 1: unusual

{
	const u = unusualSection(CAP());
	const t = texts(u.section);
	check("unusual: one line per departure, strongest first as the broker ranks them, with label, direction, z and since",
		t.length === 2 && /^vm-alpha CPU: high, z 5\.4, since 12 Dec 03:00 \(6 h\)/.test(t[0]), j(t));
	check("unusual: a run older than the look-back reads 'since at least' (since_clamped)", /since at least 10 Dec 09:00 \(48 h or more\)/.test(t[1]) && /low/.test(t[1]), t[1]);
	check("unusual: a label's control characters never reach a line", !/\u001b/.test(t.join("")) && /inlet \[31m temperature|inlet .*temperature/.test(t[1]), j(t[1]));
	check("unusual: the structured list keeps series names for the console's sparklines", u.list.length === 2 && u.list[0].series === "vm.00000000-0000-4000-8000-0000000000aa.cpu" && u.list[1].since_clamped === true, j(u.list));
	const none = texts(unusualSection(CAP({ unusual: [], unusual_status: { state: "judged", judged: 25 } })).section);
	check("unusual: an empty list with series judged says 'Nothing unusual' and how many were judged", none.length === 1 && /^Nothing unusual \(25 series judged/.test(none[0]), j(none));
	const hist = texts(unusualSection(CAP({ unusual: [], unusual_status: { state: "history" } })).section);
	check("unusual: an empty list before a week of history says so, never 'nothing unusual'", hist.length === 1 && /^Not enough history/.test(hist[0]), j(hist));
	const nohour = texts(unusualSection(CAP({ unusual: [], unusual_status: { state: "nohour" } })).section);
	check("unusual: a window with no complete hour says so", /^No complete hour/.test(nohour[0] ?? ""), j(nohour));
	const bad = texts(unusualSection({ unreadable: "metrics off" }).section);
	check("unusual: capacity unreadable names the reason", /^Could not read unusual departures: metrics off/.test(bad[0] ?? ""), j(bad));
	const junk = unusualSection(CAP({ unusual: [{ series: "BAD SERIES;rm", label: "x", z: NaN, since: 0, direction: "up", hours: 2 }, { series: "hw.cpu1", label: "CPU 1 temperature", z: 4, since: Date.parse("2026-12-12T05:00:00Z"), direction: "up", hours: 2 }] }));
	check("unusual: an entry with a non-finite z is dropped, and a series name of the wrong shape never reaches the console list", texts(junk.section).length === 1 && junk.list.length === 1 && junk.list[0].series === "hw.cpu1", j(junk));
}

// ------------------------------------------------------------------------------------------------ ambition 2: runway

{
	const t = texts(runwaySection(CAP()));
	check("runway: storage full around a date (with the year) at this period's rate", t.some((l) => /^Storage sr-main: full around Wed 3 Feb 2027 at this period's rate\.$/.test(l)), j(t));
	check("runway: storage without a date says why", t.some((l) => /^Storage sr-fast: no fill date \(not enough history\)/.test(l)), j(t));
	check("runway: room for n more VMs of the median size, and what bounds it", t.some((l) => /^Room for 5 more VMs of the median size \(8 GiB, 2 vCPUs\), RAM-bound\.$/.test(l)), j(t));
	check("runway: thermal margin with its sensor, p95, limit and the 4-week change", t.some((l) => /^Thermal margin 10 C: CPU 1 at 70 C \(95th percentile\) against a limit of 80 C; 8 C less than over the previous 4 weeks\.$/.test(l)), j(t));
	const t0 = texts(runwaySection(CAP({ runway: { storage: [], vm_slots: { n: 0, size_gib: 8, vcpus: 2, bound: "vcpu" }, thermal_margin: { sensor: null, margin_c: null, change_4w: null, why: "no critical limits from the hardware monitor" } } })));
	check("runway: no room says so with the bound; thermal margin null says why", t0.some((l) => /^No room for another VM of the median size \(8 GiB, 2 vCPUs\), vCPU-bound\.$/.test(l)) && t0.some((l) => /^Thermal margin unknown: no critical limits from the hardware monitor\.$/.test(l)), j(t0));
	const tn = texts(runwaySection(CAP({ runway: { storage: [], vm_slots: { n: null, size_gib: null, vcpus: null, bound: null, why: "XO could not be read" }, thermal_margin: { sensor: "hw.inlet", critical_c: 42, p95_c: 25, margin_c: 17, change_4w: null, note: "no earlier data" } } })));
	check("runway: VM room unknown with why; no earlier data for the margin's change", tn.some((l) => /^VM room unknown: XO could not be read\.$/.test(l)) && tn.some((l) => /^Thermal margin 17 C: inlet .*; no earlier data to compare\.$/.test(l)), j(tn));
	const tu = texts(runwaySection({ unreadable: "metrics off" }));
	check("runway: capacity unreadable names the reason", /^Could not read the runway figures: metrics off/.test(tu[0] ?? ""), j(tu));
	const tm = texts(runwaySection(CAP({ runway: undefined })));
	check("runway: missing from the broker's answer says so", tm.length === 1 && /not reported/.test(tm[0]), j(tm));
}

// ------------------------------------------------------------------------------------------------ ambition 3: handled without you

{
	const h = handledWithoutYou(sources(), FROM, TO);
	check("handled: autopilot fixes count finished start/reboot/service actions (plans by the autopilot and its own entries)", h.autopilot_fixes === 2, j(h));
	check("handled: retries count the backup re-run and the patch retry", h.retries === 2, j(h));
	check("handled: containments count the guard's", h.containments === 1, j(h));
	check("handled: reports closed unattended are closed in the window, by themselves, never needs-you", h.reports_closed_unattended === 1, j(h));
	check("handled: triage runs on reports opened in the period", h.triage_runs === 3, j(h));
	check("handled: needed you counts plans you approved and reports that reached needs-you", h.needed_you === 2, j(h));
	const hb = handledWithoutYou(sources({ plans: { unreadable: "the broker did not answer" }, guard: { unreadable: "the guard is not running" } } as any), FROM, TO);
	check("handled: a count from an unreadable source is null, never 0", hb.containments === null && hb.needed_you === null && hb.autopilot_fixes === null && hb.reports_closed_unattended === 1, j(hb));
	const d = buildDigest("daily", FROM, TO, sources());
	const t = texts((d.sections as any).handled);
	check("handled section: lines for the autopilot, retries, guard, reports and what needed you", t.length >= 4 && t.some((l) => /^Autopilot fixed 2/.test(l)) && t.some((l) => /needed you/i.test(l)), j(t));
	const dq = buildDigest("daily", FROM, TO, sources({ reports: [], plans: { items: [] }, autopilot: { items: [] }, guard: { items: [] } } as any));
	const tq = texts((dq.sections as any).handled);
	check("handled section: a quiet period says so in one line each", tq.includes("Nothing handled on its own in the period.") && tq.includes("Nothing needed you."), j(tq));
}

// ------------------------------------------------------------------------------------------------ ambition 5: decisions

{
	const t = texts(decisionsSection(sources().decisions, TO));
	check("decisions: overdue first, then due within 7 days; done and later ones not listed",
		t.length === 2 && /^Overdue \(was due Thu 10 Dec\): Overdue choice \[d-over01\]$/.test(t[0]) && /^Due Tue 15 Dec: Hardware act-mode review \[d-soon01\]$/.test(t[1]), j(t));
	check("decisions: later ones counted in the note", /1 later/.test(decisionsSection(sources().decisions, TO).note ?? ""), j(decisionsSection(sources().decisions, TO)));
	const tq = texts(decisionsSection([], TO));
	check("decisions: none due says so", tq.length === 1 && tq[0] === "No decisions due in the next 7 days.", j(tq));
	check("decisions: unreadable names the reason", /^Could not read decisions: the decisions file was malformed/.test(texts(decisionsSection({ unreadable: "the decisions file was malformed" }, TO))[0] ?? ""));
	check("decisions: due today reads 'Due today'", /^Due today \(Sat 12 Dec\)/.test(texts(decisionsSection([{ id: "d-today1", due: "2026-12-12", text: "Today's call" }], TO))[0] ?? ""));
	check("decisions: the seed is the hardware act-mode review on 2026-12-15", DECISION_SEED.text === "Hardware act-mode review" && DECISION_SEED.due === "2026-12-15");
	check("isoDateOk: a real ISO date passes", isoDateOk("2026-12-15") && isoDateOk("2028-02-29"));
	check("isoDateOk: no rollover dates, other forms or junk", !isoDateOk("2026-02-30") && !isoDateOk("2026-13-01") && !isoDateOk("15/12/2026") && !isoDateOk("2026-1-5") && !isoDateOk("2026-12-15T09:00:00Z") && !isoDateOk(undefined as any) && !isoDateOk("2027-02-29"));
}

// ------------------------------------------------------------------------------------------------ ambition 4: trends

{
	// Twelve weekly windows (Monday 09:00 UTC in winter = 09:00 London), the newest ending 2026-12-14.
	const end = Date.parse("2026-12-14T09:00:00Z"), W = 7 * DAY;
	const weeks = Array.from({ length: 12 }, (_, i) => ({ from: end - (12 - i) * W, to: end - (11 - i) * W }));
	const recs = [
		report({ id: "r-w11a", opened: end - 3 * DAY, closed: end - 3 * DAY + 30 * MIN, insight: { memory: { seen: 3, knownPattern: true } } }),
		report({ id: "r-w11b", opened: end - 2 * DAY, closed: end - 2 * DAY + 10 * MIN }),
		report({ id: "r-w10a", opened: end - 10 * DAY, closed: end - 10 * DAY + 60 * MIN }),
	];
	const src = sources({ reports: recs, trends: { weeks, outages: [{ vm: "vm-alpha", class: "unplanned", start: end - 2 * DAY, end: end - 2 * DAY + 42 * MIN }, { vm: "vm-alpha", class: "planned", start: end - 1 * DAY, end: end - 1 * DAY + 90 * MIN }, { vm: "vm-beta", class: "unexplained", start: end - 9 * DAY, end: end - 9 * DAY + 5 * MIN }] } } as any);
	const tr = trendsOf(src, end);
	const wk = tr.data?.weeks ?? [];
	check("trends: twelve weeks, oldest first", wk.length === 12 && wk[0].from === weeks[0].from && wk[11].to === end, j(wk.map((w: any) => w.from)));
	check("trends: weeks before the first record are null (unknown), never 0", wk.slice(0, 9).every((w: any) => w.incidents === null && w.mttc_min === null), j(wk.slice(0, 10)));
	check("trends: incidents per week, mean time to close (minutes), known-pattern share (%)", wk[11].incidents === 2 && wk[11].mttc_min === 20 && wk[11].known_pct === 50 && wk[10].incidents === 1 && wk[10].mttc_min === 60 && wk[10].known_pct === 0, j(wk.slice(9)));
	const alpha = tr.data?.vms.find((v: any) => v.vm === "vm-alpha"), beta = tr.data?.vms.find((v: any) => v.vm === "vm-beta");
	check("trends: per-VM unplanned (and unexplained) downtime per week; planned downtime not counted", alpha?.minutes[11] === 42 && beta?.minutes[10] === 5 && alpha?.minutes[10] === 0, j(tr.data?.vms));
	const t = texts(tr.section);
	check("trends: lines say the series in words ('-' for unknown weeks)", t.some((l) => /^Incidents a week \(12 weeks, oldest first\): -, -, -, -, -, -, -, -, -, -, 1, 2\.$/.test(l)) && t.some((l) => /^Unplanned downtime over 12 weeks: vm-alpha 42 min, vm-beta 5 min\.$/.test(l)), j(t));
	const cut = trendsOf(sources({ reports: recs, trends: { weeks, outages: [], truncated: true } } as any), end);
	check("trends: a cut outage list says so in the note", /cut/.test(cut.section.note ?? ""), j(cut.section));
	const tu = texts(trendsOf(sources({ trends: { unreadable: "the broker did not answer" } } as any), end).section);
	check("trends: unreadable names the reason", tu.some((l) => /^Could not read the 12-week history: the broker did not answer/.test(l)), j(tu));
	const dw = buildDigest("weekly", end - W, end, src);
	const dd = buildDigest("daily", end - DAY, end, src);
	check("trends: in the weekly digest only", !!(dw.sections as any).trends && !(dd.sections as any).trends);
	check("trends: the weekly digest keeps the numbers for the console's small multiples", Array.isArray((dw as any).trends_data?.weeks) && (dw as any).trends_data.weeks.length === 12);
}

// ------------------------------------------------------------------------------------------------ the sections in buildDigest

{
	const d = buildDigest("daily", FROM, TO, sources());
	const keys = Object.keys(d.sections);
	check("sections: the seven, then unusual, runway, handled, decisions (daily: no trends)", j(keys) === j(["incidents", "changes", "waiting", "guests", "backups", "capacity", "coming_up", "unusual", "runway", "handled", "decisions"]), j(keys));
	check("spoken line: still fewer than 40 words with every new section full", words(d.spoken) < 40, `${words(d.spoken)}: ${d.spoken}`);
	check("spoken line: no VM name or decision text", !/vm-|sr-|act-mode|Overdue choice/.test(d.spoken), d.spoken);
	check("no guest text: a report's cause line never reaches any section", !j(d).includes("GUESTTEXT"));
	check("daily: no start_here (session list is for kind since)", !("start_here" in d));
	const s = buildDigest("since", FROM, TO, sources());
	check("since: start_here in the order approval waiting, decision due, open serious report (capped at 3)",
		Array.isArray((s as any).start_here) && (s as any).start_here.length === 3 && /waits for your Touch ID/.test((s as any).start_here[0]) && /^Overdue/.test((s as any).start_here[1]) && /^Serious incident/.test((s as any).start_here[2]), j((s as any).start_here));
	check("summary check: the new sections are facts (a line naming a decision's date and the runway figure passes)", checkSummary(["Room for 5 more VMs, RAM-bound; the thermal margin is 10 C."], d).kept.length === 1, j(checkSummary(["Room for 5 more VMs, RAM-bound; the thermal margin is 10 C."], d)));
	// Backups with no result (Task 4 concern): neither "failed" nor "fine".
	const nr = buildDigest("daily", FROM, TO, sources({ backups: { jobs: [{ name: "nightly-vm", ok: true, at: "2026-12-12T01:00:00Z" }, { name: "meta-job", ok: null }] } } as any));
	const bl = texts(nr.sections.backups);
	check("backups: a job with no finished run says 'no recent result', never 'failed'", bl.some((l) => /^Backup job meta-job: no recent result\.$/.test(l)) && !bl.some((l) => /failed/.test(l)) && bl.some((l) => /1 other job fine/.test(l)), j(bl));
	check("backups no result: the spoken line says neither 'failed' nor 'fine'", !/backups? (?:job )?(?:fine|failed)|backup jobs? failed/.test(nr.spoken) && /without a result/.test(nr.spoken), nr.spoken);
	check("backups no result: a summary line claiming backups fine is dropped", checkSummary(["Backups were fine."], nr).kept.length === 0);
}

// ------------------------------------------------------------------------------------------------ ambition 6: markers

{
	const prev = buildDigest("daily", FROM - DAY, FROM, sources({ backups: { jobs: [{ name: "nightly-vm", ok: false, at: "2026-12-11T01:00:00Z" }] }, waiting: { plans: [{ id: "p-old00001", verb: "vm_start" }] } } as any));
	const cur = buildDigest("daily", FROM, TO, sources({ backups: { jobs: [{ name: "nightly-vm", ok: false, at: "2026-12-12T01:00:00Z" }] } } as any));
	const m = markLines(cur, markLines(prev, null));
	const L = (k: string) => ((m.sections as any)[k]?.lines ?? []) as any[];
	const find = (k: string, re: RegExp) => L(k).find((l) => re.test(lineText(l)));
	check("markers: with no previous digest every line is new", ((markLines(prev, null).sections as any).waiting.lines as any[]).every((l) => typeof l === "string" || l.mark === "new"));
	check("markers: the same line in both is open (figures and times do not make it new)", find("backups", /^Backup job nightly-vm failed/)?.mark === "open", j(L("backups")));
	check("markers: a line only in the current digest is new", find("waiting", /p-bbbb2222/)?.mark === "new", j(L("waiting")));
	check("markers: a line only in the previous digest is resolved, shown once", find("waiting", /p-old00001/)?.mark === "resolved", j(L("waiting")));
	const third = markLines(buildDigest("daily", TO, TO + DAY, sources({ backups: { jobs: [{ name: "nightly-vm", ok: false, at: "2026-12-13T01:00:00Z" }] } } as any)), m);
	check("markers: a resolved line is gone from the next digest", !((third.sections as any).waiting.lines as any[]).some((l) => /p-old00001/.test(lineText(l))), j((third.sections as any).waiting.lines));
	// An incident keeps its identity by its report id: open, then closed, is one line marked open, not new + resolved.
	const iPrev = buildDigest("daily", FROM - DAY, FROM, sources({ reports: [report({ id: "r-keep01", status: "open", opened: FROM - 2 * H, closed: null })] } as any));
	const iCur = markLines(buildDigest("daily", FROM, TO, sources({ reports: [report({ id: "r-keep01", opened: FROM - 2 * H, closed: FROM + H })] } as any)), markLines(iPrev, null));
	const il = (iCur.sections as any).incidents.lines as any[];
	check("markers: an incident is matched by its report id (still open, then closed: open, no resolved twin)", il.length === 1 && il[0].mark === "open" && /closed/.test(il[0].text), j(il));
	check("markers: filler lines carry no marker and are never carried forward as resolved", typeof (markLines(buildDigest("daily", FROM, TO, sources({ waiting: { plans: [] } } as any)), m).sections as any).waiting.lines.find((l: any) => /^Nothing waiting/.test(lineText(l))) === "string"
		&& !((markLines(buildDigest("daily", FROM, TO, sources({ waiting: { plans: [] } } as any)), markLines(buildDigest("daily", FROM - DAY, FROM, sources({ waiting: { plans: [] } } as any)), null)).sections as any).waiting.lines as any[]).some((l) => l?.mark === "resolved"));
	// Ruling N (fix round 1): sections that describe the period carry NO marker at all; standing items keep new/open/resolved.
	check("markers: period sections (changes, handled, capacity, runway) carry no marker", ["changes", "handled", "capacity", "runway"].every((k) => !((m.sections as any)[k].lines as any[]).some((l) => l && typeof l === "object" && "mark" in l)),
		j(["changes", "handled", "capacity", "runway"].map((k) => (m.sections as any)[k].lines)));
	check("markers: the summary check reads marked lines as text (backups failed stays a fact)", checkSummary(["One backup job failed."], m).kept.length === 1, j(checkSummary(["One backup job failed."], m)));
	check("markers: never changes its inputs", typeof (cur.sections as any).waiting.lines[0] === "string");
	// Review (advisor): identifiers keep their digits in the key, so a different plan id is a different item.
	const pA = buildDigest("daily", FROM - DAY, FROM, sources({ waiting: { plans: [{ id: "p-abc12345", verb: "vm_start" }] } } as any));
	const pB = markLines(buildDigest("daily", FROM, TO, sources({ waiting: { plans: [{ id: "p-abc67890", verb: "vm_start" }] } } as any)), markLines(pA, null));
	const wl = (pB.sections as any).waiting.lines as any[];
	check("markers: a plan id differing only in digits is a new item, and the old one is resolved", wl.find((l) => /p-abc67890/.test(lineText(l)))?.mark === "new" && wl.find((l) => /p-abc12345/.test(lineText(l)))?.mark === "resolved", j(wl));
	// Runway lines are restated figures: a changed figure or wording is never a struck-through "resolved" twin.
	const rA = buildDigest("daily", FROM - DAY, FROM, sources({ capacity: CAP({ runway: { storage: [], vm_slots: { n: 5, size_gib: 8, vcpus: 2, bound: "ram" }, thermal_margin: { sensor: "hw.cpu1", critical_c: 80, p95_c: 70, margin_c: 10, change_4w: -2 } } }) } as any));
	const rB = markLines(buildDigest("daily", FROM, TO, sources({ capacity: CAP({ runway: { storage: [], vm_slots: { n: 0, size_gib: 8, vcpus: 2, bound: "vcpu" }, thermal_margin: { sensor: "hw.cpu1", critical_c: 80, p95_c: 70, margin_c: 10, change_4w: 3 } } }) } as any)), markLines(rA, null));
	const rl = (rB.sections as any).runway.lines as any[];
	check("markers: runway figures are never resolved (restated each time)", !rl.some((l) => l?.mark === "resolved"), j(rl));
	check("markers: runway lines carry no marker (Ruling N), the 'No room' finding included", rl.some((l) => /^No room for another VM/.test(lineText(l))) && !rl.some((l) => l && typeof l === "object" && "mark" in l), j(rl));
	check("markers: 'No room for another VM' is not a filler line", !isFiller("No room for another VM of the median size."));
	// Final review Important 1 (b): the reworded guests line is a filler (no marker, never carried forward as resolved).
	check("markers: 'No outages recorded for N guests' (and 1 guest) is a filler line; the old wording is not written any more",
		isFiller("No outages recorded for 3 guests, no Arc gaps recorded.") && isFiller("No outages recorded for 1 guest.") && !isFiller("No outages recorded forever"));
	const gA = markLines(buildDigest("daily", FROM - DAY, FROM, sources({ availability: { vms: [{ vm: "vm-alpha", up_pct: 100, outages: [] }] }, arcGaps: { gaps: [] } } as any)), null);
	const gB = markLines(buildDigest("daily", FROM, TO, sources({ availability: { vms: [{ vm: "vm-alpha", up_pct: 99, outages: [{ class: "unplanned", minutes: 9 }] }] }, arcGaps: { gaps: [] } } as any)), gA);
	const gl = (gB.sections as any).guests.lines as any[], gal = (gA.sections as any).guests.lines as any[];
	check("markers: the 'No outages recorded' line carries no marker and is never resolved when an outage arrives",
		typeof gal[0] === "string" && /^No outages recorded for 1 guest/.test(gal[0]) && !gl.some((l) => l?.mark === "resolved"), j([gal, gl]));
	// Review Important 1: an unusual line is keyed by its series and direction, so a departure whose run turns "at least" (the
	// broker's look-back cut it) stays ONE item, open, not a new line plus a resolved one.
	const uPrev = buildDigest("daily", FROM - DAY, FROM, sources({ capacity: CAP({ unusual: [{ series: "hw.inlet", label: "Inlet temperature", z: -3.4, since: FROM - 20 * H, direction: "down", hours: 20 }] }) } as any));
	const uCur = markLines(buildDigest("daily", FROM, TO, sources({ capacity: CAP({ unusual: [{ series: "hw.inlet", label: "Inlet temperature", z: -3.6, since: FROM - DAY, direction: "down", hours: 48, since_clamped: true }] }) } as any)), markLines(uPrev, null));
	const ul = (uCur.sections as any).unusual.lines as any[];
	check("markers: an unusual departure that turns 'since at least' stays one open line (keyed by series and direction)", ul.length === 1 && ul[0].mark === "open" && /since at least/.test(ul[0].text), j(ul));
	const uFlip = markLines(buildDigest("daily", FROM, TO, sources({ capacity: CAP({ unusual: [{ series: "hw.inlet", label: "Inlet temperature", z: 3.6, since: FROM + H, direction: "up", hours: 3 }] }) } as any)), markLines(uPrev, null));
	const uf = (uFlip.sections as any).unusual.lines as any[];
	check("markers: the same series turning the other way is a new item; the old direction is resolved", uf.find((l) => /high/.test(l.text))?.mark === "new" && uf.find((l) => /low/.test(l.text))?.mark === "resolved", j(uf));
	// Minor 5: a section without a lines list is kept as it is, never dropped.
	const odd = markLines({ ...cur, sections: { ...cur.sections, extra: { note: "kept" } } } as any, null);
	check("markers: a section without a lines list is kept unchanged", (odd.sections as any).extra?.note === "kept", j(Object.keys(odd.sections)));
}

// ------------------------------------------------------------------------------------------------ ambition 7: start here

{
	const all = buildDigest("since", FROM, TO, sources());
	check("startHere: at most three, approval first", startHere(all).length === 3 && /waits for your Touch ID/.test(startHere(all)[0]));
	const noApproval = buildDigest("since", FROM, TO, sources({ waiting: { plans: [] } } as any));
	const s2 = startHere(noApproval);
	check("startHere: without an approval: decision, serious report, unusual", s2.length === 3 && /^Overdue/.test(s2[0]) && /^Serious incident/.test(s2[1]) && /^Unusual: vm-alpha CPU/.test(s2[2]), j(s2));
	const onlyDue = buildDigest("since", FROM, TO, sources({ waiting: { plans: [] }, decisions: [], reports: [], capacity: CAP({ unusual: [], unusual_status: { state: "judged", judged: 3 } }) } as any));
	const s3 = startHere(onlyDue);
	check("startHere: a due item last (not the routine patch day)", s3.length === 1 && /^Coming up: Firmware update available: ilo4/.test(s3[0]), j(s3));
	const quiet = buildDigest("since", FROM, TO, sources({ waiting: { plans: [] }, decisions: [], reports: [], capacity: CAP({ unusual: [] }), due: { patchDay: null, firmware: [], xoUpdates: {}, sandboxesExpiring: [], inventory: [] } } as any));
	check("startHere: a quiet period gives an empty list", startHere(quiet).length === 0, j(startHere(quiet)));
	check("startHere: no guest text", !j(startHere(all)).includes("GUESTTEXT"));
}

// ------------------------------------------------------------------------------------------------ fix round 1

{
	// Minor 2: a standard report carrying a serious event reads "Serious" (isSerious), so the session's list picks it.
	const sd = buildDigest("since", FROM, TO, sources({ waiting: { plans: [] }, decisions: [], reports: [report({ id: "r-sevevt", kind: "standard", status: "open", opened: FROM + H, closed: null,
		serious: { kind: "containment", key: "k1", at: FROM + H, scope: ["vm-alpha"], pushedByBroker: true } } as any)] } as any));
	const il = texts(sd.sections.incidents);
	check("incidents: a standard report with a serious event reads 'Serious incident'", /^Serious incident, vm-alpha:/.test(il[0] ?? ""), j(il));
	check("startHere: picks that report as the open serious one", /^Serious incident, vm-alpha/.test(startHere(sd)[0] ?? ""), j(startHere(sd)));
	// Minor 1: the trends lines are not facts for the model (prompt or check), so the weekly check is as strong as the daily.
	const end = Date.parse("2026-12-14T09:00:00Z"), W = 7 * DAY;
	const weeks = Array.from({ length: 12 }, (_, i) => ({ from: end - (12 - i) * W, to: end - (11 - i) * W }));
	const wd = buildDigest("weekly", end - W, end, sources({ reports: [report({ id: "r-t1", opened: end - 3 * DAY, closed: end - 3 * DAY + 37 * MIN }), report({ id: "r-t0", opened: end - 10 * DAY, closed: end - 10 * DAY + 53 * MIN })], trends: { weeks, outages: [] } } as any));
	check("summary: the weekly prompt leaves the trends lines out", !/Incidents a week|Mean time to close/.test(summaryPrompt(wd)) && /Incidents a week/.test(j(wd.sections.trends)), summaryPrompt(wd).slice(-400));
	// 53 (the earlier week's time to close) is only in the trends lines; 37 is also in this week's incident line, so it passes.
	check("summary: a number found only in the trends lines does not pass the check", /\b53\b/.test(j(wd.sections.trends)) && checkSummary(["The mean time to close was 53 minutes."], wd).kept.length === 0 && checkSummary(["One incident closed after 37 minutes."], wd).kept.length === 1, j(checkSummary(["The mean time to close was 53 minutes."], wd)));
}

// ------------------------------------------------------------------------------------------------ restore proofs (roadmap 2.7, Task 4)
// The digest reads the broker's /v1/restores through restores-view.ts (RestoresFacts): coming up (the next test), waiting (a
// restore card: the generic plan line, enriched with its VM), handled without you (proofs passed by policy), runway (the
// whole-host restore estimate from measured runs) and an unusual-style line when a VM's RTO is over twice its own median.
{
	const RU = (n: number) => `0000000${n}-0000-4000-8000-00000000000${n}`;
	const rrun = (at: string, o: Record<string, unknown> = {}) => ({ at, plan: "p-abcdefghij", outcome: "ok", step: null, approval: "owner", rpo_s: 30000, import_s: 600, boot_s: 60, shutdown_s: 20, rto_s: 660, throughput_gib_min: 2.5, screenshot: true, chain: null, ...o });
	const RF = (o: Record<string, unknown> = {}) => ({ policy: "owner", max_age_days: 35, error: false, leftovers: [],
		next: { vm: "vm-gamma", due_at: "2026-12-16T11:00:00.000Z", state: "scheduled", plan: null, plan_status: null },
		vms: [
			{ vm: "vm-alpha", uuid: RU(1), last_ok_at: "2026-12-11T11:30:00.000Z", age_days: 0, rpo_s: 30000, rto_s: 1500, last_run: { at: "2026-12-11T11:30:00.000Z", outcome: "ok", step: null, plan: "p-abcdefghij" },
				runs: [rrun("2026-11-20T11:30:00.000Z"), rrun("2026-11-27T11:30:00.000Z", { rto_s: 700 }), rrun("2026-12-04T11:30:00.000Z"), rrun("2026-12-11T11:30:00.000Z", { approval: "policy", import_s: 1400, boot_s: 100, rto_s: 1500 })] },
			{ vm: "vm-beta", uuid: RU(2), last_ok_at: "2026-12-01T11:30:00.000Z", age_days: 10, rpo_s: 30000, rto_s: 660, last_run: null, runs: [rrun("2026-12-01T11:30:00.000Z")] },
			{ vm: "vm-gamma", uuid: RU(3), last_ok_at: null, age_days: null, rpo_s: null, rto_s: null, last_run: null, runs: [] },
		], ...o });
	const d = buildDigest("since", FROM, TO, sources({ restores: RF() as any, waiting: { plans: [{ id: "p-rrrr1111", verb: "restore_test", vm: "vm-gamma" }] } as any }));
	const up = texts(d.sections.coming_up), wt = texts(d.sections.waiting), rw = texts(d.sections.runway), un = texts(d.sections.unusual), hd = texts(d.sections.handled);
	check("restores: coming up names the next test's VM and its slot (local time)", up.includes("Next restore test: vm-gamma, 16 Dec 11:00."), j(up));
	check("restores: the next test is not counted as due soon (it is always within the week) and is not a start-here item",
		d.headline.due_soon === buildDigest("since", FROM, TO, sources()).headline.due_soon && !(d.start_here ?? []).some((l) => /restore test/i.test(l)), j([d.headline, d.start_here]));
	check("restores: a waiting restore card keeps the generic line, with its VM, and still leads start-here",
		wt.includes("Plan p-rrrr1111 (restore_test, vm-gamma) waits for your Touch ID") && (d.start_here ?? [])[0] === "Plan p-rrrr1111 (restore_test, vm-gamma) waits for your Touch ID" && d.headline.approvals_waiting === 1, j([wt, d.start_here]));
	check("restores: runway gives the whole-host estimate from the measured runs, k of n when not all are measured (no extrapolation)",
		rw.some((l) => /^Long-lived VMs measured so far \(2 of 3\) back in about 36 minutes from local backups, one after another/.test(l) && /median import 2\.5 GiB\/min/.test(l)), j(rw));
	const all = buildDigest("daily", FROM, TO, sources({ restores: RF({ vms: RF().vms.slice(0, 2) }) as any }));
	check("restores: every long-lived VM measured reads 'All long-lived VMs back in about N minutes from local backups'", texts(all.sections.runway).some((l) => /^All long-lived VMs back in about 36 minutes from local backups/.test(l)), j(texts(all.sections.runway)));
	const nom = buildDigest("daily", FROM, TO, sources({ restores: RF({ vms: [RF().vms[2]] }) as any }));
	check("restores: no estimate without a measured run", !texts(nom.sections.runway).some((l) => /back in about/.test(l)), j(texts(nom.sections.runway)));
	const capOff = buildDigest("daily", FROM, TO, sources({ restores: RF() as any, capacity: { unreadable: "metrics off" } as any }));
	check("restores: the estimate still shows when the capacity figures cannot be read", texts(capOff.sections.runway).some((l) => /back in about 36 minutes/.test(l)) && /^Could not read the runway figures/.test(texts(capOff.sections.runway)[0]), j(texts(capOff.sections.runway)));
	check("restores: unusual: vm-alpha's latest RTO (25 min) is over twice its usual (median of 3 earlier runs, 11 min)",
		un.some((l) => /^Restore test of vm-alpha took 25 min, over twice its usual 11 min \(median of 3 earlier runs\)\.$/.test(l)), j(un));
	const ul = (d.sections.unusual!.lines as any[]).find((l) => /Restore test of vm-alpha/.test(lineText(l)));
	check("restores: the unusual line carries its own key and stays out of the console's sparkline list", ul?.key === `restore-rto:${RU(1)}` && !(d.unusual_list ?? []).some((u: any) => /restore/.test(JSON.stringify(u))), j([ul, d.unusual_list]));
	const quiet = buildDigest("daily", FROM, TO, sources({ restores: RF() as any, capacity: CAP({ unusual: [], unusual_status: { state: "judged", judged: 25 } }) as any }));
	check("restores: with no metric departure, the restore line replaces the 'Nothing unusual' filler", JSON.stringify(texts(quiet.sections.unusual)) === JSON.stringify(["Restore test of vm-alpha took 25 min, over twice its usual 11 min (median of 3 earlier runs)."]), j(texts(quiet.sections.unusual)));
	const uoff = buildDigest("daily", FROM, TO, sources({ restores: RF() as any, capacity: { unreadable: "metrics off" } as any }));
	check("restores: the unusual line shows when the capacity figures cannot be read", texts(uoff.sections.unusual).length === 2 && /^Could not read unusual departures/.test(texts(uoff.sections.unusual)[0]), j(texts(uoff.sections.unusual)));
	check("restores: handled without you counts the proofs passed by policy in the window", hd.includes("Proved 1 restore by policy (a restore test the rotation ran without your Touch ID)."), j(hd));
	const none = buildDigest("daily", FROM, TO, sources());
	check("restores: without the source (an older wiring) no section changes", !JSON.stringify(none.sections).match(/[Rr]estore/), j(none.sections));
	const ur = buildDigest("daily", FROM, TO, sources({ restores: { unreadable: "the broker answered HTTP 404" } as any }));
	const urAll = Object.values(ur.sections).flatMap((s: any) => texts(s)).filter((l: string) => /restore/i.test(l));
	check("restores: an unreadable source gives ONE line, in coming up", urAll.length === 1 && texts(ur.sections.coming_up).includes("Could not read the restore tests: the broker answered HTTP 404."), j(urAll));
	const cardP = buildDigest("daily", FROM, TO, sources({ restores: RF({ next: { vm: "vm-gamma", due_at: "2026-12-12T09:00:00.000Z", state: "card", plan: "p-rrrr1111", plan_status: "pending" } }) as any }));
	check("restores: a card waiting for Touch ID adds no coming-up line (it is in waiting)", !texts(cardP.sections.coming_up).some((l) => /restore/i.test(l)), j(texts(cardP.sections.coming_up)));
	const cardX = buildDigest("daily", FROM, TO, sources({ restores: RF({ next: { vm: "vm-gamma", due_at: "2026-12-12T09:00:00.000Z", state: "card", plan: "p-rrrr1111", plan_status: "executing" } }) as any }));
	check("restores: a running restore test says so in coming up", texts(cardX.sections.coming_up).includes("Restore test of vm-gamma is running now (plan p-rrrr1111)."), j(texts(cardX.sections.coming_up)));
	const sk = buildDigest("daily", FROM, TO, sources({ restores: RF({ next: { vm: "vm-gamma", due_at: "2026-12-13T11:00:00.000Z", state: "skipped", plan: null, plan_status: null } }) as any }));
	check("restores: a skipped slot says so, without the broker's reason", texts(sk.sections.coming_up).includes("Next restore test: vm-gamma, 13 Dec 11:00 (today's slot was skipped)."), j(texts(sk.sections.coming_up)));
	// Ruling P (final review I4): a VM refused at its slot in the last 7 days: one coming-up line with the fixed reason words.
	const skRF: any = RF(); skRF.vms[1] = { ...skRF.vms[1], skip: { at: "2026-12-11T11:00:00.000Z", week: "2026-12-07", code: "no-backup", plan: null } };
	skRF.vms[2] = { ...skRF.vms[2], skip: { at: "2026-12-01T11:00:00.000Z", week: "2026-11-30", code: "storage", plan: null } };
	const skd = texts(buildDigest("daily", FROM, TO, sources({ restores: skRF })).sections.coming_up);
	check("P: a skipped VM is named in coming up with its reason in fixed words; a skip over 7 days old is not",
		skd.some((l: string) => /^Restore test of vm-beta skipped .*: XO lists no backup of it; it is tried again next week\.$/.test(l)) && !skd.some((l: string) => /vm-gamma skipped/.test(l)), j(skd));
	const nn = buildDigest("daily", FROM, TO, sources({ restores: RF({ next: { vm: null, due_at: null, state: "none", plan: null, plan_status: null } }) as any }));
	check("restores: no VM to prove is a filler line (no marker)", texts(nn.sections.coming_up).includes("Next restore test: none can be proven now.") && isFiller("Next restore test: none can be proven now."), j(texts(nn.sections.coming_up)));
	// Fix round 1, ruling L: restore tests switched off in the broker: a fixed line, never a next test that will not run.
	const offD = buildDigest("daily", FROM, TO, sources({ restores: RF({ off: true, next: { vm: null, due_at: null, state: "off", plan: null, plan_status: null } }) as any }));
	check("L: restore tests switched off: coming up says so in fixed words and names no next test", texts(offD.sections.coming_up).includes("Restore tests are switched off (RESTORE_OFF).") && !texts(offD.sections.coming_up).some((l) => /Next restore test/.test(l)), j(texts(offD.sections.coming_up)));
	const odd = buildDigest("daily", FROM, TO, sources({ restores: RF({ next: { vm: "vm\u001b[2J<b>x", due_at: "2026-12-16T11:00:00.000Z", state: "scheduled", plan: null, plan_status: null } }) as any }));
	check("restores: a VM label's control characters never reach a line", !/\u001b/.test(JSON.stringify(odd.sections.coming_up)), j(texts(odd.sections.coming_up)));
}

// Roadmap 2.2 (host_bios, Task 5): handled = an experiment's result with the broker's verdict (verbatim, built in code from
// fixed words); waiting = the card (with its setting and value); coming up = a held experiment (and not again in waiting).
{
	const exp = (o: Record<string, unknown> = {}) => ({ plan: "p-bios000001", setting: "ThermalConfig", from: "IncreasedCooling", to: "OptimalCooling", ended: "2026-12-11T15:00:00.000Z", outcome: "backed_out", reason: "ctrl", verdict: "quieter but hotter (ctrl): backed out", ...o });
	const bios = { experiments: [exp(), exp({ plan: "p-bios000002", to: "MaxCooling", outcome: "ok", reason: null, verdict: "louder and within limits", ended: "2026-12-11T18:00:00.000Z" }),
		exp({ plan: "p-bios000003", ended: "2026-12-10T08:00:00.000Z" }), exp({ plan: "p-bios000004", ended: "2026-12-11T20:00:00.000Z", verdict: null, outcome: "failed", reason: null })] };
	const h = handledWithoutYou(sources({ bios } as any), FROM, TO);
	check("bios handled: the experiments that ended in the window, oldest first (one before the window left out)", j((h as any).bios_results?.map((r: any) => r.plan)) === j(["p-bios000001", "p-bios000002", "p-bios000004"]), j((h as any).bios_results));
	const d = buildDigest("daily", FROM, TO, sources({ bios, reports: [], plans: { items: [] }, autopilot: { items: [] }, guard: { items: [] } } as any));
	const t = texts((d.sections as any).handled);
	check("bios handled: one line per experiment with its outcome and the broker's verdict verbatim",
		t.includes("BIOS experiment ThermalConfig IncreasedCooling -> OptimalCooling (plan p-bios000001): backed out (ctrl); verdict: quieter but hotter (ctrl): backed out.")
		&& t.includes("BIOS experiment ThermalConfig IncreasedCooling -> MaxCooling (plan p-bios000002): kept; verdict: louder and within limits.")
		&& t.includes("BIOS experiment ThermalConfig IncreasedCooling -> OptimalCooling (plan p-bios000004): failed; verdict not recorded."), j(t));
	check("bios handled: an experiment line is never followed by 'Nothing handled on its own'", !t.includes("Nothing handled on its own in the period."), j(t));
	const tu = texts((buildDigest("daily", FROM, TO, sources({ bios: { unreadable: "the broker answered HTTP 404" } } as any)).sections as any).handled);
	check("bios handled: an unreadable BIOS source says so in one line", tu.includes("BIOS experiments unknown: the broker answered HTTP 404."), j(tu));
	const tn = texts((buildDigest("daily", FROM, TO, sources()).sections as any).handled);
	check("bios handled: no BIOS source (older wiring) says nothing about BIOS", !tn.some((l: string) => /BIOS/.test(l)), j(tn));
	// The card and the hold.
	const dw = buildDigest("daily", FROM, TO, sources({ waiting: { plans: [{ id: "p-bioscard01", verb: "host_bios", bios: { setting: "ThermalConfig", value: "OptimalCooling" } }] },
		heldPlans: [{ id: "p-bioshold01", verb: "host_bios", held_until: "2026-12-12T09:00:00Z", bios: { setting: "ThermalConfig", value: "MaxCooling" } }, { id: "p-mainhold01", verb: "host_maintenance", held_until: "2026-12-12T09:00:00Z" }] } as any));
	const wt = texts(dw.sections.waiting), up = texts(dw.sections.coming_up);
	check("bios waiting: the card names the setting and value and waits for the Touch ID", wt.includes("Plan p-bioscard01 (host_bios, ThermalConfig -> OptimalCooling) waits for your Touch ID"), j(wt));
	check("bios coming up: a held experiment is listed with its start, and not again in waiting (another held plan stays in waiting)",
		up.includes("BIOS experiment ThermalConfig -> MaxCooling (plan p-bioshold01) is held; the broker starts it 12 Dec 09:00 after checking every gate again.")
		&& !wt.some((l: string) => /p-bioshold01/.test(l)) && wt.some((l: string) => /p-mainhold01/.test(l)), j([wt, up]));
}

console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
