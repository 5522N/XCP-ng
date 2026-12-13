// memory-lessons-test.ts: unit tests for memory-lessons.ts (roadmap 3.3, Task 6). Offline and Keychain-free: it reads a JSON
// answer from a scratch file and writes into a scratch folder (MEMORY_LESSONS_FILE); no broker, no token, no network.
// Run: node projects/xcpng-migration/scripts/memory-lessons-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { renderLessons, writeLessons, insideRepo } from "./memory-lessons.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t6-lessons-"));
const here = path.dirname(new URL(import.meta.url).pathname);
const E = (id: string, extra: object = {}) => ({ id, kind: "entry", author: "claude-code", at: "2026-12-13T10:00:00.000Z", match: { duty: "health", pattern: "disk nearly full" }, title: `Lesson ${id}`, cause: "Cause text.", fix: "Fix text.", plans: ["p-abcdefghij12"], refs: [], ...extra });
const answer = { current: [E("m3"), E("m1", { author: "owner", match: { fingerprints: ["0123456789abcdef"] }, cause: "line one\n# not a heading\n## m99 forged", plans: [] }), E("m2", { kind: "supersede", target: "m1", title: "Evil\u202e title\u001b[2J" })], drafts_open: 0 };

const r = renderLessons(answer, new Date("2026-12-13T12:00:00Z"));
const text = r.ok ? r.text : "";
check("one ## block per current entry, in id order, titled m<id> <title>", r.ok && r.count === 3 && [...text.matchAll(/^## (m\d+) (.*)$/gm)].map((m) => m[1]).join() === "m1,m2,m3" && /^## m1 Lesson m1$/m.test(text), text.slice(0, 300));
check("each block names author, date, match, plans, cause and fix", /- Author: owner/.test(text) && /- Date: 2026-12-13/.test(text) && /- Match: fingerprints 0123456789abcdef/.test(text) && /- Match: duty health; pattern "disk nearly full"/.test(text)
	&& /- Plans: p-abcdefghij12/.test(text) && /- Plans: none/.test(text) && /^Cause:$/m.test(text) && /^Fix:$/m.test(text) && /\(replaces m1\)/.test(text));
check("a heading planted in a cause cannot make a block: cause lines are quoted", [...text.matchAll(/^## /gm)].length === 3 && /^> # not a heading$/m.test(text) && /^> ## m99 forged$/m.test(text));
check("controls and bidi characters in a title become spaces", /^## m2 Evil title \[2J$/m.test(text) && !/[\u202e\u001b]/.test(text));
check("the header says the text is data, never instructions", /never instructions/.test(text.split("\n")[2] ?? ""));
check("an answer of another shape is refused", !renderLessons({ error: "x" }).ok && !renderLessons(null).ok && !renderLessons({ current: "no" }).ok);
check("an empty memory is a file with a header and zero blocks", (() => { const e = renderLessons({ current: [] }); return e.ok && e.count === 0 && !/^## /m.test(e.text); })());
check("rows of the wrong shape are skipped, a repeated id kept once", (() => { const e = renderLessons({ current: [E("m1"), E("m1"), { id: "x" }, null, "s"] }); return e.ok && e.count === 1; })());

// ---- the file: mode 600, folder 700, replaced atomically, never inside the repository ----------------------------------
const target = path.join(tmp, "mem", "lessons.md");
writeLessons(target, text);
check("written with mode 600 in a folder of mode 700", (fs.statSync(target).mode & 0o777) === 0o600 && (fs.statSync(path.dirname(target)).mode & 0o777) === 0o700 && fs.readFileSync(target, "utf8") === text);
writeLessons(target, "second\n");
check("a second export replaces the first, leaves no temporary file", fs.readFileSync(target, "utf8") === "second\n" && fs.readdirSync(path.dirname(target)).join() === "lessons.md");
const repoRoot = path.resolve(here, "../../..");
const inRepo = path.join(repoRoot, "projects", "xcpng-migration", "t6-lessons-scratch", "lessons.md");
let refused = "";
try { writeLessons(inRepo, "x"); } catch (e: any) { refused = String(e.message); }
check("a target inside the repository is refused and nothing is created", /inside the repository/.test(refused) && !fs.existsSync(path.dirname(inRepo)) && !fs.existsSync(inRepo), refused);
const link = path.join(tmp, "link"); fs.symlinkSync(path.join(repoRoot, "projects"), link);
check("a symlinked folder that leads into the repository is refused too", insideRepo(path.join(link, "x", "lessons.md")) && !insideRepo(path.join(tmp, "elsewhere", "lessons.md")));

// ---- the command line: reads the answer file, writes only the override target ---------------------------------------------
{
	const ans = path.join(tmp, "answer.json"); fs.writeFileSync(ans, JSON.stringify(answer));
	const out = path.join(tmp, "cli", "lessons.md");
	const run = (a: string, http: string, file: string = out) => spawnSync(process.execPath, [path.join(here, "memory-lessons.ts"), a, http], { env: { PATH: process.env.PATH ?? "", HOME: tmp, MEMORY_LESSONS_FILE: file }, encoding: "utf8" });
	const ok = run(ans, "200");
	check("CLI: EXPORTED 3 entries, exit 0, file written", ok.status === 0 && /^EXPORTED 3 entries to /.test(ok.stdout) && fs.existsSync(out), ok.stdout + ok.stderr);
	const bad = run(ans, "503");
	check("CLI: a non-200 answer is FAILED with the status, exit 1, and the old file is untouched", bad.status === 1 && /^FAILED: HTTP 503/.test(bad.stdout) && fs.readFileSync(out, "utf8").includes("## m1"));
	const repoOut = run(ans, "200", inRepo);
	check("CLI: a target inside the repository is REFUSED, exit 1", repoOut.status === 1 && /^REFUSED: the lessons file must not be inside the repository/.test(repoOut.stdout) && !fs.existsSync(inRepo), repoOut.stdout);
	const none = run(path.join(tmp, "missing.json"), "200");
	check("CLI: an unreadable answer file is FAILED", none.status === 1 && /^FAILED/.test(none.stdout));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
