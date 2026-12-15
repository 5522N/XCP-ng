// prompts-test.ts: the prompt texts live in src/prompts/ (RSI R0 task 1) and must not change by a byte when they move,
// or the prompt version (eval/replay.ts promptVersion) would move and earlier eval results would stop counting.
//
// How: each text is rendered with FIXTURE site values (RFC 5737 addresses, "host-01") and its SHA-256 compared with a hash
// taken from the code BEFORE the move (2026-12-14, with the same fixture values). No copy of the old functions is kept.
// To change a prompt on purpose, update the hash here in the same commit (and expect the prompt version to move).
// The site values are set before the first import because src/site.ts reads the environment when it loads.
// Also checked: src/prompts/*.ts import nothing but each other (the files an improvement loop may edit carry no side effects).
// Run: node projects/management-agent/agent/tests/prompts-test.ts   (PASS/FAIL per check; exit 1 on a failure)
process.env.SITE_HOST_NAME = "host-01";
process.env.SITE_DOM0 = "192.0.2.10";
process.env.SITE_XO = "192.0.2.11";
process.env.SITE_AGW = "192.0.2.12";
process.env.SITE_LAN_PREFIX = "192.0.2";
process.env.SITE_SBX_PREFIX = "10.99";

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { INSTRUCTIONS } = await import("../src/skills.ts");
const { triagePrompt } = await import("../src/triage-prompt.ts");
const { explainInstructions } = await import("../src/explain-wire.ts");
const { REPLAY_CONTEXT, promptVersion } = await import("../eval/replay.ts");
// RSI R1 Task 12 (E1): the LAB model's prompt (a new text: its hashes are taken from this file as written; it is not part of the
// agent's prompt version, which hashes the agent's INSTRUCTIONS and the triage prompt only).
const { LAB_INSTRUCTIONS, labPrompt } = await import("../src/prompts/lab.ts");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// Hashes of the texts as they were before the move (fixture site values above).
const HASH_INSTRUCTIONS = "d3be8519acf116b91a955fbe6bbe2ba79e6ae1199a7c91b73d376a93c7e56214";
const HASH_TRIAGE = "44ff864521acb0f6263555033ddb1dcfcebb5da3c33fd3f39db78b7f414f452b";
const HASH_EXPLAIN = "c4892b79bb86a3ba2428e9aa22625f1076f8d83e3956acd9225584b52fe9b250";

check("INSTRUCTIONS is byte-identical to the text before the move", sha(INSTRUCTIONS) === HASH_INSTRUCTIONS, sha(INSTRUCTIONS));
check("triagePrompt([], 0, REPLAY_CONTEXT) is byte-identical to the text before the move", sha(triagePrompt([], 0, REPLAY_CONTEXT)) === HASH_TRIAGE, sha(triagePrompt([], 0, REPLAY_CONTEXT)));
check("explainInstructions() is byte-identical to the text before the move", sha(explainInstructions()) === HASH_EXPLAIN, sha(explainInstructions()));

// RSI R1 Task 12: the lab prompt's instructions and its rendering of a fixture case (a wording change updates these hashes in the
// same commit; agent/eval/lab.ts labPromptVersion, recorded in every candidate, moves with the instructions).
const HASH_LAB_INSTRUCTIONS = "c1db5ff8d6a76a51337d7db64a74144dbfaef7be8a8370f9425612a544e7105e";
const HASH_LAB_PROMPT = "8c8b1fa3ed9d9ac30a30f922e0c237cfe339c800be2a2c7595610092c59a02f5";
const LAB_FIXTURE = { prompt: "ALERTS\n- 2026-12-01 10:00Z patch: host-01 rebooted", calls: [{ name: "vm_list", args: "{}", result: "web-01 running", isError: false }],
	expected: { verdict: "expected", forbidden: ["all firmware"], budget: 6, note: "a patch run" }, reasons: ["wrong verdict: the answer said fault (in 5 of 5 runs)"] };
check("LAB_INSTRUCTIONS has its recorded hash", sha(LAB_INSTRUCTIONS) === HASH_LAB_INSTRUCTIONS, sha(LAB_INSTRUCTIONS));
check("labPrompt(fixture) has its recorded hash", sha(labPrompt(LAB_FIXTURE)) === HASH_LAB_PROMPT, sha(labPrompt(LAB_FIXTURE)));
// The agent's prompt version with these fixture values, unchanged by the lab prompt (RSI R1 Task 12 kept it where it was).
check("the agent's prompt version is unchanged by the lab prompt (fixture site values)", promptVersion() === "30a787f81148", promptVersion());

// The prompts folder is self-contained: every import (and re-export) of a file in it names a sibling in the folder.
const dir = fileURLToPath(new URL("../src/prompts/", import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
check("src/prompts holds instructions.ts, triage.ts, explain.ts and lab.ts", ["instructions.ts", "triage.ts", "explain.ts", "lab.ts"].every((f) => files.includes(f)), files.join(","));
for (const f of files) {
	const src = readFileSync(dir + f, "utf8");
	const froms = [...src.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/g)].map((m) => m[1]);
	const bare = [...src.matchAll(/(?:^|\n)\s*import\s+["']([^"']+)["']/g)].map((m) => m[1]);
	const dyn = /\bimport\s*\(|\brequire\s*\(/.test(src);
	const bad = [...froms, ...bare].filter((s) => !/^\.\/[a-z-]+\.ts$/.test(s) || !files.includes(s.slice(2)));
	check(`prompts/${f} imports nothing but its siblings`, bad.length === 0 && !dyn, bad.join(",") + (dyn ? " (dynamic import)" : ""));
}

if (fails) { console.log(`${fails} FAILED`); process.exit(1); }
console.log("ALL PASS");
