// p4-scale.spec.mjs: scene3d-test.mjs lines 1045-1118: 60 VMs with a focus active (frame time), the label space at Top (fold groups,
// their list, the Esc chain, Tab), and the add-ons in the mock-up (part 1's last check). The trial (t0) carries the two checks at
// 1036-1044 ("60 VMs: a label per VM", "… frame work under 16 ms"); the old chain went on from that page, so the scale test below
// replays its steps (the 60-VM load, the pointer move, the 12-key camera drive) WITHOUT their checks before its own.
//
// Frame-time measurement: exactly the runner's (12 x (key + 250 ms), the key's own 150 ms included) so the loop runs at full rate; the
// 16 ms threshold is unchanged. A frame-time FAIL can come from other processes' CPU load: rerun the test alone before calling it real.
import { test, mockChecks } from "../../lib/s3.mjs";
import { PROBE, p4s3 } from "./p4-helpers.mjs";

test("60 VMs: frame time with a focus active; the label space at Top: fold groups, their list, the Esc chain and Tab", mockChecks(
	"P3 T5: 60 VMs with a focus active (Show connections): frame work under 16 ms",
	"P3 T2: 60 guests at Top: colliding labels fold into counted group buttons (\"+N\" = the number folded)",
	"P3 T2: 60 guests at Top: every guest is shown or folded, none twice",
	"P3 T2 fix 1 (R9-C): 60 guests at Top: no fault guest's label is folded or hidden",
	"P3 T2: the group's list names each folded guest with every state word and age of its label",
	"P3 T4: Esc is one chain, innermost first: an open fold list, then the list; the camera never moves",
	"P3 T2: Tab reaches a fold group's button"), async ({ s3, page, check }) => {
	test.setTimeout(120_000);
	const p = p4s3(s3), { ev, wait } = s3, key = p.key;
	// The old chain's steps up to here (t0 checks them): the 60-VM load, every label placed, the pointer move, the camera drive.
	await s3.go("#theme=dark&tab=environment&focus=1&vms=60");
	await p.until21(async () => (await ev(`document.querySelectorAll("#s3-labels .s3-lbl.vm").length`)) === 60, 15_000, 250);
	await ev(`(() => { const s = document.querySelector("#s3-stage"); s.dispatchEvent(new PointerEvent("pointermove", { bubbles: true })); return true; })()`);
	await ev(`document.querySelector("#s3-stage").focus(), true`);
	for (let i = 0; i < 12; i++) { await key("ArrowLeft"); await wait(250); } // (the runner's camera drive: measured)
	{ // (Atlas phase 3 Task 5) the same with a focus active: Show connections on the first guest (dims most blocks and lanes)
		await ev(`(document.querySelector("#s3-labels .s3-lbl.vm")?.click(), true)`); await wait(500); await key("Escape"); await wait(300);
		await ev(`document.querySelector("#s3-stage").focus(), true`); await key("o"); await wait(500);
		const on = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.focus ?? null)`));
		for (let i = 0; i < 12; i++) { await key("ArrowLeft"); await wait(250); } // (keeps the camera moving so the loop runs at full rate while measuring)
		const sf = await s3.stats();
		console.log(`     [${test.info().project.name}] 60 VMs with Show connections on: ${JSON.stringify(sf)} · focus ${JSON.stringify(on)}`);
		check("P3 T5: 60 VMs with a focus active (Show connections): frame work under 16 ms", on?.active === true && sf && sf.frameMs < 16, `${sf?.frameMs} ms of script per frame, ${sf?.fps} fps`);
		await s3.shot("p3t5-60-vms-connections");
		await key("Escape"); await wait(300);
	}
	// (the runner's "60-vms" screenshot here is the trial's: t0 takes it)
	// Atlas phase 3 Task 2 (R9-D label space): at 60 guests in Top view the label column collides; colliding labels fold into a counted
	// group button ("+N") whose list keeps every state word and age, and which Tab reaches. Every guest is shown or in exactly one group.
	await ev(`(window.__mock.scenePreset?.("top"), true)`); await wait(1500); // (the preset's tween and the label layout after it, settled)
	const fold = JSON.parse(await ev(`JSON.stringify((() => {
		const shown = [...document.querySelectorAll("#s3-labels .s3-lbl.vm:not(.hid)")].map((b) => b.dataset.key);
		const groups = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((g) => !g.hidden).map((g) => ({ text: g.textContent, keys: (g.dataset.keys ?? "").split(" ").filter(Boolean), label: g.getAttribute("aria-label") ?? "", tag: g.tagName }));
		return { shown, groups };
	})())`));
	const inGroups = fold.groups.flatMap((g) => g.keys);
	const all = new Set([...fold.shown, ...inGroups]);
	check("P3 T2: 60 guests at Top: colliding labels fold into counted group buttons (\"+N\" = the number folded)",
		fold.groups.length > 0 && fold.groups.every((g) => g.tag === "BUTTON" && g.text === `+${g.keys.length}`), JSON.stringify(fold.groups.map((g) => [g.text, g.keys.length])));
	check("P3 T2: 60 guests at Top: every guest is shown or folded, none twice", all.size === 60 && inGroups.length + fold.shown.length === 60, JSON.stringify({ shown: fold.shown.length, folded: inGroups.length }));
	{ // (Task 2 fix round 1, R9-C: crowded as it is, no fault guest is folded or hidden)
		const c = await p.labelCensus();
		console.log(`     label census at Top, 60 guests: ${JSON.stringify(c)}`);
		check("P3 T2 fix 1 (R9-C): 60 guests at Top: no fault guest's label is folded or hidden", c.faults > 0 && c.faultsFolded.length === 0 && c.faultsHidden.length === 0, JSON.stringify(c));
	}
	// The list of the first group: one entry per folded guest, each with its name and its state words (the label's own line 2).
	await ev(`(document.querySelector("#s3-stage .s3-fold:not([hidden])")?.click(), true)`); await wait(400);
	const list = JSON.parse(await ev(`JSON.stringify((() => { const l = document.querySelector("#s3-fold-list"); return l && !l.hidden ? [...l.querySelectorAll("button[data-key]")].map((b) => ({ key: b.dataset.key, text: b.textContent })) : null; })())`));
	const want = JSON.parse(await ev(`JSON.stringify(Object.fromEntries([...document.querySelectorAll("#s3-labels .s3-lbl.vm")].map((b) => [b.dataset.key, b.querySelector(".m")?.textContent ?? ""])))`));
	check("P3 T2: the group's list names each folded guest with every state word and age of its label",
		Array.isArray(list) && list.length === fold.groups[0]?.keys.length && list.every((e) => want[e.key] && e.text.includes(want[e.key])), JSON.stringify((list ?? []).slice(0, 3)));
	{ // (Atlas phase 3 Task 4, the lead's Esc ruling) one ordered chain, innermost first: with the list open behind an open fold list, Esc
		// closes the fold list only; the next Esc closes the list; the camera never moves
		await ev(`(document.querySelector("#s3-list-btn")?.click(), document.querySelector("#s3-fold-list button")?.focus(), true)`); await wait(300);
		const st = () => ev(`JSON.stringify({ fold: !document.querySelector("#s3-fold-list")?.hidden, list: document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null, m: window.__mock.sceneStats?.()?.camera?.matrix ?? null })`).then(JSON.parse);
		const e0 = await st(); await key("Escape"); await wait(300); const e1 = await st(); await key("Escape"); await wait(300); const e2 = await st();
		check("P3 T4: Esc is one chain, innermost first: an open fold list, then the list; the camera never moves",
			e0.fold === true && e0.list === true && e1.fold === false && e1.list === true && e2.fold === false && e2.list === false && JSON.stringify(e0.m) === JSON.stringify(e2.m) && Array.isArray(e0.m), JSON.stringify({ e0: { ...e0, m: !!e0.m }, e1: { fold: e1.fold, list: e1.list }, e2: { fold: e2.fold, list: e2.list, same: JSON.stringify(e0.m) === JSON.stringify(e2.m) } }));
		if (e2.list || e2.fold) { await ev(`(document.querySelector("#s3-fold-list") && (document.querySelector("#s3-fold-list").hidden = true), document.querySelector("#s3-list") && !document.querySelector("#s3-list").hidden && document.querySelector("#s3-list-btn")?.click(), true)`); await wait(200); }
	}
	// Tab from the stage reaches a group button (bounded walk; the runner's bare keyDown/keyUp, no wait between).
	await ev(`document.querySelector("#s3-stage").focus(), true`);
	let reached = false;
	for (let i = 0; i < 90 && !reached; i++) { await page.keyboard.press("Tab"); reached = await ev(`!!document.activeElement?.classList?.contains("s3-fold")`); }
	check("P3 T2: Tab reaches a fold group's button", reached);
	await s3.shot("p3t2-60-top");
});

// Atlas phase 3 Task 1 (P3-6): the add-ons in the mock-up. The single file inlines them and loads them through blob: URLs whose "three"
// import is the SAME blob URL __vmhLoadThree imported (one THREE instance); a folder build imports the copied tree. (The runner ran this
// on the 60-VM page; any loaded mock-up page has the loaders, so the default view is loaded here.)
test("mock-up (P3 Task 1): the add-ons load and share the scene's THREE", mockChecks(
	"mock-up (P3 Task 1): the add-ons load and share the scene's THREE (RoomEnvironment through PMREMGenerator.fromScene, composer, bloom pass)"), async ({ s3, check }) => {
	const { ev } = s3;
	await s3.go("#theme=dark&tab=environment&focus=1");
	// (one declared check, recorded once: the runner's catch printed the same name as a FAIL; here the catch records it instead)
	try {
		const mockAddons = JSON.parse(await ev(`(async () => { const dir = ${JSON.stringify("vendor/r185a")};
			const T = globalThis.__vmhLoadThree ? await globalThis.__vmhLoadThree() : await import("./" + dir + "/three.module.min.js");
			const files = ["environments/RoomEnvironment.js", "postprocessing/EffectComposer.js", "postprocessing/RenderPass.js", "postprocessing/UnrealBloomPass.js"];
			const A = Object.assign({}, ...(globalThis.__vmhLoadAddons ? await globalThis.__vmhLoadAddons(files) : await Promise.all(files.map((f) => import("./" + dir + "/addons/" + f)))));
			return JSON.stringify({ how: globalThis.__vmhLoadAddons ? "blob" : "folder", ...${PROBE}(T, A) }); })()`));
		check("mock-up (P3 Task 1): the add-ons load and share the scene's THREE (RoomEnvironment through PMREMGenerator.fromScene, composer, bloom pass)",
			Object.entries(mockAddons).every(([k, v]) => k === "how" || v === true), JSON.stringify(mockAddons));
	} catch (e) { check("mock-up (P3 Task 1): the add-ons load and share the scene's THREE (RoomEnvironment through PMREMGenerator.fromScene, composer, bloom pass)", false, String(e.message).slice(0, 300)); }
});
