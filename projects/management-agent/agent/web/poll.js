// poll.js: the console's ONE poll scheduler (Atlas phase 1 Task 4; spec §12, review 001-07: the measured request budget).
//
// Every periodic read of the console is a named job here: every(name, ms, fn, { when }). A single one-second clock (no request
// of its own) runs each job whose period has passed, whose `when` holds (a job that only matters while something is on show)
// and whose previous run has finished (a slow route never stacks reads). Nothing runs while the page is hidden: 0 requests in a
// background tab; the conversation stream is an EventSource, not a job, and stays open.
//
// Becoming visible (a visibilitychange with the page visible) runs every job whose `when` holds ONCE, at once, and restarts its
// period from then, so each source is re-read exactly once and the jobs keep their spacing afterwards. A bare visibilitychange
// event while the page is already visible does the same: the mock-up's tests and simulation use it as "refresh everything now".
// Such a run passes { wake: true } to the job, so a job that otherwise reads only what is due (the scene) can read all of its own.
// Final review D7 (ST-4): a REAL return from hidden (a visibilitychange to visible after one to hidden) has a floor: a job that ran
// less than WAKE_FLOOR_MS ago is not run again by it, so an operator flicking between tabs every few seconds re-reads each source
// at most once per floor instead of at every return. The bare "refresh everything now" event (never hidden in between) has no
// floor. A job's floor counts from its last real run (ranAt), never from a `defer` stamp, so a deferred job still runs on waking.
//
// Budget (idle and visible on Environment, 29 guests; spec §12): see app.js's job list and scene3d.js's; the sum is about 26
// requests a minute, at most 30. Registering a job again under the same name replaces it (its period and run count are kept).
// Plain timers that never ask the server stay plain timers (the approvals' 1 s countdowns, the scene's 1 s clock).
//
// Limits: the clock's resolution is one second, so a job's period is its `ms` rounded up to the next second; a job that throws or
// rejects is counted as run and tried again after its period. `opts.defer` (true) starts the period at registration (also when
// the name is registered again) instead of running the job at the next tick: a source the page has just read on its own.

import { hooks } from "./core.js";

/** name → { name, ms, fn, when, last (ms), busy (a run in flight) } */
const jobs = new Map();
const runs = {};
let clock = 0;
/** (ST-4) The floor of a real wake-up, and whether the page has been hidden since the last wake. */
export const WAKE_FLOOR_MS = 15_000;
let hiddenSince = false;
// The scheduler's own clock is the monotonic performance.now(): a wall-clock change (or the mock-up's shiftClock) never makes
// every job due at once.
const mono = () => performance.now();

/** Is the page hidden (a background tab, a minimised window)? Read fresh: the mock-up's setHidden overrides document.hidden. */
export const pageHidden = () => typeof document !== "undefined" && document.hidden === true;

/** How many times each job has run since the page loaded: { name: count } (the tests' settle check and the evidence). */
export const pollRuns = () => ({ ...runs });
hooks.pollRuns = pollRuns; // (the mock-up's window.__mock.pollRuns reads it through hooks: the shim loads before this module)

/** Run one job now (unless a run is still in flight), stamping its period from now. */
function fire(j, wake) {
	if (j.busy) return;
	j.last = j.ranAt = mono(); j.busy = true;
	runs[j.name] = (runs[j.name] ?? 0) + 1;
	let p;
	try { p = Promise.resolve(j.fn(wake ? { wake: true } : {})); } catch { p = Promise.resolve(); }
	p.catch(() => {}).finally(() => { j.busy = false; });
}
const active = (j) => { try { return !j.when || j.when(); } catch { return false; } };

/** The one-second clock: run every due, active job. Nothing while the page is hidden. */
function tick() {
	if (pageHidden()) { hiddenSince = true; return; }
	const now = mono();
	for (const j of jobs.values()) if (now - j.last >= j.ms && active(j)) fire(j, false);
}

/** One tick now (the unit test's deterministic clock: web-dev/poll-units-test.mjs). */
export const pollTick = () => tick();

/** Visible again (or asked to refresh): every active job once, at once; after a real hidden spell only those past the floor. */
function wake() {
	if (pageHidden()) { hiddenSince = true; return; }
	const real = hiddenSince, now = mono();
	hiddenSince = false;
	for (const j of jobs.values()) if (active(j) && (!real || now - j.ranAt >= WAKE_FLOOR_MS)) fire(j, true);
}

/**
 * Run the job `name` once now, through the scheduler (final review D7, ST-4): counted in pollRuns, never while the page is hidden,
 * never on top of its own run in flight; its period restarts from now. → whether it was started. An unknown name does nothing.
 * @param {string} name
 */
export function runNow(name) {
	const j = jobs.get(name);
	if (!j || pageHidden() || j.busy || !active(j)) return false;
	fire(j, false);
	return true;
}
hooks.runJob = runNow; // (the mock-up's window.__mock.runJob: a check that recovers by the fleet job, as production does, never by an event only checks send)

/**
 * Record that the job `name` has just read on its own, outside the scheduler (Atlas phase 3 Task 6 fix round 1, M4: Layers' direct
 * read on opening, a pair change or a retry): its period restarts from now, and a real wake-up within WAKE_FLOOR_MS does not run it
 * again. Not counted in pollRuns (the scheduler did not run it). An unknown name does nothing. → whether the job exists.
 * @param {string} name
 */
export function pollStamp(name) {
	const j = jobs.get(name);
	if (!j) return false;
	j.last = j.ranAt = mono();
	return true;
}
/**
 * Make the job `name` due at once: the next tick runs it if its `when` holds then (and every tick after, until it runs). Task 6 fix
 * round 1, M1: Layers opened while the scene is not on show reads as soon as it is. Its wake floor is left as it was. → whether the
 * job exists.
 * @param {string} name
 */
export function pollDue(name) {
	const j = jobs.get(name);
	if (!j) return false;
	j.last = -Infinity;
	return true;
}

/**
 * Register a periodic job. `ms` is its period; `fn` may return a promise (the next run waits for it to settle); `opts.when`, if
 * given, must return true for the job to run (checked at each tick); `opts.defer` starts the period now instead of running the
 * job at the next tick (and restarts it when the name is registered again). Registering a name again replaces that job's period,
 * function and condition.
 */
export function every(name, ms, fn, opts = {}) {
	// Fix round 1 (review I1): a name registered again keeps its ONE job object, updated in place. A run in flight clears `busy`
	// on the object it started from; replacing the object would copy busy:true onto a new one that nothing ever clears (the
	// running BIOS card re-registers from inside its own run).
	const fields = { ms: Math.max(1000, Number(ms) || 1000), fn, when: opts.when ?? null };
	const old = jobs.get(name);
	if (old) { Object.assign(old, fields); if (opts.defer) old.last = mono(); }
	else jobs.set(name, { name, ...fields, last: opts.defer ? mono() : -Infinity, ranAt: -Infinity, busy: false });
	if (!clock && typeof setInterval === "function") {
		clock = setInterval(tick, 1000);
		document.addEventListener("visibilitychange", wake);
	}
}
