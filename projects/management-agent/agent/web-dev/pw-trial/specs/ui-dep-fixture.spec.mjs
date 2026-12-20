// ui-dep-fixture.spec.mjs: TRIAL ONLY. Sample (b), pattern 2: every test sets up only the state its own checks need, on its
// own page, so the four tests are independent (any order, any worker) and a failure stays local. The cost is one page load and
// ready wait per test (about a second here), and someone has to name each test's real preconditions.
import { test } from "./fixtures.mjs";
import { tickOpenScroll, refreshChecks, composerCheck, zChecks, inspectorChecks } from "./dep-steps.mjs";

test.beforeEach(async ({ con }) => { await con.go("#theme=dark&tab=fleet"); });
test("fixture: in-place refresh", async ({ con }) => { await tickOpenScroll(con); await refreshChecks(con); });
test("fixture: composer ask about the ticked rows", async ({ con }) => {
	await con.ev(`document.querySelector('tr.vrow[data-vm="web-01"] input').click(), true`); // precondition: web-01 ticked
	await composerCheck(con);
});
test("fixture: Z focus mode", async ({ con }) => { await zChecks(con); });
test("fixture: inspector sections", async ({ con }) => {
	await con.ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); // precondition: the inspector on db-01
	await con.page.waitForFunction(() => document.querySelector("#insp-dock #inspector #insp-title")?.textContent === "db-01");
	await con.ev(`(document.activeElement?.blur(), true)`);
	await inspectorChecks(con);
});
