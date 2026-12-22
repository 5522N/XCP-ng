// p3t10-trails.spec.mjs: Atlas phase 3 Task 10 (design P3-7 "measured flows" and "pull a lane forward", the stretch task). Written in
// Playwright only (ruling S10: scene3d-test.mjs and ui-test.mjs are frozen); every check here is PORT-ONLY (tools/port-only.json),
// written before the code and seen failing first.
//
// What is built:
//   bands      the particles of a MEASURED flow (kind "net": a guest's vm-stats send or receive figure) move at the speed of one of three
//              rate bands (scene3d-layout.js RATE_BANDS: a glyph and a word each, in the legend). The job and control flows (fixed
//              rates, not measured) have no band. A sample past 3 min (Task 21's aged window) has no band and still moves, dimmed and
//              slowed (ruling T10-Q1); past the adaptive limit ("stale") nothing moves. Reduced motion draws no particle.
//              (R13-4, the owner's decision of 2026-12-22 on Codex 013's advice: the short trail Task 10 drew behind each head is
//              dropped. The checks that asserted trail points now assert heads, and that no flow draws a trail point; their names say so.)
//   pull       a lane (tray) is pulled forward by the owner (key U on its focused label, or the lane card's toggle): its tray and the
//              guests standing on it rise 0.8 over 620 ms (at once under reduced motion); the rest of the map dims as a focus mode
//              (scene3d-focus.js lane); multi-NIC guests in its focus carry the note "nic 0 · <net> / nic 1 · <net>" (the reported device numbers: final fix wave item 7); the urgent chip
//              counts the urgent guests outside it; Esc puts it back (one step of the map's Esc chain). The camera never moves.
//
// What the checks read (read-only hooks):
//   window.__mock.sceneStats().flows[]   each flow of the last draw, now with `band` (a band key or null; R13-4: no `trail` any more)
//   window.__mock.sceneStats().heads     scene3d-gfx.js headLook(): { heads, alive, cap, flows: [{ key, heads }] } of the last step
//   window.__mock.sceneQuality.look().gfx.bloom.parts   the drawn count of each flow point set (R13-4: the heads' sets only)
//   window.__mock.sceneStats().pull      scene3d-gfx.js pullLook(): { key, lift, trays: { <lane key>: y }, raised: { <vm key>: y } }
// Headless loads are at ?quality=low (lib/s3.mjs).
import { test, mockChecks } from "../../lib/s3.mjs";
import { MOCK_VMS, MOCK_NETWORKS } from "../../../fixtures.js";

const LOAD = "#theme=dark&tab=environment&focus=1";
const J = (x) => JSON.stringify(x);
/** Poll `fn` (async, returns truthy) every `step` ms for up to `ms`; returns the last value. */
const until = async (wait, fn, ms, step = 200) => { let v; for (const t0 = Date.now(); !(v = await fn()) && Date.now() - t0 < ms; await wait(step)); return v; };
const stats = async (ev) => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.() ?? null)`));
const heads = async (ev) => (await stats(ev))?.heads ?? null;
/** (R13-4) The drawn counts of the flow point sets: only the heads' (bloom, plain) may be there. */
const parts = async (ev) => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneQuality?.look?.()?.gfx?.bloom?.parts ?? null)`));
const headsOnly = (p) => Boolean(p) && Object.keys(p).every((k) => k === "bloom" || k === "plain");
const pull = async (ev) => (await stats(ev))?.pull ?? null;
const netOf = (name) => MOCK_NETWORKS.find((n) => n.name === name);
/** The lane key of a fixture network, by name. */
const laneKey = (name) => `net:${netOf(name).uuid}`;
/** Focus a lane's label and press U (the map region's own key, ruling P3-K). */
const pressU = async (s3, key) => { await s3.ev(`(document.querySelector('.s3-lbl[data-key="${key}"]')?.focus({ preventScroll: true }), true)`); await s3.key("u"); };
/** The fixture guests with a NIC on a network (by name), from the FIXTURE (not the code under test). */
const membersOf = (name) => MOCK_VMS.filter((v) => (v.networks ?? []).some((x) => (x.network ?? "") === name || x.network_uuid === netOf(name).uuid)).map((v) => v.name);

test("P3 T10: measured flows with a rate band each, no trails; job and control flows no band", mockChecks(
	"P3 T10 (R13-4: no trails): a guest's measured send or receive and the control flow (moving: the ops lock held) both draw heads, and no flow draws a trail point",
	"P3 T10: each measured flow has one of the three rate bands (its speed), the job and control flows none"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	await s3.go(LOAD);
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, window.__mock.misc.lock = { held: true }, document.dispatchEvent(new Event("vmh:refresh")), true)`);
	// a measured flow with a fresh figure, and the control flow moving (the lock known held)
	const flows = await until(wait, async () => { const f = (await s3.sceneFlows()) ?? []; return f.some((x) => x.kind === "net" && x.active && !x.aged) && f.some((x) => x.key === "flow:control" && x.active) ? f : null; }, 30_000, 500) ?? (await s3.sceneFlows());
	// (R13-4) a step in which a measured flow's heads and the control flow's heads both fly, with only the heads' point sets drawing
	const tl = await until(wait, async () => { const t = await heads(ev); const c = t?.flows?.find((f) => f.key === "flow:control"); return t && c?.heads > 0 && t.flows.some((f) => f.key.startsWith("flow:net-") && f.heads > 0) ? t : null; }, 15_000) ?? await heads(ev);
	const byKey = new Map((tl?.flows ?? []).map((f) => [f.key, f]));
	const moving = (tl?.flows ?? []).filter((f) => f.key.startsWith("flow:net-") && f.heads > 0).map((f) => f.key);
	const p = await parts(ev);
	check("P3 T10 (R13-4: no trails): a guest's measured send or receive and the control flow (moving: the ops lock held) both draw heads, and no flow draws a trail point",
		Boolean(tl) && moving.length > 0 && byKey.get("flow:control")?.heads > 0 && (tl.flows ?? []).every((f) => !("trail" in f)) && headsOnly(p),
		J({ moving, control: byKey.get("flow:control") ?? null, parts: p }));
	const bands = new Set(["slow", "steady", "fast"]);
	const net = (flows ?? []).filter((f) => f.kind === "net" && !f.aged), other = (flows ?? []).filter((f) => f.kind !== "net");
	check("P3 T10: each measured flow has one of the three rate bands (its speed), the job and control flows none",
		net.length > 0 && net.every((f) => bands.has(f.band) && !("trail" in f)) && other.length > 0 && other.every((f) => f.band === null && !("trail" in f)),
		J({ net: net.map((f) => [f.key, f.mib, f.band]), other: other.map((f) => [f.key, f.band]) }));
	await ev(`(window.__mock.misc.lock = { held: false }, true)`);
});

test("P3 T10: aged (past 3 min, within the adaptive limit): no band, still moving; stale (past the limit): drawn no more and stopped", mockChecks(
	"P3 T10: a sample past 3 min but within the adaptive limit has no band, and its flow still moves (dimmed and slowed, as Task 21 ruled; ruling T10-Q1)",
	"P3 T10: a stale flow (its sample past the adaptive limit) is drawn no more and stops"), async ({ s3, check }) => {
	test.setTimeout(150_000);
	const { ev, wait } = s3;
	// The whole fleet (29 guests): the vm-stats round is about 290 s, so a sample can be past 3 min and still within the adaptive limit
	// (max(3 min, 2 x the round)), as in Task 21's check.
	await s3.go(LOAD);
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, window.__mock.misc.lock = { held: false }, true)`);
	const net = async () => ((await s3.sceneFlows()) ?? []).filter((f) => f.kind === "net");
	const first = await until(wait, async () => (await net()).find((f) => f.mib > 0.05 && !f.aged) ?? null, 25_000, 500);
	const vm = first?.vm ?? null, mine = async () => (await net()).filter((f) => f.vm === vm);
	// its heads are drawn while fresh (the positive half; R13-4: was its trail)
	const freshT = await until(wait, async () => { const t = await heads(ev); return (t?.flows ?? []).some((f) => f.key === first?.key && f.heads > 0) ? t : null; }, 10_000);
	await ev(`window.__mock.shiftClock(200_000)`);
	const aged = await until(wait, async () => { const x = await mine(); return x.length && x.every((f) => f.aged) ? x : null; }, 8000, 300) ?? await mine();
	// a few steps later: its particles fly (heads)
	const agedT = await until(wait, async () => { const t = await heads(ev); const f = (t?.flows ?? []).filter((y) => aged.some((a) => a.key === y.key)); return f.length && f.some((y) => y.heads > 0) ? f : null; }, 8000) ?? [];
	check("P3 T10: a sample past 3 min but within the adaptive limit has no band, and its flow still moves (dimmed and slowed, as Task 21 ruled; ruling T10-Q1)",
		Boolean(vm) && Boolean(freshT) && aged.length > 0 && aged.every((f) => f.aged && f.active && f.band === null) && agedT.length > 0 && agedT.some((f) => f.heads > 0),
		J({ vm, first, aged: aged.map((f) => [f.key, f.band, f.rate]), agedT }));
	// past the adaptive limit (about 580 s for 29 guests): stale, the flow is gone and nothing of it is drawn
	await ev(`window.__mock.shiftClock(420_000)`);
	const gone = await until(wait, async () => ((await mine()).length === 0 ? [] : null), 8000, 300);
	// and the renderer draws nothing of it: none of its flows is in the last step's record (no head)
	const keys = new Set(aged.map((f) => f.key));
	const goneT = await until(wait, async () => { const t = await heads(ev); return t && !(t.flows ?? []).some((f) => keys.has(f.key)) ? t : null; }, 8000);
	check("P3 T10: a stale flow (its sample past the adaptive limit) is drawn no more and stops",
		Boolean(first) && keys.size > 0 && Array.isArray(gone) && Boolean(goneT),
		J({ left: await mine(), drawn: (await heads(ev))?.flows?.filter((f) => keys.has(f.key)) ?? null }));
	await ev(`window.__mock.shiftClock(-620_000)`);
});

test("P3 T10: reduced motion draws no particle; the legend gives the three bands in words and glyphs", mockChecks(
	"P3 T10: reduced motion (the map's motion switch) draws no particle; motion back on draws heads again",
	"P3 T10: the legend lists the three rate bands, each with its own glyph and word (not colour alone)"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	await s3.go(LOAD);
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, true)`);
	const on1 = await until(wait, async () => { const t = await heads(ev); return t?.heads > 0 ? t : null; }, 30_000, 500);
	await ev(`(document.querySelector("#s3-motion").click(), true)`);
	await wait(800);
	const off = await heads(ev), offStats = await s3.statsOnce();
	await ev(`(document.querySelector("#s3-motion").click(), true)`);
	const on2 = await until(wait, async () => { const t = await heads(ev); return t?.heads > 0 ? t : null; }, 15_000, 300);
	check("P3 T10: reduced motion (the map's motion switch) draws no particle; motion back on draws heads again",
		Boolean(on1) && off?.heads === 0 && offStats?.particles === 0 && Boolean(on2),
		J({ on1: on1 ? { heads: on1.heads } : null, off: off ? { heads: off.heads } : null, offParticles: offStats?.particles ?? null, on2: Boolean(on2) }));
	const leg = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#s3-legend .s3-leg.band")].map((e) => ({ glyph: e.querySelector(".s3-glyph")?.textContent ?? "", word: e.textContent.trim(), title: e.title })))`));
	check("P3 T10: the legend lists the three rate bands, each with its own glyph and word (not colour alone)",
		leg.length === 3 && new Set(leg.map((x) => x.glyph)).size === 3 && leg.every((x) => x.glyph && /slow|steady|fast/.test(x.word)) && /slow/.test(leg[0].word) && /steady/.test(leg[1].word) && /fast/.test(leg[2].word),
		J(leg));
});

test("P3 T10: pull a lane forward: one tray rises, the NIC note, the urgent chip outside it, Esc puts it back, the camera stays", mockChecks(
	"P3 T10: U on a lane's focused label pulls it forward: its tray and the guests standing on it rise 0.8, every other tray and guest stays on the floor",
	"P3 T10: a pulled lane gives each multi-NIC guest in its focus the note 'nic 0 · <net> / nic 1 · <net>' (the reported device numbers, as the Inspector names them, from data), and a one-NIC guest none",
	"P3 T10: the urgent chip counts the urgent guests outside the pulled lane (distinct, by the fixture's membership), and its list names them",
	"P3 T10: Esc puts the pulled lane back (one step of the map's Esc chain): every tray and guest on the floor, no note, the focus off",
	"P3 T10: pulling a lane and putting it back never moves the camera"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	await s3.go(LOAD);
	const bk = laneKey("backend");
	const cam0 = (await stats(ev))?.camera?.matrix ?? null;
	await pressU(s3, bk);
	const p = await until(wait, async () => { const x = await pull(ev); return x?.key === bk && Math.abs((x.trays?.[bk] ?? 0) - 0.8) < 0.01 ? x : null; }, 4000, 100) ?? await pull(ev);
	// the guests placed on the backend tray, from the scene's own layout (sceneStats blocks) cross-checked with the fixture's primaries:
	// db-01, db-02 and cache-01 stand on it (their first NIC is on backend); web-0x and gw-01 have their primary elsewhere
	const st = await stats(ev), keyOf = (n) => st?.blocks?.find((b) => b.name === n)?.key;
	const onTray = ["db-01", "db-02", "cache-01"].map(keyOf), stays = ["web-01", "gw-01", "orch-01", "log-01"].map(keyOf);
	const others = Object.entries(p?.trays ?? {}).filter(([k]) => k !== bk);
	check("P3 T10: U on a lane's focused label pulls it forward: its tray and the guests standing on it rise 0.8, every other tray and guest stays on the floor",
		p?.key === bk && p.lift === 0.8 && others.length > 0 && others.every(([, y]) => Math.abs(y) < 0.001) && onTray.every((k) => k && Math.abs((p.raised?.[k] ?? 0) - 0.8) < 0.01)
		&& stays.every((k) => k && !(k in (p.raised ?? {}))) && Object.keys(p.raised ?? {}).length === 3,
		J({ p, onTray, stays }));
	const notes = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll(".s3-lbl.vm")].map((b) => ({ n: b.querySelector(".n")?.textContent, nic: b.querySelector(".nic")?.textContent ?? null, aria: b.getAttribute("aria-label") ?? "" })).filter((x) => x.nic !== null || /network cards: /.test(x.aria)))`));
	const noteOf = (n) => notes.find((x) => x.n === n)?.nic ?? null;
	// (fix: the label's aria-label is its accessible name, so the note must be in it too, or a screen reader never hears it)
	const ariaHas = (n) => (notes.find((x) => x.n === n)?.aria ?? "").includes(noteOf(n) ?? "\u0000");
	check("P3 T10: a pulled lane gives each multi-NIC guest in its focus the note 'nic 0 · <net> / nic 1 · <net>' (the reported device numbers, as the Inspector names them, from data), and a one-NIC guest none",
		noteOf("web-01") === "nic 0 · dmz / nic 1 · backend" && noteOf("db-01") === "nic 0 · backend / nic 1 · storage" && noteOf("gw-01") === "nic 0 · lan / nic 1 · agents-alpha / nic 2 · backend"
		&& noteOf("cache-01") === null && noteOf("orch-01") === null && noteOf("log-01") === null
		&& ["web-01", "db-01", "gw-01"].every(ariaHas) && notes.every((x) => x.nic !== null || !/network cards: /.test(x.aria)),
		J(notes));
	// the chip: urgent guests (a fault-level block: coral shell) with no NIC on backend, from the fixture's membership
	const urgent = (st?.blocks ?? []).filter((b) => b.look?.shellRole === "error").map((b) => b.name), inLane = new Set(membersOf("backend"));
	const want = urgent.filter((n) => !inLane.has(n)).sort();
	const chip = JSON.parse(await ev(`JSON.stringify((() => { const c = document.querySelector("#env-urgent"); return c ? { hidden: c.hidden, text: c.textContent.trim(), list: [...document.querySelectorAll("#env-urgent-list .env-urgent-name")].map((e) => e.textContent) } : null; })())`));
	const chipN = Number((chip?.text ?? "").match(/^(\d+)/)?.[1] ?? NaN);
	check("P3 T10: the urgent chip counts the urgent guests outside the pulled lane (distinct, by the fixture's membership), and its list names them",
		urgent.length >= 2 && want.length >= 1 && want.length < urgent.length && chip?.hidden === false && chipN === want.length && /urgent outside focus/.test(chip.text)
		&& J([...(chip.list ?? [])].sort()) === J(want),
		J({ urgent, want, chip }));
	// Esc from the map (the stage focused): the chain's lane step puts it back
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`);
	await s3.key("Escape");
	const back = await until(wait, async () => { const x = await pull(ev); return x && x.key === null && Object.values(x.trays ?? {}).every((y) => Math.abs(y) < 0.001) && Object.keys(x.raised ?? {}).length === 0 ? x : null; }, 4000, 100) ?? await pull(ev);
	const after = await stats(ev);
	const nicLeft = await ev(`document.querySelectorAll(".s3-lbl.vm .nic").length`);
	check("P3 T10: Esc puts the pulled lane back (one step of the map's Esc chain): every tray and guest on the floor, no note, the focus off",
		Boolean(back) && back.key === null && nicLeft === 0 && after?.focus?.active === false && !(after.focus.modes ?? []).includes("lane"),
		J({ back, nicLeft, focus: after?.focus ?? null }));
	check("P3 T10: pulling a lane and putting it back never moves the camera", Array.isArray(cam0) && J(cam0) === J(after?.camera?.matrix ?? null), J({ cam0, cam1: after?.camera?.matrix ?? null }));
});

test("P3 T10: the rise takes 620 ms (motion on) and is at once under reduced motion; the lane card's toggle pulls and puts back", mockChecks(
	"P3 T10: with motion on the tray is part-way up during the 620 ms rise and at 0.8 after it",
	"P3 T10: under reduced motion the pulled tray stands at 0.8 on the first drawn frame (no rise played)",
	"P3 T10: the lane card's 'Pull forward' toggle (aria-pressed) pulls the lane and, pressed again, puts it back"), async ({ s3, check }) => {
	const { ev, wait } = s3;
	await s3.go(LOAD);
	const bk = laneKey("backend");
	// sample the tray's height every animation frame for 900 ms from the key press (in the page, so the samples are frame-exact)
	await ev(`(document.querySelector('.s3-lbl[data-key="${bk}"]')?.focus({ preventScroll: true }), true)`);
	const samples = JSON.parse(await ev(`(async () => { const out = [], t0 = performance.now();
		document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true, cancelable: true }));
		while (performance.now() - t0 < 900) { await new Promise((r) => requestAnimationFrame(r)); const p = window.__mock.sceneStats?.()?.pull; out.push([Math.round(performance.now() - t0), p?.trays?.["${bk}"] ?? null]); }
		return JSON.stringify(out); })()`));
	const mid = samples.filter(([t, y]) => t > 80 && t < 520 && y !== null && y > 0.02 && y < 0.78), end = samples.filter(([t]) => t > 700);
	// (fix: the duration pinned) it reaches 0.8 (within 0.001) no earlier than 560 ms after the key and stays there: a shorter rise fails
	const top = samples.find(([, y]) => y !== null && Math.abs(y - 0.8) < 0.001)?.[0] ?? null;
	check("P3 T10: with motion on the tray is part-way up during the 620 ms rise and at 0.8 after it",
		mid.length >= 3 && end.length > 0 && end.every(([, y]) => Math.abs(y - 0.8) < 0.01) && top !== null && top >= 560 && top <= 800, J({ mid: mid.length, top, first: samples.slice(0, 4), end: end.slice(-2) }));
	await s3.key("Escape"); await wait(800);
	// reduced motion: the map's motion switch off, then U: the first drawn frame already shows the final height
	await ev(`(document.querySelector("#s3-motion").click(), true)`); await wait(300);
	await ev(`(document.querySelector('.s3-lbl[data-key="${bk}"]')?.focus({ preventScroll: true }), true)`);
	const rm = JSON.parse(await ev(`(async () => { document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true, cancelable: true }));
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return JSON.stringify(window.__mock.sceneStats?.()?.pull ?? null); })()`));
	check("P3 T10: under reduced motion the pulled tray stands at 0.8 on the first drawn frame (no rise played)", rm?.key === bk && Math.abs((rm.trays?.[bk] ?? 0) - 0.8) < 0.01, J(rm));
	await s3.key("Escape"); await wait(300);
	await ev(`(document.querySelector("#s3-motion").click(), true)`); await wait(300);
	// the lane card's toggle
	await ev(`(document.querySelector('.s3-lbl[data-key="${bk}"]')?.click(), true)`); await wait(400);
	const b1 = await ev(`(() => { const b = document.querySelector("#s3-pull-btn"); if (!b) return null; const was = b.getAttribute("aria-pressed"); b.click(); return was; })()`);
	const on = await until(wait, async () => { const x = await pull(ev); return x?.key === bk ? x : null; }, 3000, 100);
	const pressed = await ev(`document.querySelector("#s3-pull-btn")?.getAttribute("aria-pressed") ?? null`);
	await ev(`(document.querySelector("#s3-pull-btn")?.click(), true)`);
	const offP = await until(wait, async () => { const x = await pull(ev); return x && x.key === null ? x : null; }, 3000, 100);
	check("P3 T10: the lane card's 'Pull forward' toggle (aria-pressed) pulls the lane and, pressed again, puts it back",
		b1 === "false" && Boolean(on) && pressed === "true" && Boolean(offP), J({ b1, on: on?.key ?? null, pressed, off: offP ? offP.key : "not put back" }));
});
