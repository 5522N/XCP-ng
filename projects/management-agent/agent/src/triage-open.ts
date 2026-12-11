// triage-open.ts: what the triage loop does with an investigation that is still OPEN (submitted, report not yet posted)
// at the start of a tick (Wave 1.3 task 3b, fix round 1, ruling I1). Pure decision logic with injected readers, so it
// can be tested without a Harness; main.ts triageTick wires it to pi-durable.
//
// Why: every batch now runs in its OWN conversation. Before task 3b a second batch was submitted to the same "triage"
// conversation and pi-durable queued it behind the running one; now two conversations would probably run at the same
// time and share the single model slot, so a slow model could cascade into overlapping, timed-out investigations. The
// rule is therefore: ONE investigation in flight. While the open one has not settled (queued or placed), no new
// conversation is started and new alerts stay pending (the cursor does not move). When it settles, its report is posted
// (with LATE_LINE first when the 15-minute wait had already given up on it) and its SUMMARY becomes the previous verdict
// of its key. An open run older than OPEN_GIVE_UP_MS is given up (one "did not finish" report), so a stuck submission
// cannot stop triage for ever.

/** The open-investigation record kept in the triage state (main.ts TriageState.open). n is the number of alerts. */
export type OpenRecord = { id: number; n: number; key?: string; conv?: string; since?: string; late?: boolean };

/** How long an open run may stay unsettled before triage stops waiting for it and starts new work again. */
export const OPEN_GIVE_UP_MS = 2 * 3600_000;
/** The plain line put first in a report that arrives after the 15-minute wait gave up on it. */
export const LATE_LINE = "LATE REPORT: this investigation ran past the 15-minute wait; what it describes may have changed since.";

export type OpenDeps = {
	/** The submission's stored status ("queued", "placed", "done", "unanswered"), or undefined when it is gone. */
	status(id: number): Promise<string | undefined>;
	/** settle()'s result for a submission that has settled (waits a few seconds at most). */
	finish(id: number): Promise<any>;
	/** Post the report (main.ts postTriageReport); returns its SUMMARY line, if any. */
	post(r: any, id: number, opts: { late: boolean; conv?: string }): Promise<string | undefined>;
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
	catch (e: any) { deps.log(`triage: open investigation (submission ${open.id}) could not be read: ${String(e?.message ?? e).slice(0, 160)}; record cleared`); return { kind: "done" }; }
	if (status === undefined) { deps.log(`triage: open investigation (submission ${open.id}) not found; its report is lost`); return { kind: "done" }; }
	if (status === "queued" || status === "placed") {
		const since = open.since ? Date.parse(open.since) : NaN;
		if (!(Number.isFinite(since) && deps.now() - since > OPEN_GIVE_UP_MS)) return { kind: "busy" };
		deps.log(`triage: open investigation (submission ${open.id}) still running after ${Math.round(OPEN_GIVE_UP_MS / 60_000)} min; no longer waited for`);
		try { await deps.post({ submission_id: open.id, status: "working", reason: "still running after 2 hours; triage no longer waits for it" }, open.id, { late: !!open.late, conv: open.conv }); } catch { /* logged by post */ }
		return { kind: "done" };
	}
	try {
		const r = await deps.finish(open.id);
		const verdict = await deps.post(r, open.id, { late: !!open.late, conv: open.conv });
		return { kind: "done", verdict };
	} catch (e: any) {
		deps.log(`triage: open investigation (submission ${open.id}) could not be finished: ${String(e?.message ?? e).slice(0, 160)}`);
		return { kind: "done" };
	}
}
