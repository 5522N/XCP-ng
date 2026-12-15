// digest.ts: the daily and weekly digest builder (roadmap 2.4 + 2.8, Task 3; spec
// docs/superpowers/specs/2026-12-12-digest-capacity-design.md, "Agent: the digest").
//
// PURE: facts in, digest out. No clock, no I/O, no model, no store, and it never changes its inputs. Task 4 (digest-wire.ts)
// reads the sources and calls buildDigest(); Task 6 adds the ambitions' sections. Importing this module starts nothing.
//
// What it makes (every line by code, never by the model):
//   headline   counts: incident reports opened and closed, serious ones, approvals waiting, items due soon
//   sections   incidents, changes, waiting, guests, backups, capacity, coming_up (in the spec's order)
//   spoken     ONE sentence of fewer than SPOKEN_MAX_WORDS words from fixed words, counts and DUTY_WORDS: never a VM name,
//              plan or report id, or item text (it is read aloud and shown on a phone)
//   summary    null here: the wiring asks the agent's model for up to four lines and passes them through checkSummary()
// A source that could not be read gives its section one line that names the source and the reason; the rest still builds,
// and a count taken from an unreadable source is null, never 0 (a quiet day must never be claimed from missing data).
//
// Source shapes: the spec names the sources, not their JSON, so the shapes the wiring must produce are declared below
// (DigestSources). Each field is its data or `{ unreadable: string }`; anything else (null, a string, a wrong inner type)
// counts as unreadable too, so a changed broker answer degrades one line instead of throwing.
//
// Text safety (AGENTS.md rule 4): the strings that reach a line (VM names, job names, reasons) come from the broker, but
// a reason or a name may carry text that a guest wrote, so every interpolated string goes through clean(): control and
// format characters become spaces, runs of space collapse, and the text is cut. Incident lines carry NO cause lines.
//
// Times are LOCAL (the container's TZ, Europe/London), 24-hour, formatted with Intl so the summer-time change follows the
// zone database; the window itself (from, to) is plain epoch milliseconds, so it is never ambiguous.
import type { Report } from "./reports.ts";
// Task 6b: the ambitions' sections, and the text helpers both modules share (one copy, in digest-extra.ts, which imports only
// TYPES from here, so there is no module cycle at run time).
import { clean, dayOf, decisionsSection, fmt, handledSection, handledWithoutYou, isNum, isObj, isResolved, lineText, runwaySection, startHere, str, trendsOf, unusualSection, when,
	type Decision, type Line, type TrendsData, type TrendsSource, type Unusual } from "./digest-extra.ts";
import { basicLineProblem, DUTIES_DISTINCT, DUTIES_ORDINARY, DUTY_WORDS, dutyMatchers, num, token } from "./reports-insight.ts";
import { SKIP_TEXT, type RestoresFacts } from "./restores-view.ts";
// Roadmap 3.2: the audit trail's digest facts (pure; imports nothing from broker/).
import { approvalFailureWords, INTACT_WORDS, type AuditDigest } from "./audit-view.ts";
// Roadmap 3.3 Task 5: the incident memory's digest facts (a type only: digest.ts stays free of the memory modules at run time).
import type { LessonTrialsDigest, MemoryDigest } from "./memory-insight.ts";
// Roadmap 3.6 (Explain this): which series get unusual marks (so which departures can have an explanation key).
import { JUDGED_SERIES } from "./explain.ts";

// ------------------------------------------------------------------------------------------------ types

export type DigestKind = "daily" | "weekly" | "since";
/** A source the wiring could not read (broker down, 503 "metrics off", malformed answer): the reason, in the wiring's words. */
export type Unreadable = { unreadable: string };
type Src<T> = T | Unreadable;
/** A history list; `kept_from` (ISO) is set when the store does not reach back over the whole window (spec ruling 5). */
export type Listed<T> = { items: T[]; kept_from?: string };

export type PlanRow = { id: string; verb: string; vm?: string; status: string; at: string; approver?: string };
export type CapacityTemp = { min: number | null; max: number | null; mean: number | null; prev_mean: number | null; change: number | null; note?: string };
/** Task 1's forecast: growth_per_day is BYTES a day (negative or 0 with the note "shrinking or flat"); null without history. */
export type Forecast = { growth_per_day: number | null; days_to_full: number | null; note?: string };
/**
 * `/v1/capacity` as Task 1 builds it (broker/capacity.ts `Capacity`), consumed only as data: epoch-millisecond window,
 * growth in bytes a day, and every figure that may be missing is null (printed "unknown", never 0).
 */
export type Capacity = {
	version: 1; from: number; to: number;
	temperature: Record<"inlet" | "cpu1" | "cpu2" | "ctrl", CapacityTemp>;
	ram: { total_gib: number; configured_gib: number; measured_gib: number | null; headroom_gib: number } | { why: string };
	vcpu: { host_threads: number | null; vm_vcpus: number | null; ratio: number | null; cpu_p95: number | null; why?: string };
	storage: { name: string; uuid: string; size_gib: number; used_gib: number; used_pct: number | null; allocated_gib: number | null; forecast: Forecast }[];
	watts: { meter: number | null; why?: string };
	/** Task 6a (broker anomaly.ts): the top departures; read by digest-extra.ts unusualSection, never trusted beyond its checks. */
	unusual?: unknown[];
	/** The wiring's reading of the broker's notes.unusual as a FIXED state (never the note's text): why a list is empty. */
	unusual_status?: { state: "judged" | "history" | "nohour" | "unknown"; judged?: number };
	/** Task 6a: storage fill dates, VM slots, thermal margin (digest-extra.ts runwaySection). */
	runway?: unknown;
};
export type DigestSources = {
	/** The reports state's reports (the wiring reads it in-process). Only reports touching the window are used. */
	reports: Src<Report[]>;
	/** Finished plans from /v1/plans (windowed). */
	plans: Src<Listed<PlanRow>>;
	/** Monthly patch runs from /v1/patch-status. */
	patch: Src<{ runs: { at: string; ok: boolean; failed?: string[] }[] }>;
	/** Autopilot actions (broker records): runbook is the autopilot's fixed runbook name. */
	autopilot: Src<Listed<{ at: string; runbook: string; vm?: string }>>;
	/** Guard containments (broker records). */
	guard: Src<Listed<{ at: string; vm: string }>>;
	/** Plans awaiting the owner's Touch ID. `vm` (roadmap 2.7): the VM a restore_test card would prove, named in its line.
	 *  `bios` (roadmap 2.2): a host_bios card's setting and value (checked words), named in its line. */
	waiting: Src<{ plans: { id: string; verb: string; vm?: string; bios?: BiosTarget }[] }>;
	/** Plans held for quiet hours (`held_until`, ISO). A held host_bios experiment (`bios`: its setting and value when they are
	 *  checked words) is listed in coming up instead (roadmap 2.2: it may be held by its latest-start rule, not quiet hours). */
	heldPlans: Src<{ id: string; verb: string; held_until: string; bios?: BiosTarget }[]>;
	/** Open ledger entries not acknowledged (one per recurring alert, with its duty). */
	ledgerOpen: Src<{ duty: string }[]>;
	/** Duty ids whose status is not ok now. */
	dutiesNotOk: Src<string[]>;
	/** /v1/availability per non-sandbox VM: class is planned | unplanned | unexplained. */
	availability: Src<{ vms: { vm: string; up_pct: number | null; outages: { class: string; minutes: number }[] }[] }>;
	/** /v1/availability/arc-gaps. */
	arcGaps: Src<{ gaps: { vm: string; minutes: number }[] }>;
	/** /v1/backups: last result per job. ok null: no FINISHED run among the broker's recent ones ("no recent result", which is
	 *  neither a failure nor fine; Task 4 concern, fixed in Task 6b). */
	backups: Src<{ jobs: { name: string; ok: boolean | null; at?: string }[] }>;
	capacity: Src<Capacity>;
	due: Src<{
		/** The next monthly patch day (ISO date) from /v1/patch-status; null when none is scheduled. */
		patchDay: Src<string | null>;
		/** Firmware updates available (/v1/firmware): catalogue keys. */
		firmware: Src<{ key: string }[]>;
		/** XO / Node behind (/v1/xo-updates). */
		xoUpdates: Src<{ xo_behind?: boolean; node_behind?: boolean }>;
		/** Sandboxes with their expiry (ISO); only those within COMING_DAYS of the window's end are listed. */
		sandboxesExpiring: Src<{ name: string; expires: string }[]>;
		/** VMs needing a reboot or with pending security updates (/v1/inventory). */
		inventory: Src<{ vm: string; reboot_needed?: boolean; security_updates?: number }[]>;
	}>;
	/** Task 6b, ambition 5: the owner's decisions (decisions.json; digest-wire.ts). Absent reads as unreadable. */
	decisions?: Src<Decision[]>;
	/** Task 6b, ambition 4: the 12-week read for the weekly trends (weekly digests only; digest-wire.ts). */
	trends?: Src<TrendsSource>;
	/** Roadmap 2.7 (restore proofs): GET /v1/restores through restores-view.ts restoresFacts (digest-wire.ts). Absent (an older
	 *  wiring, the pure tests) says nothing anywhere; unreadable gives ONE line, in coming up. Read by coming up (the next test),
	 *  unusual (an RTO over twice its median), runway (the whole-host estimate) and handled (proofs passed by policy). */
	restores?: Src<RestoresFacts>;
	/** Roadmap 2.2 (host_bios): the experiments the system ran (plan runs only; hand runs and restores left out), from GET
	 *  /v1/bios through bios-view.ts (digest-wire.ts). Absent (older wiring, pure tests) says nothing; unreadable gives ONE line,
	 *  in handled. Read by handled (an experiment's result with its verdict). */
	bios?: Src<{ experiments: BiosDigestRun[] }>;
	/** Roadmap 3.2 (audit trail): GET /v1/audit?verify=1 through audit-view.ts (digest-wire.ts): the chain's head (seq and 16 hex),
	 *  the records appended in the window (`at_least`: a floor) and the broker's verify result. Absent (older wiring, pure tests)
	 *  gives no section; unreadable gives ONE line in the audit section. */
	audit?: Src<AuditDigest>;
	/** Roadmap 3.3 Task 5 (ambition 5): the incident memory's period, from memory-insight.ts memoryDigestFacts (digest-wire.ts):
	 *  entry ids and counts only (never title, cause, fix or reason text). Absent (older wiring, pure tests) gives no section;
	 *  unreadable gives ONE line in the memory section. */
	memory?: Src<MemoryDigest>;
	/** Roadmap 3.6 (Explain this): the kept explanations in the period, rows only (explain-wire.ts list(): key, kind, status,
	 *  verdict word, time, the owner's rating; never a cause, evidence or item text). Absent (older wiring, pure tests) gives no
	 *  section; unreadable gives ONE line in the explanations section. */
	explain?: Src<ExplainDigest>;
};
/** One kept explanation as the digest reads it (a subset of explain-wire.ts ListRow). `at` is the answer's time (ISO). */
export type ExplainRowFact = { key: string; kind: string; status: string; verdict: string | null; at: string; rating?: string; rated_at?: string };
export type ExplainDigest = { rows: ExplainRowFact[] };
/** Roadmap 2.2: a host_bios plan's setting and value (bios-view.ts word shape). */
export type BiosTarget = { setting: string; value: string };
/** Roadmap 2.2: one finished experiment as the digest keeps it (fixed facts; the verdict is the broker's, verbatim, or null). */
export type BiosDigestRun = { plan: string; setting: string; from: string | null; to: string; ended: string | null; outcome: "ok" | "backed_out" | "failed"; reason: string | null; verdict: string | null };

/** A section. A line is plain text, or (once digest-wire.ts ran digest-extra.ts markLines on a stored digest) `{ text, mark }`. */
export type Section = { lines: string[]; note?: string } | { lines: Line[]; note?: string };
export type Digest = {
	version: 1; kind: DigestKind; from: number; to: number; built: string;
	/** A count is null when its source could not be read. due_soon counts the coming-up items inside COMING_DAYS. */
	headline: { incidents_opened: number | null; incidents_closed: number | null; serious: number | null; approvals_waiting: number | null; due_soon: number | null };
	sections: { incidents: Section; changes: Section; waiting: Section; guests: Section; backups: Section; capacity: Section; coming_up: Section;
		/** Task 6b (ambitions 1-5), after coming_up in this order; trends in the weekly digest only. */
		unusual?: Section; runway?: Section; handled?: Section; trends?: Section; decisions?: Section;
		/** Roadmap 3.2: the audit trail's anchor (head seq and 16 hex) and the period's record count; absent without the source. */
		audit?: Section;
		/** Roadmap 3.3 Task 5: the incident memory (ids and counts only); absent without the source. */
		memory?: Section;
		/** Roadmap 3.6: the day's unusual stretches and fast rises with their verdicts (daily and since), the weekly rating tally;
		 *  absent without the source or when there is nothing to say. */
		explanations?: Section };
	spoken: string;
	summary: { lines: string[]; dropped: { count: number; reasons: string[] } } | null;
	/** Ambition 7 (kind since only): the session's "start here" list, code-built (digest-extra.ts startHere). */
	start_here?: string[];
	/** Ambition 1: the departures behind the unusual lines, for the console's sparklines (series names checked). */
	unusual_list?: Unusual[];
	/** Ambition 4 (weekly): the numbers behind the trends lines, for the console's small multiples. */
	trends_data?: TrendsData;
};

// ------------------------------------------------------------------------------------------------ constants and helpers

/** "Coming up" looks this many days past the window's end. */
export const COMING_DAYS = 7;
/** The spoken line has fewer words than this (the spec's limit; the voice speaks at about two thirds of real time). */
export const SPOKEN_MAX_WORDS = 40;
/** A section lists at most this many lines of one kind; the rest is counted in one "and N more" line. */
const LIST_MAX = 12;
/** checkSummary: lines kept, characters per line, lines examined at most (the same bounds as the cause check). */
export const SUMMARY_LINES_MAX = 4, SUMMARY_LINE_MAX = 200, SUMMARY_EXAMINE_MAX = 19;
const MIN = 60_000, DAY = 24 * 3600_000;

const ms = (s: unknown): number => (str(s) ? Date.parse(s) : NaN);
/** A figure with a unit, or "unknown" for null (a missing reading must never print as 0). */
const fu = (n: unknown, unit = ""): string => (isNum(n) ? `${fmt(n)}${unit}` : "unknown");
const GIB = 1024 ** 3;
/** Bytes a day as GiB a day, to two decimals (a few hundred MiB a day must not print as 0). */
const gibPerDay = (bytes: number): string => String(Math.round((bytes / GIB) * 100) / 100);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;


/** The reason a source is unusable, or null when it is the expected shape. `inner` names the array a list-bearing object must hold. */
function problem(x: unknown, shape: "array" | "object", inner?: string): string | null {
	if (isObj(x) && str(x.unreadable)) return clean(x.unreadable) || "no reason given";
	if (shape === "array") return Array.isArray(x) ? null : "the answer was malformed";
	if (!isObj(x)) return "the answer was malformed";
	if (inner && !Array.isArray(x[inner])) return "the answer was malformed";
	return null;
}
const unreadableLine = (name: string, why: string): string => `Could not read ${name}: ${why}.`;
/** At most LIST_MAX lines, then one line counting the rest. */
const capLines = (lines: string[], what: string): string[] => lines.length > LIST_MAX ? [...lines.slice(0, LIST_MAX), `and ${lines.length - LIST_MAX} more ${what}`] : lines;
const inWindow = (t: number, from: number, to: number) => Number.isFinite(t) && t >= from && t < to;

// ------------------------------------------------------------------------------------------------ sections

/** The reports that touch the window: opened before its end and not closed before its start. */
function touched(rs: Report[], from: number, to: number): Report[] {
	return rs.filter((r) => isObj(r) && isNum(r.opened) && r.opened < to && (!isNum(r.closed) || r.closed >= from)).sort((a, b) => a.opened - b.opened);
}
const isSerious = (r: Report) => r.kind === "serious" || !!r.serious;
const knownPattern = (r: Report) => isObj(r.insight) && isObj((r.insight as Record<string, unknown>).memory) && ((r.insight as { memory: { knownPattern?: unknown } }).memory.knownPattern === true);

function incidentsOf(src: DigestSources, from: number, to: number): { section: Section; opened: number | null; closed: number | null; serious: number | null; open: number | null; total: number | null } {
	const bad = problem(src.reports, "array");
	if (bad) return { section: { lines: [unreadableLine("incident reports", bad)] }, opened: null, closed: null, serious: null, open: null, total: null };
	const rs = touched(src.reports as Report[], from, to);
	const lines = rs.map((r) => {
		// "Serious" whenever the report is (its kind, or a serious event on it: review minor 2), so the line, the count and the
		// session's start-here list agree.
		const kind = isSerious(r) ? "Serious" : r.kind === "maintenance" ? "Maintenance" : "Standard";
		const names = r.scope === "host" ? ["host"] : (Array.isArray(r.scope) ? r.scope.map((s) => clean(s, 63)) : []);
		const scope = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ") || "no scope";
		const closed = isNum(r.closed) && r.closed < to;
		const state = closed ? `closed ${when(r.closed as number)} after ${plural(Math.max(0, Math.round(((r.closed as number) - r.opened) / MIN)), "min", "min")}`
			: r.status === "needs-you" ? "still open, needs you" : "still open";
		return `${kind} incident, ${scope}: opened ${when(r.opened)}, ${state}${knownPattern(r) ? ", known pattern" : ""} [${clean(r.id, 40)}]`;
	});
	const opened = rs.filter((r) => inWindow(r.opened, from, to)).length;
	const closed = rs.filter((r) => isNum(r.closed) && inWindow(r.closed, from, to)).length;
	const open = rs.filter((r) => !(isNum(r.closed) && r.closed < to)).length;
	return { section: { lines: lines.length ? capLines(lines, "incidents") : ["No incidents in the period."] }, opened, closed, serious: rs.filter(isSerious).length, open, total: rs.length };
}

function changesOf(src: DigestSources, from: number, to: number): Section {
	const lines: string[] = [], notes: string[] = [], bads: string[] = [];
	// A history source that starts after the window's start says so (spec ruling 5), in the section's note.
	const keptNote = (name: string, kept?: string) => { const k = ms(kept); if (Number.isFinite(k) && k > from) notes.push(`${name} before ${when(k)} not kept`); };
	let b = problem(src.plans, "object", "items");
	if (b) bads.push(unreadableLine("plans", b));
	else {
		const p = src.plans as Listed<PlanRow>; keptNote("plans", p.kept_from);
		lines.push(...capLines(p.items.filter((x) => isObj(x) && inWindow(ms(x.at), from, to)).sort((x, y) => ms(x.at) - ms(y.at))
			.map((x) => `${when(ms(x.at))} plan ${clean(x.id, 40)}: ${clean(x.verb, 40)}${x.vm ? ` on ${clean(x.vm, 63)}` : ""}, ${clean(x.status, 20)}${x.approver ? `, approved by ${clean(x.approver, 30)}` : ""}`), "plans"));
	}
	b = problem(src.patch, "object", "runs");
	if (b) bads.push(unreadableLine("patch runs", b));
	else for (const r of (src.patch as { runs: { at: string; ok: boolean; failed?: string[] }[] }).runs.filter((x) => isObj(x) && inWindow(ms(x.at), from, to)))
		lines.push(`${when(ms(r.at))} monthly patch run: ${r.ok ? "finished well" : `failed${Array.isArray(r.failed) && r.failed.length ? ` for ${plural(r.failed.length, "VM")}` : ""}`}`);
	b = problem(src.autopilot, "object", "items");
	if (b) bads.push(unreadableLine("autopilot actions", b));
	else {
		const a = src.autopilot as Listed<{ at: string; runbook: string; vm?: string }>; keptNote("autopilot actions", a.kept_from);
		lines.push(...capLines(a.items.filter((x) => isObj(x) && inWindow(ms(x.at), from, to)).map((x) => `${when(ms(x.at))} autopilot ran ${clean(x.runbook, 40)}${x.vm ? ` on ${clean(x.vm, 63)}` : ""}`), "autopilot actions"));
	}
	b = problem(src.guard, "object", "items");
	if (b) bads.push(unreadableLine("guard containments", b));
	else {
		const g = src.guard as Listed<{ at: string; vm: string }>; keptNote("guard containments", g.kept_from);
		lines.push(...capLines(g.items.filter((x) => isObj(x) && inWindow(ms(x.at), from, to)).map((x) => `${when(ms(x.at))} guard contained ${clean(x.vm, 63)}`), "guard containments"));
	}
	const out = [...lines, ...bads];
	if (!out.length) out.push("No changes in the period.");
	return { lines: out, ...(notes.length ? { note: notes.join("; ") } : {}) };
}

function waitingOf(src: DigestSources): { section: Section; approvals: number | null; held: number | null; alerts: number | null; duties: string[] | null; anyBad: boolean } {
	const lines: string[] = [];
	let anyBad = false;
	const pb = problem(src.waiting, "object", "plans");
	let approvals: number | null = null, held: number | null = null, alerts: number | null = null, duties: string[] | null = null;
	if (pb) { lines.push(unreadableLine("plans waiting for approval", pb)); anyBad = true; }
	else { const ps = (src.waiting as { plans: { id: string; verb: string; vm?: string }[] }).plans.filter(isObj); approvals = ps.length;
		// A restore card names the VM it would prove (roadmap 2.7); the line keeps its ending (startHere matches it).
		// Roadmap 2.2: a host_bios card names the setting and the value it would try.
		for (const p of ps) lines.push(`Plan ${clean(p.id, 40)} (${clean(p.verb, 40)}${str(p.vm) && p.vm ? `, ${clean(p.vm, 64)}` : ""}${biosTargetText(p.bios) ? `, ${biosTargetText(p.bios)}` : ""}) waits for your Touch ID`); }
	const hb = problem(src.heldPlans, "array");
	if (hb) { lines.push(unreadableLine("plans held for quiet hours", hb)); anyBad = true; }
	// A held host_bios experiment is listed in coming up (comingUpOf), not here.
	else { const hs = (src.heldPlans as { id: string; verb: string; held_until: string }[]).filter(isObj).filter((p) => p.verb !== "host_bios"); held = hs.length;
		for (const p of hs) lines.push(`Plan ${clean(p.id, 40)} (${clean(p.verb, 40)}) is held for quiet hours until ${when(ms(p.held_until))}`); }
	const lb = problem(src.ledgerOpen, "array");
	if (lb) { lines.push(unreadableLine("open alerts", lb)); anyBad = true; }
	else {
		const byDuty = new Map<string, number>();
		for (const e of (src.ledgerOpen as { duty: string }[]).filter(isObj)) byDuty.set(clean(e.duty, 30), (byDuty.get(clean(e.duty, 30)) ?? 0) + 1);
		alerts = [...byDuty.values()].reduce((a, c) => a + c, 0);
		if (alerts) lines.push(`Open alerts not acknowledged: ${[...byDuty].map(([d, n]) => `${DUTY_WORDS[d] ?? d} (${n})`).join(", ")}`);
	}
	const db = problem(src.dutiesNotOk, "array");
	if (db) { lines.push(unreadableLine("duty status", db)); anyBad = true; }
	else {
		duties = (src.dutiesNotOk as unknown[]).filter(str).map((d) => clean(d, 30));
		if (duties.length) lines.push(`Duties not ok now: ${duties.map((d) => DUTY_WORDS[d] ?? d).join(", ")}`);
	}
	if (!lines.length) lines.push("Nothing waiting for you.");
	return { section: { lines: capLines(lines, "waiting items") }, approvals, held, alerts, duties, anyBad };
}

function guestsOf(src: DigestSources): { section: Section; unplanned: number | null; unexplained: number | null } {
	const lines: string[] = [];
	let unplanned: number | null = null, unexplained: number | null = null;
	const ab = problem(src.availability, "object", "vms"), gb = problem(src.arcGaps, "object", "gaps");
	let allUp = "";
	if (ab) lines.push(unreadableLine("guest availability", ab));
	else {
		const vms = (src.availability as { vms: { vm: string; up_pct: number | null; outages: { class: string; minutes: number }[] }[] }).vms.filter(isObj);
		unplanned = 0; unexplained = 0;
		const rows: string[] = [];
		for (const v of vms) {
			const outs = Array.isArray(v.outages) ? v.outages.filter(isObj) : [];
			unplanned += outs.filter((o) => o.class === "unplanned").length;
			unexplained += outs.filter((o) => o.class === "unexplained").length;
			if (!outs.length && !(isNum(v.up_pct) && v.up_pct < 100)) continue;
			const byClass = new Map<string, number>();
			for (const o of outs) byClass.set(clean(o.class, 20), (byClass.get(clean(o.class, 20)) ?? 0) + (isNum(o.minutes) ? o.minutes : 0));
			rows.push(`${clean(v.vm, 63)}: ${isNum(v.up_pct) ? `${fmt(v.up_pct)} % up` : "uptime unknown"}${[...byClass].map(([c, m]) => `; ${c} ${fmt(m)} min`).join("")}`);
		}
		lines.push(...capLines(rows, "guests"));
		// Final review Important 1 (b): say what was RECORDED, never "up for the whole period": the outage records say nothing of
		// time nobody watched (before the availability store began, or while the broker was down).
		if (!rows.length) allUp = vms.length ? `No outages recorded for ${plural(vms.length, "guest")}` : "No guest availability recorded";
	}
	if (gb) lines.push(unreadableLine("Arc gaps", gb));
	else {
		const gaps = (src.arcGaps as { gaps: { vm: string; minutes: number }[] }).gaps.filter(isObj);
		if (!gaps.length) { if (allUp) { lines.push(`${allUp}, no Arc gaps recorded.`); allUp = ""; } }
		else lines.push(...capLines(gaps.map((g) => `Arc gap: ${clean(g.vm, 63)}, ${isNum(g.minutes) ? fmt(g.minutes) : "?"} min`), "Arc gaps"));
	}
	if (allUp) lines.unshift(`${allUp}.`);
	return { section: { lines }, unplanned, unexplained };
}

/**
 * Backups: a job whose last finished run failed is "failed"; one with NO finished run among the broker's recent runs (ok null,
 * or anything not a boolean) has "no recent result", which is neither failed nor fine (Task 4 concern): the spoken state is
 * then "noresult" unless a job failed, and the summary check treats it as unknown (no "fine" claim passes).
 */
function backupsOf(src: DigestSources): { section: Section; state: "fine" | "failed" | "noresult" | "unknown"; failed: number; noresult: number } {
	const b = problem(src.backups, "object", "jobs");
	if (b) return { section: { lines: [unreadableLine("backups", b)] }, state: "unknown", failed: 0, noresult: 0 };
	const jobs = (src.backups as { jobs: { name: string; ok: boolean | null; at?: string }[] }).jobs.filter(isObj);
	if (!jobs.length) return { section: { lines: ["No backup jobs reported."] }, state: "unknown", failed: 0, noresult: 0 };
	const failed = jobs.filter((j) => j.ok === false), none = jobs.filter((j) => j.ok !== true && j.ok !== false), fine = jobs.length - failed.length - none.length;
	const lines = [...failed.map((j) => `Backup job ${clean(j.name, 63)} failed${j.at ? ` (last result ${when(ms(j.at))})` : ""}`),
		...none.map((j) => `Backup job ${clean(j.name, 63)}: no recent result.`)];
	if (!lines.length) lines.push(`Backups fine: ${plural(jobs.length, "job")}, last ${jobs.length === 1 ? "result" : "results"} ok.`);
	else if (fine) lines.push(`${plural(fine, "other job")} fine.`);
	return { section: { lines: capLines(lines, "jobs") }, state: failed.length ? "failed" : none.length ? "noresult" : "fine", failed: failed.length, noresult: none.length };
}

const SENSORS: [keyof Capacity["temperature"], string][] = [["inlet", "inlet"], ["cpu1", "CPU 1"], ["cpu2", "CPU 2"], ["ctrl", "storage controller"]];
/** One storage repository's forecast in words. A note from the broker ("not enough history", "shrinking or flat") wins. */
function forecastWords(f: Forecast | undefined): string {
	if (!isObj(f)) return "not enough history";
	if (str(f.note) && f.note) return clean(f.note, 60);
	if (!isNum(f.growth_per_day)) return "not enough history";
	if (!isNum(f.days_to_full)) return "no fill date yet";
	if (f.days_to_full <= 0) return "already full";
	return `full in about ${plural(Math.max(1, Math.round(f.days_to_full)), "day")} at ${gibPerDay(f.growth_per_day)} GiB a day`;
}

function capacityOf(src: DigestSources, weekly: boolean): { section: Section; storage: "risk" | "fine" | "unknown"; riskDays: number } {
	const b = problem(src.capacity, "object");
	if (b) return { section: { lines: [`Capacity unavailable: ${b}.`] }, storage: "unknown", riskDays: 0 };
	const c = src.capacity as Capacity, lines: string[] = [];
	const temp = isObj(c.temperature) ? c.temperature : null;
	const have = SENSORS.filter(([k]) => temp && isObj(temp[k]) && (isNum(temp[k]!.mean) || isNum(temp[k]!.max)));
	lines.push(have.length ? `Temperature, mean and highest: ${have.map(([k, label]) => { const t = temp![k]!; return `${label} ${fu(t.mean)} and ${fu(t.max)} C`; }).join("; ")}.` : "Temperature: no readings in the period.");
	const ram = c.ram as Record<string, unknown> | undefined;
	lines.push(isObj(ram) && isNum(ram.total_gib) ? `RAM: ${fu(ram.configured_gib)} of ${fu(ram.total_gib)} GiB configured, ${isNum(ram.measured_gib) ? `${fmt(ram.measured_gib)} GiB in use` : "in-use figure unknown"}, ${fu(ram.headroom_gib)} GiB headroom.`
		: `RAM: unavailable${isObj(ram) && str(ram.why) ? ` (${clean(ram.why)})` : ""}.`);
	const cpu = c.vcpu as Record<string, unknown> | undefined;
	lines.push(isObj(cpu) && isNum(cpu.host_threads) && isNum(cpu.vm_vcpus) ? `vCPU: ${fmt(cpu.vm_vcpus)} on ${fmt(cpu.host_threads)} host threads${isNum(cpu.ratio) ? ` (${fmt(cpu.ratio)} to 1)` : ""}, host CPU 95th percentile ${isNum(cpu.cpu_p95) ? `${fmt(cpu.cpu_p95)} %` : "unknown"}.`
		: `vCPU: unavailable${isObj(cpu) && str(cpu.why) ? ` (${clean(cpu.why)})` : ""}.`);
	const srs = (Array.isArray(c.storage) ? c.storage : []).filter(isObj);
	const pct = (s: Capacity["storage"][number]) => (isNum(s.used_pct) ? `${fmt(s.used_pct)} % used` : "usage unknown");
	if (!weekly) lines.push(srs.length ? `Storage: ${srs.map((s) => `${clean(s.name, 40)} ${pct(s)} (${forecastWords(s.forecast)})`).join("; ")}.` : "Storage: no repositories reported.");
	const w = c.watts;
	lines.push(isObj(w) && isNum(w.meter) ? `Power: ${fmt(w.meter)} W.` : `Power: ${isObj(w) && str(w.why) ? clean(w.why) : "no meter"}.`);
	if (weekly) {
		// The week's extras: the temperature change against the week before (null = "no earlier data", never 0), then the
		// storage forecast as one row per repository.
		lines.push(`Temperature change on the previous week: ${SENSORS.filter(([k]) => temp && isObj(temp[k])).map(([k, label]) => { const t = temp![k]!;
			return `${label} ${isNum(t.change) ? `${t.change > 0 ? "+" : ""}${fmt(t.change)} C` : clean(t.note || "no earlier data", 40)}`; }).join("; ") || "no earlier data"}.`);
		if (!srs.length) lines.push("Storage forecast: no repositories reported.");
		for (const s of srs) lines.push(`Storage forecast, ${clean(s.name, 40)}: ${isNum(s.size_gib) && s.size_gib > 0 ? `${fu(s.used_gib)} of ${fmt(s.size_gib)} GiB used (${pct(s)})` : "size unknown"}${isNum(s.allocated_gib) ? `, ${fmt(s.allocated_gib)} GiB allocated` : ""}, ${forecastWords(s.forecast)}.`);
	}
	// The spoken line's storage verdict: "risk" when any repository fills within thirty days, "fine" only when EVERY
	// repository has a real forecast (a number for growth) that is far off or flat; anything else says nothing.
	const days = srs.filter((s) => isObj(s.forecast) && isNum(s.forecast.days_to_full)).map((s) => s.forecast.days_to_full as number);
	const known = srs.length > 0 && srs.every((s) => isObj(s.forecast) && isNum(s.forecast.growth_per_day));
	const near = days.filter((d) => d < 30);
	// riskDays 0 = already full (spoken so); otherwise at least 1, so a repository 0.3 days from full never says "no days".
	const soonest = near.length ? Math.min(...near) : 0;
	return { section: { lines }, storage: near.length ? "risk" : known ? "fine" : "unknown", riskDays: near.length ? (soonest <= 0 ? 0 : Math.max(1, Math.round(soonest))) : 0 };
}

function comingUpOf(src: DigestSources, to: number): { section: Section; due: number | null } {
	const bad = problem(src.due, "object");
	if (bad) return { section: { lines: [unreadableLine("coming up", bad)] }, due: null };
	const d = src.due as Record<string, unknown>, lines: string[] = [], horizon = to + COMING_DAYS * DAY;
	let due = 0;
	const sub = <T>(name: string, shape: "array" | "object", f: (x: T) => void, inner?: string) => {
		const b = problem(d[name], shape, inner);
		if (b) lines.push(unreadableLine(name === "patchDay" ? "the next patch day" : name === "xoUpdates" ? "XO and Node updates" : name === "sandboxesExpiring" ? "sandbox expiry" : name, b)); else f(d[name] as T);
	};
	if (isObj(d.patchDay) || str(d.patchDay) || d.patchDay === null) {
		const pd = d.patchDay;
		if (isObj(pd)) lines.push(unreadableLine("the next patch day", clean((pd as Unreadable).unreadable) || "no reason given"));
		else if (str(pd)) { lines.push(`Next monthly patch: ${dayOf(pd)}.`); const t = Date.parse(pd); if (Number.isFinite(t) && t <= horizon) due++; }
	} else lines.push(unreadableLine("the next patch day", "the answer was malformed"));
	sub<{ key: string }[]>("firmware", "array", (fw) => { for (const f of fw.filter(isObj)) { lines.push(`Firmware update available: ${clean(f.key, 40)}.`); due++; } });
	sub<{ xo_behind?: boolean; node_behind?: boolean }>("xoUpdates", "object", (x) => {
		if (x.xo_behind) { lines.push("XO is behind its upstream release."); due++; }
		if (x.node_behind) { lines.push("Node is behind the newest long-term release."); due++; }
	});
	sub<{ name: string; expires: string }[]>("sandboxesExpiring", "array", (sb) => {
		for (const s of sb.filter(isObj).filter((x) => { const t = ms(x.expires); return Number.isFinite(t) && t <= horizon; }).sort((a, b) => ms(a.expires) - ms(b.expires))) { lines.push(`Sandbox ${clean(s.name, 63)} expires ${when(ms(s.expires))}.`); due++; }
	});
	sub<{ vm: string; reboot_needed?: boolean; security_updates?: number }[]>("inventory", "array", (inv) => {
		for (const v of inv.filter(isObj)) {
			const bits = [v.reboot_needed ? "reboot needed" : "", isNum(v.security_updates) && v.security_updates > 0 ? `${plural(v.security_updates, "security update")} pending` : ""].filter(Boolean);
			if (bits.length) { lines.push(`${clean(v.vm, 63)}: ${bits.join(", ")}.`); due++; }
		}
	});
	lines.push(...restoreComingUp(src.restores, to));
	// Roadmap 2.2 (controller's ruling): a held BIOS experiment is coming up, with the time the broker starts it (every gate is
	// checked again then). Counted as due: it starts by itself without asking again.
	if (Array.isArray(src.heldPlans)) for (const p of (src.heldPlans as { id: string; verb: string; held_until: string; bios?: BiosTarget }[]).filter((x) => isObj(x) && x.verb === "host_bios")) {
		lines.push(`BIOS experiment ${biosTargetText(p.bios) || "(setting not given)"} (plan ${clean(p.id, 40)}) is held; the broker starts it ${when(ms(p.held_until))} after checking every gate again.`);
		due++;
	}
	if (!lines.length) lines.push(`Nothing due in the next ${COMING_DAYS} days.`);
	return { section: { lines: capLines(lines, "items") }, due };
}

/** Roadmap 2.2: "ThermalConfig -> OptimalCooling" for a host_bios target whose words are of the catalogue's shape, else "". */
function biosTargetText(b: unknown): string {
	const w = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
	return isObj(b) && str(b.setting) && str(b.value) && w.test(b.setting) && w.test(b.value) ? `${b.setting} -> ${b.value}` : "";
}

/**
 * Roadmap 2.7: the next restore test, in fixed words (never the broker's reason text). Not counted in `due` (a weekly test is
 * always within the week) and never a start-here item (digest-extra.ts startHere). A card waiting for Touch ID adds nothing here
 * (it is in "waiting"). The ONE line for an unreadable source is written here, so no other section repeats it.
 */
function restoreComingUp(r: unknown, to: number): string[] {
	if (r === undefined) return [];
	if (isObj(r) && str(r.unreadable)) return [`Could not read the restore tests: ${clean(r.unreadable) || "no reason given"}.`];
	if (!isObj(r) || !isObj(r.next)) return ["Could not read the restore tests: the answer was malformed."];
	// Ruling L: the broker's RESTORE_OFF switch: no rotation, so no next test is named (one fixed line instead).
	if ((r as RestoresFacts).off === true || (r as RestoresFacts).next.state === "off") return ["Restore tests are switched off (RESTORE_OFF)."];
	const n = (r as RestoresFacts).next, vm = clean(n.vm, 64) || "a VM";
	if (n.state === "card") return n.plan_status === "pending" ? [] : [`Restore test of ${vm} is ${n.plan_status === "executing" ? "running now" : "approved and starting"} (plan ${clean(n.plan, 44)}).`];
	// Ruling P (final review I4): a VM refused at its rotation slot in the last 7 days, with its reason in fixed words.
	const skips = Array.isArray((r as RestoresFacts).vms) ? (r as RestoresFacts).vms.filter((v) => isObj(v) && isObj(v.skip) && SKIP_TEXT[v.skip.code] && to - ms(v.skip.at) <= 7 * DAY)
		.map((v) => `Restore test of ${clean(v.vm, 64)} skipped ${when(ms(v.skip!.at))}: ${SKIP_TEXT[v.skip!.code]}; it is tried again next week.`) : [];
	if (n.state === "none" || !n.vm) return ["Next restore test: none can be proven now.", ...skips];
	return [`Next restore test: ${vm}, ${when(ms(n.due_at))}${n.state === "skipped" ? " (today's slot was skipped)" : ""}.`, ...skips];
}

// ------------------------------------------------------------------------------------------------ spoken line

const PREFIX: Record<DigestKind, string> = { daily: "Since yesterday", weekly: "This week", since: "Since you last looked" };
/** A spoken part; `keep` marks an alarm (a failed backup, storage near full) that is never dropped to save words. */
type Part = { full: string; short?: string; keep?: boolean };
const wc = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/**
 * The spoken sentence: "<prefix>: <part>; <part>; ...". Parts are fixed words and counts; a duty is named only by its
 * DUTY_WORDS word. Fewer than SPOKEN_MAX_WORDS words always: the full wording first, then the short wording of each part,
 * then parts dropped from the end (the most important come first). A quiet day reads exactly
 * "Since yesterday: no incidents; nothing waiting; backups fine."
 */
function spokenOf(kind: DigestKind, inc: ReturnType<typeof incidentsOf>, w: ReturnType<typeof waitingOf>, g: ReturnType<typeof guestsOf>, bk: ReturnType<typeof backupsOf>, cap: ReturnType<typeof capacityOf>): string {
	const parts: Part[] = [];
	// incidents
	if (inc.total === null) parts.push({ full: "incidents unknown" });
	else if (inc.total === 0) parts.push({ full: "no incidents" });
	else {
		const open = inc.open ?? 0, sub: string[] = [];
		if (inc.serious) sub.push(`${num(inc.serious)} serious`);
		sub.push(open === 0 ? (inc.total === 1 ? "closed" : inc.total === 2 ? "both closed" : "all closed") : `${num(open)} still open`);
		parts.push({ full: `${num(inc.total)} ${inc.total === 1 ? "incident" : "incidents"}, ${sub.join(", ")}`, short: `${num(inc.total)} ${inc.total === 1 ? "incident" : "incidents"}, ${open === 0 ? "closed" : `${num(open)} open`}` });
	}
	// waiting for the owner
	const bits: string[] = [], short: string[] = [];
	const duties = w.duties ?? [];
	if (w.approvals) bits.push(`${num(w.approvals)} ${w.approvals === 1 ? "approval" : "approvals"} waiting`);
	if (w.held) bits.push(`${num(w.held)} ${w.held === 1 ? "plan" : "plans"} held for quiet hours`);
	if (w.alerts) bits.push(`${num(w.alerts)} open ${w.alerts === 1 ? "alert" : "alerts"}`);
	if (duties.length) {
		const named = duties.filter((d) => DUTY_WORDS[d]).slice(0, 2).map((d) => DUTY_WORDS[d]);
		const rest = duties.length - named.length;
		bits.push(named.length ? `${named.join(" and ")}${rest ? ` and ${num(rest)} more` : ""} not ok` : `${num(rest)} ${rest === 1 ? "duty" : "duties"} not ok`);
	}
	// Part of "waiting" unreadable: counts alone would read as the whole story, so say that some is unknown.
	if (bits.length && w.anyBad) bits.push("some unknown");
	const total = (w.approvals ?? 0) + (w.held ?? 0) + (w.alerts ?? 0) + duties.length;
	if (total) short.push(`${num(total)} ${total === 1 ? "item" : "items"} waiting${w.anyBad ? ", some unknown" : ""}`);
	if (bits.length) parts.push({ full: bits.join(", "), short: short[0] });
	else if (w.anyBad) parts.push({ full: "waiting items unknown" });
	else parts.push({ full: "nothing waiting" });
	// guests
	const outs = [g.unplanned ? `${num(g.unplanned)} unplanned` : "", g.unexplained ? `${num(g.unexplained)} unexplained` : ""].filter(Boolean);
	if (outs.length) { const n = (g.unplanned ?? 0) + (g.unexplained ?? 0); parts.push({ full: `${outs.join(" and ")} ${n === 1 ? "outage" : "outages"}`, short: g.unexplained ? "unexplained outages" : "unplanned outages" }); }
	// backups
	parts.push({ full: bk.state === "fine" ? "backups fine" : bk.state === "failed" ? `${num(bk.failed)} backup ${bk.failed === 1 ? "job" : "jobs"} failed`
		: bk.state === "noresult" ? `${num(bk.noresult)} backup ${bk.noresult === 1 ? "job" : "jobs"} without a result` : "backups unknown",
		short: bk.state === "failed" ? "backups failed" : bk.state === "noresult" ? "backups without a result" : undefined, keep: bk.state === "failed" });
	// storage
	if (cap.storage === "risk") parts.push({ full: cap.riskDays === 0 ? "storage already full" : `storage full in about ${num(cap.riskDays)} ${cap.riskDays === 1 ? "day" : "days"}`, short: cap.riskDays === 0 ? "storage already full" : "storage filling", keep: true });
	else if (cap.storage === "fine") parts.push({ full: "storage fine for thirty days", short: "storage fine" });
	// The ladder: every part in its full wording, then every part in its short wording, and only then parts dropped (from the
	// end, alarms never), each drop retrying both wordings. Shortening comes first because a dropped part is lost information.
	const droppable = parts.map((p, i) => (p.keep ? -1 : i)).filter((i) => i >= 0).reverse();
	for (let k = 0; k <= droppable.length; k++) {
		const gone = new Set(droppable.slice(0, k)), left = parts.filter((_, i) => !gone.has(i));
		for (const use of [(p: Part) => p.full, (p: Part) => p.short ?? p.full]) {
			const line = `${PREFIX[kind]}: ${left.map(use).join("; ")}.`;
			if (wc(line) < SPOKEN_MAX_WORDS) return line;
		}
	}
	return `${PREFIX[kind]}: see the digest.`;
}

// ------------------------------------------------------------------------------------------------ buildDigest

/**
 * Build a digest from facts. `built` (epoch ms) defaults to the window's end: this module has no clock, the wiring passes
 * the real build time; a non-finite `built` (or window) never throws: `built` is then "" (unknown) and times read "an unknown time". The sources are read, never changed.
 */
export function buildDigest(kind: DigestKind, from: number, to: number, src: DigestSources, built: number = to): Digest {
	const s = (isObj(src) ? src : {}) as DigestSources;
	const inc = incidentsOf(s, from, to), w = waitingOf(s), g = guestsOf(s), bk = backupsOf(s), cap = capacityOf(s, kind === "weekly"), up = comingUpOf(s, to);
	const waitingSection = w.section;
	// Task 6b, ambitions 1-5 (digest-extra.ts), after the spec's seven in this order; trends in the weekly digest only.
	const unusual = unusualSection(s.capacity, s.restores), trends = kind === "weekly" ? trendsOf(s, to) : null;
	const d: Digest = {
		version: 1, kind, from, to, built: Number.isFinite(built) ? new Date(built).toISOString() : "",
		headline: { incidents_opened: inc.opened, incidents_closed: inc.closed, serious: inc.serious, approvals_waiting: w.approvals, due_soon: up.due },
		sections: { incidents: inc.section, changes: changesOf(s, from, to), waiting: waitingSection, guests: g.section, backups: bk.section, capacity: cap.section, coming_up: up.section,
			unusual: unusual.section, runway: runwaySection(s.capacity, s.restores), handled: handledSection(handledWithoutYou(s, from, to)), ...(trends ? { trends: trends.section } : {}),
			decisions: decisionsSection(s.decisions, to), ...(s.audit !== undefined ? { audit: auditSection(s.audit) } : {}),
			...(s.memory !== undefined ? { memory: memorySection(s.memory, kind) } : {}),
			...explanationsPart(s.explain, kind, from, to, unusual.list) },
		spoken: spokenOf(kind, inc, w, g, bk, cap),
		summary: null,
		...(unusual.list.length ? { unusual_list: unusual.list } : {}),
		...(trends?.data ? { trends_data: trends.data } : {}),
	};
	// Ambition 7: the session's list, on the live view only (a stored digest is read later, when its items may be stale).
	if (kind === "since") d.start_here = startHere(d);
	return d;
}

/**
 * Roadmap 3.2 (ruling F, "Stay on Mac"): the audit trail's daily anchor in the digest: the chain's head (seq and the first 16
 * hex of its hash, the form LOG.md's anchor line has), the records appended in the period, and the broker's own check of the
 * chain. Fixed words; the only broker text is the verify failure's reason and the no-key note, both cleaned. Not one of the
 * model's facts (SECTION_KEYS): a hash is noise to the summary, and the summary must not restate it.
 */
function auditSection(a: unknown): Section {
	const bad = problem(a, "object");
	if (bad) return { lines: [unreadableLine("audit trail", bad)] };
	const x = a as AuditDigest;
	if (!x.key) return { lines: [`Audit trail: the broker holds no audit key, so nothing is recorded${x.note ? ` (${clean(x.note, 160)})` : ""}.`] };
	const lines = [`Audit trail: ${x.at_least ? `at least ${x.in_window}` : x.in_window} ${x.in_window === 1 && !x.at_least ? "record" : "records"} in the period; head ${x.head ? `seq ${x.head.seq} hash ${clean(x.head.hash, 16)}` : "none yet"}.`];
	if (x.note) lines.push(`Audit trail not appending: ${clean(x.note, 200)}.`);
	const v = x.verify;
	// Final review I2b, approval follow-up F1: an approval-kind failure is said in its own words (NOT proven / cannot be checked)
	// and says the hash links, broker signatures and anchors are intact; an integrity one is said as before, never "intact".
	if (v && v.ok === false && (v.kind === "approval" || v.kind === "proof-failed" || v.kind === "key-missing")) {
		lines.push(`The audit chain does NOT verify: ${approvalFailureWords(v.kind, v.approval_failures)}, the first at seq ${v.seq}: ${clean(v.why, 200)}. ${INTACT_WORDS.charAt(0).toUpperCase()}${INTACT_WORDS.slice(1)}.`);
	} else if (v && v.ok === false) lines.push(`The audit chain does NOT verify ${v.seq >= 0 ? `at seq ${v.seq}` : "(before the first record)"}: ${clean(v.why, 200)}.`);
	else if (v && v.ok) {
		const extra = [v.counts.unproven ? `${v.counts.unproven} unproven` : "", v.counts.refused ? `${v.counts.refused} refused` : "", v.counts.gap ? `${plural(v.counts.gap, "gap")}` : "",
			v.counts.retired ? `${v.counts.retired} resting on retired passkeys` : ""].filter(Boolean); // F3
		lines.push(`The audit chain verifies (${plural(v.anchors, "anchor")} checked)${extra.length ? `; ${extra.join(", ")}` : ""}.`);
	}
	// F3: a retired passkey file the broker could not read (approvals by removed passkeys then cannot be checked).
	if (v && v.retired_error) lines.push(`The retired passkey file could not be read: ${clean(v.retired_error, 200)}.`);
	return { lines };
}

/** Entry ids as the memory section lists them: only the m<n> shape, at most LIST_MAX, then a count of the rest. */
function memIds(xs: unknown): string {
	const l = (Array.isArray(xs) ? xs : []).filter((x): x is string => str(x) && /^m[1-9]\d{0,5}$/.test(x));
	return l.length > LIST_MAX ? `${l.slice(0, LIST_MAX).join(", ")} and ${l.length - LIST_MAX} more` : l.join(", ");
}
const memCount = (xs: unknown, what: string, many = what): string => {
	const n = Array.isArray(xs) ? xs.length : 0;
	return `${n} ${n === 1 ? what : many}${n ? ` (${memIds(xs)})` : ""}`;
};
/**
 * Roadmap 3.3 Task 5 (ambition 5): the incident memory in the digest: entries added and retracted in the period, the ones
 * incident reports cited and contradicted (checked citations), how many entries the context gave but the answers did not
 * cite, how many citations the check removed, drafts waiting now, and the computed lists (fixes that may not hold, possibly
 * obsolete). Entry ids and counts in fixed words only: no title, cause, fix or triage reason ever reaches a line (the lines
 * pass whole to MCP). Not one of the model's facts (SECTION_KEYS), as the audit section.
 */
function memorySection(m: unknown, kind: DigestKind = "daily"): Section {
	const bad = problem(m, "object");
	if (bad) return { lines: [unreadableLine("the incident memory", bad)] };
	const x = m as MemoryDigest;
	const lines = [
		`Memory: ${memCount(x.added, "added")}; ${Array.isArray(x.retracted) ? memCount(x.retracted, "retracted") : "retracted unknown"}.`,
		`Cited by incident reports: ${memCount(x.cited, "matched")}, ${memCount(x.contradicted, "contradicted")}; an estimated ${isNum(x.uncited) ? x.uncited : 0} given in context but not cited; ${isNum(x.removed) ? x.removed : 0} citations removed by the check.`,
		`Drafts waiting for your Touch ID: ${isNum(x.drafts_open) ? x.drafts_open : "unknown"}.`,
	];
	if (Array.isArray(x.may_not_hold) && x.may_not_hold.length) lines.push(`Fixes that may not hold (computed from the kept reports): ${memCount(x.may_not_hold, "entry", "entries")}.`);
	if (Array.isArray(x.obsolete) && x.obsolete.length) lines.push(`Possibly obsolete (at least 90 days old, every plan older, no match in the kept history: reports 90 days, ledger 30 days; never retracted by itself): ${memCount(x.obsolete, "entry", "entries")}.`);
	if (kind === "weekly" && isObj(x.trials)) lines.push(...lessonTrialLines(x.trials));
	return { lines };
}

/**
 * RSI R1 Task 14 (spec section 9: "The weekly digest gains ... 'Lesson trials' rows (verdict counts, suspensions)"): fixed words,
 * counts and entry ids only (hurts and floor named by id, as they are the ones to look at). Built from the broker's trial words on
 * GET /v1/memory (digest-wire.ts lessonTrialsFacts), never from the eval folder, so nothing per case and nothing sealed. E4's
 * Brier figure, E1's lab lessons, E2's agreement, E3's lab lane and E5's interacting lessons are in the nightly's LOG.md line on
 * the Mac, not here (rulings T8a, T13a). "Suspended ... now": the list is the broker's current one, not the week's suspensions.
 */
function lessonTrialLines(t: LessonTrialsDigest): string[] {
	const n = (xs: unknown) => (Array.isArray(xs) ? xs.length : 0);
	const parts = [`${n(t.helps)} helps`, `${n(t.hurts)} hurts${n(t.hurts) ? ` (${memIds(t.hurts)})` : ""}`, `${n(t.floor)} floor${n(t.floor) ? ` (${memIds(t.floor)})` : ""}`,
		// Ruling F5: a floor seen only on too few sealed cases, named as such (ids only, no kind).
		...(n(t.sealed_floor) ? [`${n(t.sealed_floor)} sealed: floor (${memIds(t.sealed_floor as string[])})`] : []),
		`${n(t.unclear)} no clear effect`, ...(n(t.untested) ? [`${n(t.untested)} untested`] : []), ...(n(t.stale) ? [`${n(t.stale)} untested (stale)`] : []),
		...(n(t.changed) ? [`${n(t.changed)} untested (changed since tested)`] : []), ...(n(t.none) ? [`${n(t.none)} with no verdict`] : [])];
	const lines = [`Lesson trials (newest verdict per current entry): ${parts.join(", ")}.`];
	if (n(t.origin_unknown)) lines.push(`Origin unknown (the trial may include the incident the lesson came from): ${memCount(t.origin_unknown, "entry", "entries")}.`);
	if (Array.isArray(t.suspended)) lines.push(`Suspended by the trial rule now: ${t.suspended.length ? `${memCount(t.suspended, "entry", "entries")}` : "none"}.`);
	return lines;
}

/** The verdict words as a line says them. */
const VERDICT_WORDS: Record<string, string> = { nothing: "verdict nothing to do", watch: "verdict watch", act: "verdict act" };
const ALL_JUDGED = new Set<string>(JUDGED_SERIES);
/**
 * Roadmap 3.6 (Explain this): "Explanations" in the digest, in fixed words from keys, verdict words, times and counts only (the
 * lines pass whole to MCP, so no cause, evidence, note or item text can reach one).
 *   daily / since: each unusual stretch of the period (the departures list, judged series only) with its verdict, or "not
 *     explained"; and each fast rise whose marker falls in the period and that has a kept answer, with its verdict. A rise
 *     nobody explained cannot be listed here (the digest has no list of markers: only a kept answer names one).
 *   weekly: the tally "Explanations: N right, M wrong, K unrated.": ratings given in the period (by rated_at, the answer's time
 *     for rows from before it was stamped; final fix wave I1), and the answers kept in the period that have no rating.
 * Nothing to say (no source, no stretch, no rise, no kept answer) gives no section at all; an unreadable source gives one line.
 * Not one of the model's facts (SECTION_KEYS): verdict words are noise to its summary and it must not restate them.
 */
function explanationsPart(src: unknown, kind: DigestKind, from: number, to: number, stretches: { series: string; label: string; direction: "up" | "down"; since: number; hours: number; since_clamped?: true }[]): { explanations?: Section } {
	if (src === undefined) return {};
	const bad = problem(src, "object", "rows");
	if (bad) return { explanations: { lines: [unreadableLine("the explanations", bad)] } };
	const kept = ((src as ExplainDigest).rows).filter((r): r is ExplainRowFact => isObj(r) && str(r.key) && str(r.at) && r.status === "kept");
	const word = (r: ExplainRowFact | undefined) => (!r ? "not explained" : (r.verdict && VERDICT_WORDS[r.verdict]) || "explained, no clear verdict");
	const lines: string[] = [];
	if (kind === "weekly") {
		const ratedIn = (r: ExplainRowFact) => inWindow(ms(str(r.rated_at) ? r.rated_at : r.at), from, to);
		const right = kept.filter((r) => r.rating === "right" && ratedIn(r)).length, wrong = kept.filter((r) => r.rating === "wrong" && ratedIn(r)).length;
		const unrated = kept.filter((r) => r.rating !== "right" && r.rating !== "wrong" && inWindow(ms(r.at), from, to)).length;
		if (!(right + wrong + unrated)) return {};
		return { explanations: { lines: [`Explanations: ${right} right, ${wrong} wrong, ${unrated} unrated.`] } };
	}
	// A stretch's key is unusual:<series>:<up|down>:<start hour ms>; a departure that began before the broker's look-back
	// (since_clamped) has a true start that is not known here, so any kept answer of the same series and direction that starts at
	// or before it (and not more than 30 days earlier) is taken.
	const unusualRows = kept.map((r) => ({ r, m: /^unusual:([a-z0-9.]+):(up|down):(\d{1,15})$/.exec(r.key) })).filter((x) => x.m !== null);
	for (const u of stretches) {
		if (!ALL_JUDGED.has(u.series)) continue;
		const exact = unusualRows.find((x) => x.m![1] === u.series && x.m![2] === u.direction && Number(x.m![3]) === u.since);
		const clamped = u.since_clamped ? unusualRows.find((x) => x.m![1] === u.series && x.m![2] === u.direction && Number(x.m![3]) <= u.since && u.since - Number(x.m![3]) <= 30 * DAY) : undefined;
		lines.push(`${clean(u.label, 64)}: ${u.direction === "up" ? "high" : "low"} since ${u.since_clamped ? "at least " : ""}${when(u.since)} (${u.hours} h${u.since_clamped ? " or more" : ""}): ${word((exact ?? clamped)?.r)}.`);
	}
	const rises = kept.map((r) => ({ r, m: /^rise:(\d{1,15}):trend:(ctrl|inlet)$/.exec(r.key) })).filter((x) => x.m !== null && inWindow(Number(x.m[1]), from, to))
		.sort((a, b) => Number(a.m![1]) - Number(b.m![1]));
	for (const x of rises) lines.push(`Fast rise of the ${x.m![2] === "ctrl" ? "controller" : "inlet"} temperature at ${when(Number(x.m![1]))}: ${word(x.r)}.`);
	return lines.length ? { explanations: { lines: capLines(lines, "explanations") } } : {};
}

/** The stored spoken line (code only; the model never writes it). */
export function spokenDigestLine(d: Digest): string { return d.spoken; }

// ------------------------------------------------------------------------------------------------ model summary

/** The sections that are facts for the model. The weekly trends are left out (review minor 1): their twelve-week series put
 *  dozens of small numbers into the facts, which would let a wrong count in a model line pass the number check. */
const SECTION_KEYS = ["incidents", "changes", "waiting", "guests", "backups", "capacity", "coming_up", "unusual", "runway", "handled", "decisions"] as const;
const SECTION_LABELS: Record<string, string> = { incidents: "Incidents", changes: "Changes", waiting: "Waiting for the owner", guests: "Guests", backups: "Backups", capacity: "Capacity", coming_up: "Coming up",
	unusual: "Unusual", runway: "Runway", handled: "Handled without the owner", trends: "Trends over 12 weeks", decisions: "Decisions due" };
/** A section's lines as text for the facts, leaving out lines carried over as resolved (they are not facts of this window). */
const factLines = (sec: Section | undefined): string[] => (sec && Array.isArray(sec.lines) ? (sec.lines as unknown[]).filter((l) => !isResolved(l)).map(lineText).filter(Boolean) : []);

/** The digest's facts as plain text: the headline, then every section's lines. Also the fact-check's source of truth. */
function factsText(d: Digest): string {
	const h = d.headline;
	return [`Headline: ${h.incidents_opened ?? "unknown"} incident reports opened, ${h.incidents_closed ?? "unknown"} closed, ${h.serious ?? "unknown"} serious, ${h.approvals_waiting ?? "unknown"} approvals waiting, ${h.due_soon ?? "unknown"} items due soon.`,
		...SECTION_KEYS.filter((k) => d.sections[k]).flatMap((k) => [`${SECTION_LABELS[k]}:`, ...factLines(d.sections[k]).map((l) => `- ${l}`), ...(d.sections[k]!.note ? [`- (${d.sections[k]!.note})`] : [])])].join("\n");
}

/**
 * The prompt for the model's up-to-four-line summary: the digest's own facts and nothing else (no cause text, no guest
 * text; every string in it went through clean()). The answer goes through checkSummary(); the model gets no tools.
 */
export function summaryPrompt(d: Digest): string {
	return [
		`You write the short opening of an operations digest for a home-lab virtualisation host. The period runs from ${when(d.from)} to ${when(d.to)} local time.`,
		"Use ONLY the facts below. Write at most 4 short lines, plain British English, one sentence each, times in 24-hour form.",
		"Name only VMs, plans, reports, duties, storage repositories and numbers that appear in the facts. Give no causes and no advice.",
		"Answer with the lines only: no list markers, no headings.",
		"", "FACTS", factsText(d),
	].join("\n");
}

const ID_RE = /[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?/g;
const DATE_RE = /(?<![\d:])\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/g;
const TIME_RE = /(?<![\d:])\d{1,2}:\d{2}(?::\d{2})?(?!\d)/g;
/** Spelt-out numbers: units and teens, tens, and the scale words (hundred, thousand, million, dozen). */
const SMALL: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
	sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALE: Record<string, number> = { hundred: 100, thousand: 1000, million: 1_000_000, dozen: 12 };
const NUMWORD = [...Object.keys(SMALL), ...Object.keys(TENS), ...Object.keys(SCALE)].join("|");
/** A run of number words ("twenty-one", "two hundred and fifty", "a dozen"); not inside a hyphenated name (vm-one). */
const RUN_RE = new RegExp(`(?<![\\w-])(?:${NUMWORD})(?:[\\s-]+(?:and[\\s-]+)?(?:${NUMWORD}))*(?!\\w)`, "gi");
/** "one" alone is a count only before a counted noun (so "one of them" is not a number). */
const ONE_NOUN = /(?<![\w-])one (?:incident|incidents|outage|outages|plan|plans|approval|approvals|guest|guests|vm|vms|report|reports|alert|alerts|backup|backups|job|jobs|day|days|hour|hours|minute|minutes|week|weeks|repository|repositories|sensor|sensors|update|updates)(?!\w)/i;

/** The values of one run of number words: "twenty-one" 21, "two hundred and fifty" 250, "two dozen" 24, "one and two" 1 and 2. */
function runValues(run: string): number[] {
	const out: number[] = [];
	let total = 0, cur = 0, last: "none" | "small" | "teen" | "tens" | "scale" = "none";
	const flush = () => { if (last !== "none") out.push(total + cur); total = 0; cur = 0; last = "none"; };
	for (const w of run.toLowerCase().split(/[\s-]+/).filter(Boolean)) {
		if (w === "and") { if (last !== "scale") flush(); continue; }
		if (w in SMALL) { const teen = SMALL[w] >= 10; if (last === "small" || last === "teen" || (last === "tens" && teen)) flush(); cur += SMALL[w]; last = teen ? "teen" : "small"; }
		else if (w in TENS) { if (last === "small" || last === "teen" || last === "tens") flush(); cur += TENS[w]; last = "tens"; }
		else if (w === "dozen") { cur = (cur || 1) * 12; last = "scale"; }
		else if (w === "hundred") { cur = (cur || 1) * 100; last = "scale"; }
		else { total += (cur || 1) * SCALE[w]; cur = 0; last = "scale"; }
	}
	flush();
	return out;
}
/** An identifier-shaped token: has a letter and a digit, hyphen or underscore (vm-alpha, p-abc123, vm_clean_reboot). */
const isIdent = (t: string) => /[A-Za-z]/.test(t) && /[-_\d]/.test(t);

/** The identifiers, times and numbers a text names. Times, spelt-out numbers and identifiers are taken out in that order before the digits are read. */
function namedIn(text: string): { ids: Set<string>; times: Set<string>; nums: Set<number> } {
	const ids = new Set<string>(), times = new Set<string>(), nums = new Set<number>();
	// Dates ("11 Dec") are taken out first and kept with the times: a day of the month must not vouch for a count of 11.
	let rest = text.replace(DATE_RE, (m) => { times.add(m.toLowerCase().replace(/\s+/g, " ")); return " "; }).replace(TIME_RE, (m) => { const [h, mi] = m.split(":"); times.add(`${Number(h)}:${mi}`); return " "; });
	if (ONE_NOUN.test(rest)) nums.add(1);
	rest = rest.replace(RUN_RE, (run) => { if (run.toLowerCase() !== "one") for (const v of runValues(run)) nums.add(v); return " "; });
	rest = rest.replace(ID_RE, (t) => { if (isIdent(t)) { ids.add(t.toLowerCase()); return " "; } return t; });
	for (const m of rest.matchAll(/\d+(?:\.\d+)?/g)) nums.add(Number(m[0]));
	return { ids, times, nums };
}

/**
 * Fact-check of the model's summary lines (the same discipline as the incident reports' cause lines; it calls their shared
 * `basicLineProblem` text checks, `dutyMatchers` and `token`, and the same duty lists). Keeps at most SUMMARY_LINES_MAX
 * lines; drops, with a FIXED reason (never the line's own text), any line that fails the basic text checks, or names an
 * identifier (a VM, plan, report, SR or verb: anything with a digit, hyphen or underscore), a clock time, a number (digits or
 * spelt out at any size: "eleven", "twenty-one", "a hundred", "a dozen"; "one" only before a counted noun) or a duty that the
 * digest's facts do not hold, or claims a backup result (failed / fine) that the backups section does not show.
 * Limits: a plain-word VM name that is in no list cannot be told from an ordinary word and passes; an ordinary hyphenated
 * word ("well-known") looks like an identifier and is dropped (the safe side). Storage claims are NOT matched beyond their
 * numbers and names: the storage wording is a forecast sentence with many valid readings ("filling", "fine"), so a
 * qualitative match would drop correct lines; the figures in them are checked.
 */
export function checkSummary(lines: unknown, d: Digest): { kept: string[]; dropped: { count: number; reasons: string[] } } {
	const kept: string[] = [], reasons = new Set<string>();
	let count = 0;
	const drop = (why: string) => { count++; reasons.add(why); };
	if (!Array.isArray(lines)) return { kept, dropped: { count: 1, reasons: ["the summary was not a list of lines"] } };
	const text = `${factsText(d)}\n${d.spoken}`, lower = text.toLowerCase();
	const facts = namedIn(text);
	for (const k of Object.values(d.headline)) if (typeof k === "number") facts.nums.add(k);
	// A duty counts as vouched for when its word appears in the facts (the digest's lines are the only facts there are).
	const present = new Set([...DUTIES_DISTINCT, ...DUTIES_ORDINARY].filter((x) => token(x).test(lower)));
	const dutyRes = dutyMatchers(present);
	// Duty words that differ from the duty name ("log sweep") are named by their own phrase.
	const phrases = Object.values(DUTY_WORDS).filter((w) => /\s/.test(w) && !token(w).test(lower)).map(token);
	// The backups' result as the digest shows it: "failed" (a job line says so), "fine", or unknown (unreadable, no jobs).
	const bl = factLines(d.sections.backups);
	const backups: "failed" | "fine" | "unknown" = bl.some((l) => /^Backup job .* failed/.test(l)) ? "failed" : bl.some((l) => /^Backups fine/.test(l)) ? "fine" : "unknown";
	const n = Math.min(lines.length, SUMMARY_EXAMINE_MAX);
	for (let i = 0; i < n; i++) {
		const l = lines[i] as unknown, basic = basicLineProblem(l, SUMMARY_LINE_MAX);
		if (basic) { drop(basic); continue; }
		const line = l as string, named = namedIn(line);
		if ([...named.ids].some((t) => !facts.ids.has(t))) { drop("named a name or id the facts do not hold"); continue; }
		if ([...named.times].some((t) => !facts.times.has(t))) { drop("named a time the facts do not hold"); continue; }
		if ([...named.nums].some((x) => !facts.nums.has(x))) { drop("named a number the facts do not hold"); continue; }
		if (dutyRes.some((re) => re.test(line)) || phrases.some((re) => re.test(line))) { drop("named a duty the facts do not hold"); continue; }
		if (/\bbackups?\b/i.test(line)) {
			const denies = /\b(?:no|not|without|never|none)\b[^.;]*\bfail/i.test(line), fails = /\bfail/i.test(line) && !denies, fine = denies || /\b(?:fine|ok|healthy|succe)/i.test(line);
			if ((fails && backups !== "failed") || (fine && !fails && backups !== "fine")) { drop("claimed a backup result the facts do not show"); continue; }
		}
		if (kept.length >= SUMMARY_LINES_MAX) { drop(`more than ${SUMMARY_LINES_MAX} lines`); continue; }
		kept.push(line.trim());
	}
	if (lines.length > n) { count += lines.length - n; reasons.add("more lines not examined"); }
	return { kept, dropped: { count, reasons: [...reasons] } };
}
