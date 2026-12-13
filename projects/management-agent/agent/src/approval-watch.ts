// approval-watch.ts: wakes the agent's parked tool calls when the owner decides a plan OUTSIDE the console's relay (roadmap
// 3.2). Until now the console's approve/deny route (ui.ts) signalled the waiting call (vmh000.approval, key "decision") right
// after the broker recorded the decision. A plan approved on the BROKER's own page (http://localhost:8471/approve/<id>) gets
// no such signal, so the call would sleep until its plan expired and the approval would lapse. This watcher closes that gap.
//
// How: every few seconds while any agent plan (key "agent-task-<n>") is pending, and once a minute otherwise, it reads the
// broker's plan list. A plan it saw pending that is now decided (any other status), or an agent plan found already decided
// (approved, denied or expired, within RECENT_MS) that it never saw pending (decided between two scans), wakes its task ONCE
// with the same signal and value the console sends. The signal only wakes the call: writes.ts / sandbox.ts ask the broker
// what was decided and never trust the value, and pi-durable answers a duplicate or a closed task safely.
//
// Exactly one path signals a plan (review M1/M2): the console relay (ui.ts) and this watcher both call claim(id) BEFORE
// harness.signal, and only the caller that gets `true` signals. The signal's result kind (woken, duplicate, closed,
// not_found…) is logged as given.
//
// Pure apart from its injected dependencies (no timers of its own: main.ts calls tick() every POLL_MS); importing it starts
// nothing. Read only towards the broker: it never approves, denies or executes anything.
import { taskIdOfKey } from "./writes.ts";

/** How often main.ts calls tick(); a full read happens on a tick only while a plan waits, or every IDLE_SCAN_MS. */
export const POLL_MS = 5_000;
export const IDLE_SCAN_MS = 60_000;
/** An approved plan found without having been seen pending is woken only if it was decided this recently (a waiting call
 *  sleeps at most until its plan expires; older approvals have long been handled). */
const RECENT_MS = 60 * 60_000;
/** Bound on the remembered plan ids (a long-running agent must not grow without end). */
const MEMORY_MAX = 2000;

export type WatchDeps = {
	/** The broker's GET /v1/plans (all plans, newest first). */
	plans: () => Promise<unknown>;
	/** Wake one task: harness.signal(taskId, Approval, DECISION_KEY, { outcome }). */
	wake: (taskId: number, outcome: "approved" | "denied") => Promise<unknown>;
	log?: (line: string) => void;
	now?: () => number;
};

export function createApprovalWatch(d: WatchDeps) {
	const now = d.now ?? Date.now;
	const pending = new Set<string>();   // agent plans seen pending, not yet woken
	const woken = new Set<string>();     // plans already woken (by this watcher or by the console relay)
	let lastScan = -Infinity;
	const remember = (id: string) => { woken.add(id); if (woken.size > MEMORY_MAX) woken.delete(woken.values().next().value as string); };

	/** Claim the right to signal this plan's task: true for the FIRST caller (the console relay or this watcher), false for
	 *  every later one. Called before harness.signal, so exactly one path signals a plan. */
	function claim(id: string): boolean {
		if (woken.has(id)) return false;
		pending.delete(id); remember(id);
		return true;
	}

	/** One poll. Returns how many tasks it woke (for tests and the log). Never throws. */
	async function tick(): Promise<number> {
		const t = now();
		if (!pending.size && t - lastScan < IDLE_SCAN_MS) return 0;
		let list: unknown;
		try { list = await d.plans(); } catch { return 0; } // the broker away: the next tick tries again
		lastScan = t;
		let n = 0;
		for (const p of Array.isArray(list) ? list : []) {
			if (!p || typeof p !== "object") continue;
			const id = String((p as any).id ?? ""), status = String((p as any).status ?? "");
			const task = taskIdOfKey((p as any).key);
			if (task === undefined || !/^p-[a-z0-9]{6,40}$/.test(id) || woken.has(id)) continue;
			if (status === "pending") { pending.add(id); continue; }
			// When it was decided: the decision's time, else (an expiry has no decision) the plan's final stamp or its expiry.
			const decidedAt = [(p as any).decision?.at, (p as any).final_at, (p as any).lapsed, (p as any).expires].map((x) => Date.parse(String(x ?? ""))).find(Number.isFinite);
			const seen = pending.has(id);
			// Fix round 1 (I1): not seen pending, wake a RECENT decision of any of the three kinds: a quick approval, and a quick
			// denial or an expiry too (the parked call must learn it so it ends now, not at its own timeout).
			const decided = status === "approved" || status === "denied" || status === "expired";
			if (!seen && !(decided && decidedAt !== undefined && t - decidedAt < RECENT_MS)) continue;
			if (!claim(id)) continue;
			const outcome = status === "denied" || status === "expired" ? "denied" : "approved";
			try {
				const res: any = await d.wake(task, outcome); n++;
				d.log?.(`approval watch: plan ${id} ${status} outside the console; task ${task} signal: ${typeof res?.kind === "string" ? res.kind : "sent"}`);
			} catch (e: any) { d.log?.(`approval watch: plan ${id} ${status}; waking task ${task} failed (${String(e?.message ?? e).slice(0, 120)})`); }
		}
		// A pending plan that left the list (pruned) is forgotten: its call ends at its own expiry.
		const listed = new Set((Array.isArray(list) ? list : []).map((p: any) => String(p?.id ?? "")));
		for (const id of [...pending]) if (!listed.has(id)) pending.delete(id);
		return n;
	}
	return { tick, claim, waiting: () => pending.size };
}
