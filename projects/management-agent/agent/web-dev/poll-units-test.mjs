// poll-units-test.mjs: DEV ONLY. Unit checks of web/poll.js, the console's one scheduler (Atlas Task 4 fix round 1), in Node with
// a stub document (hidden flag and visibilitychange listeners). The scheduler's own 1 s clock is never relied on: pollTick() runs
// one tick at once, so the checks are deterministic.
//
//   node projects/management-agent/agent/web-dev/poll-units-test.mjs      (exit code = number of failures)

const listeners = [];
globalThis.document = { hidden: false, addEventListener: (t, f) => { if (t === "visibilitychange") listeners.push(f); } };
const { every, pollRuns, pollTick, runNow, WAKE_FLOOR_MS, pollStamp, pollDue } = await import("../web/poll.js");
let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };
const settle = () => new Promise((r) => setTimeout(r, 0));

// Review I1: a job registered again while its run is in flight must run again once that run has ended (it was left busy for ever).
{
	let release; const runs = [];
	const fn = () => { runs.push("a"); return new Promise((r) => { release = r; }); };
	every("t-rereg", 1000, fn);
	pollTick(); // first run starts, stays in flight
	every("t-rereg", 1000, () => { runs.push("b"); }); // re-registered mid-run (as bios-run's own re-read does)
	release(); await settle(); await settle();
	listeners.forEach((f) => f()); // a wake runs every active job that is not busy (its period aside): the stuck flag would stop it
	check("poll: a job re-registered during an in-flight run runs again once that run has ended", runs.join() === "a,b", runs.join());
}
// Re-registering with defer restarts the period (no run at the next tick), and the run count is kept per name.
{
	let n = 0;
	every("t-defer", 60_000, () => { n++; }, { defer: true });
	pollTick();
	check("poll: a deferred job does not run at the next tick", n === 0, String(n));
	check("poll: pollRuns counts by name", (pollRuns()["t-rereg"] ?? 0) === 2, JSON.stringify(pollRuns()));
}
// Hidden: nothing runs; visible again: every active job once.
{
	let n = 0, cond = true;
	every("t-hidden", 1000, () => { n++; }, { when: () => cond, defer: true });
	document.hidden = true; pollTick(); listeners.forEach((f) => f());
	const hiddenRuns = n;
	document.hidden = false; listeners.forEach((f) => f());
	check("poll: no run while hidden, one run on becoming visible", hiddenRuns === 0 && n === 1, `${hiddenRuns} hidden, ${n} after`);
	cond = false; listeners.forEach((f) => f()); await settle();
	check("poll: a job whose condition is false does not run on wake", n === 1, String(n));
}
// Final review C1/ST-5 (ruling FR-C1): a job whose read hangs (the agent never answers) is busy only until that read's opt-in time
// limit ends it, and the next run starts as usual; without a limit the busy flag holds the job for as long as the request hangs.
{
	const C = await import("../web/core.js");
	C.setTransport({ api: () => new Promise(() => {}), stream: () => null }); // a transport that never answers
	let n = 0, m = 0, err = null;
	every("t-hung", 1000, () => { n++; return C.api("/api/view/lock", { timeoutMs: 30 }).catch((e) => { err = e; }); }, { defer: true });
	every("t-hung-nolimit", 1000, () => { m++; return C.api("/api/view/lock").catch(() => {}); }, { defer: true });
	listeners.forEach((f) => f()); // run 1 of each starts and hangs
	await new Promise((r) => setTimeout(r, 80)); // the limited one has timed out by now
	listeners.forEach((f) => f()); // a second wake: only a job that is not busy runs again
	check("poll + api: a hung read with an opt-in time limit ends (ApiError status 0, timeout) and its job runs again",
		n === 2 && err?.status === 0 && err?.timeout === true, `${n} runs · ${err?.message}`);
	check("poll + api: with no time limit (the default) a hung read keeps its job busy", m === 1, `${m} runs`);
	C.setTransport(null);
}
// Final review D7 (ST-4): a REAL return from hidden re-runs only the jobs that last ran WAKE_FLOOR_MS ago or more (an operator
// flicking between tabs every few seconds), while the bare "refresh everything now" event (never hidden between) runs every job.
{
	let n = 0;
	every("t-floor", 60_000, () => { n++; }, { defer: true });
	listeners.forEach((f) => f()); await settle(); // a bare refresh: runs (n = 1)
	document.hidden = true; listeners.forEach((f) => f()); document.hidden = false; listeners.forEach((f) => f()); await settle();
	const afterFlick = n;
	listeners.forEach((f) => f()); await settle(); // a bare refresh again: runs, floor or not
	check("poll (ST-4): a return from hidden within the floor does not re-run a job that has just run; a bare refresh does",
		WAKE_FLOOR_MS >= 10_000 && afterFlick === 1 && n === 2, `${afterFlick} after the flick, ${n} after the refresh`);
}
// Final review D7 (ST-4): runNow goes through the scheduler: never while hidden, never on top of a run in flight, counted.
{
	let n = 0, release = null;
	every("t-now", 60_000, () => { n++; return new Promise((r) => { release = r; }); }, { defer: true });
	document.hidden = true; const hid = runNow("t-now"); document.hidden = false;
	const vis = runNow("t-now"), again = runNow("t-now");
	release(); await settle(); await settle();
	check("poll (ST-4): runNow runs nothing while hidden, runs once when visible, not on top of its run in flight, and is counted",
		!hid && vis && !again && n === 1 && pollRuns()["t-now"] === 1 && runNow("no-such-job") === false, JSON.stringify({ hid, vis, again, n }));
}
// Atlas phase 3 Task 6 fix round 2: pollStamp (a job read on its own outside the scheduler) and pollDue (make a job due now).
{
	const fnOk = typeof pollStamp === "function" && typeof pollDue === "function";
	check("poll (T6): pollStamp and pollDue are exported", fnOk);
	if (fnOk) {
		let s = 0, d = 0, o = 0;
		const sync = async () => { await settle(); await settle(); };
		every("t6-stamp", 60_000, () => { s++; });
		every("t6-due", 60_000, () => { d++; });
		every("t6-other", 60_000, () => { o++; });
		pollTick(); await sync(); // all three run once (registered without defer): each ranAt is now
		const hideShow = async () => { document.hidden = true; listeners.forEach((f) => f()); document.hidden = false; listeners.forEach((f) => f()); await sync(); };
		const st = pollStamp("t6-stamp"), du = pollDue("t6-due");
		await hideShow(); // a REAL wake within the floor: none of the three has a ranAt older than the floor
		const wake = { s, d, o };
		check("poll (T6): after pollStamp and pollDue, a hide and show within the floor runs neither (pollDue leaves ranAt as it was)",
			st === true && du === true && wake.s === 1 && wake.d === 1 && wake.o === 1, JSON.stringify(wake));
		pollTick(); await sync();
		check("poll (T6): pollDue makes only that job due at the next tick; the stamped job and the other job keep their periods",
			d === 2 && s === 1 && o === 1, JSON.stringify({ s, d, o }));
		pollTick(); await sync();
		check("poll (T6): after its due run the job keeps its period again (no run at the following tick)", d === 2, `runs ${d}`);
		listeners.forEach((f) => f()); await sync(); // a bare refresh (no hide between) has no floor: every active job runs
		check("poll (T6): after pollStamp a bare refresh still runs the stamped job (the stamp only sets its times)", s === 2, `runs ${s}`);
		// The stamp is what skips the wake: two jobs that have never run (ranAt far in the past); only the stamped one is skipped.
		let ps = 0, pp = 0;
		every("t6-old-stamped", 60_000, () => { ps++; }, { defer: true });
		every("t6-old-plain", 60_000, () => { pp++; }, { defer: true });
		pollStamp("t6-old-stamped");
		await hideShow();
		check("poll (T6): a real wake within the floor skips a job stamped just now but runs an identical job that has never run",
			ps === 0 && pp === 1, JSON.stringify({ stamped: ps, plain: pp }));
		check("poll (T6): an unknown name does nothing (false)", pollStamp("t6-none") === false && pollDue("t6-none") === false);
	}
}
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
