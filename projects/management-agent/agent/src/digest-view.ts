// digest-view.ts: the shapes the digest's surfaces get (roadmap 2.4 + 2.8, Task 5; spec
// docs/superpowers/specs/2026-12-12-digest-capacity-design.md, "Console" and "Session start").
//
// PURE: a stored or live digest (digest.ts Digest, digest-wire.ts SinceDigest) in, a plain JSON view out. No clock, no I/O;
// importing it starts nothing. Two views:
//   digestConsoleView   the console's Digest tab and `cli.ts digest` (through /api/view/digest): every fact, the spoken
//                       line and the model's summary lines (each one was fact-checked in code by checkSummary)
//   digestMcpView       agent_digest: the same facts and spoken line, but the model's summary as LINE LENGTHS only (the
//                       same rule as the incident reports' cause lines over MCP; spec "Session start"). The section lines
//                       are built by code from broker facts (ruling C), so they go whole.
// Generic over the sections object: the spec's seven sections come first in the spec's order, then any later section
// (Task 6b adds unusual, runway, handled, trends, decisions) in a fixed order, then anything unknown in the order stored.
// A line may be a plain string (Task 3) or `{ text, mark }` (Task 6b's new / open / resolved marker); both are read.
// A malformed stored digest (an older or hand-edited file) never throws: odd sections and lines are skipped.
//
// Times: the label is in LOCAL time (the container's TZ, Europe/London, or `tz`), 24-hour, written as Intersect writes
// dates ("2026.12.12 09:00"), because a digest's window is a local one (09:00 local). A weekly digest is labelled "week to
// Monday <date>": its file is named by the ISO week of its END Monday (digest-wire.ts), which is not the week it covers,
// so the week number alone would mislead (Task 4 review, minor 2).
import type { Digest } from "./digest.ts";

export type ViewLine = { text: string; mark?: string };
export type ViewSection = { key: string; label: string; lines: ViewLine[]; note?: string };

/** Section order and labels: the spec's seven, then Task 6b's (start_here is a session list, never a section here). */
// Roadmap 3.2: the audit trail's anchor last (a stored digest from before it has no such section: it is simply not shown).
// Roadmap 3.3 Task 5: the incident memory's section after it (ids and counts only).
const ORDER = ["incidents", "changes", "waiting", "guests", "backups", "capacity", "coming_up", "unusual", "runway", "handled", "trends", "decisions", "audit", "memory", "explanations"];
const LABELS: Record<string, string> = { incidents: "Incidents", changes: "Changes", waiting: "Waiting for you", guests: "Guests", backups: "Backups", capacity: "Capacity",
	coming_up: "Coming up", unusual: "Unusual", runway: "Runway", handled: "Handled without you", trends: "Trends", decisions: "Decisions due", audit: "Audit trail", memory: "Incident memory", explanations: "Explanations" };
/** Lines and notes are cut here (digest.ts already cleans and cuts them; this only bounds a hand-edited file). */
const LINE_MAX = 400, LINES_MAX = 60;
/** Stored digest ids (digest-wire.ts ID_RE). */
export const DIGEST_ID_RE = { daily: /^\d{4}-\d{2}-\d{2}$/, weekly: /^\d{4}-W\d{2}$/ } as const;
/** The local hour a digest is due (digest-wire.ts DUE_HOUR; repeated so this module imports nothing with a store). */
const DUE = "09:00";

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
/** Control and format characters to spaces, cut: the view's text never carries a control character. */
const clip = (s: unknown, n = LINE_MAX) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g, " ").trim().slice(0, n);

/** "2026.12.12 09:00" (local, 24-hour) for an epoch-ms time, or "" when it is not one. */
export function localStamp(ms: unknown, tz?: string): string {
	if (!isNum(ms)) return "";
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
		.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
	return `${p.year}.${p.month}.${p.day} ${p.hour}:${p.minute}`;
}
const iso = (ms: unknown) => (isNum(ms) ? new Date(ms).toISOString() : null);

/** The Monday (YYYY-MM-DD) of an ISO week id "YYYY-Www": week 1 is the week holding 4 January. null for a malformed id. */
export function weekMonday(id: string): string | null {
	const m = /^(\d{4})-W(\d{2})$/.exec(String(id));
	if (!m || +m[2] < 1 || +m[2] > 53) return null;
	const jan4 = Date.UTC(+m[1], 0, 4), wd = new Date(jan4).getUTCDay() || 7; // Monday 1 .. Sunday 7
	return new Date(jan4 - (wd - 1) * 86_400_000 + (+m[2] - 1) * 7 * 86_400_000).toISOString().slice(0, 10);
}
const dotted = (ymd: string) => ymd.replace(/-/g, ".");

/** The picker's label for a stored id: "day to 2026.12.12 09:00" or "week to Monday 2026.12.14". */
export function digestItemLabel(kind: "daily" | "weekly", id: string): string {
	if (kind === "daily") return DIGEST_ID_RE.daily.test(id) ? `day to ${dotted(id)} ${DUE}` : clip(id, 40);
	const mon = weekMonday(id);
	return mon ? `week to Monday ${dotted(mon)}` : clip(id, 40);
}

/** A digest's label from its own window: by its local end for daily and weekly, by its start for the live view. */
function labelOf(kind: string, from: unknown, to: unknown, tz?: string): string {
	if (kind === "daily") return isNum(to) ? `day to ${localStamp(to, tz)}` : "day (window unknown)";
	if (kind === "weekly") return isNum(to) ? `week to Monday ${localStamp(to, tz).slice(0, 10)}` : "week (window unknown)";
	return isNum(from) ? `since ${localStamp(from, tz)}` : "since (window unknown)";
}

function lineOf(l: unknown): ViewLine | null {
	if (typeof l === "string") return l.trim() ? { text: clip(l) } : null;
	if (isObj(l) && typeof l.text === "string" && l.text.trim()) return typeof l.mark === "string" && /^[a-z ]{1,20}$/.test(l.mark) ? { text: clip(l.text), mark: l.mark } : { text: clip(l.text) };
	return null;
}
/** Every section of the digest in display order, as { key, label, lines, note }. */
function sectionsOf(d: Record<string, unknown>): ViewSection[] {
	const s = isObj(d.sections) ? d.sections : {};
	const keys = [...ORDER.filter((k) => Object.hasOwn(s, k)), ...Object.keys(s).filter((k) => !ORDER.includes(k) && /^[a-z][a-z0-9_]{0,30}$/.test(k))];
	const out: ViewSection[] = [];
	for (const k of keys) {
		const sec = s[k];
		if (!isObj(sec) || !Array.isArray(sec.lines)) continue;
		const lines = sec.lines.slice(0, LINES_MAX).map(lineOf).filter((x): x is ViewLine => x !== null);
		const v: ViewSection = { key: k, label: LABELS[k] ?? k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()), lines };
		if (typeof sec.note === "string" && sec.note.trim()) v.note = clip(sec.note);
		out.push(v);
	}
	return out;
}
const HEADLINE = ["incidents_opened", "incidents_closed", "serious", "approvals_waiting", "due_soon"] as const;
/** The headline counts; a count that is not a number is null ("unknown"), never 0. */
function headlineOf(d: Record<string, unknown>) {
	const h = isObj(d.headline) ? d.headline : {};
	return Object.fromEntries(HEADLINE.map((k) => [k, isNum(h[k]) ? h[k] : null])) as Record<(typeof HEADLINE)[number], number | null>;
}
function summaryOf(d: Record<string, unknown>): { lines: string[]; dropped: { count: number; reasons: string[] } } | null {
	const s = d.summary;
	if (!isObj(s)) return null;
	const lines = Array.isArray(s.lines) ? s.lines.filter((l): l is string => typeof l === "string").slice(0, 8).map((l) => clip(l)) : [];
	const dr = isObj(s.dropped) ? s.dropped : {};
	return { lines, dropped: { count: isNum(dr.count) ? dr.count : 0, reasons: Array.isArray(dr.reasons) ? dr.reasons.filter((r): r is string => typeof r === "string").slice(0, 8).map((r) => clip(r, 120)) : [] } };
}

/** The common part of both views. */
function base(dIn: Digest | Record<string, unknown>, id: string | null, tz?: string) {
	const d = (isObj(dIn) ? dIn : {}) as Record<string, unknown>;
	const kind = d.kind === "daily" || d.kind === "weekly" || d.kind === "since" ? d.kind : "since";
	const v: Record<string, unknown> = {
		mode: "on", kind, id: id && (kind === "daily" || kind === "weekly") && DIGEST_ID_RE[kind].test(id) ? id : null,
		label: labelOf(kind, d.from, d.to, tz),
		window: { from: iso(d.from), to: iso(d.to), local_from: localStamp(d.from, tz) || null, local_to: localStamp(d.to, tz) || null },
		built: typeof d.built === "string" ? clip(d.built, 40) : "",
		headline: headlineOf(d),
		spoken: typeof d.spoken === "string" ? clip(d.spoken) : "",
	};
	// Task 4: since() sets `note` when it changed the window (clamped to 30 days, or a time that was not past).
	if (typeof d.note === "string" && d.note.trim()) v.note = clip(d.note, 200);
	// Task 6b: the session's "start here" list (code-built from broker facts, ruling C), passed on when present.
	if (Array.isArray(d.start_here)) v.start_here = d.start_here.filter((x): x is string => typeof x === "string").slice(0, 3).map((x) => clip(x));
	return { d, v };
}

/** The console's (and the CLI's) view of a digest. `id` is the stored id (null for the live view). */
export function digestConsoleView(dIn: Digest | Record<string, unknown>, id: string | null, tz?: string) {
	const { d, v } = base(dIn, id, tz);
	// A stored digest's capacity figures as the broker gave them at build time (digest-wire.ts capacity_raw): the console draws
	// its tables from these, never from a live read, which would show today's storage under an old label. null for the live
	// view (the console reads /v1/capacity for it: its window ends now) and for a digest stored without them.
	const capacity = v.kind !== "since" && isObj(d.capacity_raw) ? d.capacity_raw : null;
	return { ...v, sections: sectionsOf(d), summary: summaryOf(d), capacity, unusual: unusualOf(d), trends: trendsOf(d) } as any;
}

// ------------------------------------------------------------------------------------------------ Task 6b: numbers for the console

/** A metrics series name as ui.ts's metrics view accepts it (one name of METRIC_SERIES): the console asks for it by name. */
const SERIES_RE = /^[a-z0-9._-]{1,80}$/;
/** VM names as the broker writes them (digest-wire.ts NAME_RE). */
const VM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const numOrNull = (x: unknown) => (isNum(x) ? x : null);
/** Ambition 1: the departures behind the unusual lines (digest.ts unusual_list), for the console's sparklines: a series name of
 *  the metrics view's shape, a finite z and since (as ISO), the direction, hours and since_clamped; anything else is dropped. */
function unusualOf(d: Record<string, unknown>) {
	if (!Array.isArray(d.unusual_list)) return null;
	return d.unusual_list.filter((u): u is Record<string, unknown> => isObj(u) && typeof u.series === "string" && SERIES_RE.test(u.series) && isNum(u.z) && isNum(u.since) && (u.direction === "up" || u.direction === "down"))
		.slice(0, 3).map((u) => ({ series: u.series as string, label: clip(u.label, 64), z: u.z as number, since: iso(u.since), direction: u.direction, hours: numOrNull(u.hours), since_clamped: u.since_clamped === true }));
}
/** Ambition 4 (weekly): the numbers behind the trends lines (digest.ts trends_data), for the console's small multiples: each
 *  week's window as ISO and its three figures as numbers or null; VM rows only with a broker-shaped name. */
function trendsOf(d: Record<string, unknown>) {
	const t = d.trends_data;
	if (!isObj(t) || !Array.isArray(t.weeks)) return null;
	const weeks = t.weeks.filter((w): w is Record<string, unknown> => isObj(w) && isNum(w.from) && isNum(w.to)).slice(0, 26)
		.map((w) => ({ from: iso(w.from), to: iso(w.to), incidents: numOrNull(w.incidents), mttc_min: numOrNull(w.mttc_min), known_pct: numOrNull(w.known_pct) }));
	const vms = (Array.isArray(t.vms) ? t.vms : []).filter((v): v is Record<string, unknown> => isObj(v) && typeof v.vm === "string" && VM_RE.test(v.vm) && Array.isArray(v.minutes)).slice(0, 6)
		.map((v) => ({ vm: v.vm as string, minutes: (v.minutes as unknown[]).slice(0, 26).map(numOrNull) }));
	return { weeks, vms };
}

/** agent_digest's view: as the console's, but the model's summary as line lengths only, and each line as one string (a
 *  marker in words after it: "(new)"). */
export function digestMcpView(dIn: Digest | Record<string, unknown>, id: string | null, tz?: string) {
	const { d, v } = base(dIn, id, tz);
	const s = summaryOf(d);
	return { ...v,
		sections: sectionsOf(d).map((x) => ({ key: x.key, label: x.label, lines: x.lines.map((l) => (l.mark ? `${l.text} (${l.mark})` : l.text)), ...(x.note ? { note: x.note } : {}) })),
		summary: s ? { line_lengths: s.lines.map((l) => l.length), dropped: s.dropped.count, reasons: s.dropped.reasons } : null } as any;
}

// ------------------------------------------------------------------------------------------------ helpers for ui.ts and mcp.ts

/** A strict ISO time (date, hours and minutes, optional seconds and milliseconds, a zone): ui.ts ISO_8601. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
/** The part of digest-wire.ts's Digests object the surfaces use (ui.ts and mcp.ts). */
export type DigestsLike = {
	mode: "on" | "off";
	since(from: number | undefined, who: "console" | "session"): Promise<any>;
	looked(who: "console" | "session", at: number): void;
	latest(kind: "daily" | "weekly"): any;
	list(kind: "daily" | "weekly"): string[];
	get(kind: "daily" | "weekly", id: string): any;
	/** Task 6b, ambition 5: decisions.json (digest-wire.ts decisionsStore); absent on an older wiring (the routes then say off). */
	decisions?: { list(): any[]; add(due: unknown, text: unknown): any; done(id: unknown): any };
};
/** The newest stored digest of a kind that reads, with its id (latest() alone does not say which file it came from). */
export function latestWithId(dg: DigestsLike, kind: "daily" | "weekly"): { id: string; d: any } | null {
	for (const id of dg.list(kind).slice(0, 10)) { const d = dg.get(kind, id); if (d) return { id, d }; }
	return null;
}
/** A strict ISO time for `since` (the shape ui.ts's metrics view accepts), as epoch ms; undefined when absent, NaN when bad. */
export function sinceParam(v: string | null | undefined): number | undefined {
	if (v === null || v === undefined || v === "") return undefined;
	return ISO_TIME.test(v) ? Date.parse(v) : NaN;
}
