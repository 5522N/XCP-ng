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
import { DUTY_WORDS, num, token, UNSHOWABLE } from "./reports-insight.ts";

// ------------------------------------------------------------------------------------------------ types

export type DigestKind = "daily" | "weekly" | "since";
/** A source the wiring could not read (broker down, 503 "metrics off", malformed answer): the reason, in the wiring's words. */
export type Unreadable = { unreadable: string };
type Src<T> = T | Unreadable;
/** A history list; `kept_from` (ISO) is set when the store does not reach back over the whole window (spec ruling 5). */
export type Listed<T> = { items: T[]; kept_from?: string };

export type PlanRow = { id: string; verb: string; vm?: string; status: string; at: string; approver?: string };
export type CapacityTemp = { min: number | null; max: number | null; mean: number | null; prev_mean: number | null; change: number | null; note?: string };
/** `/v1/capacity` (Task 1), consumed only as data. */
export type Capacity = {
	version: 1; from: string; to: string;
	temperature: { inlet: CapacityTemp | null; cpu1: CapacityTemp | null; cpu2: CapacityTemp | null; ctrl: CapacityTemp | null };
	ram: { total_gib: number; configured_gib: number; measured_gib: number; headroom_gib: number } | { why: string };
	vcpu: { host_threads: number; vm_vcpus: number; ratio: number; cpu_p95: number } | { why: string };
	storage: { name: string; uuid: string; size_gib: number; used_gib: number; used_pct: number; allocated_gib: number;
		forecast: { growth_per_day: number | null; days_to_full: number | null; note?: string } }[];
	watts: { meter: number | null; why?: string };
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
	/** Plans awaiting the owner's Touch ID. */
	waiting: Src<{ plans: { id: string; verb: string }[] }>;
	/** Plans held for quiet hours (`held_until`, ISO). */
	heldPlans: Src<{ id: string; verb: string; held_until: string }[]>;
	/** Open ledger entries not acknowledged (one per recurring alert, with its duty). */
	ledgerOpen: Src<{ duty: string }[]>;
	/** Duty ids whose status is not ok now. */
	dutiesNotOk: Src<string[]>;
	/** /v1/availability per non-sandbox VM: class is planned | unplanned | unexplained. */
	availability: Src<{ vms: { vm: string; up_pct: number | null; outages: { class: string; minutes: number }[] }[] }>;
	/** /v1/availability/arc-gaps. */
	arcGaps: Src<{ gaps: { vm: string; minutes: number }[] }>;
	/** /v1/backups: last result per job. */
	backups: Src<{ jobs: { name: string; ok: boolean; at?: string }[] }>;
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
};

export type Section = { lines: string[]; note?: string };
export type Digest = {
	version: 1; kind: DigestKind; from: number; to: number; built: string;
	/** A count is null when its source could not be read. due_soon counts the coming-up items inside COMING_DAYS. */
	headline: { incidents_opened: number | null; incidents_closed: number | null; serious: number | null; approvals_waiting: number | null; due_soon: number | null };
	sections: { incidents: Section; changes: Section; waiting: Section; guests: Section; backups: Section; capacity: Section; coming_up: Section };
	spoken: string;
	summary: { lines: string[]; dropped: { count: number; reasons: string[] } } | null;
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

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const str = (x: unknown): x is string => typeof x === "string";
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const ms = (s: unknown): number => (str(s) ? Date.parse(s) : NaN);
/** Text for a line: control and format characters to spaces, whitespace collapsed, cut (guest text can reach a reason). */
const clean = (x: unknown, max = 80): string => String(x ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
/** A number without a trailing ".0" and at most one decimal. */
const fmt = (n: number): string => String(Math.round(n * 10) / 10);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Local date and time, 24-hour ("11 Dec 14:10"). A new formatter per call: the zone may be set after module load. */
function when(t: number): string {
	if (!Number.isFinite(t)) return "an unknown time";
	return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t)).replace(/,/g, "");
}
/** A date-only ISO string as "Wed 16 Dec" (UTC, so the date never shifts with the zone). */
function dayOf(iso: string): string {
	const t = Date.parse(iso);
	return Number.isFinite(t) ? new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(t)).replace(/,/g, "") : clean(iso);
}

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
		const kind = r.kind === "serious" ? "Serious" : r.kind === "maintenance" ? "Maintenance" : "Standard";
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
	else { const ps = (src.waiting as { plans: { id: string; verb: string }[] }).plans.filter(isObj); approvals = ps.length;
		for (const p of ps) lines.push(`Plan ${clean(p.id, 40)} (${clean(p.verb, 40)}) waits for your Touch ID`); }
	const hb = problem(src.heldPlans, "array");
	if (hb) { lines.push(unreadableLine("plans held for quiet hours", hb)); anyBad = true; }
	else { const hs = (src.heldPlans as { id: string; verb: string; held_until: string }[]).filter(isObj); held = hs.length;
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

function guestsOf(src: DigestSources): { section: Section; unplanned: number | null } {
	const lines: string[] = [];
	let unplanned: number | null = null;
	const ab = problem(src.availability, "object", "vms"), gb = problem(src.arcGaps, "object", "gaps");
	let allUp = "";
	if (ab) lines.push(unreadableLine("guest availability", ab));
	else {
		const vms = (src.availability as { vms: { vm: string; up_pct: number | null; outages: { class: string; minutes: number }[] }[] }).vms.filter(isObj);
		unplanned = 0;
		const rows: string[] = [];
		for (const v of vms) {
			const outs = Array.isArray(v.outages) ? v.outages.filter(isObj) : [];
			unplanned += outs.filter((o) => o.class === "unplanned" || o.class === "unexplained").length;
			if (!outs.length && !(isNum(v.up_pct) && v.up_pct < 100)) continue;
			const byClass = new Map<string, number>();
			for (const o of outs) byClass.set(clean(o.class, 20), (byClass.get(clean(o.class, 20)) ?? 0) + (isNum(o.minutes) ? o.minutes : 0));
			rows.push(`${clean(v.vm, 63)}: ${isNum(v.up_pct) ? `${fmt(v.up_pct)} % up` : "uptime unknown"}${[...byClass].map(([c, m]) => `; ${c} ${fmt(m)} min`).join("")}`);
		}
		lines.push(...capLines(rows, "guests"));
		if (!rows.length) allUp = vms.length ? `All ${plural(vms.length, "guest")} up for the whole period` : "No guest availability recorded";
	}
	if (gb) lines.push(unreadableLine("Arc gaps", gb));
	else {
		const gaps = (src.arcGaps as { gaps: { vm: string; minutes: number }[] }).gaps.filter(isObj);
		if (!gaps.length) { if (allUp) { lines.push(`${allUp}, no Arc gaps.`); allUp = ""; } }
		else lines.push(...capLines(gaps.map((g) => `Arc gap: ${clean(g.vm, 63)}, ${isNum(g.minutes) ? fmt(g.minutes) : "?"} min`), "Arc gaps"));
	}
	if (allUp) lines.unshift(`${allUp}.`);
	return { section: { lines }, unplanned };
}

function backupsOf(src: DigestSources): { section: Section; state: "fine" | "failed" | "unknown"; failed: number } {
	const b = problem(src.backups, "object", "jobs");
	if (b) return { section: { lines: [unreadableLine("backups", b)] }, state: "unknown", failed: 0 };
	const jobs = (src.backups as { jobs: { name: string; ok: boolean; at?: string }[] }).jobs.filter(isObj);
	if (!jobs.length) return { section: { lines: ["No backup jobs reported."] }, state: "unknown", failed: 0 };
	const failed = jobs.filter((j) => j.ok !== true);
	const lines = failed.map((j) => `Backup job ${clean(j.name, 63)} failed${j.at ? ` (last result ${when(ms(j.at))})` : ""}`);
	if (!failed.length) lines.push(`Backups fine: ${plural(jobs.length, "job")}, last ${jobs.length === 1 ? "result" : "results"} ok.`);
	else if (jobs.length > failed.length) lines.push(`${plural(jobs.length - failed.length, "other job")} fine.`);
	return { section: { lines: capLines(lines, "jobs") }, state: failed.length ? "failed" : "fine", failed: failed.length };
}

const SENSORS: [keyof Capacity["temperature"], string][] = [["inlet", "inlet"], ["cpu1", "CPU 1"], ["cpu2", "CPU 2"], ["ctrl", "storage controller"]];
/** One storage repository's forecast in words. A note from the broker ("not enough history") wins; no division here. */
function forecastWords(f: Capacity["storage"][number]["forecast"] | undefined): string {
	if (!isObj(f)) return "not enough history";
	if (str(f.note) && f.note) return clean(f.note, 60);
	if (!isNum(f.growth_per_day)) return "not enough history";
	if (!isNum(f.days_to_full)) return f.growth_per_day > 0 ? "no fill date yet" : "not filling";
	return `full in about ${plural(Math.max(0, Math.round(f.days_to_full)), "day")} at ${fmt(f.growth_per_day)} GiB a day`;
}

function capacityOf(src: DigestSources, weekly: boolean): { section: Section; storage: "risk" | "fine" | "unknown"; riskDays: number } {
	const b = problem(src.capacity, "object");
	if (b) return { section: { lines: [`Capacity unavailable: ${b}.`] }, storage: "unknown", riskDays: 0 };
	const c = src.capacity as Capacity, lines: string[] = [];
	const temp = isObj(c.temperature) ? c.temperature : null;
	const have = SENSORS.filter(([k]) => temp && isObj(temp[k]) && (isNum(temp[k]!.mean) || isNum(temp[k]!.max)));
	lines.push(have.length ? `Temperature, mean and highest: ${have.map(([k, label]) => { const t = temp![k]!; return `${label} ${isNum(t.mean) ? fmt(t.mean) : "no data"} and ${isNum(t.max) ? fmt(t.max) : "no data"} C`; }).join("; ")}.` : "Temperature: no readings in the period.");
	const ram = c.ram as Record<string, unknown> | undefined;
	lines.push(isObj(ram) && isNum(ram.total_gib) ? `RAM: ${fmt(ram.configured_gib as number)} of ${fmt(ram.total_gib)} GiB configured, ${fmt(ram.measured_gib as number)} GiB in use, ${fmt(ram.headroom_gib as number)} GiB headroom.`
		: `RAM: unavailable${isObj(ram) && str(ram.why) ? ` (${clean(ram.why)})` : ""}.`);
	const cpu = c.vcpu as Record<string, unknown> | undefined;
	lines.push(isObj(cpu) && isNum(cpu.host_threads) ? `vCPU: ${fmt(cpu.vm_vcpus as number)} on ${fmt(cpu.host_threads)} host threads (${fmt(cpu.ratio as number)} to 1), host CPU 95th percentile ${fmt(cpu.cpu_p95 as number)} %.`
		: `vCPU: unavailable${isObj(cpu) && str(cpu.why) ? ` (${clean(cpu.why)})` : ""}.`);
	const srs = (Array.isArray(c.storage) ? c.storage : []).filter(isObj);
	if (!weekly) lines.push(srs.length ? `Storage: ${srs.map((s) => `${clean(s.name, 40)} ${fmt(s.used_pct)} % used (${forecastWords(s.forecast)})`).join("; ")}.` : "Storage: no repositories reported.");
	const w = c.watts;
	lines.push(isObj(w) && isNum(w.meter) ? `Power: ${fmt(w.meter)} W.` : `Power: ${isObj(w) && str(w.why) ? clean(w.why) : "no meter"}.`);
	if (weekly) {
		// The week's extras: the temperature change against the week before (null = "no earlier data", never 0), then the
		// storage forecast as one row per repository.
		lines.push(`Temperature change on the previous week: ${SENSORS.filter(([k]) => temp && isObj(temp[k])).map(([k, label]) => { const t = temp![k]!;
			return `${label} ${isNum(t.change) ? `${t.change > 0 ? "+" : ""}${fmt(t.change)} C` : clean(t.note || "no earlier data", 40)}`; }).join("; ") || "no earlier data"}.`);
		if (!srs.length) lines.push("Storage forecast: no repositories reported.");
		for (const s of srs) lines.push(`Storage forecast, ${clean(s.name, 40)}: ${fmt(s.used_gib)} of ${fmt(s.size_gib)} GiB used (${fmt(s.used_pct)} %), ${fmt(s.allocated_gib)} GiB allocated, ${forecastWords(s.forecast)}.`);
	}
	// The spoken line's storage verdict: "risk" when any repository fills within thirty days, "fine" only when EVERY
	// repository has a real forecast (a number for growth) that is far off or flat; anything else says nothing.
	const days = srs.filter((s) => isObj(s.forecast) && isNum(s.forecast.days_to_full)).map((s) => s.forecast.days_to_full as number);
	const known = srs.length > 0 && srs.every((s) => isObj(s.forecast) && isNum(s.forecast.growth_per_day));
	const near = days.filter((d) => d < 30);
	return { section: { lines }, storage: near.length ? "risk" : known ? "fine" : "unknown", riskDays: near.length ? Math.max(0, Math.round(Math.min(...near))) : 0 };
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
	if (!lines.length) lines.push(`Nothing due in the next ${COMING_DAYS} days.`);
	return { section: { lines: capLines(lines, "items") }, due };
}

// ------------------------------------------------------------------------------------------------ spoken line

const PREFIX: Record<DigestKind, string> = { daily: "Since yesterday", weekly: "This week", since: "Since you last looked" };
type Part = { full: string; short?: string };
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
	const total = (w.approvals ?? 0) + (w.held ?? 0) + (w.alerts ?? 0) + duties.length;
	if (total) short.push(`${num(total)} ${total === 1 ? "item" : "items"} waiting`);
	if (bits.length) parts.push({ full: bits.join(", "), short: short[0] });
	else if (w.anyBad) parts.push({ full: "waiting items unknown" });
	else parts.push({ full: "nothing waiting" });
	// guests
	if (g.unplanned) parts.push({ full: `${num(g.unplanned)} unplanned ${g.unplanned === 1 ? "outage" : "outages"}`, short: "unplanned outages" });
	// backups
	parts.push({ full: bk.state === "fine" ? "backups fine" : bk.state === "failed" ? `${num(bk.failed)} backup ${bk.failed === 1 ? "job" : "jobs"} failed` : "backups unknown", short: bk.state === "failed" ? "backups failed" : undefined });
	// storage
	if (cap.storage === "risk") parts.push({ full: `storage full in about ${num(cap.riskDays)} ${cap.riskDays === 1 ? "day" : "days"}`, short: "storage filling" });
	else if (cap.storage === "fine") parts.push({ full: "storage fine for thirty days", short: "storage fine" });
	const build = (use: (p: Part) => string, n: number) => `${PREFIX[kind]}: ${parts.slice(0, n).map(use).join("; ")}.`;
	for (const use of [(p: Part) => p.full, (p: Part) => p.short ?? p.full]) {
		for (let n = parts.length; n >= 1; n--) { const line = build(use, n); if (wc(line) < SPOKEN_MAX_WORDS) return line; }
	}
	return `${PREFIX[kind]}: see the digest.`;
}

// ------------------------------------------------------------------------------------------------ buildDigest

/**
 * Build a digest from facts. `built` (epoch ms) defaults to the window's end: this module has no clock, the wiring passes
 * the real build time. The sources are read, never changed.
 */
export function buildDigest(kind: DigestKind, from: number, to: number, src: DigestSources, built: number = to): Digest {
	const s = (isObj(src) ? src : {}) as DigestSources;
	const inc = incidentsOf(s, from, to), w = waitingOf(s), g = guestsOf(s), bk = backupsOf(s), cap = capacityOf(s, kind === "weekly"), up = comingUpOf(s, to);
	const waitingSection = w.section;
	return {
		version: 1, kind, from, to, built: new Date(built).toISOString(),
		headline: { incidents_opened: inc.opened, incidents_closed: inc.closed, serious: inc.serious, approvals_waiting: w.approvals, due_soon: up.due },
		sections: { incidents: inc.section, changes: changesOf(s, from, to), waiting: waitingSection, guests: g.section, backups: bk.section, capacity: cap.section, coming_up: up.section },
		spoken: spokenOf(kind, inc, w, g, bk, cap),
		summary: null,
	};
}

/** The stored spoken line (code only; the model never writes it). */
export function spokenDigestLine(d: Digest): string { return d.spoken; }

// ------------------------------------------------------------------------------------------------ model summary

const SECTION_KEYS = ["incidents", "changes", "waiting", "guests", "backups", "capacity", "coming_up"] as const;
const SECTION_LABELS: Record<string, string> = { incidents: "Incidents", changes: "Changes", waiting: "Waiting for the owner", guests: "Guests", backups: "Backups", capacity: "Capacity", coming_up: "Coming up" };

/** The digest's facts as plain text: the headline, then every section's lines. Also the fact-check's source of truth. */
function factsText(d: Digest): string {
	const h = d.headline;
	return [`Headline: ${h.incidents_opened ?? "unknown"} incident reports opened, ${h.incidents_closed ?? "unknown"} closed, ${h.serious ?? "unknown"} serious, ${h.approvals_waiting ?? "unknown"} approvals waiting, ${h.due_soon ?? "unknown"} items due soon.`,
		...SECTION_KEYS.flatMap((k) => [`${SECTION_LABELS[k]}:`, ...d.sections[k].lines.map((l) => `- ${l}`), ...(d.sections[k].note ? [`- (${d.sections[k].note})`] : [])])].join("\n");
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
const TIME_RE = /(?<![\d:])\d{1,2}:\d{2}(?::\d{2})?(?!\d)/g;
/** Number words the check reads: two to ten always, "one" only before a counted noun (so "one of them" is not a count). */
const WORD_NUM: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const ONE_NOUN = /\bone (?:incident|incidents|outage|outages|plan|plans|approval|approvals|guest|guests|vm|vms|report|reports|alert|alerts|backup|backups|job|jobs|day|days|hour|hours|minute|minutes|week|weeks|repository|repositories|sensor|sensors|update|updates)\b/gi;
/** An identifier-shaped token: has a letter and a digit, hyphen or underscore (vm-alpha, p-abc123, vm_clean_reboot). */
const isIdent = (t: string) => /[A-Za-z]/.test(t) && /[-_\d]/.test(t);
/** Duties named plainly anywhere (rarely ordinary words), then the ordinary-word ones that count only as "<name> duty". */
const DUTIES_DISTINCT = ["backups", "patching", "sandboxes", "guard", "autopilot", "hardware", "firmware", "inventory", "log sweep"];
const DUTIES_ORDINARY = ["health", "storage", "logs", "self"];

/** The identifiers, times and numbers a text names. Times and identifiers are taken out before the numbers are read. */
function namedIn(text: string): { ids: Set<string>; times: Set<string>; nums: Set<number> } {
	const ids = new Set<string>(), times = new Set<string>(), nums = new Set<number>();
	let rest = text.replace(TIME_RE, (m) => { const [h, mi] = m.split(":"); times.add(`${Number(h)}:${mi}`); return " "; });
	rest = rest.replace(ID_RE, (t) => { if (isIdent(t)) { ids.add(t.toLowerCase()); return " "; } return t; });
	for (const m of rest.matchAll(/\d+(?:\.\d+)?/g)) nums.add(Number(m[0]));
	for (const m of rest.toLowerCase().matchAll(/\b(two|three|four|five|six|seven|eight|nine|ten)\b/g)) nums.add(WORD_NUM[m[1]]);
	if (ONE_NOUN.test(rest)) nums.add(1);
	ONE_NOUN.lastIndex = 0;
	return { ids, times, nums };
}

/**
 * Fact-check of the model's summary lines (the same discipline as the incident reports' cause lines, and it reuses their
 * `token` matcher, `DUTY_WORDS` and control-character test). Keeps at most SUMMARY_LINES_MAX lines; drops, with a FIXED
 * reason (never the line's own text), any line that is not text, is empty, too long, holds a control or format character,
 * has no letter, names an identifier (a VM, plan, report, SR or verb: anything with a digit, hyphen or underscore), a time,
 * a number (digits, "two" to "ten", "one" before a counted noun) or a duty that the digest's facts do not hold.
 * Limit (as for cause lines): a plain-word VM name that is in no list cannot be told from an ordinary word and passes; an
 * ordinary hyphenated word ("well-known") looks like an identifier and is dropped, which errs on the safe side.
 */
export function checkSummary(lines: unknown, d: Digest): { kept: string[]; dropped: { count: number; reasons: string[] } } {
	const kept: string[] = [], reasons = new Set<string>();
	let count = 0;
	const drop = (why: string) => { count++; reasons.add(why); };
	if (!Array.isArray(lines)) return { kept, dropped: { count: 1, reasons: ["the summary was not a list of lines"] } };
	const text = `${factsText(d)}\n${d.spoken}`, lower = text.toLowerCase();
	const facts = namedIn(text);
	for (const k of Object.values(d.headline)) if (typeof k === "number") facts.nums.add(k);
	const n = Math.min(lines.length, SUMMARY_EXAMINE_MAX);
	for (let i = 0; i < n; i++) {
		const l = lines[i] as unknown;
		if (!str(l)) { drop("not text"); continue; }
		if (!l.trim()) { drop("empty"); continue; }
		if (l.length > SUMMARY_LINE_MAX) { drop(`too long (over ${SUMMARY_LINE_MAX} characters)`); continue; }
		if (UNSHOWABLE.test(l)) { drop("holds a control or format character"); continue; }
		if (!/\p{L}/u.test(l)) { drop("has no letters"); continue; }
		const named = namedIn(l);
		if ([...named.ids].some((t) => !facts.ids.has(t))) { drop("named a name or id the facts do not hold"); continue; }
		if ([...named.times].some((t) => !facts.times.has(t))) { drop("named a time the facts do not hold"); continue; }
		if ([...named.nums].some((x) => !facts.nums.has(x))) { drop("named a number the facts do not hold"); continue; }
		const duty = DUTIES_DISTINCT.some((x) => token(x).test(l) && !token(x).test(lower))
			|| [...DUTIES_DISTINCT, ...DUTIES_ORDINARY].some((x) => new RegExp(`(?:\\b${x}\\s+duty|\\bduty[\\s:=]+${x})\\b`, "i").test(l) && !token(x).test(lower));
		if (duty) { drop("named a duty the facts do not hold"); continue; }
		if (kept.length >= SUMMARY_LINES_MAX) { drop(`more than ${SUMMARY_LINES_MAX} lines`); continue; }
		kept.push(l.trim());
	}
	if (lines.length > n) { count += lines.length - n; reasons.add("more lines not examined"); }
	return { kept, dropped: { count, reasons: [...reasons] } };
}
