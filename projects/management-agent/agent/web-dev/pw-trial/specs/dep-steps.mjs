// dep-steps.mjs: TRIAL ONLY. Sample (b): the ui-test.mjs block whose checks depend on earlier steps (the in-place refresh,
// then the composer's "ask the agent" about the ticked rows, Z focus mode, and the inspector sections on the VM the refresh
// left open). Each step is a function over `con` so two spec files can compare the two ways of making them independent:
// ui-dep-serial.spec.mjs (one shared page, test.describe.serial, in the runner's order) and ui-dep-fixture.spec.mjs (each test
// sets up only the state its checks need, on its own page).
import { expect } from "./fixtures.mjs";

/** State used by the refresh checks: web-01 ticked, db-01 open in the inspector, the table scrolled to 120. */
export async function tickOpenScroll(con) {
	const { ev } = con;
	await ev(`document.querySelector('tr.vrow[data-vm="web-01"] input').click(), true`);
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`);
	await expect.poll(con.inspTitle).toBe("db-01"); // (the runner's 600 ms settle)
	await ev(`(document.querySelector("#fleet-scroll").scrollTop = 120, true)`);
}

/** The in-place refresh and its five checks (ui-test.mjs "In-place refresh with a real change"). */
export async function refreshChecks(con) {
	const { ev } = con;
	// E2's settle rule, as the runner: every job ran once and no row change for 1.5 s (at most 20 s), then mark the rows.
	await ev(`(() => { window.__e2rows = 0; new MutationObserver((ms) => { if (ms.some((m) => m.type === "childList")) window.__e2rows = Date.now(); }).observe(document.querySelector("#fleet-body"), { childList: true, subtree: true }); return true; })()`);
	await expect.poll(async () => { const { quiet, runs } = JSON.parse(await ev(`JSON.stringify({ quiet: Date.now() - window.__e2rows, runs: window.__mock.pollRuns() })`)); return quiet >= 1500 && Object.keys(runs).length > 0 && Object.values(runs).every((n) => n >= 1); },
		{ timeout: 20_000, intervals: [250] }).toBe(true);
	await ev(`document.querySelectorAll("#fleet-body tr.vrow").forEach((r) => { r.__keep = 1; }), true`);
	const before = await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]').textContent`);
	await ev(`window.__mock.setPending("web-02", 99)`);
	await ev(`document.dispatchEvent(new Event("visibilitychange")), true`);
	await expect.poll(() => ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]')?.textContent ?? ""`), { timeout: 5000 }).toMatch(/^99/);
	await con.page.waitForTimeout(300); // the runner's settle so that a SECOND paint (if any) would be seen by "only the changed row"
	const after = await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="patch"]').textContent`);
	expect.soft(after.startsWith("99") && !before.startsWith("99"), `refresh applies the changed figure (${before} -> ${after})`).toBe(true);
	expect.soft(await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].filter((r) => !r.__keep).map((r) => r.dataset.vm).join(",")`), "only the changed row was rebuilt").toBe("web-02");
	expect.soft(await ev(`document.querySelector('tr.vrow[data-vm="web-01"] input').checked`), "tick survives the refresh").toBe(true);
	expect.soft(await con.inspTitle(), "inspector stays open on its VM").toBe("db-01");
	expect.soft(Math.abs((await ev(`document.querySelector("#fleet-scroll").scrollTop`)) - 120) <= 2, "scroll position survives").toBe(true);
}

/** "Ask the agent" about the ticked rows (web-01 must already be ticked). */
export async function composerCheck(con) {
	const { ev, ctxChips } = con;
	await ev(`document.querySelector('tr.vrow[data-vm="web-03"] input').click(), true`);
	const askSel = `[...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent))`;
	await ev(`${askSel}.click(), true`);
	await expect.poll(async () => (await ctxChips()).join()).toBe("web-01,web-03"); // (the runner's 200 ms)
	const chips1 = await ctxChips(), focused = await ev(`document.activeElement?.id`), field1 = await ev(`document.querySelector("#prompt").value`);
	await ev(`[...document.querySelectorAll("#composer-ctx .ctx-chip")].find((c) => c.querySelector(".ctx-name")?.textContent === "web-03")?.querySelector(".ctx-x")?.click(), true`);
	await expect.poll(async () => (await ctxChips()).join()).toBe("web-01");
	const chips2 = await ctxChips();
	await ev(`${askSel}.click(), true`);
	await expect.poll(async () => (await ctxChips()).join()).toBe("web-01,web-03");
	const chips3 = await ctxChips();
	const n0 = await ev(`window.__mock.sendLog.length`);
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "why are these behind?"; document.querySelector("#composer").requestSubmit(); return true; })()`);
	await expect.poll(() => ev(`window.__mock.sendLog.length`)).toBe(n0 + 1); // (the runner's 900 ms)
	await expect.poll(async () => (await ctxChips()).length).toBe(0);
	const sent = await ev(`window.__mock.sendLog.at(-1)?.text ?? ""`);
	const uw1 = await ev(`document.querySelector('tr.vrow[data-vm="web-01"]').dataset.uuid`), uw3 = await ev(`document.querySelector('tr.vrow[data-vm="web-03"]').dataset.uuid`);
	const ok = chips1.join() === "web-01,web-03" && field1 === "" && focused === "prompt" && (await con.dockMode()) === "agent" && (await con.dockShown()) === "agent" && chips2.join() === "web-01" && chips3.join() === "web-01,web-03"
		&& (await ev(`window.__mock.sendLog.length`)) === n0 + 1 && sent === `About: "web-01" (uuid ${uw1}), "web-03" (uuid ${uw3})\nwhy are these behind?` && (await ctxChips()).length === 0 && (await ev(`document.querySelector("#prompt").value`)) === "";
	expect.soft(ok, `composer: ask about two VMs adds two removable chips and the sent text starts 'About: ...' ${JSON.stringify({ chips1, field1, focused, chips2, chips3, sent })}`).toBe(true);
	await con.clearComposer(); await ev(`(document.activeElement.blur(), true)`);
}

/** Z toggles focus mode. */
export async function zChecks(con) {
	const { ev, key } = con;
	await key("z");
	await expect.poll(async () => (await ev(`document.body.classList.contains("focus-workspace")`)) === true && (await con.paneShown("dock")) === false, { message: "Z turns focus mode on (the dock is hidden, body.focus-workspace)" }).toBe(true);
	await key("z");
	await expect.poll(async () => (await ev(`document.body.classList.contains("focus-workspace")`)) === false && (await con.paneShown("dock")) === true, { message: "Z turns it off (the dock is shown again)" }).toBe(true);
}

/** Inspector sections that fetch (the inspector must be open on db-01, focus outside any field). */
export async function inspectorChecks(con) {
	const { ev, key } = con;
	await key("4");
	await expect.poll(() => ev(`document.querySelectorAll("#insp-body .perf-row").length`), { message: "performance section draws bars" }).toBeGreaterThanOrEqual(5);
	await key("6");
	await expect.poll(() => ev(`document.querySelectorAll("#insp-body .tl-item").length`), { message: "activity section draws a timeline" }).toBeGreaterThanOrEqual(3);
	await expect.poll(async () => (await ev(`document.querySelectorAll("#insp-body .tl-action").length`)) === 2 && (await ev(`document.querySelectorAll("#insp-body .tl-window").length`)) === 1
		&& /window w-mock01/.test(await ev(`document.querySelector("#insp-body .tl-action").textContent`)) && /payload sha256 (ab){32}/.test(await ev(`document.querySelector("#insp-body").textContent`)),
		{ message: "activity: action records and the window are drawn, with the approver and the payload hash" }).toBe(true);
	expect.soft((await ev(`!!document.querySelector("#insp-body img, #insp-body b.planted")`)) === false && (await ev(`window.__xss === undefined`)) === true, "activity: markup in a command or the output stays text (no element, no script ran)").toBe(true);
	await ev(`(() => { const s = document.querySelector('#insp-body select[aria-label="approved by"]'); s.value = "owner"; s.dispatchEvent(new Event("change")); return true; })()`);
	await expect.poll(async () => (await ev(`document.querySelectorAll("#insp-body .tl-item").length`)) === 1 && /set up · owner \(touch id\) · exit 1/.test(await ev(`document.querySelector("#insp-body .tl-item").textContent`)),
		{ message: "activity: filtering by the owner's Touch ID keeps only that action" }).toBe(true);
	await ev(`(() => { const s = document.querySelector('#insp-body select[aria-label="approved by"]'); s.value = "all"; s.dispatchEvent(new Event("change")); return true; })()`);
	await key("5");
	await expect.poll(() => ev(`document.querySelectorAll("#insp-body tbody tr").length`), { message: "snapshots section lists snapshots" }).toBeGreaterThanOrEqual(1);
	await ev(`document.querySelector('tr.vrow[data-vm="sbx-alpha-01"]').click(), true`);
	await expect.poll(con.inspTitle).toBe("sbx-alpha-01");
	await key("2");
	await expect.poll(() => ev(`document.querySelector("#insp-body").textContent`), { message: "a skipped sandbox says why instead of showing ?" }).toMatch(/Not collected: sandbox/);
	await key("Escape");
}
