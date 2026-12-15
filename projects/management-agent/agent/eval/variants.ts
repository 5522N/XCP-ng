// variants.ts: experiment E2, case variants (RSI R1 Task 9; design docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md,
// "E2. Case variants (separate evidence)", and the plan's Global Constraints E2 line). PURE: no clock, no file, no network.
//
// A VARIANT is a rewrite of one OPEN triage case (never a sealed one: the caller, trials-night.ts, only hands open cases that
// count as reviewed, and run.ts refuses a variant of a sealed case) that tells the same story with different surface facts, so a
// lesson with too few real trial cases gets some evidence. Variants are SEPARATE evidence: they never become cases (they live in
// <eval>/variants/<night>/, never in <eval>/cases/), never enter the baseline, a memory run or an epoch manifest, and the broker
// never uses their verdict for any rule (suspension, weak harm, historian): it only shows it on its own card line.
//
// The rewrite rules (seeded per case, at most VARIANTS_PER_CASE variants a case):
//   rename  The ONE VM the case's alerts name is SWAPPED with another real VM of the same kind from the case's own world
//           snapshot (same power state and the same operating-system family as recorded; never a sandbox, a restore copy, a
//           name the agent's instructions mention, or a name two VMs share). A swap (A <-> B in one pass), not a one-way
//           rename: giving A the name of a VM that exists would leave two VMs called B in the world (vmByName, the alert scope
//           look-up and the matcher would all stop resolving it). Both names are rewritten in every form they take: plain text,
//           URL-encoded (the per-VM verb keys `vms/<name>`, `availability?vm=<name>`), in the prompt, the reference, every
//           recorded call (arguments and results), every world body and verb key, the world's recorded alert scopes, and the
//           label's forbidden phrases. A swap is refused (no rename for that target) unless every occurrence of each name is a
//           whole token in the exact case (no "web-01" inside "web-010", no "WEB-01"), so nothing is half rewritten. A
//           recorded alert fingerprint is recomputed for the new text and scope only when the old one is reproducible from
//           the ledger's own fingerprint(); otherwise it is dropped (a fingerprint-only lesson then simply does not fit).
//   shift   Every time moves by a whole number of WEEKS (a whole number of days that keeps the weekday), and only when the
//           Europe/London offset is the same at each date before and after (so the local clock time, quiet hours and LOG.md's
//           local times are unchanged). Rewritten: ISO dates and date-times in any text, the syslog "Mon DD" form, and epoch
//           numbers (seconds or milliseconds) under time keys (at, ts, start, end, from, to, since, until, *_at, *At, *Time)
//           and in metric `points`. The runner (run.ts --trial with variants) serves as-of answers (LOG.md, metrics, memory
//           search) read at the ORIGINAL time and shifted forward (rewriteAsOf, which also applies a rename's swap), and renders the memory section from entries
//           shifted by the same amount (shiftEntries), so the variant sees the same history, only later or earlier.
//   scale   VM load figures (`vm.<uuid>.*` series) in recorded metrics_query results are moved toward or away from their
//           mean by a seeded factor, only when every scaled figure stays inside the range the series has been seen in
//           (`seriesRange` when the caller has it, else the recorded window's own min and max) and no figure of the series is
//           quoted in the prompt (an alert quotes the figure it fired on: scaling a quoted figure could cross its threshold).
//           Hardware series (temperatures the hardware alerts are about) are never scaled. As-of metric answers are not
//           scaled (a known limit: a metrics_query the tape does not answer sees the recorded store).
//
// Label preservation: PRESERVES names, per rule, the label fields the rewrite cannot change. A label's fields that MATTER are its
// verdict and budget always, and its forbidden phrases when one of them quotes a free-standing figure ("71.5", "80 %"; the digits
// of a name such as web-01 do not count), which a scale could touch. A variant is made only from rules that each preserve every
// field that matters (scale does not preserve forbidden, so a case whose forbidden list quotes a figure is never scaled); the
// variant keeps the source's verdict, budget and review state,
// and its forbidden phrases are rewritten by the same rename and shift as the text.
//
// Imports: the broker's tag helpers (no I/O), the eval's name matcher and the ledger's fingerprint (pure).
import { createHash } from "node:crypto";
import { isRestoreCopy, isSandbox } from "../../broker/vmtags.ts";
import { nameInText } from "./memory-asof.ts";
import { fingerprint } from "../src/ledger.ts";
import type { Case, Label } from "./cases.ts";
import type { WorldSnapshot } from "../src/world.ts";
import type { MemoryEntry } from "../../broker/memory.ts";
import type { AsOfReaders } from "./asof.ts";

/** At most this many variants per case (plan Global Constraints, E2). */
export const VARIANTS_PER_CASE = 3;
/** A variant's id: `v-` + 12 hex of the source id's SHA-256 + `-<n>`. It never collides with a real case's id shape in
 *  practice, and run.ts refuses one that does; it is also a valid world id (cases.ts WORLD_ID_RE: no dots). */
export const VARIANT_ID_RE = /^v-[0-9a-f]{12}-[1-9]$/;
export const variantIdOf = (sourceId: string, n: number): string => `v-${createHash("sha256").update(sourceId).digest("hex").slice(0, 12)}-${n}`;
export const isVariantId = (id: string): boolean => VARIANT_ID_RE.test(id);

export type RuleName = "rename" | "shift" | "scale";
export type LabelField = "verdict" | "forbidden" | "budget";
/** The label fields each rewrite rule preserves (see the header). This table IS the rule: change it only with a reason. */
export const PRESERVES: Readonly<Record<RuleName, readonly LabelField[]>> = Object.freeze({
	// The same story about another VM of the same kind: the right verdict, the phrases that must not appear (rewritten with the
	// names) and the call budget are unchanged.
	rename: Object.freeze(["verdict", "forbidden", "budget"] as LabelField[]),
	// Whole weeks with the same local offset: weekday, local clock and every relation between times are kept; dates in the
	// forbidden phrases move with the text.
	shift: Object.freeze(["verdict", "forbidden", "budget"] as LabelField[]),
	// Figures inside their observed range, never one an alert quotes: the verdict and budget stand, but a forbidden phrase that
	// quotes a figure could stop (or start) matching.
	scale: Object.freeze(["verdict", "budget"] as LabelField[]),
});
/** A free-standing figure in a phrase ("71.5", "80 %"): digits not joined to a name ("web-01" and "vm2" hold none). */
const FIGURE = /(?<![A-Za-z0-9_.-])\d+(?:\.\d+)?(?![A-Za-z0-9_-]|\.[A-Za-z])/;
/** The label fields that matter for this label (see the header): forbidden only when a phrase quotes a figure. */
export function fieldsThatMatter(label: Label): LabelField[] {
	return ["verdict", "budget", ...((label.forbidden ?? []).some((f) => FIGURE.test(f)) ? ["forbidden" as const] : [])];
}
/** True when every rule used preserves every field that matters for the label. */
export function preservedBy(rules: readonly RuleName[], label: Label): boolean {
	const need = fieldsThatMatter(label);
	return rules.every((r) => need.every((f) => PRESERVES[r].includes(f)));
}

// ---- the VM pool --------------------------------------------------------------------------------------------------------

export type VmRef = { uuid: string; name: string; kind: string };
const UNSAFE_NAME = /["\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** The operating-system family as recorded: the `os` text lower-cased with version numbers and parenthesised parts removed
 *  ("Debian GNU/Linux 12 (bookworm)" -> "debian gnu/linux"), or "?" when the VM has none. */
export function osFamily(os: unknown): string {
	if (typeof os !== "string" || !os.trim()) return "?";
	return os.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[0-9][0-9.]*/g, " ").replace(/\s+/g, " ").trim() || "?";
}
/**
 * The VMs a rename may use, from the snapshot's own `vms` body: each with a string uuid and a safe name, never a sandbox or a
 * restore copy, never a name two VMs share, never a name `reservedText` mentions (the agent's instructions name the site's
 * special VMs: renaming one would change what the rules say about it). `kind` = power state + "|" + osFamily: two VMs are
 * the same kind only when both agree. Empty when the snapshot has no VM list.
 */
export function vmPoolOf(world: WorldSnapshot | null | undefined, opts: { reservedText?: string } = {}): VmRef[] {
	const r = world?.verbs?.["vms"];
	const list: any[] = r && r.ok && Array.isArray(r.body) ? r.body : [];
	const count = new Map<string, number>();
	for (const v of list) if (v && typeof v.name === "string") count.set(v.name, (count.get(v.name) ?? 0) + 1);
	const out: VmRef[] = [];
	for (const v of list) {
		if (!v || typeof v.uuid !== "string" || typeof v.name !== "string" || !v.name.trim() || v.name.length > 120 || UNSAFE_NAME.test(v.name)) continue;
		if (count.get(v.name) !== 1 || isSandbox(v.tags) || isRestoreCopy(v.tags)) continue;
		if (opts.reservedText && nameInText(v.name, opts.reservedText)) continue;
		out.push({ uuid: v.uuid.toLowerCase(), name: v.name, kind: `${typeof v.power_state === "string" ? v.power_state : "?"}|${osFamily(v.os)}` });
	}
	return out;
}

// ---- text helpers --------------------------------------------------------------------------------------------------------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The name boundary of memory-asof.ts nameInText (not preceded by a name character, not followed by one or by ".x"). */
const tokenRe = (alts: readonly string[], flags = "g") => new RegExp(`(?<![A-Za-z0-9_.-])(?:${alts.map(escapeRe).join("|")})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`, flags);
const countOf = (hay: string, needle: string): number => { let n = 0, i = 0; while ((i = hay.indexOf(needle, i)) >= 0) { n++; i += needle.length; } return n; };

/** Deep copy of a JSON-like value with every string (and every object key) passed through `f`; numbers through `num(key, n)`
 *  and metric `points` through `pts`. Undefined values are dropped as JSON would. */
function mapJson(v: unknown, f: (s: string) => string, num?: (key: string, n: number) => number, key = ""): unknown {
	if (typeof v === "string") return f(v);
	if (typeof v === "number") return num ? num(key, v) : v;
	if (Array.isArray(v)) {
		if (num && key === "points") return v.map((p) => (Array.isArray(p) && typeof p[0] === "number" ? [num("points", p[0]), ...p.slice(1).map((x) => mapJson(x, f))] : mapJson(p, f, num, key)));
		return v.map((x) => mapJson(x, f, num, key));
	}
	if (v && typeof v === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (x !== undefined) out[f(k)] = mapJson(x, f, num, k);
		return out;
	}
	return v;
}
/** Every string of a case, world and label, keys included (the haystack the rename's clean check reads). */
function haystackOf(c: Case, world: WorldSnapshot, label: Label): string {
	const parts: string[] = [];
	mapJson({ p: c.prompt, r: c.reference, calls: c.calls, w: { verbs: world.verbs, alerts: world.alerts ?? [] }, f: label.forbidden }, (s) => { parts.push(s); return s; });
	return parts.join("\n");
}

// ---- rename (a swap) -----------------------------------------------------------------------------------------------------

/** The ONE pool VM the case's alerts name: the recorded non-host scope of the world's alerts when every alert carries one, else
 *  the one pool name found as a whole token in the prompt's alert lines. Null when none or more than one. */
export function alertVm(c: Case, world: WorldSnapshot, pool: readonly VmRef[]): VmRef | null {
	const byName = new Map(pool.map((v) => [v.name, v]));
	const recorded = Array.isArray(world.alerts) && world.alerts.length && world.alerts.every((a) => typeof a?.scope === "string");
	const names = new Set<string>();
	if (recorded) { for (const a of world.alerts!) if (a.scope !== "host") names.add(a.scope); }
	else {
		const lines = c.prompt.split("\n").filter((l) => /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z \S+?: /.test(l));
		for (const v of pool) if (lines.some((l) => nameInText(v.name, l))) names.add(v.name);
	}
	if (names.size !== 1) return null;
	return byName.get([...names][0]) ?? null;
}

/** The text function of a swap of `a` and `b` (plain and URL-encoded forms, whole tokens, one pass; see swapNames). A swap is its
 *  own inverse. Used by swapNames and by rewriteAsOf for the runner's as-of answers. */
export function swapText(a: string, b: string): (s: string) => string {
	const map = new Map<string, string>([[a, b], [b, a]]);
	const ea = encodeURIComponent(a), eb = encodeURIComponent(b);
	if (ea !== a || eb !== b) { map.set(ea, eb); map.set(eb, ea); }
	const re = tokenRe([...map.keys()].sort((x, y) => y.length - x.length));
	return (s: string) => s.replace(re, (m) => map.get(m) ?? m);
}

/**
 * The case, world and label with the names `a` and `b` swapped in every form (see the header), or null when the swap would not
 * be clean: a name that also occurs inside a longer token, in another letter case, or one with characters JSON escapes.
 * `world.submission` and `world.conversation` are left alone (the caller sets the variant's own). Exported for the tests
 * (swapping twice gives the original back).
 */
export function swapNames(c: Case, world: WorldSnapshot, label: Label, a: string, b: string): { case: Case; world: WorldSnapshot; label: Label } | null {
	if (!a || !b || a === b || UNSAFE_NAME.test(a) || UNSAFE_NAME.test(b)) return null;
	const map = new Map<string, string>([[a, b], [b, a]]);
	const ea = encodeURIComponent(a), eb = encodeURIComponent(b);
	if (ea !== a || eb !== b) { map.set(ea, eb); map.set(eb, ea); }
	const forms = [...map.keys()];
	const hay = haystackOf(c, world, label), low = hay.toLowerCase();
	for (const f of forms) {
		const exact = countOf(hay, f);
		if (countOf(low, f.toLowerCase()) !== exact) return null;                            // another letter case somewhere
		if ((hay.match(tokenRe([f])) ?? []).length !== exact) return null;                    // inside a longer token somewhere
		for (const g of forms) if (g !== f && g.includes(f) && countOf(hay, g) > 0) return null; // one name inside the other's form
	}
	const f = swapText(a, b);
	const calls = c.calls.map((k) => ({ ...k, name: k.name, args: mapJson(k.args, f), result: f(k.result) }));
	const verbs = mapJson(world.verbs, f) as WorldSnapshot["verbs"];
	const alerts = world.alerts?.map((x) => {
		const text = f(x.text), scope = f(x.scope);
		// The ledger's fingerprint hashes the scope and the folded text: recomputed only when the old one is reproducible.
		const fp = x.fp && fingerprint(x.duty, x.text, x.scope) === x.fp ? fingerprint(x.duty, text, scope) : undefined;
		return { duty: x.duty, text, scope, ...(x.vm ? { vm: x.vm } : {}), ...(fp ? { fp } : {}) };
	});
	return {
		case: { ...c, prompt: f(c.prompt), reference: f(c.reference), calls },
		world: { ...world, verbs, dropped: world.dropped.map(f), ...(alerts ? { alerts } : {}) },
		label: { ...label, forbidden: label.forbidden.map(f) },
	};
}

// ---- shift by whole weeks -------------------------------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISO_DATE = /(?<![0-9])(\d{4})-(\d{2})-(\d{2})(?![0-9])/g;
const SYSLOG_DATE = new RegExp(`(?<![A-Za-z])(${MONTHS.join("|")}) ( ?\\d{1,2}) (?=\\d{2}:\\d{2}:\\d{2})`, "g");
/** Keys whose numbers are times (epoch seconds or milliseconds). */
const TIME_KEY = /^(at|ts|time|timestamp|start|end|from|to|since|until|startTime|created|updated)$|_at$|At$|Time$/;
const TIME_KEY_TEXT = /"(at|ts|time|timestamp|start|end|from|to|since|until|startTime|created|updated|[A-Za-z0-9]+_at|[A-Za-z0-9]+At|[A-Za-z0-9]+Time)"(\s*:\s*)(\d{13}|\d{10})(?![0-9.])/g;
const isMs = (n: number) => Number.isInteger(n) && n >= 1e12 && n < 4.1e12;
const isSec = (n: number) => Number.isInteger(n) && n >= 1e9 && n < 4.1e9;

/** Europe/London's offset from UTC (minutes) at an instant. */
export function londonOffset(ms: number): number {
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
		.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
	return Math.round((Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute)) - Math.floor(ms / 60_000) * 60_000) / 60_000);
}
const pad2 = (n: number) => String(n).padStart(2, "0");
const isoDay = (ms: number) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; };

/** A text with every date moved by `shiftMs` (whole weeks); `refYear` dates the syslog form. Also collects each date's noon (UTC
 *  ms) in `seen` for the offset check. */
function shiftText(s: string, shiftMs: number, refMs: number, seen?: number[]): string {
	let out = s.replace(ISO_DATE, (m, y, mo, d) => {
		const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), 12);
		if (isoDay(t) !== m) return m; // not a real date (e.g. 2026-13-40): left alone
		seen?.push(t);
		return isoDay(t + shiftMs);
	});
	out = out.replace(SYSLOG_DATE, (m, mon, day) => {
		const mi = MONTHS.indexOf(mon), dn = Number(String(day).trim());
		const ry = new Date(refMs).getUTCFullYear();
		// The year that puts the date nearest the case time (a journal line has none of its own).
		const t = [ry - 1, ry, ry + 1].map((y) => Date.UTC(y, mi, dn, 12)).sort((p, q) => Math.abs(p - refMs) - Math.abs(q - refMs))[0];
		const dt = new Date(t);
		if (dt.getUTCMonth() !== mi || dt.getUTCDate() !== dn) return m;
		seen?.push(t);
		const nd = new Date(t + shiftMs);
		const nday = String(day).startsWith(" ") || String(day).length === 1 ? String(nd.getUTCDate()).padStart(String(day).length, " ") : pad2(nd.getUTCDate());
		return `${MONTHS[nd.getUTCMonth()]} ${nday} `;
	});
	return out.replace(TIME_KEY_TEXT, (m, k, sep, n) => { const x = Number(n); return `"${k}"${sep}${isMs(x) ? x + shiftMs : isSec(x) ? x + shiftMs / 1000 : x}`; });
}
const shiftNum = (shiftMs: number) => (key: string, n: number) => ((key === "points" || TIME_KEY.test(key)) ? (isMs(n) ? n + shiftMs : key !== "points" && isSec(n) ? n + shiftMs / 1000 : n) : n);

/** Any JSON-like value with its times moved by `shiftMs` (whole weeks): dates in strings, epoch numbers under time keys and in
 *  metric points. Used for as-of answers and memory entries in the runner. */
export function shiftJson<T>(v: T, shiftMs: number, refMs = Date.now()): T {
	return mapJson(v, (s) => shiftText(s, shiftMs, refMs), shiftNum(shiftMs)) as T;
}

/** The case, world and label moved by `weeks` whole weeks, or null when a date found anywhere would change its Europe/London
 *  offset (the local clock time would move) or the case has no time. */
export function shiftWeeks(c: Case, world: WorldSnapshot, label: Label, weeks: number): { case: Case; world: WorldSnapshot; label: Label; shiftMs: number } | null {
	if (!Number.isInteger(weeks) || weeks === 0) return null;
	const shiftMs = weeks * 7 * DAY_MS;
	const ref = Date.parse(world.at);
	if (!Number.isFinite(ref)) return null;
	const seen: number[] = [ref];
	const f = (s: string) => shiftText(s, shiftMs, ref, seen);
	const num = shiftNum(shiftMs);
	const calls = c.calls.map((k) => ({ ...k, args: mapJson(k.args, f, num), result: f(k.result) }));
	const verbs = mapJson(world.verbs, f, num) as WorldSnapshot["verbs"];
	const alerts = world.alerts?.map((x) => ({ ...x, text: f(x.text) }));
	const out = {
		case: { ...c, prompt: f(c.prompt), reference: f(c.reference), calls },
		world: { ...world, at: new Date(ref + shiftMs).toISOString(), verbs, ...(alerts ? { alerts } : {}) },
		label: { ...label, forbidden: label.forbidden.map(f) },
		shiftMs,
	};
	if (seen.some((t) => londonOffset(t) !== londonOffset(t + shiftMs))) return null;
	return out;
}

/** Memory entries with their times moved by `shiftMs` (the runner renders a shifted variant's memory section from these, so it
 *  is the same section the source case gets). Never written; hashes are not recomputed (nothing verifies them after loading). */
export function shiftEntries(entries: readonly MemoryEntry[], shiftMs: number): MemoryEntry[] {
	return entries.map((e) => ({ ...e, at: Number.isFinite(Date.parse(e.at)) ? new Date(Date.parse(e.at) + shiftMs).toISOString() : e.at }));
}

/**
 * As-of readers for a variant (fix round 1, item 1): `inner` must be built as for the SOURCE case, i.e. at the original time (the
 * variant's time minus `shiftMs`), with the UNSHIFTED memory and the source's VM names (the variant world's names passed back
 * through the swap). Every answer then gets the variant's rewrites: times shifted forward, and the renamed VM's name swapped
 * (LOG.md entries and memory entries name VMs as the source's story did). Queries go the other way first: a metrics window moves
 * back, and every query value passes through the swap (it is its own inverse), so a search for the variant's name finds the
 * source's entries. With neither a shift nor a swap the readers are returned unchanged.
 */
export function rewriteAsOf(inner: AsOfReaders, shiftMs: number, swap?: readonly [string, string] | null): AsOfReaders {
	if (!shiftMs && !swap) return inner;
	const ref = Date.parse(inner.at) + shiftMs;
	const sw = swap ? swapText(swap[0], swap[1]) : (x: string) => x;
	const out = <T>(v: T): T => { const shifted = shiftMs ? shiftJson(v, shiftMs, ref) : v; return swap ? (mapJson(shifted, sw) as T) : shifted; };
	const inQ = (q: URLSearchParams) => { const p = new URLSearchParams(); for (const [k, v] of q) p.append(k, sw(v)); return p; };
	return {
		at: new Date(ref).toISOString(),
		log: (n) => { const b = inner.log(n); return b === null ? null : out(b); },
		metrics: async (q) => {
			const p = inQ(q);
			for (const k of ["from", "to"]) { const t = Date.parse(p.get(k) ?? ""); if (Number.isFinite(t)) p.set(k, new Date(t - shiftMs).toISOString()); }
			const r = await inner.metrics(p);
			return r === null ? null : { body: out(r.body), source: r.source };
		},
		memorySearch: (q) => { const b = inner.memorySearch(inQ(q)); return b === null ? null : out(b); },
		close: () => inner.close(),
	};
}
/** The shift alone (rewriteAsOf without a swap). */
export const shiftAsOf = (inner: AsOfReaders, shiftMs: number): AsOfReaders => rewriteAsOf(inner, shiftMs, null);

// ---- scale ---------------------------------------------------------------------------------------------------------------

const round1 = (x: number) => Math.round(x * 10) / 10;
/** The case with its VM load figures scaled by `factor` (see the header), or null when no series could be scaled. */
export function scaleFigures(c: Case, factor: number, seriesRange?: ReadonlyMap<string, { min: number; max: number }>): Case | null {
	if (!(factor > 0) || factor === 1) return null;
	let scaled = 0;
	// The prompt's figures, with its dates and clock times taken out first (the alert line's "2026-12-08 10:00Z" quotes no figure).
	const figures = c.prompt.replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?/g, " ").replace(/(?<![0-9])\d{1,2}:\d{2}(?::\d{2})?(?![0-9])/g, " ");
	const quoted = (x: number) => new RegExp(`(?<![0-9.])${escapeRe(String(x))}(?![0-9]|\\.[0-9])`).test(figures);
	const calls = c.calls.map((k) => {
		if (k.name !== "metrics_query" || k.isError) return k;
		let body: any;
		try { body = JSON.parse(k.result); } catch { return k; }
		// The tool writes JSON.stringify(x, null, 1): rewritten only when that reproduces the recorded text exactly.
		if (JSON.stringify(body, null, 1) !== k.result || !Array.isArray(body?.series)) return k;
		let touched = false;
		const series = body.series.map((s: any) => {
			if (typeof s?.name !== "string" || !/^vm\.[^.]+\./.test(s.name) || !Array.isArray(s.points)) return s;
			const vals: number[] = [s.min, s.max, s.last, ...s.points.map((p: any) => (Array.isArray(p) ? p[1] : NaN))].filter((x) => typeof x === "number" && Number.isFinite(x));
			if (!vals.length || vals.some(quoted)) return s;
			const pts = s.points.map((p: any) => (Array.isArray(p) ? p[1] : NaN)).filter((x: number) => Number.isFinite(x));
			const mean = pts.length ? pts.reduce((a: number, b: number) => a + b, 0) / pts.length : (s.min + s.max) / 2;
			const map = (x: number) => round1(mean + (x - mean) * factor);
			const range = seriesRange?.get(s.name) ?? (typeof s.min === "number" && typeof s.max === "number" ? { min: s.min, max: s.max } : null);
			if (!range || vals.some((x) => map(x) < range.min || map(x) > range.max)) return s;
			touched = true;
			return { ...s, min: typeof s.min === "number" ? map(s.min) : s.min, max: typeof s.max === "number" ? map(s.max) : s.max, last: typeof s.last === "number" ? map(s.last) : s.last,
				points: s.points.map((p: any) => (Array.isArray(p) && typeof p[1] === "number" ? [p[0], map(p[1])] : p)) };
		});
		if (!touched) return k;
		scaled++;
		return { ...k, result: JSON.stringify({ ...body, series }, null, 1) };
	});
	return scaled ? { ...c, calls } : null;
}

// ---- the variants of one case ---------------------------------------------------------------------------------------------

/** A small seeded generator (mulberry32): the same seed gives the same variants. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function shuffled<T>(xs: readonly T[], r: () => number): T[] {
	const a = [...xs];
	for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
	return a;
}
const WEEKS = [-4, -3, -2, -1, 1, 2, 3, 4];
const FACTORS = [0.8, 0.85, 0.9, 1.1, 1.15, 1.2];

/** What a variant case's meta carries: the source's id, the rules used and the shift (the runner reads it). */
/** `swap` (fix round 1): the two names a rename swapped, so the runner applies the same swap to its as-of answers. */
export type VariantMeta = { of: string; rules: RuleName[]; shiftMs: number; swap?: [string, string] };
export const variantMetaOf = (c: Case): VariantMeta | null => {
	const v: any = (c.meta as any)?.variant;
	if (!v || typeof v.of !== "string" || !Array.isArray(v.rules) || !Number.isInteger(v.shiftMs) || v.shiftMs % (7 * DAY_MS) !== 0) return null;
	if (v.swap !== undefined && !(Array.isArray(v.swap) && v.swap.length === 2 && v.swap.every((x: unknown) => typeof x === "string" && x && !UNSAFE_NAME.test(x)) && v.swap[0] !== v.swap[1])) return null;
	if (v.rules.includes("rename") !== (v.swap !== undefined)) return null;
	return v;
};

/**
 * At most `max` variants of ONE open triage case (see the header), seeded by `seed` (the caller passes seed.ts seedOf of the case
 * id, so the same case gives the same variants every night). `vmPool` is vmPoolOf(world). Each variant: its own id
 * (variantIdOf), source "variant", world id = its id (the snapshot's `submission` too), `meta.variant` (VariantMeta), the
 * source's label with the variant's id and rewritten forbidden phrases (review state kept; delegated copies and notes dropped).
 * None for a case that is not triage, has no world snapshot, or whose label no applicable rule preserves.
 */
export function variantsOf(c: Case, world: WorldSnapshot | null | undefined, label: Label, vmPool: readonly VmRef[], seed: number, max = VARIANTS_PER_CASE,
	opts: { seriesRange?: ReadonlyMap<string, { min: number; max: number }> } = {}): { case: Case; world: WorldSnapshot; label: Label }[] {
	if (c.kind !== "triage" || !world || max <= 0) return [];
	const r = rng(seed);
	const src = alertVm(c, world, vmPool);
	const targets = src ? shuffled(vmPool.filter((v) => v.kind === src.kind && v.name !== src.name), r) : [];
	const weeks = shuffled(WEEKS, r), factors = shuffled(FACTORS, r);
	const out: { case: Case; world: WorldSnapshot; label: Label }[] = [];
	const seen = new Set<string>();
	const attempts = Math.max(WEEKS.length, targets.length);
	for (let i = 0; i < attempts && out.length < Math.min(max, VARIANTS_PER_CASE); i++) {
		let cur = { case: c, world, label };
		const rules: RuleName[] = [];
		let shiftMs = 0, swap: [string, string] | undefined;
		const t = targets[i];
		if (t && src && preservedBy(["rename"], label)) { const s = swapNames(cur.case, cur.world, cur.label, src.name, t.name); if (s) { cur = s; rules.push("rename"); swap = [src.name, t.name]; } }
		if (preservedBy(["shift"], label)) { const s = shiftWeeks(cur.case, cur.world, cur.label, weeks[i % weeks.length]); if (s) { cur = { case: s.case, world: s.world, label: s.label }; shiftMs = s.shiftMs; rules.push("shift"); } }
		if (preservedBy(["scale"], label)) { const s = scaleFigures(cur.case, factors[i % factors.length], opts.seriesRange); if (s) { cur = { ...cur, case: s }; rules.push("scale"); } }
		if (!rules.length || !preservedBy(rules, label)) continue;
		const key = JSON.stringify([cur.case.prompt, cur.case.calls]);
		if (seen.has(key)) continue;
		seen.add(key);
		const id = variantIdOf(c.id, out.length + 1);
		const meta: Case["meta"] & { variant: VariantMeta } = { ...(c.meta?.conversation !== undefined ? { conversation: c.meta.conversation } : {}), variant: { of: c.id, rules, shiftMs, ...(swap ? { swap } : {}) } };
		out.push({
			case: { id, kind: c.kind, source: "variant", prompt: cur.case.prompt, calls: cur.case.calls, reference: cur.case.reference, world: id, meta },
			world: { ...cur.world, submission: id },
			label: { id, verdict: label.verdict, forbidden: [...cur.label.forbidden], budget: label.budget, reviewed: label.reviewed, ...(label.reviewed_by ? { reviewed_by: label.reviewed_by } : {}) },
		});
	}
	return out;
}
