// t0-selftest.spec.mjs: the framework's own proof (not a port: its check names start "pw self-test:", which tools/parity.mjs
// leaves out). It shows that (1) the per-worker dev server serves the REAL console under the production CSP, (2) the problems
// collector sees what the old runners saw: a CSP report (a planted inline style attribute, as ui-test.mjs's "the CSP check is
// live"), an uncaught exception, a console.error and a dialog, and (3) a page in a second tab of the same context is
// collected too.
import { test, checks, webglRefused } from "../../lib/fixtures.mjs";
import { expect } from "@playwright/test";
import { uiHelpers } from "../../lib/ui-helpers.mjs";

test("served console under the CSP; the collector reports a planted inline style", checks("pw self-test: the per-worker dev server serves the console (29 fleet rows)", "pw self-test: a clean served load reports no problems", "pw self-test: a planted inline style attribute is reported as a CSP problem"), async ({ con, served, problems, check, checkPoll }) => {
	await con.goUrl(served.url("/"));
	await checkPoll("pw self-test: the per-worker dev server serves the console (29 fleet rows)", async () => (await con.rowNames()).length, 29, { timeout: 15_000 });
	check("pw self-test: a clean served load reports no problems", problems.length === 0, problems.join(" | "));
	problems.expected(); // the planted violation below is on purpose
	await con.ev(`(document.body.setAttribute("style", "outline: 1px solid red"), true)`);
	await checkPoll("pw self-test: a planted inline style attribute is reported as a CSP problem", () => problems.some((x) => /Content Security Policy|style-src/i.test(x)), true, { detail: () => problems.join(" | ").slice(0, 160) });
});

test("the collector sees exceptions, console errors and dialogs, in a second tab too", checks("pw self-test: an uncaught exception is collected", "pw self-test: a console.error is collected", "pw self-test: a dialog is accepted and recorded", "pw self-test: a second tab's exception is collected with its tab label"), async ({ con, context, problems, check, checkPoll }) => {
	await con.go("#theme=dark&tab=fleet");
	problems.expected();
	await con.ev(`(setTimeout(() => { throw new Error("pw-selftest-boom"); }, 0), true)`);
	await checkPoll("pw self-test: an uncaught exception is collected", () => problems.some((x) => /exception: .*pw-selftest-boom/.test(x)), true, { detail: () => problems.join(" | ") });
	await con.ev(`(console.error("pw-selftest-console"), true)`);
	await checkPoll("pw self-test: a console.error is collected", () => problems.some((x) => /console\.error: pw-selftest-console/.test(x)), true, { detail: () => problems.join(" | ") });
	await con.ev(`(alert("pw-selftest-dialog"), true)`);
	check("pw self-test: a dialog is accepted and recorded", con.dialogs.includes("pw-selftest-dialog"), JSON.stringify(con.dialogs));
	const b = await context.newPage();
	await b.goto(`file://${process.env.PW_MOCK}?nav=tabB#theme=dark&tab=fleet`);
	await b.evaluate(() => { setTimeout(() => { throw new Error("pw-selftest-tabB"); }, 0); });
	await checkPoll("pw self-test: a second tab's exception is collected with its tab label", () => problems.some((x) => /^tab B exception: .*pw-selftest-tabB/.test(x)), true, { detail: () => problems.join(" | ") });
	await b.close();
	expect(problems.length).toBeGreaterThanOrEqual(3);
});

test("the shared helpers drive the composer and a second tab", checks("pw self-test: t11page leaves ops on show with an empty composer", "pw self-test: t25tab opens a second tab of the same profile that sees A's stored draft", "pw self-test: keyMod Meta+K opens the palette and viewNow reads the view"), async ({ con, context, check, checkPoll }) => {
	const h = uiHelpers(con, { context });
	await h.t11page();
	const s0 = await h.t11();
	check("pw self-test: t11page leaves ops on show with an empty composer", s0.conv === "ops" && s0.value === "", JSON.stringify(s0));
	await h.t11type("pw-selftest draft");
	await con.wait(600); // measures: the composer saves a draft 300 ms after input
	const b = await h.t25tab();
	await b.go(h.T25_URL);
	await h.t25ops(b);
	await checkPoll("pw self-test: t25tab opens a second tab of the same profile that sees A's stored draft", () => b.ev(`document.querySelector("#prompt").value`), "pw-selftest draft");
	await h.t25end(b);
	await h.blur(); await h.keyMod("k", 4);
	const shown = await con.ev(`!document.querySelector("#palette").hidden`);
	await con.insertText("watch"); await con.wait(200); await con.key("Enter");
	await checkPoll("pw self-test: keyMod Meta+K opens the palette and viewNow reads the view", async () => shown && (await h.viewNow()) === "watch", true);
});

const REFUSED = "pw self-test: a WebGL context refused by Chrome is told apart by its own words, and a forced failure or another error is not";
test("a WebGL context that Chrome refused is an environment failure", checks(REFUSED), async ({ check }) => {
	const T = "console.error: THREE.WebGLRenderer: ", got = [
		webglRefused([`${T}A WebGL context could not be created. Reason:  Web page caused context loss and was blocked`, `${T}THREE.WebGLRenderer: Error creating WebGL context.`]),
		webglRefused([`${T}A WebGL context could not be created. Reason: `]), webglRefused([`${T}THREE.WebGLRenderer: Error creating WebGL context.`, "exception: boom"]), webglRefused([])];
	check(REFUSED, JSON.stringify(got) === JSON.stringify(["Web page caused context loss and was blocked", "no reason given", null, null]), JSON.stringify(got));
});
