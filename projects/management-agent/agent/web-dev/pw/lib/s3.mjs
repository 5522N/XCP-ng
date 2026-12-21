// s3.mjs: DEV ONLY. The old scene3d-test.mjs helpers as a fixture (`s3`) for the 3D project.
//
// Which build: the single-file mock-up (PW_MOCK, opened from file://) by default; with PW_3D_BUILD=folder the --folder build
// (PW_MOCK_DIR/index.html with vendor/ beside it), served over http from a per-worker static server on an ephemeral loopback
// port, because Chrome refuses the module import of ./vendor/r…/three.module.min.js from a file:// page (scene3d-test.mjs's
// final review E4). The AGENTS.md gate runs scene3d-test on BOTH builds: run the 3d project twice (see PORTING.md).
//
//   s3.base                the page URL without query or hash
//   s3.go(hash, settleMs, { frame, quality })  a real load (Task 8: at ?quality=low unless `quality` says otherwise) (a fresh ?load= so a hash-only change is not a same-document navigation), then, by
//                          default, waits until the render loop has written [data-stats] once (the first frame) instead of the
//                          runner's fixed 3.5-4.5 s. settleMs > 0 adds a MEASURED wait after that (only where the check measures
//                          time passing, e.g. particles that must have moved); settleMs = 0 and { frame: false } is a bare load.
//   s3.stats(maxMs)        the runner's bounded poll of [data-stats]; s3.statsOnce() the single read
//   s3.sceneFlows(), s3.cardTitle(), s3.blockAt(name), s3.shot(name)  verbatim from the runner
//   s3.key(k, mods), s3.click(x, y)  as the runner's (mods: the CDP bit field 1 Alt, 2 Ctrl, 4 Meta, 8 Shift)
import { test as base } from "./fixtures.mjs";
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, normalize, extname } from "node:path";

export { expect, checks, mockChecks, PROBLEMS_CHECK } from "./fixtures.mjs";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };
let loads = 0;

export const test = base.extend({
	/** The page URL of the build under test (worker scope: one folder server per worker when PW_3D_BUILD=folder). */
	s3base: [async ({}, use) => {
		if (process.env.PW_3D_BUILD !== "folder") { await use(`file://${process.env.PW_MOCK}`); return; }
		const DIR = process.env.PW_MOCK_DIR;
		if (!DIR || !existsSync(join(DIR, "vendor"))) throw new Error("PW_3D_BUILD=folder needs PW_MOCK_DIR (a build-mockup --folder build)");
		const srv = createServer((req, res) => {
			const rel = normalize(decodeURIComponent(new URL(req.url, "http://localhost").pathname).slice(1) || "index.html");
			const file = join(DIR, rel);
			if (rel.startsWith("..") || !file.startsWith(DIR) || !existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
			res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
			res.end(readFileSync(file));
		});
		await new Promise((r) => srv.listen(0, "127.0.0.1", r));
		await use(`http://127.0.0.1:${srv.address().port}/index.html`);
		await new Promise((r) => srv.close(r));
	}, { scope: "worker" }],
	s3: async ({ page, s3base }, use, testInfo) => {
		const ev = (expression) => page.evaluate(expression);
		const wait = (ms) => page.waitForTimeout(ms);
		const statsOnce = async () => JSON.parse((await ev(`document.querySelector("#s3-stage")?.dataset.stats ?? "null"`)) ?? "null");
		const stats = async (maxMs = 8000) => { for (const t0 = Date.now(); ; await wait(200)) { const st = await statsOnce(); if (st !== null || Date.now() - t0 >= maxMs) return st; } };
		// (Atlas phase 3 Task 8, P3-5) Headless runs draw at Low (`quality=low`: no add-on, no tone mapping, no shadows), as the design's
		// headless suite does; a check that needs High or Balanced passes { quality } explicitly. The URL value is never stored.
		const go = async (hash = "", settleMs = 0, { frame = true, quality = "low" } = {}) => {
			await page.goto(`${s3base}?load=${++loads}&quality=${quality}${hash}`);
			// The first frame: [data-stats] is written by the render loop (Task 16). A scene that cannot start never writes it: such
			// tests pass { frame: false } (otherwise the wait ends after 15 s and the test's own checks report the failure).
			if (frame) await page.waitForFunction(() => !!document.querySelector("#s3-stage")?.dataset.stats, null, { timeout: 15_000 }).catch(() => {});
			if (settleMs) await wait(settleMs);
		};
		const shotDir = process.env.PW_SHOTS ?? join(testInfo.project.outputDir, "shots");
		mkdirSync(shotDir, { recursive: true });
		await use({
			page, ev, wait, go, stats, statsOnce, base: s3base,
			key: async (k, mods = 0) => {
				const m = [mods & 1 && "Alt", mods & 2 && "Control", mods & 4 && "Meta", mods & 8 && "Shift"].filter(Boolean);
				await page.keyboard.press([...m, k].join("+"));
			},
			click: (x, y) => page.mouse.click(x, y),
			sceneFlows: async () => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.flows ?? null)`)),
			cardTitle: () => ev(`document.querySelector("#s3-card:not([hidden]) #s3-card-title")?.textContent ?? null`),
			// Verbatim from scene3d-test.mjs blockAt(): the block's projected centre (or the nearest point of its rectangle where the
			// canvas itself is under the pointer), in page pixels; null when the guest has no block on screen.
			blockAt: async (name) => JSON.parse(await ev(`(() => { const b = (window.__mock.sceneStats?.()?.blocks ?? []).find((x) => x.name === ${JSON.stringify(name)}), r = document.querySelector("#s3-stage").getBoundingClientRect();
		if (!b?.at) return "null";
		const c = document.querySelector("#s3-stage canvas"), pts = [[b.at.x, b.at.y]];
		if (b.rect) for (const fy of [0.5, 0.4, 0.6, 0.3, 0.7]) for (const fx of [0.5, 0.4, 0.6, 0.3, 0.7]) pts.push([b.rect.x0 + (b.rect.x1 - b.rect.x0) * fx, b.rect.y0 + (b.rect.y1 - b.rect.y0) * fy]);
		const p = pts.find(([x, y]) => document.elementFromPoint(r.left + x, r.top + y) === c) ?? pts[0];
		return JSON.stringify({ x: r.left + p[0], y: r.top + p[1] }); })()`)),
			shot: async (name) => { const f = join(shotDir, `${testInfo.project.name}-scene3d-${name}.png`); await page.screenshot({ path: f }); return f; },
		});
	},
});
