// playwright.config.mjs: DEV ONLY. Playwright Test for the console's browser checks (README.md; they began as the
// port of the old CDP runners ui-test.mjs and scene3d-test.mjs, whose flags and sizes are kept). Nothing here touches the host, the agent or the broker: the specs drive the single-file
// mock-up (file://), its --folder build and web-dev/serve-dev.mjs on ephemeral loopback ports.
//
//   cd projects/management-agent/agent/web-dev/pw
//   npx playwright test                         (both projects, 12 workers)
//   npx playwright test --project=ui            (the console checks)
//   npx playwright test --project=3d            (the 3D checks on the single-file build)
//   PW_3D_BUILD=folder npx playwright test --project=3d   (the 3D checks on the --folder build, served over http)
//   npx playwright test specs/ui/p2-*           (one work package's specs)
//
// Environment:
//   PW_MOCK / PW_MOCK_DIR  reuse an existing single-file / --folder build (global-setup.mjs builds both otherwise)
//   PW_RUN_DIR             this run's private folder (builds, results); made fresh per run so that concurrent runs (other
//                          worktrees, other agents) never clear each other's output folder
//   PW_REPORT=list         add Playwright's list reporter to the PASS/FAIL lines
//   PLAYWRIGHT_BROWSERS_PATH  only needed for bundled browsers; both projects use the INSTALLED Google Chrome (channel chrome)
//
// Settings that matter:
// - retries 0, trace/video/screenshot off: a pass must be a real pass.
// - viewport 1440x900 at DPR 1, as the CDP runners (--window-size / Emulation.setDeviceMetricsOverride).
// - ui: ui-test.mjs's flags (--disable-gpu --enable-unsafe-swiftshader). 3d: scene3d-test.mjs's default path
//   (--enable-unsafe-swiftshader --hide-scrollbars) on installed Chrome, which draws through ANGLE Metal exactly as the runner
//   does (the trial's RESULTS.md: pixel-identical still view). Never the bundled headless shell for 3D (SwiftShader).
// - workers: 12 by default (README "Workers": 25 % faster than 8 with the same results; about 0.9 GB per Chrome worker). PW_WORKERS or --workers overrides.
import { defineConfig } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The config is loaded again in every worker: the run folder is made once, in the runner, and inherited through the environment.
process.env.PW_RUN_DIR ??= mkdtempSync(join(tmpdir(), "pw-run-"));
// The ui project's flags: ui-test.mjs's software rendering (--disable-gpu --enable-unsafe-swiftshader) unless PW_UI_GPU=1, which
// launches Chrome with no rendering flags (GPU on); measured against each other in stage 1 (PORTING.md "Baseline").
const uiArgs = process.env.PW_UI_GPU === "1" ? [] : ["--disable-gpu", "--enable-unsafe-swiftshader"];
const view = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
const reporter = [["./lib/check-reporter.mjs"]];
if (process.env.PW_REPORT === "list") reporter.unshift(["list"]);

export default defineConfig({
	testDir: "./specs",
	globalSetup: "./global-setup.mjs",
	outputDir: join(process.env.PW_RUN_DIR, "results"),
	fullyParallel: true,
	workers: Number(process.env.PW_WORKERS ?? 12),
	retries: 0,
	timeout: 90_000,
	expect: { timeout: 8_000 },
	reporter,
	use: { ...view, trace: "off", video: "off", screenshot: "off" },
	projects: [
		{ name: "ui", testMatch: /specs\/ui\/.*\.spec\.mjs$/, use: { ...view, channel: "chrome", launchOptions: { args: uiArgs } } },
		{ name: "3d", testMatch: /specs\/3d\/.*\.spec\.mjs$/, use: { ...view, channel: "chrome", launchOptions: { args: ["--enable-unsafe-swiftshader", "--hide-scrollbars"] } } },
	],
});
