// fw-04-floor.spec.mjs: Atlas phase 3 final fix wave, item 4 (final review M1, Task 10 review M3, Codex 010 limit 6): the floor overlays
// above the tray beds, and a raised guest's overlays, links and flow stops following its lift. PORT-ONLY checks (tools/port-only.json).
//
// The check is a DEPTH check by world heights (the findings list allows "pixel or depth"): every overlay is depth-tested, so one drawn
// below the top of the bed under it is hidden by the bed. The scene's read-only hooks give each overlay's world height and the bed's top
// under it (qualityLook().floorOrder), and for a pulled lane each raised guest's flow stops and links (pullLook()).
//
//   rest    web-01 selected (its pool and ring) and db-01 turned unreachable (a coral pulse ring at its feet) on their trays; the guard
//           sweep (one ring across the floor per guard check, up to 30 s): each stands above the bed under it
//   pulled  lane "lan" pulled forward (U on its label), the ops lock held (the control flow ends at the XO guest, orch-01, on that lane),
//           log-01 selected (two NICs: lan and storage), mon-01 turned unreachable: the pool, the ring and mon-01's pulse ring stand above
//           the RAISED bed; the control flow's stop at orch-01 is at its block's height plus the lift; each of log-01's links ends on its
//           own lane's bus (the raised lan bus, the storage bus left on the floor)
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, inv, VIEWS, fresh, keyOnLabel } from "./fw-helpers.mjs";
import { MOCK_NETWORKS } from "../../../fixtures.js";

const REST = "FW 4 (M1): the selection pool and ring, a guest's coral pulse ring and the guard sweep are drawn above the tray bed under them (world heights over the bed's top: the bed would hide them)";
const PULLED = "FW 4 (M1, T10 M3): on a pulled lane a raised guest's selection pool and ring and its pulse ring stand above the raised bed, the control flow's stop at a raised guest rises with it, and each of a raised guest's links ends on its own lane's bus (raised or not)";

const look = async (ev) => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneQuality.look()?.gfx ?? null)`));
const pull = async (ev) => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats()?.pull ?? null)`));
const selectByName = (ev, n) => ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === ${J(n)}); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
const fault = (ev, n) => ev(`(${inv(n)}.status = "unreachable", ${inv(n)}.detail = "ssh: connect timed out after 8 s", document.dispatchEvent(new Event("vmh:refresh")), true)`);
/** An overlay stands above the bed under it (or lies off every tray). */
const above = (o) => o.under === null || o.wy > o.under + 0.001;

test("FW 4: floor overlays above the tray beds", mockChecks(REST, PULLED), async ({ s3, check }) => {
	test.setTimeout(150_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440);
	await selectByName(ev, "web-01"); await wait(900);
	await fault(ev, "db-01");
	const r1 = await until(wait, async () => { const f = (await look(ev))?.floorOrder; return f?.overlays.some((o) => o.kind === "pulse") ? f : null; }, 8000, 100);
	// the guard sweep: one per guard check, at the 30 s mark of the guard's last check (wait for one)
	const sw = await until(wait, async () => { const f = (await look(ev))?.floorOrder; return f?.overlays.some((o) => o.kind === "sweep") ? f : null; }, 40_000, 150);
	const pick = (f, k) => (f?.overlays ?? []).filter((o) => o.kind === k);
	const rest = { pool: pick(r1, "pool"), ring: pick(r1, "ring"), pulse: pick(r1, "pulse"), sweep: pick(sw, "sweep") };
	check(REST, ["pool", "ring", "pulse", "sweep"].every((k) => rest[k].length >= 1) && [...rest.pool, ...rest.ring, ...rest.pulse].every((o) => o.under !== null && above(o)) && rest.sweep.every((o) => o.wy > Math.max(...[...rest.pool, ...rest.pulse].map((q) => q.under)) + 0.001) /* (the sweep is centred on the host, off every tray: it must clear the beds' top that the other overlays report) */,
		J(Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v.map((o) => [o.wy, o.under])]))));
	// pulled: lane "lan" up, the lock held (the control flow to the XO guest), log-01 selected, mon-01 faulted
	const lan = `net:${MOCK_NETWORKS.find((n) => n.name === "lan").uuid}`;
	await ev(`(window.__mock.misc.lock = { held: true }, document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(1500);
	await keyOnLabel(s3, lan, "u");
	await until(wait, async () => { const p = await pull(ev); return p?.key === lan && Math.abs((p.trays?.[lan] ?? 0) - p.lift) < 0.001 && p.lift > 0 ? p : null; }, 5000);
	await selectByName(ev, "log-01"); await wait(900);
	await fault(ev, "mon-01");
	const r2 = await until(wait, async () => { const f = (await look(ev))?.floorOrder; return f?.overlays.some((o) => o.kind === "pulse" && o.wy > 0.5) ? f : null; }, 8000, 100) ?? (await look(ev))?.floorOrder;
	const p = await pull(ev);
	const ids = JSON.parse(await ev(`JSON.stringify(Object.fromEntries((window.__mock.sceneStats()?.blocks ?? []).map((b) => [b.name, b.key])))`));
	const raisedBed = (p?.trays?.[lan] ?? 0) + 0.04;
	const pool = pick(r2, "pool"), ring = pick(r2, "ring"), pulse = pick(r2, "pulse").filter((o) => o.wy > 0.3 || o.under > 0.3);
	const xoStops = (p?.stops ?? []).filter((x) => x.flow === "flow:control" && x.vm === ids["orch-01"]);
	const logLinks = (p?.links ?? []).filter((x) => x.vm === ids["log-01"]);
	check(PULLED, p?.key === lan && p.lift > 0.5 && pool.length >= 1 && ring.length >= 1 && pulse.length >= 1 && [...pool, ...ring, ...pulse].every((o) => o.wy > raisedBed + 0.001)
		&& xoStops.length >= 1 && xoStops.every((x) => x.y > 1.6 + x.lift) /* (BLOCK.h 1.25 + 0.4 over its block, plus the lift) */ && logLinks.length === 2 && logLinks.every((l) => l.bus !== null && Math.abs(l.end - l.bus) < 0.02),
		J({ lift: p?.lift, raisedBed, pool: pool.map((o) => o.wy), ring: ring.map((o) => o.wy), pulse: pulse.map((o) => [o.wy, o.under]), xoStops, logLinks }));
	await ev(`(window.__mock.misc.lock = { held: false }, true)`);
});
