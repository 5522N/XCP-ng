// digest-extra.ts: the digest's ambitions (roadmap 2.4 + 2.8, Task 6b; spec docs/superpowers/specs/2026-12-12-digest-capacity-design.md,
// "Ambitions" 1-7). PURE, like digest.ts: facts in, sections out; no clock (the window's end stands in for "today"), no I/O, no
// model. Importing it starts nothing. digest.ts calls these to add its later sections; digest-wire.ts calls markLines() and the
// console, MCP and CLI read the result through digest-view.ts.
//
//   unusualSection    ambition 1: the broker's top departures (/v1/capacity `unusual`, robust z against the same hour of day)
//                     as lines, plus a checked list for the console's sparklines; an empty list says WHY it is empty (nothing
//                     unusual, not enough history yet, no complete hour), so "nothing unusual" is never claimed from no data
//   runwaySection     ambition 2: storage fill dates, room for more VMs of the median size, thermal margin and its change
//   handledWithoutYou ambition 3: what the system did on its own in the window, counted from records, and what needed the owner
//   trendsOf          ambition 4 (weekly only): 12 weeks of incidents, mean time to close, known-pattern share, per-VM unplanned
//                     downtime; weeks before the first record are null ("-"), never 0
//   decisionsSection  ambition 5: the owner's dated decisions (decisions.json, written only through cli.ts decision): overdue
//                     first, then those due within DECISIONS_AHEAD_DAYS
//   markLines         ambition 6: each line marked new / open / resolved against the previous digest of the same kind
//   startHere         ambition 7: the session's three-item "start here" list (kind since), chosen in a fixed order
//
// Text safety (AGENTS.md rule 4): no guest text anywhere. Labels come from the broker (its VM names and fixed series words),
// decisions are the owner's own text; every interpolated string still goes through clean() (control and format characters to
// spaces, cut), and no report cause line is ever read here. The year-ago weekly comparison is out of scope (no year of data).
import type { BiosDigestRun, Digest, DigestSources, Section } from "./digest.ts";
import { resolvedBy } from "./reports-insight.ts";
import type { Report } from "./reports.ts";
// Roadmap 2.7 (restore proofs, Task 4): the figures behind the restore lines (pure, imports nothing at run time but itself).
import { policyProofs, rtoDepartures, wholeHostEstimate, type RestoresFacts } from "./restores-view.ts";

// ------------------------------------------------------------------------------------------------ shared text helpers
// (digest.ts imports these too, so the two modules format alike and only one copy exists.)

export const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
export const str = (x: unknown): x is string => typeof x === "string";
export const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
/** Text for a line: control and format characters to spaces, whitespace collapsed, cut (guest text can reach a reason). */
export const clean = (x: unknown, max = 80): string => String(x ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
/** A number without a trailing ".0" and at most one decimal. */
export const fmt = (n: number): string => String(Math.round(n * 10) / 10);
/** Local date and time, 24-hour ("11 Dec 14:10"). A new formatter per call: the zone may be set after module load. */
export function when(t: number): string {
	if (!Number.isFinite(t)) return "an unknown time";
	return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t)).replace(/,/g, "");
}
/** A date-only ISO string as "Wed 16 Dec" (UTC, so the date never shifts with the zone); `year` adds the year. */
export function dayOf(iso: string, year = false): string {
	const t = Date.parse(iso);
	return Number.isFinite(t) ? new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" }).format(new Date(t)).replace(/,/g, "") : clean(iso);
}
/** The local calendar date (YYYY-MM-DD) of an instant, in the process's zone (the container's TZ). */
export function localDate(t: number): string {
	return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
}
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const ms = (s: unknown): number => (str(s) ? Date.parse(s) : NaN);
const inWindow = (t: number, from: number, to: number) => Number.isFinite(t) && t >= from && t < to;
/** The reason a source is unusable, or null: `{ unreadable }` names its own reason; anything not of `shape` is malformed. */
function problem(x: unknown, shape: "array" | "object"): string | null {
	if (isObj(x) && str(x.unreadable)) return clean(x.unreadable) || "no reason given";
	if (shape === "array" ? !Array.isArray(x) : !isObj(x)) return "the answer was malformed";
	return null;
}

// ------------------------------------------------------------------------------------------------ lines and markers

/** A line marked against the previous digest of the same kind (ambition 6). */
export type Mark = "new" | "open" | "resolved";
export type MarkedLine = { text: string; mark: Mark; key?: string };
/** `{ text, key }`: a line with its own identity across digests (an unusual departure: series and direction), unmarked yet. */
export type KeyedLine = { text: string; key: string };
export type Line = string | MarkedLine | KeyedLine;
/** A line's text, whether plain (Task 3) or marked. */
export const lineText = (l: unknown): string => (str(l) ? l : isObj(l) && str(l.text) ? l.text : "");
/** Whether a line was carried over from the previous digest as resolved (not a fact of this window). */
export const isResolved = (l: unknown): boolean => isObj(l) && l.mark === "resolved";

/**
 * "Filler" lines state that there is nothing (or nothing readable) rather than an item: "No incidents in the period.",
 * "Nothing waiting for you.", "Backups fine: ...", "Could not read ...", "and 3 more ...". They carry no marker and are never
 * carried forward as resolved: "No incidents" resolved when an incident arrives would read as nonsense. Each pattern is the
 * exact opening of a sentence digest.ts or this module writes, so a FINDING that happens to start with "No" ("No room for
 * another VM ...") is never taken for one.
 */
const FILLER = new RegExp(`^(?:${[
	"No incidents in the period\\.", "No changes in the period\\.", "Nothing waiting for you\\.", "No outages recorded for \\d+ guests?[,.]", "No guest availability recorded",
	"Backups fine: ", "\\d+ other jobs? fine\\.", "No backup jobs reported\\.", "Could not read ", "Capacity unavailable", "Temperature: no readings", "Storage(?: forecast)?: no repositories reported",
	"Nothing due in the next ", "Nothing unusual", "Not enough history to judge", "No complete hour in the window", "Unusual departures not reported", "Runway figures not reported",
	"Nothing handled on its own", "Nothing needed you\\.", "No decisions due in the next", "No unplanned downtime in", "and \\d+ more ",
	"Next restore test: none can be proven now\\.",
].join("|")})`);
export const isFiller = (t: string): boolean => FILLER.test(t);
/**
 * Sections whose lines are STANDING items (an open incident, a plan waiting, a failed job, a due item, a departure, a
 * decision): each is marked new / open, and a line that was there last time and is gone now is "resolved". Ruling N (fix
 * round 1): the sections that DESCRIBE THE PERIOD (changes and handled: events of their own window; capacity, runway and
 * trends: figures restated each time) carry no marker at all: "new" on yesterday's changes says nothing, and a struck-through
 * stale figure beside its new value would only mislead.
 */
const STANDING = new Set(["incidents", "waiting", "guests", "backups", "coming_up", "unusual", "decisions"]);
const WORD_DATE = /\b(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/g;
/**
 * A line's identity across digests. A line ending in "[id]" (an incident's report id, a decision's id) is that id, so an
 * incident that was still open and is now closed stays ONE line (open), not a resolved line plus a new one. Otherwise the
 * text with every FIGURE and date word blanked: "Backup job X failed (last result 11 Dec 01:00)" is the same item as
 * "... (last result 12 Dec 01:00)". A figure is a token without a letter (12, 01:00, -3.4); a token WITH a letter is an
 * identifier and is kept whole, digits and all, so plan p-abc12345 and p-abc67890, or sbx-01 and sbx-02, stay two items.
 */
function lineKey(section: string, line: unknown): string {
	// A line that carries its own key (an unusual departure: series and direction, review Important 1) is that key, so the
	// same departure whose wording changes ("since at least …" once the broker's look-back cuts the run) stays one item.
	if (isObj(line) && str(line.key) && line.key) return `${section}|key:${line.key}`;
	const text = lineText(line);
	const id = /\[([A-Za-z0-9._-]{1,64})\]$/.exec(text);
	return `${section}|${id ? `id:${id[1]}` : text.toLowerCase().replace(WORD_DATE, "~").replace(/[a-z0-9._:+-]+/g, (t) => (/[a-z]/.test(t) ? t : "#"))}`;
}

/**
 * Ambition 6. Each non-filler line of `cur` is marked "open" when the previous digest of the same kind had it (by lineKey)
 * and "new" otherwise; in STANDING sections, each previous item that is gone is appended once as "resolved". A line the
 * previous digest itself carried as resolved is left out of both the match and the carry-over, so a resolved item shows
 * once, then drops (and comes back as "new" if it returns). With no previous digest every item is new. `prev` may hold
 * plain string lines (a digest stored before markers). Pure: returns a new digest, never changes its inputs.
 */
export function markLines(cur: Digest, prev: Digest | null): Digest {
	const ps = isObj(prev) && isObj(prev.sections) ? prev.sections as Record<string, unknown> : {};
	const sections: Record<string, Section> = {};
	for (const [k, sec] of Object.entries(cur.sections as Record<string, Section | undefined>)) {
		// Kept as they are: a section without a lines list (review minor 5: never dropped) and, by Ruling N, every section that
		// describes the period rather than listing standing items.
		if (!isObj(sec) || !Array.isArray(sec.lines) || !STANDING.has(k)) { sections[k] = sec as Section; continue; }
		const pl = isObj(ps[k]) && Array.isArray((ps[k] as Section).lines) ? ((ps[k] as Section).lines as unknown[]).filter((l) => !isResolved(l) && lineText(l) && !isFiller(lineText(l))) : [];
		const before = new Set(pl.map((l) => lineKey(k, l)));
		const lines: Line[] = (sec.lines as unknown[]).map((l) => {
			const t = lineText(l);
			if (!t || isFiller(t)) return t;
			const key = isObj(l) && str(l.key) ? { key: l.key } : {};
			return { text: t, mark: prev && before.has(lineKey(k, l)) ? "open" : "new", ...key } as MarkedLine;
		});
		if (prev) {
			const now = new Set((sec.lines as unknown[]).map((l) => lineKey(k, l)));
			const seen = new Set<string>();
			for (const l of pl) { const key = lineKey(k, l); if (!now.has(key) && !seen.has(key)) { seen.add(key); lines.push({ text: lineText(l), mark: "resolved", ...(isObj(l) && str(l.key) ? { key: l.key } : {}) }); } }
		}
		sections[k] = { ...sec, lines: lines as string[] };
	}
	return { ...cur, sections: sections as Digest["sections"] };
}

// ------------------------------------------------------------------------------------------------ ambition 1: unusual

/** One departure as the broker gives it (broker/anomaly.ts), checked: `since` epoch ms, `hours` the run's length (at least,
 *  when since_clamped: the run started before the broker's look-back). */
export type Unusual = { series: string; label: string; z: number; since: number; direction: "up" | "down"; hours: number; since_clamped?: true };
/** A metrics series name as the console's metrics view accepts it (ui.ts METRIC_SERIES, one name). */
const SERIES_RE = /^[a-z0-9._-]{1,80}$/;
/** The broker's top-3 cap (anomaly.ts TOP); a longer list is cut here too. */
const UNUSUAL_MAX = 3;

/** The checked departures of a capacity answer: a finite z and since, a known direction; label cleaned. */
export function unusualList(cap: unknown): Unusual[] {
	if (!isObj(cap) || !Array.isArray(cap.unusual)) return [];
	return cap.unusual.filter((u): u is Record<string, unknown> => isObj(u) && isNum(u.z) && isNum(u.since) && (u.direction === "up" || u.direction === "down"))
		.slice(0, UNUSUAL_MAX).map((u) => ({
			series: str(u.series) && SERIES_RE.test(u.series) ? u.series : "", label: clean(u.label, 64) || "a series", z: u.z as number, since: u.since as number,
			direction: u.direction as "up" | "down", hours: isNum(u.hours) ? Math.max(0, Math.round(u.hours)) : 0, ...(u.since_clamped === true ? { since_clamped: true as const } : {}),
		}));
}

/**
 * Ambition 1's section. `cap` is the capacity source: the broker's answer with `unusual` and the wiring's `unusual_status`
 * (digest-wire.ts reads the broker's note into a fixed state: judged with a count, history, nohour; never the note's text).
 * The console's list holds only entries whose series name is of the metrics view's shape (a sparkline asks for it by name).
 */
export function unusualSection(cap: unknown, restores?: unknown): { section: Section; list: Unusual[] } {
	const base = capacityUnusual(cap);
	// Roadmap 2.7, ambition 4: a VM whose latest restore took over twice its own median joins the departures (after them, keyed
	// so markLines follows it; never in `list`, which holds metrics series for the console's sparklines). It replaces the
	// "Nothing unusual (...)" filler, which speaks of the metrics series only and would contradict it; a "could not read" or
	// "not enough history" line about the metrics stays.
	const extra = restoreUnusualLines(restores);
	if (!extra.length) return base;
	const kept = (base.section.lines as unknown[]).filter((l) => !/^Nothing unusual/.test(lineText(l))) as Line[];
	return { section: { ...base.section, lines: [...kept, ...extra] as string[] }, list: base.list };
}

/** The restore departures as keyed lines ("restore-rto:<uuid>"); none when the source is absent, unreadable or quiet. */
function restoreUnusualLines(restores: unknown): KeyedLine[] {
	if (!isRestores(restores)) return [];
	return rtoDepartures(restores).map((x) => ({ text: `Restore test of ${clean(x.vm, 64)} took ${mins(x.rto_s)} min, over twice its usual ${mins(x.median_s)} min (median of ${plural(x.earlier, "earlier run")}).`,
		key: `restore-rto:${x.uuid}` }));
}
/** A readable restores source (restores-view.ts RestoresFacts as digest-wire.ts maps it): not `{ unreadable }`, lists present. */
export const isRestores = (x: unknown): x is RestoresFacts => isObj(x) && !str(x.unreadable) && Array.isArray(x.vms) && Array.isArray(x.leftovers) && isObj(x.next);
/** Seconds as whole minutes (at least 1). */
const mins = (s: number) => Math.max(1, Math.round(s / 60));

/** Ambition 1 for the metrics series alone (the broker's capacity answer). */
function capacityUnusual(cap: unknown): { section: Section; list: Unusual[] } {
	const bad = problem(cap, "object");
	if (bad) return { section: { lines: [`Could not read unusual departures: ${bad}.`] }, list: [] };
	const c = cap as Record<string, unknown>;
	if (!Array.isArray(c.unusual)) return { section: { lines: ["Unusual departures not reported by the broker."] }, list: [] };
	const list = unusualList(c);
	if (list.length) {
		// Each line carries its identity (series, else label, and direction) for markLines: the wording moves with z, since and
		// the clamp, the departure does not (review Important 1).
		return { section: { lines: list.map((u) => ({ text: `${u.label}: ${u.direction === "up" ? "high" : "low"}, z ${fmt(u.z)}, since ${u.since_clamped ? "at least " : ""}${when(u.since)} (${u.hours} h${u.since_clamped ? " or more" : ""})`,
			key: `${u.series || u.label}:${u.direction}` })) },
			list: list.filter((u) => u.series) };
	}
	const st = isObj(c.unusual_status) ? c.unusual_status : {};
	if (st.state === "history") return { section: { lines: ["Not enough history to judge yet: a week of readings for each hour is needed."] }, list: [] };
	if (st.state === "nohour") return { section: { lines: ["No complete hour in the window to judge."] }, list: [] };
	if (st.state === "judged" && isNum(st.judged)) return { section: { lines: [`Nothing unusual (${plural(st.judged, "series", "series")} judged against their usual level for the hour).`] }, list: [] };
	return { section: { lines: ["Nothing unusual reported."] }, list: [] };
}

// ------------------------------------------------------------------------------------------------ ambition 2: runway

/** Thermal sensors by their metrics series (broker metrics-wire.ts HW_SENSORS / capacity.ts thermalMargin's choice). */
const SENSOR_WORDS: Record<string, string> = { "hw.inlet": "inlet", "hw.cpu1": "CPU 1", "hw.cpu2": "CPU 2", "hw.ctrl.slot": "the controller's slot sensor", "hw.ctrl": "the storage controller" };

/** Ambition 2's section: storage fill dates, room for more VMs of the median size, the thermal margin and its 4-week change. */
export function runwaySection(cap: unknown, restores?: unknown): Section {
	const base = capacityRunway(cap);
	const est = restoreRunwayLine(restores);
	return est ? { ...base, lines: [...(base.lines as string[]), est] } : base;
}

/**
 * Roadmap 2.7, ambition 2: the whole-host restore estimate ("all long-lived VMs back in about N minutes from local backups"),
 * only with at least one measured run. Each VM's latest measured restore (import at its own throughput, plus boot), one after
 * another; when not every long-lived VM has one, the line says how many were measured and claims nothing for the others
 * (no extrapolation: the broker sends no sizes for VMs never restored). Independent of the capacity figures.
 */
function restoreRunwayLine(restores: unknown): string | null {
	if (!isRestores(restores)) return null;
	const e = wholeHostEstimate(restores);
	if (!e) return null;
	const tp = e.throughput !== null ? `, median import ${fmt(e.throughput)} GiB/min` : "";
	return e.measured >= e.total
		? `All long-lived VMs back in about ${e.minutes} minutes from local backups (restored one after another, from each VM's latest measured restore test${tp}).`
		: `Long-lived VMs measured so far (${e.measured} of ${e.total}) back in about ${e.minutes} minutes from local backups, one after another${tp}; the others have no measured restore yet.`;
}

/** Ambition 2 for the broker's capacity figures alone. */
function capacityRunway(cap: unknown): Section {
	const bad = problem(cap, "object");
	if (bad) return { lines: [`Could not read the runway figures: ${bad}.`] };
	const r = (cap as Record<string, unknown>).runway;
	if (!isObj(r)) return { lines: ["Runway figures not reported by the broker."] };
	const lines: string[] = [];
	for (const s of (Array.isArray(r.storage) ? r.storage : []).filter(isObj).slice(0, 12)) {
		const name = clean(s.name, 40) || "a repository";
		lines.push(str(s.full_on) && /^\d{4}-\d{2}-\d{2}$/.test(s.full_on) ? `Storage ${name}: full around ${dayOf(s.full_on, true)} at this period's rate.` : `Storage ${name}: no fill date (${clean(s.why, 60) || "no forecast"}).`);
	}
	const v = isObj(r.vm_slots) ? r.vm_slots : {};
	const size = isNum(v.size_gib) && isNum(v.vcpus) ? ` (${fmt(v.size_gib)} GiB, ${plural(v.vcpus, "vCPU")})` : "";
	const bound = v.bound === "ram" ? "RAM-bound" : v.bound === "vcpu" ? "vCPU-bound" : "";
	if (isNum(v.n)) lines.push(v.n > 0 ? `Room for ${v.n} more ${v.n === 1 ? "VM" : "VMs"} of the median size${size}${bound ? `, ${bound}` : ""}.` : `No room for another VM of the median size${size}${bound ? `, ${bound}` : ""}.`);
	else lines.push(`VM room unknown: ${clean(v.why, 80) || "no figures"}.`);
	const t = isObj(r.thermal_margin) ? r.thermal_margin : {};
	if (isNum(t.margin_c)) {
		const sensor = str(t.sensor) ? (SENSOR_WORDS[t.sensor] ?? clean(t.sensor, 30)) : "a sensor";
		const detail = isNum(t.p95_c) && isNum(t.critical_c) ? `${sensor} at ${fmt(t.p95_c)} C (95th percentile) against a limit of ${fmt(t.critical_c)} C` : sensor;
		const change = isNum(t.change_4w) ? (t.change_4w === 0 ? "the same as over the previous 4 weeks" : `${fmt(Math.abs(t.change_4w))} C ${t.change_4w < 0 ? "less" : "more"} than over the previous 4 weeks`) : "no earlier data to compare";
		lines.push(`Thermal margin ${fmt(t.margin_c)} C: ${detail}; ${change}.`);
	} else lines.push(`Thermal margin unknown: ${clean(t.why, 80) || "no figures"}.`);
	return { lines };
}

// ------------------------------------------------------------------------------------------------ ambition 3: handled without you

/** The counts (each null when its source could not be read: a quiet period is never claimed from missing data). */
export type Handled = { autopilot_fixes: number | null; containments: number | null; reports_closed_unattended: number | null; triage_runs: number | null; retries: number | null; needed_you: number | null;
	/** Roadmap 2.7: restore tests passed under the policy switch (RESTORE_POLICY=auto) in the window; absent when the digest has no
	 *  readable restores source (an unreadable one already has its ONE line in coming up, so it is not listed as unknown here). */
	restore_proofs?: number;
	/** Roadmap 2.2 (host_bios): the experiments that ENDED in the window, oldest first (each with the broker's verdict, verbatim);
	 *  absent without a BIOS source; `bios_unreadable` (the source's fixed reason) when it could not be read. */
	bios_results?: BiosDigestRun[]; bios_unreadable?: string };
/** Autopilot runbooks that FIX something (start a halted VM, reboot a silent one, restart a failed unit) and those that
 *  RETRY (re-run a failed backup, retry a failed patch); the snapshot clean-up is housekeeping, neither. The plan verb is
 *  the runbook with an "rb_" prefix (broker autopilot.ts run(): "rb_start" ...); the autopilot's own entries use the bare name. */
const FIX_RB = new Set(["start", "reboot", "service"]), RETRY_RB = new Set(["backup", "patch"]);
const rbOf = (verb: unknown) => (str(verb) ? verb.replace(/^rb_/, "") : "");

/**
 * Ambition 3: what the system did on its own in [from, to), counted from records.
 *   autopilot_fixes / retries: finished autopilot plans (plans approved by "autopilot", status done) plus the autopilot's own
 *     entries (digest-wire.ts keeps only those whose plan is NOT in the plans list, so nothing counts twice; a "(failed)" entry
 *     is not a fix). Both sources must be readable.
 *   containments: the guard's containments in the window.
 *   reports_closed_unattended: reports (not maintenance) closed in the window that never reached needs-you and that, by their
 *     facts, ended by themselves or by the autopilot (reports-insight.ts resolvedBy; "unknown" never counts as unattended).
 *   triage_runs: triage runs of the reports OPENED in the window. The report keeps a run count, not run times, so a run on an
 *     older report is not counted and a run after the window's end on a report opened in it is (labelled so in the line).
 *   needed_you: plans the owner approved (Touch ID) in the window, plus reports that reached needs-you (24 h open) in it.
 */
export function handledWithoutYou(src: DigestSources, from: number, to: number): Handled {
	const plans = problem(src?.plans, "object") || !Array.isArray((src.plans as { items?: unknown }).items) ? null : ((src.plans as { items: unknown[] }).items.filter(isObj));
	const auto = problem(src?.autopilot, "object") || !Array.isArray((src.autopilot as { items?: unknown }).items) ? null : ((src.autopilot as { items: unknown[] }).items.filter(isObj));
	const guard = problem(src?.guard, "object") || !Array.isArray((src.guard as { items?: unknown }).items) ? null : ((src.guard as { items: unknown[] }).items.filter(isObj));
	const reports = problem(src?.reports, "array") ? null : (src.reports as Report[]).filter(isObj);
	const ranBy = (set: Set<string>) => plans && auto ? plans.filter((p) => p.approver === "autopilot" && p.status === "done" && set.has(rbOf(p.verb)) && inWindow(ms(p.at), from, to)).length
		+ auto.filter((a) => str(a.runbook) && set.has(a.runbook) && inWindow(ms(a.at), from, to)).length : null;
	return {
		autopilot_fixes: ranBy(FIX_RB),
		containments: guard ? guard.filter((g) => inWindow(ms(g.at), from, to)).length : null,
		reports_closed_unattended: reports ? reports.filter((r) => r.kind !== "maintenance" && isNum(r.closed) && inWindow(r.closed, from, to) && !isNum(r.pushed?.stillOpen)
			&& (() => { const b = resolvedBy(r); return b === "itself" || b === "autopilot"; })()).length : null,
		triage_runs: reports ? reports.filter((r) => isNum(r.opened) && inWindow(r.opened, from, to)).reduce((a, r) => a + (isNum(r.triage?.runs) ? r.triage.runs : 0), 0) : null,
		retries: ranBy(RETRY_RB),
		needed_you: plans && reports ? plans.filter((p) => p.approver === "owner" && inWindow(ms(p.at), from, to)).length + reports.filter((r) => isNum(r.pushed?.stillOpen) && inWindow(r.pushed.stillOpen as number, from, to)).length : null,
		...(isRestores(src?.restores) ? { restore_proofs: policyProofs(src.restores, from, to) } : {}),
		...biosHandled(src?.bios, from, to),
	};
}
/** Roadmap 2.2: the BIOS part of handled: the experiments that ended in [from, to), oldest first; or the unreadable reason. */
function biosHandled(b: unknown, from: number, to: number): Pick<Handled, "bios_results" | "bios_unreadable"> {
	if (b === undefined) return {};
	if (isObj(b) && str(b.unreadable)) return { bios_unreadable: clean(b.unreadable, 120) || "no reason given" };
	if (!isObj(b) || !Array.isArray(b.experiments)) return { bios_unreadable: "the answer was malformed" };
	const rows = (b.experiments as BiosDigestRun[]).filter((r) => isObj(r) && str(r.plan) && inWindow(ms(r.ended), from, to)).sort((x, y) => ms(x.ended) - ms(y.ended));
	return { bios_results: rows };
}

/** Ambition 3's section: one line per kind of work done, one for what needed the owner; "unknown" for an unreadable count. */
export function handledSection(h: Handled): Section {
	const n = (x: number | null) => (x === null ? "an unknown number of" : String(x));
	const lines: string[] = [];
	if (h.autopilot_fixes) lines.push(`Autopilot fixed ${h.autopilot_fixes} ${h.autopilot_fixes === 1 ? "thing" : "things"} on its own (VM starts, reboots, service restarts).`);
	if (h.retries) lines.push(`Retried ${plural(h.retries, "failed job")} on its own (backup re-runs, patch retries).`);
	if (h.containments) lines.push(`Guard contained ${plural(h.containments, "VM")}.`);
	if (h.reports_closed_unattended) lines.push(`${h.reports_closed_unattended} incident ${h.reports_closed_unattended === 1 ? "report" : "reports"} closed with no action from you.`);
	if (h.triage_runs) lines.push(`Triage ran ${plural(h.triage_runs, "time")} on reports opened in the period.`);
	if (h.restore_proofs) lines.push(h.restore_proofs === 1 ? "Proved 1 restore by policy (a restore test the rotation ran without your Touch ID)." : `Proved ${h.restore_proofs} restores by policy (restore tests the rotation ran without your Touch ID).`);
	// Roadmap 2.2 (controller's ruling): handled = an experiment's result with its verdict. Facts in fixed words, built here;
	// the verdict is the broker's own (bios.ts verdictOf, fixed words), passed on verbatim, never reworded.
	for (const r of h.bios_results ?? []) {
		const out = r.outcome === "ok" ? "kept" : r.outcome === "backed_out" ? `backed out${r.reason ? ` (${clean(r.reason, 20)})` : ""}` : `failed${r.reason ? ` (${clean(r.reason, 20)})` : ""}`;
		lines.push(`BIOS experiment ${clean(r.setting, 40)} ${clean(r.from ?? "?", 40)} -> ${clean(r.to, 40)} (plan ${clean(r.plan, 44)}): ${out}; ${r.verdict ? `verdict: ${clean(r.verdict, 120)}` : "verdict not recorded"}.`);
	}
	if (h.bios_unreadable) lines.push(`BIOS experiments unknown: ${h.bios_unreadable}.`);
	const unknown = (["autopilot_fixes", "retries", "containments", "reports_closed_unattended", "triage_runs"] as const).filter((k) => h[k] === null);
	if (unknown.length) lines.push(`Some counts unknown (${unknown.map((k) => ({ autopilot_fixes: "autopilot fixes", retries: "retries", containments: "containments", reports_closed_unattended: "reports closed", triage_runs: "triage runs" })[k]).join(", ")}): a record could not be read.`);
	else if (!lines.length) lines.push("Nothing handled on its own in the period.");
	lines.push(h.needed_you === null ? `What needed you is unknown: a record could not be read.` : h.needed_you === 0 ? "Nothing needed you." : `${n(h.needed_you)} ${h.needed_you === 1 ? "thing" : "things"} needed you (plans you approved, reports open over 24 hours).`);
	return { lines };
}

// ------------------------------------------------------------------------------------------------ ambition 4: trends (weekly)

/** The wiring's 12-week read: the week windows (oldest first, local Monday 09:00 bounds), the outages over them (vm, class,
 *  epoch-ms start and end; end null while open) and `truncated` when the broker's outage list hit its cap. */
export type TrendsSource = { weeks: { from: number; to: number }[]; outages: { vm: string; class: string; start: number; end: number | null }[]; truncated?: boolean };
export type TrendsData = { weeks: { from: number; to: number; incidents: number | null; mttc_min: number | null; known_pct: number | null }[]; vms: { vm: string; minutes: (number | null)[] }[] };
const TREND_VMS_MAX = 6;
const knownPattern = (r: Report) => isObj(r.insight) && isObj((r.insight as Record<string, unknown>).memory) && ((r.insight as { memory: { knownPattern?: unknown } }).memory.knownPattern === true);
const series = (xs: (number | null)[]) => xs.map((x) => (x === null ? "-" : fmt(x))).join(", ");

/**
 * Ambition 4: per week, the incident reports opened, their mean time to close (reports closed that week, minutes), the share
 * of reports opened that week that were a known pattern (%), and per VM the minutes of unplanned or unexplained downtime
 * (planned downtime is the owner's own). Where the records begin: the earliest report opened or outage started (the reports
 * keep 90 days, the outages start with the availability store); a week that ends before then is null for every series ("-"),
 * never 0, because no record does not mean no incident. Limit: a quiet host with no report and no outage at all has no first
 * record, so every week reads "-" until the first one.
 */
export function trendsOf(src: DigestSources, to: number): { section: Section; data: TrendsData | null } {
	const tb = problem((src as { trends?: unknown })?.trends, "object");
	const t = tb ? null : ((src as { trends: TrendsSource }).trends);
	if (t && (!Array.isArray(t.weeks) || !Array.isArray(t.outages))) return { section: { lines: ["Could not read the 12-week history: the answer was malformed."] }, data: null };
	if (!t) return { section: { lines: [`Could not read the 12-week history: ${tb}.`] }, data: null };
	const weeks = t.weeks.filter((w) => isObj(w) && isNum(w.from) && isNum(w.to));
	const rb = problem(src.reports, "array");
	const reports = rb ? null : (src.reports as Report[]).filter((r) => isObj(r) && isNum(r.opened));
	const outs = t.outages.filter((o) => isObj(o) && str(o.vm) && isNum(o.start));
	const firsts = [...(reports ?? []).map((r) => r.opened), ...outs.map((o) => o.start)];
	const first = firsts.length ? Math.min(...firsts) : null;
	const known = (w: { to: number }) => first !== null && w.to > first;
	const rows = weeks.map((w) => {
		if (!reports || !known(w)) return { from: w.from, to: w.to, incidents: null, mttc_min: null, known_pct: null };
		const opened = reports.filter((r) => inWindow(r.opened, w.from, w.to));
		const closed = reports.filter((r) => isNum(r.closed) && inWindow(r.closed, w.from, w.to));
		return { from: w.from, to: w.to, incidents: opened.length,
			mttc_min: closed.length ? Math.round(closed.reduce((a, r) => a + ((r.closed as number) - r.opened), 0) / closed.length / 60_000) : null,
			known_pct: opened.length ? Math.round((100 * opened.filter(knownPattern).length) / opened.length) : null };
	});
	const byVm = new Map<string, (number | null)[]>();
	for (const o of outs) {
		if (o.class !== "unplanned" && o.class !== "unexplained") continue;
		const vm = clean(o.vm, 63);
		const row = byVm.get(vm) ?? weeks.map((w) => (known(w) ? 0 : null));
		weeks.forEach((w, i) => {
			const s = Math.max(o.start, w.from), e = Math.min(isNum(o.end) ? o.end : to, w.to);
			if (e > s && row[i] !== null) row[i] = (row[i] as number) + Math.round((e - s) / 60_000);
		});
		byVm.set(vm, row);
	}
	const total = (xs: (number | null)[]) => xs.reduce<number>((a, x) => a + (x ?? 0), 0);
	const vms = [...byVm].map(([vm, minutes]) => ({ vm, minutes })).filter((v) => total(v.minutes) > 0).sort((a, b) => total(b.minutes) - total(a.minutes)).slice(0, TREND_VMS_MAX);
	const n = weeks.length;
	const lines = [
		...(rb ? [`Could not read incident reports: ${rb}.`] : [
			`Incidents a week (${n} weeks, oldest first): ${series(rows.map((r) => r.incidents))}.`,
			`Mean time to close, minutes: ${series(rows.map((r) => r.mttc_min))}.`,
			`Known-pattern share, %: ${series(rows.map((r) => r.known_pct))}.`]),
		vms.length ? `Unplanned downtime over ${n} weeks: ${vms.map((v) => `${v.vm} ${fmt(total(v.minutes))} min`).join(", ")}.` : `No unplanned downtime in ${n} weeks.`,
	];
	return { section: { lines, ...(t.truncated ? { note: "the broker's outage list was cut at its limit: older weeks may be short" } : {}) }, data: { weeks: rows, vms } };
}

// ------------------------------------------------------------------------------------------------ ambition 5: decisions

/** One owner decision (decisions.json). `due` is an ISO date; `done` (ISO time) once marked done. */
export type Decision = { id: string; due: string; text: string; added?: string; done?: string };
/** The first entry, written when decisions.json does not exist yet (spec: "the hardware act-mode review around 2026-12-15"). */
export const DECISION_SEED: Decision = { id: "d-hwactmode", due: "2026-12-15", text: "Hardware act-mode review" };
export const DECISION_ID_RE = /^d-[a-z0-9]{4,16}$/;
export const DECISION_TEXT_MAX = 160;
/** Due within this many days of the window's end are listed (spec: "due within 7 days and overdue ones first"). */
export const DECISIONS_AHEAD_DAYS = 7;

/** A real calendar date in strict ISO form (YYYY-MM-DD): the round trip refuses 2026-02-30, which Date.parse rolls over. */
export function isoDateOk(s: unknown): s is string {
	if (!str(s) || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
	const t = Date.parse(`${s}T00:00:00Z`);
	return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}
/** A date moved by whole days (UTC on the date alone). */
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Ambition 5's section: open decisions overdue (oldest first), then due today to DECISIONS_AHEAD_DAYS ahead; later ones counted. */
export function decisionsSection(src: unknown, to: number): Section {
	const bad = problem(src, "array");
	if (bad) return { lines: [`Could not read decisions: ${bad}.`] };
	const today = localDate(to), horizon = addDays(today, DECISIONS_AHEAD_DAYS);
	const open = (src as unknown[]).filter((d): d is Decision => isObj(d) && str(d.id) && isoDateOk(d.due) && str(d.text) && !d.done).sort((a, b) => a.due.localeCompare(b.due) || a.id.localeCompare(b.id));
	const label = (d: Decision) => `${clean(d.text, DECISION_TEXT_MAX)} [${clean(d.id, 20)}]`;
	const lines = [
		...open.filter((d) => d.due < today).map((d) => `Overdue (was due ${dayOf(d.due)}): ${label(d)}`),
		...open.filter((d) => d.due >= today && d.due <= horizon).map((d) => `${d.due === today ? `Due today (${dayOf(d.due)})` : `Due ${dayOf(d.due)}`}: ${label(d)}`),
	];
	const later = open.filter((d) => d.due > horizon).length;
	return { lines: lines.length ? lines : [`No decisions due in the next ${DECISIONS_AHEAD_DAYS} days.`], ...(later ? { note: `${later} later ${later === 1 ? "decision" : "decisions"} not listed` } : {}) };
}

// ------------------------------------------------------------------------------------------------ ambition 7: start here

const START_MAX = 3;
/**
 * Ambition 7: the session's "start here" list, at most START_MAX lines, one per kind in the spec's order: an approval waiting,
 * a decision due (overdue first), an open serious report, an unusual departure, a due item. Read from the digest's own
 * code-built lines (ruling C: MCP may return them whole); resolved and filler lines never count. The routine monthly patch day
 * is not a "due item" here (it is listed every day).
 */
export function startHere(d: Digest): string[] {
	const s = (isObj(d) && isObj(d.sections) ? d.sections : {}) as Record<string, unknown>;
	const of = (k: string) => (isObj(s[k]) && Array.isArray((s[k] as Section).lines) ? ((s[k] as Section).lines as unknown[]) : []).filter((l) => !isResolved(l)).map(lineText).filter((t) => t && !isFiller(t));
	const picks = [
		of("waiting").find((t) => /waits for your Touch ID$/.test(t)),
		of("decisions").find((t) => /^(?:Overdue|Due) /.test(t)),
		of("incidents").find((t) => /^Serious incident/.test(t) && /still open/.test(t)),
		((x) => (x ? `Unusual: ${x}` : undefined))(of("unusual").find((t) => !/^Unusual departures not reported|^Nothing unusual/.test(t))),
		// The routine lines are not "due items": the monthly patch day and the weekly restore test (roadmap 2.7) are listed every day.
		((x) => (x ? `Coming up: ${x}` : undefined))(of("coming_up").find((t) => !/^Next monthly patch|^Next restore test|^Restore test of /.test(t))),
	];
	return picks.filter((x): x is string => !!x).slice(0, START_MAX).map((x) => clean(x, 300));
}
