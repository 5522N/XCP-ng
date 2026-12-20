// t0-scene3d.spec.mjs: the trial's sample of scene3d-test.mjs part 1 (lines ~118-125, 148-155, 871-879, 1036-1044): the scene
// starts and draws, a label's card and its inspector button, reduced motion and true idle, a 60-VM fleet's frame time.
// Retrofitted to named checks in stage 1. The renderer string and the frame statistics are printed, as the runner did.
import { test, mockChecks } from "../../lib/s3.mjs";

test("the scene starts, labels, text alternative, frames and particles", mockChecks("the scene starts (canvas, no failure message)", "a label per VM and component", "the text alternative describes the scene",
	"the gateway (gw-01) and Xen Orchestra (orch-01) come from the agent's role field (Task 17)", "frames are drawn and particles move"), async ({ s3, check, checkPoll }) => {
	const { ev } = s3;
	await s3.go("#theme=dark&tab=environment&sim=1");
	console.log(`     [${test.info().project.name}] webgl renderer: ${await ev(`document.querySelector("#s3-stage")?.dataset.renderer ?? "none"`)}`);
	check("the scene starts (canvas, no failure message)", (await ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden`)) === true, await ev(`document.querySelector("#s3-msg")?.textContent`));
	check("a label per VM and component", (await ev(`document.querySelectorAll("#s3-labels .s3-lbl.vm").length`)) === 29 && (await ev(`!!document.querySelector('.s3-lbl[data-key="c:host"]')`)) === true);
	check("the text alternative describes the scene", /29 VMs/.test(await ev(`document.querySelector("#s3-summary").textContent`)), (await ev(`document.querySelector("#s3-summary").textContent`)).slice(0, 160));
	check("the gateway (gw-01) and Xen Orchestra (orch-01) come from the agent's role field (Task 17)", /sandbox gateway is gw-01/.test(await ev(`document.querySelector("#s3-summary").textContent`)) && /Xen Orchestra: orch-01/.test(await ev(`document.querySelector("#s3-summary").textContent`)));
	// The runner read the stats 4.5 s after the load; here the check polls until frames and particles show (at most 10 s).
	await checkPoll("frames are drawn and particles move", () => s3.statsOnce(), (st) => !!st && st.fps > 0 && st.particles > 0, { timeout: 10_000, detail: (st) => JSON.stringify(st) });
});

test("a label unfurls its card; the card's button opens the inspector", mockChecks("clicking a label unfurls its card", "the card shows status and figures", "the card's button opens the inspector on that VM"), async ({ s3, check, checkPoll }) => {
	const { ev } = s3;
	await s3.go("#theme=dark&tab=environment&sim=1");
	await s3.shot("dark-normal");
	await ev(`[...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "db-01").click(), true`);
	await checkPoll("clicking a label unfurls its card", s3.cardTitle, "db-01");
	check("the card shows status and figures", /reboot/.test(await ev(`document.querySelector("#s3-card").textContent`)) && /open in inspector/.test(await ev(`document.querySelector("#s3-card").textContent`)));
	await ev(`[...document.querySelectorAll("#s3-card button")].find((b) => /open in inspector/.test(b.textContent)).click(), true`);
	await checkPoll("the card's button opens the inspector on that VM", () => ev(`document.querySelector("#inspector:not([hidden]) #insp-title")?.textContent ?? null`), "db-01");
});

test("reduced motion: no particles; true idle draws no frames", mockChecks("reduced motion: no particles", "true idle: no frames while nothing moves"), async ({ s3, page, check, checkPoll }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await s3.go("#theme=dark&tab=environment&focus=1");
	await checkPoll("reduced motion: no particles", () => s3.statsOnce(), (st) => !!st && st.particles === 0, { detail: (st) => JSON.stringify(st) });
	// A measurement of time passing, so the runner's waits stay: 2.5 s to settle, then no change of the stats over 3 s.
	await s3.wait(2500); const idle1 = await s3.ev(`document.querySelector("#s3-stage").dataset.stats`); await s3.wait(3000);
	check("true idle: no frames while nothing moves", (await s3.ev(`document.querySelector("#s3-stage").dataset.stats`)) === idle1);
	await s3.shot("reduced-motion");
});

test("60 VMs: a label per VM, frame work under 16 ms", mockChecks("60 VMs: a label per VM", "60 VMs: frame work under 16 ms"), async ({ s3, check, checkPoll }) => {
	const { ev } = s3;
	await s3.go("#theme=dark&tab=environment&focus=1&vms=60");
	await checkPoll("60 VMs: a label per VM", () => ev(`document.querySelectorAll("#s3-labels .s3-lbl.vm").length`), 60);
	await ev(`(() => { const s = document.querySelector("#s3-stage"); s.dispatchEvent(new PointerEvent("pointermove", { bubbles: true })); return true; })()`);
	// The measurement stays as the runner's: keep the camera moving for 12 x (key + 250 ms) so the loop runs at full rate.
	await ev(`document.querySelector("#s3-stage").focus(), true`);
	for (let i = 0; i < 12; i++) { await s3.key("ArrowLeft"); await s3.wait(250 + 150); } // (+150: the runner's key() wait)
	const st = await s3.stats();
	console.log(`     [${test.info().project.name}] 60 VMs: ${JSON.stringify(st)}`);
	check("60 VMs: frame work under 16 ms", st && st.frameMs < 16, `${st?.frameMs} ms of script per frame, ${st?.fps} fps`);
	await s3.shot("60-vms");
});
