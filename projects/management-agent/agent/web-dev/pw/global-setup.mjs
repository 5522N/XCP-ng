// global-setup.mjs: DEV ONLY. Builds the mock-up once per run with web-dev/build-mockup.mjs: the single file (PW_MOCK) and the
// --folder build (PW_MOCK_DIR), into this run's private folder (PW_RUN_DIR, made by playwright.config.mjs). An existing build
// named by PW_MOCK / PW_MOCK_DIR is reused instead. Workers inherit the environment set here.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const BUILD = join(dirname(fileURLToPath(import.meta.url)), "..", "build-mockup.mjs");

export default async function globalSetup() {
	const run = process.env.PW_RUN_DIR;
	if (!(process.env.PW_MOCK && existsSync(process.env.PW_MOCK))) {
		process.env.PW_MOCK = join(run, "mock.html");
		execFileSync(process.execPath, [BUILD, process.env.PW_MOCK], { stdio: "ignore" });
	}
	// The folder build is needed only for the 3d project's folder run; build it only then (it takes a second or two).
	if (process.env.PW_3D_BUILD === "folder" && !(process.env.PW_MOCK_DIR && existsSync(join(process.env.PW_MOCK_DIR, "index.html")))) {
		process.env.PW_MOCK_DIR = join(run, "mockdir");
		execFileSync(process.execPath, [BUILD, "--folder", process.env.PW_MOCK_DIR], { stdio: "ignore" });
	}
}
