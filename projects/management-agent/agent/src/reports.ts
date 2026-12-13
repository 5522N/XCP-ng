// reports.ts: the incident report engine (roadmap 2.3, Task 1; spec docs/superpowers/specs/2026-12-12-incident-reports-design.md).
// Each EPISODE (a burst of related trouble) becomes ONE report: serious events open a report of their own at once, every
// other alert joins the open episode or opens a standard report, and a maintenance window with folded alerts becomes a
// maintenance report (never pushed). The engine decides when a report opens, joins, closes, needs the owner, and when it
// pushes or logs; it performs none of it.
//
// Same pattern as incidents.ts: pure logic plus the state file. Every function takes `now`, none starts a timer, none
// changes its inputs (the caller may hand over frozen state). The wiring (main.ts, Task 5) reads the feed, the broker and
// the incidents state, calls reportStep once per tick, performs the returned actions and saves the state.
//
// Stamping: the engine records each decision in the report as it emits the action (pushed.open, logged.open, triage.runs
// ...), so a restart that reloads the saved state never emits the same open/push/log twice (Review Focus 2). A push or LOG
// write that FAILS is therefore not retried by the engine: retrying (bounded, then noted) is the wiring's job.
//
// Rules (the plan's Global Constraints, the controller's rulings, and the decisions recorded in the task report):
//   - Placement is by STEP time (`now`), never by an item's own `at` (Review Focus 5): a stamp in the future or out of
//     order cannot open a report in the past, and a report never opens earlier than `now`.
//   - A lesser alert joins, in this order: the maintenance report of a window that folded it; the maintenance report of a
//     window that ended under RECOVERY_WINDOW_MS ago, when the alert's scope is inside the window's; the newest open SERIOUS
//     report whose scope overlaps (host-wide takes everything); the newest open STANDARD report (any scope: one episode, one
//     report; its scope widens); else it opens a standard report. Each only within EPISODE_GAP_MS of that report's last alert.
//   - A serious event never joins a standard report: it opens its own serious report, linked both ways to the open standard
//     reports it overlaps. It JOINS an open serious report whose scope overlaps (host-wide overlaps everything) and whose last
//     alert or event is within EPISODE_GAP_MS, whatever the kinds (controller ruling: an hw-critical and the A1 it triggers,
//     or host-silent and the A2 that follows, are one episode, one report). `serious` stays the FIRST event; every event,
//     the first included, is in `seriousAll`, and the report closes only when every standing one has cleared.
//   - Close (standard and serious): nothing new for CLEAR_MS, every alert in it clear (its duty reports ok, or the ledger
//     marked its fingerprint fixed after the report opened), and a standing broker condition (A1, A2, host silent) gone.
//     This is deliberately NOT incidents.ts stillWrong, which treats every alert without a fingerprint as still wrong: the
//     spec counts a one-shot alert as clear once its duty is ok. A maintenance report's recovery decision at to+10 min uses
//     the SAME rule (fix round 1), so it can never turn standard and then close on the opposite judgement; incidents-wire's
//     own recovery check still reinvestigates by stillWrong, separately. A report that turns standard is triaged once,
//     cannot close in that step, and its 5-minute push delay counts from the conversion.
//   - Pushes: a serious report pushes at open unless the broker already pushed the event; a standard report pushes once it
//     is still open STANDARD_PUSH_DELAY_MS after opening with an alert that shows no RECOVERY EVIDENCE (a "recovered" item
//     of the same fingerprint in the report, or the ledger's fixed mark): a blip that recovered within 5 minutes never
//     pushes (decision 6). A duty being ok is not evidence here: one-shot alerts (an autopilot run that failed, a log line)
//     leave their duty ok, and today they reach the phone. A maintenance report never pushes.
//   - Ledger repeats (repeat: true, which today are neither pushed nor triaged) never open a report; they join one only
//     under the rules above, and never count as a new kind for triage or as a reason to push.
//   - Items that never open a report (recoveries, repeats) join only a report opened no earlier than EPISODE_GAP_MS after
//     their own `at`, so a stale one presented again cannot attach to an unrelated later report. (`at` is used for this
//     refusal only, never for placement: refusing is the safe side.) A close pushes only when the report's open reached the
//     phone (our push, or the broker's) AND it was serious or lasted LONG_CLOSE_MS; otherwise a Mac notice
//     (notify-mac-close) (ruling D). 24 h open: needs-you, once, with one push (never for maintenance).
//   - Memory is bounded: ITEMS_MAX items per report (more are counted in `dropped`, with a bounded list of their hashes
//     so a re-presented one is not counted twice), MAX_REPORTS reports (oldest closed first), closed ones kept 90 days.
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { FeedItem } from "./duties.ts";
import { HOST_VERBS, stillWrong, type FoldedItem, type PlanView, type Window } from "./incidents.ts";

/** An alert more than this after a report's last alert starts a new episode. */
export const EPISODE_GAP_MS = 15 * 60e3;
/** A report closes after this long with nothing new and everything clear. */
export const CLEAR_MS = 10 * 60e3;
/** A standard report pushes only if it is still open (something not clear) this long after it opened (decision 6). */
export const STANDARD_PUSH_DELAY_MS = 5 * 60e3;
/** A report open this long is marked "needs you" once (one push). */
export const NEEDS_YOU_MS = 24 * 3600e3;
/** Closed reports are dropped this long after they closed. */
export const KEEP_REPORTS_MS = 90 * 24 * 3600e3;
/** Hard cap on reports kept: the oldest closed go first; open ones are never dropped. */
export const MAX_REPORTS = 500;
/** Items kept per report; more are counted in `dropped` (Review Focus 1). */
export const ITEMS_MAX = 200;
/** Ruling D: a standard report that lasted under this gets a Mac-only close notice, not a push. */
export const LONG_CLOSE_MS = 15 * 60e3;
/** After a maintenance window ends, alerts in its scope join its report for this long; its recovery decision is made
 *  then (the same 10 minutes as incidents.ts RECOVERY_DELAY_MS). */
export const RECOVERY_WINDOW_MS = 10 * 60e3;
/** Hashes of dropped items kept per report (the Watch feed holds at most 300 items, so a re-presented item is caught). */
const OVERFLOW_KEYS_MAX = 300;
/** Links and fingerprints kept per report. */
const LINKS_MAX = 20, FPS_MAX = 200, SERIOUS_MAX = 50;
/** Field caps for a stored item (the feed already cleans text; these only bound memory). */
const TEXT_MAX = 500, DUTY_MAX = 40, SCOPE_MAX = 80, FP_MAX = 80;
/** Duties whose alerts the broker pushes by itself. A copy of duties.ts PUSHES_ITSELF (importing duties.ts at run time
 *  would load the harness into this pure module); reports-test.ts checks that the two agree. */
export const BROKER_PUSHES: ReadonlySet<string> = new Set(["guard", "hardware"]);
/** Final review I2: plan verbs whose jobs the broker already pushes for, failures included (broker plans.ts pushSpec: it
 *  forwards the job's "PUSH"/"PUSH!" lines, and pushes on its own for an early death or a bad state file). A failed plan
 *  of such a verb is pushedByBroker only when its record shows a push was really sent (re-review N2, brokerPushedPlan),
 *  so its report adds no push at open. A copy (importing plans.ts would load the broker into this pure module);
 *  reports-test.ts checks it against pushSpec for every verb plans.ts names. */
export const BROKER_PUSH_VERBS: ReadonlySet<string> = new Set(["host_firmware", "host_maintenance", "host_guests_up", "host_bios"]);

export type ReportKind = "serious" | "standard" | "maintenance";
export type ReportStatus = "open" | "closed" | "needs-you";
/** repeat (an addition to the plan's interface): the ledger marked the alert a repeat (no triage, no push of its own). */
export type ReportItem = { at: string; duty: string; level: "alert" | "recovered" | "info"; text: string; scope?: string; fp?: string; repeat?: true };
/** A serious event. key identifies it for good (it carries the event's own time or id), so a re-presented event never opens
 *  a second report. pushedByBroker: the broker already pushed it (no second push at open). */
export type SeriousEvent = { kind: "a1" | "a2" | "containment" | "plan-failed" | "host-silent" | "hw-critical" | "breaker"; key: string; at: number; scope: "host" | string[]; pushedByBroker: boolean };
/** One report. opened, lastItem (the last ALERT that joined), closed: epoch ms of steps. pushed/logged/triage: what the
 *  engine has decided (stamped when the action is emitted). facts, insight, cause: written by later tasks, kept as they are.
 *  overflowKeys (an addition to the plan's interface): hashes of the items counted in `dropped`, newest last, bounded.
 *  seriousAll (an addition, controller ruling): every serious event of the report in order, the first included (bounded).
 *  converted (an addition, fix round 1): when a maintenance report turned standard; its push delay counts from then. */
export type Report = { id: string; kind: ReportKind; status: ReportStatus; scope: "host" | string[]; opened: number; lastItem: number; closed: number | null; items: ReportItem[]; dropped: number;
	links: string[]; serious?: SeriousEvent; seriousAll?: SeriousEvent[]; windowId?: string; converted?: number; pushed: { open?: number; close?: number; stillOpen?: number }; logged: { open?: number; close?: number };
	triage: { runs: number; fpsAtLast: string[] }; facts?: unknown; insight?: unknown; cause?: string[]; overflowKeys?: string[] };
export type ReportsState = { version: 1; reports: Report[] };
/** push-serious-join (ruling H): a serious event not pushed by the broker joined an open serious report: push at once.
 *  notify-mac-close (ruling D): the close of a report whose open never reached the phone, or of a short standard one. */
export type ReportAction = { kind: "opened" | "joined" | "closed" | "needs-you" | "push-open" | "push-close" | "push-still-open" | "log-open" | "log-close" | "triage" | "notify-mac-close" | "push-serious-join"; id: string };
/** seriousKnown (an addition to the plan's interface): false when the broker reads behind `serious` failed this tick. A
 *  standing condition (A1, A2, host silent) then counts as still there, so a failed read never closes a serious report. */
export type StepInput = { items: readonly FeedItem[]; serious: readonly SeriousEvent[]; windows: readonly Window[]; ledger: Parameters<typeof stillWrong>[1];
	status: Record<string, { ok: boolean }>; seriousKnown?: boolean };

export function emptyReports(): ReportsState { return { version: 1, reports: [] }; }

const VM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/; // the broker's own VM-name shape (incidents.ts)
const vmName = (n: unknown): n is string => typeof n === "string" && VM_RE.test(n);
const parseTime = (v: unknown): number | undefined => { const t = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : undefined; };
/** Standing serious kinds: their report stays open while the broker still shows them. The item kinds (hw-critical,
 *  containment, breaker) are judged by their alert's duty status; a failed plan has no standing condition. */
const STANDING = new Set(["a1", "a2", "host-silent"]);

// ---- Serious events ----

const HW_CRIT = /^hardware critical (\S{1,80}): /, HW_ROSE = /^hardware (\S{1,80}) rose to critical: /;
const CONTAINED = /^(\S{1,63}) is CONTAINED \(paused by an emergency stop\)/;
const AP_BREAKER = /^autopilot stopped trying (\S{1,80}) after 2 failures: needs the owner$/;

/** The serious events a feed item carries: a hardware critical finding (both of the hardware duty's wordings), a guard
 *  containment, the autopilot's circuit breaker. Decided by the DUTY plus that duty's own fixed wording, never by free
 *  text, so guest text quoted by another duty (the log sweep) cannot make an item serious (AGENTS.md rule 4). Only alerts;
 *  the ledger's "recurring alert ..." repeats, info lines (the A1/A2 action lines: those come from seriousFromBroker) and
 *  the hardware monitor's own breaker are not serious. The key carries the item's time, so a later event of the same
 *  kind is a new event. */
export function isSerious(item: FeedItem): SeriousEvent | null {
	if (!item || item.level !== "alert" || typeof item.text !== "string" || typeof item.at !== "string") return null;
	const duty = String(item.duty), t = item.text, at = parseTime(item.at);
	if (at === undefined) return null;
	const ev = (kind: SeriousEvent["kind"], key: string, scope: SeriousEvent["scope"]): SeriousEvent => ({ kind, key: `${kind}:${key}:${item.at}`, at, scope, pushedByBroker: BROKER_PUSHES.has(duty) });
	if (duty === "hardware") { const m = t.match(HW_CRIT) ?? t.match(HW_ROSE); return m ? ev("hw-critical", m[1], "host") : null; }
	if (duty === "guard") { const m = t.match(CONTAINED); return m && vmName(m[1]) ? ev("containment", m[1], [m[1]]) : null; }
	if (duty === "autopilot") { const m = t.match(AP_BREAKER); return m ? ev("breaker", m[1], "host") : null; }
	return null;
}

const NAME_VERBS = new Set(["vm_build", "vm_build_iso", "sandbox_create"]);
/** A failed plan's scope: host for a host verb or when it names no VM (fail wide), else its VM(s). */
function planScope(p: PlanView): "host" | string[] {
	if (HOST_VERBS.has(p.verb)) return "host";
	const r: any = p.resolved ?? {};
	const vms = p.verb === "vm_delegate" ? (Array.isArray(r.vms) ? r.vms.map((v: any) => v?.name).filter(vmName).slice(0, 16) : []) : [NAME_VERBS.has(p.verb) ? r.name : r.vm].filter(vmName);
	return vms.length ? vms : "host";
}

/** Re-review N2: whether the broker has already pushed for this failed plan. The verb alone is not enough: some endings
 *  of a host-cycle job print no PUSH line (a refusal before the job acts, the owner's Stop before any guest went down, a
 *  resume that found nothing down), and the report's own push must then reach the phone. So the plan's record must also
 *  show at least one push sent (plans.ts `pushes.sent`: forwarded PUSH lines plus the broker's own pushes, saved together
 *  with the failed status). A missing or malformed count counts as none (fail towards pushing: at worst one extra push).
 *  Limit: `sent` also counts progress pushes ("update started"), so a failed ending after one is taken as pushed; every
 *  such ending of the scripts prints its own failure push (firmware-apply.sh on_exit since N2), except the named
 *  exceptions in the spec (Pushes). */
export function brokerPushedPlan(p: PlanView): boolean {
	const sent: unknown = p.pushes?.sent;
	return BROKER_PUSH_VERBS.has(p.verb) && typeof sent === "number" && Number.isFinite(sent) && sent > 0;
}

/** The serious events read from the broker: failed plans whose job finished after `since` (GET /v1/plans), and from GET
 *  /v1/hardware (the hardware monitor's status()): an open A1 record, an open A2 record, and a hung host.
 *    - A1: that route does not say whether an A1 episode was closed (broker.ts uses openEpisodes() elsewhere for that), so
 *      `a1_open` is honoured when present and otherwise a non-null a1 counts as open (fail safe: a serious condition is
 *      never hidden; a closed one keeps its report open until needs-you).
 *    - A2: open in every phase but "done" (as the broker's openEpisodes), or `a2_open` when present.
 *    - Host silent: the monitor has no hung-host finding key; it keeps `silentSince` while dom0, XAPI and XO are all silent
 *      (hw-rules.ts decideHung). An event when its own last completed tick is at least config.silentMin (default 15) minutes
 *      after silentSince, i.e. the monitor itself has seen the silence that long. The broker pushes for it (A2, or the
 *      observe would-act), so pushedByBroker.
 *  Undefined or malformed input gives no events; the wiring must then pass seriousKnown false to reportStep. */
export function seriousFromBroker(plans: PlanView[] | undefined, hardware: unknown, since: number): SeriousEvent[] {
	const out: SeriousEvent[] = [];
	for (const p of Array.isArray(plans) ? plans : []) {
		if (!p || typeof p !== "object" || p.status !== "failed" || typeof p.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(p.id)) continue;
		const fin = parseTime(p.job?.finished);
		if (fin === undefined || !(fin > since)) continue;
		out.push({ kind: "plan-failed", key: `plan-failed:${p.id}`, at: fin, scope: planScope(p), pushedByBroker: brokerPushedPlan(p) });
	}
	const h: any = hardware;
	if (!h || typeof h !== "object" || Array.isArray(h)) return out;
	const a1At = parseTime(h.a1?.at);
	if (a1At !== undefined && (typeof h.a1_open === "boolean" ? h.a1_open : true)) out.push({ kind: "a1", key: `a1:${h.a1.at}`, at: a1At, scope: "host", pushedByBroker: true });
	const a2At = parseTime(h.a2?.at);
	if (a2At !== undefined && (typeof h.a2_open === "boolean" ? h.a2_open : h.a2.phase !== "done")) out.push({ kind: "a2", key: `a2:${h.a2.at}`, at: a2At, scope: "host", pushedByBroker: true });
	const ss = parseTime(h.silentSince), last = parseTime(h.last_complete_tick);
	const minutes = Number.isFinite(h.config?.silentMin) && h.config.silentMin > 0 ? h.config.silentMin : 15;
	if (ss !== undefined && last !== undefined && last - ss >= minutes * 60e3) out.push({ kind: "host-silent", key: `host-silent:${h.silentSince}`, at: ss, scope: "host", pushedByBroker: true });
	return out;
}

// ---- The step ----

/** A feed item cut to the stored shape (bounded fields). */
function toItem(i: Pick<FeedItem, "at" | "duty" | "text"> & { level?: string; scope?: unknown; fp?: unknown; repeat?: unknown }): ReportItem {
	const level = i.level === "recovered" || i.level === "info" ? i.level : "alert";
	return { at: String(i.at).slice(0, 40), duty: String(i.duty).slice(0, DUTY_MAX), level, text: String(i.text).slice(0, TEXT_MAX),
		...(typeof i.scope === "string" && i.scope !== "" ? { scope: i.scope.slice(0, SCOPE_MAX) } : {}), ...(typeof i.fp === "string" ? { fp: i.fp.slice(0, FP_MAX) } : {}),
		...((i as any).repeat === true ? { repeat: true as const } : {}) };
}
/** An item's identity (at, duty, level, text): the same feed item presented again is recognised by it. */
const identity = (i: ReportItem) => `${i.at}\u0000${i.duty}\u0000${i.level}\u0000${i.text}`;
const hashOf = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
/** A host-wide item: scoped host, or not scoped at all. */
const hostItem = (i: ReportItem) => i.scope === undefined || i.scope === "host";
const overlaps = (a: "host" | string[], b: "host" | string[]) => a === "host" || b === "host" || a.some((x) => b.includes(x));
const itemInScope = (scope: "host" | string[], i: ReportItem) => scope === "host" || (!hostItem(i) && scope.includes(i.scope as string));
/** What triage has seen of an alert: its fingerprint, else its duty. */
const triageKey = (i: ReportItem) => (i.fp !== undefined ? `fp:${i.fp}` : `duty:${i.duty}`);
const triageKeys = (r: Report) => [...new Set(r.items.filter((i) => i.level === "alert" && !i.repeat).map(triageKey))].slice(0, FPS_MAX);

/** One tick: place the new feed items and serious events, sync the maintenance windows, then decide closes, pushes and
 *  needs-you, and prune. Returns the new state and the actions for the wiring, in order. Items already held by any report
 *  (closed ones too), or counted as dropped, are recognised and ignored, so the caller may present the same feed again. */
export function reportStep(state: ReportsState, input: StepInput, now: number): { state: ReportsState; actions: ReportAction[] } {
	const reports: Report[] = structuredClone(state.reports) as Report[];
	const actions: ReportAction[] = [];
	const act = (kind: ReportAction["kind"], id: string) => actions.push({ kind, id });
	const status = input.status ?? {};
	const seen = new Set<string>();
	for (const r of reports) { for (const i of r.items) seen.add(identity(i)); for (const k of r.overflowKeys ?? []) seen.add(k); }
	const isSeen = (i: ReportItem) => seen.has(identity(i)) || seen.has(hashOf(identity(i)));
	const ids = new Set(reports.map((r) => r.id));
	const openedNow = new Set<string>(), joinedNow = new Set<string>();
	const live = (r: Report) => r.status !== "closed"; // needs-you is still open

	/** Add an item to a report (bounded); an alert moves lastItem to now. */
	const add = (r: Report, i: ReportItem) => {
		const id = identity(i);
		if (r.items.length < ITEMS_MAX) { r.items.push(i); seen.add(id); }
		else { r.dropped++; const h = hashOf(id); r.overflowKeys = [...(r.overflowKeys ?? []), h].slice(-OVERFLOW_KEYS_MAX); seen.add(h); }
		if (i.level === "alert") { r.lastItem = now; if (!openedNow.has(r.id) && !i.repeat) joinedNow.add(r.id); }
	};
	const open = (kind: ReportKind, scope: "host" | string[], extra: Partial<Report> = {}): Report => {
		// Ruling Q (one id everywhere): "r-" + the step time in base36 + a counter, which is the broker LOG route's own id shape
		// (^r-[a-z0-9]{6,24}$), so LOG.md, the console, MCP and the CLI all show the same id. The loop keeps ids unique even
		// where two (time, counter) pairs would spell the same text. (Clamped to a positive time: a negative one has a "-".)
		const t36 = Math.max(0, Math.floor(now)).toString(36).padStart(6, "0").slice(-16);
		let k = 0; while (ids.has(`r-${t36}${k.toString(36)}`)) k++;
		const r: Report = { id: `r-${t36}${k.toString(36)}`, kind, status: "open", scope: scope === "host" ? "host" : [...scope], opened: now, lastItem: now, closed: null,
			items: [], dropped: 0, links: [], pushed: {}, logged: {}, triage: { runs: 0, fpsAtLast: [] }, ...extra };
		ids.add(r.id); reports.push(r); openedNow.add(r.id);
		act("opened", r.id); r.logged.open = now; act("log-open", r.id);
		return r;
	};
	const link = (a: Report, b: Report) => {
		if (!a.links.includes(b.id)) a.links = [...a.links, b.id].slice(-LINKS_MAX);
		if (!b.links.includes(a.id)) b.links = [...b.links, a.id].slice(-LINKS_MAX);
	};
	const newest = (pred: (r: Report) => boolean) => { for (let k = reports.length - 1; k >= 0; k--) if (pred(reports[k])) return reports[k]; return undefined; };
	const withinGap = (r: Report) => now - r.lastItem <= EPISODE_GAP_MS;

	// Serious events first collected from the broker, the feed and the windows' folded alerts (a host window can fold the
	// autopilot's breaker alert, which incidents.ts neverFolds does not exclude): a serious item never goes into a
	// maintenance report, and its event is opened in step 2 even when the feed no longer shows it.
	const windows = Array.isArray(input.windows) ? input.windows : [];
	const serious: { ev: SeriousEvent; item?: ReportItem }[] = [...(Array.isArray(input.serious) ? input.serious : []).map((ev) => ({ ev }))];
	const items = (Array.isArray(input.items) ? input.items : []).filter((x) => x && typeof x === "object").map((x) => ({ raw: x, i: toItem(x as any) }));
	const seriousItems = new Set<string>();
	const noteSerious = (raw: FeedItem, i: ReportItem) => {
		const ev = isSerious(raw);
		if (!ev || seriousItems.has(identity(i))) return;
		seriousItems.add(identity(i)); serious.push({ ev, item: i });
	};
	for (const { raw, i } of items) noteSerious(raw as FeedItem, i);
	for (const w of windows) for (const f of (w && Array.isArray(w.folded) && w.recovered === null ? w.folded : [])) {
		const raw = { ...(f as FoldedItem), level: "alert" as const }; noteSerious(raw as FeedItem, toItem(raw));
	}

	// 1. Maintenance windows with folded alerts (and no recovery check yet) each have a maintenance report.
	const foldedIn = new Map<string, Report>(); // item identity -> its window's report
	for (const w of windows) {
		if (!w || !Array.isArray(w.folded) || w.recovered !== null) continue;
		const own = w.folded.map((f) => toItem({ ...(f as FoldedItem), level: "alert" })).filter((i) => !seriousItems.has(identity(i)));
		if (!own.length) continue;
		const r = reports.find((x) => x.windowId === w.id) ?? open("maintenance", w.scope, { windowId: w.id });
		for (const i of own) {
			foldedIn.set(identity(i), r);
			if (!isSeen(i) && live(r)) add(r, i);
		}
	}

	// 2. Serious events: each opens its own report once (by key, closed ones too).
	for (const { ev, item } of serious) {
		if (!ev || typeof ev.key !== "string") continue;
		const have = reports.find((r) => r.serious?.key === ev.key || (r.seriousAll ?? []).some((e) => e.key === ev.key));
		if (have) { if (item && !isSeen(item) && live(have)) add(have, item); continue; }
		// One episode, one report: a new serious event joins the newest open serious report it overlaps within the gap.
		const join = newest((r) => r.kind === "serious" && live(r) && withinGap(r) && overlaps(r.scope, ev.scope));
		if (join) {
			join.seriousAll = [...(join.seriousAll ?? (join.serious ? [join.serious] : [])), structuredClone(ev)].slice(-SERIOUS_MAX);
			join.scope = join.scope === "host" || ev.scope === "host" ? "host" : [...new Set([...join.scope, ...ev.scope])];
			join.lastItem = now; if (!openedNow.has(join.id)) joinedNow.add(join.id);
			if (item && !isSeen(item)) add(join, item);
			for (const o of reports) if (o.kind === "standard" && live(o) && overlaps(o.scope, join.scope)) link(o, join);
			// Ruling H: a joining event the broker did not push (a failed plan joining an A1 report) still reaches the phone
			// at once (one push per joining event: the key dedup above never lets it join twice) and is triaged.
			if (!ev.pushedByBroker) {
				act("push-serious-join", join.id);
				join.triage = { runs: join.triage.runs + 1, fpsAtLast: triageKeys(join) }; act("triage", join.id);
			}
			continue;
		}
		const r = open("serious", ev.scope, { serious: structuredClone(ev), seriousAll: [structuredClone(ev)] });
		if (item && !isSeen(item)) add(r, item);
		for (const o of reports) if (o !== r && o.kind === "standard" && live(o) && overlaps(o.scope, r.scope)) link(o, r);
		r.triage = { runs: 1, fpsAtLast: [] }; act("triage", r.id);
		if (!ev.pushedByBroker) { r.pushed.open = now; act("push-open", r.id); }
	}

	// 3. Lesser alerts and recoveries.
	for (const { i } of items) {
		if (i.level === "info" || seriousItems.has(identity(i)) || isSeen(i)) continue;
		// Items that never open a report join only reports opened after them (less the gap): a stale one presented again
		// finds nothing and is ignored, as on its first presentation.
		const own = parseTime(i.at);
		const fresh = (r: Report) => own !== undefined && own >= r.opened - EPISODE_GAP_MS;
		if (i.level === "recovered") {
			// Attach to the open report holding an alert of the same fingerprint, else the newest open one whose scope
			// overlaps; never opens a report, and does not move lastItem (good news does not prolong the episode).
			const r = (i.fp !== undefined ? newest((x) => live(x) && fresh(x) && x.items.some((y) => y.level === "alert" && y.fp === i.fp)) : undefined)
				?? newest((x) => live(x) && fresh(x) && (x.scope === "host" || hostItem(i) || x.scope.includes(i.scope as string)));
			if (r) add(r, i);
			continue;
		}
		const folded = foldedIn.get(identity(i));
		if (folded && live(folded)) { add(folded, i); continue; }
		// A ledger repeat (no triage, no push today) only joins: the same rules as below, never a new report.
		const ok = (r: Report) => !i.repeat || fresh(r);
		const maint = newest((r) => r.kind === "maintenance" && live(r) && ok(r) && (() => {
			const w = windows.find((x) => x.id === r.windowId);
			return !!w && w.to !== null && now >= w.to && now - w.to <= RECOVERY_WINDOW_MS && itemInScope(w.scope, i);
		})());
		if (maint) { add(maint, i); continue; }
		const ser = newest((r) => r.kind === "serious" && live(r) && ok(r) && withinGap(r) && itemInScope(r.scope, i));
		if (ser) { add(ser, i); continue; }
		const std = newest((r) => r.kind === "standard" && live(r) && ok(r) && withinGap(r));
		if (std) {
			std.scope = std.scope === "host" || hostItem(i) ? "host" : [...new Set([...std.scope, i.scope as string])];
			add(std, i); continue;
		}
		// A ledger repeat never opens a report: today it is neither pushed nor triaged by the agent. Final review I4: except
		// a repeat from a duty the BROKER pushes for (the hardware monitor pushes a finding each time it appears again,
		// whatever the agent's ledger says, and with reports on its gate holds that push for the report). With no report
		// open, such a repeat opens a standard report that pushes under the normal rules (5 minutes, unless recovered), so
		// a recurring hardware fault still reaches the phone. It is not triaged (the ledger decided not to investigate it
		// again; triageKeys leaves repeats out, so the close adds no triage either).
		if (i.repeat && !BROKER_PUSHES.has(i.duty)) continue;
		const r = open("standard", hostItem(i) ? "host" : [i.scope as string]);
		add(r, i);
		if (!i.repeat) { r.triage = { runs: 1, fpsAtLast: [] }; act("triage", r.id); }
	}
	// Final review I4 (advisor check): a standard report opened by a broker-pushed duty's repeat has no triage yet. The
	// first alert that is NOT a repeat to join it (the ledger's "rate doubled" item in the same step, a backups alert
	// later) gets the report's one triage now, or it would be masked and never investigated (the close re-triages only
	// a report triaged before).
	for (const r of reports) {
		if (r.kind === "standard" && live(r) && r.triage.runs === 0 && r.items.some((i) => i.level === "alert" && !i.repeat)) {
			r.triage = { runs: 1, fpsAtLast: triageKeys(r) }; act("triage", r.id);
		}
	}
	for (const r of reports) if (openedNow.has(r.id) && r.kind !== "maintenance") r.triage.fpsAtLast = triageKeys(r);
	for (const id of joinedNow) act("joined", id);

	// 4. Maintenance reports: decided at their window's recovery time.
	/** Turn a maintenance report standard. It cannot close in this step (lastItem = now; it then needs CLEAR_MS like any
	 *  report), its 5-minute push delay counts from now (`converted`), and triage looks at it once (fix round 1). */
	const convert = (r: Report) => {
		r.kind = "standard"; r.lastItem = now; r.converted = now;
		r.triage = { runs: r.triage.runs + 1, fpsAtLast: triageKeys(r) }; act("triage", r.id);
	};
	const clear = (r: Report, i: ReportItem) => status[i.duty]?.ok === true || !stillWrong(i, input.ledger, undefined, { from: r.opened });
	/** Recovery evidence for the 5-minute push gate: a recovered item of the same fingerprint, or the ledger's fixed mark
	 *  after the report opened (stillWrong with no status reads only the ledger). Not the duty's ok (see the header). */
	const recovered = (r: Report, i: ReportItem) => i.fp !== undefined && (r.items.some((y) => y.level === "recovered" && y.fp === i.fp) || !stillWrong(i, input.ledger, undefined, { from: r.opened }));
	for (const r of reports) {
		if (r.kind !== "maintenance" || !live(r)) continue;
		const w = windows.find((x) => x.id === r.windowId);
		// A window gone from the incidents state (its file was lost): nothing can run its recovery, so the report goes
		// standard and follows the normal rules (the side that may push, not the side that may hide).
		if (!w) { convert(r); continue; }
		if (w.to === null || now - w.to < RECOVERY_WINDOW_MS) continue;
		// Fix round 1 (review Important 1): ONE "still wrong" rule for the recovery decision and for the close that may
		// follow, the close rule's clear() (duty ok, or the ledger's fixed mark), so a report never turns standard and
		// closes on the opposite judgement. Dropped items cannot be judged: they count as wrong.
		const wrong = r.items.some((i) => i.level === "alert" && !clear(r, i)) || r.dropped > 0;
		if (wrong) { convert(r); continue; }
		r.status = "closed"; r.closed = now; act("closed", r.id); r.logged.close = now; act("log-close", r.id);
	}

	// 5. Close, push, needs-you for standard and serious reports.
	const knownSerious = input.seriousKnown !== false;
	const standing = new Set((Array.isArray(input.serious) ? input.serious : []).map((e) => e?.key));
	for (const r of reports) {
		if (r.kind === "maintenance" || !live(r)) continue;
		const allClear = r.items.every((i) => i.level !== "alert" || clear(r, i));
		// Every standing serious event of the report must be gone (a failed broker read holds them all).
		const evs = r.seriousAll ?? (r.serious ? [r.serious] : []);
		const condGone = evs.every((e) => !STANDING.has(e.kind) || (knownSerious && !standing.has(e.key)));
		if (now - r.lastItem >= CLEAR_MS && allClear && condGone) {
			r.status = "closed"; r.closed = now; act("closed", r.id); r.logged.close = now; act("log-close", r.id);
			const keys = triageKeys(r);
			if (r.triage.runs > 0 && keys.some((k) => !r.triage.fpsAtLast.includes(k))) { r.triage = { runs: r.triage.runs + 1, fpsAtLast: keys }; act("triage", r.id); }
			const reachedPhone = r.pushed.open !== undefined || r.serious?.pushedByBroker === true;
			// Final review I2: a report whose serious events are all failed plans closes to the Mac only. The failure reached
			// the phone once (the report's open push, or the broker's own push for a host-cycle verb); "incident closed" for a
			// plan that failed and stays failed would be a second new push for one failure. A failed plan that joined an A1 or
			// other serious report does not change that report's close push.
			const plansOnly = r.kind === "serious" && evs.length > 0 && evs.every((e) => e.kind === "plan-failed");
			if (reachedPhone && !plansOnly && (r.kind === "serious" || now - r.opened >= LONG_CLOSE_MS)) { r.pushed.close = now; act("push-close", r.id); }
			else act("notify-mac-close", r.id);
			continue;
		}
		if (r.status === "open" && r.kind === "standard" && r.pushed.open === undefined && now - (r.converted ?? r.opened) >= STANDARD_PUSH_DELAY_MS
			&& r.items.some((i) => i.level === "alert" && (!i.repeat || BROKER_PUSHES.has(i.duty)) && !recovered(r, i))) { r.pushed.open = now; act("push-open", r.id); }
		if (r.status === "open" && now - r.opened >= NEEDS_YOU_MS) { r.status = "needs-you"; act("needs-you", r.id); r.pushed.stillOpen = now; act("push-still-open", r.id); }
	}

	return { state: { version: 1, reports: prune(reports, now) }, actions };
}

/** Drop closed reports older than KEEP_REPORTS_MS, then the oldest closed until at most MAX_REPORTS remain (order kept). */
function prune(reports: Report[], now: number): Report[] {
	const kept = reports.filter((r) => !(r.status === "closed" && r.closed !== null && now - r.closed > KEEP_REPORTS_MS));
	if (kept.length <= MAX_REPORTS) return kept;
	const droppable = kept.filter((r) => r.status === "closed").sort((a, b) => (a.closed ?? 0) - (b.closed ?? 0));
	const drop = new Set(droppable.slice(0, kept.length - MAX_REPORTS));
	return kept.filter((r) => !drop.has(r));
}

// ---- State file (the caller keeps it beside incidents.json in the agent volume) ----

const KINDS = new Set(["serious", "standard", "maintenance"]), STATUSES = new Set(["open", "closed", "needs-you"]), LEVELS = new Set(["alert", "recovered", "info"]);
const SERIOUS_KINDS = new Set(["a1", "a2", "containment", "plan-failed", "host-silent", "hw-critical", "breaker"]);
const isCount = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
const strings = (a: unknown) => Array.isArray(a) && a.every((s) => typeof s === "string");
const scopeOk = (s: unknown) => s === "host" || strings(s);
const stamps = (o: any, keys: string[]) => !!o && typeof o === "object" && Object.keys(o).every((k) => keys.includes(k) && Number.isFinite(o[k]));
const itemOk = (i: any) => !!i && typeof i === "object" && typeof i.at === "string" && typeof i.duty === "string" && LEVELS.has(i.level) && typeof i.text === "string"
	&& (i.scope === undefined || typeof i.scope === "string") && (i.fp === undefined || typeof i.fp === "string") && (i.repeat === undefined || i.repeat === true);
const seriousOk = (e: any) => !!e && typeof e === "object" && SERIOUS_KINDS.has(e.kind) && typeof e.key === "string" && Number.isFinite(e.at) && scopeOk(e.scope) && typeof e.pushedByBroker === "boolean";
function validReport(r: any): r is Report {
	return !!r && typeof r === "object" && typeof r.id === "string" && /^[A-Za-z0-9:_-]{1,64}$/.test(r.id) && KINDS.has(r.kind) && STATUSES.has(r.status) && scopeOk(r.scope)
		&& Number.isFinite(r.opened) && Number.isFinite(r.lastItem) && (r.closed === null || Number.isFinite(r.closed)) && (r.status === "closed") === (r.closed !== null)
		&& Array.isArray(r.items) && r.items.every(itemOk) && isCount(r.dropped) && strings(r.links) && (r.serious === undefined || seriousOk(r.serious)) && (r.seriousAll === undefined || (Array.isArray(r.seriousAll) && r.seriousAll.every(seriousOk)))
		&& (r.windowId === undefined || typeof r.windowId === "string") && (r.converted === undefined || Number.isFinite(r.converted)) && stamps(r.pushed, ["open", "close", "stillOpen"]) && stamps(r.logged, ["open", "close"])
		&& !!r.triage && isCount(r.triage.runs) && strings(r.triage.fpsAtLast) && (r.overflowKeys === undefined || strings(r.overflowKeys));
}

/** Read the state. A missing file is an empty state (a first start), silently. A file that is not JSON or not a state of
 *  this shape is an empty state with ONE log line. A malformed report is dropped (the rest kept), and a `cause` that is not
 *  a string array is removed from its report, each with one log line; `facts` and `insight` are kept as stored (their own
 *  tasks validate them). Any other read error (EIO, EACCES) is thrown, so the caller can skip a tick and keep the file. */
export function loadReports(file: string, log: (m: string) => void): ReportsState {
	let raw: string;
	try { raw = readFileSync(file, "utf8"); }
	catch (e: any) { if (e?.code === "ENOENT") return emptyReports(); throw e; }
	let s: any;
	try { s = JSON.parse(raw); } catch { s = undefined; }
	if (!s || typeof s !== "object" || s.version !== 1 || !Array.isArray(s.reports)) {
		log("reports: state file is empty or malformed; starting from an empty state (open reports are lost; the duties still report what is wrong)");
		return emptyReports();
	}
	const reports = (s.reports as any[]).filter(validReport);
	if (reports.length < s.reports.length) log(`reports: state file: ${s.reports.length - reports.length} malformed report(s) dropped`);
	let badCause = 0;
	const out = reports.map((r) => { if (r.cause === undefined || strings(r.cause)) return r; badCause++; const { cause: _c, ...rest } = r; return rest as Report; });
	if (badCause) log(`reports: state file: ${badCause} malformed cause field(s) removed`);
	return { version: 1, reports: out };
}

/** Write the state whole: a temporary file beside it (mode 600), then renamed over it, so a crash never leaves half a file. */
export function saveReports(file: string, s: ReportsState): void {
	const tmp = `${file}.tmp-${process.pid}`;
	try {
		writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
		chmodSync(tmp, 0o600); // the mode above is masked by the umask; this makes it exact
		renameSync(tmp, file);
	} catch (e) { rmSync(tmp, { force: true }); throw e; }
}
