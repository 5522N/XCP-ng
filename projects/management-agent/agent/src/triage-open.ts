// triage-open.ts: what the triage loop does with an investigation that is still OPEN (submitted, report not yet posted)
// at the start of a tick (Wave 1.3 task 3b, fix round 1, ruling I1). Pure decision logic with injected readers, so it
// can be tested without a Harness; main.ts triageTick wires it to pi-durable.
//
// Why: every batch now runs in its OWN conversation. Before task 3b a second batch was submitted to the same "triage"
// conversation and pi-durable queued it behind the running one; now two conversations would probably run at the same
// time and share the single model slot, so a slow model could cascade into overlapping, timed-out investigations. The
// rule is therefore: ONE investigation in flight PER LANE. While a lane's open run has not settled (queued or placed), no
// new conversation is started in that lane and its alerts stay pending (the cursor stays before them). When it settles,
// its report is posted (with LATE_LINE first when it came more than TRIAGE_WAIT_MS after submission, or the record says
// late) and its SUMMARY becomes the previous verdict of its key. A run unsettled for OPEN_GIVE_UP_MS (counted from when
// this process first saw it, so time the agent was down does not count) is aborted and reported as not finished.
//
// Lanes (fix round 2, owner's decision; fix round 3: by duty alone): alerts of the guard duty (incidents.ts skipsQueue;
// containment alerts are written by the guard duty too) take the "urgent" lane and are investigated at once even while
// an ordinary run is unsettled; every other alert (backups and hardware critical included) takes the "ordinary" lane.
// Never by text: a log-sweep alert quotes guest journal lines, and guest text must not choose the priority lane. Each lane holds one run at a
// time: a second guard batch waits for the first guard run. At most one new submission per tick, urgent first.

import { triageTakes } from "./ledger.ts";
import { skipsQueue } from "./incidents.ts";
import { RECOVERY_IDS_MAX } from "./incidents-wire.ts";

// cursor: the Watch-feed item the last plan stopped at (E060); lastAt: its time, used when that item is gone.
export type TriageCursor = { at: string; duty: string; text: string };
/** The part of main.ts's TriageState that triagePlan reads and writes. */
export type PlanState = { lastAt: string; seen: Record<string, string>; cursor?: TriageCursor };

/** The open-investigation record kept in the triage state (main.ts TriageState.open / openUrgent). n is the number of
 *  alerts. since: when it was submitted (lateness). watchFrom: the give-up clock (stampOpen): set when this process first
 *  sees the record and PERSISTED in the state file, so it holds for as long as the run is open; a restart re-stamps it,
 *  so a resumed run gets its full OPEN_GIVE_UP_MS from the restart and downtime does not count. late: mark it late. */
export type OpenRecord = { id: number; n: number; key?: string; conv?: string; since?: string; late?: boolean; watchFrom?: string };

/** How long an open run may stay unsettled (since watchFrom) before triage aborts it and starts new work in its lane. */
export const OPEN_GIVE_UP_MS = 45 * 60_000;
/** A report that settles later than this after submission is marked late. */
export const TRIAGE_WAIT_MS = 15 * 60_000;
/** Consecutive failed status reads after which an open record is dropped (one transient store error keeps it, N6). */
export const READ_FAILURES_MAX = 5;
/** The plain line put first in a report that settles more than TRIAGE_WAIT_MS after it was submitted. */
export const LATE_LINE = "LATE REPORT: this investigation ran past the 15-minute wait; what it describes may have changed since.";

export type OpenDeps = {
	/** The submission's stored status ("queued", "placed", "done", "unanswered"), or undefined when it is gone. */
	status(id: number): Promise<string | undefined>;
	/** settle()'s result for a submission that has settled (waits a few seconds at most). */
	finish(id: number): Promise<any>;
	/** Post the report (main.ts postTriageReport); returns its SUMMARY line, if any. */
	post(r: any, id: number, opts: { late: boolean; conv?: string }): Promise<string | undefined>;
	/** Stop the run at give-up (main.ts: pi-durable's public Conversation.abort() on the incident conversation). Returns a
	 *  short phrase for the log and the report ("aborted", "abort timed out", …). Absent: nothing is stopped. */
	abort?(open: OpenRecord): Promise<string>;
	/** Count one more failed status read for this submission and return the count (main.ts keeps it in memory). */
	failedRead?(id: number): number;
	/** A status read succeeded: the failure count starts again (N6: READ_FAILURES_MAX failures IN A ROW drop a record). */
	readOk?(id: number): void;
	log(m: string): void;
	now(): number;
};

/** "busy": leave the record and start nothing new this tick. "done": the record can go; `verdict` is the SUMMARY line to
 *  keep for `open.key` (undefined when there is none). */
export type OpenOutcome = { kind: "busy" } | { kind: "done"; verdict?: string };

/**
 * Decide on the open investigation. Never throws: a failed read clears the record (as E061 always did, so a bad record
 * cannot block triage on every tick), except that a run still known to be unsettled is waited for.
 */
export async function checkOpen(open: OpenRecord, deps: OpenDeps): Promise<OpenOutcome> {
	let status: string | undefined;
	try { status = await deps.status(open.id); }
	catch (e: any) {
		// N6: one failed read keeps the record (the run may still be going); READ_FAILURES_MAX in a row drop it.
		const n = deps.failedRead ? deps.failedRead(open.id) : READ_FAILURES_MAX;
		const why = String(e?.message ?? e).slice(0, 160);
		if (n < READ_FAILURES_MAX) { deps.log(`triage: open investigation (submission ${open.id}) could not be read (${n} of ${READ_FAILURES_MAX}): ${why}; kept`); return { kind: "busy" }; }
		deps.log(`triage: open investigation (submission ${open.id}) could not be read ${n} times: ${why}; record cleared`);
		return { kind: "done" };
	}
	deps.readOk?.(open.id);
	if (status === undefined) { deps.log(`triage: open investigation (submission ${open.id}) not found; its report is lost`); return { kind: "done" }; }
	if (status === "queued" || status === "placed") {
		const from = Date.parse(open.watchFrom ?? open.since ?? "");
		if (!(Number.isFinite(from) && deps.now() - from >= OPEN_GIVE_UP_MS)) return { kind: "busy" };
		let stopped = "not stopped (no abort available)";
		if (deps.abort) { try { stopped = await deps.abort(open); } catch (e: any) { stopped = `abort failed: ${String(e?.message ?? e).slice(0, 80)}`; } }
		// m1 (3b review): the run may have finished while it was being stopped (abort waits until the conversation is idle).
		// Read the status again; if it is done, post the real answer (late) and keep its verdict. A failed re-read or any
		// other status keeps the "did not finish" report below. Only a settled result that is "done" WITH an answer counts:
		// what status an aborted submission is stored with was not checked, so anything less keeps the aborted report.
		let after: string | undefined;
		try { after = await deps.status(open.id); } catch { after = undefined; }
		if (after === "done") {
			try {
				const r = await deps.finish(open.id);
				if (r?.status === "done" && typeof r.answer === "string" && r.answer.trim()) {
					const verdict = await deps.post(r, open.id, { late: true, conv: open.conv });
					deps.log(`triage: open investigation (submission ${open.id}) finished while it was being stopped; its report is posted late`);
					return { kind: "done", verdict };
				}
			} catch (e: any) { deps.log(`triage: open investigation (submission ${open.id}) finished but could not be posted: ${String(e?.message ?? e).slice(0, 120)}`); }
		}
		deps.log(`triage: open investigation (submission ${open.id}) still running after ${OPEN_GIVE_UP_MS / 60_000} min; ${stopped}`);
		try { await deps.post({ submission_id: open.id, status: "working", reason: `still running after ${OPEN_GIVE_UP_MS / 60_000} minutes; ${stopped}` }, open.id, { late: true, conv: open.conv }); } catch { /* logged by post */ }
		return { kind: "done" };
	}
	try {
		const r = await deps.finish(open.id);
		// N3: late by elapsed time as well as by the flag (a restart mid-run no longer hides it).
		const since = Date.parse(open.since ?? "");
		const late = !!open.late || (Number.isFinite(since) && deps.now() - since > TRIAGE_WAIT_MS);
		const verdict = await deps.post(r, open.id, { late, conv: open.conv });
		return { kind: "done", verdict };
	} catch (e: any) {
		deps.log(`triage: open investigation (submission ${open.id}) could not be finished: ${String(e?.message ?? e).slice(0, 160)}`);
		return { kind: "done" };
	}
}

/** An open record from the state file, checked field by field, or undefined when it is not one (its id reaches the
 *  Harness, so only a positive safe integer is kept: the phase 3 rule). Moved here from main.ts parseTriageState in fix
 *  round 3, so the give-up clock's round trip through the file can be tested; watchFrom is now read back. */
export function parseOpen(o: any): OpenRecord | undefined {
	if (!o || !Number.isSafeInteger(o.id) || o.id < 1) return undefined;
	const date = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) ? v.slice(0, 40) : undefined;
	const since = date(o.since), watchFrom = date(o.watchFrom);
	return { id: o.id, n: Number.isSafeInteger(o.n) && o.n >= 0 ? o.n : 0,
		...(typeof o.key === "string" && /^[a-z0-9][a-z0-9-]{0,23}$/.test(o.key) ? { key: o.key } : {}),
		...(typeof o.conv === "string" && /^incident-[a-z0-9-]{1,32}$/.test(o.conv) ? { conv: o.conv } : {}),
		...(since ? { since } : {}), ...(watchFrom ? { watchFrom } : {}), ...(o.late === true ? { late: true } : {}) };
}

/**
 * The give-up clock (I-A, N1, N2). `firstSight`: this process has not seen this record before (main.ts keeps the ids
 * it has seen in memory). Then, or when the record has no clock at all, watchFrom is set to `now`; otherwise the
 * persisted watchFrom is kept. The caller saves the result, so from the second tick on the clock comes from the file.
 * Returns the record and whether it changed (to be saved).
 */
export function stampOpen(open: OpenRecord, firstSight: boolean, now: number): { open: OpenRecord; changed: boolean } {
	if (!firstSight && open.watchFrom && Number.isFinite(Date.parse(open.watchFrom))) return { open, changed: false };
	return { open: { ...open, watchFrom: new Date(now).toISOString() }, changed: true };
}

/**
 * I-B: make a stale `target` harmless before it is written. An open record (either lane) that is on disk and missing from
 * `target` is kept (a second seam call in one tick handed the tick's old state cannot erase the first call's record);
 * `seen` is the union (alerts already taken stay taken); incident counters keep the higher n; `recoveries` (incon M3) is
 * the union. The cursor and lastAt are
 * the target's (they cannot be merged; a caller passing the first call's return value keeps them right).
 */
export function mergeOnDisk<S extends PlanState & LaneState & { incidents?: Record<string, { n: number; at: string; last?: string }>; recoveries?: string[] }>(target: S, disk: S | undefined): S {
	if (!disk) return target;
	const out: S = { ...target, seen: { ...disk.seen, ...target.seen } };
	// Incon M3: the recovery submissions recorded on disk survive a stale target (the union, disk order first, bounded by
	// RECOVERY_IDS_MAX, newest kept).
	if (disk.recoveries?.length) out.recoveries = [...new Set([...disk.recoveries, ...(target.recoveries ?? [])])].slice(-RECOVERY_IDS_MAX);
	for (const f of ["open", "openUrgent"] as const) if (!out[f] && disk[f]) out[f] = disk[f];
	if (disk.incidents) {
		const inc = { ...disk.incidents, ...(target.incidents ?? {}) };
		for (const k of Object.keys(disk.incidents)) if (target.incidents?.[k] && disk.incidents[k].n > target.incidents[k].n) inc[k] = { ...target.incidents[k], n: disk.incidents[k].n };
		out.incidents = inc;
	}
	return out;
}

// ---- the feed selection and the two lanes ---------------------------------------------------------------------------
// Alerts per investigation. More new alerts than this wait for the next investigation (E005): they used to be dropped,
// because only the newest 8 were taken while the cursor moved past all of them.
export const TRIAGE_BATCH = 8;
/** What the next investigation takes from the Watch feed `items` (oldest first), and the state to save once it has
 *  been submitted. Pure: reads nothing, writes nothing. `waiting` counts new alerts left for a later investigation.
 *  `canTake` (fix round 2): an alert it refuses is left waiting like one over TRIAGE_BATCH (its lane is busy), never
 *  marked seen, and the cursor stays before it. Moved here from main.ts unchanged apart from canTake and the cursor rule. */
export function triagePlan<S extends PlanState>(items: any[], st: S, now: number, canTake: (i: any) => boolean = () => true) {
	const seen: Record<string, string> = {};
	for (const [k, at] of Object.entries(st.seen)) if (!(Date.parse(at) < now - 6 * 3600_000)) seen[k] = at;
	// Where to start (E060): just after the feed item the last plan stopped at, found again by its identity. The feed is
	// appended in commit order, but a duty stamps its items BEFORE it awaits its notifications and commits (duties.ts),
	// so stamp order can differ from feed order, and a time cursor skipped an alert that was committed after a later-
	// stamped one. (Since H16 duties stamp inside the commit, so this probably no longer happens: it holds if pi-durable
	// applies commits one at a time, which was not checked. The identity cursor stays either way.) Only when that item has been trimmed
	// from the feed (it keeps 300) does the time cursor decide:
	// ">=", not ">", because all events of one duty run carry the same stamp. Alerts already investigated are
	// recognised by their text in `seen` (as before, the same text is not investigated twice within 6 hours).
	// With no cursor at all (a first start, or a state file written before the cursor existed, whose lastAt is the stamp
	// of the last alert it took) the comparison stays ">", as before: ">=" would take that alert again once its seen
	// entry had expired.
	const c = st.cursor;
	let from = -1;
	// The FIRST match, not the last (REVIEW-1): one duty run can write two identical items (same stamp, duty and text),
	// and when alerts are left waiting the cursor is the last alert taken, so a later identical copy may follow it with
	// waiting alerts in between. Starting after that copy skipped them for good; starting after the first copy only
	// re-scans items whose alerts are already in `seen`. Identical items from different runs cannot occur (new stamp).
	if (c) for (let k = 0; k < items.length; k++) if (items[k]?.at === c.at && items[k]?.duty === c.duty && items[k]?.text === c.text) { from = k; break; }
	const scan = from >= 0 ? items.slice(from + 1) : items.filter((i) => typeof i?.at === "string" && (c ? i.at >= st.lastAt : i.at > st.lastAt));
	// Roadmap 0.5 (ledger.ts triageTakes): an alert the recurring-alert ledger marked as a repeat stays in the feed but is
	// not investigated again (a doubled rate brings its own "rate doubled" alert, which is taken).
	const fresh = scan.filter((i) => typeof i?.at === "string" && triageTakes(i));
	const todo: any[] = [];
	const left: any[] = [];
	for (const i of fresh) {
		if (Object.hasOwn(seen, i.text) || todo.some((t) => t.text === i.text) || left.some((t) => t.text === i.text)) continue;
		(todo.length < TRIAGE_BATCH && canTake(i) ? todo : left).push(i);
	}
	for (const i of todo) seen[i.text] = i.at;
	// The cursor never moves past an alert left waiting: it stops at the item just before the FIRST one left (since fix
	// round 2 a refused alert can come before alerts that are taken, so "the last alert taken" no longer works); the
	// alerts taken after it are found in `seen` next time. With nothing left it moves past everything looked at.
	// lastAt, the fallback, is kept no later than any alert left.
	const firstLeft = left.length ? scan.indexOf(left[0]) : -1;
	const stop = left.length ? (firstLeft > 0 ? scan[firstLeft - 1] : undefined) : scan.at(-1);
	const cursor: TriageCursor | undefined = stop && typeof stop.at === "string" ? { at: stop.at, duty: String(stop.duty), text: String(stop.text) } : st.cursor;
	const lastAt = [cursor?.at ?? st.lastAt, ...left.map((i) => i.at)].sort()[0];
	const next: S = { ...st, lastAt, seen, ...(cursor ? { cursor } : {}) };
	// left (incon N3): the alerts left waiting, so the recovery check can see a never-fold alert that did not fit the batch.
	return { todo, waiting: left.length, left, next, changed: JSON.stringify(next) !== JSON.stringify(st) };
}

/** The two lanes and the state field each one's open record lives in. */
export type Lane = "urgent" | "ordinary";
export type LaneState = { open?: OpenRecord; openUrgent?: OpenRecord };
export const laneField = (l: Lane): "open" | "openUrgent" => (l === "urgent" ? "openUrgent" : "open");
/** The lane an alert takes: urgent for the guard duty's alerts, containment ones included (incidents.ts skipsQueue,
 *  duty alone), ordinary otherwise. */
export const laneOf = (i: any): Lane => (skipsQueue(i) ? "urgent" : "ordinary");

/**
 * The next submission (at most one per tick): the urgent lane first, when it is free and has alerts, then the ordinary
 * lane, when it is free. Each pass takes only its own lane's alerts; the others stay waiting (cursor before them).
 * Returns the lane and its plan, or lane null with the last plan computed (to save when it changed; null when no lane
 * is free, and then nothing is saved).
 */
export function nextBatch<S extends PlanState & LaneState>(items: any[], st: S, now: number) {
	let last: ReturnType<typeof triagePlan<S>> | null = null;
	for (const lane of ["urgent", "ordinary"] as Lane[]) {
		if (st[laneField(lane)]) continue;
		const plan = triagePlan(items, st, now, (i) => laneOf(i) === lane);
		if (plan.todo.length) return { lane: lane as Lane | null, plan };
		last = plan;
	}
	return { lane: null as Lane | null, plan: last };
}
