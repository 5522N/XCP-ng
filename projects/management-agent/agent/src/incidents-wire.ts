// incidents-wire.ts: the maintenance-aware incidents (incidents.ts, Task 4a) joined to the triage loop (Wave 1 speed,
// Task 4b). Pure decision logic with injected effects, so main.ts triageTick only glues it in and the tests need no
// Harness, broker or model.
//
// Each triage tick (every 60 s, ruling R5) runs, in this order:
//   1. incidentStep: updateWindows from the lock and plan reads, then fold the Watch feed into the windows. In mode "on"
//      the folded alerts are MASKED in the list handed to nextBatch (a copy with level "folded": triageTakes skips it, and
//      its identity at/duty/text is kept, so the triage cursor moves past it instead of waiting on it). In "observe" the
//      folding is recorded and the list is unchanged; in "off" nothing is folded or recorded.
//   2. runRecovery: for each window whose recovery check is due (recoveryDue), what is still wrong (stillWrong, R4).
//      "on": the still-wrong alerts go to ONE batch through the triage seam on the ordinary lane; none → one info line
//      ALL_CLEAR(why) for the Watch feed, or REPEATS_LINE when only suppressed repeats are still wrong (incon N1). A
//      window whose batch the triage state already records (`recoveries`, incon M3) is marked done, not submitted again. "observe": the outcome is recorded only. "off": marked, not checked. Every mode
//      calls markRecovered once the window is handled (R3), so the state stays bounded; in "on" a busy lane leaves the
//      window due for the next tick.
//   3. incidentsView / incidentsSummary: the console's Incidents block and the MCP summary (no guest text).
//
// Mode switches (beyond the rulings; reported as a deviation): a window whose alerts were withheld under "on" carries
// `withheld` and always gets the real ("on") recovery, whatever the mode is when it falls due; otherwise a restart into
// observe or off after a maintenance window would lose those alerts (never triaged, never checked).
import type { FeedItem } from "./duties.ts";
import { fold, markRecovered, neverFolds, planWhy, skipsQueue, recoveryDue, stillWrong, updateWindows, type FoldedItem, type LockStatus, type Outcome, type PlanView, type State, type Window } from "./incidents.ts";
import { scrubShapes } from "./scrub.ts";

export type IncidentMode = "observe" | "on" | "off";

/** AGENT_INCIDENTS (model.conf; INCIDENTS in the container): "observe" (also when unset or empty: the default), "on" or
 *  "off". Anything else throws, so a typo stops the agent at start (the AGENT_IDLE_COMPACT pattern; model.sh refuses the
 *  same values at up.sh). Whitespace is NOT trimmed (fix round 1, M7): " on" is refused here exactly as model.sh refuses
 *  it, so the shell and the container agree on every value. */
export function incidentMode(v: string | undefined): IncidentMode {
	const s = v ?? "";
	if (s === "") return "observe";
	if (s === "observe" || s === "on" || s === "off") return s;
	throw new Error(`AGENT_INCIDENTS must be observe, on or off: "${s.slice(0, 20)}"`);
}

/** The start-up log line. */
export function incidentsLine(mode: IncidentMode): string {
	return mode === "on" ? "incidents: on (alerts inside a maintenance window are folded into one recovery check)"
		: mode === "off" ? "incidents: off (AGENT_INCIDENTS=off; every alert is triaged)"
		: "incidents: observe (folding recorded and shown; every alert is triaged)";
}

/** The level a masked (folded, mode "on") feed item carries in the list handed to nextBatch: anything but "alert" is
 *  skipped by triageTakes, while the cursor still finds it by at/duty/text. Never written to the feed itself. */
export const MASKED_LEVEL = "folded";

/** The Watch-feed line for a recovery check that found nothing still wrong. `why` is the lock's op or the plan's verb,
 *  already a scrubbed one-line copy (incidents.ts line()); never alert text. */
export const ALL_CLEAR = (why: string) => `maintenance ${whyText(why)} ended; all clear`;
/** Incon N1: the Watch-feed line (instead of ALL_CLEAR) when the only alerts still wrong were suppressed ledger repeats:
 *  code-written plus the why and a count, never alert text. */
export const REPEATS_LINE = (why: string, n: number) => `maintenance ${whyText(why)} ended; ${n} repeat alert(s) still wrong (suppressed by the recurring-alert ledger)`;
/** WHY_MAX: the longest `why` shown (console, all-clear line). whyText strips control characters (C0, DEL, C1) and cuts,
 *  whatever the state file holds (fix round 1, M6: a hand-edited or older file may carry anything there). */
export const WHY_MAX = 80;
export const whyText = (why: unknown) => String(why ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, WHY_MAX);

/**
 * Step 1 of a tick. `lock`/`plans` undefined = that read failed (the windows from it stay as they are). `items` is the
 * Watch feed, oldest first. Returns the new state (to be saved BEFORE the triage cursor can move: a folded alert must be
 * recorded before it is kept out of triage), the list for nextBatch, and how many items are folded now.
 * Pure: never changes its inputs.
 */
export function incidentStep(state: State, lock: LockStatus | undefined, plans: PlanView[] | undefined, items: readonly FeedItem[], mode: IncidentMode, now: number, opts: { foldNew?: boolean } = {}): { state: State; triageItems: any[]; folded: number } {
	const s = updateWindows(state, lock, plans, now);
	if (mode === "off") return { state: s, triageItems: [...items], folded: 0 };
	const r = opts.foldNew === false ? foldKnownOnly(items, s, now) : fold(items, s, now);
	const foldedSet = new Set<FeedItem>();
	for (const list of r.folded.values()) for (const i of list) foldedSet.add(i);
	if (mode !== "on") return { state: r.state, triageItems: [...items], folded: foldedSet.size };
	// "on": the windows that hold a masked alert are marked withheld (see the header: they always get the real check).
	// Only a window that folded an alert NOW (one not yet recorded in it before this call) is withheld: a window recorded
	// under "observe" had its alerts triaged then, so the first tick after a switch to "on" must not mark it (m2).
	const sameItem = (a: { at?: unknown; duty?: unknown; text?: unknown }, b: { at?: unknown; duty?: unknown; text?: unknown }) => a.at === b.at && a.duty === b.duty && a.text === b.text;
	// Incon item 8: each item recorded NOW is marked `on` in the state (it is masked from this tick on), and `withheld` is
	// derived from those marks on every "on" step. The mark and the item are written in the same save, so a window that
	// holds a masked alert is withheld even if a file reaches this point without the window's own mark (an older file, a
	// hand edit, a partial write by some future code path): the conservative direction. Items recorded under observe carry
	// no mark, so m2 holds: they were triaged then and do not make the window withheld.
	const windows = r.state.windows.map((w) => {
		const before = s.windows.find((b) => b.id === w.id)?.folded ?? [];
		const folded = w.folded.map((f) => (f.on !== true && !before.some((b) => sameItem(b, f)) ? { ...f, on: true as const } : f));
		const masked = folded.some((f) => f.on === true);
		return { ...w, folded, ...(masked || w.withheld === true ? { withheld: true as const } : {}) };
	});
	// Incon fix round 1 (I1): mask ONLY items whose record carries the `on` mark (first recorded under "on"). An item
	// recorded under observe was meant to be triaged then; if it was not yet (a backlog at the switch), masking it now would
	// leave it neither triaged nor checked (its window carries no mark, and may already be checked). Handed to nextBatch
	// unmasked, it is taken now, or skipped by the cursor and `seen` if it was investigated already.
	const onMarked = (i: FeedItem) => windows.some((w) => w.folded.some((f) => f.on === true && sameItem(f, i)));
	return { state: { version: 1, windows }, triageItems: items.map((i) => (foldedSet.has(i) && onMarked(i) ? { ...i, level: MASKED_LEVEL } : i)), folded: foldedSet.size };
}

/** fold, but only for items ALREADY recorded in a window (fix round 1, I1): while the lock or plan reads keep failing the
 *  windows cannot be trusted, so no NEW alert is placed (it goes to triage as normal); alerts folded before stay folded
 *  (and masked under "on"), so the triage cursor is unaffected. */
function foldKnownOnly(items: readonly FeedItem[], s: State, now: number): ReturnType<typeof fold> {
	const known = (i: FeedItem) => s.windows.some((w) => w.folded.some((f) => f.at === i.at && f.duty === i.duty && f.text === i.text));
	const r = fold(items.filter(known), s, now);
	const keep = new Set(r.pass);
	return { state: r.state, folded: r.folded, pass: items.filter((i) => !known(i) || keep.has(i)) };
}

// ---- I1: failing lock/plan reads ------------------------------------------------------------------------------------
/** After this many ticks IN A ROW with a failed lock or plans read, no new alert is folded (about 5 minutes). */
export const READ_FAIL_MAX = 5;
/** A failing-read log line at most this often while the failures continue. */
export const READ_LOG_EVERY_MS = 10 * 60_000;
/** In-memory read health (main.ts keeps one; a restart starts again at 0, which only delays the stop by 5 ticks). */
export type ReadHealth = { fails: number; lastLog: number | null; since: number | null };
export const freshReadHealth = (): ReadHealth => ({ fails: 0, lastLog: null, since: null });
/**
 * Record one tick's reads. Returns the new health, the line to log (or undefined) and whether new alerts may fold.
 * A streak is logged from its READ_LOG_FROM-th failed tick in a row and then at most every READ_LOG_EVERY_MS (incon N4: a
 * single failed tick is a blip, logged by nobody; the console still shows it while it lasts). The first good tick after
 * a streak logs once that reads work again (and folding resumes), but ONLY if a failure line was logged (lastLog set):
 * a recovery line for a failure nobody saw is noise.
 */
export const READ_LOG_FROM = 2;
export function noteReads(h: ReadHealth, lockOk: boolean, plansOk: boolean, now: number): { health: ReadHealth; log?: string; foldNew: boolean } {
	if (lockOk && plansOk) {
		const log = h.fails && h.lastLog !== null ? `incidents: lock and plan reads work again after ${h.fails} failed tick(s)${h.fails >= READ_FAIL_MAX ? "; folding resumes" : ""}` : undefined;
		return { health: freshReadHealth(), log, foldNew: true };
	}
	const fails = h.fails + 1, since = h.since ?? now;
	const what = [lockOk ? "" : "lock", plansOk ? "" : "plans"].filter(Boolean).join(" and ");
	const due = fails >= READ_LOG_FROM && (h.lastLog === null || now - h.lastLog >= READ_LOG_EVERY_MS);
	const foldNew = fails < READ_FAIL_MAX;
	const log = due ? `incidents: ${what} read failed (${fails} tick(s) in a row since ${new Date(since).toISOString()})${foldNew ? "" : "; new alerts are not folded until reads work again"}` : undefined;
	return { health: { fails, since, lastLog: due ? now : h.lastLog }, log, foldNew };
}

// ---- I2: when the recovery check may take the ordinary lane ---------------------------------------------------------
/** After being passed over on this many ticks in a row, a due recovery goes ahead of new ordinary alerts. */
export const RECOVERY_PASS_MAX = 3;
/**
 * May a recovery batch take the ordinary lane this tick? Not while an ordinary run is open or the urgent lane was picked
 * (one submission per tick). With a fresh ordinary pick: only once the recovery has been passed over RECOVERY_PASS_MAX
 * ticks in a row, and never ahead of an alert that never folds (hardware critical rides the ordinary lane). With no
 * pick at all: yes.
 * pickWaiting (incon N3): the alerts the pick LEFT waiting (triage-open.ts triagePlan `left`: over TRIAGE_BATCH, or
 * refused by the lane). A never-fold alert among the ordinary-lane ones blocks the recovery as one in the batch does:
 * it waits only because the batch was full, and the recovery must not go ahead of it. Guard alerts waiting there are
 * ignored: they ride the urgent lane, which the recovery does not take, so a busy urgent run must not hold it back.
 */
export function recoveryMayTake(o: { ordinaryOpen: boolean; pickLane: "urgent" | "ordinary" | null; pickTodo: readonly any[]; pickWaiting?: readonly any[]; passed: number }): boolean {
	if (o.ordinaryOpen || o.pickLane === "urgent") return false;
	if (o.pickLane === null) return true;
	const waitingOrdinary = (o.pickWaiting ?? []).filter((i) => !skipsQueue(i)); // skipsQueue = the urgent lane (laneOf)
	return o.passed >= RECOVERY_PASS_MAX && ![...o.pickTodo, ...waitingOrdinary].some((i) => neverFolds(i));
}
/** The passed-over count for the next tick (incon N2): +1 only when a recovery waited AND the ordinary lane went to
 *  another batch this tick (`otherTook`: a fresh ordinary pick was submitted); 0 when a recovery was submitted or none
 *  waits; otherwise unchanged (a busy run, a deferral the seam refused, an urgent pick: nothing passed it over on the
 *  ordinary lane, but its earlier pass-overs still count). */
export function nextPassed(passed: number, o: { waiting: boolean; submitted: boolean; otherTook: boolean }): number {
	if (o.submitted || !o.waiting) return 0;
	return o.otherTook ? passed + 1 : passed;
}

/** What runRecovery needs from main.ts. */
export type RecoveryDeps = {
	/** True when the ordinary lane may take a new batch now (no open record there, and no urgent pick this tick). */
	laneFree(): boolean;
	/** Submit the batch through the triage seam (main.ts investigateBatch, ordinary lane). Throws when it cannot (the lane
	 *  is busy, the conversation or submission failed): the window then stays due. */
	investigate(batch: FeedItem[], w: Window): Promise<void>;
	/** Incon M3: true when the triage state already records a recovery submission for this window (its id is in the
	 *  triage state's `recoveries`, written in the SAME save as the submission's open record). The window is then marked
	 *  re-investigated without a second submission: this is the restart after a crash between that save and the save of
	 *  the incidents state. Absent: nothing is recorded (tests that do not model a restart). */
	submittedBefore?(w: Window): boolean;
	log(m: string): void;
};

// ---- M3: the recovery submissions recorded in the triage state ------------------------------------------------------
/** At most this many window ids are kept in the triage state's `recoveries` (newest last). A window is checked within
 *  minutes of falling due, and at most one recovery is submitted per tick, so 100 ids reach back far past any window
 *  still due; an id that fell out could only matter for a window due for over 100 submissions, which no rule allows. */
export const RECOVERY_IDS_MAX = 100;
/** Window ids as incidents.ts makes them ("plan:p-…", "lock:<ISO time>"), bounded. */
const WINDOW_ID_RE = /^(plan|lock):[A-Za-z0-9:._-]{1,80}$/;
/** The `recoveries` list with `id` appended (once), bounded to RECOVERY_IDS_MAX (oldest dropped). */
export function withRecoveryId(ids: readonly string[] | undefined, id: string): string[] {
	const out = [...(ids ?? []).filter((x) => x !== id), id];
	return out.slice(-RECOVERY_IDS_MAX);
}
/** `recoveries` from the triage state file: only window-id-shaped strings, bounded; anything else is an empty list. */
export function parseRecoveryIds(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && WINDOW_ID_RE.test(x)).slice(-RECOVERY_IDS_MAX) : [];
}

const withOutcome = (s: State, id: string, o: Outcome): State => ({ version: 1, windows: s.windows.map((w) => (w.id === id ? { ...w, outcome: o } : w)) });
/** The longest alert line a recovery batch carries (fix round 1, M1). The ordinary batch has no central cut (each duty
 *  bounds its own pieces; the longest seen are about 250-400 characters), so this caps the recovery batch at the top of
 *  that range: cut first, then scrubbed (AGENTS.md rule 4: cut before scrubbing). */
export const RECOVERY_LINE_MAX = 400;
/** A folded alert back as a feed item for the seam (it keys the incident on duty and scope), its text cut and scrubbed. */
const asItem = (f: FoldedItem): FeedItem => ({ at: f.at, duty: f.duty, level: "alert", text: scrubShapes(f.text.slice(0, RECOVERY_LINE_MAX)), ...(f.scope !== undefined ? { scope: f.scope } : {}), ...(f.fp !== undefined ? { fp: f.fp } : {}) });
/** The recovery batch (M1): suppressed ledger repeats left out, one item per fingerprint (or per duty and text when there
 *  is none), the newest kept, in time order. */
/** A folded alert's SUBJECT: its ledger fingerprint, or its duty and text when it has none (a repeat and its original
 *  share the fingerprint). */
const subjectOf = (f: FoldedItem) => (typeof f.fp === "string" ? `fp:${f.fp}` : `t:${f.duty}\n${f.text}`);
export function recoveryBatch(still: readonly FoldedItem[]): FeedItem[] {
	const byKey = new Map<string, FoldedItem>();
	for (const f of still) {
		if (f.repeat === true) continue;
		const k = subjectOf(f);
		const cur = byKey.get(k);
		if (!cur || f.at >= cur.at) byKey.set(k, f);
	}
	return [...byKey.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map(asItem);
}

/**
 * Step 2 of a tick: the recovery checks that are due, oldest window first. At most ONE submission per call (one per
 * tick, as triage's own rule); a second window needing one stays due for the next tick. Returns the new state (save it
 * before posting), the info lines to post to the Watch feed, and whether a batch was submitted (then the tick starts
 * nothing else). `ledger` and `status` are the Ledger document and the Feed's status table (stillWrong reads them).
 */
export async function runRecovery(state: State, mode: IncidentMode, ledger: Parameters<typeof stillWrong>[1], status: Parameters<typeof stillWrong>[2], now: number, deps: RecoveryDeps): Promise<{ state: State; posts: string[]; submitted: boolean; waiting: boolean }> {
	let s = state;
	const posts: string[] = [];
	let submitted = false, waiting = false;
	for (const w of recoveryDue(state, now)) {
		// Still wrong (R4), decided per SUBJECT on its newest folded item, repeats included (incon N1), then the batch rules
		// (M1): repeats out, one per fingerprint. A subject still wrong but folded only as suppressed repeats is not
		// investigated again (the ledger's repeat rule), and it forbids the all-clear line: "repeats" instead.
		const latest = new Map<string, FoldedItem>();
		for (const f of w.folded) { const k = subjectOf(f), cur = latest.get(k); if (!cur || f.at >= cur.at) latest.set(k, f); }
		const wrongSubjects = new Set([...latest].filter(([, f]) => stillWrong(f, ledger, status, w)).map(([k]) => k));
		const still = recoveryBatch(w.folded.filter((f) => wrongSubjects.has(subjectOf(f))));
		const inBatch = new Set(w.folded.filter((f) => f.repeat !== true && wrongSubjects.has(subjectOf(f))).map(subjectOf));
		const repeats = [...wrongSubjects].filter((k) => !inBatch.has(k)).length;
		const rep = repeats ? { repeats } : {};
		// M3: a recovery batch for this window was already submitted (the triage state says so) but the incidents state was
		// not saved after it (a crash or a failed write in between): record it as done, never submit it a second time.
		if (deps.submittedBefore?.(w)) {
			deps.log(`incidents: recovery check of ${w.id} was already submitted before a restart; not submitted again`);
			s = markRecovered(withOutcome(s, w.id, { kind: "reinvestigated", still: still.length, at: now, mode }), w.id, now);
			continue;
		}
		// A masked (on-marked) item makes the check real even if the window lost its withheld mark (review m6).
		const eff: IncidentMode = w.withheld === true || w.folded.some((f) => f.on === true) ? "on" : mode;
		if (eff === "off") { s = markRecovered(withOutcome(s, w.id, { kind: "off", still: 0, at: now, mode }), w.id, now); continue; }
		if (eff === "observe") { s = markRecovered(withOutcome(s, w.id, { kind: "observe", still: still.length, ...rep, at: now, mode }), w.id, now); continue; }
		const why = w.id.startsWith("plan:") ? planWhy(w.why) : w.why;
		if (!still.length && repeats) {
			s = markRecovered(withOutcome(s, w.id, { kind: "repeats", still: 0, repeats, at: now, mode }), w.id, now);
			posts.push(REPEATS_LINE(why, repeats));
			continue;
		}
		if (!still.length) {
			s = markRecovered(withOutcome(s, w.id, { kind: "all-clear", still: 0, at: now, mode }), w.id, now);
			posts.push(ALL_CLEAR(why));
			continue;
		}
		// The ordinary lane holds one run at a time: busy (or already used this tick) → stay due, retried next tick.
		if (submitted || !deps.laneFree()) { waiting = true; continue; }
		try { await deps.investigate(still, w); }
		catch (e: any) { waiting = true; deps.log(`incidents: recovery check of ${w.id} deferred: ${String(e?.message ?? e).slice(0, 160)}`); continue; }
		submitted = true;
		deps.log(`incidents: recovery check of ${w.id}: ${still.length} alert(s) still wrong, investigated as one batch`);
		s = markRecovered(withOutcome(s, w.id, { kind: "reinvestigated", still: still.length, at: now, mode }), w.id, now);
	}
	return { state: s, posts, submitted, waiting };
}

// ---- views (console block, MCP summary): counts, duties, VM names from scope; never alert text --------------------
const VM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const DUTY_RE = /^[a-z][a-z0-9-]{0,23}$/;
export type WindowView = { id: string; scope: string; why: string; from: string; to: string | null; folded: number; duties: Record<string, number>; mode: IncidentMode; outcome: string };
/** reads (incon item 7): present while the lock or plan reads are failing: since when (ISO) and how many ticks in a row.
 *  The console builds its sentence from these two values (as text); nothing here comes from a guest or the broker. */
export type IncidentsView = { mode: IncidentMode; windows: WindowView[]; counts: { open: number; pending: number; checked: number }; error?: string; reads?: { since: string; fails: number } };
const isoOf = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString() : "");

/** The outcome column: open, nothing folded, pending, all clear, re-investigated (n), not checked (off), and the
 *  observe forms ("would have folded (observe)" plus what the check found). */
function outcomeLabel(w: Window, mode: IncidentMode): string {
	const o = w.outcome;
	if (o) {
		if (o.kind === "all-clear") return "all clear";
		if (o.kind === "reinvestigated") return `re-investigated (${o.still})`;
		if (o.kind === "off") return "not checked (off)";
		if (o.kind === "repeats") return `repeats still wrong (${o.repeats ?? 0}), not re-investigated`;
		return `would have folded (observe); ${o.still ? `${o.still} still wrong, would re-investigate` : o.repeats ? `would post the repeats line (${o.repeats})` : "would post all clear"}`;
	}
	if (w.to === null && !w.folded.length) return "open";
	if (!w.folded.length) return "nothing folded";
	if (w.withheld !== true && mode === "observe") return `would have folded (observe); check ${w.to === null ? "after the window" : "pending"}`;
	if (w.withheld !== true && mode === "off") return "pending (off)";
	return "pending";
}

/** The console's Incidents block: newest window first, at most `max`. `state` undefined = it could not be read.
 *  `health` (main.ts's in-memory read health): while reads fail, the view carries `reads` (since, ticks in a row). */
export function incidentsView(state: State | undefined, mode: IncidentMode, now: number, max = 20, health?: ReadHealth): IncidentsView {
	void now; // kept for symmetry with the other steps; labels depend only on the state
	const reads = health && health.fails > 0 && health.since !== null && Number.isFinite(health.since) ? { reads: { since: isoOf(health.since), fails: health.fails } } : {};
	if (!state) return { mode, windows: [], counts: { open: 0, pending: 0, checked: 0 }, error: "incidents state unreadable", ...reads };
	const ws = [...state.windows].sort((a, b) => b.from - a.from);
	const counts = { open: ws.filter((w) => w.to === null).length, pending: ws.filter((w) => w.to !== null && w.folded.length > 0 && w.recovered === null).length, checked: ws.filter((w) => w.recovered !== null).length };
	return { mode, counts, ...reads, windows: ws.slice(0, max).map((w) => {
		const duties: Record<string, number> = {};
		for (const f of w.folded) { const d = DUTY_RE.test(f.duty) ? f.duty : "other"; duties[d] = (duties[d] ?? 0) + 1; }
		// M6: a plan window's why is its verb or "plan" (an older state may hold a summary there); a lock's op is shown cut and
		// without control characters.
		const why = w.id.startsWith("plan:") ? planWhy(w.why) : whyText(w.why);
		return { id: w.id.slice(0, 80), scope: w.scope === "host" ? "host" : w.scope.filter((n) => VM_RE.test(n)).join(", "), why,
			from: isoOf(w.from), to: w.to === null ? null : isoOf(w.to), folded: w.folded.length, duties, mode: w.outcome?.mode ?? mode, outcome: outcomeLabel(w, mode) };
	}) };
}

/** agent_watch's summary: the mode, counts and window ids only (no why, no scope, no text). */
export function incidentsSummary(v: IncidentsView): { mode: IncidentMode; open: number; pending: number; checked: number; windows: string[]; error?: string } {
	return { mode: v.mode, ...v.counts, windows: v.windows.map((w) => w.id), ...(v.error ? { error: v.error } : {}) };
}
