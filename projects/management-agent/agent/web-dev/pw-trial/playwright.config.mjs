// playwright.config.mjs: TRIAL ONLY (branch trial/playwright). Can Playwright Test replace the hand-written CDP suites
// (ui-test.mjs, scene3d-test.mjs)? This config runs a ~60-check sample of them; the real suites are untouched.
//
//   cd projects/management-agent/agent/web-dev/pw-trial
//   PLAYWRIGHT_BROWSERS_PATH=<scratch>/pw-browsers npx playwright test --project=ui --project=s3-chrome --workers=4
//
// Settings that matter for the trial's measurements:
// - retries 0, trace/video/screenshot off: a pass must be a real pass, and two runs must agree without retries.
// - viewport 1440x900 at DPR 1, as the CDP runners (--window-size / Emulation.setDeviceMetricsOverride).
// - Browser flags copied from the runners: ui-test.mjs uses --disable-gpu --enable-unsafe-swiftshader; scene3d-test.mjs's
//   default (no --gpu) path uses only --enable-unsafe-swiftshader and --hide-scrollbars.
// - The 3D spec runs under three browser options (decision rule item 2): the bundled headless shell (Playwright's default
//   headless build), the bundled full Chromium (channel chromium, new headless) and the installed Google Chrome (channel chrome).
import { defineConfig } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";

const view = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
const s3args = ["--enable-unsafe-swiftshader", "--hide-scrollbars"];

export default defineConfig({
	testDir: "./specs",
	globalSetup: "./global-setup.mjs",
	outputDir: join(tmpdir(), "pwt-results"),
	fullyParallel: true,
	retries: 0,
	timeout: 60_000,
	expect: { timeout: 8_000 },
	reporter: [["list"]],
	use: { ...view, trace: "off", video: "off", screenshot: "off" },
	projects: [
		// The console checks: installed Chrome, ui-test.mjs's flags.
		{ name: "ui", testMatch: /ui-.*\.spec\.mjs/, use: { ...view, channel: "chrome", launchOptions: { args: ["--disable-gpu", "--enable-unsafe-swiftshader"] } } },
		// The same console checks on the bundled headless shell (speed comparison only).
		{ name: "ui-shell", testMatch: /ui-.*\.spec\.mjs/, use: { ...view, launchOptions: { args: ["--disable-gpu", "--enable-unsafe-swiftshader"] } } },
		// The 3D sample under the three browser options.
		{ name: "s3-shell", testMatch: /scene3d\.spec\.mjs/, use: { ...view, launchOptions: { args: s3args } } },
		{ name: "s3-chromium", testMatch: /scene3d\.spec\.mjs/, use: { ...view, channel: "chromium", launchOptions: { args: s3args } } },
		{ name: "s3-chrome", testMatch: /scene3d\.spec\.mjs/, use: { ...view, channel: "chrome", launchOptions: { args: s3args } } },
	],
});
