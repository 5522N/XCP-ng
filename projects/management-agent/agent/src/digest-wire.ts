// digest-wire.ts: the digest's wiring (roadmap 2.4 + 2.8, Task 4; spec docs/superpowers/specs/2026-12-12-digest-capacity-design.md,
// "Agent: the digest", rulings 1 and 4-8). digest.ts (Task 3) builds a digest from facts; this module:
//   - reads the facts: the broker's routes through an injected `broker(path)` (main.ts passes brokerGet with a 15 s limit),
//     and the reports, the alert ledger and the duty states in-process (ruling 6), and maps each answer FIELD BY FIELD into
//     digest.ts's DigestSources. Nothing from the broker is spread into a source: a plan's summary, a guard finding's
//     evidence, an autopilot entry's `why` or an outage's cause text can carry text a guest wrote (AGENTS.md rule 4), so only
//     named, typed fields are copied. A source that cannot be read becomes `{ unreadable: <fixed reason> }`, never an error
//     message (an error can quote guest text too);
//   - runs the schedule: a daily digest for the 24 h to 09:00 local and, on Mondays, a weekly one for the 7 days to 09:00
//     local; `tick()` (main.ts calls it every minute) builds whichever of the two LATEST due digests has no file yet, so a
//     restart, a missed minute or days of downtime all come down to one rule, and only the latest missed digest of each kind
//     is built (spec "Left to the builder": build only the latest); a window that starts before the store's first-start
//     marker is never built (Ruling O: no quiet period claimed from missing records);
//   - asks the model for the summary (scheduled digests only, 60 s limit, every line through checkSummary) and stores the
//     digest whatever the model does;
//   - keeps the store: /data/digests/daily/YYYY-MM-DD.json (90 kept) and /data/digests/weekly/YYYY-Www.json (104 kept),
//     written atomically (a temporary file, then a rename);
//   - answers "since you last looked" (a live digest from code only, never the model, clamped to 30 days: ruling 1) and keeps
//     the two last-looked times, console and session (ruling 4: one owner, two global times, no per-client keys).
// Everything is injected (clock, folder, broker, model, in-process readers, time zone), so the tests run without a live
// service; importing this module starts nothing. Not pushed anywhere: no phone push, no Mac notification, no LOG.md line.
//
// Times: local means the container's TZ (Europe/London, compose.yaml), or deps.tz. Local dates and hours come from Intl
// with that zone, so the summer-time changes follow the zone database. A daily window runs from 09:00 local the day before
// to 09:00 local (the spec's "24 hours to 09:00 local"), so consecutive windows always meet: on the two change days the
// window is 23 h (March) or 25 h (October). A fixed to - 24 h would instead count an hour twice in March and miss the
// daytime hour 09:00-10:00 local before the October change. The weekly window runs from the Monday before, 09:00 local.
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildDigest, checkSummary, summaryPrompt, type Capacity, type Digest, type DigestSources, type PlanRow } from "./digest.ts";
import { DECISION_ID_RE, DECISION_SEED, DECISION_TEXT_MAX, isoDateOk, markLines, type Decision, type TrendsSource } from "./digest-extra.ts";
import type { Report } from "./reports.ts";
import { localStamp } from "./digest-view.ts";
import { restoresFacts, UNAVAILABLE as RESTORES_UNAVAILABLE, vmLabel as restoreLabel } from "./restores-view.ts";
import { biosFacts, UNAVAILABLE as BIOS_UNAVAILABLE } from "./bios-view.ts";
import { auditDigestFacts, auditFacts, UNAVAILABLE as AUDIT_UNAVAILABLE } from "./audit-view.ts";
// Roadmap 3.3 Task 5: the incident memory's digest facts (ids and counts only).
import { memoryFacts, UNAVAILABLE as MEMORY_UNAVAILABLE, type MemoryFacts } from "./memory-view.ts";
import { entryInsights, idsToProbe, memoryDigestFacts, PLAN_READS_ALL_MAX, readPlanFacts, retractsOf, type LessonTrialsDigest, type PlanFact } from "./memory-insight.ts";
/** At most this many ?history reads for one digest's retract count (the store is small; past it the count is unknown). */
const MEMORY_PROBES_MAX = 40;

// ------------------------------------------------------------------------------------------------ types and constants

export type DigestMode = "on" | "off";
export type StoredKind = "daily" | "weekly";
export type Looker = "console" | "session";
/** A read of one broker route: `path` is the verb after /v1/ with its query ("capacity?from=..."). Rejects as brokerGet
 *  does: an Error with `status` for an HTTP error, without one when the broker did not answer. */
export type BrokerRead = (path: string) => Promise<unknown>;
type Maybe<T> = T | Promise<T>;

export type DigestDeps = {
	broker: BrokerRead;
	/** The incident reports (reports.ts state), read in-process (ruling 6). */
	reports(): Maybe<Report[]>;
	/** The alert ledger document ({ byId: { <id>: { duty, state, ... } } }), read in-process. */
	ledger(): Maybe<unknown>;
	/** The duties' status map from the Watch feed ({ <duty>: { ok, pending?, summary } }), read in-process. */
	duties(): Maybe<unknown>;
	/** The agent's model: the prompt in, the answer's lines out. `deadline` (epoch ms) is when the wiring stops waiting: a
	 *  call still queued for the model slot by then should not start (main.ts checks it when the slot is granted). */
	model(prompt: string, deadline?: number): Promise<string[]>;
	now(): number;
	/** The store folder (/data/digests in the container). */
	dir: string;
	/** The local time zone; default the process's own (the container's TZ). */
	tz?: string;
	log(m: string): void;
	/** Default digestMode() of the environment (DIGEST, from model.conf AGENT_DIGEST through up.sh and compose.yaml). */
	mode?: DigestMode;
	/** The model summary's limit (default MODEL_LIMIT_MS); the tests shorten it. */
	modelLimitMs?: number;
	/** Roadmap 3.3 Task 5 fix round 1 (minor 4): when the incident reports started (main.ts: the reports side file's since), the
	 *  fix checks' coverage floor, the same as the insight tick's. Absent: the oldest report kept. */
	reportsSince?(): number | undefined;
	/** Roadmap 3.3 Task 5 fix round 1 (minor 5): final plan records already read (shared with the insight tick). */
	planCache?: Map<string, PlanFact>;
	/** Task 6b, ambition 5: the owner's open and done decisions. createDigests supplies it from decisions.json; a direct
	 *  readSources caller without it gets the section's "could not read" line. */
	decisions?(): Maybe<Decision[]>;
	/** When the agent process started (epoch ms); default deps.now() when createDigests is called (main.ts calls it once at
	 *  start). The first-run rule (final review Important 1) compares due windows with it. */
	startedAt?: number; // Ruling O: the first-start marker takes this value on a fresh store
	/** Roadmap 3.6 (Explain this): the kept explanations since an epoch-ms time, as explain-wire.ts list() gives them (rows with a
	 *  key, kind, status, verdict word, time and rating, never item or answer text). Absent: the digest has no explanations section;
	 *  a throw makes the section's one "could not read" line. */
	explained?(since: number): Maybe<unknown[]>;
};

/** The model summary's time limit (spec: "If the model is unavailable or slow (limit 60 s), the digest is complete without"). */
export const MODEL_LIMIT_MS = 60_000;
/** Kept in the store: dailies and weeklies (spec: daily 90 days, weekly 104 weeks; one file per day or week). */
export const KEEP_DAILY = 90, KEEP_WEEKLY = 104;
/** The live "since" view reaches back at most this far (ruling 1). */
export const SINCE_MAX_MS = 30 * 24 * 3600_000;
/** "Since" with no time and no last look: the last 24 hours (spec, session start). */
export const SINCE_DEFAULT_MS = 24 * 3600_000;
/** The hour (local) at which a digest is due. */
export const DUE_HOUR = 9;
const H = 3600_000, DAY = 24 * H, MIN = 60_000;
/** The autopilot status lists its newest 30 ledger entries and the guard its newest 50 findings (broker autopilot.ts and
 *  guard.ts status()): a list that long may not reach back over the whole window, so it names its oldest entry (ruling 5). */
const AUTOPILOT_LIST_MAX = 30, GUARD_LIST_MAX = 50;
/** Autopilot runbooks whose ledger `target` is a VM name (broker autopilot.ts run() call sites). */
const AUTOPILOT_VM_RB = new Set(["start", "reboot", "patch"]);
/** An open ledger entry counts as waiting only if it was seen in the ledger's own repeat window before the digest's end:
 *  an entry stays "open" until acknowledged or fixed (ledger.ts prunes it only after 30 days unseen), so without this an
 *  alert that stopped long ago would stay in "Waiting for you" for a month. */
const LEDGER_RECENT_MS = 7 * 24 * 3600_000;
/** A stored digest's file name: the id plus ".json". A temporary file never matches (it starts with a dot). */
const ID_RE: Record<StoredKind, RegExp> = { daily: /^\d{4}-\d{2}-\d{2}$/, weekly: /^\d{4}-W\d{2}$/ };

/** The off switch: AGENT_DIGEST in model.conf (DIGEST in the container), "on" (the default) or "off". An unknown value runs
 *  on (the digest only reads and stores; model.sh refuses an unknown value before the container starts anyway). */
export function digestMode(v: string | undefined = process.env.DIGEST, log?: (m: string) => void): DigestMode {
	const s = v ?? "";
	if (s === "" || s === "on") return "on";
	if (s === "off") return "off";
	log?.(`digest: AGENT_DIGEST must be on or off ("${s.replace(/[^\x20-\x7e]/g, "?").slice(0, 20)}"); running on`);
	return "on";
}
/** The start-up log line. */
export function digestLine(mode: DigestMode): string {
	return mode === "on" ? "digest: on (daily at 09:00 local, weekly on Mondays; stored, never pushed)" : "digest: off (AGENT_DIGEST=off: no builds)";
}

// ------------------------------------------------------------------------------------------------ local time

/** The local calendar date and hour of an instant in `tz` (Intl, so the zone database decides summer time). */
function localParts(t: number, tz?: string): { y: number; m: number; d: number; h: number; mi: number } {
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
		.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
	return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute) };
}
/**
 * The instant of a local wall-clock time in `tz`. The zone's offset is read with Intl at a first guess and again at the
 * result (an offset can differ by the change hour between the two), and the answer is checked by formatting it back; a
 * local time that does not exist (the spring gap) or exists twice (the autumn hour) is never asked here, because 09:00 is
 * outside both in every zone that changes at night. NaN when nothing matches.
 */
export function localInstant(y: number, m: number, d: number, h: number, mi: number, s = 0, tz?: string): number {
	const wall = Date.UTC(y, m - 1, d, h, mi, s);
	const offsetAt = (t: number) => { const p = localParts(t, tz); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, new Date(t).getUTCSeconds()) - t; };
	let t = wall - offsetAt(wall);
	t = wall - offsetAt(t);
	const back = localParts(t, tz);
	return back.y === y && back.m === m && back.d === d && back.h === h && back.mi === mi ? t : Number.NaN;
}
/** A calendar date moved by `days` (UTC arithmetic on the date alone, so no zone is involved). */
function addDays(y: number, m: number, d: number, days: number): { y: number; m: number; d: number } {
	const t = new Date(Date.UTC(y, m - 1, d + days));
	return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
/** ISO 8601 week id of a calendar date (weeks start on Monday; week 1 holds the year's first Thursday; the week-year is
 *  the Thursday's year, so Monday 29 Dec 2025 is 2026-W01). */
function isoWeekId(y: number, m: number, d: number): string {
	const t = new Date(Date.UTC(y, m - 1, d)), dow = (t.getUTCDay() + 6) % 7; // Monday 0
	const thu = new Date(t.getTime() + (3 - dow) * DAY), wy = thu.getUTCFullYear();
	const week = 1 + Math.floor((thu.getTime() - Date.UTC(wy, 0, 1)) / (7 * DAY));
	return `${wy}-W${pad(week)}`;
}

/** A due digest: its file id and its window (epoch ms). */
export type Due = { id: string; from: number; to: number };
/** The latest daily digest due at `now`: the latest 09:00 local at or before now, named by that local date; its window
 *  starts at 09:00 local the day before (23 or 25 h long on a clock-change day). */
export function dueDaily(now: number, tz?: string): Due {
	const p = localParts(now, tz);
	// Before 09:00 local, today's digest is not due yet: the latest due one is yesterday's.
	const day = p.h < DUE_HOUR ? addDays(p.y, p.m, p.d, -1) : { y: p.y, m: p.m, d: p.d };
	const prev = addDays(day.y, day.m, day.d, -1);
	return { id: `${day.y}-${pad(day.m)}-${pad(day.d)}`, from: localInstant(prev.y, prev.m, prev.d, DUE_HOUR, 0, 0, tz), to: localInstant(day.y, day.m, day.d, DUE_HOUR, 0, 0, tz) };
}
/** The latest weekly digest due at `now`: Monday 09:00 local at or before now, named by that Monday's ISO week. */
export function dueWeekly(now: number, tz?: string): Due {
	const daily = dueDaily(now, tz), [y, m, d] = daily.id.split("-").map(Number);
	// The daily's date has its 09:00 at or before now, so the Monday on or before that date does too.
	const back = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
	const mon = addDays(y, m, d, -back), before = addDays(mon.y, mon.m, mon.d, -7);
	return { id: isoWeekId(mon.y, mon.m, mon.d), from: localInstant(before.y, before.m, before.d, DUE_HOUR, 0, 0, tz), to: localInstant(mon.y, mon.m, mon.d, DUE_HOUR, 0, 0, tz) };
}

// ------------------------------------------------------------------------------------------------ sources

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const str = (x: unknown): x is string => typeof x === "string";
const isoOk = (x: unknown): x is string => str(x) && Number.isFinite(Date.parse(x));
const asIso = (x: unknown): string | undefined => (isoOk(x) ? new Date(Date.parse(x)).toISOString() : undefined);
/** A fixed reason for a failed broker read: never the error's own text (ruling: guest text must not reach a line). */
function reasonOf(e: unknown): string {
	const st = isObj(e) ? (e as { status?: unknown }).status : undefined;
	return typeof st === "number" ? `the broker answered HTTP ${st}` : "the broker did not answer";
}
const U = (unreadable: string) => ({ unreadable });
/** Run one source's read and mapping; anything thrown becomes `{ unreadable }` with a fixed reason. A mapping that finds
 *  the wrong shape throws Malformed (its reason is fixed text too). */
class Malformed extends Error {}
async function source<T>(read: () => Promise<T>, why: (e: unknown) => string = reasonOf): Promise<T | { unreadable: string }> {
	try { return await read(); }
	catch (e) { return U(e instanceof Malformed ? e.message : why(e)); }
}
/** A route that answers HTTP 200 with `{ error }` (the availability and metrics stores when closed) is unreadable. */
function body(x: unknown, what = "the answer was malformed"): Record<string, any> {
	if (!isObj(x)) throw new Malformed(what);
	if (str(x.error)) throw new Malformed("the broker could not read it now");
	return x;
}
const qs = (from: number, to: number) => `from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}`;
/** Plans still open (not finished): these are not "changes". */
const OPEN_STATUS = new Set(["pending", "approved", "executing", "resuming"]);
/** How a plan was approved, in fixed words (the passkey's label in `by` is free text chosen at registration: never shown). */
const APPROVER: Record<string, string> = { passkey: "owner", policy: "policy", autopilot: "autopilot" };
/** The monthly patch log's "done." line, as patch-monthly.sh writes it at column 0 with the Mac's local time (broker.ts
 *  patchLogSummaries keeps only such lines). */
const PATCH_DONE_RE = /^=== (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) done\. /;
/** VM names as the broker writes them (incidents.ts / reports.ts VM_RE); anything else is not copied. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const name = (x: unknown): string | undefined => (str(x) && NAME_RE.test(x) ? x : undefined);
/** An XO VM uuid (the broker's records are keyed by it). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * The label of a VM row in the availability, Arc gap and trend figures (final review minor 3): its name when the name
 * passes NAME_RE, else its uuid (as the broker labels a VM that is gone), else the fixed words "an unnamed VM". A VM whose
 * XO name fails NAME_RE (a space, a non-ASCII letter: "Media server") is thus still counted, never silently taken for "up".
 * The name itself is never copied when it fails: NAME_RE stays the text-safety boundary, and a uuid holds no free text.
 */
const vmLabel = (n: unknown, uuid: unknown): string => name(n) ?? (str(uuid) && UUID_RE.test(uuid) ? uuid.toLowerCase() : "an unnamed VM");

/**
 * Read every source for the window [from, to) and map it into DigestSources. The broker reads run in parallel; each
 * failure is confined to its own source. Field-by-field mapping only (see the header).
 */
export async function readSources(deps: DigestDeps, from: number, to: number, opts: { trends?: boolean } = {}): Promise<DigestSources> {
	const get = deps.broker, win = qs(from, to);
	// One windowed plans read feeds three sources (changes, waiting, held); one patch-status read feeds two.
	const plansP = get(`plans?${win}`).then((x) => body(x));
	const patchP = get("patch-status").then((x) => body(x));
	plansP.catch(() => {}); patchP.catch(() => {}); // each consumer below handles the rejection itself
	// Roadmap 2.7 (restore proofs): /v1/restores through restores-view.ts (field by field; reasons and file names dropped), read
	// alongside the others. A broker error keeps its fixed reason (reasonOf); the broker's 200 { error } (it could not read the
	// VM list, or has no restores at all) is unreadable with a fixed reason, never an empty rotation.
	const restoresP = source(async () => {
		const raw = await get("restores");
		let f;
		try { f = restoresFacts(raw); } catch { throw new Malformed("the answer was malformed"); }
		if (f.error) throw new Malformed(RESTORES_UNAVAILABLE); // review M3: neutral words (the broker may have no restores at all)
		return f;
	});

	// Roadmap 2.2 (host_bios): /v1/bios through bios-view.ts (field by field: no notes, no read_error text; the verdict only in
	// its fixed shape). Only the experiments the system ran are kept (hand runs and restores are not), as fixed facts.
	const biosP = source(async () => {
		const raw = await get("bios");
		let f;
		try { f = biosFacts(raw); } catch { throw new Malformed("the answer was malformed"); }
		if (f.error) throw new Malformed(BIOS_UNAVAILABLE);
		return { experiments: f.experiments.filter((r) => r.by === "plan" && !r.restore).map((r) => ({ plan: r.plan, setting: r.setting, from: r.from, to: r.to, ended: r.ended,
			outcome: r.outcome, reason: r.reason, verdict: r.report?.verdict ?? null })) };
	});

	const [reports, plans, waiting, heldPlans, patch, autopilot, guard, ledgerOpen, dutiesNotOk, availability, arcGaps, backups, capacity,
		patchDay, firmware, xoUpdates, sandboxesExpiring, inventory] = await Promise.all([
		source(async () => { const r = await deps.reports(); if (!Array.isArray(r)) throw new Malformed("the reports state was malformed"); return r; }, () => "the reports state could not be read"),
		source(async () => {
			const b = await plansP;
			if (!Array.isArray(b.plans)) throw new Malformed("the answer was malformed");
			const items: PlanRow[] = [];
			for (const p of b.plans) {
				if (!isObj(p) || !str(p.id) || !str(p.verb) || !str(p.status) || OPEN_STATUS.has(p.status)) continue;
				// When it happened: the job's end, else the decision (a denial, an expiry), else its lapse or creation.
				const at = asIso(p.job?.finished) ?? asIso(p.decision?.at) ?? asIso(p.lapsed) ?? asIso(p.created);
				if (!at) continue;
				const vm = name(p.resolved?.vm) ?? name(p.resolved?.name) ?? name(p.args?.vm) ?? name(p.args?.name);
				const approver = p.decision?.kind === "approved" ? APPROVER[String(p.decision?.via)] : undefined;
				items.push({ id: p.id, verb: p.verb, status: p.status, at, ...(vm ? { vm } : {}), ...(approver ? { approver } : {}) });
			}
			const kept = asIso(b.truncated_before);
			return { items, ...(kept ? { kept_from: kept } : {}) };
		}),
		source(async () => {
			const b = await plansP;
			if (!Array.isArray(b.plans)) throw new Malformed("the answer was malformed");
			// Waiting at the window's end: a pending plan whose approval had not expired by then. A restore card (roadmap 2.7) also
			// names the VM it would prove: its resolved name, through restores-view.ts's label rule (a name of the broker's source
			// shape, spaces allowed; anything else is left out rather than copied).
			return { plans: b.plans.filter((p: any) => isObj(p) && p.status === "pending" && str(p.id) && str(p.verb) && Date.parse(p.expires) > to).map((p: any) => {
				const vm = p.verb === "restore_test" && str(p.resolved?.vm) ? restoreLabel(p.resolved.vm, "") : "";
				const bios = biosTarget(p);
				return { id: p.id as string, verb: p.verb as string, ...(vm ? { vm } : {}), ...(bios ? { bios } : {}) };
			}) };
		}),
		source(async () => {
			const b = await plansP;
			if (!Array.isArray(b.plans)) throw new Malformed("the answer was malformed");
			return b.plans.filter((p: any) => isObj(p) && p.status === "approved" && str(p.id) && str(p.verb) && isoOk(p.held_until))
				.map((p: any) => { const bios = biosTarget(p); return { id: p.id as string, verb: p.verb as string, held_until: asIso(p.held_until)!, ...(bios ? { bios } : {}) }; });
		}),
		source(async () => {
			// /v1/patch-status holds only the LATEST monthly run (its log's "done." line and its failed VMs), not a history:
			// that run is listed when its done line parses; the builder keeps it only if it falls in the window.
			const b = await patchP, lines = Array.isArray(b.latest_log_summary) ? b.latest_log_summary.filter(str) : [];
			const m = [...lines].reverse().map((l: string) => l.match(PATCH_DONE_RE)).find(Boolean);
			if (!m) return { runs: [] };
			const at = localInstant(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], deps.tz);
			if (!Number.isFinite(at)) return { runs: [] };
			const failed = (Array.isArray(b.last_run_failed) ? b.last_run_failed : []).map(name).filter((x: string | undefined): x is string => !!x);
			return { runs: [{ at: new Date(at).toISOString(), ok: failed.length === 0, ...(failed.length ? { failed } : {}) }] };
		}),
		source(async () => {
			const b = body(await get("autopilot"));
			if (!Array.isArray(b.recent)) throw new Malformed(b.running === false ? "the autopilot is not running" : "the answer was malformed");
			// An autopilot action that started a plan is already in the plans list (approved by "autopilot", with its VM):
			// only the entries whose plan is not there (could not start, or the plans read failed) are listed here, so no
			// action is shown twice.
			const shown = new Set<string>();
			try { const pb = await plansP; if (Array.isArray(pb.plans)) for (const p of pb.plans) if (isObj(p) && str(p.id)) shown.add(p.id); } catch { /* plans unreadable: list every entry */ }
			const items = b.recent.filter((e: any) => isObj(e) && str(e.rb) && isoOk(e.at) && !(str(e.plan) && shown.has(e.plan))).map((e: any) => {
				// `target` is a VM name for start, reboot and patch, "<vm>/<unit>" for a service restart, a backup job's name or
				// a snapshot's uuid otherwise: only a VM is named.
				const vm = e.rb === "service" ? name(String(e.target ?? "").split("/")[0]) : AUTOPILOT_VM_RB.has(e.rb) ? name(e.target) : undefined;
				// A runbook that could not start is still the autopilot acting; say so in the runbook's own words.
				return { at: asIso(e.at)!, runbook: e.outcome === "failed" ? `${e.rb} (failed)` : String(e.rb), ...(vm ? { vm } : {}) };
			});
			const all = b.recent.filter((e: any) => isObj(e) && isoOk(e.at)).map((e: any) => asIso(e.at)!).sort();
			return { items, ...(b.recent.length >= AUTOPILOT_LIST_MAX && all.length ? { kept_from: all[0] } : {}) };
		}),
		source(async () => {
			const b = body(await get("guard"));
			if (!Array.isArray(b.findings)) throw new Malformed(b.running === false ? "the guard is not running" : "the answer was malformed");
			// Only findings the guard acted on (contained_at) are containments; observe-mode findings are not changes.
			const items = b.findings.filter((f: any) => isObj(f) && isoOk(f.contained_at) && name(f.vm)).map((f: any) => ({ at: asIso(f.contained_at)!, vm: f.vm as string }));
			const firsts = b.findings.filter((f: any) => isObj(f) && isoOk(f.first)).map((f: any) => asIso(f.first)!).sort();
			return { items, ...(b.findings.length >= GUARD_LIST_MAX && firsts.length ? { kept_from: firsts[0] } : {}) };
		}),
		source(async () => {
			// Open ledger entries (not acknowledged, not fixed): one per recurring alert, by its duty.
			const l = await deps.ledger();
			if (!isObj(l) || !isObj(l.byId)) throw new Malformed("the alert ledger was malformed");
			return Object.values(l.byId).filter((e: any) => isObj(e) && e.state === "open" && str(e.duty) && Date.parse(e.last_seen) >= to - LEDGER_RECENT_MS)
				.map((e: any) => ({ duty: e.duty as string }));
		}, () => "the alert ledger could not be read"),
		source(async () => {
			// Duties not ok now; a pending one (no result yet) is not counted as a problem (duties.ts W0.6).
			const s = await deps.duties();
			if (!isObj(s)) throw new Malformed("the duty states were malformed");
			return Object.entries(s).filter(([, v]) => isObj(v) && v.ok === false && v.pending !== true).map(([k]) => k);
		}, () => "the duty states could not be read"),
		source(async () => {
			// /v1/availability takes only days=7|30, so the window's figures are computed here: the VM list from it, the
			// outages from /v1/availability/outages for the window, each clipped to the window. Up % counts every outage as
			// down, planned ones too (the same rule as the broker's figures).
			const [list, outs] = await Promise.all([get("availability?days=7").then((x) => body(x)), get(`availability/outages?${win}`).then((x) => body(x))]);
			if (!Array.isArray(list.vms) || !Array.isArray(outs.outages)) throw new Malformed("the answer was malformed");
			const span = Math.max(1, to - from);
			const rows = new Map<string, { vm: string; down: number; outages: { class: string; minutes: number }[] }>();
			for (const v of list.vms) { if (isObj(v) && str(v.uuid)) rows.set(v.uuid, { vm: vmLabel(v.name, v.uuid), down: 0, outages: [] }); }
			for (const o of outs.outages) {
				if (!isObj(o) || !str(o.uuid) || typeof o.start !== "number") continue;
				const s = Math.max(o.start, from), e = Math.min(typeof o.end === "number" ? o.end : to, to);
				if (!(e > s)) continue;
				// The owner's re-class (mark) wins over the recorded cause's class.
				const cls = [o.mark?.cls, o.cause?.cls].find((c) => c === "planned" || c === "unplanned" || c === "unexplained");
				if (!cls) continue;
				let r = rows.get(o.uuid);
				if (!r) { r = { vm: vmLabel(o.name, o.uuid), down: 0, outages: [] }; rows.set(o.uuid, r); } // a VM gone from the list since
				r.down += e - s;
				r.outages.push({ class: cls, minutes: Math.round((e - s) / MIN) });
			}
			return { vms: [...rows.values()].map((r) => ({ vm: r.vm, up_pct: Math.round(Math.max(0, 100 * (1 - r.down / span)) * 10) / 10, outages: r.outages })) };
		}),
		source(async () => {
			const b = body(await get(`availability/arc-gaps?${win}`));
			if (!Array.isArray(b.rows)) throw new Malformed("the answer was malformed");
			const gaps: { vm: string; minutes: number }[] = [];
			for (const r of b.rows) {
				if (!isObj(r)) continue;
				const n = vmLabel(r.vm, r.uuid);
				// Clipped to the window: a gap still open has no `to` (it runs to now, so to the window's end here).
				const s = Math.max(Date.parse(r.from), from), e = Math.min(isoOk(r.to) ? Date.parse(r.to) : to, to);
				const minutes = Number.isFinite(s) && Number.isFinite(e) ? Math.max(0, Math.round((e - s) / MIN)) : (typeof r.minutes === "number" ? r.minutes : NaN);
				if (Number.isFinite(minutes)) gaps.push({ vm: n, minutes });
			}
			return { gaps };
		}),
		source(async () => {
			// The last FINISHED run per job (XO lists a running job's log as "pending"; that is no result yet). A job with no
			// finished run among the broker's newest 20 has no known result: ok null, which the builder words "no recent
			// result" (neither failed nor fine; Task 4 concern, fixed in Task 6b).
			const b = body(await get("backups"));
			if (!Array.isArray(b.jobs) || !Array.isArray(b.recent_runs)) throw new Malformed("the answer was malformed");
			const runs = b.recent_runs.filter((r: any) => isObj(r) && str(r.job) && str(r.status) && r.status !== "pending" && r.status !== "running" && isoOk(r.started))
				.sort((x: any, y: any) => Date.parse(y.started) - Date.parse(x.started));
			return { jobs: b.jobs.filter((j: any) => isObj(j) && str(j.name)).map((j: any) => {
				const r = runs.find((x: any) => x.job === j.name);
				return { name: String(j.name), ok: r ? r.status === "success" : null, ...(r ? { at: asIso(r.started)! } : {}) };
			}) };
		}),
		source(async () => {
			// 503 "metrics off" (METRICS_OFF=1), 200 { error } (no store), or Task 1's Capacity plus the broker's `notes`,
			// which are dropped (the builder does not read them). Copied by named fields only.
			const b = body(await get(`capacity?${win}`));
			if (b.version !== 1 || !isObj(b.temperature)) throw new Malformed("the answer was malformed");
			const c: Capacity = { version: 1, from: b.from, to: b.to, temperature: b.temperature, ram: b.ram, vcpu: b.vcpu, storage: Array.isArray(b.storage) ? b.storage : [], watts: b.watts };
			// Task 6a's additions (the top departures, the runway figures) ride along for the builder (digest-extra.ts checks and
			// cleans them) and for the stored figures (capacityRaw).
			for (const k of ["unusual", "runway"] as const) if (b[k] !== undefined) (c as any)[k] = b[k];
			// Why an empty `unusual` list is empty, as a FIXED state read from the broker's note (anomaly.ts / metrics-wire.ts
			// notes.unusual): "N series judged ..." (nothing unusual), "not enough history ..." (until a week of baseline exists),
			// "no complete hour ..." (a short window). The note's text itself never reaches a line.
			const nu = isObj(b.notes) && str(b.notes.unusual) ? b.notes.unusual : "";
			const judged = /^(\d{1,6}) series judged/.exec(nu);
			c.unusual_status = judged ? { state: "judged", judged: Number(judged[1]) } : /^not enough history/i.test(nu) ? { state: "history" } : /^no complete hour/i.test(nu) ? { state: "nohour" } : { state: "unknown" };
			return c;
		}, (e) => (isObj(e) && (e as { status?: unknown }).status === 503 ? "metrics off" : reasonOf(e))),
		source(async () => { const b = await patchP; return str(b.next_run_day) && /^\d{4}-\d{2}-\d{2}$/.test(b.next_run_day) ? b.next_run_day : null; }),
		source(async () => {
			const b = body(await get("firmware"));
			if (!isObj(b.latest) || !Array.isArray(b.latest.components)) throw new Malformed("no firmware check has completed yet");
			// A catalogued update names its catalogue key; one not in the reviewed catalogue yet names its component.
			return b.latest.components.filter((c: any) => isObj(c) && (c.state === "update-catalogued" || c.state === "update-not-catalogued"))
				.map((c: any) => ({ key: c.state === "update-catalogued" && name(c.catalogue_key) ? c.catalogue_key as string : `${name(c.component) ?? "component"} (not catalogued)` }));
		}),
		source(async () => {
			const b = body(await get("xo-updates"));
			if (!isObj(b.latest)) throw new Malformed("no XO update check has completed yet");
			if (b.latest.status === "failed") throw new Malformed("the last XO update check failed");
			return { xo_behind: b.latest.xo_behind === true, node_behind: b.latest.node_behind === true };
		}),
		source(async () => {
			const b = body(await get("sandboxes"));
			if (!Array.isArray(b.sandboxes)) throw new Malformed("the answer was malformed");
			return b.sandboxes.filter((s: any) => isObj(s) && name(s.name) && isoOk(s.expires)).map((s: any) => ({ name: s.name as string, expires: asIso(s.expires)! }));
		}),
		source(async () => {
			const b = body(await get("inventory"));
			if (!Array.isArray(b.vms)) throw new Malformed("the answer was malformed");
			// Non-sandbox VMs (sandboxes are disposable: their updates are not the owner's to-do); a Windows reboot pending counts.
			return b.vms.filter((v: any) => isObj(v) && name(v.vm) && v.policy !== "sandbox").map((v: any) => ({ vm: v.vm as string,
				reboot_needed: v.patch?.reboot_needed === true || v.windows?.reboot_pending === true,
				...(typeof v.patch?.security === "number" && Number.isFinite(v.patch.security) ? { security_updates: v.patch.security } : {}) }));
		}),
	]);
	// Roadmap 3.2 (audit trail; ruling F "stay on Mac": the daily anchor goes into LOG.md and the digest, never pushed):
	// /v1/audit?verify=1 through audit-view.ts (field by field; the head cut to 16 hex), reduced to the head, the records
	// appended in the window (a floor when the broker's last-20 view is all inside it) and the broker's verify result.
	const auditP = source(async () => {
		const f = auditFacts(await get("audit?verify=1"));
		if (f.error) throw new Malformed(AUDIT_UNAVAILABLE);
		return auditDigestFacts(f, from, to);
	});
	// Roadmap 3.3 Task 5 (ambition 5): the incident memory's period. GET /v1/memory (current entries, drafts waiting), the
	// chains of the ids that are not current (GET /v1/memory?history=<id>: superseded or retracted entries and the retract
	// records, probed upwards until an empty answer; more than MEMORY_PROBES_MAX reads, or one that fails, makes "retracted"
	// unknown), the reports state (checked citations, the check's counts), the ledger and the plan records (the computed fix
	// checks and the possibly-obsolete list, as of the window's end). Ids and counts only (memory-insight.ts memoryDigestFacts).
	const memoryP = source(async () => {
		const f = memoryFacts(await get("memory"));
		if (f.error) throw new Malformed(MEMORY_UNAVAILABLE);
		let retracts: { id: string; at: string | null }[] | null = null;
		const probe = idsToProbe(f.entries, 0, MEMORY_PROBES_MAX);
		if (probe) {
			try {
				const hist: unknown[] = [];
				for (const id of probe) hist.push(await get(`memory?history=${id}`));
				// Past the highest current id: retract records (and entries since retracted) until the first empty chain.
				let k = f.entries.reduce((n, e) => Math.max(n, Number(e.id.slice(1)), e.target ? Number(e.target.slice(1)) : 0), 0) + 1;
				for (let reads = probe.length; reads < MEMORY_PROBES_MAX; reads++, k++) {
					const h = await get(`memory?history=m${k}`);
					hist.push(h);
					if (!isObj(h) || !Array.isArray(h.history) || !h.history.length) { retracts = retractsOf(hist); break; }
				}
			} catch { retracts = null; }
		}
		let reportList: unknown = null;
		try { const r = await deps.reports(); reportList = Array.isArray(r) ? r : null; } catch { reportList = null; }
		let ledger: unknown = null;
		try { ledger = await deps.ledger(); } catch { ledger = null; }
		const plans = await readPlanFacts(f.entries.flatMap((e) => e.plans), get, PLAN_READS_ALL_MAX, deps.planCache);
		let coveredFrom: number | undefined;
		try { coveredFrom = deps.reportsSince?.(); } catch { coveredFrom = undefined; }
		const insights = entryInsights(f.entries, { ledger, reports: reportList, plans, now: to, ...(Number.isFinite(coveredFrom) ? { coveredFrom } : {}) });
		const trials = lessonTrialsFacts(f);
		return { ...memoryDigestFacts({ current: f.entries, drafts_open: f.drafts_open, retracts, reports: reportList, insights }, from, to), ...(trials ? { trials } : {}) };
	});
	const restores = await restoresP;
	const bios = await biosP;
	const audit = await auditP;
	const memory = await memoryP;
	// Roadmap 3.6: the kept explanations (in-process), copied field by field into rows the digest builder reads; nothing the
	// model wrote (cause, evidence, notes) is read here, and the item's text is not in a list row.
	const explain = deps.explained ? await source(async () => {
		const rows = await deps.explained!(Math.min(from, to - 1));
		if (!Array.isArray(rows)) throw new Malformed("the answer was malformed");
		return { rows: rows.filter(isObj).map((r) => ({ key: str(r.key) ? r.key : "", kind: str(r.kind) ? r.kind : "", status: str(r.status) ? r.status : "", verdict: str(r.verdict) ? r.verdict : null,
			at: str(r.at) ? r.at : "", ...(str(r.rating) ? { rating: r.rating } : {}),
			// I1: when the rating was given (the weekly tally counts by it); only a strict ISO time passes.
			...(str(r.rated_at) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(r.rated_at) ? { rated_at: r.rated_at } : {}) })).filter((r) => r.key && r.at) };
	}, () => "the explanations could not be read") : undefined;
	// Task 6b, ambition 5: the owner's decisions (in-process, from decisions.json).
	const decisions = await source(async () => {
		if (!deps.decisions) throw new Malformed("decisions are not wired in");
		const d = await deps.decisions();
		if (!Array.isArray(d)) throw new Malformed("the decisions file was malformed");
		return d;
	}, (e) => (e instanceof DecisionError ? e.message : "the decisions file could not be read"));
	// Task 6b, ambition 4 (weekly only): the outages over the 12 weeks before `to`, for the per-VM downtime trend. The reports
	// come from the reports source above (kept 90 days, so 12 weeks are in reach).
	const trends = opts.trends ? await source(async () => {
		const weeks = trendWeeks(to, deps.tz);
		if (!weeks.length || !Number.isFinite(weeks[0].from)) throw new Malformed("the 12-week bounds could not be worked out");
		const b = body(await get(`availability/outages?${qs(weeks[0].from, to)}`));
		if (!Array.isArray(b.outages)) throw new Malformed("the answer was malformed");
		const outages: TrendsSource["outages"] = [];
		for (const o of b.outages) {
			const vm = isObj(o) ? vmLabel(o.name, o.uuid) : undefined;
			// The owner's re-class (mark) wins over the recorded cause's class, as for the window's availability above.
			const cls = [o?.mark?.cls, o?.cause?.cls].find((c) => c === "planned" || c === "unplanned" || c === "unexplained");
			if (isObj(o) && vm && cls && typeof o.start === "number") outages.push({ vm, class: cls, start: o.start, end: typeof o.end === "number" ? o.end : null });
		}
		// The broker's outage route answers at most 500 rows (availability-wire.ts MAX_ROUTE_OUTAGES): a full list may be cut.
		return { weeks, outages, ...(b.outages.length >= OUTAGES_ROUTE_MAX ? { truncated: true } : {}) };
	}) : undefined;
	return { reports, plans, waiting, heldPlans, patch, autopilot, guard, ledgerOpen, dutiesNotOk, availability, arcGaps, backups, capacity,
		due: { patchDay, firmware, xoUpdates, sandboxesExpiring, inventory }, decisions, restores, bios, audit, memory, ...(explain !== undefined ? { explain } : {}), ...(trends ? { trends } : {}) } as DigestSources;
}

/**
 * RSI R1 Task 14 (spec section 9 "Lesson trials" rows; ruling T14a): the buckets of the newest trial word per CURRENT entry and the
 * suspended ids, from the memory facts the source already read (memory-view.ts memoryFacts: each word checked against TRIAL_WORDS,
 * a suspended entry read field by field). Ids only, sorted by number; no title, cause, fix or pattern. Null (no rows) when no
 * entry carries a word and the route listed no suspended entry: a broker before R1, or no trial file yet.
 */
export function lessonTrialsFacts(f: MemoryFacts): LessonTrialsDigest | null {
	const sus = f.suspended ? f.suspended.map((e) => e.id) : null;
	if (!f.entries.some((e) => e.trial) && !(sus && sus.length)) return null;
	const out: LessonTrialsDigest = { current: f.entries.length, helps: [], hurts: [], floor: [], unclear: [], untested: [], stale: [], changed: [], none: [], origin_unknown: [], suspended: null, sealed_floor: [] };
	// Ruling F5: "sealed: floor" is its own bucket (said as such, never as a floor with a kind).
	const bucket: Record<string, keyof LessonTrialsDigest> = { helps: "helps", hurts: "hurts", floor: "floor", "sealed: floor": "sealed_floor", "no clear effect": "unclear", untested: "untested",
		"untested (stale)": "stale", "untested (changed since tested)": "changed" };
	for (const e of f.entries) {
		const k = e.trial ? bucket[e.trial.verdict] : undefined;
		(out[k ?? "none"] as string[]).push(e.id);
		if (e.trial?.origin_unknown) out.origin_unknown.push(e.id);
	}
	const byNum = (xs: string[]) => [...new Set(xs)].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
	for (const k of ["helps", "hurts", "floor", "unclear", "untested", "stale", "changed", "none", "origin_unknown", "sealed_floor"] as const) out[k] = byNum(out[k] ?? []);
	out.suspended = sus ? byNum(sus) : null;
	return out;
}

/** Roadmap 2.2: a host_bios plan's { setting, value } from its resolved fields, only when both are of the catalogue's word
 *  shape (bios-view.ts); anything else, or another verb, gives undefined (never copied). */
function biosTarget(p: any): { setting: string; value: string } | undefined {
	const w = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
	const s = p?.resolved?.setting, v = p?.resolved?.value;
	return p?.verb === "host_bios" && typeof s === "string" && typeof v === "string" && w.test(s) && w.test(v) ? { setting: s, value: v } : undefined;
}

/** The broker's outage route's row cap (availability-wire.ts MAX_ROUTE_OUTAGES). */
const OUTAGES_ROUTE_MAX = 500;
/** Weeks in the weekly digest's trends (spec ambition 4: "over the last 12 weeks"). */
export const TREND_WEEKS = 12;
/**
 * The TREND_WEEKS week windows ending at `to`, oldest first, each from a local date's 09:00 to the same weekday seven days
 * later (so the summer-time change makes one week 167 or 169 hours, exactly as the weekly digest's own window does).
 */
export function trendWeeks(to: number, tz?: string): { from: number; to: number }[] {
	const p = localParts(to, tz);
	const at = (n: number) => { const d = addDays(p.y, p.m, p.d, -7 * n); return localInstant(d.y, d.m, d.d, p.h, p.mi, 0, tz); };
	return Array.from({ length: TREND_WEEKS }, (_, i) => ({ from: at(TREND_WEEKS - i), to: at(TREND_WEEKS - 1 - i) }));
}

// ------------------------------------------------------------------------------------------------ decisions.json (ambition 5)

/** A refused decision request (bad date, bad text, unreadable file): its message is fixed text, safe to show. */
export class DecisionError extends Error {}
/** At most this many entries are kept (done ones included, so the history stays readable). */
const DECISIONS_MAX = 200;
/**
 * The owner's dated decisions, in `file` (/data/digests/decisions.json in the agent volume). Written ONLY through cli.ts
 * `decision add|done` (the agent's bearer-only routes in ui.ts): never by the model or MCP. The first read when the file does
 * NOT exist writes the seed (spec: the hardware act-mode review around 2026-12-15); an empty or corrupt file is never
 * re-seeded or overwritten (the owner's entries could be in it): reads say it could not be read and writes are refused.
 */
export function decisionsStore(file: string, now: () => number) {
	/** `persist`: write the seed when the file is absent (a scheduled build, add, done). A plain read (the live view,
	 *  agent_digest, the console's list) shows the seed but writes nothing: those surfaces never change anything. */
	function load(persist = false): Decision[] {
		if (!existsSync(file)) {
			const seed = [{ ...DECISION_SEED, added: new Date(now()).toISOString() }];
			if (persist) { mkdirSync(join(file, ".."), { recursive: true }); writeAtomic(file, JSON.stringify({ version: 1, items: seed })); }
			return seed;
		}
		let j: any;
		try { j = JSON.parse(readFileSync(file, "utf8")); } catch { throw new DecisionError("the decisions file could not be read"); }
		if (!isObj(j) || j.version !== 1 || !Array.isArray(j.items)) throw new DecisionError("the decisions file could not be read");
		return j.items.filter((d: any) => isObj(d) && str(d.id) && DECISION_ID_RE.test(d.id) && isoDateOk(d.due) && str(d.text))
			.map((d: any) => ({ id: d.id, due: d.due, text: d.text, ...(isoOk(d.added) ? { added: d.added } : {}), ...(isoOk(d.done) ? { done: d.done } : {}) }));
	}
	const save = (items: Decision[]) => writeAtomic(file, JSON.stringify({ version: 1, items: items.slice(-DECISIONS_MAX) }));
	return {
		/** Every entry, open and done, in the file's order; never writes. */
		list: (): Decision[] => load(),
		/** The same, writing the seed on the first run (the scheduled build: the spec's "seed on first run"). */
		listSeeding: (): Decision[] => load(true),
		/** A new open decision. Refuses a date that is not a real ISO date (YYYY-MM-DD) and text that is empty, too long or holds
		 *  control or format characters (the owner's own text, but it is printed on terminals and in the console). */
		add(due: unknown, text: unknown): Decision {
			if (!isoDateOk(due)) throw new DecisionError("the date must be an ISO date such as 2026-12-15");
			if (!str(text) || !text.trim() || text.length > DECISION_TEXT_MAX || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) throw new DecisionError(`the text must be 1 to ${DECISION_TEXT_MAX} characters on one line`);
			const items = load(true);
			const d: Decision = { id: `d-${randomBytes(5).toString("hex")}`, due, text: text.trim(), added: new Date(now()).toISOString() };
			save([...items, d]);
			return d;
		},
		/** Mark a decision done (kept in the file); null when there is no open one with that id. */
		done(id: unknown): Decision | null {
			if (!str(id) || !DECISION_ID_RE.test(id)) return null;
			const items = load(true), d = items.find((x) => x.id === id && !x.done);
			if (!d) return null;
			d.done = new Date(now()).toISOString();
			save(items);
			return d;
		},
	};
}

// ------------------------------------------------------------------------------------------------ the model call

/**
 * The digest summary's model call (main.ts passes it as deps.model): Ollama's native chat API, as the log sweep's judge
 * (non-streamed, thinking off, temperature 0), run through `run` (main.ts: the scheduler's BACKGROUND class, so an owner
 * question or a triage run always goes first). The wiring stops waiting at `deadline`; a call that is granted the slot
 * less than a second before it is not started at all (it would only hold the slot for an answer nobody reads), and a
 * started one is aborted at the deadline. Returns the answer's non-empty lines; checkSummary judges them.
 */
export function ollamaDigestModel(o: { ollamaUrl: string; model: string; token?: string; run: <T>(fn: () => Promise<T>) => Promise<T>; fetchFn?: typeof fetch; now?: () => number }) {
	const base = o.ollamaUrl.replace(/\/v1\/?$/, ""), f = o.fetchFn ?? fetch, now = o.now ?? Date.now;
	return (prompt: string, deadline: number = now() + MODEL_LIMIT_MS): Promise<string[]> => o.run(async () => {
		const left = deadline - now();
		if (left <= 1000) throw new Error("the model slot came too late");
		const r = await f(`${base}/api/chat`, {
			method: "POST", headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) }, signal: AbortSignal.timeout(left),
			body: JSON.stringify({ model: o.model, stream: false, think: false, options: { temperature: 0 }, messages: [{ role: "user", content: prompt }] }),
		});
		if (!r.ok) throw new Error(`HTTP ${r.status}`);
		const j: any = await r.json();
		return String(j?.message?.content ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
	});
}

// ------------------------------------------------------------------------------------------------ the digests object

/** The "since" digest: a Digest plus, when the window was changed, why (Task 5 shows it). */
export type SinceDigest = Digest & { note?: string };
export class DigestOffError extends Error { constructor() { super("digest off"); } }

// ------------------------------------------------------------------------------------------------ stored capacity figures

/** Control and format characters to spaces, cut (a stored string never carries one). */
const cutText = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g, " ").trim().slice(0, n);
const numOrNull = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const textOr = (x: unknown, n = 120) => (str(x) ? cutText(x, n) : undefined);
/** Plain data for the fields whose shape belongs to another task (Task 6a's unusual and runway): numbers, booleans, null and
 *  cut strings only, at most 4 levels and 50 items a list; anything else is dropped. */
function plainData(x: unknown, depth = 0): unknown {
	if (x === null || typeof x === "boolean") return x;
	if (typeof x === "number") return Number.isFinite(x) ? x : null;
	if (str(x)) return cutText(x, 120);
	if (depth >= 4) return undefined;
	if (Array.isArray(x)) return x.slice(0, 50).map((v) => plainData(v, depth + 1)).filter((v) => v !== undefined);
	if (isObj(x)) return Object.fromEntries(Object.entries(x).slice(0, 40).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(k)).map(([k, v]) => [k, plainData(v, depth + 1)]).filter(([, v]) => v !== undefined));
	return undefined;
}
/**
 * The capacity NUMBERS as the broker answered them at build time, stored with each daily and weekly digest (`capacity_raw`;
 * Task 5 review, Important 1). /v1/capacity takes an SR's size and use from XO's CURRENT list, so a table drawn later from a
 * live read would show today's storage under an old digest's label; the console draws a stored digest's tables from these.
 * Copied field by field (numbers, and the broker's own short notes and SR names cut), never spread.
 */
export function capacityRaw(c: Capacity & { unusual?: unknown; runway?: unknown }): Record<string, unknown> {
	const t = isObj(c.temperature) ? c.temperature : {};
	const temperature = Object.fromEntries((["inlet", "cpu1", "cpu2", "ctrl"] as const).filter((k) => isObj(t[k])).map((k) => {
		const x = t[k] as Record<string, unknown>;
		return [k, { min: numOrNull(x.min), max: numOrNull(x.max), mean: numOrNull(x.mean), prev_mean: numOrNull(x.prev_mean), change: numOrNull(x.change), ...(textOr(x.note, 60) ? { note: textOr(x.note, 60) } : {}) }];
	}));
	const ram = isObj(c.ram) ? (typeof (c.ram as any).total_gib === "number"
		? { total_gib: numOrNull((c.ram as any).total_gib), configured_gib: numOrNull((c.ram as any).configured_gib), measured_gib: numOrNull((c.ram as any).measured_gib), headroom_gib: numOrNull((c.ram as any).headroom_gib) }
		: { why: textOr((c.ram as any).why) ?? "unknown" }) : null;
	const v = isObj(c.vcpu) ? c.vcpu as Record<string, unknown> : {};
	const vcpu = { host_threads: numOrNull(v.host_threads), vm_vcpus: numOrNull(v.vm_vcpus), ratio: numOrNull(v.ratio), cpu_p95: numOrNull(v.cpu_p95), ...(textOr(v.why) ? { why: textOr(v.why) } : {}) };
	const storage = (Array.isArray(c.storage) ? c.storage : []).filter(isObj).slice(0, 40).map((s: any) => {
		const f = isObj(s.forecast) ? s.forecast : {};
		return { name: textOr(s.name, 80) ?? "?", uuid: str(s.uuid) && /^[0-9a-f-]{36}$/.test(s.uuid) ? s.uuid : null, size_gib: numOrNull(s.size_gib), used_gib: numOrNull(s.used_gib), used_pct: numOrNull(s.used_pct), allocated_gib: numOrNull(s.allocated_gib),
			forecast: { growth_per_day: numOrNull(f.growth_per_day), days_to_full: numOrNull(f.days_to_full), ...(textOr(f.note, 60) ? { note: textOr(f.note, 60) } : {}) } };
	});
	const w = isObj(c.watts) ? c.watts as Record<string, unknown> : {};
	const out: Record<string, unknown> = { from: numOrNull(c.from), to: numOrNull(c.to), temperature, ram, vcpu, storage, watts: { meter: numOrNull(w.meter), ...(textOr(w.why) ? { why: textOr(w.why) } : {}) } };
	for (const k of ["unusual", "runway"] as const) if (c[k] !== undefined) { const p = plainData(c[k]); if (p !== undefined) out[k] = p; }
	return out;
}

/** Write a file atomically: a temporary file beside it (a dot name, so no digest id matches it), then a rename. */
function writeAtomic(file: string, text: string) {
	const tmp = join(file, "..", `.${file.split("/").pop()}.tmp-${process.pid}`);
	writeFileSync(tmp, text, { mode: 0o600 });
	renameSync(tmp, file);
}

/**
 * The digest schedule, store and live view. `tick()` is called by main.ts every minute; `latest`, `list`, `get`, `since`,
 * `looked` and `lastLooked` are for the console, MCP and CLI (Task 5).
 */
export function createDigests(deps: DigestDeps) {
	const mode = deps.mode ?? digestMode();
	const limitMs = deps.modelLimitMs ?? MODEL_LIMIT_MS;
	const folder = (k: StoredKind) => join(deps.dir, k);
	const lookedFile = join(deps.dir, "last-looked.json");
	/** In-flight guard: a build takes up to the model's limit, and its file appears only at the end, so a tick that started
	 *  meanwhile must not start the same build again. */
	let busy = false;
	/**
	 * First-start marker (Ruling O, final review Important 1). On the first run against an EMPTY store (no daily and no weekly
	 * file) the agent writes `first-start.json` ({ at: ISO }) in the store folder, once: it is never rewritten while it
	 * exists, so later restarts and deploys do not move it. A due daily or weekly is built only when its window STARTS at or
	 * after the marker, so every stored digest covers a period the agent watched in full: the records the digest reads
	 * (incident reports, availability, Arc reads) may not exist before it, and a quiet period must never be claimed from
	 * missing data. Catch-up after downtime is unchanged (later windows start after the marker).
	 * - A store that already holds digests but no marker (written before Ruling O) gets no marker and is not gated.
	 * - An unreadable marker builds nothing (fail closed) and is logged once; the owner removes the file to start again.
	 * - The marker is written by link(2) from a temporary file, so it appears whole or not at all and never replaces one.
	 * - `at` is the process's start (deps.startedAt, default the clock when createDigests is called; a non-finite start is
	 *   taken again at the first tick with a finite clock, so the rule never fails open).
	 * - The live "since" view is not gated; it carries a note when its window starts before the marker.
	 */
	let startedAt = deps.startedAt ?? deps.now();
	const markerFile = join(deps.dir, "first-start.json");
	type Marker = { state: "none" } | { state: "bad" } | { state: "at"; at: number };
	function readMarker(): Marker {
		if (!existsSync(markerFile)) return { state: "none" };
		try {
			const j = JSON.parse(readFileSync(markerFile, "utf8"));
			const t = isObj(j) && str(j.at) ? Date.parse(j.at) : NaN;
			return Number.isFinite(t) ? { state: "at", at: t } : { state: "bad" };
		} catch { return { state: "bad" }; }
	}
	/** Write the marker once (link: fails if one exists, never overwrites). Errors are logged; the next tick tries again. */
	function writeMarker(at: number) {
		const tmp = join(deps.dir, `.first-start.json.tmp-${process.pid}`);
		try {
			mkdirSync(deps.dir, { recursive: true });
			writeFileSync(tmp, JSON.stringify({ at: new Date(at).toISOString() }), { mode: 0o600 });
			linkSync(tmp, markerFile);
			deps.log(`digest: first start recorded (${new Date(at).toISOString()}); digests cover windows from then on`);
		} catch (e: any) { if (e?.code !== "EEXIST") deps.log(`digest: first-start marker not written (${String(e?.code ?? "error")}); the next tick tries again`); }
		finally { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } }
	}
	/** Skips logged by this process (one line per kind, and one for an unreadable marker, not one a minute). */
	const skipLogged = new Set<StoredKind | "bad">();
	/** Ambition 5: decisions.json beside the digests in the agent volume; deps.decisions (tests) wins. Off: nothing is read or
	 *  written (every call says "digest off"). */
	const store = decisionsStore(join(deps.dir, "decisions.json"), deps.now);
	const offGuard = <T extends (...a: any[]) => any>(f: T): T => ((...a: any[]) => { if (mode === "off") throw new DigestOffError(); return f(...a); }) as T;
	const dec = { list: offGuard(deps.decisions ?? store.list), add: offGuard(store.add), done: offGuard(store.done) };

	const ids = (k: StoredKind): string[] => {
		try { return readdirSync(folder(k)).filter((f) => f.endsWith(".json") && ID_RE[k].test(f.slice(0, -5))).map((f) => f.slice(0, -5)).sort().reverse(); }
		catch { return []; }
	};
	function get(k: StoredKind, id: string): Digest | null {
		if (mode === "off" || (k !== "daily" && k !== "weekly") || !str(id) || !ID_RE[k].test(id)) return null;
		try {
			const d = JSON.parse(readFileSync(join(folder(k), `${id}.json`), "utf8"));
			// Only a digest of this kind: `built` may be "" (Task 3 stores a non-finite build time that way) and is not checked.
			return isObj(d) && d.version === 1 && d.kind === k && isObj(d.sections) ? (d as Digest) : null;
		} catch { return null; }
	}

	/** Ask the model for the summary, bounded by the limit; null on any failure (the digest is complete without it). */
	async function summarise(d: Digest): Promise<Digest["summary"]> {
		const deadline = deps.now() + limitMs;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const lines = await Promise.race([
				deps.model(summaryPrompt(d), deadline),
				new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`no answer within ${Math.round(limitMs / 1000)} s`)), limitMs); }),
			]);
			const c = checkSummary(lines, d);
			return { lines: c.kept, dropped: c.dropped };
		} catch (e: any) {
			deps.log(`digest: ${d.kind} summary skipped (${String(e?.message ?? e).replace(/[^\x20-\x7e]/g, "?").slice(0, 80)}); stored without it`);
			return null;
		} finally { if (timer) clearTimeout(timer); }
	}

	async function build(k: StoredKind, due: Due) {
		// Count the broker reads that answered (an HTTP error is an answer too). With none, the broker is down (a restart,
		// the Mac rebooting): the digest is NOT stored, so the next tick builds it again for the same window once the broker
		// is back, instead of keeping an empty digest for that date for good. A digest with some sources unreadable is stored.
		let answered = 0;
		const broker: BrokerRead = (p) => deps.broker(p).then((x) => { answered++; return x; }, (e) => { if (isObj(e) && typeof (e as { status?: unknown }).status === "number") answered++; throw e; });
		const src = await readSources({ ...deps, decisions: deps.decisions ?? offGuard(store.listSeeding), broker }, due.from, due.to, { trends: k === "weekly" });
		if (answered === 0) { deps.log(`digest: ${k} ${due.id} not built: the broker did not answer; the next tick tries again`); return; }
		const d = buildDigest(k, due.from, due.to, src, deps.now());
		// The window's capacity figures go with the digest (absent when capacity could not be read; the console then says so).
		// The broker's `from`/`to` echo is replaced by the digest's own window, which is what the figures describe.
		if (isObj(src.capacity) && !("unreadable" in src.capacity)) (d as any).capacity_raw = { ...capacityRaw(src.capacity as Capacity), from: due.from, to: due.to };
		d.summary = await summarise(d);
		// Ambition 6: every line marked new / open / resolved against the previous stored digest of the same kind (the newest id
		// before this one). After the summary, so the model is asked from this window's facts alone (no resolved carry-overs).
		// An unreadable previous file (corrupt, half-written by hand) is skipped for the next earlier readable one (review minor 4),
		// so one bad file does not mark every item "new" and lose the resolved ones.
		let prev: Digest | null = null;
		for (const id of ids(k).filter((x) => x < due.id)) { prev = get(k, id); if (prev) break; }
		const marked = markLines(d, prev);
		mkdirSync(folder(k), { recursive: true });
		writeAtomic(join(folder(k), `${due.id}.json`), JSON.stringify(marked));
		deps.log(`digest: ${k} ${due.id} stored (${d.summary ? `${d.summary.lines.length} summary line(s), ${d.summary.dropped.count} dropped` : "no summary"})`);
		prune(k);
	}
	/** Keep the newest KEEP_DAILY / KEEP_WEEKLY files (by id, which sorts by date); only digest files are ever removed. */
	function prune(k: StoredKind) {
		const keep = k === "daily" ? KEEP_DAILY : KEEP_WEEKLY;
		for (const id of ids(k).slice(keep)) { try { rmSync(join(folder(k), `${id}.json`)); } catch (e: any) { deps.log(`digest: could not remove old ${k} ${id}: ${String(e?.code ?? "error")}`); } }
	}

	async function tick(): Promise<void> {
		if (mode === "off" || busy) return;
		busy = true;
		try {
			const now = deps.now();
			if (!Number.isFinite(now)) return;
			if (!Number.isFinite(startedAt)) startedAt = now;
			let marker = readMarker();
			if (marker.state === "none" && ids("daily").length === 0 && ids("weekly").length === 0) { writeMarker(startedAt); marker = readMarker(); }
			if (marker.state === "bad") {
				if (!skipLogged.has("bad")) { skipLogged.add("bad"); deps.log("digest: first-start.json in the digest store is unreadable: no digest is built until it is removed"); }
				return;
			}
			for (const [k, due] of [["daily", dueDaily(now, deps.tz)], ["weekly", dueWeekly(now, deps.tz)]] as const) {
				if (!Number.isFinite(due.to) || existsSync(join(folder(k), `${due.id}.json`))) continue;
				// No marker after a failed write on an empty store: wait (never build unwatched windows); legacy stores pass.
				if ((marker.state === "at" && !(due.from >= marker.at)) || (marker.state === "none" && ids("daily").length === 0 && ids("weekly").length === 0)) {
					if (!skipLogged.has(k)) { skipLogged.add(k); deps.log(`digest: first ${k} waits for a window that starts after the first start (${due.id} starts before it)`); }
					continue;
				}
				try { await build(k, due); }
				catch (e: any) { deps.log(`digest: ${k} ${due.id} not built (${String(e?.code ?? e?.message ?? e).replace(/[^\x20-\x7e]/g, "?").slice(0, 80)}); the next tick tries again`); }
			}
		} finally { busy = false; }
	}

	function readLooked(): Partial<Record<Looker, number>> {
		try { const j = JSON.parse(readFileSync(lookedFile, "utf8")); return isObj(j) ? j : {}; } catch { return {}; }
	}
	function lastLooked(who: Looker): number | null {
		const v = readLooked()[who];
		return typeof v === "number" && Number.isFinite(v) ? v : null;
	}
	function looked(who: Looker, at: number): void {
		if (mode === "off" || (who !== "console" && who !== "session") || typeof at !== "number" || !Number.isFinite(at)) return;
		try { mkdirSync(deps.dir, { recursive: true }); writeAtomic(lookedFile, JSON.stringify({ ...readLooked(), [who]: at })); }
		catch (e: any) { deps.log(`digest: last-looked time not saved (${String(e?.code ?? "error")})`); }
	}

	/** The live digest from `from` (else the last look by `who`, else 24 h) to now: facts only, never the model. */
	async function since(from: number | undefined, who: Looker): Promise<SinceDigest> {
		if (mode === "off") throw new DigestOffError();
		const now = deps.now();
		let start = from ?? lastLooked(who) ?? now - SINCE_DEFAULT_MS, note: string | undefined;
		if (typeof start !== "number" || !Number.isFinite(start) || start >= now) { start = now - SINCE_DEFAULT_MS; note = "the time asked was not a past time: the last 24 hours are shown"; }
		else if (start < now - SINCE_MAX_MS) { start = now - SINCE_MAX_MS; note = "clamped to the last 30 days"; }
		// Ruling O: a window that starts before the first-start marker reaches back past what the digest holds.
		const m = readMarker();
		if (m.state === "at" && start < m.at) note = [note, `records before ${localStamp(m.at, deps.tz)} not held (the digest started then)`].filter(Boolean).join("; ");
		const d = buildDigest("since", start, now, await readSources({ ...deps, decisions: dec.list }, start, now), now);
		return note ? { ...d, note } : d;
	}

	return {
		tick,
		latest: (k: StoredKind): Digest | null => { if (mode === "off") return null; for (const id of ids(k)) { const d = get(k, id); if (d) return d; } return null; },
		list: (k: StoredKind): string[] => (mode === "off" || (k !== "daily" && k !== "weekly") ? [] : ids(k)),
		get, since, looked, lastLooked,
		/** Ambition 5: the owner's decisions (ui.ts's bearer-only routes; cli.ts decision add|done|list). */
		decisions: dec,
		mode, modelLimitMs: limitMs,
	};
}
export type Digests = ReturnType<typeof createDigests>;
