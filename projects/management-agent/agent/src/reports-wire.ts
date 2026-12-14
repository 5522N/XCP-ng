// reports-wire.ts: the incident reports (reports.ts engine, reports-facts.ts, reports-insight.ts; roadmap 2.3, Task 5)
// joined to the agent: the AGENT_REPORTS mode, one tick around the engine with its effects (LOG lines through the broker's
// route, report pushes, the per-report triage, the Mac-only close notice, the alive call), the triage selection, the
// cause taken from a triage answer, and the small side file (feed cursor, triage asks). The effects are injected, so
// main.ts only glues it in and the tests need no Harness, broker or model.
//
// Rules (plan Global Constraints, the controller's rulings and the Task 5 notes):
//   - Modes. "observe" (the default): reports are made, LOG lines are written with observe: true, facts and insight are
//     stored; NOTHING else changes (no push, no triage, no Mac notice, no alive call). "on": report pushes, per-report triage
//     and the alive call. "off": nothing at all (reportsTick returns the state untouched and reads nothing).
//   - The engine stamps each decision when it emits it (pushed.*, logged.*, triage.runs) and never emits it again. Delivery
//     is this module's job: each LOG line and push the engine asks for becomes an entry in the report's own `wire` record
//     (kept OUTSIDE pushed/logged, whose keys loadReports validates), saved BEFORE any effect runs, marked done when it
//     worked, retried on later ticks when it failed, and given up after DELIVERY_TRIES_MAX failures with ONE log line.
//     The broker's LOG route is idempotent per (id, shape), so a retry after an unseen success writes nothing twice.
//   - Known pattern (ruling A, Task 3 review): decided at EVERY push decision against current facts. A standard report
//     whose episode memory says knownPattern is held back only while its facts are complete with no guest down and it is
//     neither serious nor linked to a serious report; a held open push is re-decided at most every HELD_RECHECK_MS while
//     the report stays open, and its close push is sent only if the open push was (or the hold has since lifted).
//   - Cause (note 5): only the CAUSE section of a triage answer, checked by checkCause against the report's facts and the
//     current VM list. Only kept lines are stored, with the dropped count and the fixed reasons (never a dropped line's
//     text). No VM list: nothing is kept (fail closed). No answer: cause [] (the LOG line says "none").
//   - Next step (note 6): offered only when the verb's earlier plan targeted a VM in this report's scope; a host-wide
//     report gets none (the verbs act on one VM, and which one is not known).
//   - Mac-only notices (ruling D) go through deps.notifyMac with a title that never starts with "incident" (the broker
//     pushes the four report titles to the phone and refuses any other "incident…" title).
//   - The alive call (note 7) is posted last in an "on" tick, only after a successful /v1/hardware read, the engine step
//     and the saves: a tick that throws posts nothing, so the broker's gate lapses and the hardware pushes return.
//   - One id everywhere (ruling Q): the engine's report id is the LOG route's id. Guests down with incomplete facts: the
//     LOG close line says "unknown" (never "none"); a retried close reads the facts again first.
//
// Stored contract (what this module writes on each report, beside the engine's own fields; the views read these names):
//   - facts: the Facts of reports-facts.ts buildFacts, set at the close (refreshed when a retried LOG close finds them
//     incomplete); absent while the report is open.
//   - cause: string[]: the cause lines checkCause KEPT (at most three); [] when triage gave nothing or nothing passed.
//   - insight.memory: Memory (reports-insight.ts episodeMemory) at the close.
//   - insight.next: { line, verb?, record? } | null: the next step, only when it fits the scope (note 6).
//   - insight.spoken: string: the spoken line (spokenLine) at the close.
//   - insight.causeDropped: { count: number, reasons: string[] }: how many cause lines were dropped and the fixed reasons
//     (never a dropped line's text); absent when none was dropped.
//   - wire: { out, asks, asked?, left? }: this module's delivery record and triage bookkeeping (internal; not for display).
//
// Known edge cases (accepted; controller ruling on Task 5's concerns):
//   - A triage answer that arrives after its report closed updates the stored cause (checked against the stored facts),
//     but the LOG close line has already been written with what was known then.
//   - Report asks wait for their lane; main.ts picks urgent-lane asks first (pickAsk). A report submission takes the tick's
//     one triage submission, so recovery checks and alerts outside any report wait one tick.
//   - Alerts past the engine's per-report item cap (ITEMS_MAX) are not in r.items, so they are not masked and are triaged
//     one by one as before.
//   - With AGENT_INCIDENTS=observe and reports on, alerts inside a maintenance window are held by a maintenance report and
//     masked from triage; they are investigated only if the report turns standard. With incidents on, a converted report
//     whose window still exists is left to the incidents recovery check (one investigation, not two); that run's diagnosis
//     push is sent as before and its cause does not reach the report (cause []).
//   - Ruling S cost: an urgent-lane alert triaged at once and later taken into its report's own re-triage batch can be
//     investigated twice. An alert left out of a full batch (wire.left) goes to normal triage, one by one.
//   - Deliveries: at most DELIVERY_POSTS_MAX posts per tick, serious pushes first; a held known-pattern push still reads
//     the broker (buildFacts) outside that budget.
//   - The self-check's alerts keep their own push in "on" (duties.ts; ruling: if the agent is unwell, reports may be too).
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { FeedItem } from "./duties.ts";
import { MASKED_LEVEL } from "./incidents-wire.ts";
import type { PlanView, Window } from "./incidents.ts";
import { buildFacts, type Facts } from "./reports-facts.ts";
import { checkCause, episodeMemory, memoryCitationInsight, nextStep, spokenLine, type FactsLike } from "./reports-insight.ts";
import { reportStep, seriousFromBroker, type Report, type ReportsState, type StepInput } from "./reports.ts";
import { laneOf, TRIAGE_BATCH, type Lane } from "./triage-open.ts";
// Roadmap 3.3: stored memory citations are re-checked to their fixed shape (pure module).
import { memoryFacts, type Citation, type DraftBody, type MemoryEntryView } from "./memory-view.ts";
import { CONTRA_KEY_MS, contradictionDraft, contradictionKey, fileDraft, memoryDraftKeys, reportAlerts, type DraftKeys, type FileCtx, type InsightAlert } from "./memory-insight.ts";

export type ReportsMode = "off" | "observe" | "on";

/** AGENT_REPORTS (model.conf; REPORTS in the container): "observe" when unset or empty, else "on", "observe" or "off".
 *  Anything else is observe with one log line (the brief: the safe side, never a mode picked by a typo; model.sh refuses
 *  such a value at up.sh already). */
export function reportsMode(v: string | undefined, log: (m: string) => void): ReportsMode {
	const s = v ?? "";
	if (s === "") return "observe";
	if (s === "on" || s === "observe" || s === "off") return s;
	log(`reports: AGENT_REPORTS must be observe, on or off ("${s.replace(/[^\x20-\x7e]/g, "?").slice(0, 20)}"); running in observe`);
	return "observe";
}

/** The start-up log line and the agent_status line. */
export function reportsLine(mode: ReportsMode): string {
	return mode === "on" ? "reports: on (one push per incident report, triage once per report)"
		: mode === "off" ? "reports: off (AGENT_REPORTS=off)"
		: "reports: observe (reports written and logged; pushes and triage as before)";
}

/** A failed delivery is tried again on later ticks; after this many failures it is given up with one log line. */
export const DELIVERY_TRIES_MAX = 10;
/** A held (known pattern) open push is re-decided at most this often while its report stays open. */
export const HELD_RECHECK_MS = 5 * 60e3;
/** Broker posts (LOG lines, pushes, Mac notices) made per tick at most; the rest go on the next tick. */
export const DELIVERY_POSTS_MAX = 3;
/** Alert identities kept per report in wire.asked (the engine keeps at most ITEMS_MAX = 200 items). */
const ASKED_MAX = 200;
const itemKey = (i: { at?: unknown; duty?: unknown; text?: unknown }) => `${i.at}\u0000${i.duty}\u0000${i.text}`;
/** The duties treat reports as "on" (their alerts go to the Mac only) while the last good "on" tick is younger than this:
 *  the same 3 minutes as the broker's alive gate, so a stalled report loop gives the phone back its per-alert pushes. */
export const REPORTS_FRESH_MS = 3 * 60e3;
/** The fixed body of every report push (the broker uses its own copy; this one is sent for the Mac line). */
export const REPORT_BODY = "Open the Watch feed in the console.";
/** The Mac-only close notice (ruling D): an ordinary title, never "incident…". */
export const MAC_CLOSE_TITLE = "vmh000 · report closed";
export const MAC_CLOSE_TEXT = "A short incident report closed (no phone push). Open the Watch feed in the console.";

/** Final review I3: the whole reports step (feed, broker reads, engine, deliveries, facts) is bounded by this one deadline
 *  in "on": the triage tick waits for it at most this long, then triages the whole feed as if the step had failed (the
 *  safe direction). Each broker call has its own 15 s limit, but a slow or hung broker could otherwise add 1.5 to 2
 *  minutes to a tick before any alert was picked for triage. */
export const REPORTS_STEP_MAX_MS = 20_000;
/** A time limit (compactor.ts withTimeLimit, injected so this module stays free of the harness's imports): resolves or
 *  rejects with `p`, or rejects after `ms`, leaving `p` running. */
export type TimeLimit = <T>(p: Promise<T>, ms: number, what: string) => Promise<T>;
/**
 * Final review I3: runs the reports step so it never delays triage. One step at a time (its own busy flag, separate from
 * the triage tick's): a step that outlives its deadline keeps running to its end (it saves its state and moves the cursor
 * as usual; a failure after the deadline is still logged), and the ticks meanwhile run none (in "on" their whole feed is
 * triaged as before; in "observe" nothing changes outward anyway).
 *   - "on": run(): the step is awaited for at most `maxMs`; its reports, or undefined (busy, failed or too slow, logged).
 *   - "observe": start(): the step is started and NOT awaited (main.ts starts it after the triage submission), so observe
 *     adds no delay at all; the same deadline applies, but only to logging (an overrun is logged, never cut short).
 */
export function createReportsRunner<T>(limit: TimeLimit, log: (m: string) => void, maxMs = REPORTS_STEP_MAX_MS) {
	let running: Promise<unknown> | undefined;
	let skipped = 0;
	const msg = (e: any) => String(e?.message ?? e).slice(0, 160);
	const overrun = (e: any) => /did not end within/.test(msg(e));
	/** Start the step unless one runs; the step itself, plus the limited promise to wait on (both undefined when busy). */
	const begin = (step: () => Promise<T>): Promise<T> | undefined => {
		if (running) {
			skipped++;
			if (skipped === 1 || skipped % 10 === 0) log(`reports: the previous step is still running; skipped this tick (${skipped} in a row)`);
			return undefined;
		}
		skipped = 0;
		let p: Promise<T>;
		try { p = step(); } catch (e) { p = Promise.reject(e); }
		const tracked = p.finally(() => { if (running === tracked) running = undefined; });
		running = tracked;
		tracked.catch(() => undefined);
		const limited = limit(p, maxMs, "reports step");
		// A step that fails only after its deadline was already reported as an overrun: log the failure too.
		limited.catch((e) => { if (overrun(e)) p.catch((late: any) => log(`reports: step failed after its deadline: ${msg(late)}`)); });
		return limited;
	};
	return {
		/** true while a step runs (for tests) */
		busy: () => running !== undefined,
		async run(step: () => Promise<T>): Promise<T | undefined> {
			const p = begin(step);
			if (!p) return undefined;
			try { return await p; }
			catch (e: any) {
				log(overrun(e) ? `reports: step took over ${Math.round(maxMs / 1000)} s (left running in the background); every alert is triaged this tick`
					: `reports: step failed, every alert is triaged this tick: ${msg(e)}`);
				return undefined;
			}
		},
		start(step: () => Promise<T>): void {
			begin(step)?.catch((e: any) => log(overrun(e) ? `reports: step (observe) took over ${Math.round(maxMs / 1000)} s; left running` : `reports: step failed: ${msg(e)}`));
		},
	};
}

/** True while reports are "on" and their loop is alive (the last good "on" tick under REPORTS_FRESH_MS ago). */
export function reportsLive(mode: ReportsMode, lastOk: number | null, now: number): boolean {
	return mode === "on" && lastOk !== null && now - lastOk >= 0 && now - lastOk < REPORTS_FRESH_MS;
}

// ---- the per-report delivery record ----

type OutKind = "log-open" | "log-close" | "push-open" | "push-close" | "push-still-open" | "push-join" | "mac-close";
/** One delivery: when the engine asked (at), when it worked (done), failures, given up, and (push-open) when it was last
 *  held back as a known pattern. */
type Out = { kind: OutKind; at: number; done?: number; fails: number; given?: true; held?: number };
/** The wiring's own record on a report (beside the engine's fields). out: its deliveries (LOG lines, pushes, Mac notices).
 *  asks: triage requests made for it. asked (ruling S): the identities (at, duty, text) of the alerts its triage batches
 *  really sent, bounded: those are investigated by the report's own batch, so they stay masked; an urgent-lane alert that
 *  joined later is not among them. left (fix round 2; final review M8): alerts NOT investigated by the report's batch
 *  (over TRIAGE_BATCH, or all of them once its ask was dropped): normal triage takes them, never masked. */
export type Wire = { out: Out[]; asks: number; asked?: string[]; left?: string[] };
type Wired = Report & { wire?: Wire };
/** Deliveries kept per report (done ones are dropped first). */
const OUT_MAX = 30;
const wireOf = (r: Wired): Wire => {
	const w = r.wire && typeof r.wire === "object" && Array.isArray(r.wire.out) ? r.wire : { out: [], asks: 0 };
	if (!Number.isSafeInteger(w.asks)) w.asks = 0;
	r.wire = w;
	return w;
};
function queue(r: Wired, kind: OutKind, now: number) {
	const w = wireOf(r);
	w.out.push({ kind, at: now, fails: 0 });
	while (w.out.length > OUT_MAX) { const k = w.out.findIndex((o) => o.done !== undefined || o.given); w.out.splice(k >= 0 ? k : 0, 1); }
}

// ---- the tick ----

export type ReportsDeps = {
	state: ReportsState; mode: ReportsMode;
	/** the NEW Watch-feed items since the last tick (feedSince), unchanged (never the masked copies) */
	items: readonly FeedItem[];
	/** the incidents state's windows (incidents.ts) */
	windows: readonly Window[];
	ledger: StepInput["ledger"]; status: StepInput["status"];
	/** a broker GET by full path ("/v1/plans"); throws on failure */
	get: (path: string) => Promise<unknown>;
	/** a broker POST by verb ("reports/log", "notify", "reports/alive"); throws on failure */
	post: (verb: string, body: unknown) => Promise<unknown>;
	/** the broker's current VM names (for checkCause); throws when unreadable */
	vms: () => Promise<string[]>;
	/** failed plans that finished after this (epoch ms) are serious events */
	since: number;
	/** "on": start a triage investigation of this report; resolves with the answer's cause lines (causeLines), or null when
	 *  it did not finish. Not awaited in the tick: its result lands in `answers`. */
	askTriage: (r: Report) => Promise<string[] | null>;
	/** triage answers that arrived (report id → cause lines, null = none); applied and removed by the next tick */
	answers: Map<string, string[] | null>;
	/** Roadmap 3.3 (incident memory): the memory entries a report's triage answer cited ("matches memory m<id>" / "contradicts
	 *  memory m<id>", memory-view.ts citations over the whole cleaned answer), by report id. Applied with that report's answer
	 *  (stored as insight.memoryCited, ids and the two fixed words only) and removed. Optional: older wiring and tests. */
	cited?: Map<string, Citation[]>;
	/** Roadmap 3.3 Task 5 (ambition 4): the investigation behind a report's answer (its incident conversation and submission),
	 *  by report id, named as the source of a contradiction draft. Optional; removed with the citations. */
	citedSource?: Map<string, { conversation: string; submission?: number }>;
	/** Roadmap 3.3 Task 5 (ambition 4): file a draft for the owner (POST /v1/memory/drafts). Absent: no contradiction draft is
	 *  filed (the check still runs). A draft is not memory: nothing else changes. Throws with `status` on a refusal. */
	memoryDraft?: (body: DraftBody) => Promise<unknown>;
	/** Fix round 1: the contradictions waiting to be filed (main.ts keeps the map in memory). Absent: none is filed. */
	contraPending?: Map<string, PendingContradiction>;
	/** Fix round 1: the filed-draft keys shared with the insight tick (main.ts: memory-insight.ts draftKeysAt). Absent: in memory. */
	draftKeys?: DraftKeys;
	/** a Mac-only notice (ruling D) */
	notifyMac: (title: string) => void;
	log: (m: string) => void;
	/** save the state (called after the engine step, before any effect, and again at the end) */
	save: (s: ReportsState) => void;
	/** Final review M8: report ids whose triage ask was dropped (main.ts: the submission kept failing). Their alerts are
	 *  released (wire.asked cleared, every alert of the report in wire.left), so selectForTriageWithReports stops masking
	 *  them; main.ts also rewinds the triage cursor over them (rewindTriage). Applied by this tick, the reports file's one
	 *  writer, before any new ask of the same tick (which masks the alerts it really sends again). */
	dropped?: readonly string[];
};

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const DUTY_RE = /^[a-z-]{2,20}$/;
/** The LOG open line's "first alert <duty>" when the report has no alert item (a serious event read from the broker). */
const SERIOUS_DUTY: Record<string, string> = { a1: "hardware", a2: "hardware", "hw-critical": "hardware", "host-silent": "hardware", containment: "guard", breaker: "autopilot", "plan-failed": "plans" };
function firstDuty(r: Report): string {
	const a = r.items.find((i) => i.level === "alert" && DUTY_RE.test(i.duty));
	if (a) return a.duty;
	if (r.serious && SERIOUS_DUTY[r.serious.kind]) return SERIOUS_DUTY[r.serious.kind];
	const any = r.items.find((i) => DUTY_RE.test(i.duty));
	return any ? any.duty : "unknown";
}
const scopeBody = (s: Report["scope"]) => (s === "host" || !s.length ? "host" : s.slice(0, 50).map((v) => String(v).slice(0, 200)));
const openTitle = (r: Report) => (r.scope === "host" ? "incident open: host" : "incident open: VM");

/**
 * One tick: the broker reads for serious events, the engine step, then the effects. Returns the state to keep (also handed
 * to deps.save). Throws only when deps.save throws (then nothing after it ran: no alive call).
 */
export async function reportsTick(deps: ReportsDeps, now: number): Promise<ReportsState> {
	if (deps.mode === "off") return deps.state;
	const on = deps.mode === "on";

	// Serious events from the broker. A failed read of either source holds every standing serious condition (seriousKnown).
	let plans: PlanView[] | undefined, hw: unknown, hwOk = false;
	try { const p: any = await deps.get("/v1/plans"); plans = Array.isArray(p) ? p : Array.isArray(p?.plans) ? p.plans : undefined; } catch { plans = undefined; }
	try { const h = await deps.get("/v1/hardware"); hwOk = isObj(h) && h.error === undefined; hw = hwOk ? h : undefined; } catch { hwOk = false; }
	const serious = seriousFromBroker(plans, hw, deps.since);
	const step = reportStep(deps.state, { items: deps.items, serious, windows: deps.windows, ledger: deps.ledger, status: deps.status, seriousKnown: plans !== undefined && hwOk }, now);
	const state = step.state;
	const byId = new Map(state.reports.map((r) => [r.id, r as Wired]));

	// 1. Record what the engine asked for (deliveries), before any effect.
	const closedNow: Wired[] = [], triageNow: Wired[] = [];
	for (const a of step.actions) {
		const r = byId.get(a.id);
		if (!r) continue;
		switch (a.kind) {
			case "opened": deps.log(`reports: ${r.id} opened (${r.kind})`); break;
			case "closed": closedNow.push(r); deps.log(`reports: ${r.id} closed (${r.kind})`); break;
			case "needs-you": deps.log(`reports: ${r.id} open 24 h, needs the owner`); break;
			case "log-open": queue(r, "log-open", now); break;
			case "log-close": queue(r, "log-close", now); break;
			case "push-open": if (on) queue(r, "push-open", now); break;
			case "push-close": if (on) queue(r, "push-close", now); break;
			case "push-still-open": if (on) queue(r, "push-still-open", now); break;
			case "push-serious-join": if (on) queue(r, "push-join", now); break;
			case "notify-mac-close": if (on) queue(r, "mac-close", now); break;
			case "triage": if (on && !triageNow.includes(r)) triageNow.push(r); break;
			default: break; // "joined": nothing to do
		}
	}
	for (const id of deps.dropped ?? []) {
		const r = byId.get(id);
		if (!r) continue;
		const w = wireOf(r);
		w.left = [...new Set([...(w.left ?? []), ...(w.asked ?? []), ...r.items.filter((i) => i.level === "alert").map(itemKey)])].slice(-ASKED_MAX);
		w.asked = [];
		deps.log(`reports: triage of ${id} was dropped; its alerts go to normal triage`);
	}
	for (const r of triageNow) {
		const w = wireOf(r);
		w.asks++;
		// Fix round 2: only the alerts the report's batch really sends count as asked (a batch takes the newest TRIAGE_BATCH,
		// one per text); the others present now are `left` and go to normal triage instead of staying masked for good.
		// (main.ts builds the batch again at submission; alerts that joined in between are judged by the rules for joins.)
		const sent = new Set(triageBatchFor(r).items.map((i) => i.text));
		const now_ = r.items.filter((i) => i.level === "alert");
		w.asked = [...new Set([...(w.asked ?? []), ...now_.filter((i) => sent.has(i.text)).map(itemKey)])].slice(-ASKED_MAX);
		const askedSet = new Set(w.asked);
		w.left = [...new Set([...(w.left ?? []), ...now_.filter((i) => !sent.has(i.text)).map(itemKey)])].filter((k) => !askedSet.has(k)).slice(-ASKED_MAX);
	}
	deps.save(state);

	// 2. Triage (on only), not awaited: the answer lands in deps.answers for a later tick.
	for (const r of triageNow) {
		const id = r.id;
		Promise.resolve().then(() => deps.askTriage(structuredClone(r))).then(
			(lines) => { deps.answers.set(id, Array.isArray(lines) ? lines.filter((l) => typeof l === "string") : null); },
			(e) => { deps.answers.set(id, null); deps.log(`reports: triage of ${id} could not start: ${String(e?.message ?? e).slice(0, 120)}`); });
	}

	// 3. Answers that arrived: the checked cause on the report.
	for (const [id, lines] of [...deps.answers]) {
		deps.answers.delete(id);
		const r = byId.get(id);
		if (r) await applyCause(r, lines, deps, now);
		// Roadmap 3.3: the answer's memory citations ride with it (ids and fixed words only; shown as links to the Memory tab).
		// The latest answer wins: a later answer with no citation replaces earlier ones with [] (an empty array is set too).
		// Task 5 (ambition 2): each citation is checked in code first (current entry, match fits this report's alerts); the
		// ones that fail are removed and counted, and the entries the context gave but the answer left uncited are counted.
		const cited = deps.cited?.get(id), src = deps.citedSource?.get(id);
		deps.cited?.delete(id); deps.citedSource?.delete(id);
		if (r && cited) await applyCitations(r, cited, src, deps);
	}
	// Fix round 1: the contradictions waiting to be filed (this tick's and earlier ones the broker had no room for).
	await fileContradictions(state, deps, now);

	// 4. Reports closed now: facts, cause re-checked, memory, next step, spoken line.
	for (const r of closedNow) await closeInsight(r, state, deps, now);

	// 5. Deliveries (pending ones of every report, oldest first), at most DELIVERY_POSTS_MAX broker posts per tick (review
	// Minor 3): each post may wait up to the broker client's time limit, so a hung broker cannot hold the triage tick for
	// minutes; the rest wait for the next tick, in the same order.
	// Fix round 2: all pending deliveries are collected and stable-sorted first: serious pushes (a serious report's open push,
	// a serious join) first, then other pushes, then LOG lines, then Mac notices; within a class fewer failures first, then
	// older first, so entries that keep failing cannot starve fresh ones. Mac notices are not broker posts here (notifyMac
	// is fire-and-forget) and spend no budget.
	const prio = (r: Wired, o: Out) => (o.kind === "push-join" || (o.kind === "push-open" && r.kind === "serious")) ? 0 : o.kind.startsWith("push-") ? 1 : o.kind.startsWith("log-") ? 2 : 3;
	const pending: { r: Wired; o: Out; p: number }[] = [];
	for (const r of state.reports as Wired[]) for (const o of r.wire?.out ?? []) if (o.done === undefined && !o.given) pending.push({ r, o, p: prio(r, o) });
	pending.sort((a, b) => a.p - b.p || a.o.fails - b.o.fails || a.o.at - b.o.at); // Array.prototype.sort is stable
	let budget = DELIVERY_POSTS_MAX;
	for (const { r, o, p } of pending) {
		if (p < 3 && budget <= 0) continue;
		if (await deliver(r, o, state, deps, now) && p < 3) budget--;
	}
	deps.save(state);

	// 6. Alive (note 7): on only, after a good hardware read and the saves.
	if (on && hwOk) {
		try { await deps.post("reports/alive", { mode: "on" }); }
		catch (e: any) { deps.log(`reports: alive call failed: ${String(e?.message ?? e).slice(0, 120)}`); }
	}
	return state;
}

/** Facts as the insight reads them (the real Facts is assignable). */
const asFactsLike = (f: Facts): FactsLike => f;
async function vmList(deps: ReportsDeps): Promise<string[] | null> {
	try { const v = await deps.vms(); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : null; } catch { return null; }
}
type Insight = { memory?: unknown; next?: unknown; spoken?: string; causeDropped?: { count: number; reasons: string[] }; memoryCited?: { id: string; how: "matches" | "contradicts" }[];
	/** Task 5: the citation check's counts (fixed reasons, entry ids) and the entries a contradiction draft was filed for (once each). */
	memoryCheck?: { removed: number; reasons: string[]; uncited: string[]; checked: boolean }; memoryDrafted?: string[] };
const insightOf = (r: Wired): Insight => (isObj(r.insight) ? r.insight as Insight : (r.insight = {}) as Insight);

/** At most this many contradiction drafts are kept as filed on one report, and waiting to be filed at once. */
const DRAFTED_MAX = 10, CONTRA_PENDING_MAX = 20;
/** A contradiction waiting to be filed as a supersede draft (fix round 1, I2): kept in memory only (main.ts owns the map),
 *  retried each tick while the broker has no room (20 open) or cannot be reached; lost at a restart. */
export type PendingContradiction = { report: string; entry: string; reason: string; source: { conversation: string; submission?: number }; alerts: InsightAlert[] };
/**
 * Roadmap 3.3 Task 5: a report answer's citations, checked against the CURRENT memory (one GET /v1/memory; unreadable: every
 * citation removed as unverifiable) and this report's alerts (reports-insight.ts memoryCitationInsight). The passed ones are
 * stored as insight.memoryCited, the counts as insight.memoryCheck. Each passed CONTRADICTION waits in deps.contraPending
 * for fileContradictions (same tick). Nothing else changes: no push, no alert, no ledger change. Triage's reason goes only
 * into the draft (and the in-memory queue), never onto the report.
 */
async function applyCitations(r: Wired, cited: Citation[], src: { conversation: string; submission?: number } | undefined, deps: ReportsDeps) {
	let current: MemoryEntryView[] | null = null;
	try { const f = memoryFacts(await deps.get("/v1/memory")); current = f.error ? null : f.entries; } catch { current = null; }
	const out = memoryCitationInsight(cited, r, current);
	const ins = insightOf(r);
	ins.memoryCited = out.memoryCited;
	ins.memoryCheck = out.memoryCheck;
	if (out.memoryCheck.removed) deps.log(`reports: ${r.id}: ${out.memoryCheck.removed} memory citation(s) removed by the check (${out.memoryCheck.reasons.join("; ")})`);
	if (!deps.memoryDraft || !deps.contraPending) return;
	for (const c of out.contradictions) {
		// One per ENTRY (fix round 1, I2): a newer contradiction of the same entry replaces a waiting one; the key decides later.
		if (!deps.contraPending.has(c.entry.id) && deps.contraPending.size >= CONTRA_PENDING_MAX) continue;
		deps.contraPending.set(c.entry.id, { report: r.id, entry: c.entry.id, reason: c.reason, source: src ?? { conversation: "incident-report" }, alerts: reportAlerts(r) });
	}
}

/**
 * Fix round 1 (I1, I2): file the waiting contradictions as SUPERSEDE drafts (memory-insight.ts contradictionDraft: kind,
 * target, reason at the top level; the report's fitting alert lines as evidence), once per entry while a draft may be open
 * (key contra:<entry>, 14 days; fileDraft's rules: a 409 target_open counts as done; open_limit, fingerprint_open or any other
 * failure stays waiting for a later tick). An entry no longer current is dropped. The report records the entry in insight.memoryDrafted
 * only when the broker accepted the draft or already held one (the console says "a supersede draft waits" from it).
 */
async function fileContradictions(state: ReportsState, deps: ReportsDeps, now: number) {
	const pending = deps.contraPending;
	if (!pending?.size || !deps.memoryDraft) return;
	let f;
	try { f = memoryFacts(await deps.get("/v1/memory")); } catch { return; }
	if (f.error) return;
	const ctx: FileCtx = { keys: deps.draftKeys ?? memoryDraftKeys(), post: deps.memoryDraft, log: deps.log, now, open: { count: f.drafts_open } };
	for (const [id, p] of [...pending]) {
		const entry = f.entries.find((e) => e.id === id);
		if (!entry) { pending.delete(id); continue; }
		const res = await fileDraft(contradictionDraft(entry, p.reason, p.source, p.alerts), contradictionKey(id), ctx, CONTRA_KEY_MS);
		// Final fix wave M5: a fingerprint clash (another open draft shares a fingerprint) waits too, and is never recorded as filed.
		if (res === "full" || res === "failed" || res === "clash") { deps.log(`reports: the supersede draft for ${id} (contradicted) waits: ${res === "full" ? "20 drafts are open" : res === "clash" ? "another open draft holds one of its fingerprints" : "the broker could not take it now"}`); if (res === "full") break; continue; }
		pending.delete(id);
		if (res === "filed" || res === "covered") {
			const r = (state.reports as Wired[]).find((x) => x.id === p.report);
			if (r) { const ins = insightOf(r); const done = Array.isArray(ins.memoryDrafted) ? ins.memoryDrafted : []; if (!done.includes(id) && done.length < DRAFTED_MAX) ins.memoryDrafted = [...done, id]; }
			deps.log(`reports: ${p.report}: ${res === "filed" ? "a supersede draft" : "an open draft already"} for ${id} (contradicted) waits for the owner`);
		}
	}
}

/** Store the checked cause of a triage answer: kept lines only, the dropped count and fixed reasons. */
async function applyCause(r: Wired, lines: string[] | null, deps: ReportsDeps, now: number) {
	if (!lines || !lines.length) { if (!Array.isArray(r.cause)) r.cause = []; return; } // nothing new: keep a cause already checked
	const f = isObj(r.facts) && (r.facts as any).complete === true && r.status === "closed" ? r.facts as Facts : await buildFacts(r, deps.get, now);
	const vms = await vmList(deps);
	if (!vms) { r.cause = []; insightOf(r).causeDropped = { count: lines.length, reasons: ["the VM list could not be read"] }; return; }
	const c = checkCause(lines, r, asFactsLike(f), vms);
	r.cause = c.kept;
	insightOf(r).causeDropped = { count: c.dropped.length, reasons: [...new Set(c.dropped.map((d) => d.why))].slice(0, 10) };
}

/** A next step only when the verb's earlier plan targeted a VM in this report's scope (note 6). */
function nextInScope(r: Report, past: readonly Report[], f: Facts) {
	const n = nextStep(r, past, asFactsLike(f));
	if (!n?.verb || r.scope === "host") return null;
	const scope = new Set(r.scope);
	const fits = past.some((p) => p && p.id !== r.id && p.status === "closed" && isObj(p.facts) && Array.isArray((p.facts as any).plans)
		&& (p.facts as any).plans.some((x: any) => x?.verb === n.verb && typeof x.vm === "string" && scope.has(x.vm)));
	return fits ? n : null;
}

/** The close: facts, the stored cause re-checked against them (it can only shrink), memory, next step, spoken line. */
async function closeInsight(r: Wired, state: ReportsState, deps: ReportsDeps, now: number) {
	const f = await buildFacts(r, deps.get, now);
	r.facts = f;
	if (Array.isArray(r.cause) && r.cause.length) {
		const vms = await vmList(deps);
		if (!vms) { insightOf(r).causeDropped = { count: r.cause.length, reasons: ["the VM list could not be read"] }; r.cause = []; }
		else { const c = checkCause(r.cause, r, asFactsLike(f), vms); r.cause = c.kept; if (c.dropped.length) { const d = insightOf(r).causeDropped; insightOf(r).causeDropped = { count: (d?.count ?? 0) + c.dropped.length, reasons: [...new Set([...(d?.reasons ?? []), ...c.dropped.map((x) => x.why)])].slice(0, 10) }; } }
	} else if (!Array.isArray(r.cause)) r.cause = [];
	refreshInsight(r, state, f);
}
function refreshInsight(r: Wired, state: ReportsState, f: Facts) {
	const memory = episodeMemory(r, state.reports);
	const next = nextInScope(r, state.reports, f);
	const ins = insightOf(r);
	ins.memory = memory; ins.next = next ?? null; ins.spoken = spokenLine(r, asFactsLike(f), memory);
}

/** Linked to a serious report (either way). */
const linkedSerious = (r: Report, state: ReportsState) => r.links.some((id) => state.reports.some((x) => x.id === id && (x.kind === "serious" || !!x.serious)));
/** Ruling A / note 4: hold this standard report's push back as a known pattern? Re-decided from current facts every time. */
async function heldAsKnown(r: Report, state: ReportsState, deps: ReportsDeps, now: number): Promise<boolean> {
	if (r.kind !== "standard" || r.serious || linkedSerious(r, state)) return false;
	if (!episodeMemory(r, state.reports).knownPattern) return false;
	const f = await buildFacts(r, deps.get, now);
	return f.complete === true && f.guestsDown.length === 0;
}

/** One delivery attempt. Returns true when it made a broker post (counted against the tick's budget; a Mac notice is not). */
async function deliver(r: Wired, o: Out, state: ReportsState, deps: ReportsDeps, now: number): Promise<boolean> {
	const on = deps.mode === "on";
	const failed = (what: string, e: any) => {
		o.fails++;
		if (o.fails >= DELIVERY_TRIES_MAX) { o.given = true; deps.log(`reports: ${what} of ${r.id} not written after ${DELIVERY_TRIES_MAX} tries; given up (${String(e?.message ?? e).slice(0, 120)})`); }
	};
	const push = async (title: string) => {
		try { await deps.post("notify", { title, text: REPORT_BODY }); o.done = now; }
		catch (e) { failed(`push "${title}"`, e); }
	};
	if (o.kind === "log-open" || o.kind === "log-close") {
		// Ruling Q: the report's own id (reports.ts makes it in the route's shape), so LOG.md shows the id the console shows.
		const base = { id: r.id, kind: r.kind, scope: scopeBody(r.scope), observe: !on };
		let body: Record<string, unknown>;
		if (o.kind === "log-open") body = { ...base, shape: "open", firstDuty: firstDuty(r) };
		else {
			// A retry with incomplete facts (the broker was down at the close) reads them again first.
			if (o.fails > 0 && !(isObj(r.facts) && (r.facts as any).complete === true)) { const f = await buildFacts(r, deps.get, now); r.facts = f; refreshInsight(r, state, f); }
			const f: any = isObj(r.facts) ? r.facts : {};
			// Facts not complete (a source failed, the outages read among them or not): who was down is not known, so the line
			// says "unknown", never "none" (controller ruling on Task 5's concern 5), as the spoken line says "guest state unknown".
			const known = f.complete === true && Array.isArray(f.guestsDown) && !(Array.isArray(f.missing) && f.missing.includes("availability"));
			const guestsDown = !known ? "unknown" : f.guestsDown.filter((g: any) => g && typeof g.vm === "string" && Number.isSafeInteger(g.minutes) && g.minutes > 0)
				.slice(0, 50).map((g: any) => ({ vm: g.vm, minutes: g.minutes }));
			body = { ...base, shape: "close", minutes: Math.max(0, Math.round(((r.closed ?? now) - r.opened) / 60e3)),
				alerts: Math.min(1_000_000, r.items.filter((i) => i.level === "alert").length + r.dropped), guestsDown, cause: Array.isArray(r.cause) && typeof r.cause[0] === "string" ? r.cause[0] : null };
		}
		try { await deps.post("reports/log", body); o.done = now; }
		catch (e) { failed(`LOG ${o.kind === "log-open" ? "open" : "close"}`, e); }
		return true;
	}
	// Pushes and the Mac notice: "on" only (queued only in "on"; a switch to observe or off gives the rest up silently).
	if (!on) { o.given = true; return false; }
	switch (o.kind) {
		case "push-open": {
			if (r.status === "closed") { o.given = true; return false; } // held to the end: never sent (the close decides alone)
			if (o.held !== undefined && now - o.held < HELD_RECHECK_MS) return false;
			if (await heldAsKnown(r, state, deps, now)) { o.held = now; return false; }
			await push(openTitle(r)); return true;
		}
		case "push-join": await push(openTitle(r)); return true;
		// Review Minor 1 (accepted as is): not run through heldAsKnown: a report still open after 24 h is not benign, so it
		// pushes "still open" even when its open push was held back as a known pattern.
		case "push-still-open": await push("incident still open"); return true;
		case "push-close": {
			// The phone heard of the report (our open push, or the broker's own push of its serious event): close push. An open
			// push held back as a known pattern: the close push only if the hold has lifted now (a guest went down, ...),
			// else the Mac notice, as for a report whose open never reached the phone (ruling D).
			const outs = r.wire?.out ?? [];
			const sentOpen = outs.some((x) => x.kind === "push-open" && x.done !== undefined) || r.serious?.pushedByBroker === true;
			const heldOpen = outs.some((x) => x.kind === "push-open" && x.held !== undefined && x.done === undefined);
			if (sentOpen || (heldOpen && !(await heldAsKnown(r, state, deps, now)))) await push("incident closed");
			else { deps.notifyMac(MAC_CLOSE_TITLE); o.done = now; return false; } // a Mac notice: no broker post counted
			return true;
		}
		case "mac-close": deps.notifyMac(MAC_CLOSE_TITLE); o.done = now; return false;
	}
	return false;
}

// ---- triage: the selection, the batch for a report, the cause lines of an answer ----

const sameItem = (a: { at?: unknown; duty?: unknown; text?: unknown }, b: { at?: unknown; duty?: unknown; text?: unknown }) => a.at === b.at && a.duty === b.duty && a.text === b.text;
/** The list handed to nextBatch. "on": every alert a report holds is MASKED (level MASKED_LEVEL, identity kept, so the
 *  triage cursor moves past it): its report's triage takes it instead (askTriage, one batch per report). Alerts no report
 *  holds (the reports step failed, or the item came before reports started) go to triage as today. observe/off: unchanged.
 *  (The brief's "first items of a newly opened report" reach triage through that report's own batch: one path, not two.) */
export function selectForTriageWithReports(mode: ReportsMode, items: readonly any[], reports: readonly Report[]): any[] {
	if (mode !== "on") return [...items];
	// Ruling S: an urgent-lane alert (guard, containment: triage-open.ts laneOf) is masked only if a report's own triage
	// batch took it (wire.asked); one that JOINED an already-triaged report goes to the queue and is investigated at once,
	// as today. Ordinary-lane alerts a report holds stay masked (the report triages once).
	// Fix round 2: an alert left out of its report's batch (wire.left: over TRIAGE_BATCH) is never masked either.
	const held = new Set<string>(), asked = new Set<string>(), left = new Set<string>();
	for (const r of reports as Wired[]) {
		for (const i of r.items) if (i.level === "alert") held.add(itemKey(i));
		for (const k of Array.isArray(r.wire?.asked) ? r.wire!.asked : []) asked.add(k);
		for (const k of Array.isArray(r.wire?.left) ? r.wire!.left : []) left.add(k);
	}
	return items.map((i) => {
		if (!i || i.level !== "alert" || !held.has(itemKey(i))) return i;
		if (left.has(itemKey(i)) && !asked.has(itemKey(i))) return i;
		if (laneOf(i) === "urgent" && !asked.has(itemKey(i))) return i;
		return { ...i, level: MASKED_LEVEL };
	});
}

/** Final review M8: the identities (itemKey) of the alerts of the reports whose ask was dropped, as left by reportsTick. */
export function releasedKeys(reports: readonly Report[], ids: readonly string[]): Set<string> {
	const out = new Set<string>();
	for (const r of reports as Wired[]) if (ids.includes(r.id)) for (const i of r.items) if (i.level === "alert") out.add(itemKey(i));
	return out;
}
/** Final review M8: the triage state with its cursor moved back to just before the first released alert in the feed, when
 *  the cursor has already passed it (a masked alert lets triagePlan move past it). The alerts in between that were
 *  investigated are in `seen` (by text, 6 h), so the re-scan takes only what was never taken. Returns `st` itself when
 *  nothing needs to move (no released alert in the feed, or the cursor still before it). A cursor no longer in the feed
 *  is never replaced (re-review N1): only lastAt, the time fallback triagePlan then uses, is lowered. */
export function rewindTriage<S extends { lastAt: string; cursor?: { at: string; duty: string; text: string } }>(items: readonly any[], released: ReadonlySet<string>, st: S): S {
	const k = items.findIndex((i) => i && i.level === "alert" && released.has(itemKey(i)));
	if (k < 0) return st;
	const c = st.cursor;
	const ci = c ? items.findIndex((i) => i && i.at === c.at && i.duty === c.duty && i.text === c.text) : -1;
	// The cursor is found before the first released alert: triagePlan will reach it (no need to move).
	if (ci >= 0 && ci < k) return st;
	// No cursor: triagePlan's time fallback compares with ">"; when lastAt is still before the released alert it reaches it.
	if (ci < 0 && !c && typeof items[k].at === "string" && st.lastAt < items[k].at) return st;
	// Re-review N1: a cursor trimmed from the feed (it keeps 300 items). triagePlan then scans by TIME (">=" against
	// lastAt), never by position, so a cursor set here at items[k - 1] would turn the scan into a positional one and skip
	// any alert before the released one that is still waiting (lastAt is kept no later than an alert left waiting, so the
	// time scan would have taken it). Mirror the fallback instead: nothing moves while lastAt <= the released alert's
	// time; otherwise only lastAt is lowered, to just before it (the trimmed cursor stays and is still not found). Alerts
	// between the new lastAt and the old one that were already investigated are in `seen` (6 h).
	if (ci < 0 && c) {
		if (typeof items[k].at !== "string" || !Number.isFinite(Date.parse(items[k].at))) return st;
		if (st.lastAt <= items[k].at) return st;
		return { ...st, lastAt: new Date(Date.parse(items[k].at) - 1).toISOString() };
	}
	const prev = k > 0 ? items[k - 1] : undefined;
	const { cursor: _c, ...rest } = st;
	if (prev && typeof prev.at === "string") {
		const lastAt = [st.lastAt, prev.at].sort()[0];
		return { ...rest, lastAt, cursor: { at: prev.at, duty: String(prev.duty), text: String(prev.text) } } as S;
	}
	// The released alert is the feed's first item: no cursor, and lastAt just before it (the fallback compares with ">").
	return { ...rest, lastAt: new Date(Date.parse(items[k].at) - 1).toISOString() } as S;
}

/** The triage batch for a report: its alerts (not ledger repeats; one per text), the newest TRIAGE_BATCH in time order,
 *  the rest counted as waiting; a report with no alert item (a serious event read from the broker) gets one code-written
 *  line. The lane is urgent when the batch holds a guard alert (triage-open.ts laneOf). */
export function triageBatchFor(r: Report): { items: FeedItem[]; waiting: number; lane: Lane } {
	const seen = new Set<string>();
	const alerts: FeedItem[] = [];
	for (const i of r.items) {
		if (i.level !== "alert" || i.repeat || seen.has(i.text)) continue;
		seen.add(i.text);
		alerts.push({ at: i.at, duty: i.duty, level: "alert", text: i.text, ...(i.scope !== undefined ? { scope: i.scope } : {}), ...(i.fp !== undefined ? { fp: i.fp } : {}) });
	}
	let items = alerts.slice(-TRIAGE_BATCH);
	const waiting = alerts.length - items.length;
	if (!items.length && r.serious) {
		const s = r.serious;
		items = [{ at: new Date(s.at).toISOString(), duty: "reports", level: "alert", text: `serious event ${s.kind} on ${s.scope === "host" ? "the host" : s.scope.join(", ")} (read from the broker)`,
			...(s.scope !== "host" && s.scope.length === 1 ? { scope: s.scope[0] } : {}) }];
	}
	return { items, waiting, lane: items.some((i) => laneOf(i) === "urgent") ? "urgent" : "ordinary" };
}

/** Which report ask is submitted next (at most one per tick): asks whose report is gone or has nothing to investigate
 *  are dropped; of the rest, urgent-lane asks (a guard alert in the batch) come first, then the others, each in ask order,
 *  and the first whose lane is free is picked. So a guard ask never waits behind an ordinary ask whose lane is busy. */
export function pickAsk(asks: readonly string[], reports: readonly Report[], busy: (lane: Lane) => boolean): { drop: string[]; pick?: { id: string; batch: ReturnType<typeof triageBatchFor> } } {
	const drop: string[] = [], ready: { id: string; batch: ReturnType<typeof triageBatchFor> }[] = [];
	for (const id of asks) {
		const r = reports.find((x) => x.id === id);
		const batch = r ? triageBatchFor(r) : undefined;
		if (!batch || !batch.items.length) { drop.push(id); continue; }
		ready.push({ id, batch });
	}
	const order = [...ready.filter((x) => x.batch.lane === "urgent"), ...ready.filter((x) => x.batch.lane !== "urgent")];
	const pick = order.find((x) => !busy(x.batch.lane));
	return { drop, ...(pick ? { pick } : {}) };
}

/** The VM names in a GET /v1/vms reply (a list of VM objects). Throws when the reply is not such a list or names no VM:
 *  an empty list would let checkCause pass every VM name, so an unreadable list must fail closed instead. */
export function vmNamesFrom(body: unknown): string[] {
	if (!Array.isArray(body)) throw new Error("the VM list is not a list");
	const names = body.map((v) => (isObj(v) ? v.name : undefined)).filter((n): n is string => typeof n === "string" && n.length > 0);
	if (!names.length) throw new Error("the VM list names no VM");
	return names;
}

/** The cause lines of a triage answer (triage-prompt.ts report format): the CAUSE section's lines, label stripped; a cause
 *  of "unknown" gives none, and an answer without a CAUSE line gives none (other sections are never taken as a cause). */
export function causeLines(answer: string): string[] {
	const out: string[] = [];
	for (const line of String(answer ?? "").split(/\r\n|\r|\n/)) {
		const m = /^\s*CAUSE:\s*(.*)$/i.exec(line);
		if (!m) continue;
		const v = m[1].trim();
		if (v && !/^unknown\b/i.test(v)) out.push(v);
	}
	return out.slice(0, 10);
}

// ---- the side file: feed cursor, failed-plan start, triage asks and submissions ----

/** cursor: the last feed item handed to the engine (identity); since: when reports started (the feed and failed plans
 *  before it are not looked at); asks: report ids waiting for a triage submission; subs: triage submission id → report id. */
/** Final review M8 (persisted, so a restart or a step that outlives its deadline does not leave alerts masked):
 *  dropped: report ids whose triage ask was dropped, waiting for the next reports step to release their alerts;
 *  rewind: ids that step released, waiting for the next "on" triage tick to rewind the triage cursor over their alerts. */
export type Side = { version: 1; since: number; cursor?: { at: string; duty: string; level: string; text: string }; asks: string[]; subs: Record<string, string>; dropped?: string[]; rewind?: string[] };
export function emptySide(now: number): Side { return { version: 1, since: now, asks: [], subs: {} }; }
const ASKS_MAX = 50, SUBS_MAX = 50;

/** The new feed items: after the cursor item (found by identity), or, when it has been trimmed from the feed or there is
 *  none yet (a first start), every item stamped at or after its time (or `since`). The engine recognises an item it has
 *  already placed, so the time fallback's overlap is harmless. Returns the items and the side with the cursor moved. */
export function feedSince(items: readonly FeedItem[], side: Side): { items: FeedItem[]; side: Side } {
	const c = side.cursor;
	let k = -1;
	if (c) for (let j = 0; j < items.length; j++) { const i = items[j]; if (i && i.at === c.at && i.duty === c.duty && i.level === c.level && i.text === c.text) { k = j; break; } }
	const from = c ? c.at : new Date(side.since).toISOString();
	const fresh = k >= 0 ? items.slice(k + 1) : items.filter((i) => i && typeof i.at === "string" && i.at >= from);
	const last = items.at(-1);
	const cursor = last && typeof last.at === "string" ? { at: last.at, duty: String(last.duty), level: String(last.level), text: String(last.text) } : c;
	return { items: [...fresh], side: { ...side, ...(cursor ? { cursor } : {}) } };
}

/** Read the side file. Missing: a fresh side starting at `now`, silently. Malformed: the same, with one log line. Other read
 *  errors are thrown (the caller skips the tick and keeps the file). */
export function loadSide(file: string, log: (m: string) => void, now: number): Side {
	let raw: string;
	try { raw = readFileSync(file, "utf8"); } catch (e: any) { if (e?.code === "ENOENT") return emptySide(now); throw e; }
	let s: any;
	try { s = JSON.parse(raw); } catch { s = undefined; }
	const strs = (a: unknown) => Array.isArray(a) && a.every((x) => typeof x === "string");
	const cur = s?.cursor;
	const curOk = cur === undefined || (isObj(cur) && ["at", "duty", "level", "text"].every((k) => typeof cur[k] === "string"));
	if (!isObj(s) || s.version !== 1 || !Number.isFinite(s.since) || !curOk || !strs(s.asks) || !isObj(s.subs) || !Object.values(s.subs).every((v) => typeof v === "string")) {
		log("reports: side file (feed cursor, triage asks) is malformed; starting again from now");
		return emptySide(now);
	}
	return { version: 1, since: s.since, ...(cur ? { cursor: { at: cur.at, duty: cur.duty, level: cur.level, text: cur.text } } : {}), asks: s.asks.slice(-ASKS_MAX),
		subs: Object.fromEntries(Object.entries(s.subs as Record<string, string>).slice(-SUBS_MAX)),
		// M8: an unreadable dropped list is left out (not the whole file): its alerts then stay masked, as before the fix.
		...(strs(s.dropped) && s.dropped.length ? { dropped: (s.dropped as string[]).slice(-ASKS_MAX) } : {}),
		...(strs(s.rewind) && s.rewind.length ? { rewind: (s.rewind as string[]).slice(-ASKS_MAX) } : {}) };
}
/** Write the side file whole (temporary file, mode 600, rename), as saveReports does. */
export function saveSide(file: string, s: Side): void {
	const tmp = `${file}.tmp-${process.pid}`;
	const out: Side = { ...s, asks: s.asks.slice(-ASKS_MAX), subs: Object.fromEntries(Object.entries(s.subs).slice(-SUBS_MAX)), ...(s.dropped ? { dropped: s.dropped.slice(-ASKS_MAX) } : {}), ...(s.rewind ? { rewind: s.rewind.slice(-ASKS_MAX) } : {}) };
	try { writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, file); }
	catch (e) { rmSync(tmp, { force: true }); throw e; }
}
