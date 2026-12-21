// c1-layers.spec.mjs: CATCH-UP 1 (the phase 3 branch feat/atlas-p3 at 3d14cd2): ui-test.mjs's section "budget: Layers open on
// Environment" (head lines 1998-2072), added by Atlas P3 Task 6 (5a618b1, a4ad863) after the port's base dfd9347. Ported verbatim
// with Task 4's budget helpers (p2-helpers.mjs t4: t4load, t4window, t4counts, t4sum, t4over, t4show).
//
// NEEDS THE PHASE 3 CONSOLE: the Layers controller (web/scene3d.js layersOpen, the mock's layersState, layersVariant, layersDelay,
// layersRetry, failGet, replaceVm) exists only on feat/atlas-p3 from 464f60b on. Against an older agent/web these checks fail at the
// first one (no Layers controller); that is expected until the port meets the phase 3 code. They are neither skipped nor marked
// test.fail on purpose: a skip would hide them once the code is there.
//
// Every wait here MEASURES (as the other budget checks): two real 60 s windows, 65 s hidden, the 2 s after opening (one read at once),
// the 4 s for a held reply to arrive late, the 1.5 s of the retry and the 2 s fleet re-reads (a state that must NOT change in some
// cases). About 3.5 minutes of real time, so the test has its own timeout.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { t4 } from "./p2-helpers.mjs";

test("budget: Layers open on Environment", mockChecks(
	"layers: Layers opens on a guest's uuid and reads the metrics view at once (one read), with the six series of that uuid and points=120",
	"layers: open on Environment for 120 s: at most 30 requests in each minute, metrics reads at most 1 a minute plus one per pair change (1 change in the first minute, none in the second), and the refresh does run",
	"layers (T6-B): the minute's Layers read displaces the scene's next vm-stats read: the vm-stats reads either side of it are about 20 s apart (one tick skipped), not 10 s",
	"layers: after the pair change the controller holds the new pair's answer (both uuids, twelve series)",
	"layers: 0 requests while hidden for 65 s with Layers open (the minute's refresh included)",
	"layers: an older pair's reply delivered after the newer pair's is refused: the controller keeps {A, B}'s answer and counts one stale reply",
	"layers: a failed read (the broker's { error }) through the retry: ok false, the last good answer kept with its read time, the pair unchanged",
	"layers (009-02): a rename with the same uuid keeps the pair (ok); a failed fleet read gives unverified; a same-name replacement (new uuid) gives gone for the old uuid",
	"layers: closing Layers stops its reads (state open false)"), async ({ con, check }) => {
	test.setTimeout(330_000);
	const { ev, wait } = con;
	const { t4counts, t4sum, t4show, t4load, t4window, t4over } = t4(con, check);
	const META = "/api/view/metrics";
	const lstate = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.layersState?.() ?? null)`));
	await t4load("theme=atlas&tab=environment&dock=agent&running=0");
	const ids = JSON.parse(await ev(`JSON.stringify((window.__mock.sceneStats()?.candidates ?? []).map((c) => c.id).filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)))`));
	const [A, B, C] = ids;
	await ev(`(window.__mock.calls.length = 0, true)`);
	const opened = await ev(`Boolean(window.__mock.layersOpen?.(${JSON.stringify({ a: A ?? null, b: null })}))`);
	await wait(2000); // (measures: the read at open is ONE read; the count is taken after 2 s)
	const s0 = await lstate(), atOpen = await t4counts();
	const q0 = new URLSearchParams(String((await ev(`window.__mock.metricsLog.at(-1) ?? ""`)) ?? "").slice(1));
	const six = ["cpu", "mem_used_mib", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps"].map((m) => `vm.${A}.${m}`).join(",");
	check("layers: Layers opens on a guest's uuid and reads the metrics view at once (one read), with the six series of that uuid and points=120",
		opened && ids.length >= 3 && (atOpen[META] ?? 0) === 1 && q0.get("series") === six && q0.get("points") === "120" && s0?.open === true && s0.pair?.a === A && s0.ok === true && s0.uuids?.join() === A,
		`opened ${opened} · ${ids.length} uuids · metrics at open ${atOpen[META] ?? 0} · query ${q0.toString().slice(0, 80)} · state ${JSON.stringify(s0)?.slice(0, 200)}`);
	if (!opened) return; // (as the runner: the rest needs Layers; the fixture then prints the rest as "not reached")
	const w1 = await t4window(60_000, async () => { await wait(20_000); await ev(`window.__mock.layersOpen(${JSON.stringify({ a: A, b: B })})`); });
	const s1 = await lstate();
	const w2 = await t4window();
	// (the builder's ruling T6-B: the minute's Layers read DISPLACES the scene's next vm-stats read, so Layers adds nothing to the idle
	// minute; the base console already reaches 30 in some 60 s windows) In minute 2 the two vm-stats reads around the metrics read
	// are one skipped tick apart (about 20 s, never the usual 10 s).
	const w2calls = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.map((c) => [c.at, c.path.split("?")[0]]))`));
	const tm = w2calls.find(([, p]) => p === META)?.[0] ?? null, vs = w2calls.filter(([, p]) => p === "/api/view/vm-stats").map(([t]) => t);
	const before = tm === null ? null : vs.filter((t) => t <= tm).at(-1) ?? null, after = tm === null ? null : vs.find((t) => t > tm) ?? null;
	const rest = (c) => t4over(Object.fromEntries(Object.entries(c).filter(([p]) => p !== META)));
	check("layers: open on Environment for 120 s: at most 30 requests in each minute, metrics reads at most 1 a minute plus one per pair change (1 change in the first minute, none in the second), and the refresh does run",
		t4sum(w1) <= 30 && t4sum(w2) <= 30 && t4sum(w1) >= 15 && t4sum(w2) >= 15 && (w1[META] ?? 0) >= 1 && (w1[META] ?? 0) <= 2 && (w2[META] ?? 0) === 1 && rest(w1).length === 0 && rest(w2).length === 0,
		`minute 1: ${t4sum(w1)} (metrics ${w1[META] ?? 0}) · minute 2: ${t4sum(w2)} (metrics ${w2[META] ?? 0})${rest(w1).length || rest(w2).length ? ` · over: ${[...rest(w1), ...rest(w2)].join(", ")}` : ""} · ${t4show(w2)}`);
	check("layers (T6-B): the minute's Layers read displaces the scene's next vm-stats read: the vm-stats reads either side of it are about 20 s apart (one tick skipped), not 10 s",
		tm !== null && before !== null && after !== null && after - before >= 15_000, `metrics at ${tm === null ? "none" : "+" + Math.round((tm - w2calls[0][0]) / 1000) + " s"} · vm-stats either side ${before === null || after === null ? "missing" : Math.round((after - before) / 1000) + " s apart"} · vm-stats in minute 2: ${vs.length}`);
	check("layers: after the pair change the controller holds the new pair's answer (both uuids, twelve series)", s1?.ok === true && s1.pair?.a === A && s1.pair?.b === B && s1.uuids?.join() === `${A},${B}`, JSON.stringify(s1)?.slice(0, 200));
	await ev(`window.__mock.setHidden(true)`); await wait(3000); // (measures, as the runner: hidden settles before the window)
	const h = await t4window(65_000);
	check("layers: 0 requests while hidden for 65 s with Layers open (the minute's refresh included)", t4sum(h) === 0, `${t4sum(h)} calls: ${t4show(h)}`);
	await ev(`window.__mock.setHidden(false)`); await wait(3000); // (the runner's settle after showing again: the catch-up reads pass)
	// Reverse-order delivery (review focus 2 at data level): the reply for {A, C} is held 2.5 s, the one for {A, B} asked right after
	// it comes at once; the late {A, C} reply must be refused.
	const staleBefore = (await lstate())?.stale ?? 0;
	await ev(`window.__mock.layersDelay?.([2500, 0]) ?? false`);
	await ev(`(window.__mock.layersOpen(${JSON.stringify({ a: A, b: C })}), window.__mock.layersOpen(${JSON.stringify({ a: A, b: B })}), true)`);
	await wait(4000); // (measures: the held reply arrives late, 2.5 s after its request; the state is read after it)
	const s2 = await lstate();
	check("layers: an older pair's reply delivered after the newer pair's is refused: the controller keeps {A, B}'s answer and counts one stale reply",
		s2?.ok === true && s2.pair?.b === B && s2.uuids?.join() === `${A},${B}` && (s2.stale ?? 0) - staleBefore === 1, `stale ${staleBefore} → ${s2?.stale} · ${JSON.stringify(s2)?.slice(0, 200)}`);
	// The controller's failure path and the retry (R9-A: "not read · try again" keeps the last good plates), then the endings (R9-B)
	// through the fleet model: a rename keeps the pair, a failed fleet read leaves it unverified, a same-name replacement ends it.
	await ev(`(window.__mock.layersVariant.v = "error", true)`);
	const retried = await ev(`Boolean(window.__mock.layersRetry?.())`); await wait(1500); // (the runner's 1.5 s: the retry's failed reply is taken)
	const s4 = await lstate();
	await ev(`(window.__mock.layersVariant.v = "staggered", true)`);
	check("layers: a failed read (the broker's { error }) through the retry: ok false, the last good answer kept with its read time, the pair unchanged",
		retried && s4?.ok === false && s4.lastGoodAt !== null && s4.lastGoodAt === s2?.at && s4.pair?.b === B, JSON.stringify(s4)?.slice(0, 220));
	const refreshFleet = async () => { await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(2000); }; // (the runner's 2 s per re-read: "keeps" is read after it)
	await ev(`window.__mock.renameVmUuid(${JSON.stringify(B)}, "t6-renamed-01")`); await refreshFleet();
	const sRen = await lstate();
	await ev(`window.__mock.failGet("/api/view/vms", 502)`); await refreshFleet();
	const sFail = await lstate();
	await ev(`window.__mock.failGet("/api/view/vms", 0)`);
	const nu = await ev(`window.__mock.replaceVm(${JSON.stringify(B)})`); await refreshFleet();
	const sGone = await lstate();
	check("layers (009-02): a rename with the same uuid keeps the pair (ok); a failed fleet read gives unverified; a same-name replacement (new uuid) gives gone for the old uuid",
		sRen?.ended === "ok" && sRen.pair?.b === B && sFail?.ended === "unverified" && typeof nu === "string" && nu !== B && sGone?.ended === "gone",
		`rename ${sRen?.ended} · fleet failed ${sFail?.ended} · replaced (${nu === B ? "same uuid" : "new uuid"}) ${sGone?.ended}`);
	await ev(`window.__mock.layersClose?.() ?? false`);
	const s3 = await lstate();
	check("layers: closing Layers stops its reads (state open false)", s3?.open === false, JSON.stringify(s3)?.slice(0, 120));
});
