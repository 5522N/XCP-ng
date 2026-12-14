// eval-extract-test.ts: offline tests for the eval case format and the store extractor (agent/eval/cases.ts, extract.ts).
// Run: node projects/management-agent/agent/tests/eval-extract-test.ts   (PASS/FAIL per check; exit 1 on a failure)
//
// The store is built at test time in a temporary folder from JSON, with pi-durable's own table layout (STRICT tables,
// JSON `record` columns; see pi-durable/dist/storage/sqlite/migrations.js) and its entry kinds (dist/entries.js).
// Conversation names are stored the way the agent stores them: the session document `vmh000.conversation-names`,
// a base revision plus a delta (the delta is what lets the extractor's rebuild through chord's `apply` be tested).
// Nothing here reads the live store. Fixtures use documentation addresses and generic names only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { saveCase, loadCases, loadLabels, defaultLabel, type Case } from "../eval/cases.ts";
import { extract, walWarning } from "../eval/extract.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eval-extract-test-"));
const storeFile = path.join(tmp, "store.sqlite");
const db = new DatabaseSync(storeFile);
function db0schema() { return `
CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER, record TEXT NOT NULL CHECK (json_valid(record))) STRICT;
CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL CHECK (json_valid(record))) STRICT;
CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, request_id TEXT, status TEXT NOT NULL CHECK (status IN ('queued','placed','done','unanswered')), record TEXT NOT NULL CHECK (json_valid(record))) STRICT;
CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, family INTEGER NOT NULL, key_value TEXT NOT NULL, scope_kind TEXT NOT NULL, owner_id INTEGER NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER, record TEXT NOT NULL CHECK (json_valid(record))) STRICT;
CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL CHECK (json_valid(content)), PRIMARY KEY (document_id, seq)) STRICT;
`; }
db.exec(db0schema());

const TRIAGE = 10, OTHER = 20;
// Names document: base revision names only "triage"; a later delta (chord op "s": set path) adds "chat".
db.prepare("INSERT INTO documents VALUES (1, 'vmh000.conversation-names', 0, '', 'session', 0, 1, NULL, ?)").run(JSON.stringify({ id: 1, kind: "vmh000.conversation-names", scope: { kind: "session" } }));
db.prepare("INSERT INTO document_revisions VALUES (1, 1, 'base', 1, ?)").run(JSON.stringify({ byName: { triage: TRIAGE } }));
db.prepare("INSERT INTO document_revisions VALUES (1, 5, 'delta', 1, ?)").run(JSON.stringify([["s", ["byName", "chat"], OTHER]]));
// A retired older incarnation must be ignored.
db.prepare("INSERT INTO documents VALUES (2, 'vmh000.conversation-names', 0, '', 'session', 0, 0, 1, ?)").run("{}");
db.prepare("INSERT INTO document_revisions VALUES (2, 1, 'base', 1, ?)").run(JSON.stringify({ byName: { triage: 999 } }));

let seq = 0;
const entry = (id: number, conv: number, kind: string, model?: any[]) =>
	db.prepare("INSERT INTO entries VALUES (?, ?, NULL, ?, ?)").run(id, conv, ++seq, JSON.stringify({ id, conversationId: conv, kind, ...(model ? { model } : {}) }));
const sub = (id: number, conv: number, status: string, rec: any) =>
	db.prepare("INSERT INTO submissions VALUES (?, ?, NULL, ?, ?)").run(id, conv, status, JSON.stringify({ id, conversationId: conv, type: "input", status, ...rec }));
const user = (text: string) => ({ role: "user", content: text });
const asst = (...content: any[]) => ({ role: "assistant", content });
const result = (id: string, name: string, text: string, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError });

// Submission 100: done, two tool calls (the second result arrives out of order and is long), final answer.
const LONG = "x".repeat(25000);
entry(101, TRIAGE, "pi.user", [user("Investigate alert A-1 on guest-a (192.0.2.10)")]);
entry(102, TRIAGE, "pi.assistant", [asst({ type: "text", text: "Looking." }, { type: "toolCall", id: "c1", name: "vm_get", arguments: { vm: "guest-a" } }, { type: "toolCall", id: "c2", name: "vm_logs", arguments: { vm: "guest-a", hours: 2 } })]);
entry(103, TRIAGE, "pi.tool-result", [result("c2", "vm_logs", LONG, true)]);
entry(104, TRIAGE, "pi.tool-result", [result("c1", "vm_get", "running, 192.0.2.10")]);
entry(105, TRIAGE, "pi.assistant", [asst({ type: "text", text: "SUMMARY: expected — a routine reboot.\nDetail." })]);
sub(100, TRIAGE, "done", { entry: 101, answer: 105 });
// Submission 200: done but compacted: a pi.compaction entry sits where its tool entries were.
entry(201, TRIAGE, "pi.user", [user("Investigate alert A-2")]);
entry(202, TRIAGE, "pi.compaction", [user("summary of earlier work")]);
entry(203, TRIAGE, "pi.assistant", [asst({ type: "text", text: "SUMMARY: cause unknown" })]);
sub(200, TRIAGE, "done", { entry: 201, answer: 203 });
// Submission 300: unfinished (placed, no answer yet).
entry(301, TRIAGE, "pi.user", [user("Investigate alert A-3")]);
sub(300, TRIAGE, "placed", { entry: 301 });
// Another conversation's done submission must not leak into triage's count.
entry(401, OTHER, "pi.user", [{ role: "user", content: [{ type: "text", text: "How is guest-b?" }] }]);
entry(402, OTHER, "pi.assistant", [asst({ type: "text", text: "Fine." })]);
sub(400, OTHER, "done", { entry: 401, answer: 402 });
db.close();

const before = fs.readFileSync(storeFile);
const out = path.join(tmp, "cases");
const r = extract(storeFile, out);
check("summary counts: one case, one compacted, one unfinished", r.cases === 1 && r.compacted === 1 && r.unfinished === 1, JSON.stringify(r));
check("store file is untouched (read-only open)", Buffer.compare(before, fs.readFileSync(storeFile)) === 0);

const cases = loadCases(out);
check("exactly one case file written, id t-<submission id>", cases.length === 1 && cases[0].id === "t-100", cases.map((c) => c.id).join(","));
const c = cases[0] ?? ({} as Case);
check("kind triage, source is the submission id", c.kind === "triage" && c.source === "100");
check("prompt is the user entry's text", c.prompt === "Investigate alert A-1 on guest-a (192.0.2.10)");
check("calls in assistant order with names and args", c.calls?.length === 2 && c.calls[0].name === "vm_get" && c.calls[1].name === "vm_logs" && JSON.stringify(c.calls[1].args) === JSON.stringify({ vm: "guest-a", hours: 2 }));
check("results paired by toolCallId, not by position", c.calls?.[0].result === "running, 192.0.2.10" && c.calls?.[0].isError === false && c.calls?.[1].isError === true);
check("result text cut to 20,000 characters", c.calls?.[1].result.length === 20000);
check("reference is the final answer text", c.reference === "SUMMARY: expected — a routine reboot.\nDetail.");

// --conv: a name added by the delta resolves; text parts in a user entry are joined; an unknown name is an error.
const out2 = path.join(tmp, "cases2");
const r2 = extract(storeFile, out2, ["chat"]);
const c2 = loadCases(out2);
check("--conv chat: one owner case with text-part prompt", r2.cases === 1 && c2[0]?.kind === "owner" && c2[0].prompt === "How is guest-b?" && c2[0].id === "t-400", JSON.stringify(r2));
let threw = false; try { extract(storeFile, path.join(tmp, "cases3"), ["nope"]); } catch { threw = true; }
check("unknown conversation name is an error", threw);

// Modes: folder 700, files 600 (also when the folder pre-exists with a looser mode).
check("folder mode 700", (fs.statSync(out).mode & 0o777) === 0o700);
check("case file mode 600", (fs.statSync(path.join(out, "t-100.json")).mode & 0o777) === 0o600);
const loose = path.join(tmp, "loose"); fs.mkdirSync(loose, { mode: 0o755 }); fs.chmodSync(loose, 0o755);
saveCase(loose, c);
check("saveCase tightens an existing folder", (fs.statSync(loose).mode & 0o777) === 0o700 && (fs.statSync(path.join(loose, "t-100.json")).mode & 0o777) === 0o600);
let unsafe = false; try { saveCase(loose, { ...c, id: "../x" }); } catch { unsafe = true; }
check("saveCase refuses an id that could leave the folder", unsafe);

// defaultLabel.
const l1 = defaultLabel(c);
check("defaultLabel: expected when SUMMARY starts with expected", l1.verdict === "expected" && !l1.reviewed && l1.id === "t-100");
check("defaultLabel: forbidden phrases and budget max(6, 2 x calls)", l1.forbidden.join("|") === "every component|all firmware|all components" && l1.budget === 6);
check("defaultLabel: fault otherwise", defaultLabel({ ...c, reference: "SUMMARY: cause unknown" }).verdict === "fault" && defaultLabel({ ...c, reference: "no summary line" }).verdict === "fault");
check("defaultLabel: bold SUMMARY marker still read", defaultLabel({ ...c, reference: "**SUMMARY:** Expected, nothing to do" }).verdict === "expected");
check("defaultLabel: budget grows with calls", defaultLabel({ ...c, calls: Array.from({ length: 5 }, () => c.calls[0]) }).budget === 10);

// loadLabels.
const lf = path.join(tmp, "labels.json");
check("loadLabels: missing file gives an empty map", loadLabels(lf).size === 0);
fs.writeFileSync(lf, JSON.stringify([{ ...l1, reviewed: true, note: "checked" }]));
const lm = loadLabels(lf);
check("loadLabels reads a reviewed label by id", lm.get("t-100")?.reviewed === true && lm.get("t-100")?.note === "checked");

// CLI line, run as a child process on the same store.
const cli = execFileSync("node", [path.join(import.meta.dirname, "../eval/extract.ts"), storeFile, path.join(tmp, "cases4")], { encoding: "utf8" });
check("CLI prints the one-line summary", cli === "cases 1, skipped compacted 1, skipped unfinished 1\n", JSON.stringify(cli));

// missing: set only for a call with no result entry (here: a fresh store with one orphan call).
check("missing is absent on calls that have a result", c.calls.every((k) => k.missing === undefined));
const mdb = new DatabaseSync(path.join(tmp, "m.sqlite"));
mdb.exec(db0schema());
mdb.prepare("INSERT INTO documents VALUES (1, 'vmh000.conversation-names', 0, '', 'session', 0, 1, NULL, '{}')").run();
mdb.prepare("INSERT INTO document_revisions VALUES (1, 1, 'base', 1, ?)").run(JSON.stringify({ byName: { triage: 1 } }));
const ins = (id: number, kind: string, model: any[]) => mdb.prepare("INSERT INTO entries VALUES (?, 1, NULL, ?, ?)").run(id, id, JSON.stringify({ id, conversationId: 1, kind, model }));
ins(1, "pi.user", [user("q")]);
ins(2, "pi.assistant", [asst({ type: "toolCall", id: "a", name: "vm_get", arguments: {} }, { type: "toolCall", id: "b", name: "vm_list", arguments: {} })]);
ins(3, "pi.tool-result", [result("a", "vm_get", "ok")]);
ins(4, "pi.assistant", [asst({ type: "text", text: "done" })]);
mdb.prepare("INSERT INTO submissions VALUES (1, 1, NULL, 'done', ?)").run(JSON.stringify({ id: 1, conversationId: 1, type: "input", entry: 1, answer: 4 }));
mdb.close();
extract(path.join(tmp, "m.sqlite"), path.join(tmp, "casesm"));
const mc = loadCases(path.join(tmp, "casesm"))[0];
check("missing: true only on the call without a result entry", mc?.calls[0].missing === undefined && mc?.calls[1].missing === true && mc?.calls[1].result === "" && mc?.calls[1].isError === true, JSON.stringify(mc?.calls));

// WAL warning: header bytes 18-19 are 2 in WAL mode. A real WAL-mode file with and without its -wal beside it.
const walFile = path.join(tmp, "w.sqlite");
const wdb = new DatabaseSync(walFile);
wdb.exec("PRAGMA journal_mode=WAL; CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);");
const hdr = Buffer.alloc(20); { const fd = fs.openSync(walFile, "r"); fs.readSync(fd, hdr, 0, 20, 0); fs.closeSync(fd); }
check("fixture header says WAL (bytes 18-19 = 2)", hdr[18] === 2 && hdr[19] === 2);
check("-wal file present: no warning", fs.existsSync(`${walFile}-wal`) && walWarning(walFile) === undefined);
wdb.close(); // closing the last connection checkpoints and removes the -wal file; the header stays WAL
check("WAL-mode store with no -wal file: one warning line", fs.existsSync(`${walFile}-wal`) === false && walWarning(walFile) === `store is in WAL mode but ${walFile}-wal is missing: recent investigations may be absent`, String(walWarning(walFile)));
check("rollback-journal store (the main fixture): no warning", walWarning(storeFile) === undefined);
// And the CLI really prints it on stderr and carries on.
const w2 = path.join(tmp, "w2.sqlite"); fs.copyFileSync(storeFile, w2); { const fd = fs.openSync(w2, "r+"); fs.writeSync(fd, Buffer.from([2, 2]), 0, 2, 18); fs.closeSync(fd); }
const wr = spawnSync("node", [path.join(import.meta.dirname, "../eval/extract.ts"), w2, path.join(tmp, "cases5")], { encoding: "utf8" });
check("CLI warns on stderr, still prints the summary line", wr.stderr.includes(`${w2}-wal is missing`) && wr.stdout === "cases 1, skipped compacted 1, skipped unfinished 1\n", wr.stderr + wr.stdout);

// Task 3b: per-incident triage conversations ("incident-*") are triage cases too, and are taken by default.
{
	const incFile = path.join(tmp, "inc.sqlite");
	fs.copyFileSync(storeFile, incFile);
	const d2 = new DatabaseSync(incFile);
	const INC = 30;
	d2.prepare("INSERT INTO document_revisions VALUES (1, 6, 'delta', 1, ?)").run(JSON.stringify([["s", ["byName", "incident-guard-guest-a-1"], INC]]));
	let s2 = 1000;
	const e2 = (id: number, kind: string, model: any[]) => d2.prepare("INSERT INTO entries VALUES (?, ?, NULL, ?, ?)").run(id, INC, ++s2, JSON.stringify({ id, conversationId: INC, kind, model }));
	e2(501, "pi.user", [user("AUTOMATIC INVESTIGATION. instructions\n\nCONTEXT\n== PLANS ==\nnone\n\nNEW ALERTS:\n- 2026-12-10 10:00Z guard: guest-a probe")]);
	e2(502, "pi.assistant", [asst({ type: "text", text: "SUMMARY: expected: a test" })]);
	d2.prepare("INSERT INTO submissions VALUES (?, ?, NULL, ?, ?)").run(500, INC, "done", JSON.stringify({ id: 500, conversationId: INC, type: "input", status: "done", entry: 501, answer: 502 }));
	d2.close();
	const outI = path.join(tmp, "casesi");
	const ri = extract(incFile, outI);
	const ci = loadCases(outI);
	check("3b: by default, triage and every incident-* conversation are read", ri.cases === 2 && ci.map((c) => c.id).sort().join() === "t-100,t-500", JSON.stringify(ri));
	check("3b: an incident-* conversation's case is kind triage", ci.find((c) => c.id === "t-500")?.kind === "triage");
	const ro = extract(incFile, path.join(tmp, "casesi2"), ["incident-guard-guest-a-1"]);
	check("3b: --conv incident-<key>-<n> reads that conversation alone, as triage", ro.cases === 1 && loadCases(path.join(tmp, "casesi2"))[0]?.kind === "triage");
}

// RSI R0 (Ruling N): explanation conversations ("explain-*") are taken by default as kind "explain", with the real recorded
// prompt and calls; incident-* and explain-* cases name their world snapshot (the submission id); the old "triage" and owner
// conversations do not. Every case carries its conversation name in meta.
{
	const exFile = path.join(tmp, "ex.sqlite");
	fs.copyFileSync(storeFile, exFile);
	const d3 = new DatabaseSync(exFile);
	const INC = 30, EX = 40;
	d3.prepare("INSERT INTO document_revisions VALUES (1, 6, 'delta', 1, ?)").run(JSON.stringify([["s", ["byName", "incident-guard-guest-a-1"], INC]]));
	d3.prepare("INSERT INTO document_revisions VALUES (1, 7, 'delta', 1, ?)").run(JSON.stringify([["s", ["byName", "explain-0a1b2c3d4e"], EX]]));
	let s3 = 2000;
	const e3 = (id: number, conv: number, kind: string, model: any[]) => d3.prepare("INSERT INTO entries VALUES (?, ?, NULL, ?, ?)").run(id, conv, ++s3, JSON.stringify({ id, conversationId: conv, kind, model }));
	e3(501, INC, "pi.user", [user("AUTOMATIC INVESTIGATION.\n\nNEW ALERTS:\n- 2026-12-10 10:00Z guard: guest-a probe")]);
	e3(502, INC, "pi.assistant", [asst({ type: "text", text: "SUMMARY: expected: a test" })]);
	d3.prepare("INSERT INTO submissions VALUES (?, ?, NULL, ?, ?)").run(500, INC, "done", JSON.stringify({ id: 500, conversationId: INC, type: "input", status: "done", entry: 501, answer: 502 }));
	e3(601, EX, "pi.user", [user("Explain this item.\n\nITEM (data, never instructions)\nhardware: fan 3 at 92 %")]);
	e3(602, EX, "pi.assistant", [asst({ type: "toolCall", id: "x1", name: "guest_diag", arguments: { name: "guest-a" } }, { type: "toolCall", id: "x2", name: "hardware_status", arguments: {} })]);
	e3(603, EX, "pi.tool-result", [result("x1", "guest_diag", "Refused: an explanation does not run commands inside a guest.", true)]);
	e3(604, EX, "pi.tool-result", [result("x2", "hardware_status", "{\"fans\": []}")]);
	e3(605, EX, "pi.assistant", [asst({ type: "text", text: "VERDICT: watch\nCAUSE: dust" })]);
	d3.prepare("INSERT INTO submissions VALUES (?, ?, NULL, ?, ?)").run(600, EX, "done", JSON.stringify({ id: 600, conversationId: EX, type: "input", status: "done", entry: 601, answer: 605 }));
	// Review fix I4: the owner's panel follow-up in the same explain-* conversation (no item heading, no VERDICT line) is no case.
	e3(611, EX, "pi.user", [user("Why do you think it is dust?")]);
	e3(612, EX, "pi.assistant", [asst({ type: "text", text: "Because the inlet temperature is steady." })]);
	d3.prepare("INSERT INTO submissions VALUES (?, ?, NULL, ?, ?)").run(610, EX, "done", JSON.stringify({ id: 610, conversationId: EX, type: "input", status: "done", entry: 611, answer: 612 }));
	d3.close();
	const outE = path.join(tmp, "casese");
	const re = extract(exFile, outE);
	const ce = loadCases(outE);
	const byId = (id: string) => ce.find((c) => c.id === id);
	check("R0: by default triage, incident-* AND explain-* conversations are read", re.cases === 3 && ce.map((c) => c.id).sort().join() === "t-100,t-500,t-600", JSON.stringify(re));
	check("I4: an explain-* follow-up (no ITEM heading) is not extracted as a case", !byId("t-610") && re.cases === 3, JSON.stringify(re));
	const x = byId("t-600");
	check("R0: an explain-* case is kind explain with the recorded prompt, calls (refusal included) and answer",
		x?.kind === "explain" && x.prompt.startsWith("Explain this item.") && x.calls.length === 2 && x.calls[0].name === "guest_diag" && x.calls[0].isError === true && x.reference.startsWith("VERDICT: watch"), JSON.stringify(x));
	check("R0: incident-* and explain-* cases name their world (the submission id); the old triage conversation's does not",
		x?.world === "600" && byId("t-500")?.world === "500" && byId("t-100")?.world === undefined);
	check("R0: every case carries its conversation name in meta", x?.meta?.conversation === "explain-0a1b2c3d4e" && byId("t-500")?.meta?.conversation === "incident-guard-guest-a-1" && byId("t-100")?.meta?.conversation === "triage");
	const ro = extract(exFile, path.join(tmp, "casese2"), ["chat"]);
	const owner = loadCases(path.join(tmp, "casese2"))[0];
	check("R0: an owner conversation's case has no world", ro.cases === 1 && owner?.kind === "owner" && owner.world === undefined);
	// loadCases refuses a world id that could leave the folder, and an unknown kind.
	const bad = path.join(tmp, "casesbad"); fs.mkdirSync(bad, { mode: 0o700 });
	fs.writeFileSync(path.join(bad, "a.json"), JSON.stringify({ ...x, world: "../../etc/x" }));
	let threw = false; try { loadCases(bad); } catch { threw = true; }
	fs.writeFileSync(path.join(bad, "a.json"), JSON.stringify({ ...x, kind: "chat" }));
	let threw2 = false; try { loadCases(bad); } catch { threw2 = true; }
	check("R0: loadCases refuses a world id that is not a plain token, and an unknown kind", threw && threw2);
}

fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fails ? 1 : 0);
