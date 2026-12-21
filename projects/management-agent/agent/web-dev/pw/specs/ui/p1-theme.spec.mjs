// p1-theme.spec.mjs: ui-test.mjs lines 1244-1371 (as last changed at 142db0a): Atlas phase 1 Task 1, the Atlas theme, the theme
// cycle and the global motion switch (with the 3D scene's particles and prefers-reduced-motion), atlas.css's literals, and the
// categorical palette's colour maths (CIEDE2000, WCAG contrast; three names carry the measured worst pair, as the runner printed).
//
// The runner cleared the three stored keys (vmh-theme, vmh-motion, vmh-3d-motion) before each block; every test here starts in a
// fresh browser context, so its storage starts empty, and it sets only what its block needs.
import { test, checks, mockChecks, expect } from "../../lib/fixtures.mjs";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "web");
const themeNow = (ev) => ev(`document.documentElement.dataset.theme`);
const motionNow = (ev) => ev(`document.documentElement.dataset.motion ?? "absent"`);
const s3stats = async (ev) => JSON.parse((await ev(`document.querySelector("#s3-stage")?.dataset.stats ?? "null"`)) ?? "null");

test("theme: a fresh preference, the Atlas canvas, the cycle across reloads", mockChecks("theme: a fresh preference opens in atlas", "theme: atlas resolves the Atlas canvas and ink (#05141D, #EDF8FF)",
	"theme: the button cycles atlas → light → dark → atlas and the choice survives a reload"), async ({ con, check }) => {
	const { ev } = con;
	await con.go(""); // no hash, no stored theme (a fresh context)
	check("theme: a fresh preference opens in atlas", (await themeNow(ev)) === "atlas", await themeNow(ev));
	check("theme: atlas resolves the Atlas canvas and ink (#05141D, #EDF8FF)",
		(await ev(`(() => { const c = document.createElement("canvas").getContext("2d"), cs = getComputedStyle(document.body); c.fillStyle = cs.backgroundColor; const bg = c.fillStyle; c.fillStyle = cs.color; return bg + " " + c.fillStyle; })()`)) === "#05141d #edf8ff",
		await ev(`getComputedStyle(document.body).backgroundColor + " " + getComputedStyle(document.body).color`));
	const seen = [await themeNow(ev)];
	await ev(`document.querySelector("#theme").click(), true`); seen.push(await themeNow(ev));
	await con.go(""); const afterReload = await themeNow(ev);
	await ev(`document.querySelector("#theme").click(), true`); seen.push(await themeNow(ev));
	await ev(`document.querySelector("#theme").click(), true`); seen.push(await themeNow(ev));
	await con.go(""); const afterReload2 = await themeNow(ev);
	check("theme: the button cycles atlas → light → dark → atlas and the choice survives a reload",
		seen.join(">") === "atlas>light>dark>atlas" && afterReload === "light" && afterReload2 === "atlas", `${seen.join(">")} reload1=${afterReload} reload2=${afterReload2}`);
});

test("theme: a stored light is honoured; a stored non-theme falls back", mockChecks("theme: a stored light is honoured", "theme: a stored value that is not a theme falls back to atlas"), async ({ con, check }) => {
	const { ev } = con;
	await con.go("");
	await ev(`(localStorage.setItem("vmh-theme", "light"), true)`); await con.go("");
	check("theme: a stored light is honoured", (await themeNow(ev)) === "light");
	await ev(`(localStorage.setItem("vmh-theme", "constructor"), true)`); await con.go("");
	check("theme: a stored value that is not a theme falls back to atlas", (await themeNow(ev)) === "atlas");
});

test("motion: the . key, transitions, typing in the search, the old key's migration", mockChecks("motion: . sets data-motion=off and back, stored as vmh-motion",
	"motion: off stops the console's transitions (a button's transition computes to 0s), on restores them", "motion: . typed in the fleet search is text, not the switch",
	"motion: an old vmh-3d-motion=false migrates to the global switch (off)"), async ({ con, check, checkPoll }) => {
	const { ev, key } = con;
	await con.go("#theme=atlas&tab=fleet");
	const m0 = await motionNow(ev);
	await key(".");
	await expect.poll(() => motionNow(ev)).not.toBe(m0); // (the runner's 120 ms after the key)
	const m1 = await motionNow(ev); const stored1 = await ev(`localStorage.getItem("vmh-motion")`);
	const btnOff = await ev(`(() => { const b = document.querySelector(".top .btn"); return b ? getComputedStyle(b).transitionDuration : "no button"; })()`);
	await key(".");
	await expect.poll(() => motionNow(ev)).not.toBe(m1);
	const m2 = await motionNow(ev); const stored2 = await ev(`localStorage.getItem("vmh-motion")`);
	const btnOn = await ev(`getComputedStyle(document.querySelector(".top .btn")).transitionDuration`);
	check("motion: . sets data-motion=off and back, stored as vmh-motion", m0 === "on" && m1 === "off" && stored1 === "off" && m2 === "on" && stored2 === "on", `${m0} ${m1}/${stored1} ${m2}/${stored2}`);
	check("motion: off stops the console's transitions (a button's transition computes to 0s), on restores them", /^0s(, 0s)*$/.test(btnOff) && !/^0s(, 0s)*$/.test(btnOn), `off=${btnOff} on=${btnOn}`);
	await ev(`(document.querySelector("#fleet-q").focus(), true)`); await key(".");
	await expect.poll(() => ev(`document.querySelector("#fleet-q").value`)).toBe("."); // the key has been handled; then one read
	check("motion: . typed in the fleet search is text, not the switch", (await motionNow(ev)) === "on" && (await ev(`document.querySelector("#fleet-q").value`)) === ".");
	await ev(`(document.querySelector("#fleet-q").value = "", document.querySelector("#fleet-q").dispatchEvent(new Event("input", { bubbles: true })), document.activeElement.blur(), true)`);
	await ev(`(localStorage.removeItem("vmh-motion"), localStorage.setItem("vmh-3d-motion", "false"), true)`); await con.go("");
	await checkPoll("motion: an old vmh-3d-motion=false migrates to the global switch (off)", async () => (await motionNow(ev)) === "off" && (await ev(`localStorage.getItem("vmh-motion")`)) === "off", true);
});

test("motion and the 3D scene: particles, the toolbar button, . again, prefers-reduced-motion; the 3D palette", mockChecks("motion: with motion on the 3D scene draws particles (atlas)",
	"theme: the 3D palette reads every Atlas token (no colour fell back to muted)", "motion: the 3D toolbar's motion button drives the global switch, and off draws no particles",
	"motion: . turns it back on and the 3D button says so", "motion: prefers-reduced-motion (Emulation.setEmulatedMedia) makes reducedMotion() true and the 3D scene draws no particles",
	"motion: prefers-reduced-motion also stops the console's transitions"), async ({ con, page, check, checkPoll }) => {
	const { ev, key } = con;
	// The 3D scene follows the global switch: on draws particles (the sensitivity of the checks below), off draws none, and the
	// scene's own motion button drives the same switch.
	// (sim=1: the simulated activity, which makes the flows that carry particles, starts only on request since Atlas Task 3.)
	await con.go("#theme=atlas&tab=3d&focus=1&sim=1");
	let s3 = null;
	// (the runner's 4.5 s settle: the scene starts and the simulated flows carry particles; polled, bounded by 15 s)
	await checkPoll("motion: with motion on the 3D scene draws particles (atlas)", async () => { s3 = await s3stats(ev); return !!s3 && s3.particles > 0 && (await ev(`window.__mock.reducedMotion()`)) === false; }, true,
		{ timeout: 15_000, detail: () => JSON.stringify(s3) });
	check("theme: the 3D palette reads every Atlas token (no colour fell back to muted)", (await ev(`document.querySelector("#s3-stage")?.dataset.paletteMiss ?? "unset"`)) === "", await ev(`document.querySelector("#s3-stage")?.dataset.paletteMiss ?? "unset"`));
	await ev(`document.querySelector("#s3-motion").click(), true`);
	// "off draws no particles": settle (the switch is off), then the runner's 1.5 s of frames in which a particle would be drawn, then one read.
	await expect.poll(() => motionNow(ev)).toBe("off");
	await con.wait(1500);
	s3 = await s3stats(ev);
	check("motion: the 3D toolbar's motion button drives the global switch, and off draws no particles",
		(await motionNow(ev)) === "off" && (await ev(`window.__mock.reducedMotion()`)) === true && s3?.particles === 0 && /off/.test(await ev(`document.querySelector("#s3-motion").textContent`)), JSON.stringify(s3));
	await key(".");
	await checkPoll("motion: . turns it back on and the 3D button says so", async () => (await motionNow(ev)) === "on" && /motion · on/.test(await ev(`document.querySelector("#s3-motion").textContent`)), true);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await con.go("#theme=atlas&tab=3d&focus=1");
	// "draws no particles" is true at the first frame, so this is a measured wait, not a poll: the scene has drawn, then frames run
	// for the rest of the runner's 4.5 s in which a particle would be drawn; then one read.
	const t0 = Date.now();
	await expect.poll(() => s3stats(ev), { timeout: 15_000 }).not.toBe(null);
	await con.wait(Math.max(0, 4500 - (Date.now() - t0)));
	s3 = await s3stats(ev);
	check("motion: prefers-reduced-motion (Emulation.setEmulatedMedia) makes reducedMotion() true and the 3D scene draws no particles",
		(await ev(`window.__mock.reducedMotion()`)) === true && s3?.particles === 0 && /system/.test(await ev(`document.querySelector("#s3-motion").textContent`)), JSON.stringify(s3));
	check("motion: prefers-reduced-motion also stops the console's transitions", /^0s(, 0s)*$/.test(await ev(`getComputedStyle(document.querySelector(".top .btn")).transitionDuration`)));
	await page.emulateMedia({ reducedMotion: null });
});

test("theme: atlas.css uses only the Atlas literals", checks("theme: atlas.css uses only the Atlas literals (all others are color-mix() of them) and no rgb()/hsl()"), async ({ check }) => {
	// atlas.css holds the spec's Atlas literals and nothing else: every other colour is a color-mix() of them (spec §8 and the
	// lead's ruling on open decision 3: live dots #86DDFF). Fix round 1 (lead's ruling T1-b) adds the six categorical colours.
	// (A file check: no page is opened, so the test does not carry the mock-up problems check.)
	const ALLOWED = ["#05141d", "#0a1b26", "#051019", "#75f5d2", "#ffcc73", "#ff918d", "#a8cfff", "#edf8ff", "#9eb8c7", "#213c4b", "#86ddff",
		"#f08a3c", "#a57cff", "#8fd14f", "#f05fa8", "#2fa8a0", "#9c8a2e"];
	const src = existsSync(join(WEB, "atlas.css")) ? readFileSync(join(WEB, "atlas.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "") : "";
	const lits = [...src.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0].toLowerCase());
	check("theme: atlas.css uses only the Atlas literals (all others are color-mix() of them) and no rgb()/hsl()",
		!!src && lits.length > 0 && lits.every((l) => ALLOWED.includes(l)) && !/\b(rgba?|hsla?)\(/.test(src), `${lits.filter((l) => !ALLOWED.includes(l)).join(",") || (src ? "ok" : "no atlas.css")}`);
});

test("atlas categories: CIEDE2000 distances, contrast, the series and flow mapping, light and dark", mockChecks(
	// The runner printed these three names with the measured worst pair in them; declared as the baseline printed them. The test
	// builds each name from the run's own figures, so a change in the palette shows as a renamed (undeclared) check.
	"atlas categories: every pair of --cat-1..6 differs by CIEDE2000 ΔE ≥ 20 (worst --cat-2/--cat-4 23.0)",
	"atlas categories: each differs from mint, amber, coral, blue, live and ink by ΔE ≥ 15 (worst --cat-1/--warning 19.4; ink added in final review E5)",
	"atlas categories: each holds ≥ 3:1 against the canvas and the surface (worst --cat-6/--surface 5.1)",
	"atlas categories: chart series 3-6 and the five flow kinds each take a distinct category",
	"atlas categories: light and dark keep their mapping (series N = --data-N, flows as before, egress on --live)"), async ({ con, check }) => {
	const { ev } = con;
	// Fix round 1 (lead's ruling T1-b): Atlas has a categorical palette (--cat-1..6) for chart series 3+ and the 3D flow kinds.
	// Computed here from the RESOLVED custom properties (a probe element's computed colour, painted on a 1x1 canvas and read
	// back as sRGB): every pair differs by CIEDE2000 ΔE ≥ 20, each differs from every role colour (mint selection, amber
	// attention, coral fault, blue comparison, live) by ΔE ≥ 15, and each holds ≥ 3:1 against the canvas and the surface.
	// Series 3-6 and the five flow kinds each take a distinct category; light and dark keep their mapping.
	const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
	const lab = (c) => { const [r, g, b] = c.map(lin); const X = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047, Y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b, Z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883;
		const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116); return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))]; };
	// CIEDE2000 (Sharma, Wu and Dalal 2005), kL = kC = kH = 1.
	const de2000 = (p, q) => { const [L1, a1, b1] = lab(p), [L2, a2, b2] = lab(q), rad = Math.PI / 180;
		const Cb = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2, G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
		const ap1 = (1 + G) * a1, ap2 = (1 + G) * a2, C1 = Math.hypot(ap1, b1), C2 = Math.hypot(ap2, b2);
		const hue = (x, y) => { if (x === 0 && y === 0) return 0; const h = Math.atan2(y, x) / rad; return h < 0 ? h + 360 : h; }, h1 = hue(ap1, b1), h2 = hue(ap2, b2);
		let dh = 0; if (C1 * C2 !== 0) { dh = h2 - h1; if (dh > 180) dh -= 360; else if (dh < -180) dh += 360; }
		const dL = L2 - L1, dC = C2 - C1, dH = 2 * Math.sqrt(C1 * C2) * Math.sin(dh * rad / 2), Lb = (L1 + L2) / 2, Cbp = (C1 + C2) / 2;
		let hb = h1 + h2; if (C1 * C2 !== 0) { if (Math.abs(h1 - h2) > 180) hb = hb < 360 ? hb + 360 : hb - 360; hb /= 2; }
		const T = 1 - 0.17 * Math.cos((hb - 30) * rad) + 0.24 * Math.cos(2 * hb * rad) + 0.32 * Math.cos((3 * hb + 6) * rad) - 0.2 * Math.cos((4 * hb - 63) * rad);
		const dT = 30 * Math.exp(-(((hb - 275) / 25) ** 2)), RC = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
		const SL = 1 + 0.015 * (Lb - 50) ** 2 / Math.sqrt(20 + (Lb - 50) ** 2), SC = 1 + 0.045 * Cbp, SH = 1 + 0.015 * Cbp * T, RT = -Math.sin(2 * dT * rad) * RC;
		return Math.sqrt((dL / SL) ** 2 + (dC / SC) ** 2 + (dH / SH) ** 2 + RT * (dC / SC) * (dH / SH)); };
	const wcag = (p, q) => { const L = (c) => { const [r, g, b] = c.map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; }; const x = L(p), y = L(q); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
	// In the page: each custom property's resolved colour as [r, g, b].
	const resolve = (names) => ev(`(() => { const k = document.createElement("canvas"); k.width = k.height = 1; const x = k.getContext("2d", { willReadFrequently: true }); const p = document.createElement("span"); document.body.append(p);
		const out = {}; for (const n of ${JSON.stringify(names)}) { p.style.color = "var(" + n + ")"; x.clearRect(0, 0, 1, 1); x.fillStyle = getComputedStyle(p).color; x.fillRect(0, 0, 1, 1); out[n] = [...x.getImageData(0, 0, 1, 1).data].slice(0, 3); }
		p.remove(); return out; })()`);
	const CAT = [1, 2, 3, 4, 5, 6].map((i) => `--cat-${i}`), ROLES = ["--accent", "--warning", "--error", "--data-3", "--live", "--data-1"], BGS = ["--canvas", "--surface"];
	const SERIES = ["--series-3", "--series-4", "--series-5", "--series-6"], FLOWS = ["--flow-control", "--flow-inventory", "--flow-backup", "--flow-patch", "--flow-egress"];
	await con.go("#theme=atlas&tab=fleet");
	const c = await resolve([...CAT, ...ROLES, ...BGS, ...SERIES, ...FLOWS]);
	const pairs = [], roleD = [], cons = [];
	CAT.forEach((a, i) => CAT.slice(i + 1).forEach((b) => pairs.push([`${a}/${b}`, de2000(c[a], c[b])])));
	for (const a of CAT) for (const r of ROLES) roleD.push([`${a}/${r}`, de2000(c[a], c[r])]);
	for (const a of CAT) for (const g of BGS) cons.push([`${a}/${g}`, wcag(c[a], c[g])]);
	const worst = (l) => l.reduce((m, x) => (x[1] < m[1] ? x : m), ["none", Infinity]);
	const fmt = (x) => `${x[0]} ${x[1].toFixed(1)}`;
	check(`atlas categories: every pair of --cat-1..6 differs by CIEDE2000 ΔE ≥ 20 (worst ${fmt(worst(pairs))})`, pairs.length === 15 && pairs.every((x) => x[1] >= 20));
	check(`atlas categories: each differs from mint, amber, coral, blue, live and ink by ΔE ≥ 15 (worst ${fmt(worst(roleD))}; ink added in final review E5)`, roleD.length === 36 && roleD.every((x) => x[1] >= 15));
	check(`atlas categories: each holds ≥ 3:1 against the canvas and the surface (worst ${fmt(worst(cons))})`, cons.length === 12 && cons.every((x) => x[1] >= 3));
	const keyOf = (n) => c[n].join(","), catKeys = CAT.map(keyOf);
	check("atlas categories: chart series 3-6 and the five flow kinds each take a distinct category",
		SERIES.every((n) => catKeys.includes(keyOf(n))) && new Set(SERIES.map(keyOf)).size === 4 && FLOWS.every((n) => catKeys.includes(keyOf(n))) && new Set(FLOWS.map(keyOf)).size === 5,
		JSON.stringify(Object.fromEntries([...SERIES, ...FLOWS].map((n) => [n, keyOf(n)]))));
	let same = true; const why = [];
	for (const t of ["dark", "light"]) {
		await con.go(`#theme=${t}&tab=fleet`);
		const d = await resolve(["--series-3", "--data-3", "--series-6", "--data-6", "--flow-control", "--data-4", "--flow-inventory", "--flow-egress", "--live"]);
		const eq = (a, b) => d[a].join() === d[b].join();
		if (!(eq("--series-3", "--data-3") && eq("--series-6", "--data-6") && eq("--flow-control", "--data-4") && eq("--flow-inventory", "--data-3") && eq("--flow-egress", "--live"))) { same = false; why.push(t); }
	}
	check("atlas categories: light and dark keep their mapping (series N = --data-N, flows as before, egress on --live)", same, why.join(","));
});
