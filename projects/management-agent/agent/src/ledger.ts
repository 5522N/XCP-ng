// ledger.ts: the RECURRING-ALERT LEDGER (roadmap 0.5, 2026-12-10). Evidence behind it: triage was run three times in six
// days for the same gateway sshd alert, and 69 % of triage runs only confirmed something known or planned.
//
// What it does: every ALERT a standing duty raises is fingerprinted and counted here. The first sighting is investigated
// by triage as before. A repeat within 7 days is counted (and stays an alert in the Watch feed, so nothing is hidden) but
// does NOT start a new triage, unless its hourly rate has doubled against the rate at its last triage: then one triage,
// through one extra Watch-feed alert "rate doubled". A fingerprint the owner marked "fixed" that comes back is a
// regression and is triaged again; "acknowledged" ones stay quiet. Ack and fixed are NOTES in the agent's own store:
// nothing on the host changes.
//
// The fingerprint (Review Focus 4: it must never merge two different problems) is a hash of
//   duty + normalised message + scope (a VM name, or "host") + subject (an exact identity key, where the duty has one)
// and never holds a count or a time. Normalising folds what varies between repeats of ONE problem (timestamps, addresses,
// ports, hex ids, free-standing numbers) but KEEPS digits that are part of a name (guest-a1, sda1, tty1), so two VMs or
// two disks never share a pattern. Names whose number stands alone ("Fan 3", "CPU 1") would fold, so the duties that
// report such things (hardware, health, storage, guard ...) give the event an exact subject (the finding's key, the
// check's name) that is hashed unchanged. A fault in this direction (two fingerprints for one problem) costs one extra
// triage, the status quo; the other direction would hide a new problem, so every doubtful case splits.
//
// The rate: each sighting adds its WEIGHT to the current hour's bucket (UTC); the hourly rate of a sighting is that bucket
// after adding. Most duties raise an alert once when a condition starts, so their weight is 1; the log sweep reports a
// kind of message at most once a day, so its weight is the number of lines in the hour (x8 one day, x1128 the next is a
// doubling). The baseline is the rate at the fingerprint's last triage (first sighting, a doubling, or a return), so an
// oscillating rate does not re-triage on every rise (controller's ruling, fix round 1: this reading is the intended one).
//
// Fix round 1 (controller's rulings, 2026-12-10), so the ledger never hides a problem that deserves a fresh look:
//   - EXEMPT_DUTIES (the guard: its findings and its containments) are counted but NEVER marked repeat: a VM contained a
//     second time in a week, or a second probe by the same sandbox under the same rule, is triaged as before.
//   - A duty that reports a problem CLEARED (its "recovered" event, carrying `clears`) marks the matching entry fixed
//     (fixed_by "duty"), so the problem's next occurrence is "returned" and triaged. `cli.ts ledger fixed` still works.
//   - Fail open: a malformed stored entry is replaced as if new (triaged), and ledgerItemsOrPlain() turns any exception in
//     the ledger step into plain feed items (no marks, so triaged) plus one log line.
//
// Pure functions only (no I/O): the duty runner (duties.ts) applies them to the Ledger document inside the same commit
// that writes the Watch feed; the console, CLI and MCP read the document (main.ts, ui.ts). Every stored text is the
// duty's text after feedText (one printable line, secrets redacted), normalised and clipped.
import { createHash } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";
import { printableLine, scrubShapes } from "./scrub.ts";

export type LedgerState = "open" | "acknowledged" | "fixed";
/** Duties whose alerts are never suppressed as repeats: the guard's findings and containments (ruling 1), and the daily
 *  backups duty (fix round 1 ruling: a repeated backup failure must never be hidden; it reports no recoveries, so ruling 2
 *  could not reopen it). Still counted, for the recurring section. */
export const EXEMPT_DUTIES: ReadonlySet<string> = new Set(["guard", "backups"]);
export type LedgerEntry = {
	id: string; duty: string; scope: string;
	/** the normalised message (no counts or times), clipped: what the CLI and console show */
	pattern: string;
	first_seen: string; last_seen: string; count: number;
	/** hour (UTC, "YYYY-MM-DDTHH") -> summed weight of the sightings in it, last 7 days only */
	hours: Record<string, number>;
	/** the hourly rate at the last triage: a sighting at twice this rate is triaged again */
	base_rate: number;
	state: LedgerState; state_at?: string;
	/** who set "fixed": the owner (cli.ts ledger fixed) or the duty itself, when it reported the problem cleared */
	fixed_by?: "owner" | "duty";
	/** hash of [duty, scope, subject] when the alert had a subject: what a duty's "cleared" report (by subject) matches */
	rkey?: string;
	/** how many times this fingerprint started a triage */
	triaged: number;
};
export type LedgerDoc = { byId: Record<string, LedgerEntry> };
/** One alert as a duty raises it. scope: the VM it concerns ("host" when absent); subject: an exact identity key (hashed
 *  unchanged, so it must hold no count or time); pattern: the message part to use instead of the text (the log sweep's
 *  own template); weight: the sighting's weight for the hourly rate (default 1). */
/** clears (on a "recovered" event, ruling 2): which alert the duty reports as cleared, by its subject (and scope) where the
 *  alert had one, or else by the alert's own text (fingerprinted as the alert was). */
export type LedgerEvent = { level: "alert" | "recovered" | "info"; text: string; scope?: string; subject?: string; pattern?: string; weight?: number;
	clears?: { subject?: string; scope?: string; text?: string } };
export type LedgerDecision = { id: string; kind: "new" | "repeat" | "rate-doubled" | "returned"; rate: number; base: number };
/** A Watch-feed item with the ledger's two marks: fp (the fingerprint id) on every ledgered alert, repeat on the ones
 *  triage must leave alone. */
export type LedgerFeedItem = { at: string; duty: string; level: "alert" | "recovered" | "info"; text: string; fp?: string; repeat?: boolean };

/** The ledger lives in the agent's store beside the Watch feed (a session document, kept across restarts). */
export const Ledger = defineDoc<LedgerDoc>({
	kind: "vmh000.alert-ledger", version: 1, scope: "session", history: "latest",
	initial: () => ({ byId: {} }), checkpointWhen: () => true,
} as any);

const HOUR = 3600_000, DAY = 24 * HOUR;
/** A repeat within this time of the last sighting is suppressed; later, it is triaged again ("returned"). */
export const LEDGER_WINDOW_MS = 7 * DAY;
/** Entries not seen for this long are dropped (their notes go with them). */
export const LEDGER_KEEP_MS = 30 * DAY;
/** At most this many entries (the least recently seen go first). */
export const LEDGER_MAX = 500;
const PATTERN_MAX = 200;

export function newLedger(): LedgerDoc { return { byId: {} }; }

/** Fold what varies between repeats of one problem into placeholders. Order matters: whole ids first (a UUID or MAC
 *  holds digits and hex that later rules would split), timestamps before clock times and numbers. */
export function normaliseAlert(text: string): string {
	let s = String(text ?? "")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
		.replace(/\b[0-9a-f]{2}(?::[0-9a-f]{2}){5}\b/gi, "<mac>")
		.replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g, "<time>")
		.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "<ip>")
		.replace(/(?<![\w:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4})*::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?(?![\w:])/gi, "<ip6>")
		.replace(/\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b/g, "<time>")
		.replace(/\bport \d{1,5}\b/gi, "port <port>")
		.replace(/\bSHA256:[A-Za-z0-9+/]{20,}=*/g, "<hash>")
		.replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
		.replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, "<hex>")
		// line counts written by the log sweep and others: "(x8 in the hour)", "x1128"
		.replace(/\bx\d+\b/g, "x<n>");
	// Free-standing numbers (counts, sizes, percentages, durations) fold; digits that are PART OF A NAME are kept: a digit
	// run right after a letter (tty1, sda1), or after "-", "_" or "@" that follows a letter or digit (guest-a1, vm-01).
	// Status and exit codes are identities, not counts, so a number right after "HTTP", "exit", "status", "code", "errno"
	// or "signal" is kept too ("HTTP 401" and "HTTP 502" are two problems).
	s = s.replace(/\d+(?:\.\d+)*/g, (m, i: number, all: string) => {
		const p1 = all[i - 1] ?? "", p2 = all[i - 2] ?? "";
		if (/[A-Za-z]/.test(p1) || (/[-_@]/.test(p1) && /[A-Za-z0-9]/.test(p2))) return m;
		if (/\b(?:HTTP|exit|status|code|errno|signal)[ =:]$/i.test(all.slice(Math.max(0, i - 8), i))) return m;
		return "<n>";
	});
	return s.replace(/\s+/g, " ").trim();
}

/** The fingerprint id: 16 hex of a SHA-256 over the parts joined as JSON (a "|" inside a VM name or message cannot make
 *  two different tuples one key). `pattern`, when given, replaces the text as the message part. */
export function fingerprint(duty: string, text: string, scope = "host", subject?: string, pattern?: string): string {
	const msg = patternOf(text, pattern);
	return createHash("sha256").update(JSON.stringify([duty, scope || "host", subject ?? null, msg])).digest("hex").slice(0, 16);
}

/** The message part: a pattern the duty supplies is used AS GIVEN (white space folded only). It is the duty's own folded
 *  template (the log sweep's, where a Windows event id is the kind and must stay whole), so normalising it again would
 *  merge two kinds. Otherwise the text, normalised. */
function patternOf(text: string, pattern?: string): string {
	return pattern !== undefined ? String(pattern).replace(/\s+/g, " ").trim() : normaliseAlert(text);
}
const hourKey = (t: number) => new Date(t).toISOString().slice(0, 13);
const rkeyOf = (duty: string, scope: string, subject: string) => createHash("sha256").update(JSON.stringify([duty, scope || "host", subject])).digest("hex").slice(0, 16);
/** A stored entry the code can rely on. Anything else (a hand-edited or damaged store) is treated as absent: the alert is
 *  then recorded as new and triaged (fail open), and the row views skip it. */
function wellFormed(e: any): e is LedgerEntry {
	return !!e && typeof e === "object" && typeof e.id === "string" && typeof e.duty === "string" && typeof e.pattern === "string"
		&& Number.isFinite(e.count) && Number.isFinite(e.base_rate) && Number.isFinite(e.triaged)
		&& typeof e.first_seen === "string" && Number.isFinite(Date.parse(e.first_seen)) && typeof e.last_seen === "string" && Number.isFinite(Date.parse(e.last_seen))
		&& !!e.hours && typeof e.hours === "object" && !Array.isArray(e.hours) && (e.state === "open" || e.state === "acknowledged" || e.state === "fixed");
}
const iso = (t: number) => new Date(t).toISOString();
const clean = (s: string) => printableLine(scrubShapes(s)).slice(0, PATTERN_MAX);

/** Count one alert into the ledger (mutates `doc`, which is the commit's draft) and say what triage should do with it.
 *  new / returned: triage as before; rate-doubled: triage once more (through one extra feed item); repeat: no triage. */
export function recordAlert(doc: LedgerDoc, duty: string, ev: LedgerEvent, now: number): LedgerDecision {
	const scope = ev.scope || "host";
	const id = fingerprint(duty, ev.text, scope, ev.subject, ev.pattern);
	const w = Number.isFinite(ev.weight) && (ev.weight as number) > 0 ? Math.min(ev.weight as number, 1e9) : 1;
	const h = hourKey(now);
	const prev = Object.hasOwn(doc.byId, id) && wellFormed(doc.byId[id]) ? doc.byId[id] : undefined;
	if (!prev) {
		doc.byId[id] = { id, duty, scope, pattern: clean(patternOf(ev.text, ev.pattern)), first_seen: iso(now), last_seen: iso(now), count: 1, hours: { [h]: w }, base_rate: w, state: "open", triaged: 1,
			...(ev.subject !== undefined ? { rkey: rkeyOf(duty, scope, ev.subject) } : {}) };
		return { id, kind: "new", rate: w, base: w };
	}
	// A fresh object, never an in-place write into a value that may be frozen (the durable runtime freezes published state).
	const hours: Record<string, number> = {};
	for (const [k, v] of Object.entries(prev.hours ?? {})) if (Date.parse(`${k}:00:00Z`) > now - LEDGER_WINDOW_MS) hours[k] = v;
	hours[h] = (hours[h] ?? 0) + w;
	const rate = hours[h];
	// Exempt duties (ruling 1) are always investigated: counted here, but every sighting decides as a return would.
	const returned = EXEMPT_DUTIES.has(duty) || prev.state === "fixed" || now - Date.parse(prev.last_seen) > LEDGER_WINDOW_MS;
	const doubled = !returned && rate >= 2 * Math.max(prev.base_rate, 1e-9);
	const kind: LedgerDecision["kind"] = returned ? "returned" : doubled ? "rate-doubled" : "repeat";
	const base = prev.base_rate;
	doc.byId[id] = { ...prev, last_seen: iso(now), count: prev.count + 1, hours,
		base_rate: kind === "repeat" ? prev.base_rate : rate,
		state: prev.state === "fixed" ? "open" : prev.state, ...(prev.state === "fixed" ? { state_at: iso(now), fixed_by: undefined } : {}),
		triaged: prev.triaged + (kind === "repeat" ? 0 : 1) };
	return { id, kind, rate, base };
}

/** The runner's step: one duty run's events as Watch-feed items. Texts must already have passed feedText. Alerts are
 *  ledgered: fp on each, repeat on the ones triage must skip, and after a doubled rate one extra alert (not ledgered
 *  itself) that triage takes. Info and recovered events pass through unchanged. */
export function ledgerFeedItems(doc: LedgerDoc, duty: string, events: LedgerEvent[], now: number, at: string): LedgerFeedItem[] {
	// A document without the map (never expected from the store; a stand-in in a test) gets an empty one.
	if (!doc.byId || typeof doc.byId !== "object") doc.byId = {};
	const items: LedgerFeedItem[] = [];
	for (const e of events) {
		if (e.level !== "alert") {
			if (e.level === "recovered" && e.clears) clearedByDuty(doc, duty, e.clears, now);
			items.push({ at, duty, level: e.level, text: e.text });
			continue;
		}
		const d = recordAlert(doc, duty, e, now);
		items.push({ at, duty, level: "alert", text: e.text, fp: d.id, ...(d.kind === "repeat" || d.kind === "rate-doubled" ? { repeat: true } : {}) });
		if (d.kind === "rate-doubled") {
			const en = doc.byId[d.id];
			items.push({ at, duty, level: "alert", fp: d.id,
				text: clean(`recurring alert ${d.id}: rate doubled to ${fmt(d.rate)}/h (was ${fmt(d.base)}/h at its last investigation; seen ${en.count} times since ${en.first_seen.slice(0, 10)}): ${e.text}`) });
		}
	}
	pruneLedger(doc, now);
	return items;
}
const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

/** Ruling 2: the duty reports a problem cleared, so its entry (or entries: one subject can have had several texts) is
 *  marked fixed by the duty; the next occurrence is then "returned" and triaged. By subject when the alert had one,
 *  else by the alert's own text. */
function clearedByDuty(doc: LedgerDoc, duty: string, c: NonNullable<LedgerEvent["clears"]>, now: number) {
	const scope = c.scope || "host";
	const fix = (id: string) => { const e = doc.byId[id]; if (wellFormed(e) && e.duty === duty && e.state !== "fixed") doc.byId[id] = { ...e, state: "fixed", state_at: iso(now), fixed_by: "duty" }; };
	if (typeof c.subject === "string") { const rk = rkeyOf(duty, scope, c.subject); for (const [id, e] of Object.entries(doc.byId)) if ((e as any)?.rkey === rk) fix(id); }
	else if (typeof c.text === "string") { const id = fingerprint(duty, c.text, scope); if (Object.hasOwn(doc.byId, id)) fix(id); }
}

/** Ruling 3 (fail open): the runner's ledger step. `doc` is the Ledger draft, or undefined when it could not be read.
 *  Any exception (a damaged document, a bug here) gives the plain items the feed had before the ledger: no fp, no repeat,
 *  so every alert is triaged exactly as without the ledger; `log` gets one line. */
export function ledgerItemsOrPlain(doc: LedgerDoc | undefined, duty: string, events: LedgerEvent[], now: number, at: string, log: (m: string) => void): LedgerFeedItem[] {
	try {
		if (!doc || typeof doc !== "object") throw new Error("the ledger document could not be read");
		return ledgerFeedItems(doc, duty, events, now, at);
	} catch (e: any) {
		log(`ledger: ${duty}: step skipped, alerts go to triage unmarked (${String(e?.message ?? e).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 160)})`);
		return events.map((ev) => ({ at, duty, level: ev.level, text: ev.text }));
	}
}

/** Should triage investigate this Watch-feed item? Alerts from the duties, except a ledgered repeat. Items written
 *  before the ledger (no marks) are taken as before. */
export function triageTakes(item: { duty?: unknown; level?: unknown; repeat?: unknown } | null | undefined): boolean {
	return !!item && item.duty !== "triage" && item.level === "alert" && item.repeat !== true;
}

/** Mark a fingerprint acknowledged or fixed (a note in the agent's store). False when the id is unknown. */
export function setLedgerState(doc: LedgerDoc, id: string, state: LedgerState, now: number): boolean {
	if (!/^[0-9a-f]{16}$/.test(id) || !Object.hasOwn(doc.byId, id)) return false;
	doc.byId[id] = { ...doc.byId[id], state, state_at: iso(now), fixed_by: state === "fixed" ? "owner" : undefined };
	return true;
}

/** Drop entries unseen for LEDGER_KEEP_MS, then hold the cap (least recently seen first). */
export function pruneLedger(doc: LedgerDoc, now: number) {
	for (const [k, e] of Object.entries(doc.byId)) if (!(now - Date.parse(e.last_seen) <= LEDGER_KEEP_MS)) delete doc.byId[k];
	const keys = Object.keys(doc.byId);
	if (keys.length > LEDGER_MAX)
		for (const k of keys.sort((a, b) => doc.byId[a].last_seen.localeCompare(doc.byId[b].last_seen)).slice(0, keys.length - LEDGER_MAX)) delete doc.byId[k];
}

export type LedgerRow = { id: string; duty: string; scope: string; pattern: string; count: number; trend: "new" | "rising" | "steady" | "falling" | "quiet"; rate: number; state: LedgerState; first_seen: string; last_seen: string };
/** Trend: sightings (weighted) of the last 24 h against the 24 h before. */
function row(e: LedgerEntry, now: number): LedgerRow {
	let last = 0, before = 0;
	for (const [k, v] of Object.entries(e.hours ?? {})) {
		const age = now - Date.parse(`${k}:00:00Z`);
		if (age < DAY) last += v; else if (age < 2 * DAY) before += v;
	}
	const trend: LedgerRow["trend"] = before === 0 ? (last > 0 ? "new" : "quiet") : last >= 2 * before ? "rising" : 2 * last <= before ? "falling" : "steady";
	return { id: e.id, duty: e.duty, scope: e.scope, pattern: e.pattern, count: e.count, trend, rate: e.hours?.[hourKey(Date.parse(e.last_seen))] ?? 0, state: e.state, first_seen: e.first_seen, last_seen: e.last_seen };
}
/** The Watch feed's "recurring" section: the 10 open fingerprints seen more than once, most frequent first. */
export function recurringSection(doc: LedgerDoc | null | undefined, now: number, n = 10): LedgerRow[] {
	return Object.values(doc?.byId ?? {}).filter((e) => wellFormed(e) && e.state === "open" && e.count >= 2).map((e) => row(e, now))
		.sort((a, b) => b.count - a.count || b.last_seen.localeCompare(a.last_seen)).slice(0, n);
}
/** The same rows for MCP: counts and fingerprint ids only (no pattern or scope: they can quote guest text). */
export function recurringForMcp(rows: LedgerRow[]) {
	return rows.map((r) => ({ id: r.id, duty: r.duty, count: r.count, trend: r.trend, last_seen: r.last_seen }));
}
/** Every entry, for the CLI's `ledger`: open first, then acknowledged, then fixed; most frequent first within each. */
export function ledgerList(doc: LedgerDoc | null | undefined, now = Date.now()): LedgerRow[] {
	const order: Record<LedgerState, number> = { open: 0, acknowledged: 1, fixed: 2 };
	return Object.values(doc?.byId ?? {}).filter(wellFormed).map((e) => row(e, now)).sort((a, b) => order[a.state] - order[b.state] || b.count - a.count || b.last_seen.localeCompare(a.last_seen));
}
