// approval-watch.ts: wakes the agent's parked tool calls when the owner decides a plan OUTSIDE the console's relay (roadmap
// 3.2). The console's deny route (ui.ts) signals the waiting call (vmh000.approval, key "decision") right after the broker
// records the denial. A plan decided on the BROKER's own page (http://localhost:8471/approve/<id>), which since stage 2 is the
// ONLY place a plan is approved, gets no such signal, so the call would sleep until its plan expired and the approval would
// lapse. This watcher closes that gap.
//
// How: every few seconds while any agent plan (key "agent-task-<n>") is pending, and once a minute otherwise, it reads the
// broker's plan list. A plan it saw pending that is now decided (any other status), or an agent plan found already decided
// (approved, denied or expired, within RECENT_MS) that it never saw pending (decided between two scans), wakes its task ONCE
// with the same signal and value the console sends. The signal only wakes the call: writes.ts / sandbox.ts ask the broker
// what was decided and never trust the value, and pi-durable answers a duplicate or a closed task safely.
//
// Exactly one path signals a plan (review M1/M2): the console relay (ui.ts) and this watcher both call claim(id) BEFORE
// harness.signal, and only the caller that gets `true` signals. The signal's result kind (woken, duplicate, closed,
// not_found…) is logged as given. A signal that THROWS (Task 5, controller note 7) releases the claim (release(id)), so the
// next scan tries again instead of the plan being lost; after MAX_TRIES failed tries a plan is left to its own expiry.
//
// Fast start path (Task 5, coordinator's ruling): a plan with NO waiting tool (the console's STOP and RELEASE, sbx and MCP
// plans: `startable`) that it saw pending is started the moment it sees it approved, through the minute loop's own start code
// (`start`, main.ts: ui.ts startHarnessPlan), which takes the once-only claim (createOnce) the minute loop shares: exactly one
// start. A failed start (the claim is released there) is retried on the next ticks, at most MAX_TRIES times, then left to the
// minute loop, which also starts plans the watcher never saw pending (an agent restart). A failed read starts nothing.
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
/** How many times a plan's wake may throw before the watcher gives up on it (its call then ends at the plan's own expiry). */
const MAX_TRIES = 5;
/** The broker's plan id (broker.ts PLAN: p- and 10 to 40 lower-case letters or digits). */
const PLAN_ID = /^p-[a-z0-9]{10,40}$/;

export type WatchDeps = {
	/** The broker's GET /v1/plans (all plans, newest first). */
	plans: () => Promise<unknown>;
	/** Wake one task: harness.signal(taskId, Approval, DECISION_KEY, { outcome }). */
	wake: (taskId: number, outcome: "approved" | "denied") => Promise<unknown>;
	log?: (line: string) => void;
	now?: () => number;
	/** Fast start path: is this plan key one with no waiting tool (ui.ts runsAfterApproval)? */
	startable?: (key: unknown) => boolean;
	/** Fast start path: start an approved plan (ui.ts startHarnessPlan with the shared claim): "started", "waiting" (failed,
	 *  try again) or "skipped". Without it (or `startable`) the watcher starts nothing. */
	start?: (plan: any) => Promise<"started" | "waiting" | "skipped">;
};

/** A once-only claim set shared by the two paths that start plans with no waiting tool (this watcher's `start` and the
 *  agent's minute loop): claim(id) is true for the FIRST caller only; release(id) gives it back after a failed start. Bounded
 *  like the watcher's own memory: past MEMORY_MAX claims the OLDEST is dropped (final review minor: deliberate). A dropped
 *  claim could let the other path claim that plan again and call execute a second time; that is harmless, because the
 *  broker's execute() starts a plan only while it is approved and answers a running or finished one without starting it
 *  again (idempotent), and 2000 claims are far more than the plans one agent run starts. */
export function createOnce() {
	const held = new Set<string>();
	return {
		claim(id: string): boolean { if (held.has(id)) return false; held.add(id); if (held.size > MEMORY_MAX) held.delete(held.values().next().value as string); return true; },
		release(id: string): void { held.delete(id); },
	};
}

export function createApprovalWatch(d: WatchDeps) {
	const now = d.now ?? Date.now;
	const pending = new Set<string>();   // agent plans seen pending, not yet woken
	const woken = new Set<string>();     // plans already woken (by this watcher or by the console relay)
	const failed = new Map<string, number>(); // plans whose wake threw, and how often (cleared on success; bounded like woken)
	const toStart = new Map<string, number>(); // fast start path: startable plans seen pending -> failed start attempts so far
	let lastScan = -Infinity;
	const remember = (id: string) => { woken.add(id); if (woken.size > MEMORY_MAX) woken.delete(woken.values().next().value as string); };

	/** Claim the right to signal this plan's task: true for the FIRST caller (the console relay or this watcher), false for
	 *  every later one. Called before harness.signal, so exactly one path signals a plan. */
	function claim(id: string): boolean {
		if (woken.has(id)) return false;
		pending.delete(id); remember(id);
		return true;
	}
	/** Give a claim back: the claimer's signal threw (Task 5, controller note 7), so the plan was NOT signalled. It becomes
	 *  watched again (as if seen pending), so the next scan signals it whatever its age, at most MAX_TRIES times in all.
	 *  Releasing a plan never claimed is harmless. */
	function release(id: string): void {
		if (!woken.delete(id)) return;
		const n = (failed.get(id) ?? 0) + 1;
		failed.set(id, n);
		if (failed.size > MEMORY_MAX) failed.delete(failed.keys().next().value as string);
		if (n >= MAX_TRIES) { remember(id); d.log?.(`approval watch: plan ${id}: signalling failed ${n} times; giving up (its call ends at the plan's expiry)`); return; }
		pending.add(id);
	}

	/** One poll. Returns how many tasks it woke (for tests and the log). Never throws. */
	async function tick(): Promise<number> {
		const t = now();
		if (!pending.size && !toStart.size && t - lastScan < IDLE_SCAN_MS) return 0;
		let list: unknown;
		try { list = await d.plans(); } catch { return 0; } // the broker away: the next tick tries again
		lastScan = t;
		let n = 0;
		for (const p of Array.isArray(list) ? list : []) {
			if (!p || typeof p !== "object") continue;
			const id = String((p as any).id ?? ""), status = String((p as any).status ?? "");
			// Fast start path: a plan with no waiting tool. Tracked while pending; started once it is approved; forgotten when it
			// is anything else (denied, expired, already executing) or after MAX_TRIES failed starts (the minute loop goes on).
			if (d.start && d.startable?.((p as any).key) && PLAN_ID.test(id)) {
				if (status === "pending") { toStart.set(id, toStart.get(id) ?? 0); continue; }
				if (!toStart.has(id)) continue; // never seen pending: the minute loop's (fallback)
				if (status !== "approved") { toStart.delete(id); continue; }
				let r: string;
				try { r = await d.start(p); } catch { r = "waiting"; }
				if (r !== "waiting") { toStart.delete(id); if (r === "started") d.log?.(`approval watch: plan ${id} approved; started at once`); continue; }
				const n = (toStart.get(id) ?? 0) + 1;
				if (n >= MAX_TRIES) { toStart.delete(id); d.log?.(`approval watch: plan ${id}: start failed ${n} times; left to the minute loop`); }
				else toStart.set(id, n);
				continue;
			}
			const task = taskIdOfKey((p as any).key);
			if (task === undefined || !PLAN_ID.test(id) || woken.has(id)) continue;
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
				const res: any = await d.wake(task, outcome); n++; failed.delete(id);
				d.log?.(`approval watch: plan ${id} ${status} outside the console; task ${task} signal: ${typeof res?.kind === "string" ? res.kind : "sent"}`);
			} catch (e: any) {
				d.log?.(`approval watch: plan ${id} ${status}; waking task ${task} failed (${String(e?.message ?? e).slice(0, 120)}); the next scan tries again`);
				release(id);
			}
		}
		// A pending plan that left the list (pruned) is forgotten: its call ends at its own expiry.
		const listed = new Set((Array.isArray(list) ? list : []).map((p: any) => String(p?.id ?? "")));
		for (const id of [...pending]) if (!listed.has(id)) pending.delete(id);
		for (const id of [...toStart.keys()]) if (!listed.has(id)) toStart.delete(id);
		return n;
	}
	/** Fast start path: a plan with no waiting tool that the caller just proposed (the console's STOP/RELEASE route), tracked
	 *  as if seen pending, so the watcher reads every POLL_MS from now on instead of finding it at its next idle scan. Only
	 *  an id of the broker's shape; what is started is still decided from the broker's list (status and key). */
	function track(id: string): void { if (d.start && PLAN_ID.test(id) && !toStart.has(id)) toStart.set(id, 0); }
	return { tick, claim, release, track, waiting: () => pending.size, starting: () => toStart.size };
}
