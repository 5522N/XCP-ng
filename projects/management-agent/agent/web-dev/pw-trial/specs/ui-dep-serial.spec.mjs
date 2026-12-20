// ui-dep-serial.spec.mjs: TRIAL ONLY. Sample (b), pattern 1: one shared page and test.describe.serial, in the runner's order.
// Cheapest port (the steps keep their order and state), but the block runs in one worker, and one failure skips the rest.
import { test } from "./fixtures.mjs";
import { makeCon } from "./fixtures.mjs";
import { tickOpenScroll, refreshChecks, composerCheck, zChecks, inspectorChecks } from "./dep-steps.mjs";

test.describe.serial("dependent block, serial", () => {
	let con, page;
	test.beforeAll(async ({ browser }) => { page = await browser.newPage(); con = makeCon(page); await con.go("#theme=dark&tab=fleet"); await tickOpenScroll(con); });
	test.afterAll(async () => { await page?.close(); });
	test("serial: in-place refresh", async () => { await refreshChecks(con); });
	test("serial: composer ask about the ticked rows", async () => { await composerCheck(con); });
	test("serial: Z focus mode", async () => { await zChecks(con); });
	test("serial: inspector sections", async () => { await inspectorChecks(con); });
});
