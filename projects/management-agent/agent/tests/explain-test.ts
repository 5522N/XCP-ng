// explain-test.ts: unit tests for the pure explain library (roadmap 3.6, Task 3): src/explain.ts.
// Keys and their parser, the answer parser and its code check, the explanation store (atomic write, caps), the stale rules and
// the eval-case export, proved against the REAL eval reader (eval/cases.ts). Offline: scratch folders only, no broker, no
// Keychain, no network; fixed dates; generic names; no site values.
// Run: node projects/management-agent/agent/tests/explain-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as X from "../src/explain.ts";
import { loadCases, saveCase, loadLabels } from "../eval/cases.ts";

let fails = 0, total = 0;
const check = (name: string, ok: boolean, detail = "") => { total++; if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const J = JSON.stringify;
const H = 3600_000;
const scratch = mkdtempSync(join(tmpdir(), "explain-test-"));

// ---- keys ------------------------------------------------------------------------------------------------------------
const item = { at: "2026-12-10T09:00:00Z", duty: "hardware", level: "alert", text: "controller hot" };
const fk = X.feedKey(item);
check("feedKey shape", /^feed:[0-9a-f]{12}$/.test(fk), fk);
check("feedKey is stable", fk === X.feedKey({ ...item }));
for (const f of ["at", "duty", "level", "text"] as const) check(`feedKey differs when ${f} differs by one character`, X.feedKey({ ...item, [f]: item[f] + "x" }) !== fk);
check("feedKey separates fields (shifted boundary differs)", X.feedKey({ at: "a", duty: "bc", level: "d", text: "e" }) !== X.feedKey({ at: "ab", duty: "c", level: "d", text: "e" }));
check("parseKey feed round-trip", J(X.parseKey(fk)) === J({ kind: "feed", hash: fk.slice(5) }));
check("parseKey unusual", J(X.parseKey("unusual:hw.ctrl.slot:up:1765350000000")) === J({ kind: "unusual", series: "hw.ctrl.slot", direction: "up", start: 1765350000000 }));
check("parseKey rise", J(X.parseKey("rise:1765350000000:trend:inlet")) === J({ kind: "rise", at: 1765350000000, trend: "trend:inlet" }));
for (const s of ["hw.inlet", "hw.cpu1", "hw.cpu2", "hw.ctrl", "hw.ctrl.slot", "hw.pcizone.max"]) check(`parseKey accepts judged series ${s}`, X.parseKey(`unusual:${s}:down:3600000`) !== null);
const bad: [string, string][] = [
	["upper-case hex", "feed:" + fk.slice(5).toUpperCase().replace(/[0-9]/g, "A")],
	["11 hex", "feed:" + fk.slice(5, 16)], ["13 hex", fk + "0"],
	["unknown series", "unusual:hw.fan.1:up:3600000"], ["VM series", "unusual:vm.abc.cpu:up:3600000"],
	["bad direction", "unusual:hw.inlet:sideways:3600000"], ["negative start", "unusual:hw.inlet:up:-1"], ["non-numeric start", "unusual:hw.inlet:up:abc"],
	["rise with trend:fan", "rise:1765350000000:trend:fan"], ["rise without trend", "rise:1765350000000"],
	["over 120 characters", "unusual:hw.inlet:up:" + "1".repeat(110)],
	["control character", "feed:" + "0".repeat(11) + "\n"], ["control in unusual", "unusual:hw.inlet:up:12\u0000"],
	["trailing text", fk + " x"], ["empty", ""], ["unknown kind", "other:abc"], ["trailing newline on rise", "rise:1765350000000:trend:ctrl\n"],
];
for (const [n, k] of bad) check(`parseKey refuses ${n}`, X.parseKey(k) === null);
check("parseKey refuses a non-string", X.parseKey(undefined as any) === null);
const cn = X.convName(fk);
check("convName shape", /^explain-[0-9a-f]{10}$/.test(cn), cn);
check("convName is stable and key-specific", cn === X.convName(fk) && cn !== X.convName(X.feedKey({ ...item, text: "other" })));

// ---- parseAnswer -----------------------------------------------------------------------------------------------------
const RAW = [
	"VERDICT: watch", "CAUSE: probably the nightly backup loading the controller", "EVIDENCE:",
	"- controller rose 8 C in 12 min [hw.ctrl@01:05]", "- a backup marker at the start [marker@01:00]", "- the plan that ran it [plan p-abc123]",
	"- an earlier lesson [memory m3]", "- a claim with no reference", "NEXT: none",
].join("\n");
const pa = X.parseAnswer(RAW);
check("parseAnswer verdict", pa.verdict === "watch");
check("parseAnswer cause", pa.cause === "probably the nightly backup loading the controller", pa.cause);
check("parseAnswer evidence count", pa.evidence.length === 5, J(pa.evidence));
check("parseAnswer evidence refs", J(pa.evidence.map((e) => e.ref)) === J(["hw.ctrl@01:05", "marker@01:00", "plan p-abc123", "memory m3", null]), J(pa.evidence));
check("parseAnswer evidence text excludes the ref", pa.evidence[0].text === "controller rose 8 C in 12 min", pa.evidence[0].text);
check("parseAnswer evidence starts unchecked (ok false)", pa.evidence.every((e) => e.ok === false));
check("parseAnswer next", pa.next === "none");
const nv = X.parseAnswer("CAUSE: probably dust\nEVIDENCE:\n- a thing [memory m1]");
check("parseAnswer with no VERDICT gives verdict null", nv.verdict === null && nv.cause === "probably dust" && nv.evidence.length === 1);
check("parseAnswer unknown verdict word gives null", X.parseAnswer("VERDICT: maybe\nCAUSE: x").verdict === null);
check("parseAnswer is case-tolerant and trims", X.parseAnswer("  verdict:  ACT \nCAUSE:  probably  x \nNEXT: restart y").verdict === "act");
check("parseAnswer act has next", X.parseAnswer("VERDICT: act\nCAUSE: probably x\nNEXT: replace the fan").next === "replace the fan");
check("parseAnswer without NEXT gives null", X.parseAnswer("VERDICT: nothing\nCAUSE: probably x").next === null);
check("parseAnswer of empty text", (() => { const r = X.parseAnswer(""); return r.verdict === null && r.cause === "" && r.evidence.length === 0 && r.next === null; })());
check("parseAnswer ignores an evidence bullet before EVIDENCE:", X.parseAnswer("- stray [memory m1]\nVERDICT: nothing\nCAUSE: x").evidence.length === 0);
check("parseAnswer takes the LAST bracket as the ref", X.parseAnswer("VERDICT: nothing\nCAUSE: x\nEVIDENCE:\n- reading [sic] high [hw.inlet@10:00]").evidence[0].ref === "hw.inlet@10:00");

// ---- checkAnswer -----------------------------------------------------------------------------------------------------
/** Local-time epoch ms for a day and clock time (the library resolves HH:MM in the agent host's local time). */
const at = (d: number, hh: number, mm: number) => new Date(2026, 11, d, hh, mm, 0, 0).getTime();
const given = {
	memoryIds: new Set(["m3"]), plans: new Set(["p-abc123"]), markers: [at(10, 1, 0)], series: ["hw.ctrl", "hw.inlet"],
	from: at(10, 0, 0), to: at(10, 6, 0), reports: new Set(["r-0001"]),
};
const ck = X.checkAnswer(pa, given);
const ev = ck.answer.evidence;
check("checkAnswer keeps a given series@HH:MM in the window", ev[0].ok === true, J(ev[0]));
check("checkAnswer resolves marker@HH:MM within 2 minutes", ev[1].ok === true);
check("checkAnswer keeps a given plan", ev[2].ok === true);
check("checkAnswer keeps memory m3 (given)", ev[3].ok === true);
check("checkAnswer marks an evidence line with no ref ok:false", ev[4].ok === false);
check("checkAnswer does not strike when all memory refs were given", !ck.flags.some((f) => f.startsWith("memory_struck")));
check("checkAnswer leaves a proven cause alone, no flag", ck.answer.cause === pa.cause && !ck.flags.includes("cause_unproven"));
const mk = (lines: string[], cause = "probably x") => X.parseAnswer(["VERDICT: watch", `CAUSE: ${cause}`, "EVIDENCE:", ...lines].join("\n"));
const c99 = X.checkAnswer(mk(["- bad [memory m99]", "- good [memory m3]"]), given);
check("checkAnswer strikes memory m99 not given", c99.answer.evidence[0].ok === false && c99.flags.includes("memory_struck:1"), J(c99));
check("checkAnswer keeps memory m3 given", c99.answer.evidence[1].ok === true);
const c2 = X.checkAnswer(mk(["- a [memory m98]", "- b [memory m99]"]), given);
check("checkAnswer counts struck memory refs", c2.flags.includes("memory_struck:2"), J(c2.flags));
const cp = X.checkAnswer(mk(["- a [plan p-nope]"]), given);
check("checkAnswer marks a plan not in plans ok:false", cp.answer.evidence[0].ok === false);
const cr = X.checkAnswer(mk(["- a [report r-0001]", "- b [report r-9999]"]), given);
check("checkAnswer resolves reports against the given set", cr.answer.evidence[0].ok === true && cr.answer.evidence[1].ok === false);
const cs = X.checkAnswer(mk(["- a [hw.fan.1@01:00]"]), given);
check("checkAnswer: a series not given does not resolve", cs.answer.evidence[0].ok === false);
const co = X.checkAnswer(mk(["- a [hw.ctrl@07:00]"]), given);
check("checkAnswer: series@HH:MM outside [from, to] does not resolve", co.answer.evidence[0].ok === false);
check("checkAnswer: series@HH:MM at the window's edges resolves", X.checkAnswer(mk(["- a [hw.ctrl@00:00]", "- b [hw.ctrl@06:00]"]), given).answer.evidence.every((e) => e.ok));
const cm = X.checkAnswer(mk(["- a [marker@01:02]", "- b [marker@01:03]", "- c [marker@00:58]", "- d [marker@00:57]"]), given);
check("checkAnswer: marker@ within +-2 min resolves, outside does not", J(cm.answer.evidence.map((e) => e.ok)) === J([true, false, true, false]), J(cm.answer.evidence));
const multi = { ...given, from: at(10, 20, 0), to: at(11, 4, 0), markers: [at(11, 1, 0)] };
check("checkAnswer: a window across midnight resolves a clock time on the later day", X.checkAnswer(mk(["- a [hw.ctrl@01:00]", "- b [marker@01:00]", "- c [hw.ctrl@12:00]"]), multi).answer.evidence.map((e) => e.ok).join() === "true,true,false");
check("checkAnswer: a malformed clock time does not resolve", X.checkAnswer(mk(["- a [hw.ctrl@25:99]", "- b [hw.ctrl@1:5]"]), given).answer.evidence.every((e) => !e.ok));
check("checkAnswer: an unknown ref grammar does not resolve", X.checkAnswer(mk(["- a [something else]"]), given).answer.evidence[0].ok === false);
const un = X.checkAnswer(mk(["- a claim [plan p-nope]", "- b claim"], "the backup did it"), given);
check("checkAnswer adds probably to an unproven cause and flags it", un.answer.cause === "probably the backup did it" && un.flags.includes("cause_unproven"), J(un));
const un2 = X.checkAnswer(mk([], "Controller hot"), given);
check("checkAnswer lowers the first letter when adding probably", un2.answer.cause === "probably controller hot", un2.answer.cause);
const un3 = X.checkAnswer(mk(["- a [plan p-nope]"], "Probably the backup"), given);
check("checkAnswer leaves a cause already saying probably (any case) alone, no flag", un3.answer.cause === "Probably the backup" && !un3.flags.includes("cause_unproven"));
const pr = X.checkAnswer(mk(["- a [plan p-abc123]"], "the backup did it"), given);
check("checkAnswer: a cause with a resolving ref needs no probably", pr.answer.cause === "the backup did it" && !pr.flags.includes("cause_unproven"));
const noV = X.checkAnswer(X.parseAnswer("just some prose"), given);
check("checkAnswer flags unparsed when there is no verdict", noV.flags.includes("unparsed") && noV.answer.verdict === null);
check("checkAnswer does not flag unparsed with a verdict", !ck.flags.includes("unparsed"));
check("checkAnswer does not mutate its input", pa.evidence.every((e) => e.ok === false) && pa.cause === "probably the nightly backup loading the controller");
check("checkAnswer of an empty cause adds no probably", X.checkAnswer(X.parseAnswer("VERDICT: nothing"), given).answer.cause === "");

// ---- store -----------------------------------------------------------------------------------------------------------
const NOW = Date.parse("2026-12-14T12:00:00Z");
const ex = (n: number, o: Partial<X.Explanation> = {}): X.Explanation => ({
	key: `rise:${1765350000000 + n}:trend:ctrl`, kind: "rise", snapshot: { label: "controller +11 C" }, at: new Date(NOW - n * 60_000).toISOString(),
	verdict: "watch", cause: "probably a backup", evidence: [{ text: "x", ref: "hw.ctrl@01:05", ok: true }], memory_cited: [], flags: [],
	conv: "explain-0123456789", model: "model-a", prompt_version: "pv1", asks: [], ...o,
});
const sf = join(scratch, "explanations.json");
check("loadStore of a missing file is empty", J(X.loadStore(sf)) === "{}");
const st: X.Store = {};
for (let i = 0; i < 1005; i++) st[ex(i).key] = ex(i);
const pruned = X.prune(st, NOW);
check("prune keeps the newest 1,000", Object.keys(pruned).length === 1000 && !pruned[ex(1004).key] && !!pruned[ex(0).key] && !!pruned[ex(999).key]);
const old = ex(1, { key: "rise:1:trend:inlet", at: new Date(NOW - 181 * 24 * H).toISOString() });
const edge = ex(2, { key: "rise:2:trend:inlet", at: new Date(NOW - 180 * 24 * H).toISOString() });
const p2 = X.prune({ [old.key]: old, [edge.key]: edge, [ex(3).key]: ex(3) }, NOW);
check("prune drops entries older than 180 days (exactly 180 stays)", !p2[old.key] && !!p2[edge.key] && !!p2[ex(3).key]);
check("prune does not mutate its input", Object.keys(st).length === 1005);
check("prune drops an entry with an unreadable time first", !X.prune({ a: ex(1, { key: "a", at: "not a date" }) }, NOW)["a"]);
X.saveStore(sf, { [ex(1).key]: ex(1) });
check("saveStore then loadStore round-trips", J(X.loadStore(sf)) === J({ [ex(1).key]: ex(1) }));
check("saveStore leaves no temp file", readdirSync(scratch).filter((f) => f.startsWith("explanations.json")).length === 1, J(readdirSync(scratch)));
check("saveStore file mode is 600", (statSync(sf).mode & 0o777) === 0o600, (statSync(sf).mode & 0o777).toString(8));
writeFileSync(sf + ".tmp", "{ half written");
writeFileSync(sf + ".tmp-1", "{ half written");
check("a half-written temp file never replaces the store", J(X.loadStore(sf)) === J({ [ex(1).key]: ex(1) }));
X.saveStore(sf, { [ex(2).key]: ex(2) });
check("saveStore replaces the store from a good write even with stale temp files around", J(X.loadStore(sf)) === J({ [ex(2).key]: ex(2) }));
const before = readFileSync(sf, "utf8");
let threw = false;
try { X.saveStore(sf, { bad: { ...ex(3), snapshot: { n: 10n as any } } }); } catch { threw = true; }
check("a failed save leaves the store as it was and no new temp file", threw && readFileSync(sf, "utf8") === before && readdirSync(scratch).filter((f) => f.startsWith("explanations.json") && !f.includes(".tmp")).length === 1);
writeFileSync(sf, "{ not json");
let cthrew = ""; try { X.loadStore(sf); } catch (e: any) { cthrew = String(e.message); }
check("loadStore of a corrupt file throws, naming the file (never a silent empty store)", cthrew.includes("explanations.json"), cthrew);

// ---- staleReason -----------------------------------------------------------------------------------------------------
const none = { supersededMemory: new Set<string>(), fixedFps: new Set<string>() };
const cited = ex(1, { memory_cited: ["m3", "m5"], snapshot: { fp: "0123456789abcdef" } });
check("staleReason: nothing changed is null", X.staleReason(cited, none) === null);
const sm = X.staleReason(cited, { ...none, supersededMemory: new Set(["m5"]) });
check("staleReason: a superseded cited memory id", typeof sm === "string" && sm.includes("m5") && !sm.includes("\n"), String(sm));
check("staleReason: a superseded id that was not cited is ignored", X.staleReason(cited, { ...none, supersededMemory: new Set(["m9"]) }) === null);
const sfp = X.staleReason(cited, { ...none, fixedFps: new Set(["0123456789abcdef"]) });
check("staleReason: a fixed fp", typeof sfp === "string" && /fixed/i.test(sfp), String(sfp));
check("staleReason: a fixed fp that is not this one is ignored", X.staleReason(cited, { ...none, fixedFps: new Set(["fedcba9876543210"]) }) === null);
const stretch = ex(1, { key: "unusual:hw.inlet:up:3600000", kind: "unusual", snapshot: { until: 10 * H } });
check("staleReason: growth of 2 h exactly counts", typeof X.staleReason(stretch, { ...none, grownUntil: 12 * H }) === "string");
check("staleReason: growth of just under 2 h does not", X.staleReason(stretch, { ...none, grownUntil: 12 * H - 1 }) === null);
check("staleReason: growth of more than 2 h counts", typeof X.staleReason(stretch, { ...none, grownUntil: 15 * H }) === "string");
check("staleReason: no grownUntil fact is null", X.staleReason(stretch, none) === null);
check("staleReason: a stretch with no recorded end ignores growth", X.staleReason(ex(1, { snapshot: {} }), { ...none, grownUntil: 99 * H }) === null);

// ---- toEvalCase (through the real eval reader) -----------------------------------------------------------------------
const rated = ex(7, { key: fk, kind: "feed", snapshot: { at: item.at, duty: "hardware", level: "alert", text: "controller hot 192.0.2.7" }, verdict: "act", cause: "probably the fan", evidence: [{ text: "temp rose", ref: "hw.ctrl@01:05", ok: true }], rating: "right" });
const right = X.toEvalCase(rated) as { case: any; label: any };
const wrong = X.toEvalCase({ ...rated, key: X.feedKey({ ...item, text: "w" }), conv: "explain-aaaaaaaaaa", rating: "wrong", rating_note: "it was the backup" }) as { case: any; label: any };
const cdir = join(scratch, "cases");
saveCase(cdir, right.case); saveCase(cdir, wrong.case);
const back = loadCases(cdir);
check("toEvalCase: both cases load through the real reader as kind owner", back.length === 2 && back.every((c) => c.kind === "owner"), J(back.map((c) => c.kind)));
check("toEvalCase: case id is the conversation name and source the key", right.case.id === "explain-0123456789" && right.case.source === fk);
check("toEvalCase: the prompt carries the item as data and no instruction", right.case.prompt.includes("controller hot") && /data/i.test(right.case.prompt));
check("toEvalCase: the reference is the answer in the fixed format", /^VERDICT: act$/m.test(right.case.reference) && /^CAUSE: probably the fan$/m.test(right.case.reference) && right.case.reference.includes("- temp rose [hw.ctrl@01:05]"));
check("toEvalCase: the reference round-trips through parseAnswer", J(X.parseAnswer(right.case.reference).evidence.map((e) => e.ref)) === J(["hw.ctrl@01:05"]));
const lf = join(scratch, "labels.json");
writeFileSync(lf, J([right.label, wrong.label]));
const labels = loadLabels(lf);
check("toEvalCase: right gives an expected label the real reader accepts", labels.get(right.case.id)?.verdict === "expected" && labels.get(right.case.id)?.reviewed === true);
check("toEvalCase: wrong gives a fault label carrying the owner's note", labels.get("explain-aaaaaaaaaa")?.verdict === "fault" && labels.get("explain-aaaaaaaaaa")?.note === "it was the backup");
let ut = false; try { X.toEvalCase(ex(1)); } catch { ut = true; }
check("toEvalCase refuses an unrated explanation", ut);

rmSync(scratch, { recursive: true, force: true });
console.log(`\n${total - fails}/${total} checks passed`);
process.exit(fails ? 1 : 0);
