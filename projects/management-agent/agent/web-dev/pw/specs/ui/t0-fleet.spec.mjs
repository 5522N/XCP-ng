// t0-fleet.spec.mjs: ui-test.mjs part 1, its first fleet checks (rows, keyboard cursor and inspector, search, the security
// counter): lines ~115-133 of ui-test.mjs (as last changed at 142db0a). Ported in the trial, retrofitted to named checks in stage 1.
// Each chain of checks that needs the previous one's state is ONE test on its own fresh page; each original check keeps its
// exact name and condition; fixed waits after a key became checkPoll.
import { test, mockChecks } from "../../lib/fixtures.mjs";

test.beforeEach(async ({ con }) => { await con.go("#theme=dark&tab=fleet"); });

test("rows: one per VM, multi-homed marked once", mockChecks("one row per VM (29 VMs, no duplicates)", "multi-homed VM marked once"), async ({ con, check }) => {
	const names = await con.rowNames();
	check("one row per VM (29 VMs, no duplicates)", names.length === 29 && new Set(names).size === 29, `${names.length} rows`);
	check("multi-homed VM marked once", (await con.ev(`document.querySelector('tr.vrow[data-vm="gw-01"] .mh')?.textContent`)) === "+2");
});

test("keyboard cursor and inspector", mockChecks("j moves the cursor", "Enter opens the inspector on the cursor row", "] steps to the next VM", "[ steps back", "2 shows the patch section", "Esc closes the inspector", "focus returns to the table row"), async ({ con, checkPoll }) => {
	const { ev, key, inspTitle } = con;
	const names = await con.rowNames();
	await ev(`document.activeElement?.blur(), true`);
	await key("j"); await key("j"); await key("j");
	await checkPoll("j moves the cursor", () => ev(`document.querySelector("tr.vrow.is-cursor")?.dataset.vm`), names[2], { detail: (v) => `cursor ${v}` });
	await key("Enter");
	await checkPoll("Enter opens the inspector on the cursor row", inspTitle, names[2]);
	await key("]"); await checkPoll("] steps to the next VM", inspTitle, names[3]);
	await key("["); await checkPoll("[ steps back", inspTitle, names[2]);
	await key("2");
	await checkPoll("2 shows the patch section", () => ev(`document.querySelector("#itab-patch")?.getAttribute("aria-selected")`), "true");
	await key("Escape");
	await checkPoll("Esc closes the inspector", inspTitle, null);
	await checkPoll("focus returns to the table row", () => ev(`document.activeElement?.dataset?.vm ?? document.activeElement?.tagName`), names[2]);
});

test("search: / focuses, narrows, Esc clears", mockChecks("/ focuses the search", "search narrows the rows", "Esc in the search clears it"), async ({ con, checkPoll }) => {
	const { ev, key } = con;
	await ev(`document.activeElement?.blur(), true`);
	await key("/");
	await checkPoll("/ focuses the search", () => ev(`document.activeElement?.id`), "fleet-q");
	await con.insertText("web");
	await checkPoll("search narrows the rows", con.rowNames, (n) => n.length === 4 && n.every((x) => x.startsWith("web-")), { detail: (n) => n.join(",") });
	await key("Escape");
	await checkPoll("Esc in the search clears it", async () => (await con.rowNames()).length, 29);
});

test("security counter: filters, keeps focus, clears", mockChecks("security counter filters", "the counter keeps keyboard focus after the repaint", "pressing it again clears the filter"), async ({ con, check, checkPoll }) => {
	const { ev, key } = con;
	await ev(`document.querySelector('.ctr[data-issue="security"]').focus(), true`);
	await key("Enter");
	await checkPoll("security counter filters", async () => { const n = await con.rowNames(); return n.length > 0 && n.length < 29 && (await ev(`document.querySelector('.ctr[data-issue="security"]').getAttribute("aria-pressed")`)) === "true"; }, true);
	// A "keeps" check: settled by the poll above (the filter's repaint is done), then read once.
	check("the counter keeps keyboard focus after the repaint", (await ev(`document.activeElement?.dataset?.issue`)) === "security");
	await key("Enter");
	await checkPoll("pressing it again clears the filter", async () => (await con.rowNames()).length, 29);
});
