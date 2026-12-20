// scene3d.spec.mjs: TRIAL ONLY. Sample (c): 12 checks of scene3d-test.mjs part 1 (the scene starts and draws, a label's card
// and its inspector button, reduced motion and true idle, a 60-VM fleet's frame time) and three screenshots, ported. It runs
// under three browser projects (s3-shell, s3-chromium, s3-chrome; see playwright.config.mjs). The renderer string, the frame
// statistics and the screenshot paths are attached to each test as annotations (the list reporter shows the failures only;
// the trial's helper reads them from the JSON reporter or the console lines below).
import { test, expect } from "./fixtures.mjs";
import { join } from "node:path";

let loads = 0;
/** Load the 3D view (the runner's go(): a fresh query string forces a real load), then wait for the first frame's stats. */
async function go3(page, hash) {
	await page.goto(`file://${process.env.PWT_MOCK}?load=${++loads}${hash}`);
	await page.waitForFunction(() => document.querySelector("#s3-stage")?.dataset.stats, null, { timeout: 15_000 });
}
const stats = (page) => page.evaluate(() => JSON.parse(document.querySelector("#s3-stage")?.dataset.stats ?? "null"));
const shotDir = () => process.env.PWT_SHOTS ?? join(test.info().project.outputDir, "shots");
async function shot(page, name) {
	const f = join(shotDir(), `${test.info().project.name}-scene3d-${name}.png`);
	await page.screenshot({ path: f });
	console.log(`     [${test.info().project.name}] screenshot ${f}`);
}

test("the scene starts, labels, text alternative, frames and particles", async ({ page }) => {
	await go3(page, "#theme=dark&tab=environment&sim=1");
	console.log(`     [${test.info().project.name}] webgl renderer: ${await page.evaluate(() => document.querySelector("#s3-stage")?.dataset.renderer ?? "none")}`);
	expect.soft(await page.evaluate(() => !!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden), "the scene starts (canvas, no failure message)").toBe(true);
	expect.soft(await page.evaluate(() => document.querySelectorAll("#s3-labels .s3-lbl.vm").length === 29 && !!document.querySelector('.s3-lbl[data-key="c:host"]')), "a label per VM and component").toBe(true);
	const summary = await page.evaluate(() => document.querySelector("#s3-summary").textContent);
	expect.soft(summary, "the text alternative describes the scene").toMatch(/29 VMs/);
	expect.soft(/sandbox gateway is gw-01/.test(summary) && /Xen Orchestra: orch-01/.test(summary), "the gateway (gw-01) and Xen Orchestra (orch-01) come from the agent's role field (Task 17)").toBe(true);
	// The runner read the stats 4.5 s after the load; here the check polls until frames and particles show (at most 10 s).
	await expect.poll(async () => { const st = await stats(page); return !!st && st.fps > 0 && st.particles > 0; }, { timeout: 10_000, message: "frames are drawn and particles move" }).toBe(true);
});

test("a label unfurls its card; the card's button opens the inspector", async ({ page }) => {
	await go3(page, "#theme=dark&tab=environment&sim=1");
	await shot(page, "dark-normal");
	await page.evaluate(() => [...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "db-01").click());
	await expect.poll(() => page.evaluate(() => document.querySelector("#s3-card:not([hidden]) #s3-card-title")?.textContent ?? null), { message: "clicking a label unfurls its card" }).toBe("db-01");
	const card = await page.evaluate(() => document.querySelector("#s3-card").textContent);
	expect.soft(/reboot/.test(card) && /open in inspector/.test(card), "the card shows status and figures").toBe(true);
	await page.evaluate(() => [...document.querySelectorAll("#s3-card button")].find((b) => /open in inspector/.test(b.textContent)).click());
	await expect.poll(() => page.evaluate(() => document.querySelector("#inspector:not([hidden]) #insp-title")?.textContent ?? null), { message: "the card's button opens the inspector on that VM" }).toBe("db-01");
});

test("reduced motion: no particles; true idle draws no frames", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await go3(page, "#theme=dark&tab=environment&focus=1");
	await expect.poll(async () => (await stats(page))?.particles, { message: "reduced motion: no particles" }).toBe(0);
	// A measurement of time passing, so the runner's waits stay: 2.5 s to settle, then no change of the stats over 3 s.
	await page.waitForTimeout(2500); const idle1 = await page.evaluate(() => document.querySelector("#s3-stage").dataset.stats); await page.waitForTimeout(3000);
	expect.soft(await page.evaluate(() => document.querySelector("#s3-stage").dataset.stats), "true idle: no frames while nothing moves").toBe(idle1);
	await shot(page, "reduced-motion");
});

test("60 VMs: a label per VM, frame work under 16 ms", async ({ page }) => {
	await go3(page, "#theme=dark&tab=environment&focus=1&vms=60");
	await expect.poll(() => page.evaluate(() => document.querySelectorAll("#s3-labels .s3-lbl.vm").length), { message: "60 VMs: a label per VM" }).toBe(60);
	await page.evaluate(() => { document.querySelector("#s3-stage").dispatchEvent(new PointerEvent("pointermove", { bubbles: true })); });
	// The measurement procedure stays as the runner's: keep the camera moving for 12 x (key + 250 ms) so the loop runs at full rate.
	await page.evaluate(() => document.querySelector("#s3-stage").focus());
	for (let i = 0; i < 12; i++) { await page.keyboard.press("ArrowLeft"); await page.waitForTimeout(250 + 150); } // (+150: the runner's key() wait)
	const st = await stats(page);
	console.log(`     [${test.info().project.name}] 60 VMs: ${JSON.stringify(st)}`);
	test.info().annotations.push({ type: "frame", description: JSON.stringify(st) });
	expect.soft(!!st && st.frameMs < 16, `60 VMs: frame work under 16 ms (${st?.frameMs} ms of script per frame, ${st?.fps} fps)`).toBe(true);
	await shot(page, "60-vms");
});
