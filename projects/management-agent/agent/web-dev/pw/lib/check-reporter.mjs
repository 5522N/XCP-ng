// check-reporter.mjs: DEV ONLY. Prints the run as the old runners did: one line per original check, "PASS <name>" or
// "FAIL <name> · <detail>", so logs stay grep-able the same way (grep '^FAIL', or a check's exact name). The lines come from
// the "checks" attachment the fixtures write at the end of every test (lib/fixtures.mjs); a declared check that never ran
// prints "FAIL <name> · not reached". An error outside any check (an exception in the spec, a timeout, an undeclared check)
// prints one "FAIL [test] <file> › <title> · <first line>" line each. The last line sums it up (failures of tests marked test.fail(), the
// known defects, are counted "as expected"); the exit code is Playwright's
// (non-zero when any test failed).
//
// Output of the tests themselves (console.log in a spec) is passed through as it arrives.
export default class CheckReporter {
	constructor() { this.pass = 0; this.fail = 0; this.testsFailed = 0; this.tests = 0; this.t0 = Date.now(); }
	printsToStdio() { return true; }
	onBegin(config, suite) { this.total = suite.allTests().length; console.log(`running ${this.total} tests with ${config.workers} workers`); }
	onStdOut(chunk) { process.stdout.write(chunk); }
	onStdErr(chunk) { process.stderr.write(chunk); }
	onTestEnd(test, result) {
		this.tests++;
		const att = result.attachments.find((a) => a.name === "checks");
		let checks = [];
		try { if (att?.body) checks = JSON.parse(att.body.toString("utf8")); } catch { /* an unreadable attachment: errors below */ }
		for (const c of checks) {
			if (c.ok) this.pass++; else this.fail++;
			console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` · ${c.detail}` : ""}`);
		}
		const failed = result.status !== "passed" && result.status !== "skipped";
		if (failed) this.testsFailed++;
		// A test marked test.fail() (a known defect: its annotation says which) that failed went as expected: counted apart, so the
		// summary shows "N failed (M as expected)" and an unexpected failure cannot hide among them.
		if (failed && test.expectedStatus === "failed") this.expectedFailed = (this.expectedFailed ?? 0) + 1;
		// Errors that are not one of the check lines above (those carry the "FAIL <name>" message the recorder gave them).
		const other = (result.errors ?? []).filter((e) => !/^(Error: )?FAIL /.test((e.message ?? "").replace(/\u001b\[[0-9;]*m/g, "")));
		if (failed && (other.length || !checks.length)) {
			const where = `${test.location.file.split("/specs/").pop()} › ${test.titlePath().slice(3).join(" › ")}`;
			// (fw2: every one of them, not only the first: a WebGL refusal or an undeclared check stood hidden behind a timeout)
			const lines = (other.length ? other.map((e) => e.message ?? e.value ?? "") : [`status ${result.status}`]).map((m) => String(m).replace(/\u001b\[[0-9;]*m/g, "").split("\n").find((l) => l.trim()) ?? "");
			for (const l of new Set(lines)) console.log(`FAIL [test] ${where} · ${l.slice(0, 300)}${result.status === "timedOut" ? " (timed out)" : ""}`);
		}
	}
	onEnd(result) {
		const s = ((Date.now() - this.t0) / 1000).toFixed(1);
		console.log(`checks: ${this.pass} passed, ${this.fail} failed · tests: ${this.tests - this.testsFailed} passed, ${this.testsFailed} failed${this.expectedFailed ? ` (${this.expectedFailed} as expected: test.fail)` : ""} · ${result.status} in ${s} s`);
	}
}
