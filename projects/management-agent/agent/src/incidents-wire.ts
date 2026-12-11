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
//      ALL_CLEAR(why) for the Watch feed. "observe": the outcome is recorded only. "off": marked, not checked. Every mode
//      calls markRecovered once the window is handled (R3), so the state stays bounded; in "on" a busy lane leaves the
//      window due for the next tick.
//   3. incidentsView / incidentsSummary: the console's Incidents block and the MCP summary (no guest text).
//
// Mode switches (beyond the rulings; reported as a deviation): a window whose alerts were withheld under "on" carries
// `withheld` and always gets the real ("on") recovery, whatever the mode is when it falls due; otherwise a restart into
// observe or off after a maintenance window would lose those alerts (never triaged, never checked).
import type { FeedItem } from "./duties.ts";
import { fold, markRecovered, recoveryDue, stillWrong, updateWindows, type FoldedItem, type LockStatus, type Outcome, type PlanView, type State, type Window } from "./incidents.ts";

export type IncidentMode = "observe" | "on" | "off";

/** AGENT_INCIDENTS (model.conf; INCIDENTS in the container): "observe" (also when unset or empty: the default), "on" or
 *  "off". Anything else throws, so a typo stops the agent at start (the AGENT_IDLE_COMPACT pattern; model.sh refuses the
 *  same values at up.sh). */
export function incidentMode(v: string | undefined): IncidentMode {
	const s = (v ?? "").trim();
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
export const ALL_CLEAR = (why: string) => `maintenance ${why} ended; all clear`;

/**
 * Step 1 of a tick. `lock`/`plans` undefined = that read failed (the windows from it stay as they are). `items` is the
 * Watch feed, oldest first. Returns the new state (to be saved BEFORE the triage cursor can move: a folded alert must be
 * recorded before it is kept out of triage), the list for nextBatch, and how many items are folded now.
 * Pure: never changes its inputs.
 */
export function incidentStep(state: State, lock: LockStatus | undefined, plans: PlanView[] | undefined, items: readonly FeedItem[], mode: IncidentMode, now: number): { state: State; triageItems: any[]; folded: number } {
	const s = updateWindows(state, lock, plans, now);
	if (mode === "off") return { state: s, triageItems: [...items], folded: 0 };
	const r = fold(items, s, now);
	const foldedSet = new Set<FeedItem>();
	for (const list of r.folded.values()) for (const i of list) foldedSet.add(i);
	if (mode !== "on") return { state: r.state, triageItems: [...items], folded: foldedSet.size };
	// "on": the windows that hold a masked alert are marked withheld (see the header: they always get the real check).
	const withheldIds = new Set([...r.folded.entries()].filter(([, l]) => l.length > 0).map(([id]) => id));
	const windows = r.state.windows.map((w) => (withheldIds.has(w.id) && w.withheld !== true ? { ...w, withheld: true as const } : w));
	return { state: { version: 1, windows }, triageItems: items.map((i) => (foldedSet.has(i) ? { ...i, level: MASKED_LEVEL } : i)), folded: foldedSet.size };
}

/** What runRecovery needs from main.ts. */
export type RecoveryDeps = {
	/** True when the ordinary lane may take a new batch now (no open record there, and no urgent pick this tick). */
	laneFree(): boolean;
	/** Submit the batch through the triage seam (main.ts investigateBatch, ordinary lane). Throws when it cannot (the lane
	 *  is busy, the conversation or submission failed): the window then stays due. */
	investigate(batch: FeedItem[], w: Window): Promise<void>;
	log(m: string): void;
};

const withOutcome = (s: State, id: string, o: Outcome): State => ({ version: 1, windows: s.windows.map((w) => (w.id === id ? { ...w, outcome: o } : w)) });
/** A folded alert back as a feed item for the seam (it keys the incident on duty and scope). */
const asItem = (f: FoldedItem): FeedItem => ({ at: f.at, duty: f.duty, level: "alert", text: f.text, ...(f.scope !== undefined ? { scope: f.scope } : {}), ...(f.fp !== undefined ? { fp: f.fp } : {}) });

/**
 * Step 2 of a tick: the recovery checks that are due, oldest window first. At most ONE submission per call (one per
 * tick, as triage's own rule); a second window needing one stays due for the next tick. Returns the new state (save it
 * before posting), the info lines to post to the Watch feed, and whether a batch was submitted (then the tick starts
 * nothing else). `ledger` and `status` are the Ledger document and the Feed's status table (stillWrong reads them).
 */
export async function runRecovery(state: State, mode: IncidentMode, ledger: Parameters<typeof stillWrong>[1], status: Parameters<typeof stillWrong>[2], now: number, deps: RecoveryDeps): Promise<{ state: State; posts: string[]; submitted: boolean }> {
	let s = state;
	const posts: string[] = [];
	let submitted = false;
	for (const w of recoveryDue(state, now)) {
		const eff: IncidentMode = w.withheld === true ? "on" : mode;
		if (eff === "off") { s = markRecovered(withOutcome(s, w.id, { kind: "off", still: 0, at: now, mode }), w.id, now); continue; }
		const still = w.folded.filter((f) => stillWrong(f, ledger, status, w));
		if (eff === "observe") { s = markRecovered(withOutcome(s, w.id, { kind: "observe", still: still.length, at: now, mode }), w.id, now); continue; }
		if (!still.length) {
			s = markRecovered(withOutcome(s, w.id, { kind: "all-clear", still: 0, at: now, mode }), w.id, now);
			posts.push(ALL_CLEAR(w.why));
			continue;
		}
		// The ordinary lane holds one run at a time: busy (or already used this tick) → stay due, retried next tick.
		if (submitted || !deps.laneFree()) continue;
		try { await deps.investigate(still.map(asItem), w); }
		catch (e: any) { deps.log(`incidents: recovery check of ${w.id} deferred: ${String(e?.message ?? e).slice(0, 160)}`); continue; }
		submitted = true;
		deps.log(`incidents: recovery check of ${w.id}: ${still.length} alert(s) still wrong, investigated as one batch`);
		s = markRecovered(withOutcome(s, w.id, { kind: "reinvestigated", still: still.length, at: now, mode }), w.id, now);
	}
	return { state: s, posts, submitted };
}

// ---- views (console block, MCP summary): counts, duties, VM names from scope; never alert text --------------------
const VM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const DUTY_RE = /^[a-z][a-z0-9-]{0,23}$/;
export type WindowView = { id: string; scope: string; why: string; from: string; to: string | null; folded: number; duties: Record<string, number>; mode: IncidentMode; outcome: string };
export type IncidentsView = { mode: IncidentMode; windows: WindowView[]; counts: { open: number; pending: number; checked: number }; error?: string };
const isoOf = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString() : "");

/** The outcome column: open, nothing folded, pending, all clear, re-investigated (n), not checked (off), and the
 *  observe forms ("would have folded (observe)" plus what the check found). */
function outcomeLabel(w: Window, mode: IncidentMode): string {
	const o = w.outcome;
	if (o) {
		if (o.kind === "all-clear") return "all clear";
		if (o.kind === "reinvestigated") return `re-investigated (${o.still})`;
		if (o.kind === "off") return "not checked (off)";
		return `would have folded (observe); ${o.still ? `${o.still} still wrong, would re-investigate` : "would post all clear"}`;
	}
	if (w.to === null && !w.folded.length) return "open";
	if (!w.folded.length) return "nothing folded";
	if (w.withheld !== true && mode === "observe") return `would have folded (observe); check ${w.to === null ? "after the window" : "pending"}`;
	if (w.withheld !== true && mode === "off") return "pending (off)";
	return "pending";
}

/** The console's Incidents block: newest window first, at most `max`. `state` undefined = it could not be read. */
export function incidentsView(state: State | undefined, mode: IncidentMode, now: number, max = 20): IncidentsView {
	void now; // kept for symmetry with the other steps; labels depend only on the state
	if (!state) return { mode, windows: [], counts: { open: 0, pending: 0, checked: 0 }, error: "incidents state unreadable" };
	const ws = [...state.windows].sort((a, b) => b.from - a.from);
	const counts = { open: ws.filter((w) => w.to === null).length, pending: ws.filter((w) => w.to !== null && w.folded.length > 0 && w.recovered === null).length, checked: ws.filter((w) => w.recovered !== null).length };
	return { mode, counts, windows: ws.slice(0, max).map((w) => {
		const duties: Record<string, number> = {};
		for (const f of w.folded) { const d = DUTY_RE.test(f.duty) ? f.duty : "other"; duties[d] = (duties[d] ?? 0) + 1; }
		return { id: w.id.slice(0, 80), scope: w.scope === "host" ? "host" : w.scope.filter((n) => VM_RE.test(n)).join(", "), why: w.why.slice(0, 120),
			from: isoOf(w.from), to: w.to === null ? null : isoOf(w.to), folded: w.folded.length, duties, mode: w.outcome?.mode ?? mode, outcome: outcomeLabel(w, mode) };
	}) };
}

/** agent_watch's summary: the mode, counts and window ids only (no why, no scope, no text). */
export function incidentsSummary(v: IncidentsView): { mode: IncidentMode; open: number; pending: number; checked: number; windows: string[]; error?: string } {
	return { mode: v.mode, ...v.counts, windows: v.windows.map((w) => w.id), ...(v.error ? { error: v.error } : {}) };
}
