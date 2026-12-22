// fw-11-pick.spec.mjs: Atlas phase 3 final fix wave, item 11 (Codex 010-05): a REAL compare pick, reachable everywhere. PORT-ONLY
// checks (tools/port-only.json), written before the fix and seen failing first.
//
// At full height on a 1440 x 900 window (the dock hidden) and at 200 % (720 x 450 at device scale 2), with two guests sharing a name
// (cache-01 renamed "db-01" in the fixture, so a name alone cannot tell them apart), the pick is driven as the owner would, with no
// hook for any action (hooks only READ the state and set up the fixture):
//   pointer   the Layers box's "Compare with…" (a real click) shows a guest PICKER in the box: a search field and a list of guests
//             keyed by uuid, the shared name told apart; typing "db" and clicking the ORIGINAL db-01's entry compares with it
//   armed     with the pick armed again, a click on a lane's label on the map (at 200 %, where none may be on show beside the picker: a
//             component's label, the same route) opens no card, and the pick stays armed
//   cancel    Esc ends the pick; the comparison is unchanged
//   keyboard  Enter on "Compare with…" puts the focus in the picker's search field; typing "db", ArrowDown, Enter compares with the
//             OTHER guest named db-01 (the second entry, by uuid)
//   stop      "stop comparing" (a real click) shows the primary alone
// and throughout: the selection, the Inspector, the Agent draft and the camera are exactly as before the first pick.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const NAME = (v) => `FW 11 (010-05): ${v}, full height, two guests named db-01: 'Compare with…' shows a guest picker in the Layers box (searchable, keyed by uuid, the shared name told apart); a pick by pointer and by keyboard compares with the chosen uuid, a lane click while armed opens no card, Esc cancels, 'stop comparing' ends it; the selection, Inspector, draft and camera unchanged throughout`;

/** The state the checks read (hooks READ only). */
const STATE = `JSON.stringify((() => { const s = window.__mock.sceneStats?.() ?? {}, pk = document.getElementById("s3-layers-pick");
	return { pair: s.layers?.pair ?? null, pick: s.layers?.pick ?? null, sel: window.__mock.selection?.() ?? null, camera: s.camera?.matrix ?? null,
		insp: document.querySelector("#insp-dock #inspector #insp-title")?.textContent ?? null, draft: document.querySelector("#prompt")?.value ?? null,
		card: document.querySelector("#s3-card:not([hidden]) #s3-card-title")?.textContent ?? null, active: document.activeElement?.id ?? null,
		picker: pk && !pk.hidden && pk.getClientRects().length ? [...pk.querySelectorAll("[role=option]")].map((o) => ({ uuid: o.dataset.uuid, label: o.textContent, selected: o.getAttribute("aria-selected") })) : null,
		title: document.getElementById("s3-layers-title")?.textContent ?? null }; })())`;
/** Bring an element into view as the owner would (scroll its scrollable ancestors), then its centre if it is on top there. */
const spot = (sel) => `JSON.stringify((() => { const e = document.querySelector(${J(sel)}); if (!e || !e.getClientRects().length) return null;
	e.scrollIntoView({ block: "nearest", inline: "nearest" }); const r = e.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, hit = document.elementFromPoint(x, y);
	return { x, y, top: Boolean(hit && (hit === e || e.contains(hit))), inWindow: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }; })())`;

for (const view of [VIEWS.full1440, VIEWS.z200]) {
	test.describe(view.name, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		test(`FW 11: a real compare pick (${view.name})`, mockChecks(NAME(view.name)), async ({ s3, check }) => {
			test.setTimeout(120_000);
			const { ev, wait } = s3;
			const st = async () => JSON.parse(await ev(STATE));
			const clickSel = async (sel) => { const p = JSON.parse(await ev(spot(sel))); if (p?.top && p.inWindow) { await s3.page.mouse.click(p.x, p.y); await wait(300); return true; } return false; };
			await fresh(s3, view);
			// the fixture: cache-01 renamed db-01 (two guests share the name), re-read
			const uDb = await ev(`window.__mock.sceneStats().blocks.find((b) => b.name === "db-01")?.uuid ?? null`), uC = await ev(`window.__mock.sceneStats().blocks.find((b) => b.name === "cache-01")?.uuid ?? null`);
			await ev(`(window.__mock.renameVmUuid(${J(uC)}, "db-01"), document.dispatchEvent(new Event("vmh:refresh")), true)`);
			await until(wait, async () => (await ev(`window.__mock.sceneStats().blocks.filter((b) => b.name === "db-01").length`)) === 2 || null, 8000);
			// full height (the control as a set-up step), then web-01 selected by a real click on its block, Layers by key Y
			await ev(`(document.getElementById("s3-full").click(), true)`);
			await until(wait, async () => (await ev(`document.body.dataset.band`)) === "full" || null, 3000); await wait(1200);
			await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`);
			const at = await s3.blockAt("web-01"); if (at) await s3.click(at.x, at.y); await wait(600);
			// (the click also opened web-01's card: closed with its own ×, so a card a lane click might open would show)
			await ev(`(document.querySelector("#s3-card:not([hidden]) .s3-close, #s3-card:not([hidden]) [aria-label^='Close']")?.click(), true)`); await wait(300);
			await ev(`(() => { const p = document.querySelector("#prompt"); if (p) { p.value = "a draft the pick must not touch"; p.dispatchEvent(new Event("input", { bubbles: true })); } return true; })()`);
			await ev(`(document.getElementById("s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y"); await wait(1200);
			const s0 = await st();
			const same = (x) => J(x.sel) === J(s0.sel) && x.insp === s0.insp && x.draft === s0.draft && J(x.camera) === J(s0.camera);
			const log = { base: { pair: s0.pair, sel: s0.sel, insp: s0.insp } };
			// pointer: Compare with…, type "db", click the ORIGINAL db-01's entry
			log.compareClicked = await clickSel("#s3-layers-compare");
			const p1 = await st(); log.p1 = { pick: p1.pick, picker: p1.picker };
			const fieldOk = await clickSel("#s3-layers-pick-q");
			if (fieldOk) { await s3.page.keyboard.type("db"); await wait(300); }
			const p2 = await st(); log.p2 = { picker: p2.picker };
			const dbs = (p2.picker ?? []).filter((o) => /db-01/.test(o.label));
			const optClicked = await clickSel(`#s3-layers-pick [role=option][data-uuid="${uDb}"]`);
			await wait(400);
			const p3 = await st(); log.p3 = { pair: p3.pair, pick: p3.pick, title: p3.title };
			const pointerOk = log.compareClicked && p1.pick === true && Array.isArray(p1.picker) && p1.picker.length >= 3 && fieldOk && dbs.length === 2 && dbs[0].label !== dbs[1].label
				&& optClicked && p3.pair?.b === uDb && p3.pick === false && same(p3);
			// armed: a click on a lane's label opens no card, the pick stays armed (at 200 % the picker in the Layers box covers most of the
			// short stage and no lane label may be on show: then a component's label, the host's, which takes the same route)
			await clickSel("#s3-layers-compare");
			const lane = await ev(`JSON.stringify((() => { for (const l of [...document.querySelectorAll("#s3-labels .s3-lbl.lane"), ...document.querySelectorAll("#s3-labels .s3-lbl.comp")]) { if (l.classList.contains("hid") || !l.getClientRects().length) continue; const r = l.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, hit = document.elementFromPoint(x, y); if (hit && (hit === l || l.contains(hit)) && x > 0 && y > 0 && x < innerWidth && y < innerHeight) return { x, y, key: l.dataset.key }; } return null; })())`);
			const ln = JSON.parse(lane);
			if (ln) { await s3.page.mouse.click(ln.x, ln.y); await wait(500); }
			const a1 = await st(); log.armed = { lane: ln?.key ?? null, card: a1.card, pick: a1.pick };
			const armedOk = Boolean(ln) && a1.card === null && a1.pick === true && same(a1);
			// cancel: Esc
			await s3.key("Escape"); await wait(400);
			const c1 = await st(); log.cancel = { pick: c1.pick, pair: c1.pair };
			const cancelOk = c1.pick === false && c1.pair?.b === uDb && same(c1);
			// keyboard: Enter on Compare with…, the focus in the search field, "db", ArrowDown, Enter: the OTHER db-01
			await ev(`(document.getElementById("s3-layers-compare")?.focus({ preventScroll: true }), true)`); await s3.key("Enter"); await wait(400);
			const k0 = await st(); log.kb = { active: k0.active };
			if (k0.active === "s3-layers-pick-q") { await s3.page.keyboard.type("db"); await wait(250); await s3.key("ArrowDown"); await wait(150); await s3.key("Enter"); await wait(500); }
			const k1 = await st(); log.kb.pair = k1.pair; log.kb.pick = k1.pick;
			const keyboardOk = k0.active === "s3-layers-pick-q" && k1.pair?.b === uC && k1.pick === false && same(k1);
			// stop comparing
			const stopClicked = await clickSel("#s3-layers-uncompare");
			const z1 = await st(); log.stop = { clicked: stopClicked, pair: z1.pair };
			const stopOk = stopClicked && z1.pair?.b === null && z1.pair?.a === s0.pair?.a && same(z1);
			log.sameEnd = same(z1); log.end = { sel: z1.sel, insp: z1.insp, draft: z1.draft };
			check(NAME(view.name), Boolean(s0.pair?.a) && pointerOk && armedOk && cancelOk && keyboardOk && stopOk, J({ pointerOk, armedOk, cancelOk, keyboardOk, stopOk, uDb, uC, ...log }));
		});
	});
}
