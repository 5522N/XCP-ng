// fixtures.mjs: DEV ONLY. The Playwright port's shared test object: named checks, the problems collector, the console helpers
// (`con`) and a per-worker dev server (`served`). Every spec imports `test`, `expect` and `checks` from here, never from
// "@playwright/test" directly, so that every test reports its checks the same way.
//
// NAMED CHECKS (the parity contract; see PORTING.md):
//   test("title", checks("name 1", "name 2", …), async ({ check, checkPoll }) => { … });
//   - checks(...) declares, at collection time, the ORIGINAL check names this test carries (the exact string the old runner's
//     check(...) printed after "PASS "). They become annotations of type "check", which `playwright test --list` shows and
//     tools/parity.mjs compares with the old suites. Declare a name once per time it runs (a check in a loop of two: twice).
//   - check(name, ok, detail?) records one result. ok must be a boolean-ish value; detail is printed after " · " on FAIL and PASS,
//     as the old runner did. It never throws: a failing check is a soft failure (the test goes on and is marked failed).
//   - checkPoll(name, fn, want, { timeout, intervals, detail }) polls fn() until it equals `want` (or, when `want` is a function,
//     until want(value) is true), then records the check. It replaces "fixed wait, then check" in the old runner: the check
//     passes as soon as the state is reached and fails only after `timeout` (default 8 s). Never use it for "keeps"/"stays"
//     checks (a poll can pass before a late repaint undoes the state): settle first, then check() once.
//   - At the end of the test the fixture compares what ran with what was declared, as MULTISETS: a declared name that did not
//     run is recorded as FAIL "… · not reached"; a name that ran but was not declared fails the test ("undeclared check").
//     So `--list` parity cannot be green while a check silently never runs.
//
// THE PROBLEMS COLLECTOR (the old runners' `problems` array): every page of the test's context (a second tab included) reports
//   uncaught exceptions (pageerror), console.error calls and browser log entries of level "error" (CSP reports, failed loads:
//   Playwright's console event carries Log.entryAdded too), the favicon excepted, as the runners did.
//   `problems` is the live array (a check may read problems.length before and after a step, as the old code did).
//   When the test declares the name in PROBLEMS_CHECK (the mock-up's "no exceptions or console errors"), the fixture records it at
//   the end of the test from the whole test's problems. Tests that do not declare it still fail on any problem unless they call
//   problems.expected() (the served CSP self-test plants a violation on purpose).
//
// Dialogs are accepted and recorded in con.dialogs (a fixture carries onerror=alert(1); an open dialog would block every later
// evaluate). Requests are recorded in con.netLog ({ method, url }).
import { test as base, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { makeCon } from "./con.mjs";

export { expect };
const DEV = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The mock-up's whole-run check in ui-test.mjs, recorded per test by the problems fixture when the test declares it. */
export const PROBLEMS_CHECK = "mock-up: no exceptions or console errors";

/** Declare the original check names a test carries (static annotations: `--list` shows them). */
export function checks(...names) {
	for (const n of names) if (typeof n !== "string" || !n) throw new Error(`checks(): every name must be a non-empty string (got ${JSON.stringify(n)})`);
	return { annotation: names.map((description) => ({ type: "check", description })) };
}
/** checks() plus the mock-up problems check, for tests that run on the single-file mock-up. */
export const mockChecks = (...names) => checks(...names, PROBLEMS_CHECK);

/** One line of detail, control characters replaced, at most 400 characters (the runners' detail rule). */
const oneLine = (s) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").slice(0, 400);
const same = (a, b) => Object.is(a, b) || (typeof a === "object" && a !== null && JSON.stringify(a) === JSON.stringify(b));

/**
 * Did Chrome itself refuse this test a WebGL context? Then the failure is named as that, never passed and never retried: probably
 * the machine's, but Chrome also refuses after a page made it drop a context, so a scene that comes back with it is suspect. Only Chrome's own words count: three.js prints "A WebGL context could not be created. Reason:
 * …" from the browser's webglcontextcreationerror event, which the specs that force a WebGL failure (getContext answering null) never raise.
 * @returns {string | null} the reason Chrome gave, or null
 */
export function webglRefused(problems) {
	for (const p of problems) { const m = /A WebGL context could not be created\. Reason:\s*(.*)/.exec(p); if (m) return m[1].trim() || "no reason given"; }
	return null;
}

/** Wire one page into the collector: exceptions, console errors and browser log errors, dialogs and requests. */
function watchPage(page, label, sink) {
	const tag = label ? `${label} ` : "";
	page.on("pageerror", (e) => sink.problems.push(`${tag}exception: ${e?.stack?.split("\n")[0] ?? e?.message ?? e}`.slice(0, 300)));
	// Playwright's console event carries BOTH console.error calls (Runtime.consoleAPICalled) and the browser's log entries of level
	// error (Log.entryAdded: CSP reports, failed loads); the runners skipped log entries about the favicon, and so does this.
	page.on("console", (m) => { if (m.type() === "error" && !/favicon/.test(m.location()?.url ?? "")) sink.problems.push(`${tag}console.error: ${m.text()}`.slice(0, 300)); });
	page.on("dialog", (d) => { sink.dialogs.push(d.message()); d.accept().catch(() => {}); });
	page.on("request", (r) => sink.netLog.push({ method: r.method(), url: r.url() }));
}

/** A free TCP port on the loopback (bound, read and released; the tiny race is retried by the caller). */
export function freePort() {
	return new Promise((resolve, reject) => { const s = createServer(); s.unref(); s.on("error", reject); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}

export const test = base.extend({
	/** The collector: problems, dialogs and requests of every page in the test's context. Auto: it runs for every test. */
	sink: [async ({ context }, use) => {
		const sink = { problems: [], dialogs: [], netLog: [], expectedProblems: false, pages: 0 };
		sink.problems.expected = () => { sink.expectedProblems = true; };
		const seen = new WeakSet();
		const hook = (p) => { if (seen.has(p)) return; seen.add(p); watchPage(p, sink.pages++ ? `tab ${String.fromCharCode(64 + sink.pages)}` : "", sink); };
		context.on("page", hook);
		sink.hook = hook;
		await use(sink);
	}, { auto: true }],
	/** The test's page, already wired into the collector before any navigation. */
	page: async ({ page, sink }, use) => { sink.hook(page); await use(page); },
	/** problems: the live array of the old runners (exceptions, console errors, log errors). */
	problems: async ({ sink }, use) => { await use(sink.problems); },
	/** The recorder behind check() and checkPoll(); reconciles against the declared names at the end of the test. */
	recorder: [async ({ sink }, use, testInfo) => {
		const results = [];
		await use(results);
		const declared = testInfo.annotations.filter((a) => a.type === "check").map((a) => a.description);
		if (declared.includes(PROBLEMS_CHECK)) {
			results.push({ name: PROBLEMS_CHECK, ok: sink.problems.length === 0, detail: sink.problems.join(" | ") });
		} else if (sink.problems.length && !sink.expectedProblems) {
			expect.soft(sink.problems, "the page reported problems (exceptions, console errors or CSP reports)").toEqual([]);
		}
		// (a line of its own, "FAIL [test] … · ENVIRONMENT: …", beside the checks that failed because of it; also when problems were expected)
		const refused = webglRefused(sink.problems);
		if (refused) expect.soft(null, `ENVIRONMENT: Chrome refused a WebGL context (${refused}): probably the machine; run the test again alone, and if it comes back suspect the scene`).toBe("a WebGL context");
		// Multiset reconciliation: what ran against what was declared.
		const left = new Map(); for (const n of declared) left.set(n, (left.get(n) ?? 0) + 1);
		const undeclared = [];
		for (const r of results) { const c = left.get(r.name) ?? 0; if (c > 0) left.set(r.name, c - 1); else undeclared.push(r.name); }
		for (const [n, c] of left) for (let i = 0; i < c; i++) results.push({ name: n, ok: false, detail: "not reached", notReached: true });
		for (const r of results) if (!r.ok) expect.soft(false, `FAIL ${r.name}${r.detail ? ` · ${r.detail}` : ""}`).toBe(true);
		if (undeclared.length) expect.soft(undeclared, "checks ran that the test does not declare with checks(...)").toEqual([]);
		await testInfo.attach("checks", { body: JSON.stringify(results), contentType: "application/json" });
	}, { auto: true }],
	/** check(name, ok, detail): record one original check (never throws). */
	check: async ({ recorder }, use) => {
		await use((name, ok, detail = "") => { recorder.push({ name, ok: !!ok, detail: oneLine(detail) }); return !!ok; });
	},
	/** checkPoll(name, fn, want, opts): poll until reached, then record; on timeout record FAIL with the last value. */
	checkPoll: async ({ recorder }, use) => {
		await use(async (name, fn, want, { timeout = 8_000, intervals = [100, 250, 500], detail } = {}) => {
			const pass = typeof want === "function" ? want : (v) => same(v, want);
			let last, err = null;
			const t0 = Date.now();
			for (let i = 0; ; i++) {
				try { last = await fn(); err = null; if (pass(last)) break; } catch (e) { err = e; }
				if (Date.now() - t0 >= timeout) break;
				await new Promise((r) => setTimeout(r, intervals[Math.min(i, intervals.length - 1)]));
			}
			const ok = !err && pass(last);
			const d = typeof detail === "function" ? await Promise.resolve(detail(last)).catch(() => "") : detail ?? (ok ? "" : err ? `error: ${err.message}` : `last: ${JSON.stringify(last)}`);
			recorder.push({ name, ok, detail: oneLine(d) });
			return ok;
		});
	},
	/** The console helpers (the old runners' go/ev/key/rowNames/…), plus the collector's dialogs and requests. */
	con: async ({ page, sink }, use) => { const con = makeCon(page); con.dialogs = sink.dialogs; con.netLog = sink.netLog; con.problems = sink.problems; await use(con); },
	/**
	 * A dev server (web-dev/serve-dev.mjs: the REAL modules under the production CSP, /api from the fixtures) for THIS worker.
	 * Per worker, not shared: mock-api.js keeps state (sends, transcripts, archive, explanations), so two workers on one server
	 * would see each other's changes. Started on first use, on a free loopback port; `served.url(path)` builds a URL.
	 */
	served: [async ({}, use) => {
		let proc = null, port = 0;
		for (let attempt = 0; attempt < 5 && !proc; attempt++) {
			port = await freePort();
			const p = spawn(process.execPath, [join(DEV, "serve-dev.mjs"), String(port)], { stdio: ["ignore", "pipe", "inherit"] });
			const ok = await new Promise((resolve) => {
				const t = setTimeout(() => resolve(false), 10_000);
				p.stdout.once("data", () => { clearTimeout(t); resolve(true); });
				p.once("exit", () => { clearTimeout(t); resolve(false); });
			});
			if (ok) { proc = p; p.stdout.resume(); } else p.kill();
		}
		if (!proc) throw new Error("serve-dev.mjs did not start on a free port");
		const origin = `http://127.0.0.1:${port}`;
		await use({ origin, port, url: (path = "/") => origin + path });
		proc.kill();
	}, { scope: "worker" }],
});
