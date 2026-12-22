// r13-04-no-trails.spec.mjs: Atlas phase 3 fix round after Codex 013, item R13-4 (the OWNER's decision, 2026-12-22, on Codex 013's
// advice: "Drop the trail embellishment"): the short trailing points behind the measured flows' heads are gone, at High and at Low; the
// measured heads, their rate bands, the aged treatment and the words stay. PORT-ONLY checks (tools/port-only.json), written before the
// change and seen failing first.
//   geometry  at High and then at Low, with measured flows moving (heads drawn: the stage's stats `particles`): the flow point sets the
//             renderer draws (sceneQuality.look().gfx.bloom.parts: one count per Points object of the flows) hold the heads alone: no
//             set other than the heads' (bloom, plain) draws a point, and no flow of the last draw carries trail points
//             (sceneStats().flows[].trail absent or 0)
//   words     no legend entry or title, and no flow's title, promises a trail; the measured traffic's band words stay
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until } from "./fw-helpers.mjs";

const N = {
	high: "R13-4 (the owner's decision, Codex 013): at High no trail geometry is drawn: while measured heads move, the only flow point sets drawing points are the heads' (bloom, plain), and no flow carries trail points",
	low: "R13-4 (the owner's decision, Codex 013): at Low no trail geometry is drawn: while measured heads move, the only flow point sets drawing points are the heads' (bloom, plain), and no flow carries trail points",
	words: "R13-4 (the owner's decision, Codex 013): neither the legend (its words and titles) nor any flow's title promises a trail; the legend still gives the three rate bands and 'guest total across all NICs'",
};
const LOOK = `JSON.stringify(window.__mock?.sceneQuality?.look?.() ?? null)`;
/** One reading: the drawn counts per flow point set, the heads in the last step and the flows' trail fields. */
const READ = `JSON.stringify((() => { const q = window.__mock.sceneQuality?.look?.(), s = window.__mock.sceneStats?.() ?? {};
	return { level: q?.level ?? null, parts: q?.gfx?.bloom?.parts ?? null, particles: JSON.parse(document.querySelector("#s3-stage")?.dataset.stats ?? "null")?.particles ?? null,
		trailed: (s.flows ?? []).filter((f) => (f.trail ?? 0) > 0).map((f) => f.key) }; })())`;
const headsOnly = (r) => Boolean(r?.parts) && Object.entries(r.parts).every(([k, v]) => k === "bloom" || k === "plain" || !v) && r.trailed.length === 0;

test("R13-4: no trail geometry at High or at Low", mockChecks(N.high, N.low), async ({ s3, check }) => {
	test.setTimeout(120_000);
	const { ev, wait } = s3;
	for (const [quality, name] of [["high", N.high], ["low", N.low]]) {
		await s3.go("#theme=dark&tab=environment", 0, { quality });
		await until(wait, async () => { const q = JSON.parse(await ev(LOOK)); return q?.level === quality && (quality !== "high" || q.env === "ready") ? q : null; }, 20_000);
		await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, document.dispatchEvent(new Event("vmh:refresh")), true)`);
		// the measured flows moving: heads drawn and a net flow in the last draw
		const moving = await until(wait, async () => { const r = JSON.parse(await ev(READ)); const f = (await s3.sceneFlows()) ?? []; return r.particles > 0 && f.some((x) => x.kind === "net" && x.active && !x.aged) ? r : null; }, 30_000, 300);
		// several readings over a second and a half: every one heads only
		const reads = [];
		for (let i = 0; i < 6; i++) { reads.push(JSON.parse(await ev(READ))); await wait(250); }
		check(name, Boolean(moving) && reads.every(headsOnly) && reads.some((r) => r.particles > 0), J({ moving: Boolean(moving), reads: reads.map((r) => ({ parts: r.parts, particles: r.particles, trailed: r.trailed.length })) }));
	}
});

test("R13-4: no words promise a trail", mockChecks(N.words), async ({ s3, check }) => {
	const { ev, wait } = s3;
	await s3.go("#theme=dark&tab=environment&band=full", 0, { quality: "low" });
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const flows = await until(wait, async () => { const f = (await s3.sceneFlows()) ?? []; return f.some((x) => x.kind === "net" && typeof x.mib === "number") ? f : null; }, 30_000, 400) ?? [];
	const legend = JSON.parse(await ev(`JSON.stringify((() => { const l = document.getElementById("s3-legend"); if (!l) return null; return { text: l.textContent, titles: [...l.querySelectorAll("[title]")].map((e) => e.title), bands: [...l.querySelectorAll(".s3-leg.band")].length }; })())`));
	const T = /trail/i;
	const promised = [...(legend ? [legend.text, ...legend.titles] : []), ...flows.map((f) => f.title ?? "")].filter((t) => T.test(t));
	check(N.words, Boolean(legend) && legend.bands === 3 && /guest total across all NICs/.test(legend.text) && promised.length === 0 && flows.length > 0, J({ bands: legend?.bands ?? null, promised: promised.map((t) => t.slice(0, 160)) }));
});
