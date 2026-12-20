// global-setup.mjs: TRIAL ONLY. Builds the single-file mock-up once per run (web-dev/build-mockup.mjs) unless PWT_MOCK names
// an existing build, and hands its path to the workers through PWT_MOCK (workers inherit the environment set here).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export default async function globalSetup() {
	if (process.env.PWT_MOCK && existsSync(process.env.PWT_MOCK)) return;
	const out = join(tmpdir(), "pwt-mock.html");
	execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "..", "build-mockup.mjs"), out], { stdio: "ignore" });
	process.env.PWT_MOCK = out;
}
