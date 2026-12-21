// c2-layers.spec.mjs: CATCH-UP 2 (integration 1 of the phase 3 branch, integ/p3-1): ui-test.mjs's two Layers sections as they stand
// after Task 6's fix rounds 1 and 2 (937e895, abc41cd: fix/p3-t6-r1) merged with Task 7's fix rounds (ec2f387, 491db93), the lead's
// ruling T6-B (fa2edc1: the cap of 30 holds for ANY sliding 60 s window) and the integration's own M2 step (Layers closed first):
//   "budget: Layers open on Environment"            ui-test.mjs lines 2002-2126 at integ/p3-1 (13 checks)
//   "layers: pending before mount and while hidden" ui-test.mjs lines 2135-2167 at integ/p3-1 (2 checks)
// This file REPLACES catch-up 1's c1-layers.spec.mjs, whose section ui-test.mjs has since changed (three names renamed or replaced,
// the reverse-order check rewritten with a 12 s held reply after Task 7's coalesced pair-change reads).
//
// Ported verbatim (generated from the old sections, then checked by hand): the same expressions, the same order. Every wait is the
// old runner's and is KEPT: these checks count requests in real time windows (two and three minutes, 65 s hidden, 25 s after a close),
// time a held reply (12 s, read after 14.5 s), or read a state that must NOT change in the runner's time (the retry's 1.5 s, the fleet
// re-reads' 2 s, the hide and show within the 15 s wake floor). The old key() waited 120 ms after each key: key120 does the same.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { t4, key120 as k120 } from "./p2-helpers.mjs";

test("budget: Layers open on Environment", mockChecks(
	"layers: Layers opens on a guest's uuid and reads the metrics view at once (one read), with the six series of that uuid and points=120",
	"layers: a pair change reads the metrics view once, at once",
	"layers: open on Environment for 180 s with no pair change: at most 30 requests in ANY sliding 60 s window (ruling T6-B), at most 1 metrics read a minute and the refresh runs (2 or 3 in 180 s), every other path within its ceiling",
	"layers (T6-B): each minute's Layers read displaces the scene's next vm-stats read: the vm-stats reads either side of it are about 20 s apart (one tick skipped), not 10 s",
	"layers: after the pair change the controller holds the new pair's answer (both uuids, twelve series)",
	"layers: 0 requests while hidden for 65 s with Layers open (the minute's refresh included)",
	"layers: an older pair's reply delivered after the newer pair's is refused: the controller keeps {A, B}'s answer and counts one stale reply",
	"layers: a failed read (the broker's { error }) through the retry: ok false, the last good answer kept with its read time, the pair unchanged",
	"layers (009-02): a rename with the same uuid keeps the pair (ok); a failed fleet read gives unverified; a same-name replacement (new uuid) ends the comparison: the pair is then exactly { A, null }, reading ok (never the new uuid)",
	"layers (M4): after a direct read, a hide and show within 15 s reads no Layers again (1 metrics read in all); a bare refresh event while a direct read is in flight starts no second one (1)",
	"layers (M2): Layers opened and closed at once: the scene's next vm-stats tick is not given up (a vm-stats read within about 11 s)",
	"layers (M1): opened with the band collapsed: no read and the state says pending (not read yet); shown again: one read within about 3 s and the answer taken",
	"layers: closing Layers stops its reads (state open false)"), async ({ con, context, check }) => {
	test.setTimeout(480_000);
	const { ev, wait } = con;
	const uh = uiHelpers(con, { context }), key120 = k120(con);
	const { t4counts, t4sum, t4show, t4load, t4window, t4over } = t4(con, check);
	const META = "/api/view/metrics";
	const lstate = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.layersState?.() ?? null)`));
	await t4load("theme=atlas&tab=environment&dock=agent&running=0");
	const ids = JSON.parse(await ev(`JSON.stringify((window.__mock.sceneStats()?.candidates ?? []).map((c) => c.id).filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)))`));
	const [A, B, C] = ids;
	await ev(`(window.__mock.calls.length = 0, true)`);
	const opened = await ev(`Boolean(window.__mock.layersOpen?.(${JSON.stringify({ a: A ?? null, b: null })}))`);
	await wait(2000);
	const s0 = await lstate(), atOpen = await t4counts();
	const q0 = new URLSearchParams(String((await ev(`window.__mock.metricsLog.at(-1) ?? ""`)) ?? "").slice(1));
	const six = ["cpu", "mem_used_mib", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps"].map((m) => `vm.${A}.${m}`).join(",");
	check("layers: Layers opens on a guest's uuid and reads the metrics view at once (one read), with the six series of that uuid and points=120",
		opened && ids.length >= 3 && (atOpen[META] ?? 0) === 1 && q0.get("series") === six && q0.get("points") === "120" && s0?.open === true && s0.pair?.a === A && s0.ok === true && s0.uuids?.join() === A,
		`opened ${opened} · ${ids.length} uuids · metrics at open ${atOpen[META] ?? 0} · query ${q0.toString().slice(0, 80)} · state ${JSON.stringify(s0)?.slice(0, 200)}`);
	if (!opened) return;
	// A pair change reads once, at once (outside the measured window below).
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersOpen(${JSON.stringify({ a: A, b: B })})`); await wait(3000);
	const pc = await t4counts(), s1 = await lstate();
	check("layers: a pair change reads the metrics view once, at once", (pc[META] ?? 0) === 1, `metrics in the 3 s after the change: ${pc[META] ?? 0}`);
	// (ruling T6-B, the lead's, and fix round 1 I2: the cap of 30 holds for ANY sliding 60 s window) 180 s with Layers open and NO pair
	// change; every call's time comes from the mock's log, and the most calls in any 60 s window starting at any moment of the three
	// minutes is asserted. The minute's Layers read stands in for the scene's next vm-stats read (T6-B), so Layers open adds nothing;
	// the base console alone already reaches 30 in its worst sliding window (Task 3's minute hardware read).
	await ev(`(window.__mock.calls.length = 0, true)`);
	const tw0 = Date.now();
	await wait(180_000);
	const wcalls = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.map((c) => [c.at, c.path.split("?")[0]]))`));
	// The sliding maximum: windows [s, s + 60 s) for s every 250 ms from the window's start to 60 s before its end, and at every
	// call's own time (so no peak between steps is missed).
	const tEnd = tw0 + 180_000, starts = [...Array.from({ length: Math.floor(120_000 / 250) + 1 }, (_, k) => tw0 + k * 250), ...wcalls.map(([t]) => t).filter((t) => t <= tEnd - 60_000)];
	let slideMax = 0, slideAt = 0;
	for (const s0 of starts) { const n = wcalls.filter(([t]) => t >= s0 && t < s0 + 60_000).length; if (n > slideMax) { slideMax = n; slideAt = s0 - tw0; } }
	const minute = (k) => { const c = {}; for (const [t, p] of wcalls) if (t >= tw0 + k * 60_000 && t < tw0 + (k + 1) * 60_000) c[p] = (c[p] ?? 0) + 1; return c; };
	const m = [0, 1, 2].map(minute);
	const rest = (c) => t4over(Object.fromEntries(Object.entries(c).filter(([p]) => p !== META)));
	check("layers: open on Environment for 180 s with no pair change: at most 30 requests in ANY sliding 60 s window (ruling T6-B), at most 1 metrics read a minute and the refresh runs (2 or 3 in 180 s), every other path within its ceiling",
		slideMax <= 30 && m.every((c) => t4sum(c) >= 15 && (c[META] ?? 0) <= 1) && m.reduce((n, c) => n + (c[META] ?? 0), 0) >= 2 && m.every((c) => rest(c).length === 0),
		`sliding 60 s maximum ${slideMax} (window from +${Math.round(slideAt / 1000)} s) · fixed minutes ${m.map((c) => `${t4sum(c)} (metrics ${c[META] ?? 0})`).join(", ")}${m.some((c) => rest(c).length) ? ` · over: ${m.flatMap(rest).join(", ")}` : ""}`);
	// T6-B's mechanism: the vm-stats reads either side of each minute's Layers read are one skipped tick apart (about 20 s, never 10 s).
	const tms = wcalls.filter(([, p]) => p === META).map(([t]) => t), vs = wcalls.filter(([, p]) => p === "/api/view/vm-stats").map(([t]) => t);
	const gaps = tms.map((tm) => { const before = vs.filter((t) => t <= tm).at(-1), after = vs.find((t) => t > tm); return before === undefined || after === undefined ? null : after - before; });
	check("layers (T6-B): each minute's Layers read displaces the scene's next vm-stats read: the vm-stats reads either side of it are about 20 s apart (one tick skipped), not 10 s",
		gaps.length >= 2 && gaps.every((g) => g === null || g >= 15_000) && gaps.some((g) => g !== null), `metrics refreshes at ${tms.map((t) => `+${Math.round((t - tw0) / 1000)} s`).join(", ") || "none"} · vm-stats either side ${gaps.map((g) => (g === null ? "missing (window edge)" : `${Math.round(g / 1000)} s`)).join(", ")} apart`);
	check("layers: after the pair change the controller holds the new pair's answer (both uuids, twelve series)", s1?.ok === true && s1.pair?.a === A && s1.pair?.b === B && s1.uuids?.join() === `${A},${B}`, JSON.stringify(s1)?.slice(0, 200));
	await ev(`window.__mock.setHidden(true)`); await wait(3000);
	const h = await t4window(65_000);
	check("layers: 0 requests while hidden for 65 s with Layers open (the minute's refresh included)", t4sum(h) === 0, `${t4sum(h)} calls: ${t4show(h)}`);
	await ev(`window.__mock.setHidden(false)`); await wait(3000);
	// Reverse-order delivery (review focus 2 at data level): the reply for {A, C} is held 12 s; the read for {A, B} goes out while it
	// is still held and is answered at once, so the late {A, C} reply arrives AFTER the newer read and must be refused while {A, B}'s
	// token is active. (Atlas phase 3 Task 7: a change of an open pair is read by ONE trailing read 400 ms after it and pair-change
	// reads are at most one every 10 s, fix round 1 I2; fix round 2 restores the order: {A, C}'s read leaves first, {A, B}'s 10 s
	// later, and {A, C}'s reply lands about 2 s after that.)
	const staleBefore = (await lstate())?.stale ?? 0;
	const rc0 = await ev(`window.__mock.calls.length`);
	await ev(`window.__mock.layersDelay?.([12_000, 0]) ?? false`);
	await ev(`(window.__mock.layersOpen(${JSON.stringify({ a: A, b: C })}), true)`); await wait(600);
	await ev(`(window.__mock.layersOpen(${JSON.stringify({ a: A, b: B })}), true)`);
	await wait(14_500);
	const s2 = await lstate();
	const rat = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.slice(${rc0}).filter((c) => c.path.startsWith("/api/view/metrics")).map((c) => c.at))`));
	const newerFirst = rat.length >= 2 && rat[1] < rat[0] + 12_000; // ({A, B}'s read went out before {A, C}'s reply was released)
	check("layers: an older pair's reply delivered after the newer pair's is refused: the controller keeps {A, B}'s answer and counts one stale reply",
		newerFirst && s2?.ok === true && s2.pair?.b === B && s2.uuids?.join() === `${A},${B}` && (s2.stale ?? 0) - staleBefore === 1, `reads at +${rat.map((t) => Math.round((t - rat[0]) / 1000)).join(" s, +")} s · stale ${staleBefore} → ${s2?.stale} · ${JSON.stringify(s2)?.slice(0, 200)}`);
	// The controller's failure path and the retry (R9-A: "not read · try again" keeps the last good plates), then the endings (R9-B)
	// through the fleet model: a rename keeps the pair, a failed fleet read leaves it unverified, a same-name replacement ends it.
	await ev(`(window.__mock.layersVariant.v = "error", true)`);
	const retried = await ev(`Boolean(window.__mock.layersRetry?.())`); await wait(1500);
	const s4 = await lstate();
	await ev(`(window.__mock.layersVariant.v = "staggered", true)`);
	check("layers: a failed read (the broker's { error }) through the retry: ok false, the last good answer kept with its read time, the pair unchanged",
		retried && s4?.ok === false && s4.lastGoodAt !== null && s4.lastGoodAt === s2?.at && s4.pair?.b === B, JSON.stringify(s4)?.slice(0, 220));
	const refreshFleet = async () => { await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(2000); };
	await ev(`window.__mock.renameVmUuid(${JSON.stringify(B)}, "t6-renamed-01")`); await refreshFleet();
	const sRen = await lstate();
	await ev(`window.__mock.failGet("/api/view/vms", 502)`); await refreshFleet();
	const sFail = await lstate();
	await ev(`window.__mock.failGet("/api/view/vms", 0)`);
	const nu = await ev(`window.__mock.replaceVm(${JSON.stringify(B)})`); await refreshFleet();
	const sGone = await lstate();
	check("layers (009-02): a rename with the same uuid keeps the pair (ok); a failed fleet read gives unverified; a same-name replacement (new uuid) ends the comparison: the pair is then exactly { A, null }, reading ok (never the new uuid)",
		// (Atlas phase 3 Task 7: the view now ACTS on "gone": it ends the comparison, keeping the primary alone with "Guest no longer in
		// current inventory" (R9-B), so the controller then holds exactly { A, null } and its own ending reads "ok"; never the new uuid)
		sRen?.ended === "ok" && sRen.pair?.b === B && sFail?.ended === "unverified" && typeof nu === "string" && nu !== B
		&& sGone?.open === true && sGone.pair?.a === A && sGone.pair.b === null && sGone.ended === "ok",
		`rename ${sRen?.ended} · fleet failed ${sFail?.ended} · replaced (${nu === B ? "same uuid" : "new uuid"}) ${sGone?.ended}, pair ${JSON.stringify(sGone?.pair)}`);
	// (fix round 1, M4) A direct read (the retry) stamps the scheduler's job: a hide and show within the wake floor (15 s) reads no Layers
	// again; and a bare "refresh everything" visibilitychange while a direct read is still in flight starts no second Layers read.
	await wait(2000);
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersRetry()`); await wait(2000);
	await ev(`window.__mock.setHidden(true)`); await wait(3000); await ev(`window.__mock.setHidden(false)`); await wait(3000);
	const m4a = await t4counts();
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersDelay([2500])`);
	await ev(`(window.__mock.layersRetry(), document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(4000);
	const m4b = await t4counts();
	check("layers (M4): after a direct read, a hide and show within 15 s reads no Layers again (1 metrics read in all); a bare refresh event while a direct read is in flight starts no second one (1)",
		(m4a[META] ?? 0) === 1 && (m4b[META] ?? 0) === 1, `hide/show: metrics ${m4a[META] ?? 0} · refresh event during a read: metrics ${m4b[META] ?? 0}`);
	// (fix round 1, M2) closing Layers right after its read clears the pending vm-stats yield: the next vm-stats tick is not skipped.
	await ev(`(window.__mock.calls.length = 0, true)`);
	// (integration: Layers is still open on { A, null } here, and since Task 7's fix round 1 (I2) a pair change of an open Layers is
	// coalesced into a trailing read 400 ms later, so it is closed first: the open is then a real opening, which reads at once.)
	await ev(`(window.__mock.layersClose(), window.__mock.layersOpen(${JSON.stringify({ a: A, b: C })}), window.__mock.layersClose(), true)`);
	const tc = Date.now(); await wait(25_000);
	const m2calls = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => c.path.startsWith("/api/view/vm-stats")).map((c) => c.at))`));
	const m2first = m2calls.find((t) => t > tc) ?? null;
	check("layers (M2): Layers opened and closed at once: the scene's next vm-stats tick is not given up (a vm-stats read within about 11 s)",
		m2first !== null && m2first - tc <= 11_500, `first vm-stats ${m2first === null ? "none" : `${Math.round((m2first - tc) / 100) / 10} s`} after the close`);
	// (fix round 1, M1) Layers opened while the scene is not on show (band collapsed) reads nothing and says it has not read (pending);
	// shown again, it reads within a couple of seconds (the job catches up), never ageing silently.
	await uh.blur(); await key120("v"); await wait(800);
	const collapsed = await uh.bandNow();
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersOpen(${JSON.stringify({ a: A, b: null })})`); await wait(3000);
	const m1a = await t4counts(), sP = await lstate();
	await key120("v"); await wait(3500);
	const m1b = await t4counts(), sQ = await lstate();
	check("layers (M1): opened with the band collapsed: no read and the state says pending (not read yet); shown again: one read within about 3 s and the answer taken",
		collapsed === "collapsed" && (m1a[META] ?? 0) === 0 && sP?.pending === true && sP.ok === null && (m1b[META] ?? 0) === 1 && sQ?.ok === true && sQ.pending === false,
		`band ${collapsed} · collapsed: metrics ${m1a[META] ?? 0}, pending ${sP?.pending}, ok ${sP?.ok} · shown: metrics ${m1b[META] ?? 0}, pending ${sQ?.pending}, ok ${sQ?.ok}`);
	await ev(`window.__mock.layersClose?.() ?? false`);
	const s3 = await lstate();
	check("layers: closing Layers stops its reads (state open false)", s3?.open === false, JSON.stringify(s3)?.slice(0, 120));
});

test("layers: pending before mount and while hidden", mockChecks(
	"layers (round 2): opened before the scene ever mounted (band collapsed): pending with no read; shown, the scene mounts and the pending read comes within seconds (exactly one), answer taken",
	"layers (round 2): opened while the page is hidden: pending with no read; visible again: exactly one read and the new pair's answer taken"), async ({ con, context, check }) => {
	test.setTimeout(120_000);
	const { ev, wait } = con;
	const uh = uiHelpers(con, { context }), key120 = k120(con);
	const { t4counts, t4sum, t4show, t4load, t4window, t4over } = t4(con, check);
	const META = "/api/view/metrics";
	const lstate = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.layersState?.() ?? null)`));
	await con.go("#theme=atlas&tab=environment&dock=agent&running=0&band=collapsed", { ready: false }); await wait(3000); // (the runner's go(…, 3000): a bare load and its settle; the band collapsed, so the scene never mounts and its jobs never run, which the READY rule would wait for)
	const uu = JSON.parse(await ev(`JSON.stringify(window.__mock.inventory.vms.map((v) => v.uuid).filter(Boolean))`));
	const canvas0 = await ev(`Boolean(document.querySelector("#s3-stage canvas"))`), band0 = await ev(`document.body.dataset.band ?? null`);
	await ev(`(window.__mock.calls.length = 0, true)`);
	const opened = await ev(`Boolean(window.__mock.layersOpen?.(${JSON.stringify({ a: uu[0] ?? null, b: null })}))`);
	await wait(3000);
	const sA = await lstate(), nA = (await t4counts())[META] ?? 0;
	await uh.blur(); await key120("v");
	let canvasAt = 0, readAt = 0;
	const t0 = Date.now();
	while (Date.now() - t0 < 20_000 && !readAt) {
		if (!canvasAt && await ev(`Boolean(document.querySelector("#s3-stage canvas"))`)) canvasAt = Date.now();
		if (((await t4counts())[META] ?? 0) > 0) readAt = Date.now();
		await wait(250);
	}
	await wait(1500);
	const sB = await lstate(), nB = (await t4counts())[META] ?? 0;
	check("layers (round 2): opened before the scene ever mounted (band collapsed): pending with no read; shown, the scene mounts and the pending read comes within seconds (exactly one), answer taken",
		band0 === "collapsed" && !canvas0 && opened && sA?.pending === true && nA === 0 && readAt > 0 && readAt - t0 <= 12_000 && nB === 1 && sB?.ok === true && sB.pending === false,
		`band ${band0} · canvas at load ${canvas0} · pending ${sA?.pending}, reads ${nA} · shown: canvas after ${canvasAt ? Math.round((canvasAt - t0) / 100) / 10 : "—"} s, read after ${readAt ? Math.round((readAt - t0) / 100) / 10 : "—"} s, reads ${nB}, ok ${sB?.ok}`);
	// hidden: open a new pair while the page is hidden
	await ev(`window.__mock.setHidden(true)`); await wait(1000);
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.layersOpen(${JSON.stringify({ a: uu[0] ?? null, b: uu[1] ?? null })})`); await wait(2000);
	const sH = await lstate(), nH = (await t4counts())[META] ?? 0;
	await ev(`window.__mock.setHidden(false)`); await wait(3000);
	const sV = await lstate(), nV = (await t4counts())[META] ?? 0;
	check("layers (round 2): opened while the page is hidden: pending with no read; visible again: exactly one read and the new pair's answer taken",
		sH?.pending === true && nH === 0 && nV === 1 && sV?.ok === true && sV.pending === false && sV.uuids?.length === 2,
		`hidden: pending ${sH?.pending}, reads ${nH} · visible: reads ${nV}, ok ${sV?.ok}, pending ${sV?.pending}, uuids ${sV?.uuids?.length}`);
	await ev(`window.__mock.layersClose?.() ?? false`);
});
