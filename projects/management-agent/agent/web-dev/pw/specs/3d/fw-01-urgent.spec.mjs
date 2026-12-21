// fw-01-urgent.spec.mjs: Atlas phase 3 final fix wave, item 1 (Codex 010-01, R9-C): the urgent chip above every analytical overlay, and
// Layers counted in its accounting. PORT-ONLY checks (tools/port-only.json), written before the fix and seen failing first.
//
// What is checked, with no hook opening anything (Layers by key Y on the map, connections by O and a lane by U on their labels, the
// filter by the fleet search field, the chip and its list by real pointer clicks at their centres):
//   alone      Layers open on web-01 and nothing else: a NEW unrelated fault (db-01 unreachable) raises "N urgent outside focus" by one;
//              the chip and its list entry are on top at their centres (no Layers box, plate, table or legend over them) and inside
//              the window; the entry is db-01's uuid and choosing it focuses db-01's label (vm:<uuid>)
//   combined   Layers plus Show connections, the fleet filter and a pulled lane: a second new fault (dns-01) raises the count by one
//              more; every urgent guest is listed once (distinct ids, as many as the count); the chip on top; its entry reaches dns-01
//   collapsed  Layers open, the map collapsed (V): a third new fault is counted by the chip in the band header
// At 1440 x 900 (dock open: the 960 px band) and at 720 x 450 @2 (200 %).
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, uuidOf, inv, VIEWS, fresh, onTop, urgent, keyOnLabel, vmKey } from "./fw-helpers.mjs";
import { MOCK_NETWORKS } from "../../../fixtures.js";

const ALONE = (v) => `FW 1 (010-01, R9-C): Layers open alone (${v}): a new unrelated fault raises the urgent chip by one; the chip and its list entry are on top at their centres (no Layers box, plate, table or legend over them) and in the window; the entry is the fault guest's uuid and choosing it focuses that guest's label`;
const COMBINED = (v) => `FW 1 (010-01, R9-C): Layers with Show connections, the fleet filter and a pulled lane (${v}): a second new fault raises the count by one more, every urgent guest listed once by uuid, the chip on top, and its entry reaches the new guest`;
const COLLAPSED = "FW 1 (010-01, R9-C): with Layers open and the map collapsed, the chip in the band header counts a new fault";

const refresh = (ev) => ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`);
const laneKey = (name) => `net:${MOCK_NETWORKS.find((n) => n.name === name).uuid}`;
/** Click an element at its own centre with the real pointer; → onTop's reading taken just before. */
const clickTop = async (s3, sel) => { const t = await onTop(s3.ev, sel); if (t.shown) await s3.page.mouse.click(t.x, t.y); return t; };

/** Layers open on web-01 by key Y (the selection set first: Layers opens on the selected guest). */
async function openLayers(s3) {
	const { ev, wait } = s3;
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	await wait(300);
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y");
	return until(wait, async () => (await ev(`window.__mock.sceneStats()?.layers?.open === true`)) || null, 6000);
}

/** Inject a fault on `name`, wait for the chip to reach `want`, then choose the guest from the chip's list by pointer. */
async function faultAndChoose(s3, name, want) {
	const { ev, wait } = s3;
	await ev(`(${inv(name)}.status = "unreachable", ${inv(name)}.detail = "ssh: connect timed out after 8 s", true)`); await refresh(ev);
	const u1 = await until(wait, async () => { const u = await urgent(ev); return u.n === want ? u : null; }, 10_000, 300) ?? await urgent(ev);
	const chip = await clickTop(s3, "#env-urgent");
	await until(wait, async () => (await urgent(ev)).open || null, 3000);
	const sel = `#env-urgent-list button[data-id="${uuidOf(name)}"]`;
	const item = await onTop(ev, sel);
	const listed = await urgent(ev);
	if (item.shown) await s3.page.mouse.click(item.x, item.y);
	const reached = await until(wait, async () => { const u = await urgent(ev); return u.active === `vm:${uuidOf(name)}` ? u.active : null; }, 4000) ?? (await urgent(ev)).active;
	return { u1, chip, item, listed, reached };
}
/** The reading in short (the check's detail). */
const brief = (r) => ({ n: r.u1.n, chip: { top: r.chip.top, hit: r.chip.hit, inWindow: r.chip.inWindow, rect: r.chip.rect }, item: { top: r.item.top, hit: r.item.hit }, ids: r.listed.ids.length, distinct: new Set(r.listed.ids).size, reached: r.reached });

for (const view of [VIEWS.dock1440, VIEWS.z200]) {
	test.describe(view.name, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		test(`FW 1: the urgent chip with Layers (${view.name})`, mockChecks(ALONE(view.name), COMBINED(view.name)), async ({ s3, check }) => {
			test.setTimeout(120_000);
			const { ev, wait } = s3;
			await fresh(s3, view);
			const opened = await openLayers(s3);
			await wait(800);
			const u0 = await urgent(ev);
			const a = await faultAndChoose(s3, "db-01", u0.n + 1);
			check(ALONE(view.name), Boolean(opened) && a.u1.n === u0.n + 1 && a.u1.text === `${u0.n + 1} urgent outside focus` && a.chip.top && a.chip.inWindow && a.item.top && a.item.inWindow
				&& a.listed.ids.includes(uuidOf("db-01")) && a.reached === `vm:${uuidOf("db-01")}`, J({ opened, u0: u0.n, ...brief(a) }));
			// combined: connections (O on vpn-01's label), the fleet filter, a pulled lane (U on the backend tray's label); Layers stays open
			await keyOnLabel(s3, await vmKey(ev, "vpn-01"), "o"); await wait(500);
			await ev(`(() => { const f = document.querySelector("#fleet-q"); f.value = "web"; f.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await wait(600);
			await keyOnLabel(s3, laneKey("backend"), "u"); await wait(900);
			const m0 = await urgent(ev);
			const b = await faultAndChoose(s3, "dns-01", m0.n + 1);
			const modes = (await urgent(ev)).focus?.modes ?? null;
			check(COMBINED(view.name), (await ev(`window.__mock.sceneStats()?.layers?.open === true`)) && Array.isArray(modes) && ["filter", "connections", "lane"].every((m) => modes.includes(m))
				&& b.u1.n === m0.n + 1 && b.listed.ids.length === b.u1.n && new Set(b.listed.ids).size === b.listed.ids.length && b.chip.top && b.chip.inWindow && b.item.top
				&& b.listed.ids.includes(uuidOf("dns-01")) && b.reached === `vm:${uuidOf("dns-01")}`, J({ modes, m0: m0.n, ...brief(b) }));
		});
	});
}

test("FW 1: the urgent chip with Layers open and the map collapsed", mockChecks(COLLAPSED), async ({ s3, check }) => {
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440);
	await openLayers(s3); await wait(800);
	// collapse the band (the shell's V, from the page body)
	await ev(`(document.activeElement?.blur(), true)`); await s3.key("v");
	await until(wait, async () => (await ev(`document.body.dataset.band`)) === "collapsed" || null, 4000);
	await wait(500);
	const u0 = await urgent(ev);
	await ev(`(${inv("db-01")}.status = "unreachable", true)`); await refresh(ev);
	// (collapsed: the scene draws nothing; the fleet job re-reads the inventory — ask for it through the shared refresh as well)
	await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const u1 = await until(wait, async () => { const u = await urgent(ev); return u.n === u0.n + 1 ? u : null; }, 70_000, 500) ?? await urgent(ev);
	const where = JSON.parse(await ev(`JSON.stringify({ band: document.body.dataset.band, inStrip: Boolean(document.querySelector("#env-urgent")?.closest("#env-strip")) })`));
	check(COLLAPSED, where.band === "collapsed" && where.inStrip && u0.n >= 1 && u1.n === u0.n + 1, J({ where, u0: u0.n, u1: u1.n }));
});
