// poll-units-test.mjs: DEV ONLY. Unit checks of web/poll.js, the console's one scheduler (Atlas Task 4 fix round 1), in Node with
// a stub document (hidden flag and visibilitychange listeners). The scheduler's own 1 s clock is never relied on: pollTick() runs
// one tick at once, so the checks are deterministic.
//
//   node projects/management-agent/agent/web-dev/poll-units-test.mjs      (exit code = number of failures)

const listeners = [];
globalThis.document = { hidden: false, addEventListener: (t, f) => { if (t === "visibilitychange") listeners.push(f); } };
const { every, pollRuns, pollTick, runNow, WAKE_FLOOR_MS } = await import("../web/poll.js");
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
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
