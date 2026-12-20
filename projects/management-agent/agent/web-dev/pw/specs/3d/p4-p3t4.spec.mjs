// p4-p3t4.spec.mjs: scene3d-test.mjs lines 631-868, Atlas phase 3 Task 4 (design §14 P3-3, §15; ruling P3-K): presets, the hover
// outline and tooltip, the settling ring, the list, Esc as one chain, labels that never flicker, and the forced WebGL failure.
//
// The presets-to-labels block is ONE test: each step starts from the state the step before left (the selected guest whose ring must
// not play again, the list the Esc chain closes, the labels-off state), as the old chain did. The WebGL failure starts from its own
// loads, so it is a test of its own. Every in-page sampler (requestAnimationFrame loops on the page's own clock) is the runner's own,
// and the waits around them MEASURE (a tween's 620 ms, the ring's 750 ms, "no frame drawn" windows), so they stay; the runner's 150 ms
// after a key and its CDP mouse events are kept by p4s3. Reduced motion: page.emulateMedia({ reducedMotion }) in place of the runner's
// Emulation.setEmulatedMedia (null = the runner's features: []).
import { test, mockChecks } from "../../lib/s3.mjs";
import { waitReady } from "../../lib/con.mjs";
import { L, dPose, p4s3 } from "./p4-helpers.mjs";

test("Atlas phase 3 Task 4: presets, hover, the ring, the list, Esc as one chain, labels that never flicker", mockChecks(
	"P3 T4: the toolbar names each preset (Front, Angle, Top); Angle, the default, is pressed",
	"P3 T4: presets move the camera to three distinct poses in 620 ms and back with Angle",
	"P3 T4: a data tick never changes the camera matrix",
	"P3 T4: key P (focus on the map's toolbar) cycles the presets Angle -> Top -> Front -> Angle",
	"P3 T4: orbiting away leaves no preset pressed",
	"P3 T4: under reduced motion the preset is applied in one frame",
	"P3 T4: hover draws an outline and the block's y does not change",
	"P3 T4: the hover tooltip shows name, power, metric with its age, and issue",
	"P3 T4: the outline goes when the pointer leaves",
	"P3 T4 (C-3): after the pointer passes over a guest's label, moving onto its block shows the block's tooltip (one hover state)",
	"P3 T4: select shows the ring once (it settles in 750 ms; a data tick or closing the card does not play it again)",
	"P3 T4: under reduced motion the ring has no animation (the final ring at once, no play)",
	"P3 T4: under reduced motion a still tooltip's age follows the clock with no frame drawn (20 s later it says so)",
	"P3 T4: a component's card opened and closed over a selected guest does not play the ring again (motion on)",
	"P3 T4: the list toggle shows every guest with state words; typing filters; Enter on a row selects that uuid in the table",
	"P3 T4: key T toggles the list on the map region; P and T typed in its search field only type",
	"P3 T4: Esc is one chain, innermost first: the card, then the list; the camera and the preset never move",
	"P3 T4 fix 1 (I1): Esc from the stage and from a toolbar button closes the open list and leaves the selection as it was",
	"P3 T4 (C-3): a redraw never un-hides a hidden label, even for a frame (labels off, a metric change)"), async ({ s3, page, check }) => {
	test.setTimeout(240_000); // (an 80 s bounded wait for the fixture's figures, then the chain's measured waits)
	const p = p4s3(s3), { ev, wait } = s3, key = p.key;
	// The scene's read-only test view (sceneStats) gives the camera (its pose and its matrix), the last preset (name, ms and, from the
	// page's own performance.now(), when the tween started and ended), the hover outline as built, each block's pose and the selection
	// ring. Every read is guarded (?. and ?? null), so a missing hook FAILS a check, never throws.
	const T4 = async () => JSON.parse(await ev(`JSON.stringify((() => { const s = window.__mock.sceneStats?.(); return s ? { camera: s.camera ?? null, preset: s.preset ?? null, hover: s.hover ?? null, ring: s.ring ?? null, blocks: s.blocks ?? [] } : null; })())`));
	const J4 = (x) => JSON.stringify(x);
	const blk = (t, n) => (t?.blocks ?? []).find((b) => b.name === n) ?? null;
	const mv = async (x, y, ms = 0) => { await p.mouse({ type: "mouseMoved", x, y }); if (ms) await wait(ms); };
	// (labels "auto" in storage, as the runner set it; a fresh page is about:blank, so a bare load gives storage its origin first)
	await s3.go("#theme=dark&tab=environment&focus=1&states=1", 0, { frame: false });
	await ev(`(localStorage.removeItem("atlas.scene.metric"), localStorage.setItem("vmh-3d-labels", JSON.stringify("auto")), true)`);
	await s3.go("#theme=dark&tab=environment&focus=1&states=1");
	await mv(5, 5);
	// (the fixture's guests with figures are read within about a minute: one vm-stats read per 10 s tick)
	for (const t0 = Date.now(); Date.now() - t0 < 80_000; await wait(1000)) { const t = await T4(); if (["web-01", "web-04", "cache-01"].every((n) => typeof blk(t, n)?.fill === "number")) break; }
	// -- presets: the toolbar's Front, Angle and Top; a 620 ms tween on the motion easing; Angle is the framed default (home) ----------
	// In the page: click the button, then sample the camera on every animation frame for 1.4 s (the page's own clock).
	const runPreset = async (name) => JSON.parse(await ev(`(async () => { const S = () => window.__mock.sceneStats?.() ?? {}; const out = []; const t0 = performance.now();
		document.querySelector("#s3-preset-${name}")?.click();
		while (performance.now() - t0 < 1400) { await new Promise((r) => requestAnimationFrame(r)); out.push({ t: performance.now() - t0, c: S().camera ?? null }); }
		return JSON.stringify({ out, preset: S().preset ?? null, pressed: [...document.querySelectorAll("[data-preset]")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.preset) }); })()`));
	const home = (await T4())?.camera ?? null;
	const btns = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#tab-3d [data-preset]")].map((b) => [b.dataset.preset, b.textContent, b.getAttribute("aria-pressed")]))`));
	check("P3 T4: the toolbar names each preset (Front, Angle, Top); Angle, the default, is pressed", J4(btns.map((b) => b[1])) === J4(["Front", "Angle", "Top"]) && btns.find((b) => b[0] === "angle")?.[2] === "true", J4(btns));
	const fr = await runPreset("front"); await s3.shot("p3t4-preset-front");
	const tp = await runPreset("top"); await s3.shot("p3t4-preset-top");
	const an = await runPreset("angle"); await s3.shot("p3t4-preset-angle");
	const endOf = (r) => r.out.at(-1)?.c ?? null;
	const mid = (r, from, to) => r.out.some((s) => s.t > 60 && s.t < 560 && dPose(s.c, from) > 0.01 && dPose(s.c, to) > 0.01);
	const took = (r) => (typeof r.preset?.last?.doneAt === "number" && typeof r.preset?.last?.t0 === "number" ? r.preset.last.doneAt - r.preset.last.t0 : null);
	const okRun = (r, name) => r.preset?.last?.name === name && r.preset.last.ms === 620 && took(r) >= 615 && took(r) <= 800 && J4(r.pressed) === J4([name]);
	check("P3 T4: presets move the camera to three distinct poses in 620 ms and back with Angle",
		okRun(fr, "front") && okRun(tp, "top") && okRun(an, "angle") && mid(fr, home, endOf(fr)) && mid(tp, endOf(fr), endOf(tp)) && mid(an, endOf(tp), endOf(an))
		&& dPose(endOf(fr), home) > 0.05 && dPose(endOf(tp), home) > 0.05 && dPose(endOf(fr), endOf(tp)) > 0.05 && dPose(endOf(an), home) < 1e-3,
		J4({ took: [took(fr), took(tp), took(an)], last: [fr.preset?.last, tp.preset?.last, an.preset?.last], pressed: [fr.pressed, tp.pressed, an.pressed], home, front: endOf(fr), top: endOf(tp), angle: endOf(an) }));
	// -- a data tick never moves the camera: the matrix before and after a re-read of everything (the mock's clock moved on a minute) -
	const m0 = (await T4())?.camera?.matrix ?? null;
	await ev(`(window.__mock.shiftClock(60_000), document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(2500); // (measures: the re-read drawn)
	const m1 = (await T4())?.camera?.matrix ?? null;
	await ev(`(window.__mock.shiftClock(-60_000), true)`);
	check("P3 T4: a data tick never changes the camera matrix", Array.isArray(m0) && m0.length === 16 && J4(m0) === J4(m1), J4({ m0, m1 }));
	// -- keys (ruling P3-K): P cycles Front -> Angle -> Top on the map region (a toolbar button focused counts); T toggles the list ----
	await ev(`(document.querySelector("#s3-metric")?.focus(), true)`);
	const cyc = [];
	for (let i = 0; i < 3; i++) { await key("p"); await wait(900); cyc.push((await T4())?.preset?.current ?? null); }
	check("P3 T4: key P (focus on the map's toolbar) cycles the presets Angle -> Top -> Front -> Angle", J4(cyc) === J4(["top", "front", "angle"]), J4(cyc));
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("ArrowLeft"); await wait(400);
	const orbited = await T4();
	check("P3 T4: orbiting away leaves no preset pressed", orbited?.preset?.current === null && (await ev(`document.querySelectorAll("#tab-3d [data-preset][aria-pressed='true']").length`)) === 0, J4(orbited?.preset));
	await ev(`(document.querySelector("#s3-preset-angle")?.click(), true)`); await wait(900);
	// -- under reduced motion (the system's preference) a preset is applied in one frame -----------------------------------------------
	await page.emulateMedia({ reducedMotion: "reduce" }); await wait(300);
	const rm = JSON.parse(await ev(`(async () => { document.querySelector("#s3-preset-top")?.click(); await new Promise((r) => requestAnimationFrame(r)); await new Promise((r) => requestAnimationFrame(r));
		return JSON.stringify({ c: window.__mock.sceneStats?.()?.camera ?? null, p: window.__mock.sceneStats?.()?.preset ?? null }); })()`));
	check("P3 T4: under reduced motion the preset is applied in one frame", rm.p?.last?.name === "top" && rm.p.last.ms === 0 && dPose(rm.c, endOf(tp)) < 1e-3, J4({ rm, top: endOf(tp) }));
	await ev(`(document.querySelector("#s3-preset-angle")?.click(), true)`); await wait(300);
	await page.emulateMedia({ reducedMotion: null }); await wait(600);
	// -- hover: an outline (an EdgesGeometry overlay in ink), never a lift; the fault keeps its coral edges -------------------------------
	const before = blk(await T4(), "cache-01");
	const hc = (await s3.blockAt("cache-01")) ?? { x: -1, y: -1 };
	await mv(hc.x, hc.y, 900);
	const hv = await T4(), during = blk(hv, "cache-01");
	check("P3 T4: hover draws an outline and the block's y does not change",
		hv?.hover?.key === `vm:${before?.key}` && hv.hover.outline === true && hv.hover.geometry === "EdgesGeometry" && before?.pose && J4(during?.pose) === J4(before.pose) && during.pose.y === 0 && during.pose.sy === 1 && during?.look?.edgeRole === "error",
		J4({ hover: hv?.hover, before: before?.pose, during: during?.pose, edge: during?.look?.edgeRole }));
	const tip4 = JSON.parse(await ev(`JSON.stringify((() => { const t = document.querySelector("#s3-tip"); const q = (c) => t?.querySelector(c)?.textContent ?? null; return { hidden: t?.hidden ?? null, name: q(".tn"), power: q(".tp"), metric: q(".tm"), issue: q(".ti") }; })())`));
	check("P3 T4: the hover tooltip shows name, power, metric with its age, and issue",
		tip4.hidden === false && tip4.name === "cache-01" && tip4.power === "running" && /^cpu \d[\d.]* % · \d+ (s|min) old$/.test(tip4.metric ?? "") && tip4.issue === "▼ service down", J4(tip4));
	await s3.shot("p3t4-hover");
	await mv(5, 5, 400);
	check("P3 T4: the outline goes when the pointer leaves", (await T4())?.hover?.outline === false, J4((await T4())?.hover));
	// (C-3) one hover state: the pointer passes over a guest's label, then onto its block: the block's tooltip shows
	const lr = JSON.parse(await ev(`JSON.stringify((() => { const b = ${L("web-01")}[0]; if (!b || b.classList.contains("hid")) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })())`));
	const wb = await s3.blockAt("web-01");
	if (lr) await mv(lr.x, lr.y, 400);
	if (wb) await mv(wb.x, wb.y, 900);
	const tipW = await ev(`document.querySelector("#s3-tip")?.hidden ? "" : document.querySelector("#s3-tip")?.textContent ?? ""`);
	check("P3 T4 (C-3): after the pointer passes over a guest's label, moving onto its block shows the block's tooltip (one hover state)", Boolean(lr && wb) && /web-01/.test(tipW), J4({ lr, wb, tipW }));
	await mv(5, 5, 400);
	// -- select: one settling mint ring (750 ms), once; reduced motion: the final ring at once, no animation ---------------------------
	const r0 = (await T4())?.ring ?? null;
	const w4 = (await s3.blockAt("web-04")) ?? { x: -1, y: -1 };
	// (the click is a real pointer click; the in-page sampler runs right after it)
	await p.mouse({ type: "mousePressed", x: w4.x, y: w4.y, button: "left", clickCount: 1 });
	await p.mouse({ type: "mouseReleased", x: w4.x, y: w4.y, button: "left", clickCount: 1 });
	const rs = JSON.parse(await ev(`(async () => { const S = () => window.__mock.sceneStats?.()?.ring ?? null; const out = []; const t0 = performance.now();
		while (performance.now() - t0 < 1100) { await new Promise((r) => requestAnimationFrame(r)); out.push({ t: performance.now() - t0, r: S() }); }
		return JSON.stringify(out); })()`));
	await s3.shot("p3t4-ring-settled");
	const wKey = `vm:${blk(await T4(), "web-04")?.key}`;
	const early = rs.find((s) => s.t < 300)?.r ?? null, last = rs.at(-1)?.r ?? null;
	await ev(`(window.__mock.shiftClock(30_000), document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(2000); // (measures: a data tick drawn)
	await key("Escape"); await wait(300);
	const afterTick = (await T4())?.ring ?? null;
	await ev(`(window.__mock.shiftClock(-30_000), true)`);
	check("P3 T4: select shows the ring once (it settles in 750 ms; a data tick or closing the card does not play it again)",
		last?.key === wKey && early?.animating === true && early.scale > 1.05 && last.animating === false && last.visible === true && Math.abs(last.scale - 1) < 1e-6 && last.plays === (r0?.plays ?? 0) + 1
		&& afterTick?.plays === last.plays && afterTick.key === wKey && afterTick.visible === true, J4({ r0, early, last, afterTick }));
	await page.emulateMedia({ reducedMotion: "reduce" }); await wait(300);
	const d4 = (await s3.blockAt("cache-01")) ?? { x: -1, y: -1 };
	await p.mouse({ type: "mousePressed", x: d4.x, y: d4.y, button: "left", clickCount: 1 });
	await p.mouse({ type: "mouseReleased", x: d4.x, y: d4.y, button: "left", clickCount: 1 });
	const rr = JSON.parse(await ev(`(async () => { await new Promise((r) => requestAnimationFrame(r)); return JSON.stringify(window.__mock.sceneStats?.()?.ring ?? null); })()`));
	const cKey = `vm:${blk(await T4(), "cache-01")?.key}`;
	check("P3 T4: under reduced motion the ring has no animation (the final ring at once, no play)", rr?.key === cKey && rr.animating === false && rr.visible === true && Math.abs(rr.scale - 1) < 1e-6 && rr.plays === last?.plays, J4({ rr, last }));
	await key("Escape"); await wait(300);
	// (review of the build) the tooltip's age follows the clock with no frame drawn: under reduced motion nothing else draws, and a still
	// tooltip must not keep saying "4 s old" (the 1 s clock repaints it; no frame is drawn for it, so true idle holds)
	const ct = (await s3.blockAt("cache-01")) ?? { x: -1, y: -1 };
	await mv(ct.x, ct.y, 900);
	// A window counts only if NO frame was drawn in it (sceneStats().drawn unchanged): a vm-stats read lands every 10 s and redraws, which
	// would repaint the tooltip anyway; up to four windows of 1.3 s are tried. (The in-page timers MEASURE: they stay.)
	const ta = JSON.parse(await ev(`(async () => { const tm = () => document.querySelector("#s3-tip:not([hidden]) .tm")?.textContent ?? null; let r = null;
		for (let i = 0; i < 4; i++) {
			await new Promise((res) => setTimeout(res, 1100));
			const n0 = window.__mock.sceneStats?.()?.drawn;
			const a = tm(); window.__mock.shiftClock(20_000); await new Promise((res) => setTimeout(res, 1300)); const b = tm(); window.__mock.shiftClock(-20_000);
			const n1 = window.__mock.sceneStats?.()?.drawn, drew = typeof n0 !== "number" || n1 !== n0;
			r = { tmA: a, tmB: b, drew, frames: [n0 ?? null, n1 ?? null], attempt: i + 1 };
			if (!drew) break;
			await new Promise((res) => setTimeout(res, 300));
		}
		return JSON.stringify(r); })()`));
	// (an age past a minute is said in whole minutes, rounded down: its upper bound is the minute plus 59 s)
	const ageOf = (t, top = false) => { const m = /· (\d+) (s|min) old$/.exec(t ?? ""); return m ? Number(m[1]) * (m[2] === "min" ? 60 : 1) + (top && m[2] === "min" ? 59 : 0) : null; };
	check("P3 T4: under reduced motion a still tooltip's age follows the clock with no frame drawn (20 s later it says so)", ta?.drew === false && ageOf(ta.tmA) !== null && ageOf(ta.tmB) !== null && ta.tmB !== ta.tmA && ageOf(ta.tmB, true) - ageOf(ta.tmA) >= 19, J4(ta));
	await mv(5, 5, 300);
	await page.emulateMedia({ reducedMotion: null }); await wait(400);
	// (review of the build) the ring plays once per selection CHANGE: a component's card and closing it again leave the selected guest as
	// it was, so no second play
	const pr0 = (await T4())?.ring ?? null;
	await ev(`(document.querySelector('.s3-lbl[data-key="c:host"]')?.click(), true)`); await wait(500);
	await ev(`(document.querySelector("#s3-card-title")?.focus(), true)`); await key("Escape"); await wait(900); // (measures: a ring that played again would be seen)
	const pr1 = (await T4())?.ring ?? null;
	check("P3 T4: a component's card opened and closed over a selected guest does not play the ring again (motion on)", pr0?.key === cKey && pr1?.key === cKey && pr1.plays === pr0.plays && pr1.visible === true, J4({ pr0, pr1 }));
	// -- the list: a searchable text equivalent; every guest with its state words; Enter on a row selects that uuid in the table ----------
	await ev(`(document.querySelector("#s3-list-btn")?.click(), true)`); await wait(500);
	const listNow = () => ev(`JSON.stringify((() => { const l = document.querySelector("#s3-list"); if (!l || l.hidden) return null; return { search: !!l.querySelector("input[type=search]"), table: !!l.querySelector("table"),
		rows: [...l.querySelectorAll("tbody tr[data-uuid]")].filter((r) => !r.hidden).map((r) => ({ uuid: r.dataset.uuid, cells: [...r.cells].map((c) => c.textContent) })) }; })())`).then(JSON.parse);
	const l0 = await listNow();
	const lrow = (n) => l0?.rows.find((r) => r.cells[0] === n) ?? null;
	await s3.shot("p3t4-list");
	const all6 = ["web-01", "web-04", "dns-01", "legacy-app-01", "cache-01", "web-03"];
	const inp = await ev(`(() => { const i = document.querySelector("#s3-list input[type=search]"); if (!i) return false; i.focus(); return document.activeElement === i; })()`);
	if (inp) await page.keyboard.insertText("web"); // (the runner's Input.insertText)
	await wait(400);
	const l1 = await listNow();
	const wantU = blk(await T4(), "web-04")?.uuid ?? null;
	const rowFocused = await ev(`(() => { const r = document.querySelector('#s3-list tbody tr[data-uuid="${wantU}"]'); if (!r) return false; r.focus(); return document.activeElement === r; })()`);
	if (rowFocused) await key("Enter");
	await wait(600);
	const sel = await ev(`JSON.stringify(window.__mock.selection?.() ?? null)`).then(JSON.parse);
	// (the workspace selection, by uuid: the list's row says so, and the map's ring moves to that guest's block)
	const listSel = await ev(`document.querySelector('#s3-list tbody tr[data-uuid="${wantU}"]')?.getAttribute("aria-selected") ?? null`);
	const ringSel = (await T4())?.ring?.key ?? null, wantKey = `vm:${blk(await T4(), "web-04")?.key}`;
	check("P3 T4: the list toggle shows every guest with state words; typing filters; Enter on a row selects that uuid in the table",
		l0?.search === true && l0.table === true && l0.rows.length === 6 && all6.every((n) => lrow(n)) && l0.rows.every((r) => r.cells.length === 4)
		&& /halted/.test(lrow("legacy-app-01")?.cells.join(" ") ?? "") && /no sample/.test(lrow("dns-01")?.cells[2] ?? "") && lrow("cache-01")?.cells[3] === "▼ service down" && lrow("cache-01")?.cells[1] === "running"
		&& J4((l1?.rows ?? []).map((r) => r.cells[0]).sort()) === J4(["web-01", "web-03", "web-04"]) && rowFocused === true && sel?.uuid === wantU && listSel === "true" && ringSel === wantKey,
		J4({ l0, l1: l1?.rows.map((r) => r.cells[0]), sel, wantU, listSel, ringSel }));
	// T toggles the list from the map region, but typing P or T in its search field only types (the keys stay with the field)
	await ev(`(document.querySelector("#s3-list input[type=search]")?.focus(), true)`);
	const pre0 = (await T4())?.preset?.current ?? null;
	await key("t"); await key("p"); await wait(300);
	const typed = { value: await ev(`document.querySelector("#s3-list input[type=search]")?.value ?? null`), open: await ev(`document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null`), preset: (await T4())?.preset?.current ?? null };
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await key("t"); await wait(300);
	const closedByT = await ev(`document.querySelector("#s3-list")?.hidden ?? null`);
	await key("t"); await wait(300);
	const openByT = await ev(`document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null`);
	await key("t"); await wait(200);
	check("P3 T4: key T toggles the list on the map region; P and T typed in its search field only type", typed.value === "webtp" && typed.open === true && typed.preset === pre0 && closedByT === true && openByT === true, J4({ typed, pre0, closedByT, openByT }));
	{ // (the lead's Esc ruling) one ordered chain, innermost first: with the list open and a card open, Esc closes the card only; the next
		// Esc closes the list; the camera matrix and the preset never change
		await ev(`(document.querySelector("#s3-list-btn")?.getAttribute("aria-expanded") === "true" || document.querySelector("#s3-list-btn")?.click(), true)`); await wait(300);
		await ev(`(${L("cache-01")}[0]?.click(), true)`); await wait(500);
		const st = () => ev(`JSON.stringify({ card: !document.querySelector("#s3-card")?.hidden, list: document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null, m: window.__mock.sceneStats?.()?.camera?.matrix ?? null, p: window.__mock.sceneStats?.()?.preset?.current ?? null })`).then(JSON.parse);
		const e0 = await st(); await key("Escape"); await wait(300); const e1 = await st(); await key("Escape"); await wait(300); const e2 = await st();
		check("P3 T4: Esc is one chain, innermost first: the card, then the list; the camera and the preset never move",
			e0.card === true && e0.list === true && e1.card === false && e1.list === true && e2.card === false && e2.list === false && Array.isArray(e0.m) && J4(e0.m) === J4(e2.m) && e0.p === e2.p,
			J4({ e0: { card: e0.card, list: e0.list, p: e0.p }, e1: { card: e1.card, list: e1.list }, e2: { card: e2.card, list: e2.list, p: e2.p, same: J4(e0.m) === J4(e2.m) } }));
		if (e2.card) { await ev(`(document.querySelector("#s3-card-title")?.focus(), true)`); await key("Escape"); }
		if (e2.list) await ev(`(document.querySelector("#s3-list-btn")?.click(), true)`);
		await wait(200);
	}
	{ // (Task 4 fix round 1, review I1, ruling T4-K) Esc from the map region itself (the stage, a toolbar button) with only the list open
		// closes the list, and the event does not go on to the shell's Escape row: the workspace selection stays as it was
		const out = [];
		for (const where of ["#s3-stage", "#s3-metric"]) {
			await ev(`(document.querySelector("#s3-list-btn")?.getAttribute("aria-expanded") === "true" || document.querySelector("#s3-list-btn")?.click(), true)`); await wait(300);
			// (a selection to keep: a fleet row's click selects its guest by uuid)
			await ev(`(document.querySelector("#fleet-body tr.vrow")?.click(), document.querySelector(${JSON.stringify(where)})?.focus(), true)`); await wait(200);
			const sel0 = await ev(`JSON.stringify(window.__mock.selection?.() ?? null)`);
			await key("Escape"); await wait(300);
			out.push({ where, sel0, sel1: await ev(`JSON.stringify(window.__mock.selection?.() ?? null)`), list: await ev(`document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null`) });
			if (out.at(-1).list) await ev(`(document.querySelector("#s3-list-btn")?.click(), true)`);
		}
		check("P3 T4 fix 1 (I1): Esc from the stage and from a toolbar button closes the open list and leaves the selection as it was",
			out.every((o) => o.list === false && o.sel0 !== "null" && o.sel1 === o.sel0), J4(out));
	}
	// -- (C-3, second form) a redraw never shows a hidden label, not even until the next frame. Labels off, then a redraw (the metric
	// chooser) while a MutationObserver watches every label's class. (The in-page 1.5 s MEASURES: it stays.)
	for (let i = 0; i < 3 && !/off/.test(await ev(`document.querySelector("#s3-labels-btn")?.textContent ?? "off"`)); i++) await ev(`(document.querySelector("#s3-labels-btn")?.click(), true)`);
	await ev(`(document.activeElement?.blur(), true)`); await wait(600);
	const flick = JSON.parse(await ev(`(async () => { const lost = new Set(); let n = 0;
		const mo = new MutationObserver((ms) => { for (const m of ms) { n++; if ((m.oldValue ?? "").split(" ").includes("hid") && !m.target.classList.contains("hid")) lost.add(m.target.dataset.key); } });
		mo.observe(document.querySelector("#s3-labels"), { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
		const hidden = document.querySelectorAll("#s3-labels .s3-lbl.hid").length;
		document.querySelector("#s3-metric")?.click();
		await new Promise((r) => setTimeout(r, 1500)); mo.disconnect();
		return JSON.stringify({ hidden, mutations: n, lost: [...lost].slice(0, 6), lostN: lost.size }); })()`));
	for (let i = 0; i < 3; i++) await ev(`(document.querySelector("#s3-metric")?.click(), true)`); // (memory, net rx, disk write, back to CPU)
	await ev(`(document.querySelector("#s3-labels-btn")?.click(), true)`); await wait(400); // (off -> auto)
	check("P3 T4 (C-3): a redraw never un-hides a hidden label, even for a frame (labels off, a metric change)", flick.hidden > 0 && flick.mutations > 0 && flick.lostN === 0, J4(flick));
});

test("Atlas phase 3 Task 4: a forced WebGL failure shows the callout, and the list still holds every guest", mockChecks(
	"P3 T4: a forced WebGL failure shows the callout 'map unavailable: <reason> · the table below has every guest'",
	"P3 T4: after a WebGL failure the list still holds every guest the table has"), async ({ s3, page, problems, check }) => {
	const p = p4s3(s3), { ev, wait } = s3;
	const J4 = (x) => JSON.stringify(x);
	// A forced WebGL failure (getContext answers null for webgl and webgl2; the 2D canvases still work): the callout, and the table.
	// (with the band at full height the fleet table has stepped aside: the failure gives it back, so "the table below" is true)
	await s3.go("#theme=dark&tab=fleet", 0, { frame: false }); await waitReady(page); // (Fleet: no scene, so the ready rule, not a frame)
	await ev(`(localStorage.setItem("vmh-env-band", JSON.stringify("full")), true)`);
	await s3.go("#theme=dark&tab=fleet", 0, { frame: false }); await waitReady(page);
	const pBefore = problems.length;
	await ev(`(() => { const real = HTMLCanvasElement.prototype.getContext; globalThis.__realGetContext = real; HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return /webgl/i.test(String(kind)) ? null : real.call(this, kind, ...rest); }; return true; })()`);
	await ev(`(document.activeElement?.blur(), true)`); await p.key("e"); await wait(2500); // (the failed start settles: the callout and the table given back)
	const wf = JSON.parse(await ev(`JSON.stringify({ msg: document.querySelector("#s3-msg")?.hidden ? null : document.querySelector("#s3-msg .s3-msg-text")?.textContent ?? document.querySelector("#s3-msg")?.textContent ?? null, band: document.body.dataset.band ?? null,
		rows: document.querySelectorAll("#fleet-body tr.vrow").length, fleetShown: (() => { const e = document.querySelector("#fleet-body"); return !!e && e.getClientRects().length > 0; })() })`));
	await s3.shot("p3t4-webgl-callout");
	// the list needs no WebGL: T's panel still lists every guest of the table (no figures are read without the map: "no sample")
	await ev(`(document.querySelector("#s3-list-btn")?.click(), true)`); await wait(500);
	const wl = JSON.parse(await ev(`JSON.stringify({ open: document.querySelector("#s3-list") ? !document.querySelector("#s3-list").hidden : null, rows: document.querySelectorAll("#s3-list tbody tr[data-uuid]").length, table: document.querySelectorAll("#fleet-body tr.vrow").length })`));
	// three.js reports the failed context with console.error before it throws: those lines are the forced failure itself, not a fault
	// (the live problems array, as the runner spliced it: the per-test mock-up problems check then judges the rest)
	for (let i = problems.length - 1; i >= pBefore; i--) if (/WebGL/i.test(problems[i])) problems.splice(i, 1);
	await ev(`(HTMLCanvasElement.prototype.getContext = globalThis.__realGetContext, localStorage.removeItem("vmh-env-band"), true)`);
	check("P3 T4: a forced WebGL failure shows the callout 'map unavailable: <reason> · the table below has every guest'",
		/^map unavailable: .*WebGL.* · the table below has every guest$/.test(wf.msg ?? "") && wf.band !== "full" && wf.rows > 0 && wf.fleetShown === true, J4(wf));
	check("P3 T4: after a WebGL failure the list still holds every guest the table has", wl.open === true && wl.rows > 0 && wl.rows === wl.table, J4(wl));
});
