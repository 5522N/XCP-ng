// ui-fleet.spec.mjs: TRIAL ONLY. Sample (a): ui-test.mjs's first fleet checks (keys, inspector, search, counters), ported.
// The runner checks these as one chain on one page; here each chain of checks that needs the previous one's state is ONE
// test that starts from its own fresh page, and each original check is an expect.soft with the original's name and condition,
// so a failure still names the original check and the rest of the test still runs. Fixed waits became expect.poll.
import { test, expect } from "./fixtures.mjs";

test.beforeEach(async ({ con }) => { await con.go("#theme=dark&tab=fleet"); });

test("rows: one per VM, multi-homed marked once", async ({ con }) => {
	const names = await con.rowNames();
	expect.soft(names.length === 29 && new Set(names).size === 29, "one row per VM (29 VMs, no duplicates)").toBe(true);
	expect.soft(await con.ev(`document.querySelector('tr.vrow[data-vm="gw-01"] .mh')?.textContent`), "multi-homed VM marked once").toBe("+2");
});

test("keyboard cursor and inspector", async ({ con }) => {
	const { ev, key, inspTitle } = con;
	const names = await con.rowNames();
	await ev(`document.activeElement?.blur(), true`);
	await key("j"); await key("j"); await key("j");
	await expect.poll(() => ev(`document.querySelector("tr.vrow.is-cursor")?.dataset.vm`), { message: "j moves the cursor" }).toBe(names[2]);
	await key("Enter");
	await expect.poll(inspTitle, { message: "Enter opens the inspector on the cursor row" }).toBe(names[2]);
	await key("]"); await expect.poll(inspTitle, { message: "] steps to the next VM" }).toBe(names[3]);
	await key("["); await expect.poll(inspTitle, { message: "[ steps back" }).toBe(names[2]);
	await key("2");
	await expect.poll(() => ev(`document.querySelector("#itab-patch")?.getAttribute("aria-selected")`), { message: "2 shows the patch section" }).toBe("true");
	await key("Escape");
	await expect.poll(inspTitle, { message: "Esc closes the inspector" }).toBe(null);
	await expect.poll(() => ev(`document.activeElement?.dataset?.vm ?? document.activeElement?.tagName`), { message: "focus returns to the table row" }).toBe(names[2]);
});

test("search: / focuses, narrows, Esc clears", async ({ con }) => {
	const { ev, key, page } = con;
	await ev(`document.activeElement?.blur(), true`);
	await key("/");
	await expect.poll(() => ev(`document.activeElement?.id`), { message: "/ focuses the search" }).toBe("fleet-q");
	await page.keyboard.insertText("web");
	await expect.poll(async () => { const n = await con.rowNames(); return n.length === 4 && n.every((x) => x.startsWith("web-")); }, { message: "search narrows the rows" }).toBe(true);
	await key("Escape");
	await expect.poll(async () => (await con.rowNames()).length, { message: "Esc in the search clears it" }).toBe(29);
});

test("security counter: filters, keeps focus, clears", async ({ con }) => {
	const { ev, key } = con;
	await ev(`document.querySelector('.ctr[data-issue="security"]').focus(), true`);
	await key("Enter");
	await expect.poll(async () => { const n = await con.rowNames(); return n.length > 0 && n.length < 29 && (await ev(`document.querySelector('.ctr[data-issue="security"]').getAttribute("aria-pressed")`)) === "true"; }, { message: "security counter filters" }).toBe(true);
	expect.soft(await ev(`document.activeElement?.dataset?.issue`), "the counter keeps keyboard focus after the repaint").toBe("security");
	await key("Enter");
	await expect.poll(async () => (await con.rowNames()).length, { message: "pressing it again clears the filter" }).toBe(29);
});
