// approval-watch.ts: wakes the agent's parked tool calls when the owner decides a plan OUTSIDE the console's relay (roadmap
// 3.2). Until now the console's approve/deny route (ui.ts) signalled the waiting call (vmh000.approval, key "decision") right
// after the broker recorded the decision. A plan approved on the BROKER's own page (http://localhost:8471/approve/<id>) gets
// no such signal, so the call would sleep until its plan expired and the approval would lapse. This watcher closes that gap.
//
// How: every few seconds while any agent plan (key "agent-task-<n>") is pending, and once a minute otherwise, it reads the
// broker's plan list. A plan it saw pending that is now decided (any other status), or an agent plan found already approved
// that it never saw pending (approved between two scans), wakes its task ONCE with the same signal and value the console
// sends. The signal only wakes the call: writes.ts / sandbox.ts ask the broker what was decided and never trust the value, so
// a wake the console already sent (it calls markWoken) or a wake for a call that has moved on is harmless.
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

	/** The console's relay woke this plan's task itself: do not wake it again. */
	function markWoken(id: string) { pending.delete(id); remember(id); }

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
			const decidedAt = Date.parse(String((p as any).decision?.at ?? ""));
			const seen = pending.has(id);
			// Not seen pending: wake only a recent approval (a denial needs no run, and the call's own expiry ends it).
			if (!seen && !(status === "approved" && Number.isFinite(decidedAt) && t - decidedAt < RECENT_MS)) continue;
			pending.delete(id); remember(id);
			const outcome = status === "denied" || status === "expired" ? "denied" : "approved";
			try { await d.wake(task, outcome); n++; d.log?.(`approval watch: plan ${id} ${status} outside the console; task ${task} woken`); }
			catch (e: any) { d.log?.(`approval watch: plan ${id} ${status}; waking task ${task} failed (${String(e?.message ?? e).slice(0, 120)})`); }
		}
		// A pending plan that left the list (pruned) is forgotten: its call ends at its own expiry.
		const listed = new Set((Array.isArray(list) ? list : []).map((p: any) => String(p?.id ?? "")));
		for (const id of [...pending]) if (!listed.has(id)) pending.delete(id);
		return n;
	}
	return { tick, markWoken, waiting: () => pending.size };
}
