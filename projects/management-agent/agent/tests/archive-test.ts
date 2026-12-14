// archive-test.ts: unit tests for archiving conversations (src/archive.ts): which conversations the automatic sweep
// archives, how a manual archive or restore request is checked, and what the console's list looks like.
// Run: node projects/management-agent/agent/tests/archive-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { CompactionEntry } from "@earendil-works/pi-durable";
import { ARCHIVE_PROTECTED, AUTO_ARCHIVE_DAYS, INCIDENT_ARCHIVE_HOURS, INCIDENT_READ_ONLY, EXPLAIN_READ_ONLY, askRefusal, statusNames, incidentKeyOfName, COMPACTION_ENTRY_KIND, applyArchive, autoArchiveCandidates, conversationList, lastActivity, lastCompaction, parseArchiveRequest } from "../src/archive.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const DAY = 86_400_000, now = Date.parse("2026-12-04T20:00:00Z");

// --- constants ---
check("the default is 3 days; ops, watch and triage are never archived automatically", AUTO_ARCHIVE_DAYS === 3 && ["ops", "watch", "triage"].every((n) => ARCHIVE_PROTECTED.includes(n)));

// --- last activity: the newest model timestamp among the newest entries; entries without one are skipped ---
check("last activity from the newest timestamped entry", lastActivity([{ model: [{ timestamp: now - 5 }] }, { model: [{ timestamp: now - 9 }] }]) === now - 5);
check("last activity skips bookkeeping entries with no model and bad timestamps", lastActivity([{ kind: "x" }, { model: [{ timestamp: "soon" }] }, { model: [{ timestamp: now - 7 }] }]) === now - 7);
check("last activity unknown when no entry has a timestamp", lastActivity([{ kind: "x" }]) === undefined && lastActivity([]) === undefined);
// Wave 1 speed task 2: a compaction summary carries a model timestamp but is housekeeping, not use (the idle compactor
// would otherwise reset the 10-minute and 3-day clocks it and the sweep read).
const summaryEntry = { kind: COMPACTION_ENTRY_KIND, model: [{ timestamp: now - 1 }] };
check("the compaction entry kind is pi-durable's own (its exported CompactionEntry.kind, so an upgrade that renames it fails here)", COMPACTION_ENTRY_KIND === (CompactionEntry as any).kind && COMPACTION_ENTRY_KIND === "pi.compaction", String((CompactionEntry as any).kind));
check("last activity ignores compaction summaries", lastActivity([summaryEntry, { model: [{ timestamp: now - 9 }] }]) === now - 9 && lastActivity([summaryEntry]) === undefined);
check("last compaction: the newest summary's timestamp; none gives undefined", lastCompaction([{ model: [{ timestamp: now - 2 }] }, summaryEntry, { kind: COMPACTION_ENTRY_KIND, model: [{ timestamp: now - 50 }] }]) === now - 1 && lastCompaction([{ model: [{ timestamp: now }] }]) === undefined);

// --- automatic sweep ---
const names = ["ops", "watch", "triage", "old-a", "old-b", "fresh", "exact", "unknown", "gone"];
const last: Record<string, number | undefined> = { ops: now - 30 * DAY, watch: now - 30 * DAY, triage: now - 30 * DAY, "old-a": now - 4 * DAY, "old-b": now - 10 * DAY, fresh: now - 2 * DAY, exact: now - 3 * DAY, unknown: undefined, gone: now - 9 * DAY };
const cand = autoArchiveCandidates(names, last, { gone: { at: "2026-12-01T00:00:00.000Z", by: "owner" } }, now);
check("sweep: unused for 3 days or more is archived (3 days exactly included)", cand.includes("old-a") && cand.includes("old-b") && cand.includes("exact"), JSON.stringify(cand));
check("sweep: used within 3 days is kept", !cand.includes("fresh"));
check("sweep: protected conversations are never archived", !cand.some((n) => ARCHIVE_PROTECTED.includes(n)));
check("sweep: unknown activity is left alone (never archive on a guess)", !cand.includes("unknown"));
check("sweep: an archived one is not archived again", !cand.includes("gone"));
check("sweep: another limit in days is honoured", autoArchiveCandidates(["old-a"], last, {}, now, 5).length === 0);

// --- manual requests ---
const known = ["ops", "watch", "lab-1", "lab-2"];
const ok = parseArchiveRequest({ action: "archive", names: ["lab-1", "lab-2", "lab-1"] }, known);
check("request: archive names, duplicates removed", ok.action === "archive" && JSON.stringify(ok.names) === '["lab-1","lab-2"]', JSON.stringify(ok));
check("request: restore is the other action", parseArchiveRequest({ action: "restore", names: ["lab-1"] }, known).action === "restore");
const refuses = (body: any) => { try { parseArchiveRequest(body, known); return false; } catch { return true; } };
check("request: refuses an unknown action, no names, a non-array and too many names", refuses({ action: "delete", names: ["lab-1"] }) && refuses({ action: "archive", names: [] }) && refuses({ action: "archive", names: "lab-1" }) && refuses({ action: "archive", names: Array.from({ length: 201 }, (_, i) => `n${i}`) }));
check("request: refuses an unknown or malformed name (no prototype names either)", refuses({ action: "archive", names: ["nope"] }) && refuses({ action: "archive", names: ["constructor"] }) && refuses({ action: "archive", names: ["../x"] }));
check("request: ops can be archived by hand? no: ops is the main conversation", refuses({ action: "archive", names: ["ops"] }));
check("request: watch and triage CAN be archived by hand (only the sweep leaves them)", !refuses({ action: "archive", names: ["watch"] }));

// --- applying ---
const doc: any = { byName: {} };
const r1 = applyArchive(doc, ["lab-1", "lab-2"], "archive", "owner", now, { "lab-1": now - DAY });
check("apply archive: records time, who and the last activity; reports what changed", doc.byName["lab-1"]?.by === "owner" && doc.byName["lab-1"].at === new Date(now).toISOString() && doc.byName["lab-1"].last_active === new Date(now - DAY).toISOString() && JSON.stringify(r1) === '["lab-1","lab-2"]');
const r2 = applyArchive(doc, ["lab-1"], "archive", "auto", now + 1, {});
check("apply archive again: unchanged, not reported", JSON.stringify(r2) === "[]" && doc.byName["lab-1"].by === "owner");
const r3 = applyArchive(doc, ["lab-2", "lab-9"], "restore", "owner", now, {});
check("apply restore: removes the record; a name not archived is not reported", !("lab-2" in doc.byName) && JSON.stringify(r3) === '["lab-2"]');

// --- the console's list ---
const list = conversationList({ ops: 1, "lab-1": 5, "lab-2": 9 }, doc.byName, { "lab-1": now - DAY, "lab-2": now - 3600_000 });
check("list: every conversation with id, last activity and archive state; ops first, then by name",
	list.map((c) => c.name).join() === "ops,lab-1,lab-2" && list[1].archived === true && list[1].archived_by === "owner" && list[2].archived === false && list[2].last_active === new Date(now - 3600_000).toISOString() && list[0].protected === true, JSON.stringify(list));

// ---- task 3b: per-incident triage conversations are archived after 24 h unused, never deleted; "triage" stays protected.
{
	const HOUR = 3_600_000;
	const inc = ["incident-guard-guest-a-1", "incident-guard-guest-a-2", "incident-hw-host-1", "incident-old-1", "lab-day"];
	const lastInc: Record<string, number | undefined> = { "incident-guard-guest-a-1": now - 25 * HOUR, "incident-guard-guest-a-2": now - 23 * HOUR, "incident-hw-host-1": now - 24 * HOUR, "incident-old-1": undefined, "lab-day": now - 25 * HOUR };
	const due = autoArchiveCandidates(inc, lastInc, {}, now);
	check("incident conversations: archived at 24 h unused (exactly 24 h included), not before", INCIDENT_ARCHIVE_HOURS === 24 && due.includes("incident-guard-guest-a-1") && due.includes("incident-hw-host-1") && !due.includes("incident-guard-guest-a-2"), due.join());
	check("incident conversations: unknown activity is left alone; other names keep the 3-day rule", !due.includes("incident-old-1") && !due.includes("lab-day"));
	check("the old triage conversation is still never archived automatically", ARCHIVE_PROTECTED.includes("triage") && !autoArchiveCandidates(["triage"], { triage: now - 30 * DAY }, {}, now).length);
	const d2 = { byName: {} as any };
	check("archiving an incident conversation only marks it (the map gains a record; nothing is removed)", applyArchive(d2, ["incident-hw-host-1"], "archive", "auto", now, { "incident-hw-host-1": now - 25 * HOUR }).join() === "incident-hw-host-1" && d2.byName["incident-hw-host-1"]?.by === "auto");
}

// ---- task 3b fix round 1: status names (I2), the reserved prefix (I3), the key of an incident name (M5).
{
	const map = { triage: 2, "lab-1": 5, "incident-guard-guest-a-1": 7, "incident-guard-guest-a-2": 8, "old-lab": 9 };
	const arch: any = { "incident-guard-guest-a-1": { at: "x", by: "auto" }, "old-lab": { at: "x", by: "owner" } };
	check("I2: status names leave out archived incident-* names only (archived owner conversations stay, open incidents stay)",
		JSON.stringify(Object.keys(statusNames(map, arch))) === JSON.stringify(["triage", "lab-1", "incident-guard-guest-a-2", "old-lab"]));
	check("I3: askRefusal refuses incident-* with the one read-only line, allows other names", askRefusal("incident-hw-host-3") === INCIDENT_READ_ONLY && !INCIDENT_READ_ONLY.includes("\n") && askRefusal("ops") === undefined && askRefusal("incidental") === undefined);
	check("I4: askRefusal refuses explain-* with its own one read-only line; explain without the dash is allowed", askRefusal("explain-0123456789") === EXPLAIN_READ_ONLY && !EXPLAIN_READ_ONLY.includes("\n") && askRefusal("explainer") === undefined);
	check("M5: incidentKeyOfName reads the key of incident-<key>-<n>, nothing else", incidentKeyOfName("incident-guard-guest-a-12") === "guard-guest-a" && incidentKeyOfName("incident-x") === undefined && incidentKeyOfName("lab-1") === undefined && incidentKeyOfName("triage") === undefined);
	const HOUR = 3_600_000;
	// M5 wiring: main.ts fills an empty incident conversation's activity from its key's record time before this call.
	// main.ts wiring (it cannot run outside the container): read from the source.
	const src = (await import("node:fs")).readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
	check("3.6: statusNames leaves archived explain-* names out too, keeps unarchived ones",
		JSON.stringify(Object.keys(statusNames({ "explain-0123456789": 7, "explain-abcdefabcd": 8 }, { "explain-0123456789": { at: "2026-12-10T00:00:00Z", by: "auto" } }))) === JSON.stringify(["explain-abcdefabcd"]));
	check("I2 wiring: both status routes (MCP agent_status, GET /api/status) use statusNames", (src.match(/\.\.\.statusNames\(await namesMap\(\), await archivedMap\(\)\)/g) ?? []).length === 2);
	check("I2 wiring: the console list reads entries only for names that are not archived", /lastActiveAll\(Object\.keys\(ids\)\.filter\(\(n\) => !Object\.hasOwn\(arch, n\)\)\)/.test(src));
	check("I2 wiring: start-up configures only names that are not archived, and a restore configures the restored ones",
		// Roadmap 3.6: archived explain-* conversations are skipped the same way (they accumulate like incident-*).
		/!\(\(k\.startsWith\(INCIDENT_PREFIX\) \|\| isExplainName\(k\)\) && Object\.hasOwn\(archivedAtStart, k\)\)/.test(src) && /if \(action === "restore"\) for \(const n of changed\)[\s\S]{0,200}conv\.configure\(agentFor\(n\), context\)/.test(src));
	check("M5 wiring: the sweep falls back to the key's record time for an incident conversation with no activity", /incidentKeyOfName\(n\)/.test(src) && /last\[n\] = t;/.test(src));
	check("M5: an empty incident conversation with a fallback time 25 h old is archived", autoArchiveCandidates(["incident-x-y-1"], { "incident-x-y-1": now - 25 * HOUR }, {}, now).join() === "incident-x-y-1");
}

if (fails) { console.log(`archive-test: ${fails} FAILED`); process.exit(1); }
console.log("archive-test: all passed");
