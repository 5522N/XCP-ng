// incidents.ts: maintenance-aware incidents (roadmap 1.2, Wave 1 Task 4a). While someone works on the host or a VM
// (an operation lock is held, or a broker plan executes), the duties raise alerts that the work itself causes: a VM
// rebooting for a patch "does not answer", a firmware flash takes every guest down. Each such operation is a WINDOW;
// an alert inside a window's scope and time is FOLDED into it (one incident) instead of starting its own triage, and a
// RECOVERY CHECK runs once, 10 minutes after the window ends, on whatever is still wrong.
//
// This module is pure logic plus the state file: every function takes `now`, none starts a timer, none changes its
// inputs (the caller may hand over frozen state). The wiring (reading GET /v1/lock and /v1/plans, the triage
// selection, the console block, AGENT_INCIDENTS=observe|on|off) is main.ts's job (Task 4b). State lives in
// /data/incidents.json, written by the caller through saveState.
//
// Safety rules (constraints.md, "a real fault inside a maintenance window must still be investigated"):
//   - only alerts fold; never hardware critical, the guard, a containment, the self check or triage's own lines;
//   - an alert folds only when its scope is inside the window's scope (a VM window folds only its own VMs' alerts, an
//     alert with no scope folds only into a host window);
//   - when in doubt (an odd lock record, a plan with no target, items out of step) nothing folds: the alert is triaged
//     as before. Folding less is always the safe direction.
//
// How long a window lasts (incon M4): exactly as long as its lock or plan. There is no other end signal, so a
// maintenance lock held by `with-ops-lock.sh --maintenance "..." -- sleep 3h` keeps its window open for the whole 3 hours
// even when the hand work ended after 20 minutes: release the lock (end the sleep) when the work is done. As a backstop a
// HOST window folds new alerts only for HOST_FOLD_MAX_MS after it opened; later alerts are triaged as normal.
import { readFileSync, renameSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import type { FeedItem } from "./duties.ts";
import { printableLine, scrubShapes } from "./scrub.ts";

/** An alert at most this long after a window's end still folds into it (a duty sees the effect a little late). */
export const GRACE_MS = 2 * 60_000;
/** The recovery check runs this long after a window ends. */
export const RECOVERY_DELAY_MS = 10 * 60_000;
/** At most this many alerts are kept per window; any more go to triage (never dropped). */
export const FOLD_CAP = 50;
/** A host-scope window folds NEW alerts only this long after it opened (incon M4): a forgotten `sleep 3h` maintenance
 *  lock, or a stuck plan, must not keep NEW alerts on the host out of triage for longer. Alerts stamped later are
 *  triaged as normal; alerts already folded stay in the window (one alert, one incident) and their recovery check still
 *  waits for the window to END (the lock): the cap bounds folding, not how long a folded alert waits (review m1). VM
 *  windows are not capped: their scope is a few named VMs. */
export const HOST_FOLD_MAX_MS = 4 * 3600_000;
/** Recovered windows are dropped this long after their end (the console can show recent incidents). */
export const KEEP_MS = 7 * 24 * 3600_000;
/** Closed windows with nothing folded are dropped this long after their end (well past GRACE_MS): every executing plan,
 *  policy-approved sandbox commands included, makes one, so keeping them for KEEP_MS would bloat the state. */
export const KEEP_EMPTY_MS = 3600_000;
/** Hard cap on the windows kept (fix round 1, R3): above it the oldest closed windows that need nothing more (recovered,
 *  or nothing folded) go first; an open window or one still waiting for its recovery check is never dropped, so the list
 *  can exceed the cap only by those. */
export const MAX_WINDOWS = 200;
/** Plan statuses during which the plan's work is (or is about to be) under way (broker plans.ts PlanStatus). Every other
 *  status (pending, done, failed, denied, expired, interrupted) is not a window. */
const OPEN_PLAN = new Set(["executing", "approved", "resuming"]);
/** Plan verbs that act on the whole host (broker plans.ts): host scope whatever the plan's resolved VMs say. host_bios (roadmap
 *  2.2): a BIOS cooling experiment is one or two host cycles around a watch. */
export const HOST_VERBS: ReadonlySet<string> = new Set(["host_firmware", "host_maintenance", "host_guests_up", "host_bios"]);
/** Plan verbs whose target is a NEW VM, named in resolved.name (for every other verb resolved.name is not a VM, e.g.
 *  rb_snapshot's snapshot name). */
const NAME_VERBS = new Set(["vm_build", "vm_build_iso", "sandbox_create"]);
/** Duties whose alerts never fold: the guard (containment), the agent's own health, triage's own reports. */
const NEVER_DUTIES = new Set(["guard", "self", "triage"]);

/** GET /v1/lock as the broker answers it (broker.ts lockStatus). */
export type LockStatus = { held?: boolean; stale?: boolean; patch_run?: boolean;
	info?: { holder?: string; op?: string; pid?: number; since?: string; vms?: string[]; kind?: string } };
/** One entry of GET /v1/plans (broker plans.ts view): only the fields this module reads. */
export type PlanView = { id: string; verb: string; status: string; resolved?: Record<string, unknown>; created?: string;
	decision?: { kind?: string; at?: string }; job?: { started?: string; finished?: string; exit?: number };
	/** Quiet hours (broker plans.ts): set on an approved host plan that the broker holds until the next 09:00. */
	held_until?: string;
	/** Host-cycle verbs (broker plans.ts pushSpec): the read offset in the job's log and how many pushes were sent for the
	 *  plan (forwarded PUSH lines and the broker's own); reports.ts brokerPushedPlan reads `sent` (re-review N2). */
	pushes?: { offset?: number; sent?: number } };
/** Final review I5: a plan the broker holds for quiet hours (approved, `held_until` set, no job started yet). Its work has
 *  not begun and may not begin for up to 11 hours, so it opens no window until its job starts: otherwise every foldable
 *  alert of the night (a guest down at 02:00) would fold into it and wait for the recovery check after the 09:00 run.
 *  A held plan whose held_until has passed but whose start the broker is still retrying (lock busy) is still held here. */
export const heldNotStarted = (p: PlanView) => p.status === "approved" && typeof p.held_until === "string" && !p.job?.started;
/** A folded alert, as kept in the window (what 4b's recovery check and console need). */
/** repeat (fix round 1, M1): the feed item was a suppressed repeat of the recurring-alert ledger (ledger.ts triageTakes
 *  would not have taken it), so the recovery check leaves it out too. */
/** on (incon item 8): the item was first recorded while AGENT_INCIDENTS was "on", i.e. it was masked (kept out of triage)
 *  from that tick on. Persisted per item so that "this window withheld an alert" can always be re-derived from the file
 *  (incidents-wire.ts incidentStep), whatever happened to the window's own `withheld` mark. */
export type FoldedItem = { at: string; duty: string; text: string; scope?: string; fp?: string; repeat?: true; on?: true };
/** A plan verb as the broker names it (plans.ts verbs are snake_case words). Fix round 1 (M6): a window's `why` comes
 *  only from such a verb or from a lock's op label, never from a plan's (model-written) summary. */
export const VERB_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** The `why` for a plan: its verb when it has the verb shape, else the fixed word "plan". */
export const planWhy = (verb: unknown) => (typeof verb === "string" && VERB_RE.test(verb) ? verb : "plan");
/** One maintenance window. id: "lock:<since>" for a plain lock, "plan:<id>" for a plan (and for the lock a plan holds:
 *  one window per operation). from/to: epoch ms, to null while open. scope: "host" or the VM names. why: the lock's op or
 *  the plan's verb. recovered: when the recovery check was marked done (null until then). */
export type Window = { id: string; from: number; to: number | null; scope: "host" | string[]; why: string; folded: FoldedItem[]; recovered: number | null;
	/** Task 4b (incidents-wire.ts): set when an alert of this window was kept out of triage (mode "on"); such a window
	 *  always gets the real recovery check, whatever the mode is by then, so a withheld alert is never lost. */
	withheld?: true;
	/** Task 4b: what the recovery check did (or, in observe, would have done), for the console. */
	outcome?: Outcome };
/** kind: "all-clear" (line posted), "reinvestigated" (one batch through the triage seam), "repeats" (incon N1: only
 *  suppressed ledger repeats were still wrong: no all clear and no batch, because the ledger already decided those are not
 *  investigated again), "observe" (recorded only), "off" (not checked). still: folded alerts in the batch (still wrong,
 *  repeats left out). repeats: subjects still wrong that were folded only as repeats (absent = 0). at: epoch ms. mode:
 *  the mode the check ran in. */
export type Outcome = { kind: "all-clear" | "reinvestigated" | "repeats" | "observe" | "off"; still: number; repeats?: number; at: number; mode: "observe" | "on" | "off" };
const OUTCOME_KINDS = new Set(["all-clear", "reinvestigated", "repeats", "observe", "off"]), OUTCOME_MODES = new Set(["observe", "on", "off"]);
const isCount = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
/** A stored outcome of the right shape (a hand-edited file could put anything there, and the console shows it). */
export const validOutcome = (o: any): o is Outcome => !!o && typeof o === "object" && OUTCOME_KINDS.has(o.kind) && OUTCOME_MODES.has(o.mode)
	&& isCount(o.still) && (o.repeats === undefined || isCount(o.repeats)) && Number.isFinite(o.at);
export type State = { version: 1; windows: Window[] };

export function emptyState(): State { return { version: 1, windows: [] }; }

const VM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/; // the broker's own VM-name shape (lockTargets)
const vmName = (n: unknown): n is string => typeof n === "string" && VM_RE.test(n);
/** A one-line, bounded, scrubbed copy of a broker string for the state file and the console (a lock's op is free text
 *  written by whoever took the lock): secret shapes redacted, controls shown as escapes (scrub.ts). */
const line = (v: unknown, n = 120) => printableLine(scrubShapes(String(v ?? ""))).slice(0, n);
const parseTime = (v: unknown): number | undefined => { const t = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : undefined; };
const planIdOf = (holder: unknown) => typeof holder === "string" ? holder.match(/^broker-plan:(p-[a-z0-9]{10,40})$/)?.[1] : undefined;
const copyWindow = (w: Window): Window => ({ ...w, scope: w.scope === "host" ? "host" : [...w.scope], folded: w.folded.map((f) => ({ ...f })) });

/** A plan's scope: host for a host verb, else its target VM(s); [] when it names none (such a window folds nothing). */
function planScope(p: PlanView): "host" | string[] {
	if (HOST_VERBS.has(p.verb)) return "host";
	const r = p.resolved ?? {};
	if (p.verb === "vm_delegate") return Array.isArray(r.vms) ? r.vms.map((v: any) => v?.name).filter(vmName).slice(0, 16) : [];
	const n = NAME_VERBS.has(p.verb) ? r.name : r.vm;
	return vmName(n) ? [n] : [];
}
const union = (a: "host" | string[], b: "host" | string[]): "host" | string[] => a === "host" || b === "host" ? "host" : [...new Set([...a, ...b])];

/** What the latest read shows as open: window id → its candidate (start, scope, why). */
function openNow(lock: LockStatus, plans: PlanView[], now: number): Map<string, { from: number; scope: "host" | string[]; why: string }> {
	const out = new Map<string, { from: number; scope: "host" | string[]; why: string }>();
	const clamp = (t: number | undefined) => (t === undefined || t > now ? now : t);
	const byId = new Map(plans.filter((p) => p && typeof p.id === "string").map((p) => [p.id, p]));
	for (const p of plans) {
		if (!p || typeof p.id !== "string" || !OPEN_PLAN.has(p.status)) continue;
		if (heldNotStarted(p)) continue; // I5: held for quiet hours, its job has not started: no window yet
		// Start: when its job started, else when it was approved, else now. Never `created`: a plan can wait up to 24 h for
		// Touch ID, and a real alert raised in that wait must not fold into work that had not begun.
		out.set(`plan:${p.id}`, { from: clamp(parseTime(p.job?.started) ?? parseTime(p.decision?.at) ?? now), scope: planScope(p), why: planWhy(p.verb) });
	}
	// A lock counts only when held, not stale, with a record whose since parses (broker lockJudge: held is also true for
	// a patch run alone or a bare lock directory, with no record or a stale one; those name no scope, so no window).
	const info = lock?.info;
	const since = parseTime(info?.since);
	if (lock?.held === true && lock.stale !== true && info && since !== undefined) {
		const pid = planIdOf(info.holder);
		const vms = Array.isArray(info.vms) ? info.vms.filter(vmName).slice(0, 16) : [];
		// Maintenance is host scope whatever vms says (a host_firmware lock lists only the guests it shuts down).
		const own: "host" | string[] | undefined = info.kind === "maintenance" ? "host" : vms.length ? vms : undefined;
		if (pid) {
			// The lock a plan holds and the plan itself are one operation: one window "plan:<id>", the union of both scopes.
			const p = byId.get(pid);
			const scope = union(own ?? [], p ? planScope(p) : []);
			const prev = out.get(`plan:${pid}`);
			out.set(`plan:${pid}`, { from: Math.min(prev?.from ?? now, clamp(since)), scope: prev ? union(prev.scope, scope) : scope, why: prev?.why ?? planWhy(p?.verb) });
			// Fix round 1 (M6): a plan's lock carries the plan's SUMMARY as its op (plans.ts), which the model may have written;
			// when the plan itself is not in this read, the window is called "plan" and gets its verb at a later read.
		} else if (own) {
			out.set(`lock:${new Date(since).toISOString()}`, { from: clamp(since), scope: own, why: line(info.op) });
		} // a plain job lock with no vms names no scope: no window (its alerts are triaged as before)
	}
	return out;
}

/** The windows after one read of the lock and the plans. `lock` or `plans` undefined = that read failed: windows from that
 *  source stay as they are (only a successful read without them closes them). A window closes (to = now) at the first
 *  successful read where neither its lock nor its plan is open any more (Review Focus 3: a killed holder or an
 *  interrupted plan closes it at once). An id already closed is never reopened (no second incident, no second recovery
 *  check). Also prunes closed windows that need nothing more after KEEP_MS. */
export function updateWindows(state: State, lock: LockStatus | undefined, plans: PlanView[] | undefined, now: number): State {
	const seen = openNow(lock ?? { held: false }, Array.isArray(plans) ? plans : [], now);
	const windows = state.windows.map(copyWindow);
	for (const w of windows) {
		if (w.to !== null) continue;
		const cur = seen.get(w.id);
		// A plan window first named "plan" (its plan missing from that read) takes the verb once a read shows it (M6).
		if (cur) { w.scope = union(w.scope, cur.scope); if (w.id.startsWith("plan:") && cur.why !== "plan") w.why = cur.why; continue; }
		// Not seen: close it only when the read that would show it succeeded. A plan window can also be kept by its lock,
		// so a plan window needs both reads (its lock may be what kept it open).
		const known = w.id.startsWith("plan:") ? lock !== undefined && plans !== undefined : lock !== undefined;
		if (known) w.to = now;
	}
	for (const [id, c] of seen) if (!windows.some((w) => w.id === id)) windows.push({ id, from: c.from, to: null, scope: c.scope, why: c.why, folded: [], recovered: null });
	windows.sort((a, b) => a.from - b.from || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	// Prune: empty closed windows after KEEP_EMPTY_MS, recovered ones after KEEP_MS. A window awaiting its recovery check
	// is never dropped (its incident would be lost).
	const kept = windows.filter((w) => !(w.to !== null && ((w.folded.length === 0 && now - w.to > KEEP_EMPTY_MS) || (w.recovered !== null && now - w.to > KEEP_MS))));
	return { version: 1, windows: capWindows(kept) };
}
/** MAX_WINDOWS: drop the oldest (by end) closed windows that need nothing more until the list fits; keeps the order. */
function capWindows(ws: Window[]): Window[] {
	if (ws.length <= MAX_WINDOWS) return ws;
	const droppable = ws.filter((w) => w.to !== null && (w.recovered !== null || w.folded.length === 0)).sort((a, b) => (a.to as number) - (b.to as number));
	const drop = new Set(droppable.slice(0, ws.length - MAX_WINDOWS));
	return ws.filter((w) => !drop.has(w));
}

/** Containment in the guard's own wording ("<vm> is CONTAINED (paused by an emergency stop)", "released from
 *  containment"): word-bounded, so "container" or "contains" in an ordinary alert does not count. */
const CONTAINMENT_RE = /\b(contained|containment)\b|emergency stop/i;
/** An alert of the guard duty (containment alerts are written by the guard duty too, duties.ts). Decided by the DUTY
 *  alone, never by text: other duties quote guest text (the log sweep quotes journal lines), and a guest must not be able
 *  to choose the priority lane by writing "contained" (AGENTS.md rule 4). Such an item never folds into a window
 *  (neverFolds, which ALSO refuses to fold any text matching CONTAINMENT_RE, for folding only) and triage investigates it
 *  at once in its own "urgent" lane (triage-open.ts laneOf; owner's decision, task 3b fix rounds 2 and 3). */
export function skipsQueue(item: Pick<FeedItem, "duty">): boolean {
	return !!item && String(item.duty) === "guard";
}

/** True when this feed item must be triaged on its own whatever window is open (Review Focus 4): anything that is not an
 *  alert; the guard, self and triage duties; any text that mentions containment; hardware critical in every form the
 *  hardware duty and the ledger write ("hardware critical <key>: …", "hardware <key> rose to critical: …", and the
 *  ledger's "recurring alert …: <original text>"); and, to be safe, any hardware-duty alert that says "critical". */
export function neverFolds(item: Pick<FeedItem, "duty" | "level" | "text">): boolean {
	if (!item || item.level !== "alert") return true;
	if (NEVER_DUTIES.has(String(item.duty))) return true;
	const t = String(item.text ?? "");
	if (skipsQueue(item)) return true;
	// Containment in the guard's own wording, in ANY duty's text: kept here for folding only (refusing to fold is the safe
	// side), never shared with the triage lane (skipsQueue), where guest text quoted by another duty must not set priority.
	if (CONTAINMENT_RE.test(t)) return true;
	// The hardware monitor's circuit breaker is the monitor's own health, not a side effect of maintenance (review M1).
	if (item.duty === "hardware" && /circuit breaker/i.test(t)) return true;
	if (/hardware critical |hardware \S+ rose to critical/.test(t)) return true;
	if (item.duty === "hardware" && /critical/i.test(t)) return true;
	return false;
}

const inScope = (w: Window, scope: unknown) => w.scope === "host" || (typeof scope === "string" && scope !== "host" && w.scope.includes(scope));
const sameItem = (f: FoldedItem, i: FeedItem) => f.at === i.at && f.duty === i.duty && f.text === i.text;

/** Fold feed items into the windows. Returns the new state (items recorded in their window), `folded` (window id → the
 *  items of THIS call that fold there, including ones already recorded by an earlier call: a rescan after a restart
 *  reports them folded again but stores them once) and `pass` (everything else, in input order: to be triaged).
 *  An item folds into exactly ONE window: the earliest opened that holds it (windows are kept in that order), so one
 *  operation gives one recovery check. A window at FOLD_CAP passes further items. `now` is the time of the call; items
 *  are placed by their own `at`. */
export function fold(items: readonly FeedItem[], state: State, now: number): { state: State; folded: Map<string, FeedItem[]>; pass: FeedItem[] } {
	void now; // kept in the signature: placement is by each item's own time, so the call's clock is not needed today
	const windows = state.windows.map(copyWindow);
	const folded = new Map<string, FeedItem[]>();
	const pass: FeedItem[] = [];
	for (const i of items) {
		const t = parseTime(i?.at);
		if (t === undefined || neverFolds(i)) { pass.push(i); continue; }
		const scope = (i as any).scope;
		// An item recorded earlier stays in THAT window, even if a window with an earlier start has appeared since (a lock
		// first seen late): one alert, one incident, one recovery check (Review Focus 5).
		const w = windows.find((w) => w.folded.some((f) => sameItem(f, i)))
			// A NEW placement never goes into a window whose recovery check has run (fix round 1, I1): after a restart the
			// check can run before the backlog is folded, and an alert stamped in the grace would then be neither triaged
			// nor checked again.
			?? windows.find((w) => w.recovered === null && t >= w.from && (w.to === null || t <= w.to + GRACE_MS) && inScope(w, scope)
				// M4: a host window stops taking NEW alerts HOST_FOLD_MAX_MS after it opened (by the item's own time).
				&& (w.scope !== "host" || t <= w.from + HOST_FOLD_MAX_MS));
		if (!w) { pass.push(i); continue; }
		if (!w.folded.some((f) => sameItem(f, i))) {
			if (w.folded.length >= FOLD_CAP) { pass.push(i); continue; }
			w.folded.push({ at: i.at, duty: String(i.duty), text: String(i.text), ...(typeof scope === "string" ? { scope } : {}), ...(typeof i.fp === "string" ? { fp: i.fp } : {}), ...((i as any).repeat === true ? { repeat: true as const } : {}) });
		}
		folded.set(w.id, [...(folded.get(w.id) ?? []), i]);
	}
	return { state: { version: 1, windows }, folded, pass };
}

/** Windows whose recovery check is due: closed at least RECOVERY_DELAY_MS ago, with folded alerts, not yet recovered.
 *  The caller runs the check and then marks it (markRecovered), so each window is checked exactly once. */
export function recoveryDue(state: State, now: number): Window[] {
	return state.windows.filter((w) => w.to !== null && now - w.to >= RECOVERY_DELAY_MS && w.folded.length > 0 && w.recovered === null).map(copyWindow);
}

/** Record that the window's recovery check ran (at `now`, default the window's due time). Unknown ids change nothing. */
export function markRecovered(state: State, windowId: string, now?: number): State {
	return { version: 1, windows: state.windows.map((w) => {
		if (w.id !== windowId || w.recovered !== null) return copyWindow(w);
		return { ...copyWindow(w), recovered: now ?? (w.to ?? 0) + RECOVERY_DELAY_MS };
	}) };
}

/** R4 (fix round 1): is a folded alert still wrong at its window's recovery check? Yes when it has no fingerprint (the
 *  plain path: nothing tells), when its ledger entry is missing or was not marked fixed AFTER the window opened (the duty
 *  reporting it cleared sets "fixed"; an older fix says nothing about this occurrence), or when its duty's latest status
 *  is not ok. Log-sweep alerts never get a "recovered" event, so they always count as still wrong. `ledger` and `status`
 *  are plain objects (the Ledger document's byId owner and the Watch feed's status table); undefined counts as unknown,
 *  i.e. still wrong. */
export function stillWrong(item: Pick<FoldedItem, "duty" | "fp">, ledger: { byId?: Record<string, { state?: unknown; state_at?: unknown }> } | undefined,
	status: Record<string, { ok?: unknown }> | undefined, window: Pick<Window, "from">): boolean {
	const st = status && Object.hasOwn(status, item.duty) ? status[item.duty] : undefined;
	if (st && st.ok === false) return true;
	if (typeof item.fp !== "string") return true;
	const e = ledger?.byId && Object.hasOwn(ledger.byId, item.fp) ? ledger.byId[item.fp] : undefined;
	const fixedAt = parseTime(e?.state_at);
	return !(e && e.state === "fixed" && fixedAt !== undefined && fixedAt > window.from);
}

/** Which items triage takes: "on" only those that passed; "observe" (the default) and "off" every item, as before
 *  incidents existed (observe still records the folding in the state for the console). Any other value counts as
 *  observe: an unknown setting must never hide an alert. */
export function selectForTriage(mode: "observe" | "on" | "off", items: readonly FeedItem[], res: { pass: FeedItem[] }): FeedItem[] {
	return mode === "on" ? [...res.pass] : [...items];
}

// ---- State file (the caller keeps it at /data/incidents.json) ----

function validWindow(w: any): w is Window {
	return !!w && typeof w === "object" && typeof w.id === "string" && Number.isFinite(w.from) && (w.to === null || Number.isFinite(w.to))
		&& (w.scope === "host" || (Array.isArray(w.scope) && w.scope.every((s: unknown) => typeof s === "string")))
		&& typeof w.why === "string" && (w.recovered === null || Number.isFinite(w.recovered))
		&& Array.isArray(w.folded) && w.folded.every((f: any) => f && typeof f.at === "string" && typeof f.duty === "string" && typeof f.text === "string");
}
/** A folded item's optional fields have the right types (a hand-edited file could put an object in scope, which the
 *  console would then show). */
const goodFolded = (f: any) => (f.scope === undefined || typeof f.scope === "string") && (f.fp === undefined || typeof f.fp === "string") && (f.repeat === undefined || f.repeat === true)
	&& (f.on === undefined || f.on === true);

/** Read the state. A missing file is an empty state (a first start), silently. A file that is not JSON or not a state of
 *  this shape is an empty state with ONE log line (its windows and pending checks are lost; the alerts they held were
 *  folded, not dropped, and the duties still report what is wrong). Any other read error (EIO, EACCES) is thrown, so the
 *  caller can skip a tick and keep the file rather than overwrite it. */
export function loadState(file: string, log: (m: string) => void): State {
	let raw: string;
	try { raw = readFileSync(file, "utf8"); }
	catch (e: any) { if (e?.code === "ENOENT") return emptyState(); throw e; }
	try {
		const s = JSON.parse(raw);
		if (s && typeof s === "object" && s.version === 1 && Array.isArray(s.windows) && s.windows.every(validWindow)) {
			// Folded items with a mistyped scope or fp are dropped (the rest of the state is kept), with one log line.
			let bad = 0;
			const windows = (s.windows as Window[]).map((w) => {
				const folded = w.folded.filter(goodFolded); bad += w.folded.length - folded.length;
				// Task 4b's optional fields: kept only in their exact shapes (a bad one is dropped, the window kept).
				const { withheld, outcome, ...rest } = w as any;
				return { ...rest, folded, ...(withheld === true ? { withheld: true as const } : {}), ...(validOutcome(outcome) ? { outcome: { kind: outcome.kind, still: outcome.still, ...(outcome.repeats ? { repeats: outcome.repeats } : {}), at: outcome.at, mode: outcome.mode } } : {}) };
			});
			if (bad) log(`incidents: state file: ${bad} folded item(s) with a mistyped optional field dropped`);
			return { version: 1, windows };
		}
	} catch {}
	log("incidents: state file is empty or malformed; starting from an empty state (open windows and pending recovery checks are lost)");
	return emptyState();
}

/** Write the state whole: a temporary file beside it (mode 600), then renamed over it, so a crash never leaves half a file. */
export function saveState(file: string, s: State): void {
	const tmp = `${file}.tmp-${process.pid}`;
	try {
		writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
		chmodSync(tmp, 0o600); // the mode above is masked by the umask; this makes it exact
		renameSync(tmp, file);
	} catch (e) { rmSync(tmp, { force: true }); throw e; }
}
