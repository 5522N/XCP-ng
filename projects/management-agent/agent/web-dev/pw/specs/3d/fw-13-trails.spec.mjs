// fw-13-trails.spec.mjs: Atlas phase 3 final fix wave, item 13 (final review I2, Codex limit 1, Task 10 M1): the measured flows.
// PORT-ONLY checks (tools/port-only.json), written before the fix and seen failing first.
// (R13-4, the owner's decision of 2026-12-22 on Codex 013's advice: the trails are dropped. "bloom" and "cap" now read the heads alone
// (scene3d-gfx.js headLook, sceneStats().heads) and their names no longer mention trails; "route" (each trail within a quarter of its
// route) has nothing left to measure and is removed; r13-04-no-trails.spec.mjs asserts that no trail geometry is drawn.)
//   bloom    at High, with measured flows moving, the bloom layer's buffer holds the HEADS (its drawn count equals the heads the stats
//            count in the bloom buffers)
//   cap      near the cap (the test seam sceneQuality.partsCap lowered to 12 points) every live head is drawn up to the cap
//   words    wherever a measured rate is shown it says it is the guest's total across all NICs: the legend's measured-speed section,
//            a measured flow's title (its tooltip and card head), the Layers network plate's domain and the net rx metric's title
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until } from "./fw-helpers.mjs";

const N = {
	bloom: "FW 13 (I2): at High the bloom layer's buffer holds the measured flows' heads (its drawn count equals the heads in the bloom buffers)",
	cap: "FW 13 (T10 M1): near the drawn-point cap every live head is drawn (up to the cap)",
	words: "FW 13 (Codex 010 §4): every place that shows a measured rate says 'guest total across all NICs' (the legend, a measured flow's title, the Layers network plate, the net rx metric's title)",
	// (the check's NAME is kept for parity; since the follow-up it also covers the text alternative's summary and the list's readings under net rx)
};
const LOOK = `JSON.stringify(window.__mock?.sceneQuality?.look?.() ?? null)`;
const STATS = `JSON.stringify(window.__mock.sceneStats?.() ?? null)`;

test("FW 13: the measured heads at High: on the bloom layer, every head drawn near the cap", mockChecks(N.bloom, N.cap), async ({ s3, check }) => {
	test.setTimeout(120_000);
	const { ev, wait } = s3;
	await s3.go("#theme=dark&tab=environment", 0, { quality: "high" });
	await until(wait, async () => { const q = JSON.parse(await ev(LOOK)); return q?.level === "high" && q.env === "ready" && q.gfx?.drawnSince >= 1 ? q : null; }, 20_000);
	const st = await until(wait, async () => { const s = JSON.parse(await ev(STATS)); return s?.heads?.heads > 0 && (s.heads.flows ?? []).some((f) => f.key.startsWith("flow:net-") && f.heads > 0) ? s : null; }, 30_000, 300);
	// (the look and the stats read in ONE evaluate, so both come from the same step)
	const both = JSON.parse(await ev(`JSON.stringify({ q: window.__mock?.sceneQuality?.look?.() ?? null, s: window.__mock.sceneStats?.() ?? null })`));
	const b = both.q?.gfx?.bloom ?? null, s1 = both.s;
	check(N.bloom, Boolean(st) && b?.active === true && s1?.heads?.heads > 0 && b.parts?.bloom === s1.heads.heads,
		J({ bloomActive: b?.active, partsBloom: b?.parts?.bloom, heads: s1?.heads?.heads }));
	// the cap: lowered to 12 drawn points; then every live head up to 12 must be drawn
	await ev(`window.__mock.sceneQuality.partsCap(12)`);
	const capRead = await until(wait, async () => { const s = JSON.parse(await ev(STATS)); const t = s?.heads; return t && t.cap === 12 && t.alive > 0 ? t : null; }, 6000, 150);
	let worst = null, samples = 0, ok = Boolean(capRead);
	for (let i = 0; i < 12 && ok; i++) {
		const t = JSON.parse(await ev(STATS))?.heads;
		const drawnHeads = (t?.flows ?? []).reduce((a, f) => a + (f.heads ?? 0), 0);
		const want = Math.min(t?.alive ?? 0, 12);
		samples++;
		if (drawnHeads < want) { ok = false; worst = { drawnHeads, want, alive: t.alive }; }
		await wait(120);
	}
	await ev(`window.__mock.sceneQuality.partsCap(0)`);
	check(N.cap, ok && samples > 0, J({ cap: capRead?.cap ?? null, samples, worst }));
});

test("FW 13: measured rates say 'guest total across all NICs'", mockChecks(N.words), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await s3.go("#theme=dark&tab=environment&band=full", 0, { quality: "low" });
	const flows = await until(wait, async () => { const f = (await s3.sceneFlows()) ?? []; return f.some((x) => x.kind === "net" && typeof x.mib === "number") ? f : null; }, 30_000, 400) ?? [];
	const netTitles = flows.filter((x) => x.kind === "net" && typeof x.mib === "number").map((x) => x.title);
	const legend = await ev(`document.getElementById("s3-legend")?.textContent ?? ""`);
	// the Layers network plate (web-01 selected, Y)
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	await ev(`(document.getElementById("s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y"); await wait(1200);
	const plate = await ev(`[...document.querySelectorAll('#s3-layers .s3-lp[data-plate="net"] .s3-lp-d, #s3-layers-table tr[data-plate="net"]')].map((e) => e.textContent + " " + (e.getAttribute("aria-label") ?? "")).join(" | ")`);
	// the net rx metric's title (the metric control pressed until it reads net rx; set-up through the control itself)
	let metricTitle = "";
	for (let i = 0; i < 4; i++) { const t = await ev(`document.getElementById("s3-metric")?.textContent ?? ""`); if (/net rx/i.test(t)) { metricTitle = await ev(`document.getElementById("s3-metric").title`); break; } await ev(`(document.getElementById("s3-metric").click(), true)`); await wait(200); }
	const W = /guest total across all NICs/;
	// (item 13 follow-up) and under the net rx metric: the text alternative's "Blocks show net rx (…)" and a measured guest's reading in
	// the map's list (the tooltip's words: scene3d-look.js tipParts)
	await wait(1500);
	const summary = await ev(`document.getElementById("s3-summary")?.textContent ?? ""`);
	await ev(`(document.getElementById("s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); await wait(500);
	const readings = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#s3-list-body tr")].map((t) => t.textContent).filter((x) => /rx \\d/.test(x)).slice(0, 3))`));
	check(N.words, netTitles.length > 0 && netTitles.every((t) => W.test(t)) && W.test(legend) && W.test(plate) && W.test(metricTitle)
		&& /Blocks show net rx \([^)]*guest total across all NICs/.test(summary) && readings.length > 0 && readings.every((x) => W.test(x)),
		J({ netTitles: netTitles.slice(0, 3), legend: W.test(legend), plate: plate.slice(0, 200), metricTitle, summary: (summary.match(/Blocks show[^:]*/) ?? [""])[0], readings }));
});
