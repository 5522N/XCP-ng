// fw-16-theme.spec.mjs: Atlas phase 3 final fix wave, item 16 (final review M8): a theme switch while the map runs at High. PORT-ONLY
// check (tools/port-only.json). Loaded at High in the atlas theme, the header's theme button (a real click) goes to light, then to dark;
// after each switch: no console error or exception (the fixture's own check), no palette token the scene could not read (the stage's
// data-palette-miss empty), the environment light still in force (env "ready", scene.environment set), ACES tone mapping, the bloom's
// composer built and in use, the flow particles' blend matching the theme (normal in light, additive in dark), and a new frame drawn.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until } from "./fw-helpers.mjs";

const NAME = "FW 16 (M8): a theme switch at High (atlas, then light, then dark by the header's button): no error, no palette token missed, the environment light, ACES tone mapping and the bloom still in force, the particles' blend following the theme, a new frame drawn";
const LOOK = `JSON.stringify(window.__mock?.sceneQuality?.look?.() ?? null)`;
const READ = `JSON.stringify((() => { const q = window.__mock?.sceneQuality?.look?.() ?? null, g = q?.gfx ?? null;
	return { theme: document.documentElement.dataset.theme, miss: document.getElementById("s3-stage")?.dataset.paletteMiss ?? null, level: q?.level ?? null, env: q?.env ?? null,
		envSet: g?.envSet ?? null, tone: g?.toneMapping ?? null, composer: g?.bloom?.composer ?? null, active: g?.bloom?.active ?? null, blend: g?.bloom?.particleBlend ?? null, drawn: q?.drawn ?? null }; })())`;

test("FW 16: a theme switch at High", mockChecks(NAME), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await s3.go("#theme=atlas&tab=environment", 0, { quality: "high" });
	await until(wait, async () => { const q = JSON.parse(await ev(LOOK)); return q?.level === "high" && q.env === "ready" && q.gfx?.drawnSince >= 1 ? q : null; }, 20_000);
	const seen = [JSON.parse(await ev(READ))];
	for (const want of ["light", "dark"]) {
		const before = seen.at(-1).drawn;
		const b = JSON.parse(await ev(`JSON.stringify((() => { const e = document.getElementById("theme"); const r = e?.getBoundingClientRect(); return r ? { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 } : null; })())`));
		if (b) await s3.page.mouse.click(b.x, b.y);
		const r = await until(wait, async () => { const x = JSON.parse(await ev(READ)); return x.theme === want && x.drawn !== before ? x : null; }, 6000, 150) ?? JSON.parse(await ev(READ));
		r.want = want; r.before = before; seen.push(r);
	}
	const ok = (x, theme) => x.theme === theme && x.miss === "" && x.level === "high" && x.env === "ready" && x.envSet === true && x.tone === "aces" && x.composer === true && x.active === true;
	check(NAME, ok(seen[0], "atlas") && ok(seen[1], "light") && seen[1].blend === "normal" && seen[1].drawn !== seen[1].before && ok(seen[2], "dark") && seen[2].blend === "additive" && seen[2].drawn !== seen[2].before, J(seen));
});
