// reports-view.ts: what the surfaces show of the incident reports (roadmap 2.3, Task 6; spec
// docs/superpowers/specs/2026-12-12-incident-reports-design.md). Pure functions over the reports state: no clock, no I/O.
//
//   reportsListView()   the console's and the CLI's list (GET /api/view/reports) and agent_reports without an id
//   reportDetailView()  one report for the console's report view and `cli.ts reports ID` (GET /api/view/report/<id>)
//   reportsMcpView()    agent_reports: the list, or one report with guest-derived text replaced by its LENGTH
//
// THE STORED-FIELDS CONTRACT (controller ruling N; Task 5, the wiring, writes these at close and may refresh them while a
// report is open). Every field is optional and shape-checked here, so a report without them (an open one, or one written
// before the wiring) still renders:
//   report.facts    Facts of reports-facts.ts (buildFacts), as returned
//   report.insight  { memory: Memory (episodeMemory), next: { line, verb?, record? } | null (nextStep),
//                     spoken: string (spokenLine), causeDropped: { count, reasons: string[] } (reports-wire.ts; absent when
//                     none was dropped) }; an older `dropped` ({ line, why }[] or a count) is still read
//   report.cause    string[]: checkCause's KEPT lines (at most three)
//   report.insight.memoryCited  { id: "m<n>", how: "matches" | "contradicts" }[] (roadmap 3.3): the confirmed memory entries the
//                   report's triage answer cited; served as `memoryCited` (ids and fixed words only, so MCP passes them too).
//   report.insight.memoryCheck  (roadmap 3.3 Task 5) the code check of those citations: removed (a count), its fixed reasons,
//                   the ids the context gave but the answer did not cite, and whether the memory could be read; served as
//                   `memoryCheck` (counts, ids and fixed words only), or null on a report from before the check.
//                   Not to be confused with `memory`, the episode memory of earlier reports (episodeMemory).
// The dropped cause lines' TEXT is never served by any surface: only their count and the reasons (fixed words from
// checkCause). report.dropped (alerts the engine did not keep, ITEMS_MAX) is a different count: `itemsDropped` here.
//
// Guest-derived text (alert texts, action and iLO lines, outage causes) reaches the console as data, which it sets with
// textContent only; the MCP view replaces it with its length (AGENTS.md rule 4), like agent_activity and agent_availability.
// The console and the CLI show the kept cause lines (model output, fact-checked against the facts) as text; MCP gives every
// cause line, current and past, as its length only (controller ruling R). The spoken line and the next-step line (fixed
// words) are passed on. Every reply also goes through scrubJson in ui.ts and mcp.ts.
import type { Report, ReportsState } from "./reports.ts";
// Roadmap 3.3 (incident memory): the memory entries a report's triage answer cited, re-checked to ids and two fixed words.
import { citationsOf } from "./memory-view.ts";

// One mode type everywhere: Task 5's (a type-only import: nothing of the wiring loads here).
import type { ReportsMode } from "./reports-wire.ts";
export type { ReportsMode };
/** What the wiring hands the surfaces: the mode and the current state, or undefined while reports are not wired in. */
export type ReportsSnapshot = { mode: ReportsMode; state: ReportsState } | undefined;

/** A report id as the engine makes it (ruling Q): `r-<epoch ms in base 36><n in base 36>`; one pattern everywhere. */
export const REPORT_ID_RE = /^r-[a-z0-9]{6,24}$/;
/** Rows in the list. */
export const LIST_MAX = 50;
/** MCP reply cap (as sent: pretty-printed with one space). */
export const MCP_MAX = 16 * 1024;

const MIN = 60_000;
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const arr = (x: unknown): any[] => (Array.isArray(x) ? x : []);
const str = (x: unknown, n = 300): string => (typeof x === "string" ? x.slice(0, n) : "");
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const isoOf = (ms: unknown): string | null => { const n = num(ms); return n === null ? null : new Date(n).toISOString(); };
const isoStr = (s: unknown): string | null => (typeof s === "string" && Number.isFinite(Date.parse(s)) ? new Date(Date.parse(s)).toISOString() : null);
/** A VM or duty name as shown: one printable line, short. */
const name = (s: unknown, n = 80): string => str(s, 400).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, n);
const MODES = new Set(["off", "observe", "on"]);

type Facts = {
	span: { from: string; to: string }; complete: boolean; missing: string[];
	plans: { id: string; verb: string; status: string; at: string; vm?: string }[];
	actions: { at: string; source: string; text: string }[];
	iloLines: { at: string; log: string; text: string }[];
	temps: { series: string; min: number; max: number; points: [number, number][] }[];
	outages: { vm: string; from: string; to: string | null; minutes: number; cls: string; cause: string }[];
	guestsDown: { vm: string; minutes: number }[];
};

/** report.facts if it has the shape of reports-facts.ts Facts (span required), each list re-checked; else null. */
function factsOf(x: unknown): Facts | null {
	if (!isObj(x) || !isObj(x.span)) return null;
	const from = isoStr(x.span.from), to = isoStr(x.span.to);
	if (!from || !to) return null;
	return {
		span: { from, to }, complete: x.complete === true, missing: arr(x.missing).filter((m) => typeof m === "string").map((m) => name(m, 40)).slice(0, 10),
		plans: arr(x.plans).filter((p) => isObj(p) && isoStr(p.at)).slice(0, 50).map((p) => ({ id: name(p.id, 64), verb: name(p.verb, 40), status: name(p.status, 20), at: isoStr(p.at)!, ...(typeof p.vm === "string" ? { vm: name(p.vm) } : {}) })),
		actions: arr(x.actions).filter((a) => isObj(a) && isoStr(a.at)).slice(0, 100).map((a) => ({ at: isoStr(a.at)!, source: name(a.source, 20), text: str(a.text) })),
		iloLines: arr(x.iloLines).filter((a) => isObj(a) && isoStr(a.at)).slice(0, 50).map((a) => ({ at: isoStr(a.at)!, log: a.log === "IEL" ? "IEL" : "IML", text: str(a.text) })),
		temps: arr(x.temps).filter((t) => isObj(t) && num(t.min) !== null && num(t.max) !== null).slice(0, 8).map((t) => ({ series: name(t.series, 60), min: t.min, max: t.max,
			points: arr(t.points).filter((p) => Array.isArray(p) && num(p[0]) !== null && num(p[1]) !== null).slice(0, 200).map((p) => [p[0], p[1]] as [number, number]) })),
		outages: arr(x.outages).filter((o) => isObj(o) && isoStr(o.from)).slice(0, 100).map((o) => ({ vm: name(o.vm), from: isoStr(o.from)!, to: isoStr(o.to), minutes: num(o.minutes) ?? 0, cls: name(o.cls, 20), cause: str(o.cause) })),
		guestsDown: arr(x.guestsDown).filter((g) => isObj(g) && num(g.minutes) !== null).slice(0, 50).map((g) => ({ vm: name(g.vm), minutes: g.minutes })),
	};
}

type Insight = { memory: any | null; next: { line: string; verb?: string; record?: { verb: string; ok: number; of: number } } | null; spoken: string | null; dropped: number; why: string[] };
/** report.insight, shape-checked (see the contract above). */
function insightOf(x: unknown): Insight {
	if (!isObj(x)) return { memory: null, next: null, spoken: null, dropped: 0, why: [] };
	const m = isObj(x.memory) && num(x.memory.seen) !== null ? x.memory : null;
	const memory = m ? { seen: m.seen, knownPattern: m.knownPattern === true,
		...(isObj(m.last) ? { last: { id: name(m.last.id, 40), at: isoStr(m.last.at), minutes: num(m.last.minutes), resolvedBy: name(m.last.resolvedBy, 20), ...(typeof m.last.cause === "string" ? { cause: str(m.last.cause, 200) } : {}) } } : {}) } : null;
	const n = isObj(x.next) && typeof x.next.line === "string" ? x.next : null;
	const next = n ? { line: str(n.line, 200), ...(typeof n.verb === "string" && /^[a-z_]{1,40}$/.test(n.verb) ? { verb: n.verb } : {}),
		...(isObj(n.record) && num(n.record.ok) !== null && num(n.record.of) !== null ? { record: { verb: name(n.record.verb, 40), ok: n.record.ok, of: n.record.of } } : {}) } : null;
	// Dropped cause lines: Task 5 stores insight.causeDropped = { count, reasons } (reasons: checkCause's fixed words, never
	// a line's text). The older `dropped` shape ({ line, why }[] or a bare count) is still read; its line text is ignored.
	const cd = isObj(x.causeDropped) ? x.causeDropped : null;
	if (cd) return { memory, next, spoken: typeof x.spoken === "string" ? str(x.spoken, 300) : null,
		dropped: num(cd.count) !== null ? Math.max(0, Math.floor(cd.count)) : 0,
		why: arr(cd.reasons).filter((r) => typeof r === "string").map((r) => name(r, 120)).filter(Boolean).slice(0, 20) };
	const d = x.dropped;
	const list = arr(d).filter(isObj);
	return { memory, next, spoken: typeof x.spoken === "string" ? str(x.spoken, 300) : null,
		dropped: Array.isArray(d) ? d.length : num(d) !== null ? Math.max(0, Math.floor(d)) : 0,
		why: list.map((e) => name(e.why, 120)).filter(Boolean).slice(0, 20) };
}

const scopeOf = (s: unknown): "host" | string[] => (s === "host" ? "host" : arr(s).filter((v) => typeof v === "string").map((v) => name(v)).slice(0, 50));
const isOpen = (r: Report) => r.status === "open" || r.status === "needs-you";

/** One list row (also the head of the detail). */
function row(r: Report) {
	const f = factsOf(r.facts), ins = insightOf(r.insight);
	const opened = num(r.opened), closed = num(r.closed);
	return {
		id: r.id, kind: name(r.kind, 20), status: name(r.status, 20), scope: scopeOf(r.scope),
		opened: isoOf(opened), closed: isoOf(closed),
		minutes: opened !== null && closed !== null ? Math.max(0, Math.round((closed - opened) / MIN)) : null,
		alerts: arr(r.items).filter((i) => isObj(i) && i.level === "alert").length,
		// Guests down only from complete facts: incomplete or absent facts never become "none down" (Review Focus 3).
		guestsDown: f && f.complete ? f.guestsDown.filter((g) => g.minutes > 0).length : null,
		spoken: ins.spoken, knownPattern: ins.memory?.knownPattern === true,
	};
}

const valid = (snap: ReportsSnapshot) => !!snap && isObj(snap) && isObj(snap.state) && Array.isArray(snap.state.reports);
const modeOf = (snap: ReportsSnapshot): ReportsMode => (snap && MODES.has(snap.mode) ? snap.mode : "off");

/** The list: open reports first, then newest opened first; at most `max` rows. No source → mode off, no rows. */
export function reportsListView(snap: ReportsSnapshot, max = LIST_MAX) {
	if (!valid(snap)) return { mode: "off" as ReportsMode, reports: [] as ReturnType<typeof row>[] };
	const all = snap!.state.reports.filter((r) => isObj(r) && typeof r.id === "string" && REPORT_ID_RE.test(r.id));
	all.sort((a, b) => (isOpen(a) === isOpen(b) ? (num(b.opened) ?? 0) - (num(a.opened) ?? 0) : isOpen(a) ? -1 : 1));
	return { mode: modeOf(snap), reports: all.slice(0, max).map(row) };
}

/** One report, or null (no source, a malformed id, no such report). Leaves out the engine's bookkeeping (pushed, logged,
 *  triage, overflowKeys) and the dropped cause lines' text. */
export function reportDetailView(snap: ReportsSnapshot, id: string) {
	if (!valid(snap) || typeof id !== "string" || !REPORT_ID_RE.test(id)) return null;
	const r = snap!.state.reports.find((x) => isObj(x) && x.id === id);
	if (!r) return null;
	const ins = insightOf(r.insight);
	const s = isObj(r.serious) ? { kind: name(r.serious.kind, 20), at: isoOf(r.serious.at) } : null;
	return {
		mode: modeOf(snap), ...row(r),
		links: arr(r.links).filter((l) => typeof l === "string" && REPORT_ID_RE.test(l)).slice(0, 20),
		serious: s,
		items: arr(r.items).filter(isObj).slice(0, 200).map((i) => ({ at: isoStr(i.at), duty: name(i.duty, 40), level: i.level === "alert" || i.level === "recovered" ? i.level : "info",
			...(typeof i.scope === "string" ? { scope: name(i.scope) } : {}), text: str(i.text, 500), ...(i.repeat === true ? { repeat: true } : {}) })),
		itemsDropped: Math.max(0, num(r.dropped) ?? 0),
		facts: factsOf(r.facts),
		memory: ins.memory, next: ins.next,
		memoryCited: citationsOf(isObj(r.insight) ? r.insight.memoryCited : undefined),
		memoryCheck: memoryCheckOf(isObj(r.insight) ? r.insight.memoryCheck : undefined),
		cause: { lines: arr(r.cause).filter((l) => typeof l === "string").map((l) => str(l, 200)).slice(0, 3), dropped: ins.dropped, why: ins.why },
	};
}

/** The stored citation check read back: counts, entry ids and the check's own fixed reasons (memory-insight.ts words, matched
 *  against that fixed list, so no other text passes); null when absent or of another shape. */
const CHECK_REASONS = ["the memory could not be read to check it", "not a current entry", "its match does not fit this incident's alerts"];
function memoryCheckOf(x: unknown): { removed: number; reasons: string[]; uncited: string[]; checked: boolean } | null {
	if (!isObj(x) || !Number.isSafeInteger(x.removed) || (x.removed as number) < 0) return null;
	return { removed: Math.min(x.removed as number, 100), reasons: arr(x.reasons).filter((w) => typeof w === "string" && CHECK_REASONS.includes(w)).slice(0, 5) as string[],
		uncited: arr(x.uncited).filter((i) => typeof i === "string" && /^m[1-9]\d{0,5}$/.test(i)).slice(0, 10) as string[], checked: x.checked === true };
}

/** agent_reports: without an id the list (the same rows: names, times, counts, fixed-word spoken line); with an id one
 *  report where every guest-derived text and every cause line (current and past, ruling R) is replaced by its length (`*_chars`), temperatures are min/max only, and the
 *  reply is cut to MCP_MAX (items dropped from the end first, then actions and iLO lines; `truncated: true`). Throws on
 *  a malformed or unknown id (mcp.ts turns that into an error reply). */
export function reportsMcpView(snap: ReportsSnapshot, id: string | undefined) {
	if (id === undefined) return reportsListView(snap);
	if (!REPORT_ID_RE.test(id)) throw new Error("id: a report id such as r-mio0a1b20 (from agent_reports)");
	const d = reportDetailView(snap, id);
	if (!d) throw new Error(`no report ${id}`);
	const f = d.facts;
	const out: any = {
		...d,
		items: d.items.map(({ text, ...rest }) => ({ ...rest, text_chars: text.length })),
		// Controller ruling R: cause lines (this report's kept lines and a past report's) are model text written from guest
		// data: lengths only here. The reasons for dropped lines are checkCause's fixed words and pass.
		cause: { line_chars: d.cause.lines.map((l) => l.length), dropped: d.cause.dropped, why: d.cause.why },
		memory: d.memory ? (() => { const { last, ...m } = d.memory; if (!last) return m; const { cause, ...l } = last;
			return { ...m, last: { ...l, ...(typeof cause === "string" ? { cause_chars: cause.length } : {}) } }; })() : null,
		facts: f ? { span: f.span, complete: f.complete, missing: f.missing, plans: f.plans,
			actions: f.actions.map((a) => ({ at: a.at, source: a.source, text_chars: a.text.length })),
			iloLines: f.iloLines.map((a) => ({ at: a.at, log: a.log, text_chars: a.text.length })),
			temps: f.temps.map((t) => ({ series: t.series, min: t.min, max: t.max })),
			outages: f.outages.map(({ cause, ...rest }) => ({ ...rest, cause_chars: cause.length })),
			guestsDown: f.guestsDown } : null,
	};
	const size = () => JSON.stringify(out, null, 1).length;
	while (size() > MCP_MAX && out.items.length) { out.items = out.items.slice(0, Math.floor(out.items.length * 0.8)); out.truncated = true; }
	while (size() > MCP_MAX && out.facts && (out.facts.actions.length || out.facts.iloLines.length)) {
		out.facts.actions = out.facts.actions.slice(0, Math.floor(out.facts.actions.length * 0.8)); out.facts.iloLines = out.facts.iloLines.slice(0, Math.floor(out.facts.iloLines.length * 0.8)); out.truncated = true;
	}
	return out;
}
