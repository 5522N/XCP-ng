// t0-dependent.spec.mjs: the ui-test.mjs block whose checks follow one another on one page (lines ~135-211): the in-place
// refresh, the composer's "ask the agent" about the ticked rows, Z focus mode and the inspector sections that fetch. Ported in
// the trial as independent tests: each test sets up only the precondition its checks need (web-01 ticked, db-01 open), on its
// own page, so they run in any order on any worker. (The trial also had a test.describe.serial copy of the same block; it was
// dropped in stage 1 so that every original check is ported exactly once.)
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { expect } from "@playwright/test";

test.beforeEach(async ({ con }) => { await con.go("#theme=dark&tab=fleet"); });

test("in-place refresh with a real change", mockChecks("refresh applies the changed figure", "only the changed row was rebuilt", "tick survives the refresh", "inspector stays open on its VM", "scroll position survives"), async ({ con, check }) => {
	const { ev } = con;
	// Precondition: web-01 ticked, db-01 open in the inspector, the table scrolled to 120.
	await ev(`document.querySelector('tr.vrow[data-vm="web-01"] input').click(), true`);
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`);
	await expect.poll(con.inspTitle).toBe("db-01"); // (the runner's 600 ms settle)
	await ev(`(document.querySelector("#fleet-scroll").scrollTop = 120, true)`);
	// Final review E2, as the runner: every job ran once and no row change for 1.5 s (at most 20 s), then mark the rows.
	await ev(`(() => { window.__e2rows = 0; new MutationObserver((ms) => { if (ms.some((m) => m.type === "childList")) window.__e2rows = Date.now(); }).observe(document.querySelector("#fleet-body"), { childList: true, subtree: true }); return true; })()`);
	await expect.poll(async () => { const { quiet, runs } = JSON.parse(await ev(`JSON.stringify({ quiet: Date.now() - window.__e2rows, runs: window.__mock.pollRuns() })`)); return quiet >= 1500 && Object.keys(runs).length > 0 && Object.values(runs).every((n) => n >= 1); },
		{ timeout: 20_000, intervals: [250] }).toBe(true);
	await ev(`document.querySelectorAll("#fleet-body tr.vrow").forEach((r) => { r.__keep = 1; }), true`);
	const before = await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]').textContent`);
	await ev(`window.__mock.setPending("web-02", 99)`);
	await ev(`document.dispatchEvent(new Event("visibilitychange")), true`);
	await expect.poll(() => ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]')?.textContent ?? ""`), { timeout: 5000 }).toMatch(/^99/);
	await con.wait(300); // measures: a SECOND paint (if any) must have had time to happen before "only the changed row" is read
	const after = await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]').textContent`);
	check("refresh applies the changed figure", after.startsWith("99") && !before.startsWith("99"), `${before} → ${after}`);
	const rebuilt = await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].filter((r) => !r.__keep).map((r) => r.dataset.vm).join(",")`);
	check("only the changed row was rebuilt", rebuilt === "web-02", `rebuilt: ${rebuilt || "none"} · runs ${JSON.stringify(await ev(`window.__mock.pollRuns()`))}`);
	check("tick survives the refresh", (await ev(`document.querySelector('tr.vrow[data-vm="web-01"] input').checked`)) === true);
	check("inspector stays open on its VM", (await con.inspTitle()) === "db-01");
	check("scroll position survives", Math.abs((await ev(`document.querySelector("#fleet-scroll").scrollTop`)) - 120) <= 2);
});

test("composer: ask the agent about the ticked rows", mockChecks("composer: ask about two VMs adds two removable chips and the sent text starts 'About: web-01 (uuid …), web-03 (uuid …)'"), async ({ con, check }) => {
	const { ev, ctxChips } = con;
	await ev(`document.querySelector('tr.vrow[data-vm="web-01"] input').click(), true`); // precondition: web-01 ticked
	await ev(`document.querySelector('tr.vrow[data-vm="web-03"] input').click(), true`);
	const askSel = `[...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent))`;
	await ev(`${askSel}.click(), true`);
	await expect.poll(async () => (await ctxChips()).join()).toBe("web-01,web-03"); // (the runner's 200 ms)
	const chips1 = await ctxChips(), focused = await ev(`document.activeElement?.id`), field1 = await ev(`document.querySelector("#prompt").value`);
	await ev(`[...document.querySelectorAll("#composer-ctx .ctx-chip")].find((c) => c.querySelector(".ctx-name")?.textContent === "web-03")?.querySelector(".ctx-x")?.click(), true`);
	await expect.poll(async () => (await ctxChips()).join()).toBe("web-01"); // (the runner's 100 ms)
	const chips2 = await ctxChips();
	await ev(`${askSel}.click(), true`);
	await expect.poll(async () => (await ctxChips()).join()).toBe("web-01,web-03"); // (the runner's 200 ms)
	const chips3 = await ctxChips();
	const n0 = await ev(`window.__mock.sendLog.length`);
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "why are these behind?"; document.querySelector("#composer").requestSubmit(); return true; })()`);
	await expect.poll(() => ev(`window.__mock.sendLog.length`)).toBe(n0 + 1); // (the runner's 900 ms)
	await expect.poll(async () => (await ctxChips()).length).toBe(0);
	const sent = await ev(`window.__mock.sendLog.at(-1)?.text ?? ""`);
	const uw1 = await ev(`document.querySelector('tr.vrow[data-vm="web-01"]').dataset.uuid`), uw3 = await ev(`document.querySelector('tr.vrow[data-vm="web-03"]').dataset.uuid`);
	check("composer: ask about two VMs adds two removable chips and the sent text starts 'About: web-01 (uuid …), web-03 (uuid …)'",
		chips1.join() === "web-01,web-03" && field1 === "" && focused === "prompt" && (await con.dockMode()) === "agent" && (await con.dockShown()) === "agent" && chips2.join() === "web-01" && chips3.join() === "web-01,web-03"
		&& (await ev(`window.__mock.sendLog.length`)) === n0 + 1 && sent === `About: "web-01" (uuid ${uw1}), "web-03" (uuid ${uw3})\nwhy are these behind?` && (await ctxChips()).length === 0 && (await ev(`document.querySelector("#prompt").value`)) === "",
		JSON.stringify({ chips1, field1, focused, chips2, chips3, sent, after: await ctxChips(), dock: await con.dockMode() }));
});

test("Z toggles focus mode", mockChecks("Z turns focus mode on (the dock is hidden, body.focus-workspace)", "Z turns it off (the dock is shown again)"), async ({ con, checkPoll }) => {
	const { ev, key } = con;
	await key("z");
	await checkPoll("Z turns focus mode on (the dock is hidden, body.focus-workspace)", async () => (await ev(`document.body.classList.contains("focus-workspace")`)) === true && (await con.paneShown("dock")) === false, true);
	await key("z");
	await checkPoll("Z turns it off (the dock is shown again)", async () => (await ev(`document.body.classList.contains("focus-workspace")`)) === false && (await con.paneShown("dock")) === true, true);
});

test("inspector sections that fetch", mockChecks("performance section draws bars", "activity section draws a timeline", "activity: action records and the window are drawn, with the approver and the payload hash",
	"activity: markup in a command or the output stays text (no element, no script ran)", "activity: filtering by the owner's Touch ID keeps only that action", "snapshots section lists snapshots", "a skipped sandbox says why instead of showing ?"), async ({ con, check, checkPoll }) => {
	const { ev, key } = con;
	// Precondition: the inspector open on db-01, focus outside any field.
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`);
	await expect.poll(con.inspTitle).toBe("db-01");
	await ev(`(document.activeElement?.blur(), true)`);
	await key("4");
	await checkPoll("performance section draws bars", () => ev(`document.querySelectorAll("#insp-body .perf-row").length`), (n) => n >= 5);
	await key("6");
	await checkPoll("activity section draws a timeline", () => ev(`document.querySelectorAll("#insp-body .tl-item").length`), (n) => n >= 3);
	await checkPoll("activity: action records and the window are drawn, with the approver and the payload hash", async () => (await ev(`document.querySelectorAll("#insp-body .tl-action").length`)) === 2 && (await ev(`document.querySelectorAll("#insp-body .tl-window").length`)) === 1
		&& /window w-mock01/.test(await ev(`document.querySelector("#insp-body .tl-action").textContent`)) && /payload sha256 (ab){32}/.test(await ev(`document.querySelector("#insp-body").textContent`)), true);
	check("activity: markup in a command or the output stays text (no element, no script ran)",
		(await ev(`!!document.querySelector("#insp-body img, #insp-body b.planted")`)) === false && (await ev(`window.__xss === undefined`)) === true);
	await ev(`(() => { const s = document.querySelector('#insp-body select[aria-label="approved by"]'); s.value = "owner"; s.dispatchEvent(new Event("change")); return true; })()`);
	await checkPoll("activity: filtering by the owner's Touch ID keeps only that action", async () => (await ev(`document.querySelectorAll("#insp-body .tl-item").length`)) === 1 && /set up · owner \(touch id\) · exit 1/.test(await ev(`document.querySelector("#insp-body .tl-item").textContent`)), true);
	await ev(`(() => { const s = document.querySelector('#insp-body select[aria-label="approved by"]'); s.value = "all"; s.dispatchEvent(new Event("change")); return true; })()`);
	await key("5");
	await checkPoll("snapshots section lists snapshots", () => ev(`document.querySelectorAll("#insp-body tbody tr").length`), (n) => n >= 1);
	await ev(`document.querySelector('tr.vrow[data-vm="sbx-alpha-01"]').click(), true`);
	await expect.poll(con.inspTitle).toBe("sbx-alpha-01");
	await key("2");
	await checkPoll("a skipped sandbox says why instead of showing ?", async () => /Not collected: sandbox/.test(await ev(`document.querySelector("#insp-body").textContent`)), true);
	await key("Escape");
});
