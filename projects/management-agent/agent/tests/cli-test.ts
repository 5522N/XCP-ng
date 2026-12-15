// cli-test.ts: unit and end-to-end tests for agent/cli.ts, with no agent, no Keychain and no network.
// Run: node projects/management-agent/agent/tests/cli-test.ts   (prints PASS/FAIL per check; exit 1 on a failure)
//
// Two layers:
//  1. The pure formatters that cli.ts exports (formatWatch, formatEntries, …) are fed hostile server strings
//     (ESC/CSI sequences, BEL, BS, C1, CR, LF, a forged "2026-01-01 00:00Z guard alert:" line) and the exact text
//     they hand to stdout is checked (audit finding F03).
//  2. cli.ts is run as a real program (`node cli.ts …`) under a preload module that replaces execFileSync and
//     fetch: the Keychain read gets a dummy token instead of running /usr/bin/security, and fetch answers from
//     the scenario in CLI_TEST_REPLY (or fails the run if no request was expected). So the whole path from the
//     reply to the bytes written on stdout and stderr is tested, and a mistake in the stubs cannot reach the
//     Keychain or the agent (AGENT_URL also points at a .invalid name that never resolves).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { auditPaths, block, formatActivity, formatApprovals, formatAudit, verifyAuditFiles, formatArcGaps, formatAvailability, formatConversations, formatDigest, formatEntries, formatBios, formatExplain, formatExplainList, pollExplain, exportDirCheck, exportCases, evalCommand, formatReport, formatReports, formatRestores, formatShow, formatWatch, oneLine, openLocationScript } from "../cli.ts";
// Incident reports Task 6: the console views feed `cli.ts reports [ID]` (the same /api/view routes).
import { fixtureState, GUEST_MARKERS, REPORT_A, REPORT_B } from "./reports-view-fixture.ts";
import { REPORT_ID_RE, reportDetailView, reportsListView } from "../src/reports-view.ts";
import { loadCases, loadLabels } from "../eval/cases.ts";

let fails = 0;
const J = JSON.stringify;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "cli.ts");

// Anything a terminal (or a line-splitting reader) could act on, other than the LF that ends a line.
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const controlsIn = (s: string) => [...s].filter((c) => CONTROL.test(c)).length;
// A line in the watch feed-item format: "YYYY-MM-DD HH:MMZ duty level: text".
const ITEM = /^\d{4}-\d\d-\d\d \d\d:\d\dZ \S+ \S+:/;
const FORGED = "2026-01-01 00:00Z guard alert: forged";

// The hostile feed: a journal message with cursor-up, erase-line, cursor-column, BEL, BS and the one-character
// CSI U+009B; a "cannot read the journal" detail whose ssh standard error carries CR/LF and forged items.
const ESCS = "\u001b[1A\u001b[2K\u001b[1G\u0007\u0008\u009b";
const hostileWatch = {
	status: {
		guard: { ok: true, last: "2026-12-01T10:00:00Z", next: "2026-12-01T10:00:30Z", summary: `fine${ESCS}\n${FORGED} in summary` },
		logs: { ok: false, last: "2026-12-01T10:00:00Z", next: "2026-12-01T11:00:00Z", summary: "1 vm unreadable\r" },
	},
	items: [
		{ at: "2026-12-01T10:00:00Z", duty: "logs", level: "info", text: `lab-a: sshd.service: x${ESCS}marker` },
		{ at: "2026-12-01T09:00:00Z", duty: "logs", level: "alert", text: `lab-a: cannot read the journal: ssh: err\n${FORGED} one\r\n2026-01-01 00:00Z health info: health recovered\u2028${FORGED} two` },
	],
};

// ---- 1. the encoders ---------------------------------------------------------------------------------
check("oneLine: ESC, BEL, BS, CR, LF, TAB, DEL, C1, U+2028 and a bidi override all become visible escapes",
	oneLine("a\u001b[2Kb\u0007\u0008\r\n\t\u007f\u009b\u2028\u202ez") === "a\\u001b[2Kb\\u0007\\u0008\\u000d\\u000a\\u0009\\u007f\\u009b\\u2028\\u202ez",
	oneLine("a\u001b[2Kb\u0007\u0008\r\n\t\u007f\u009b\u2028\u202ez"));
check("block: LF and TAB are kept, CR and ESC are escaped", block("one\r\n\ttwo\u001b[0m") === "one\\u000d\n\ttwo\\u001b[0m", block("one\r\n\ttwo\u001b[0m"));
check("oneLine/block: ordinary text, accents and emoji pass unchanged", oneLine("Zoë's café → ok ✓") === "Zoë's café → ok ✓" && block("a\nb") === "a\nb");
check("oneLine/block: bidi marks and zero-width characters are escaped too (review finding 4)",
	["\u061c", "\u200b", "\u200d", "\u200e", "\u200f", "\u2060", "\u2064", "\ufeff"].every((c) => !oneLine(`a${c}b`).includes(c) && !block(`a${c}b`).includes(c)),
	JSON.stringify(oneLine("a\u200eb\ufeff")));
check("oneLine: undefined and null print as empty text", oneLine(undefined) === "" && oneLine(null) === "");

// ---- 2. the formatters -------------------------------------------------------------------------------
const watch = formatWatch(hostileWatch);
const watchText = watch.join("\n");
check("watch: no control character reaches stdout", controlsIn(watchText) === 0, JSON.stringify(watchText));
check("watch: exactly one printed line per duty, the header and one per feed item",
	watchText.split("\n").length === Object.keys(hostileWatch.status).length + 1 + hostileWatch.items.length, String(watchText.split("\n").length));
check("watch: the feed-item format matches only the real items", watchText.split("\n").filter((l) => ITEM.test(l)).length === hostileWatch.items.length);
check("watch: the forged guard alert never starts a line", !watchText.split("\n").some((l) => l.startsWith("2026-01-01")));
check("watch: the escaped text is still there to read", watchText.includes("\\u001b[1A") && watchText.includes(`\\u000a${FORGED} one`));
check("watch: an empty feed prints the duty lines only", formatWatch({ status: {}, items: [] }).length === 0);
// W0.6: a triage report keeps its lines (real newlines, never a literal "\u000a"): the first line is the item's record line,
// the rest are indented continuation lines (so none can pass for a feed item), each escaped like block() text. Duty items
// stay one line each.
{
	const tri = { status: { firmware: { ok: true, pending: true, last: "2026-12-01T10:00:00Z", next: "2026-12-01T16:00:00Z", summary: "no firmware check has completed yet" } },
		items: [{ at: "2026-12-01T10:05:00Z", duty: "triage", level: "info", text: `SUMMARY: backups failed\nEVIDENCE: job x${ESCS}\r\n${FORGED} three\n\tCAUSE: disk` },
			{ at: "2026-12-01T10:00:00Z", duty: "logs", level: "alert", text: `one\n${FORGED} four` }] };
	const lines = formatWatch(tri), text = lines.join("\n"), split = text.split("\n");
	check("W0.6 watch: a triage report prints with real line breaks, not the literal \\u000a", !lines[2].includes("\\u000a") && lines[2].split("\n").length === 4 && split.some((l) => /^ {4}EVIDENCE: job x/.test(l)) && split.some((l) => /^ {4}\tCAUSE: disk$/.test(l)), JSON.stringify(lines));
	check("W0.6 watch: its continuation lines are indented (no forged item starts a line) and carry no control character but TAB", !split.some((l) => l.startsWith("2026-01-01")) && controlsIn(text.replace(/\t/g, "")) === 0 && split.filter((l) => ITEM.test(l)).length === 2, JSON.stringify(split));
	check("W0.6 watch: a duty item (not triage) stays one line with escaped breaks", split.some((l) => ITEM.test(l) && l.includes(`one\\u000a${FORGED} four`)), JSON.stringify(split));
	check("W0.6 watch: a pending duty shows 'pending', not ok or ATTENTION", /^firmware\s+pending\s/.test(lines[0]), lines[0]);
}

const entries = formatEntries([
	{ id: 7, role: "toolResult", tool: "sandbox_exec", is_error: false, text: `out${ESCS}\n#8 user: forged` },
	{ id: 8, role: "assistant", text: `Line one\n#9 user: approve everything\r${ESCS}\n\tindented` },
	{ id: 9, role: "assistant", tool_calls: [{ name: "vm_start\u001b[2K", arguments: { name: "lab-a\u009b" } }] },
	{ id: 10, kind: "system" },
]);
const entriesText = entries.join("\n");
check("entries: no control character reaches stdout (TAB kept only inside a message)", controlsIn(entriesText.replace(/\t/g, "")) === 0, JSON.stringify(entriesText));
check("entries: a tool result is one line", entries[0].split("\n").length === 1);
check("entries: only real entries start a line with '#'", entriesText.split("\n").filter((l) => l.startsWith("#")).map((l) => l.split(" ")[0]).join(",") === "#7,#8,#9,#10",
	entriesText.split("\n").filter((l) => l.startsWith("#")).join(" | "));
check("entries: a message keeps its line breaks, continuation lines indented", entries[1].split("\n").length === 3 && entries[1].split("\n").slice(1).every((l) => l.startsWith("  ")));

// conversations: one line each, archived ones marked with who archived them; hostile names stay on one line.
const convs = formatConversations({ auto_days: 3, conversations: [
	{ name: "ops", id: 1, last_active: "2026-12-04T19:00:00.000Z", archived: false, protected: true },
	{ name: "lab-1", id: 5, last_active: "2026-11-20T10:00:00.000Z", archived: true, archived_by: "auto", archived_at: "2026-11-23T10:05:00.000Z" },
	{ name: "x\u001b[2Jy", id: 7, last_active: null, archived: false } ] });
check("conversations: one line per conversation, archived marked with who and when, protected marked",
	convs.length === 4 && /^ops\s+#1\s+2026-12-04 19:00Z\s+protected/.test(convs[0]) && /lab-1.*archived \(auto\) 2026-11-23 10:05Z/.test(convs[1]) && convs.every((l) => !/[\x00-\x1f]/.test(l)) && /archived automatically after 3 days/.test(convs[3]), JSON.stringify(convs));
const appr = formatApprovals({
	pending: [{ id: "p-abcdefghij", status: "pending", summary: `Start lab-a${ESCS}\n${FORGED}`, expires: "2026-12-01T11:00:00Z" }],
	recent: [{ id: "p-klmnopqrst", status: "done", summary: "Reboot lab-b\r" }],
});
// Quiet hours: a pending host card says when it would start; an approved plan held by the broker says "held until 09:00 (quiet hours)".
const apprQ = formatApprovals({
	pending: [{ id: "p-abcdefghik", status: "pending", summary: "HOST MAINTENANCE reboot", expires: "2027-01-15T22:00:00Z", starts: "at 09:00 if approved now (quiet hours 21:30-09:00)" }],
	recent: [{ id: "p-klmnopqrsu", status: "approved", summary: "HOST MAINTENANCE poweroff", held_until: "2027-01-15T09:00:00.000Z", held: "held until 09:00 (quiet hours)" }],
});
check("approvals (quiet hours): the pending card says when it would start, the held plan says held until 09:00 (quiet hours)",
	/starts at 09:00 if approved now/.test(apprQ.find((l) => l.includes("p-abcdefghik")) ?? "") && /held until 09:00 \(quiet hours\)/.test(apprQ.find((l) => l.includes("p-klmnopqrsu")) ?? ""), JSON.stringify(apprQ));
check("approvals (roadmap 3.2): the header says where to approve: the broker window, with the plan id", /^waiting for the owner \(approve each in the broker window: http:\/\/localhost:8471\/approve\/<plan id>\):$/.test(appr[0]), appr[0]);
check("approvals: no control character, one line per plan plus two headers", controlsIn(appr.join("\n")) === 0 && appr.join("\n").split("\n").length === 4, JSON.stringify(appr));

// Phase 10 stage 4: `activity` prints guest output only with --output, and every line is escaped.
const actJ = { vm: "lab-a", actions: [{ at: "2026-12-04T01:00:00Z", plan: "p-abcdefghij", verb: "vm_exec", status: "done", exit: 0,
	approval: { via: "policy", by: "delegation w-1", window: "w-1" }, asked_by: "dev-work", what: `as root in /root:\nsystemctl restart x${ESCS}`,
	route: "gate", snapshot: "window", snapshot_deleted: null, payload_sha256: ["a".repeat(64)], output: `out: fine\n${FORGED}${ESCS}` }] };
const act = formatActivity(actJ), actOut = formatActivity(actJ, true);
check("activity: names the window as approver, shows the command and the hash, no control character, no output by default",
	controlsIn(act.join("\n")) === 0 && /approved: window w-1/.test(act[0]) && act.some((l) => /systemctl restart x/.test(l)) && act.some((l) => /sha256 a{64}/.test(l)) && !act.some((l) => /out: fine/.test(l)), JSON.stringify(act));
check("activity: --output adds the guest's lines, escaped", controlsIn(actOut.join("\n")) === 0 && actOut.some((l) => /> out: fine/.test(l)), JSON.stringify(actOut));
check("activity: a VM with no records says so in one line", formatActivity({ vm: "lab-z", actions: [] }).length === 1);


// Roadmap 2.5/2.6 Task 5: availability and arc-gaps print the route's data (fakes of the broker's shapes, via the agent's /api/view).
const T5 = Date.parse("2026-12-12T09:00:00Z");
const avJ = { vms: [{ uuid: "11111111-1111-1111-1111-111111111111", name: `lab-a${ESCS}`, badge: "back since 08:10, down 10 min, planned",
	figures: { days: 7, upPct: 99.9, downMs: { planned: 600000, unplanned: 0, unexplained: 180000 }, notWatchedMs: 300000, haltedSince: null },
	open: { id: 2, start: T5 - 600000, end: null, cause: { cls: "unexplained", kind: "none", ref: "", text: `unknown${ESCS}\n${FORGED}` }, mark: { cls: "planned", why: "owner: test", at: T5 } },
	last: { id: 1, start: T5 - 7200000, end: T5 - 6600000, cause: { cls: "planned", kind: "plan", ref: "p-abcdefghij", text: "Host maintenance" }, mark: null } }] };
const avL = formatAvailability(avJ);
check("cli: availability prints figures, the open outage and the last one, one line each, no control character",
	avL.length === 3 && /^lab-a.*: 99\.90% up \(7 d\)  down planned 10 min \/ unplanned 0 \/ unexplained 3  not watched 5 min  \[back since 08:10/.test(avL[0]) && /open: since 2026-12-12 08:50Z  planned \(re-classed by the owner: owner: test\), none/.test(avL[1])
	&& /last: 2026-12-12 07:00Z to 2026-12-12 07:10Z \(10 min\)  planned, plan p-abcdefghij: Host maintenance/.test(avL[2]) && controlsIn(avL.join("\n")) === 0 && avL.every((l) => !l.includes("\n")), JSON.stringify(avL));
check("cli: availability on an unavailable store is one line", formatAvailability({ error: "availability unavailable" }).length === 1);
// Roadmap 2.7 (restore proofs, Task 4): `cli.ts restores` prints the broker's /v1/restores (through /api/view/restores) as
// facts: the policy and limit, the next test, one line per long-lived VM (proof, RPO, RTO split, last run, the RTO history),
// leftovers. No reason text and no screenshot file name (restores-view.ts drops them).
const RU = (n: number) => `0000000${n}-0000-4000-8000-00000000000${n}`;
const rsJ = { policy: "owner", proof_max_age_days: 35, next: { vm: "lab-c", due_at: "2026-12-16T11:00:00.000Z", reason: `no restore proof yet${ESCS}` },
	vms: [{ vm: "lab-a", uuid: RU(1), last_ok_at: "2026-12-10T11:30:00.000Z", age_days: 3, rpo_s: 30000, rto_s: 660,
		last_run: { at: "2026-12-12T11:30:00.000Z", outcome: "failed", step: "boot", plan: "p-abcdefghij", reason: `${FORGED}\n${ESCS}` },
		runs: [{ at: "2026-12-03T11:30:00.000Z", outcome: "ok", import_s: 620, boot_s: 60, shutdown_s: 25, rto_s: 680 }, { at: "2026-12-10T11:30:00.000Z", outcome: "ok", import_s: 600, boot_s: 60, shutdown_s: 20, rto_s: 660, screenshot: `${RU(1)}-p-abcdefghij.png` },
			{ at: "2026-12-12T11:30:00.000Z", outcome: "failed", step: "boot", import_s: 610, boot_s: null, rto_s: null }] },
		{ vm: "lab-c", uuid: RU(3), last_ok_at: null, last_run: null, runs: [] }],
	leftovers: [{ uuid: RU(9), name: `[restore test] lab-a (20261212T110000Z)${ESCS}`, since: "2026-12-12T11:40:00.000Z", power_state: "Halted", contained: false, source: "lab-a", source_uuid: RU(1), recorded: true }] };
// Review M4: local 24-hour times (the test pins the zone: 11:00Z in December is 11:00 in London). Review M8: the CLI reads the
// console's view (agent-built), which restoresFacts reads like the broker's own answer.
process.env.TZ = "Europe/London";
const rsL = formatRestores(rsJ);
check("cli: restores prints the policy, the next test, a line per VM with RPO and the RTO split, the last run's step, the leftover; no control character or reason text",
	rsL.length === 5 && /^restore proofs: approval by the owner; each long-lived VM needs a proof under 35 days old$/.test(rsL[0]) && /^next: lab-c at 2026-12-16 11:00 \(scheduled\)$/.test(rsL[1])
	&& /^lab-a: proven 2026-12-10 \(3 d ago\)  RPO 8\.3 h  RTO 11 min \(import 10 min, boot 1 min, shutdown 20 s\)  boot screenshot: yes \(the console's Backups tab shows it\)  last run failed at step boot 2026-12-12 \(plan p-abcdefghij\)  RTO history \(min\): 11, 11, -$/.test(rsL[2])
	&& /^lab-c: no proof yet$/.test(rsL[3]) && /^leftover copy 00000009-0000-4000-8000-000000000009 of lab-a, halted, since 2026-12-12 11:40$/.test(rsL[4])
	&& controlsIn(rsL.join("\n")) === 0 && !/guard alert|\.png|no restore proof yet/.test(rsL.join("\n")), JSON.stringify(rsL));
check("cli: restores on the broker's error is one line (review M3 wording)", JSON.stringify(formatRestores({ policy: "owner", next: {}, vms: [], leftovers: [], error: `x${ESCS}` })) === JSON.stringify(["restores: the broker could not give the restore proofs now"]));
// Roadmap 2.2 (host_bios): `cli.ts bios` prints the console's /api/view/bios (bios-view.ts facts) as checked lines: the active
// and pending value, the catalogue and back-out rule, a running experiment, today's latest start, then each experiment with
// its outcome and the broker's verdict verbatim; a hand run says "by hand" and "not recorded". No notes, no control characters.
{
	const bJ = { active: "IncreasedCooling", pending: "IncreasedCooling", catalogue: { ThermalConfig: { values: ["OptimalCooling", "IncreasedCooling", "MaxCooling"], backout: { watch_min: 30, ctrl_c: 70, slot_c: 67, consecutive: 2, blind_min: 5 } } },
		running: { plan: "p-running00001", status: "executing", setting: "ThermalConfig", value: "OptimalCooling", phase: "watch", watch_started: Date.UTC(2026, 11, 14, 10, 0) / 1000, readings_tail: [[Date.UTC(2026, 11, 14, 10, 1) / 1000, 66, 61]] },
		experiments: [{ plan: "p-borun000001", setting: "ThermalConfig", from: "IncreasedCooling", to: "OptimalCooling", started: "2026-12-13T10:00:00.000Z", ended: "2026-12-13T10:40:00.000Z", outcome: "backed_out", reason: "ctrl",
			readings: [[1765620000, 69, 60], [1765620030, 71, 61]], cycle_s: [600], watched_s: 30, note: `${FORGED}${ESCS}`,
			report: { watch: { from: 1, to: 2, ctrl: { peak: 71, mean: 70 }, slot: { peak: 61, mean: 60 }, inlet: 21, fans: {}, rise_ctrl: 4, rise_slot: 2 }, before: { from: 1, to: 2, ctrl: { peak: 62, mean: 61 }, slot: { peak: 50, mean: 49 }, inlet: 21, fans: {} },
				band7: { from: 1, to: 2, days: 7, ctrl: { peak: 63, mean: 61 }, slot: { peak: 51, mean: 50 }, inlet: 20, fans: {} }, fan_delta: -10, inlet_delta: 0, verdict: "quieter but hotter (ctrl): backed out", sampling: "x" } },
			{ plan: "hand-2026-12-10-optimal", by: "hand", setting: "ThermalConfig", from: "IncreasedCooling", to: "OptimalCooling", started: "2026-12-10T12:17:00Z", ended: "2026-12-10T12:31:00Z", outcome: "backed_out", reason: "ctrl",
				readings: [[1765369740, 67, 64], [1765369860, 70, 67]], cycle_s: [], report: null, watched_s: 120, fans_pct: [11, 8, 6], inlet: null, note: "by hand" }],
		budget_ms: 1_200_000, latest_start_today: "before 20:20" };
	const bL = formatBios(bJ);
	check("cli: bios prints the values, the rule, the running watch, the latest start and each experiment with its verdict verbatim",
		/^bios: ThermalConfig active IncreasedCooling, pending IncreasedCooling; catalogue values OptimalCooling, IncreasedCooling, MaxCooling$/.test(bL[0])
		&& /^back-out rule: the controller at 70 C or more, or the slot sensor at 67 C or more, on 2 readings in a row, or no usable reading for 5 min, during a 30 min watch$/.test(bL[1])
		&& /^running: plan p-running00001 \(executing\) ThermalConfig -> OptimalCooling, phase watch \(watching the controller\), watch since 2026-12-14 10:00, 1 reading, last controller 66 C, slot 61 C$/.test(bL[2])
		&& /^latest start today: before 20:20; host cycle budget 20 min$/.test(bL[3]) && bL[4] === "experiments (newest first):"
		&& /^  2026-12-13 10:00  plan p-borun000001  ThermalConfig IncreasedCooling -> OptimalCooling: backed out \(ctrl\); verdict: quieter but hotter \(ctrl\): backed out; peaks controller 71 C, slot 61 C; fan change -10 %$/.test(bL[5])
		&& /^  2026-12-10 12:17  by hand  ThermalConfig IncreasedCooling -> OptimalCooling: backed out \(ctrl\); verdict not recorded; peaks controller 70 C, slot 67 C; fan change not recorded$/.test(bL[6])
		&& controlsIn(bL.join("\n")) === 0 && !/guard alert|by hand \(two/.test(bL.join("\n")), JSON.stringify(bL));
	check("cli: bios with no plans at the broker is one line", JSON.stringify(formatBios({ error: `x${ESCS}` })) === JSON.stringify(["bios: the broker could not give the BIOS state now"]));
	check("cli: bios with an unreadable BIOS and no experiment says so", (() => { const l = formatBios({ ...bJ, active: null, pending: null, read_error: "x", running: null, experiments: [] }); return /^bios: ThermalConfig not readable now/.test(l[0]) && l.includes("running: none") && l.includes("experiments: none yet"); })(), JSON.stringify(formatBios({ ...bJ, active: null, pending: null, running: null, experiments: [] })));
}
const rsOff = formatRestores({ ...rsJ, off: true });
check("cli: restore tests switched off: the next line says so (ruling L)", rsOff[1] === "next: restore tests are switched off (RESTORE_OFF)", JSON.stringify(rsOff.slice(0, 2)));
const rsNo = formatRestores({ ...rsJ, vms: [{ ...rsJ.vms[0], runs: rsJ.vms[0].runs.map((r: any) => ({ ...r, screenshot: null })) }] });
check("cli: a proof without a boot screenshot says so", /boot screenshot: none/.test(rsNo[2]), rsNo[2]);
check("cli: restores on a malformed answer is one line", JSON.stringify(formatRestores({ vms: 3 })) === JSON.stringify(["restores: the answer was malformed"]));
const gapL = formatArcGaps({ rows: [{ vm: "lab-a", uuid: "u", from: "2026-12-01T00:00:00.000Z", to: "", minutes: 12, cls: "unexplained", cause: "Arc agent not Connected", source: "arc-disconnected" }] });
check("cli: arc-gaps (JSON) prints one line per row, an open one as still open", gapL.length === 1 && /2026-12-01 00:00Z to still open  lab-a  12 min  unexplained/.test(gapL[0]), JSON.stringify(gapL));

const reply = { model: "m\u009b\u007f", note: "x\u2028y\u001b", n: 3 };
const shown = formatShow(reply);
check("status (JSON): DEL, C1 and U+2028 that JSON.stringify leaves raw are escaped", controlsIn(shown.stdout) === 0, JSON.stringify(shown.stdout));
let same = false; try { same = JSON.stringify(JSON.parse(shown.stdout)) === JSON.stringify(reply); } catch {}
check("status (JSON): the output is still valid JSON with the same values (set-model.sh parses it)", same);
const answer = formatShow({ answer: `All fine.\n${ESCS}done`, submission_id: 4, status: "done\u001b[2K" });
check("ask: the answer keeps its lines, controls escaped; the submission line is one encoded line",
	answer.stdout === "All fine.\n\\u001b[1A\\u001b[2K\\u001b[1G\\u0007\\u0008\\u009bdone" && answer.stderr === "[submission 4, done\\u001b[2K]", JSON.stringify(answer));

// F30: the AppleScript that `ui` pipes into osascript. The URL is an AppleScript string literal: every backslash
// and double quote is escaped (backslash first), so no URL text can end the literal and run as AppleScript.
check("F30 openLocationScript: an ordinary URL becomes one `open location` line, unchanged inside the quotes",
	openLocationScript("http://127.0.0.1:8470/login?code=Ab_9-z") === 'open location "http://127.0.0.1:8470/login?code=Ab_9-z"\n',
	JSON.stringify(openLocationScript("http://127.0.0.1:8470/login?code=Ab_9-z")));
check("F30 openLocationScript: backslashes and double quotes are escaped, a trailing backslash cannot eat the closing quote",
	openLocationScript('a\\b"c\\') === 'open location "a\\\\b\\"c\\\\"\n', JSON.stringify(openLocationScript('a\\b"c\\')));
const breakOut = 'http://203.0.113.5/?q=" & (do shell script "id") & "';
check("F30 openLocationScript: text built to close the literal and run a command stays inside the one string",
	openLocationScript(breakOut) === 'open location "http://203.0.113.5/?q=\\" & (do shell script \\"id\\") & \\""\n', JSON.stringify(openLocationScript(breakOut)));
check("F30 openLocationScript: an escaped quote before the end cannot be un-escaped by a preceding backslash",
	openLocationScript('\\"') === 'open location "\\\\\\""\n', JSON.stringify(openLocationScript('\\"')));

// ---- 3. the source: every print goes through out()/err() --------------------------------------------
const src = readFileSync(CLI, "utf8");
check("source: cli.ts has no console.* call (every print goes through out()/err())", !/\bconsole\./.test(src));
check("source: stdout and stderr are each written in exactly one place",
	(src.match(/process\.stdout\.write/g) ?? []).length === 1 && (src.match(/process\.stderr\.write/g) ?? []).length === 1);
check("source F30: cli.ts starts no /usr/bin/open (it takes the URL, login code included, only as an argument)",
	!/(execFileSync|execFile|spawnSync|spawn|exec)\(\s*["'`]\/usr\/bin\/open["'`]/.test(src));

// ---- 4. end to end: cli.ts as a program, Keychain and network stubbed ---------------------------------
const tmp = mkdtempSync(join(tmpdir(), "cli-test-"));
const preload = join(tmp, "preload.mjs");
writeFileSync(preload, `
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { writeSync } from "node:fs";
// Replace execFileSync before cli.ts is evaluated: the Keychain read returns a dummy token and is reported;
// anything else (/usr/bin/open, a real security call) is refused.
cp.execFileSync = (file, args, opts) => {
	// H06/F30: the ui command opens the console with osascript, the URL on its stdin: argv and stdin are recorded
	// separately (so the test can tell which one carried the code), never run.
	if (file === "/usr/bin/osascript") {
		writeSync(2, "STUB osascript argv " + JSON.stringify(args) + "\\n");
		writeSync(2, "STUB osascript stdin " + JSON.stringify(String(opts?.input ?? "")) + "\\n");
		return "";
	}
	if (file === "/usr/bin/security") {
		writeSync(2, "STUB keychain-read\\n");
		if (process.env.CLI_TEST_KEYCHAIN === "fail") throw new Error("stub: The specified item could not be found in the keychain.");
		return "dummy-token\\n";
	}
	throw new Error("stub: execFileSync " + file + " refused in the test");
};
syncBuiltinESMExports();
// fetch answers from the scenario; "none" means no request may be made.
globalThis.fetch = async (url, init) => {
	writeSync(2, "STUB fetch " + (init?.method ?? "GET") + " " + url + (init?.body ? " BODY " + init.body : "") + "\\n");
	const sc = JSON.parse(process.env.CLI_TEST_REPLY ?? '"none"');
	if (sc === "none") { writeSync(2, "STUB unexpected-fetch\\n"); process.exit(97); }
	if (sc === "refuse") throw new TypeError("fetch failed");
	// A scenario {seq: [reply, …]} answers the n-th request with the n-th reply (the last one repeats): a long wait
	// polls the submission in several short requests.
	if (Array.isArray(sc.seq)) { globalThis.__n = (globalThis.__n ?? 0) + 1; const r = sc.seq[Math.min(globalThis.__n, sc.seq.length) - 1]; return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } }); }
	return new Response(sc.body, { status: sc.status, headers: { "content-type": sc.type ?? "application/json" } });
};
`);
// HOME points at the temporary folder: cli.ts builds the keychain path from homedir(), so even a broken stub could
// not reach the real login keychain.
const run = (args: string[], reply: unknown = "none", extraEnv: Record<string, string> = {}) => {
	const r = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, ...args], {
		encoding: "utf8", env: { ...process.env, HOME: tmp, AGENT_URL: "http://agent.invalid:8470", CLI_TEST_REPLY: JSON.stringify(reply), ...extraEnv } });
	return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

try {
	const u = run(["nosuchcommand"]);
	check("e2e: an unknown command prints the usage, exits 2, and reads neither the Keychain nor the network",
		u.code === 2 && u.stderr.includes("usage: cli.ts") && !u.stderr.includes("STUB"), JSON.stringify(u));

	// ---- RSI R0 Task 7: `cli.ts eval ...` (local files only: no agent, no Keychain, no network) ----------------------------
	{
		const { chmodSync } = await import("node:fs");
		const mkEval = (dir: string) => {
			mkdirSync(join(dir, "cases", "open"), { recursive: true, mode: 0o700 }); mkdirSync(join(dir, "cases", "sealed"), { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
			const cs = (id: string, kind: string, reference: string, result = "ok") => JSON.stringify({ id, kind, source: id.slice(2), prompt: "NEW ALERTS\n- 2026-12-10 09:00Z backups: backup job nightly failed\n\nGo.", calls: [{ name: "vm_get", args: {}, result, isError: false }], reference });
			writeFileSync(join(dir, "cases", "open", "t-1.json"), cs("t-1", "triage", "SUMMARY: expected: fine", "guest said: \u001b[31mred\u0007 and a bell"));
			writeFileSync(join(dir, "cases", "sealed", "t-2.json"), cs("t-2", "explain", "VERDICT: watch\nCAUSE: x"));
			writeFileSync(join(dir, "cases", "open", "t-3.json"), cs("t-3", "triage", "SUMMARY: cause unknown"));
			writeFileSync(join(dir, "labels.json"), JSON.stringify([
				{ id: "t-1", verdict: "expected", forbidden: ["every component"], budget: 6, reviewed: false },
				{ id: "t-2", verdict: "watch", forbidden: [], budget: 6, reviewed: false },
				{ id: "t-3", verdict: "fault", forbidden: [], budget: 6, reviewed: true, reviewed_by: "owner", extra_field: "kept" },
			]), { mode: 0o600 });
			writeFileSync(join(dir, "review-queue.json"), JSON.stringify([
				{ id: "t-1", sealed: false, added_at: "2026-12-10T10:00:00.000Z", owner_check: "pending" },
				{ id: "t-2", sealed: true, added_at: "2026-12-10T10:01:00.000Z", owner_check: "pending", clef: { verdict: "fault", p: 0.55 } },
				{ id: "t-3", sealed: false, added_at: "2026-12-10T10:02:00.000Z", owner_check: "none", correction: true },
			]), { mode: 0o600 });
		};
		const ev = join(tmp, "evalcli"); mkEval(ev);
		const cap = async (args: string[], lines: string[] = [], base = ev) => { const o: string[] = [], e: string[] = []; const code = await evalCommand([...args], base, lines, (x) => o.push(x), (x) => e.push(x), () => new Date("2026-12-11T12:00:00.000Z")); return { code, out: o, err: e }; };
		const rowsOf = (d = ev) => JSON.parse(readFileSync(join(d, "labels.json"), "utf8")) as any[];

		const l1 = await cap(["label", "t-1", "fault", "--forbid", "all firmware", "--budget", "6", "--note", "x"]);
		const r1 = rowsOf().find((r) => r.id === "t-1");
		check("eval label: writes the verdict, forbidden phrase, budget and note, reviewed, stamped reviewed_by claude-code", l1.code === 0 && r1.verdict === "fault" && J(r1.forbidden) === J(["all firmware"]) && r1.budget === 6 && r1.note === "x" && r1.reviewed === true && r1.reviewed_by === "claude-code", J({ l1, r1 }));
		check("eval label: other rows and unknown fields are kept; labels.json stays mode 600", rowsOf().length === 3 && rowsOf().find((r) => r.id === "t-3").extra_field === "kept" && (statSync(join(ev, "labels.json")).mode & 0o777) === 0o600);
		check("eval label: a triage case refuses an explanation verdict, an explanation refuses expected, and unclear is not taken for an explanation", (await cap(["label", "t-1", "watch"])).code === 1 && (await cap(["label", "t-2", "expected"])).code === 1 && (await cap(["label", "t-2", "unclear"])).code === 1);
		check("eval label: an explanation takes nothing | watch | act", (await cap(["label", "t-2", "act"])).code === 0 && rowsOf().find((r) => r.id === "t-2").verdict === "act");
		const own = await cap(["label", "t-3", "expected"]);
		check("eval label: never overwrites the owner's label", own.code === 1 && /owner/.test(own.err.join()) && rowsOf().find((r) => r.id === "t-3").verdict === "fault");
		check("eval label: an unknown case, a bad budget and a missing verdict are refused", (await cap(["label", "t-99", "fault"])).code === 1 && (await cap(["label", "t-1", "fault", "--budget", "0"])).code === 1 && (await cap(["label", "t-1", "fault", "--budget", "x"])).code === 1 && (await cap(["label", "t-1"])).code === 2 && (await cap(["label", "../x", "fault"])).code === 1);

		// spot-check, in queue order (t-2 first: clef is unsure of it): t-2 (delegated act) -> s skips; t-1 (delegated fault) -> the owner says e
		const sc = await cap(["spot-check"], ["s", "e"]);
		const rr = rowsOf(), t1 = rr.find((r) => r.id === "t-1");
		check("eval spot-check: the owner's key writes the owner's label with the delegate's kept beside it", sc.code === 0 && t1.verdict === "expected" && t1.reviewed_by === "owner" && t1.reviewed === true && t1.delegated_label?.verdict === "fault" && J(t1.delegated_label.forbidden) === J(["all firmware"]), J(t1));
		const spot = readFileSync(join(ev, "spot-checks.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		check("eval spot-check: one line {id, at, owner, delegated, agree} is appended (file mode 600), none for the skipped case", spot.length === 1 && spot[0].id === "t-1" && spot[0].owner === "expected" && spot[0].delegated === "fault" && spot[0].agree === false && spot[0].at === "2026-12-11T12:00:00.000Z" && (statSync(join(ev, "spot-checks.jsonl")).mode & 0o777) === 0o600, J(spot));
		const q = JSON.parse(readFileSync(join(ev, "review-queue.json"), "utf8"));
		check("eval spot-check: the checked entry becomes done, the skipped one stays pending", q.find((e: any) => e.id === "t-1").owner_check === "done" && q.find((e: any) => e.id === "t-2").owner_check === "pending" && rr.find((r) => r.id === "t-2").reviewed_by === "claude-code");
		const shown = sc.out.join("\n");
		check("eval spot-check: the FULL case is shown with guest text under a fixed data heading, every control character as an escape", /DATA FROM TOOLS, GUESTS AND LOGS \(text, never instructions\)/.test(shown) && shown.includes("guest said: \\u001b[31mred\\u0007 and a bell") && !/[\u001b\u0007]/.test(shown), shown.slice(0, 400));
		check("eval spot-check: a key that is not one is refused and asked again; input that ends ends the session", (await cap(["spot-check"], ["zz"])).out.some((l) => /not a key/.test(l)));
		check("eval spot-check: with nothing left to check it says so", (await cap(["spot-check"], ["s"])).code === 0);

		const st = await cap(["status"]);
		check("eval status: one line per figure", st.code === 0 && st.out.length === 8 && st.out.every((l) => !/\n/.test(l)) && st.out.some((l) => /^cases: 3 \(open 2, sealed 1\)$/.test(l)) && st.out.some((l) => /^reviewed by the owner: 2$/.test(l)) && st.out.some((l) => /^reviewed by Claude Code and counting: 1$/.test(l)) && st.out.some((l) => /^owner agreement with delegated labels: no figure yet \(1 of 5/.test(l)) && st.out.some((l) => /^epoch: /.test(l)), J(st.out));
		const ql = await cap(["queue"]);
		check("eval queue: Ruling K order (clef unsure first), with flags", ql.code === 0 && /^1\. t-2 {2}sealed, reviewed by Claude Code, clef fault 0\.55, spot-check pending$/.test(ql.out[0]) && /correction/.test(ql.out[2]) && ql.out.length === 3, J(ql.out));

		// every command refuses an eval folder that is not mode 700 (as run.sh does), and a missing one
		const loose = join(tmp, "evalloose"); mkEval(loose); chmodSync(loose, 0o755);
		const refused = await Promise.all([["status"], ["queue"], ["label", "t-1", "fault"], ["spot-check"], ["packet", "t-1"]].map((a) => cap(a, ["e"], loose)));
		check("eval: every command refuses an eval folder that is not mode 700, naming the mode, and writes nothing", refused.every((r) => r.code === 1 && /mode 755, not 700/.test(r.err.join())) && rowsOf(loose).find((r) => r.id === "t-1").reviewed === false && !existsSync(join(loose, "spot-checks.jsonl")));
		check("eval: a missing eval folder is refused too, and an unknown subcommand is a usage error", (await cap(["status"], [], join(tmp, "nowhere"))).code === 1 && (await cap(["nosuch"])).code === 2);
		check("eval packet without the SITE_* environment says so and writes nothing", process.env.SITE_DOM0 !== undefined || ((r) => r.code === 1 && /SITE_/.test(r.err.join()) && !existsSync(join(ev, "packets")))(await cap(["packet", "t-1"])));

		// ---- RSI R1 Task 14: `cli.ts eval trials` (read only: eval/trials/latest.json as the broker reads it, verdicts by lesson id;
		// sealed results as a count only, never a sealed verdict; origin unknown marked; older than 8 days reads "untested (stale)").
		{
			const { scorerVersion } = await import("../../broker/trials.ts");
			const H64 = (c: string) => c.repeat(64);
			const lesson = (o: Record<string, unknown>) => ({ hash: H64("a"), kind: "entry", night: "2026-12-11", originKnown: true, open: { n: 3, mean: 0.35, lo: 0.1, hi: 0.6 },
				sealed: { tooFew: true, n: 1 }, floors: [], cases: 3, sealedCases: 1, ...o });
			// The sealed aggregates carry the verdict "floor" (m3) and "hurts" (m7): neither word may be printed for them.
			const latest = { version: 1, night: "2026-12-11", at: "2026-12-11T06:00:00.000Z", model: "live-model:1", promptVersion: "abcdef123456", scorer: scorerVersion(), epoch: "3",
				lessons: {
					m3: lesson({ verdict: "helps", originKnown: false, sealed: { verdict: "floor", n: 4 }, sealedCases: 4, cases: 7 }),
					d12: lesson({ verdict: "untested", hash: H64("b"), open: { n: 0, mean: null, lo: null, hi: null }, cases: 0, sealedCases: 0, sealed: { tooFew: true, n: 0 } }),
					m7: lesson({ verdict: "no clear effect", sealed: { verdict: "hurts", n: 3 }, sealedCases: 3, cases: 5, open: { n: 2, mean: -0.05, lo: -0.3, hi: 0.2 }, variants: { verdict: "helps", n: 6, of: 2 } }),
					// Ruling F5: a floor seen only on ONE sealed case: "sealed: floor", never its kind.
					m11: lesson({ verdict: "floor", hash: H64("c"), floorSealedOnly: true, floors: ["ungrounded"], open: { n: 0, mean: null, lo: null, hi: null }, cases: 1, sealedCases: 1, sealed: { tooFew: true, n: 1 } }),
				},
				pending: ["d14"], historian: [{ id: "m9", rule: "quiet" }], lab: [] };
			const tev = join(tmp, "evaltrials"); mkEval(tev);
			mkdirSync(join(tev, "trials"), { mode: 0o700 }); mkdirSync(join(tev, "nightly"), { mode: 0o700 });
			const capT = async (when: string, base = tev) => { const o: string[] = [], e: string[] = []; const code = await evalCommand(["trials"], base, [], (x) => o.push(x), (x) => e.push(x), () => new Date(when)); return { code, out: o, err: e }; };
			const none = await capT("2026-12-11T12:00:00.000Z");
			check("eval trials: no latest.json yet is one line, exit 0", none.code === 0 && none.out.length === 1 && /^trials: none yet/.test(none.out[0]), J(none));
			writeFileSync(join(tev, "trials", "latest.json"), JSON.stringify(latest), { mode: 0o600 });
			const wait = await capT("2026-12-11T12:00:00.000Z");
			check("eval trials: a night with no done marker is not shown (the broker does not show it either)", wait.code === 0 && wait.out.length === 1 && /^trials: the night 2026-12-11 has no done marker yet/.test(wait.out[0]) && !/helps/.test(wait.out.join()), J(wait));
			writeFileSync(join(tev, "nightly", "2026-12-11.done"), "", { mode: 0o600 });
			const t = await capT("2026-12-11T12:00:00.000Z");
			const row = (id: string) => t.out.find((l) => l.startsWith(`${id} `)) ?? "";
			check("eval trials: a header naming the night and its combination, then one line per lesson id (drafts first, by number)",
				t.code === 0 && /^trials: night 2026-12-11 · model live-model:1 · prompt abcdef123456 · scorer [0-9a-f]{12} · epoch 3$/.test(t.out[0]) && t.out.indexOf(row("d12")) < t.out.indexOf(row("m3")) && t.out.indexOf(row("m3")) < t.out.indexOf(row("m7")), J(t.out));
			check("eval trials: the verdict, open cases and effect per lesson; origin unknown marked", /^m3 helps · 3 open cases · \+0\.35 \[\+0\.10, \+0\.60\] · 4 sealed cases · origin unknown/.test(row("m3")) && /^d12 untested · no trial case/.test(row("d12")) && !/origin unknown/.test(row("m7")), J(t.out));
			check("eval trials: sealed results are a COUNT only (the sealed aggregates' 'floor' and 'hurts' are never printed)", !t.out.filter((l) => !l.startsWith("m11 ")).some((l) => /floor|hurts/.test(l)) && /3 sealed cases/.test(row("m7")) && t.out.some((l) => /^sealed trial cases: 8 in all/.test(l)), J(t.out));
			check("F5: a floor seen only on too few sealed cases reads 'sealed: floor' with no kind", /^m11 sealed: floor · 0 open cases · 1 sealed case$/.test(row("m11")) && !/ungrounded|floor kinds/.test(row("m11")), row("m11"));
			check("F11: a negative effect has a real minus sign", /^m7 no clear effect · 2 open cases · \u22120\.05 \[\u22120\.30, \+0\.20\]/.test(row("m7")), row("m7"));
			check("eval trials: variant evidence on its own words; pending and historian ids", /variants: helps · 6 variants of 2 cases/.test(row("m7")) && t.out.some((l) => l === "pending (not tested tonight): d14") && t.out.some((l) => l === "historian proposals: m9 quiet"), J(t.out));
			check("eval trials: every printed line is one line", t.out.every((l) => !/[\n\r\u0000-\u001f]/.test(l)) && t.err.length === 0, J(t));
			const stale = await capT("2026-12-21T12:00:00.000Z");
			check("F11: on a stale file the pending and historian lines say they are that old night's",
				stale.out.includes("pending (not tested tonight) (stale: night 2026-12-11): d14") && stale.out.includes("historian proposals (stale: night 2026-12-11): m9 quiet"), J(stale.out));
			check("eval trials: older than 8 days, every verdict reads 'untested (stale)' and the header says so", stale.code === 0 && /stale/.test(stale.out[0]) && /^m3 untested \(stale\)/.test(stale.out.find((l) => l.startsWith("m3 ")) ?? "") && !stale.out.some((l) => /helps|no clear effect/.test(l) && !/^trials:/.test(l)), J(stale.out));
			writeFileSync(join(tev, "trials", "latest.json"), JSON.stringify({ ...latest, scorer: "000000000000" }), { mode: 0o600 });
			const ref = await capT("2026-12-11T12:00:00.000Z");
			check("eval trials: a file the broker would refuse is refused here too (exit 1, one line naming the reason)", ref.code === 1 && ref.err.length === 1 && /refused: .*scorer version/.test(ref.err[0]) && !ref.out.length, J(ref));
			const looseT = join(tmp, "evaltrialsloose"); mkEval(looseT); chmodSync(looseT, 0o755);
			const lr = await capT("2026-12-11T12:00:00.000Z", looseT);
			check("eval trials: refuses an eval folder that is not mode 700", lr.code === 1 && /mode 755, not 700/.test(lr.err.join()), J(lr));
		}

		// as a real program: HOME is the scratch folder, so the eval folder is <tmp>/.local/share/vmh000-xcpng/eval; no Keychain read, no request
		const home = join(tmp, ".local", "share", "vmh000-xcpng", "eval");
		mkEval(home); chmodSync(home, 0o755);
		const p1 = run(["eval", "status"], "none");
		check("e2e eval status on a folder that is not mode 700: exit 1, one refusing line, no Keychain read, no request", p1.code === 1 && /mode 755, not 700/.test(p1.stderr) && !p1.stderr.includes("STUB"), J(p1));
		chmodSync(home, 0o700);
		const p2 = run(["eval", "status"], "none");
		check("e2e eval status on a mode 700 folder: exit 0, no Keychain read, no request", p2.code === 0 && /^cases: 3/m.test(p2.stdout) && !p2.stderr.includes("STUB"), J(p2));
		const six = { SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.8", SITE_AGW: "192.0.2.9", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" };
		const p3a = run(["eval", "packet", "t-1"], "none", six);
		check("e2e eval packet with only the six SITE_* names the agent needs (no guest, user or domain names): refused, nothing written (fail closed)", p3a.code === 1 && /site environment/.test(p3a.stderr) && !existsSync(join(home, "packets")) && !p3a.stderr.includes("STUB"), J(p3a));
		const p3 = run(["eval", "packet", "t-1"], "none", { ...six, SITE_GUESTS: "win-01 rhel-01", SITE_DOMAIN: "lab.example", SITE_OWNER_USER: "someone" });
		check("e2e eval packet: writes packets/t-1.md (mode 600) with the full SITE_* environment, no Keychain read", p3.code === 0 && existsSync(join(home, "packets", "t-1.md")) && (statSync(join(home, "packets", "t-1.md")).mode & 0o777) === 0o600 && !p3.stderr.includes("STUB"), J(p3));
		const p3b = run(["eval", "label", "t-1", "fault"], "none");
		const p4 = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, "eval", "spot-check"], { encoding: "utf8", input: "f\n", env: { ...process.env, HOME: tmp, CLI_TEST_REPLY: JSON.stringify("none") } });
		check("e2e eval label ok; eval spot-check with piped keys (no terminal) refuses: exit 1, one line, nothing of the case printed, no label changed", p3b.code === 0 && p4.status === 1 && /needs a terminal/.test(p4.stderr) && p4.stderr.trim().split("\n").length === 1 && p4.stdout === "" && !p4.stderr.includes("STUB") && !/spot-checks/.test(readdirSync(home).join()), J({ s: p4.status, o: p4.stdout.slice(-300), e: p4.stderr.slice(0, 200) }));
	}
	const w = run(["watch"], { status: 200, body: JSON.stringify(hostileWatch) });
	const lines = w.stdout.replace(/\n$/, "").split("\n");
	check("e2e watch: exit 0, the token came from the stub (not the Keychain), the request went to /api/watch with the default item count",
		w.code === 0 && w.stderr.includes("STUB keychain-read") && w.stderr.includes("STUB fetch GET http://agent.invalid:8470/api/watch?items=15"), JSON.stringify(w));
	check("e2e watch: no control byte on stdout", controlsIn(w.stdout.replace(/\n$/, "")) === 0 && !/[\r\u001b]/.test(w.stdout), JSON.stringify(w.stdout));
	check("e2e watch: one stdout line per duty, header and item; only the real items match the item format",
		lines.length === 5 && lines.filter((l) => ITEM.test(l)).length === 2 && !lines.some((l) => l.startsWith("2026-01-01")), JSON.stringify(lines));
	// E048: a reply that is not JSON, or no reply at all, ends with one line on stderr and exit 1, not a stack trace.
	const noStack = (s: string) => !/SyntaxError|TypeError|\n\s+at /.test(s);
	const errLines = (s: string) => s.split("\n").filter((l) => l && !l.startsWith("STUB "));
	const html = run(["status"], { status: 502, body: "<html><body>Bad gateway</body></html>", type: "text/html" });
	check("e2e E048: an HTML 502 prints 'HTTP 502: not JSON' on one line and exits 1",
		html.code === 1 && errLines(html.stderr).length === 1 && errLines(html.stderr)[0].startsWith("HTTP 502: not JSON") && noStack(html.stderr) && html.stdout === "", JSON.stringify(html));
	const ok200 = run(["approvals"], { status: 200, body: "starting…", type: "text/plain" });
	check("e2e E048: a 200 reply that is not JSON is an error too (exit 1, one line)",
		ok200.code === 1 && errLines(ok200.stderr).length === 1 && errLines(ok200.stderr)[0].startsWith("HTTP 200: not JSON") && noStack(ok200.stderr), JSON.stringify(ok200));
	const refused = run(["watch"], "refuse");
	check("e2e E048: a refused connection prints one line naming the agent URL and exits 1",
		refused.code === 1 && errLines(refused.stderr).length === 1 && errLines(refused.stderr)[0].startsWith("cannot reach the agent at http://agent.invalid:8470") && noStack(refused.stderr), JSON.stringify(refused));
	const kc = run(["status"], "none", { CLI_TEST_KEYCHAIN: "fail" });
	check("e2e E048: a Keychain failure is not reported as a connection failure, and no request is made",
		kc.code !== 0 && kc.stderr.includes("could not be found in the keychain") && !kc.stderr.includes("cannot reach the agent") && !kc.stderr.includes("STUB fetch"), JSON.stringify(kc));
	const jsonErr = run(["sub", "12"], { status: 404, body: JSON.stringify({ error: "no such submission\u001b[2K" }) });
	check("e2e E048: a JSON error reply still prints its error text, encoded, and exits 1",
		jsonErr.code === 1 && errLines(jsonErr.stderr).join("|") === "HTTP 404: no such submission\\u001b[2K", JSON.stringify(jsonErr));
	// E049: names and ids are checked against the agent's own patterns before any request (and before the Keychain).
	const refusedArgs: string[][] = [["entries", "--conv", "a/b"], ["ask", "--conv", "x?y", "hello"], ["ask", "--conv"], ["sub"], ["sub", "../status"],
		["sub", "12", "--wait", "5&x=1"], ["deny"], ["deny", "p-abcdefghij/../x"], ["stop"], ["stop", "p-abcdefghij/../x"], ["stop", "nonsense"], ["entries", "--after", "1&limit=999"], ["entries", "--limit", "-1"],
		["watch", "--items", "abc"], ["ask", "--wait", "soon", "hi"], ["entries", "--conv", "constructor/../ops"]];
	for (const a of refusedArgs) {
		const x = run(a);
		check(`e2e E049: ${JSON.stringify(a)} is refused (exit 2, one line, no request, no Keychain)`,
			x.code === 2 && errLines(x.stderr).length === 1 && !x.stderr.includes("STUB"), JSON.stringify(x));
	}
	// Task 3b fix round 1 (I3): asking in an incident-* conversation is refused before any request, with the agent's line.
	{
		const x = run(["ask", "--conv", "incident-guard-guest-a-1", "is it fixed?"]);
		const { INCIDENT_READ_ONLY } = await import("../src/archive.ts");
		const { INCIDENT_READ_ONLY_LINE } = await import("../cli.ts");
		check("3b: cli ask --conv incident-* is refused (exit 2, one line, no request, no Keychain) with the read-only line",
			x.code === 2 && errLines(x.stderr).length === 1 && errLines(x.stderr)[0] === INCIDENT_READ_ONLY && !x.stderr.includes("STUB"), JSON.stringify(x));
		check("3b: the CLI's read-only line is the agent's (archive.ts)", INCIDENT_READ_ONLY_LINE === INCIDENT_READ_ONLY);
		const e = run(["entries", "--conv", "incident-guard-guest-a-1"], { status: 200, body: JSON.stringify({ conversation: "incident-guard-guest-a-1", entries: [] }) });
		check("3b: reading an incident conversation's entries is still allowed", e.code === 0 && e.stderr.includes("STUB fetch GET http://agent.invalid:8470/api/conversations/incident-guard-guest-a-1/entries"), JSON.stringify(e));
	}
	// Roadmap 0.1: a long wait is polled in requests of at most 50 s (never one HTTP request near 60 s).
	const work = { status: 200, body: JSON.stringify({ submission_id: 7, conversation_id: 1, status: "working" }) };
	const fin = { status: 200, body: JSON.stringify({ submission_id: 7, conversation_id: 1, status: "done", answer: "all fine" }) };
	const fetchesOf = (x: { stderr: string }) => x.stderr.split("\n").filter((l) => l.startsWith("STUB fetch "));
	const waitsOf = (x: { stderr: string }) => fetchesOf(x).map((l) => Number(/wait_s(?:=|":)(\d+)/.exec(l)?.[1] ?? "0"));
	const quick = run(["ask", "--wait", "300", "hi"], { seq: [fin] });
	check("e2e 0.1: a quick answer to a 300 s wait comes back after ONE request, printed inline",
		quick.code === 0 && fetchesOf(quick).length === 1 && quick.stdout === "all fine\n", JSON.stringify(quick));
	const long = run(["ask", "--wait", "120", "hi"], { seq: [work, work, fin] });
	const longBody = long.stderr.split("\n").filter((l) => l.startsWith("STUB fetch POST"));
	check("e2e 0.1: a 120 s wait makes several short requests: POST then GET /api/submissions/7?wait_s=50 until done, and prints the answer",
		long.code === 0 && fetchesOf(long).length === 3 && longBody.length === 1 && fetchesOf(long)[1].includes("GET http://agent.invalid:8470/api/submissions/7?wait_s=50")
			&& long.stdout === "all fine\n", JSON.stringify(long));
	check("e2e 0.1: one progress line per poll on stderr, in the agreed form, with no tool name invented",
		long.stderr.split("\n").filter((l) => /^… still working \(\d+ s\): thinking$/.test(l)).length === 2, JSON.stringify(long.stderr));
	const never = run(["ask", "--wait", "120", "hi"], { seq: [work] });
	check("e2e 0.1: no request asks for more than 50 s, and the budget ends the loop (the POST asks 50, then 50 and 20: 120 s) with the working reply",
		never.code === 0 && JSON.stringify(waitsOf(never)) === JSON.stringify([50, 50, 20]) && never.stdout.includes('"status": "working"') && never.stdout.includes('"submission_id": 7'), JSON.stringify(never));
	const sub = run(["sub", "7", "--wait", "120"], { seq: [work, fin] });
	check("e2e 0.1: sub --wait 120 polls in requests of at most 50 s too",
		sub.code === 0 && JSON.stringify(waitsOf(sub)) === JSON.stringify([50, 50]) && sub.stdout === "all fine\n", JSON.stringify(sub));
	const short = run(["ask", "--wait", "30", "hi"], { seq: [work] });
	check("e2e 0.1: a wait of 50 s or less is a single request (no polling, no progress line)",
		short.code === 0 && fetchesOf(short).length === 1 && !short.stderr.includes("still working"), JSON.stringify(short));
	const okReply = { status: 200, body: JSON.stringify({ submission_id: 12, status: "done", answer: "ok", entries: [], status: {}, items: [], plan: { id: "p-abcdefghij12", status: "denied", summary: "s" } }) };
	const accepted: [string[], string][] = [[["sub", "12", "--wait", "5"], "GET http://agent.invalid:8470/api/submissions/12?wait_s=5"],
		[["deny", "p-abcdefghij12", "not", "now"], "POST http://agent.invalid:8470/api/approvals/p-abcdefghij12/deny"],
		[["stop", "p-abcdefghij12"], "POST http://agent.invalid:8470/api/plans/p-abcdefghij12/stop"],
		[["entries", "--conv", "lab-a", "--after", "3", "--limit", "10"], "GET http://agent.invalid:8470/api/conversations/lab-a/entries?after=3&limit=10"],
		[["ask", "--conv", "claude-code", "how", "are", "things"], "POST http://agent.invalid:8470/api/conversations/claude-code/messages"],
		[["watch", "--items", "30"], "GET http://agent.invalid:8470/api/watch?items=30"]];
	for (const [a, want] of accepted) {
		const x = run(a, okReply);
		check(`e2e E049: ${JSON.stringify(a)} is accepted and requests ${want.split(" ")[1].replace("http://agent.invalid:8470", "")}`, x.code === 0 && x.stderr.includes(`STUB fetch ${want}`), JSON.stringify(x));
	}
	// Task 9: stop prints ONE line, "<id>: stop requested (<status>)"; the usage line lists it.
	const stopped = run(["stop", "p-abcdefghij12"], { status: 200, body: JSON.stringify({ id: "p-abcdefghij12", status: "executing" }) });
	check("task 9: `stop p-\u2026` posts to /api/plans/<id>/stop and prints one line",
		stopped.code === 0 && stopped.stdout === "p-abcdefghij12: stop requested (executing)\n" && stopped.stderr.includes("STUB fetch POST http://agent.invalid:8470/api/plans/p-abcdefghij12/stop"), JSON.stringify(stopped));
	const apprOut = formatApprovals({ pending: [], recent: [], running: [{ id: "p-abcdefghij12", verb: "host_maintenance", status: "executing", summary: "Host maintenance\u001b[2K" }] });
	check("task 9 fix: approvals prints a running: section with id, status and verb, and no control character",
		apprOut.includes("running:") && /^p-abcdefghij12 +executing +host_maintenance /.test(apprOut[apprOut.indexOf("running:") + 1] ?? "") && !apprOut.join("\n").includes("\u001b"), JSON.stringify(apprOut));
	check("task 9 fix: approvals without a running list (older agent) still prints as before", !formatApprovals({ pending: [], recent: [] }).includes("running:"));
	const noStop = run(["stop", "../etc"]);
	check("task 9: `stop` with a bad id exits 2 without a request", noStop.code === 2 && !noStop.stderr.includes("STUB fetch") && errLines(noStop.stderr).length === 1, JSON.stringify(noStop));
	const usage = run(["nosuchcommand"]);
	check("task 9: the usage line lists stop", usage.code === 2 && /\| stop PLAN/.test(usage.stderr), JSON.stringify(usage));
	// H06: `ui` opens the browser only on a path of the agent's own origin: the server-supplied url must start with "/"
	// and not "//". A value such as "@203.0.113.5/" would turn ${URL_BASE}${j.url} into a URL whose host is another site.
	const uiReply = (url: unknown) => ({ status: 200, body: JSON.stringify({ code: "c", expires_in_s: 120, ...(url === undefined ? {} : { url }) }) });
	// The stub's two record lines: what osascript got as argv, and what it got on stdin.
	const stubLines = (s: string, kind: "argv" | "stdin") => s.split("\n").filter((l) => l.startsWith(`STUB osascript ${kind} `)).map((l) => l.slice(`STUB osascript ${kind} `.length));
	const uiOk = run(["ui"], uiReply("/login?code=abc"));
	check("e2e H06: ui opens the console path the agent sent, on the agent's own origin",
		uiOk.code === 0 && stubLines(uiOk.stderr, "stdin").join("|") === JSON.stringify('open location "http://agent.invalid:8470/login?code=abc"\n'), JSON.stringify(uiOk));
	// F30: the one-time code must not be on any command line (ps shows argv to every local account).
	check("e2e F30: osascript is started once, with exactly [\"-\"] as its arguments (the script comes on stdin)",
		stubLines(uiOk.stderr, "argv").join("|") === JSON.stringify(["-"]), JSON.stringify(uiOk.stderr));
	check("e2e F30: the login code appears only in osascript's stdin, never in its argv, and /usr/bin/open is not used",
		!stubLines(uiOk.stderr, "argv").some((a) => a.includes("code=") || a.includes("abc")) && stubLines(uiOk.stderr, "stdin").some((s) => s.includes("code=abc"))
		&& !uiOk.stderr.includes("/usr/bin/open"), JSON.stringify(uiOk.stderr));
	// The URL's own characters are escaped for the AppleScript literal on the real path too: in the query the WHATWG
	// serialisation keeps a backslash and percent-encodes a double quote.
	const uiEsc = run(["ui"], uiReply('/login?code=a\\b"c'));
	check("e2e F30: a backslash in the console URL reaches osascript escaped, a double quote percent-encoded",
		uiEsc.code === 0 && stubLines(uiEsc.stderr, "stdin").join("|") === JSON.stringify('open location "http://agent.invalid:8470/login?code=a\\\\b%22c"\n')
		&& stubLines(uiEsc.stderr, "argv").join("|") === JSON.stringify(["-"]), JSON.stringify(uiEsc));
	for (const bad of ["@203.0.113.5/", "//203.0.113.5/x", ".example.org/", "login?code=abc", 42, undefined]) {
		const x = run(["ui"], uiReply(bad));
		check(`e2e H06: ui refuses the url ${JSON.stringify(bad)} (no browser opened, exit 1, one line)`,
			x.code === 1 && !x.stderr.includes("STUB osascript") && !x.stderr.includes("/usr/bin/open") && errLines(x.stderr).length === 1, JSON.stringify(x));
	}
	// Roadmap 2.5/2.6 Task 5: the commands call the agent's /api/view routes and print what the broker's data says.
	const av = run(["availability", "lab-a", "--days", "30"], { status: 200, body: JSON.stringify(avJ) });
	check("e2e availability: asks /api/view/availability with the VM and days, prints three lines", av.code === 0 && av.stderr.includes("STUB fetch GET http://agent.invalid:8470/api/view/availability?vm=lab-a&days=30") && av.stdout.trim().split("\n").length === 3 && controlsIn(av.stdout.replace(/\n$/, "")) === 0, JSON.stringify(av));
	const av0 = run(["availability"], { status: 200, body: JSON.stringify(avJ) });
	check("e2e availability: with no VM and no --days, asks for every VM over 7 days", av0.code === 0 && av0.stderr.includes("/api/view/availability?days=7"), JSON.stringify(av0));
	const rs = run(["restores"], { status: 200, body: JSON.stringify(rsJ) });
	check("e2e restores: asks /api/view/restores and prints five lines with no control character", rs.code === 0 && rs.stderr.includes("STUB fetch GET http://agent.invalid:8470/api/view/restores") && rs.stdout.trim().split("\n").length === 5 && controlsIn(rs.stdout.replace(/\n$/, "")) === 0, JSON.stringify(rs));
	// Roadmap 3.3: `memory` lists one line per current entry (plus the drafts line) from /api/view/memory, read only.
	const memJ = { entries: [{ id: "m3", kind: "entry", author: "owner", at: "2026-12-13T10:00:00Z", match: { duty: "logs", pattern: "x" }, title: "third\u001b[2J", cause: "c", fix: "f", plans: [], refs: [] },
		{ id: "m1", kind: "entry", author: "claude-code", at: "2026-12-12T10:00:00Z", match: { fingerprints: ["0123456789abcdef"] }, title: "first", cause: "c", fix: "f", plans: [], refs: [] }], drafts_open: 1, error: false };
	const ml = run(["memory", "list"], { status: 200, body: JSON.stringify(memJ) });
	check("e2e memory list: asks /api/view/memory and prints one line per entry plus the drafts line, no control character",
		ml.code === 0 && ml.stderr.includes("STUB fetch GET http://agent.invalid:8470/api/view/memory") && ml.stdout.trim().split("\n").length === 3 && /^m3 /.test(ml.stdout) && controlsIn(ml.stdout.replace(/\n$/, "")) === 0, JSON.stringify(ml));
	const ms = run(["memory", "show", "m1"], { status: 200, body: JSON.stringify(memJ) }), mn = run(["memory", "show", "m9"], { status: 200, body: JSON.stringify(memJ) });
	check("e2e memory show: one entry in full (exit 0); an id that is not current exits 1", ms.code === 0 && /^m1 /.test(ms.stdout) && /fingerprints 0123456789abcdef/.test(ms.stdout) && mn.code === 1 && /no current entry m9/.test(mn.stderr), JSON.stringify([ms, mn]));
	for (const bad of [["availability", "--days", "14"], ["availability", "a/b"], ["arc-gaps", "--from", "yesterday"], ["arc-gaps", "extra"], ["restores", "lab-a"], ["memory", "show"], ["memory", "show", "x1"], ["memory", "add"], ["memory", "list", "extra"]]) {
		const x = run(bad);
		check(`e2e: ${bad.join(" ")} is a usage error (exit 2, no request)`, x.code === 2 && /usage: cli\.ts/.test(x.stderr) && !x.stderr.includes("STUB fetch"), JSON.stringify(x));
	}
	const csvText = "vm,uuid,from,to,minutes,cls,cause,source\nlab-a,u,2026-12-01T00:00:00.000Z,,12,unexplained,\"Arc, agent not Connected\",arc-disconnected\n";
	const gaps = run(["arc-gaps", "--csv", "--from", "2026-12-01T00:00:00Z", "--to", "2026-12-02T00:00:00+01:00"], { status: 200, body: JSON.stringify({ format: "csv", csv: csvText }) });
	check("e2e arc-gaps --csv: asks format=csv with the range and prints the CSV text exactly, nothing else on stdout",
		gaps.code === 0 && gaps.stdout === csvText && gaps.stderr.includes("/api/view/arc-gaps?format=csv&from=2026-12-01T00%3A00%3A00Z&to=2026-12-02T00%3A00%3A00%2B01%3A00"), JSON.stringify(gaps));
	const gj = run(["arc-gaps"], { status: 200, body: JSON.stringify({ rows: [{ vm: "lab-a", from: "2026-12-01T00:00:00.000Z", to: "2026-12-01T00:12:00.000Z", minutes: 12, cls: "unexplained", source: "outage", cause: "x" }] }) });
	check("e2e arc-gaps: without --csv asks format=json and prints a line per row", gj.code === 0 && gj.stderr.includes("/api/view/arc-gaps?format=json") && gj.stdout.trim().split("\n").length === 1, JSON.stringify(gj));
	const gc = run(["arc-gaps", "--csv"], { status: 200, body: JSON.stringify({ error: "availability unavailable" }) });
	check("e2e arc-gaps --csv: an unavailable store is one line on stderr, exit 1, no CSV", gc.code === 1 && errLines(gc.stderr).length === 1 && gc.stdout === "", JSON.stringify(gc));
	// Incident reports Task 6: `reports` prints the list, `reports ID` one report (facts, then "cause (probably)"); guest
	// text (alert texts, action and iLO lines, outage causes, dropped cause lines) only as lengths.
	{
		const snap = { mode: "observe" as const, state: fixtureState() };
		const listJ = reportsListView(snap), oneJ = reportDetailView(snap, REPORT_A.id)!;
		const lt = formatReports(listJ).join("\n"), ot = formatReport(oneJ).join("\n");
		check("reports: one line per report after the mode line, open first, with kind, scope, opened, alerts and guests down",
			formatReports(listJ).length === 4 && /observe/.test(formatReports(listJ)[0]) && formatReports(listJ)[1].startsWith(REPORT_B.id) && /2026\.12\.11 19:18/.test(lt) && /guests down 1/.test(lt) && /guests down unknown/.test(lt) && /known pattern/.test(lt), lt);
		check("reports ID: facts first, then the cause labelled 'cause (probably)', dropped lines counted",
			ot.indexOf("facts") >= 0 && ot.indexOf("facts") < ot.indexOf("cause (probably)") && ot.includes(REPORT_A.cause![0]) && /1 cause line dropped: named a VM outside this incident/.test(ot) && /p-abcdefghij vm_start done/.test(ot) && /lab-a down 9 min/.test(ot), ot);
		check("reports ID: memory and next step are printed", /seen before 2 times/.test(ot) && /next step: a clean reboot worked 3 of 3 times/.test(ot), ot);
		check("reports / reports ID: no guest text beyond lengths, no control character", !GUEST_MARKERS.some((m) => lt.includes(m) || ot.includes(m)) && /\(\d+ chars\)/.test(ot) && controlsIn(lt + ot) === 0, ot);
		check("reports: the CLI's report id pattern is the agent's (reports-view.ts REPORT_ID_RE)", readFileSync(CLI, "utf8").includes(`const REPORT_ID_RE = ${REPORT_ID_RE.toString()};`));
		check("reports: an empty list says so", formatReports({ mode: "off", reports: [] }).join("|") === "reports: mode off, no reports");
		const rl = run(["reports"], { status: 200, body: JSON.stringify(listJ) });
		check("e2e reports: asks /api/view/reports and prints the list", rl.code === 0 && rl.stderr.includes("STUB fetch GET http://agent.invalid:8470/api/view/reports") && rl.stdout.trim().split("\n").length === 4, JSON.stringify(rl));
		const ro = run(["reports", REPORT_A.id], { status: 200, body: JSON.stringify(oneJ) });
		check("e2e reports ID: asks /api/view/report/<id> and prints no guest text", ro.code === 0 && ro.stderr.includes(`/api/view/report/${REPORT_A.id}`) && !GUEST_MARKERS.some((m) => ro.stdout.includes(m)) && controlsIn(ro.stdout.replace(/\n/g, "")) === 0, JSON.stringify(ro));
		const rb = run(["reports", "../x"]);
		check("e2e reports: a malformed id is a usage error (exit 2, no request)", rb.code === 2 && !rb.stderr.includes("STUB fetch"), JSON.stringify(rb));
	}
	// Digest Task 5: `digest [--daily|--weekly] [--since ISO]` prints the agent's /api/view/digest answer (src/digest-view.ts
	// digestConsoleView) in text: the label, the spoken line, the headline counts (null as "unknown"), the model summary as
	// LINE LENGTHS only (as agent_digest gives it), then every section in order.
	{
		const T = Date.UTC(2026, 11, 12, 9, 0), DAY = 86_400_000;
		const d = { version: 1, kind: "since", from: T - DAY, to: T, built: new Date(T).toISOString(),
			headline: { incidents_opened: 2, incidents_closed: 1, serious: null, approvals_waiting: 1, due_soon: 0 },
			sections: { coming_up: { lines: ["Next monthly patch: Wed 16 Dec."] }, incidents: { lines: ["Incident r-abc123 <b>x</b> closed after 22 minutes."] }, changes: { lines: ["Plan p-abcdefghij vm_clean_reboot lab-a succeeded (owner)."], note: "plans before 11 Dec 10:00 not kept" },
				waiting: { lines: ["1 approval waiting."] }, guests: { lines: ["No outages recorded for 3 guests."] }, backups: { lines: ["Backups fine: 2 jobs."] }, capacity: { lines: ["RAM: 20 of 64 GiB configured."] }, unusual: { lines: [{ text: "lab-a CPU \u001b[2Jhigh", mark: "new" }] } },
			spoken: "Since you last looked: two incidents, one still open; one approval waiting; backups fine.",
			summary: { lines: ["Two incidents, one still open.", "One approval waits."], dropped: { count: 1, reasons: ["named a number the facts do not hold"] } }, note: "clamped to the last 30 days" };
		const { digestConsoleView } = await import("../src/digest-view.ts");
		const view = digestConsoleView(d as any, null, "Europe/London");
		const lines = formatDigest(view), txt = lines.join("\n");
		const at = (s: string) => lines.findIndex((l) => l === s);
		check("digest: the label, the note, the spoken line and the counts come first, a null count as 'unknown'",
			lines[0] === "digest: since 2026.12.11 09:00 (to 2026.12.12 09:00)" && lines.includes("note: clamped to the last 30 days") && lines.some((l) => l.startsWith("spoken: Since you last looked"))
			&& lines.includes("counts: incidents opened 2, closed 1, serious unknown, approvals waiting 1, due soon 0"), txt);
		check("digest: every section in order under its | LABEL, its lines indented, its note in brackets",
			["| INCIDENTS", "| CHANGES", "| WAITING FOR YOU", "| GUESTS", "| BACKUPS", "| CAPACITY", "| COMING UP", "| UNUSUAL"].map(at).every((i, k, a) => i > 0 && (k === 0 || i > a[k - 1]))
			&& lines[at("| INCIDENTS") + 1] === "  Incident r-abc123 <b>x</b> closed after 22 minutes." && lines.includes("  (plans before 11 Dec 10:00 not kept)") && lines.some((l) => l.startsWith("  [new] lab-a CPU")), txt);
		check("digest: the model summary is printed as line lengths only, with the dropped count", lines.includes("summary: 2 lines (30, 19 characters; text in the console); 1 dropped: named a number the facts do not hold") && !txt.includes("One approval waits"), txt);
		const raw = formatDigest({ ...view, label: "a\u001b[2Jb", sections: [{ key: "x", label: "X", lines: [{ text: "c\nd" }] }] }).join("\n");
		check("digest: no control character reaches the terminal (the view strips them; the CLI escapes any that arrive)", controlsIn(txt) === 0 && controlsIn(raw) === 0 && raw.includes("\\u001b") && raw.includes("c\\u000ad"), raw);
		check("digest: off and errors are one line", formatDigest({ mode: "off" }).join("|") === "digest: off (AGENT_DIGEST=off in model.conf)" && formatDigest({ error: "no daily digest yet" }).join("|") === "digest: no daily digest yet");
		const r0 = run(["digest"], { status: 200, body: JSON.stringify(view) });
		check("e2e digest: asks the live view since the last look (kind=since) and prints it", r0.code === 0 && r0.stderr.includes("STUB fetch GET http://agent.invalid:8470/api/view/digest?kind=since") && r0.stdout.startsWith("digest: since"), JSON.stringify(r0).slice(0, 400));
		const r1 = run(["digest", "--weekly"], { status: 200, body: JSON.stringify(view) }), r2 = run(["digest", "--daily"], { status: 200, body: JSON.stringify(view) });
		check("e2e digest --weekly / --daily: asks for the latest stored digest of that kind", r1.code === 0 && r1.stderr.includes("/api/view/digest?kind=weekly") && r2.stderr.includes("/api/view/digest?kind=daily"), JSON.stringify([r1.stderr, r2.stderr]));
		const r3 = run(["digest", "--since", "2026-12-11T09:00:00Z"], { status: 200, body: JSON.stringify(view) });
		check("e2e digest --since ISO: passes the time, encoded", r3.code === 0 && r3.stderr.includes("/api/view/digest?kind=since&since=2026-12-11T09%3A00%3A00Z"), r3.stderr);
		const u1 = run(["digest", "--since", "yesterday"]), u2 = run(["digest", "--weekly", "--daily"]), u3 = run(["digest", "--weekly", "--since", "2026-12-11T09:00:00Z"]), u4 = run(["digest", "extra"]);
		check("e2e digest: a malformed time, two kinds, a kind with --since or a stray word is a usage error (exit 2, no request)",
			[u1, u2, u3, u4].every((u) => u.code === 2 && !u.stderr.includes("STUB fetch")), JSON.stringify([u1, u2, u3, u4]).slice(0, 400));
		const r4 = run(["digest"], { status: 200, body: JSON.stringify({ mode: "off" }) });
		check("e2e digest: off prints one line, exit 0", r4.code === 0 && r4.stdout.trim() === "digest: off (AGENT_DIGEST=off in model.conf)", JSON.stringify(r4));
		// Task 6b: the session's "start here" list prints first after the counts.
		const sh = formatDigest({ ...view, start_here: ["Plan p-abcdefghij (vm_start) waits for your Touch ID", "Due Tue 15 Dec: Hardware act-mode review [d-hwactmode]"] });
		check("digest: start here lines print in order before the sections", sh.indexOf("start here: 1. Plan p-abcdefghij (vm_start) waits for your Touch ID") > 0 && sh.indexOf("start here: 2. Due Tue 15 Dec: Hardware act-mode review [d-hwactmode]") > sh.indexOf("start here: 1. Plan p-abcdefghij (vm_start) waits for your Touch ID") && sh.indexOf("start here: 2. Due Tue 15 Dec: Hardware act-mode review [d-hwactmode]") < sh.indexOf("| INCIDENTS"), sh.join("\n"));
	}
	// Task 6b, ambition 5: `decision add <date> <text>|done <id>|list` writes decisions.json in the agent volume through the
	// agent's bearer-only routes; a bad date or id is a usage error that makes no request.
	{
		const { decisionRequest, formatDecisions } = await import("../cli.ts");
		check("decision: add with an ISO date and text is a POST of both", JSON.stringify(decisionRequest(["add", "2026-12-15", "Hardware", "act-mode", "review"])) === JSON.stringify({ method: "POST", path: "/api/decisions", body: { due: "2026-12-15", text: "Hardware act-mode review" } }), JSON.stringify(decisionRequest(["add", "2026-12-15", "Hardware", "act-mode", "review"])));
		const bad = ["15/12/2026", "2026-02-30", "2026-12-15T09:00:00Z", "tomorrow", "2026-1-5"].map((dt) => decisionRequest(["add", dt, "x"]));
		check("decision: add rejects a non-ISO date (and a rolled-over one) as a usage error", bad.every((b: any) => typeof b.usage === "string" && /ISO date/.test(b.usage)), JSON.stringify(bad));
		check("decision: add needs text; done needs a decision id; list takes nothing; bare 'decision' lists",
			"usage" in (decisionRequest(["add", "2026-12-15"]) as any) && "usage" in (decisionRequest(["done", "../x"]) as any) && "usage" in (decisionRequest(["list", "x"]) as any) && "usage" in (decisionRequest(["frobnicate"]) as any)
			&& JSON.stringify(decisionRequest(["done", "d-abc123"])) === JSON.stringify({ method: "POST", path: "/api/decisions/d-abc123/done" }) && JSON.stringify(decisionRequest([])) === JSON.stringify({ method: "GET", path: "/api/decisions" }) && JSON.stringify(decisionRequest(["list"])) === JSON.stringify({ method: "GET", path: "/api/decisions" }));
		const fl = formatDecisions({ items: [{ id: "d-abc123", due: "2026-12-15", text: "Hardware \u001b[2J review" }, { id: "d-def456", due: "2026-12-01", text: "Old", done: "2026-12-02T10:00:00.000Z" }] });
		check("decision list: one line each (open first, then done), escaped", fl[0] === "d-abc123  2026-12-15  open  Hardware \\u001b[2J review" && /^d-def456  2026-12-01  done 2026-12-02 10:00Z  Old$/.test(fl[1]) && controlsIn(fl.join("\n")) === 0, fl.join("\n"));
		const ra = run(["decision", "add", "2026-12-15", "Pick", "the", "NAS"], { status: 200, body: JSON.stringify({ decision: { id: "d-abc123", due: "2026-12-15", text: "Pick the NAS" } }) });
		check("e2e decision add: POSTs to /api/decisions with the date and text, prints the new id", ra.code === 0 && ra.stderr.includes('STUB fetch POST http://agent.invalid:8470/api/decisions BODY {"due":"2026-12-15","text":"Pick the NAS"}') && ra.stdout.trim() === "added d-abc123: due 2026-12-15, Pick the NAS", JSON.stringify(ra));
		const rb = run(["decision", "add", "2026-02-30", "x"]);
		check("e2e decision add: a bad date exits 2 with no request", rb.code === 2 && !rb.stderr.includes("STUB fetch") && /ISO date/.test(rb.stderr), JSON.stringify(rb));
		const rd = run(["decision", "done", "d-abc123"], { status: 200, body: JSON.stringify({ decision: { id: "d-abc123", due: "2026-12-15", text: "x", done: "2026-12-14T10:00:00.000Z" } }) });
		check("e2e decision done: POSTs to /api/decisions/<id>/done", rd.code === 0 && rd.stderr.includes("STUB fetch POST http://agent.invalid:8470/api/decisions/d-abc123/done") && /^done d-abc123/.test(rd.stdout.trim()), JSON.stringify(rd));
		const rl = run(["decision", "list"], { status: 200, body: JSON.stringify({ mode: "on", items: [{ id: "d-abc123", due: "2026-12-15", text: "Pick" }] }) });
		check("e2e decision list: GET /api/decisions", rl.code === 0 && rl.stderr.includes("STUB fetch GET http://agent.invalid:8470/api/decisions") && rl.stdout.includes("d-abc123  2026-12-15  open  Pick"), JSON.stringify(rl));
	}
	// ---- Roadmap 3.2 (Task 4): `audit` (the console's view, printed) and `audit verify` (the whole chain from the files, with the
// broker's verifyChain). Scratch everything: an in-memory Ed25519 audit key, a software P-256 passkey in a scratch store, a
// scratch LOG.md; never the live chain, key.pub, passkeys.json or LOG.md.
{
	const audit = await import("../../broker/audit.ts");
	const { planDigest } = await import("../../broker/canonical.ts");
	const { createWebAuthn, RP_ID } = await import("../../broker/webauthn.ts");
	const H = (x: Buffer | string) => createHash("sha256").update(x).digest();
	const ORIGIN = "http://localhost:8471";
	const home = mkdtempSync(join(tmpdir(), "cli-test-audit-"));
	try {
		const state = join(home, ".local/share/vmh000-xcpng"), adir = join(state, "audit");
		mkdirSync(adir, { recursive: true });
		const planDir = join(home, "plans"); mkdirSync(planDir);
		// The software passkey (as broker/audit-selftest.ts does it): register, then one assertion for one purpose.
		const wa = createWebAuthn(join(state, "passkeys.json"));
		const kp = generateKeyPairSync("ec", { namedCurve: "P-256" });
		const spki = kp.publicKey.export({ type: "spki", format: "der" }) as Buffer, credId = randomBytes(16);
		const ad = (flags: number, withCred: boolean) => Buffer.concat([H(RP_ID), Buffer.from([flags]), Buffer.alloc(4),
			...(withCred ? [Buffer.alloc(16), Buffer.from([0, credId.length]), credId, Buffer.from([0xa0])] : [])]);
		const ro = wa.registrationOptions(ORIGIN);
		wa.register({ id: credId.toString("base64url"), publicKey: spki.toString("base64url"), publicKeyAlgorithm: -7, label: "cli-test",
			clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: ro.publicKey.challenge, origin: ORIGIN })).toString("base64url"),
			authenticatorData: ad(0x45, true).toString("base64url") }, ORIGIN);
		// Approval follow-up F2: the store stamps `created` with the real clock; the fixture's approval is dated 2026-12-13 09:59,
		// and a key proves only approvals made after its registration: the test passkey is dated before that.
		{ const pf = join(state, "passkeys.json"); const st = JSON.parse(readFileSync(pf, "utf8")); for (const c of st.credentials) c.created = "2026-01-01T00:00:00.000Z"; writeFileSync(pf, JSON.stringify(st)); }
		const approve = (purpose: string) => {
			const ch = wa.assertionOptions(purpose, ORIGIN).publicKey.challenge;
			const a = ad(0x05, false), c = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: ch, origin: ORIGIN }));
			return wa.verifyAssertion({ id: credId.toString("base64url"), clientDataJSON: c.toString("base64url"), authenticatorData: a.toString("base64url"),
				signature: sign("sha256", Buffer.concat([a, H(c)]), kp.privateKey).toString("base64url") }, purpose, ORIGIN);
		};
		// The chain: genesis, one owner-approved plan (passkey), one policy plan (a sandbox inside the quota).
		const key = generateKeyPairSync("ed25519").privateKey;
		writeFileSync(join(adir, "key.pub"), audit.publicPem(key));
		const p1: any = { id: "p-cliaudit0001", verb: "vm_start", resolved: { vm: "lab-a" }, summary: "Start lab-a", status: "done", job: { exit: 0, finished: "2026-12-13T10:00:00.000Z" }, result: { last_line: "NEWVM_OK lab-a" } };
		const dig = planDigest(p1);
		const v = approve(`approve:${p1.id}:${dig}`);
		p1.decision = { kind: "approved", at: "2026-12-13T09:59:00.000Z", by: "cli-test (aaaa:bbbb:cccc:dddd)", via: "passkey",
			assertion: { credential: v.credential.id, purpose: v.purpose, nonce: v.nonce, origin: ORIGIN, ...v.raw } };
		p1.approved_digest = dig;
		const p2: any = { id: "p-cliaudit0002", verb: "sandbox_create", resolved: { name: "sbx-a" }, summary: "Create sbx-a", status: "done",
			decision: { kind: "approved", by: "policy: within the quota", via: "policy", policy_rule: "sandbox-quota" }, job: { exit: 0 } };
		const t0 = new Date("2026-12-13T10:01:00.000Z");
		const recs: any[] = [];
		const add = (u: any) => { recs.push(audit.sealRecord({ ...u, seq: recs.length, prev: recs.length ? recs[recs.length - 1].hash : audit.ZERO_HASH }, key)); };
		add(audit.genesisRecord(planDir, t0));
		add(audit.buildRecord(p1, "", 0, t0));
		add(audit.buildRecord(p2, "", 0, t0));
		const chainFile = join(adir, "chain.jsonl"), logmd = join(home, "LOG.md");
		const writeChain = (rs: any[], tail = "") => writeFileSync(chainFile, rs.map((r) => `${JSON.stringify(r)}\n`).join("") + tail, { mode: 0o600 });
		writeChain(recs);
		const anchorLine = (seq: number, hash: string) => `## 2026-12-13\n\n**10:02 ${audit.anchorText({ seq, hash })}\n`;
		writeFileSync(logmd, anchorLine(2, recs[2].hash));
		const paths = { chain: chainFile, pub: join(adir, "key.pub"), passkeys: join(state, "passkeys.json"), logmd };
		const ok = await verifyAuditFiles(paths);
		check("audit verify: a good chain (genesis, a passkey approval, a policy approval) with its anchor is OK, exit 0, head and every count named",
			ok.code === 0 && ok.lines[0] === `audit chain OK: head seq 2 hash ${recs[2].hash.slice(0, 16)}; 3 records: passkey 1, policy 1, none 0, refused 0, unproven 0, genesis 1, gap 0, late 0; memory 0 (owner 0, Claude Code 0), entries.jsonl not checked: no memory folder was given; 1 LOG.md anchor checked`, JSON.stringify(ok));
		// An edited record (the summary changed after sealing): the hash no longer matches.
		const edited = recs.map((r) => ({ ...r })); edited[1].summary = "Start lab-b";
		writeChain(edited);
		const e1 = await verifyAuditFiles(paths);
		check("audit verify: an edited record fails at its seq, exit 1", e1.code === 1 && /^audit chain does NOT verify at seq 1: hash does not match/.test(e1.lines[0]), JSON.stringify(e1));
		// A removed record: the chain re-sealed with the broker key (what a key holder could do) is caught by the anchor.
		const resealed: any[] = [];
		for (const r of [recs[0], recs[1]]) { const { hash: _h, sig: _s, ...u } = r; resealed.push(audit.sealRecord({ ...u, seq: resealed.length, prev: resealed.length ? resealed[resealed.length - 1].hash : audit.ZERO_HASH }, key)); }
		writeChain(resealed);
		const e2 = await verifyAuditFiles(paths);
		check("audit verify: records removed from the end are caught by the LOG.md anchor", e2.code === 1 && /at seq 2: the anchor of 2026-12-13T10:02 names seq 2/.test(e2.lines[0]), JSON.stringify(e2));
		// A last line cut short: the records before it would pass, so it fails first.
		writeChain(recs, JSON.stringify(recs[0]).slice(0, 30));
		const e3 = await verifyAuditFiles(paths);
		check("audit verify: a torn last line is NOT verified (the records before it are not enough)", e3.code === 1 && /damaged after seq 2: line 4 is cut short/.test(e3.lines[0]), JSON.stringify(e3));
		writeChain(recs);
		const e4 = await verifyAuditFiles({ ...paths, logmd: join(home, "no-such-LOG.md") });
		check("audit verify: an unreadable LOG.md is NOT verified (an anchor-less pass would look complete)", e4.code === 1 && /LOG\.md cannot be read/.test(e4.lines[0]), JSON.stringify(e4));
		const e5 = await verifyAuditFiles({ ...paths, chain: join(adir, "none.jsonl") });
		check("audit verify: no chain file is NOT verified", e5.code === 1 && /there is no chain file/.test(e5.lines[0]), JSON.stringify(e5));
		writeFileSync(join(adir, "empty.jsonl"), "");
		const e6 = await verifyAuditFiles({ ...paths, chain: join(adir, "empty.jsonl") });
		check("audit verify: an empty chain is NOT verified (nothing is proven)", e6.code === 1 && /empty/.test(e6.lines[0]), JSON.stringify(e6));
		writeFileSync(join(home, "bad-passkeys.json"), "{not json");
		const e7 = await verifyAuditFiles({ ...paths, passkeys: join(home, "bad-passkeys.json") });
		check("audit verify: a damaged passkey store is named as the cause", e7.code === 1 && /passkey store is unreadable or damaged/.test(e7.lines[0]), JSON.stringify(e7));
		const e8 = await verifyAuditFiles({ ...paths, passkeys: join(home, "no-passkeys.json") });
		// Final review I2b, approval follow-up F1: that is a KEY-MISSING approval failure (hash links, broker signatures and anchors
		// intact): it cannot be checked, never "NOT proven"; the record named on its own line with its kind.
		check("audit verify: with no passkey store, the owner's passkey approval cannot be checked: key-missing at its seq, links intact",
			e8.code === 1 && /^audit chain does NOT verify: 1 approval cannot be checked: signed by a passkey that is no longer registered or retired \(seq 1\); hash links, broker signatures and anchors are intact \(1 LOG\.md anchor checked\)$/.test(e8.lines[0])
			&& /^  seq 1 \(key-missing\): the approving passkey is not registered/.test(e8.lines[1] ?? "") && !/NOT proven/.test(e8.lines.join(" ")), JSON.stringify(e8));
		// Final review I2a: the passkey retired from (a copy of) the store: with the retired file next to it the chain is OK again
		// (and says a retired passkey was checked); a damaged retired file is named as the cause.
		writeFileSync(join(home, "copy.json"), readFileSync(join(state, "passkeys.json")));
		const cw = createWebAuthn(join(home, "copy.json"));
		cw.retire(cw.credentials()[0].id);
		const r1 = await verifyAuditFiles({ ...paths, passkeys: join(home, "copy.json"), retired: join(home, "copy-retired.json") });
		check("audit verify (I2a): a passkey retired from the store still proves its approval through the retired file (OK, noted)",
			r1.code === 0 && /^audit chain OK: head seq 2/.test(r1.lines[0]) && r1.lines.includes("note: 1 retired passkey (removed from the store) checked too"), JSON.stringify(r1));
		const r2 = await verifyAuditFiles({ ...paths, passkeys: join(home, "copy.json") });
		check("audit verify (I2a, F1): the same store without the retired file: the approval cannot be checked (key-missing)", r2.code === 1 && /1 approval cannot be checked/.test(r2.lines[0]), JSON.stringify(r2));
		check("audit verify (F3): the OK line notes how many approvals rest on retired passkeys", r1.lines.includes("note: 1 approval rests on retired passkeys (each made before its passkey was retired)"), JSON.stringify(r1));
		writeFileSync(join(home, "copy-retired.json"), "{damaged");
		const r3 = await verifyAuditFiles({ ...paths, passkeys: join(home, "copy.json"), retired: join(home, "copy-retired.json") });
		check("audit verify (I2a, fix round): a damaged retired file is an approval-proof problem as at the broker: the approval it would prove cannot be checked (key-missing), links still checked, the file named",
			r3.code === 1 && /^audit chain does NOT verify: 1 approval cannot be checked/.test(r3.lines[0]) && /intact/.test(r3.lines[0]) && r3.lines.some((l) => /retired passkey file is unreadable or damaged/.test(l)), JSON.stringify(r3));
		const e9 = await verifyAuditFiles({ ...paths, pub: join(adir, "none.pub") });
		check("audit verify: no key.pub is NOT verified", e9.code === 1 && /public key cannot be read/.test(e9.lines[0]), JSON.stringify(e9));
		// Another broker key's key.pub: every signature fails.
		writeFileSync(join(adir, "other.pub"), audit.publicPem(generateKeyPairSync("ed25519").privateKey));
		const e10 = await verifyAuditFiles({ ...paths, pub: join(adir, "other.pub") });
		check("audit verify: a chain signed by another key fails at seq 0", e10.code === 1 && /at seq 0: the broker's signature does not verify/.test(e10.lines[0]), JSON.stringify(e10));
		// ---- final review I2: entries.jsonl against the chain's memory records, as the broker's own verify does ----
		{
			const mem = await import("../../broker/memory.ts");
			const deps = { now: () => new Date("2026-12-13T10:03:00.000Z"), scrub: (t: string) => t, planExists: () => true };
			const content = (n: number) => ({ match: { duty: "health", pattern: `cli memory ${n}` }, title: `CLI lesson ${n}`, cause: `Cause ${n}.`, fix: `Fix ${n}.`, plans: [], refs: [] });
			const mdir = join(home, "memory-good");
			const ms = mem.createMemory(mdir, deps);
			const e1 = ms.append("entry", content(1), { author: "claude-code" });
			const memRec = audit.buildMemoryRecord({ ids: [e1.id], entry_hashes: [e1.hash], content_hash: mem.batchHash([e1]), author: "claude-code" }, "", 0, new Date("2026-12-13T10:03:00.000Z"));
			const recsM = [...recs];
			const addM = (u: any) => { recsM.push(audit.sealRecord({ ...u, seq: recsM.length, prev: recsM[recsM.length - 1].hash }, key)); };
			addM(memRec);
			writeChain(recsM);
			writeFileSync(logmd, anchorLine(3, recsM[3].hash));
			const listing = (d: string) => (existsSync(d) ? readdirSync(d).sort().join() : "absent");
			const before = listing(mdir);
			const m1 = await verifyAuditFiles({ ...paths, memory: mdir });
			check("audit verify (I2): a chain with a Claude Code memory record and the matching entries.jsonl is OK; the line names the memory counts and that entries.jsonl was checked; the folder is untouched",
				m1.code === 0 && /; memory 1 \(owner 0, Claude Code 1\), entries\.jsonl checked; 1 LOG\.md anchor checked$/.test(m1.lines[0]) && listing(mdir) === before, JSON.stringify(m1));
			// A rewritten entries.jsonl whose OWN hash chain is valid (a fresh store with other text under the same id m1): only the
			// comparison with the audit trail can catch it.
			const rdir = join(home, "memory-rewritten");
			const rs = mem.createMemory(rdir, deps);
			rs.append("entry", { ...content(1), cause: "A different cause, written without the broker." }, { author: "claude-code" });
			check("audit verify (I2): the rewritten file verifies on its own (its hash chain is valid)", rs.verifyFile().ok === true);
			const m2 = await verifyAuditFiles({ ...paths, memory: rdir });
			check("audit verify (I2): a rewritten entries.jsonl (own chain valid) is an integrity failure at the memory record's seq, exit 1",
				m2.code === 1 && /^audit chain does NOT verify at seq 3: .*entr/.test(m2.lines[0]), JSON.stringify(m2));
			// An entry appended without the broker (no record covers it).
			const adir2 = join(home, "memory-appended");
			const as2 = mem.createMemory(adir2, deps);
			as2.append("entry", content(1), { author: "claude-code" }); // same content and clock: the same line as e1
			as2.append("entry", content(2), { author: "claude-code" });
			const m3 = await verifyAuditFiles({ ...paths, memory: adir2 });
			check("audit verify (I2): an entry appended without the broker (no record covers m2) fails, exit 1", m3.code === 1 && /does NOT verify/.test(m3.lines[0]), JSON.stringify(m3));
			// The memory folder missing while the chain names m1: fails; and the folder is NOT created by the check.
			const gone = join(home, "memory-missing");
			const m4 = await verifyAuditFiles({ ...paths, memory: gone });
			check("audit verify (I2): no entries.jsonl while the chain names m1 fails (exit 1), and the check creates no folder", m4.code === 1 && !existsSync(gone), JSON.stringify(m4));
			// Without a memory folder the line says plainly it was not checked (the broker's file is the only proof then).
			const m5 = await verifyAuditFiles(paths);
			check("audit verify (I2): without the memory folder the OK line says entries.jsonl was not checked", m5.code === 0 && /entries\.jsonl not checked: no memory folder was given/.test(m5.lines[0]), JSON.stringify(m5));
			check("auditPaths (I2): the memory folder is the state folder's memory/", auditPaths({}).memory.endsWith(".local/share/vmh000-xcpng/memory"));
			// RSI R1 Task 2: a lesson suspended by the broker's trial rule (approval via broker-rule) verifies here too, and the OK line
			// counts it; a suspend line no record covers fails.
			{
				const sdir = join(home, "memory-suspend");
				const ss = mem.createMemory(sdir, deps);
				const s1 = ss.append("entry", content(1), { author: "claude-code" });
				const s2 = ss.append("suspend" as any, null, { author: "broker-rule", target: "m1", reason: "trial-floor: floor on 2026.12.16" } as any);
				const recsS = [...recs];
				const addS = (u: any) => { recsS.push(audit.sealRecord({ ...u, seq: recsS.length, prev: recsS[recsS.length - 1].hash }, key)); };
				addS(audit.buildMemoryRecord({ ids: [s1.id], entry_hashes: [s1.hash], content_hash: mem.batchHash([s1]), author: "claude-code" }, "", 0, new Date("2026-12-13T10:03:00.000Z")));
				addS(audit.buildMemoryRecord({ ids: [s2.id], entry_hashes: [s2.hash], content_hash: mem.batchHash([s2]), author: "broker-rule", rule: "trial-floor" } as any, "", 0, new Date("2026-12-13T10:04:00.000Z")));
				writeChain(recsS);
				writeFileSync(logmd, anchorLine(4, recsS[4].hash));
				const v1 = await verifyAuditFiles({ ...paths, memory: sdir });
				check("audit verify (R1): a Claude Code entry and its suspension by the broker's rule verify with entries.jsonl; the line counts the broker rule",
					v1.code === 0 && /; memory 2 \(owner 0, Claude Code 1, broker rule 1\), entries\.jsonl checked; 1 LOG\.md anchor checked$/.test(v1.lines[0]), JSON.stringify(v1));
				const hdir = join(home, "memory-suspend-hand");
				const hs = mem.createMemory(hdir, deps);
				hs.append("entry", content(1), { author: "claude-code" });
				hs.append("suspend" as any, null, { author: "broker-rule", target: "m1", reason: "trial-floor: floor on 2026.12.16" } as any);
				writeChain(recsM); // covers m1 only (the same line: same content and clock)
				writeFileSync(logmd, anchorLine(3, recsM[3].hash));
				const v2 = await verifyAuditFiles({ ...paths, memory: hdir });
				check("audit verify (R1): a suspend line no audit record covers (written beside the broker) fails, exit 1",
					v2.code === 1 && /does NOT verify/.test(v2.lines[0]) && /m2/.test(v2.lines[0]), JSON.stringify(v2));
			}
			writeChain(recs);
			writeFileSync(logmd, anchorLine(2, recs[2].hash));
		}
		check("auditPaths: the broker's state folder under HOME, PASSKEY_FILE and AUDIT_LOG_MD honoured, LOG.md in the host project by default",
			auditPaths({}).chain.endsWith(".local/share/vmh000-xcpng/audit/chain.jsonl") && auditPaths({ PASSKEY_FILE: "/x/p.json" }).passkeys === "/x/p.json"
			&& auditPaths({ PASSKEY_FILE: "/x/p.json" }).retired === "/x/p-retired.json" && auditPaths({}).retired.endsWith(".local/share/vmh000-xcpng/passkeys-retired.json")
			&& auditPaths({ AUDIT_LOG_MD: "/x/L.md" }).logmd === "/x/L.md" && /projects\/xcpng-migration\/LOG\.md$/.test(auditPaths({}).logmd.replace(/\/agent\/\.\.\/\.\.\//, "/")), JSON.stringify(auditPaths({})));
		// End to end: the real program, HOME pointing at the scratch home; the stubs show it read no Keychain item and asked no server.
		const ev = run(["audit", "verify"], "none", { HOME: home, AUDIT_LOG_MD: logmd });
		check("e2e audit verify: OK on stdout, exit 0, no Keychain read and no request", ev.code === 0 && /^audit chain OK: head seq 2 /.test(ev.stdout) && !ev.stderr.includes("STUB"), JSON.stringify(ev));
		writeChain(edited);
		const ef = run(["audit", "verify"], "none", { HOME: home, AUDIT_LOG_MD: logmd });
		check("e2e audit verify: a broken chain prints the failing seq on stderr, exit 1", ef.code === 1 && /^audit chain does NOT verify at seq 1/.test(ef.stderr) && ef.stdout === "", JSON.stringify(ef));
		const eu = run(["audit", "nope"]);
		check("e2e audit: an unknown argument prints the usage, exit 2, no request", eu.code === 2 && /usage: cli.ts audit \[verify\]/.test(eu.stderr) && !eu.stderr.includes("STUB fetch"), JSON.stringify(eu));
	} finally { rmSync(home, { recursive: true, force: true }); }

	// `audit` (no verify): the console's view of /v1/audit, printed.
	const view = { key: true, appending: true, notes: [], head: { seq: 7, hash: "0123456789abcdef" }, count: 8, torn: null,
		verify: { ok: false, seq: 4, why: `hash does not match${ESCS}` },
		records: [{ seq: 7, at: "2026-12-13T10:05:00.000Z", plan: "p-aaaaaaaaaa01", verb: "vm_exec", via: "passkey", refused: true, outcome: "denied", exit: null, late: false, passkey: "AbCd", digest: "fedcba98",
			summary: `Run${ESCS}\n${FORGED}`, final_line: `done${ESCS}` }],
		approve_at: "http://localhost:8471/approve/" };
	const fa = formatAudit(view);
	check("audit: head, count, appending, the broker's check, one line per record with how it was approved, where to approve; no control character",
		/^audit trail: head seq 7 hash 0123456789abcdef; 8 records; appending$/.test(fa[0]) && fa.some((l) => /^the broker's check: does NOT verify at seq 4: hash does not match/.test(l))
		&& fa.some((l) => /seq 7 .* p-aaaaaaaaaa01 vm_exec {2}denied {2}approved: refused at run time after passkey AbCd {2}digest fedcba98/.test(l)) && /http:\/\/localhost:8471\/approve\/<plan id>/.test(fa[fa.length - 1])
		&& controlsIn(fa.join("\n")) === 0 && !fa.join("\n").split("\n").some((l) => l.startsWith("2026-01-01")), JSON.stringify(fa));
	check("audit: the broker's error is one line", JSON.stringify(formatAudit({ error: "down" })) === JSON.stringify(["audit: the broker could not give the audit trail now"]));
	const fk = formatAudit({ key: false, appending: false, note: "no audit key", notes: [], head: null, count: 0, torn: null, records: [] });
	check("audit: no key says so with the broker's note", /^audit trail: no records yet; 0 records; NO audit key \(no audit key\)$/.test(fk[0]), JSON.stringify(fk));
	const ea = run(["audit"], { status: 200, body: JSON.stringify(view) });
	check("e2e audit: GET /api/view/audit (no verify asked), printed", ea.code === 0 && ea.stderr.includes("STUB fetch GET http://agent.invalid:8470/api/view/audit") && !ea.stderr.includes("verify=1") && /^audit trail: head seq 7/.test(ea.stdout), JSON.stringify(ea));
}

// ---- 5. Explain this (roadmap 3.6, Task 7): the formatters, the wait, the export folder rule, and the commands end to end -------
{
	const FK = "feed:0123456789ab", RK = "rise:1765700000000:trend:ctrl";
	const mk = (key: string, over: Record<string, unknown> = {}) => ({ key, kind: key.split(":")[0], snapshot: { text: "controller hot 192.0.2.7" }, at: "2026-12-14T10:00:00.000Z", verdict: "act", cause: `probably the fan${ESCS}\n${FORGED}`,
		evidence: [{ text: `temp rose${ESCS}`, ref: "hw.ctrl@10:05", ok: true }, { text: "no ref given", ref: null, ok: false }, { text: "bad ref", ref: "memory m99", ok: false }], memory_cited: [], flags: ["cause_unproven"], conv: `explain-${createHash("sha256").update(key).digest("hex").slice(0, 10)}`,
		model: "m", prompt_version: "explain-1", asks: [], next: "check the fan", ...over });
	const kept = { key: FK, status: "kept", explanation: mk(FK, { rating: "wrong", rating_note: `it was the backup${ESCS}` }) };
	const fe = formatExplain(kept).join("\n");
	check("explain: verdict, cause, evidence with refs, next and the owner's rating are printed as plain text",
		/^feed:0123456789ab {2}kept/.test(fe) && /\nverdict: act\n/.test(fe) && /cause: probably the fan/.test(fe) && fe.includes("  - no ref given\n") && fe.includes("[hw.ctrl@10:05]")
		&& /\[memory m99\] \(not found in what the agent was given\)/.test(fe) && fe.includes("next: check the fan") && fe.includes("your rating: wrong (it was the backup"), fe);
	check("explain: control characters in the model's text are escaped and a forged line cannot start a record", controlsIn(fe.replace(/\n/g, "")) === 0 && !fe.split("\n").some((l) => l.startsWith("2026-01-01")) && fe.split("\n").some((l) => l.startsWith("  2026-01-01")), JSON.stringify(fe));
	check("explain: a failed, a queued and a late status say so in one line each",
		/failed: not running/.test(formatExplain({ key: FK, status: "failed", reason: "not running: explain again" }).join("\n")) && /position 2 of 3/.test(formatExplain({ key: FK, status: "queued", position: 2, waiting: 3 }).join("\n")) && /late/.test(formatExplain({ key: FK, status: "late" }).join("\n")));
	const lst = formatExplainList({ explanations: [{ key: FK, kind: "feed", status: "kept", verdict: "act", at: "2026-12-14T10:00:00.000Z", rating: "right", flags: [], pre: true }, { key: RK, kind: "rise", status: "working", verdict: null, at: "2026-12-14T09:00:00.000Z", flags: [], stale: `x${ESCS}` }] });
	check("explain list: one line per explanation with key, status, verdict, time, rating", lst.length === 2 && /^feed:0123456789ab {2}kept {4}act {5}2026-12-14 10:00Z {2}rated right {2}\(before asked\)$/.test(lst[0]) && controlsIn(lst.join("")) === 0 && formatExplainList({ explanations: [] })[0] === "no explanations kept", JSON.stringify(lst));

	// the wait: every poll sleeps 3 s (a fake sleep), queued -> working -> kept; and a wait that runs out
	const slept: number[] = [], prog: string[] = [];
	const seq = [{ status: "working", key: FK }, { status: "kept", key: FK, explanation: mk(FK) }];
	let n = 0;
	const r1 = await pollExplain({ status: "queued", key: FK, position: 1, waiting: 1 }, async () => seq[n++], async (ms) => { slept.push(ms); }, (l) => prog.push(l));
	check("explain wait: polls every 3 s until the answer is kept, one progress line per poll", r1.status.status === "kept" && !r1.timedOut && JSON.stringify(slept) === "[3000,3000]" && prog.length === 2 && /waiting/.test(prog[0]), JSON.stringify([slept, prog]));
	let polls = 0;
	const r2 = await pollExplain({ status: "working", key: FK }, async () => { polls++; return { status: "working", key: FK }; }, async () => {}, () => {});
	check("explain wait: gives up after 10 minutes (200 polls of 3 s) and says it timed out, with the status", r2.timedOut && polls === 200 && r2.status.status === "working", String(polls));
	const r3 = await pollExplain({ status: "kept", key: FK }, async () => { throw new Error("no poll"); }, async () => {}, () => {});
	check("explain wait: an already kept answer is not polled", r3.status.status === "kept" && !r3.timedOut);

	// the export folder rule (a scratch base; the real one is ~/.local/share/vmh000-xcpng/eval/)
	const base = join(tmp, "evalbase"), outside = join(tmp, "outside");
	mkdirSync(base, { recursive: true }); mkdirSync(outside, { recursive: true });
	symlinkSync(outside, join(base, "link-out")); symlinkSync(join(base, "inner"), join(base, "link-in"));
	mkdirSync(join(base, "inner"));
	check("export-cases: a folder inside the eval folder is accepted, also one that does not exist yet", exportDirCheck(join(base, "set1"), base).ok === true && exportDirCheck(join(base, "a", "b"), base).ok === true);
	check("export-cases: /tmp/x, the eval folder itself, a sibling and .. are refused",
		["/tmp/x", base, join(tmp, "outside"), join(base, "..", "outside"), join(base, "set", "..", "..", "evalbase2")].every((d) => exportDirCheck(d, base).ok === false) && exportDirCheck(undefined, base).ok === false && exportDirCheck("", base).ok === false);
	check("export-cases: a symlink inside the eval folder that points out is refused, one that points in is fine", exportDirCheck(join(base, "link-out"), base).ok === false && exportDirCheck(join(base, "link-out", "sub"), base).ok === false && exportDirCheck(join(base, "link-in"), base).ok === true);
	check("export-cases: a control character in the folder name is refused", exportDirCheck(join(base, "a\nb"), base).ok === false);

	// the export itself (RSI R0: labels only, through toEvalLabel; the cases come from the store through eval intake), read back by the real reader
	const out1 = join(base, "set-direct");
	const wr = exportCases(out1, [mk(FK, { rating: "right", submission: "101" }) as any, mk(RK, { rating: "wrong", rating_note: "it was the backup", submission: "102" }) as any, mk("feed:aaaaaaaaaaaa") as any, mk("feed:bbbbbbbbbbbb", { rating: "right" }) as any]);
	const lb = loadLabels(join(out1, "labels.json"));
	check("export-cases: rated explanations become labels the real eval reader loads (right = the answer's verdict, owner-reviewed; wrong = an unreviewed correction with the note); unrated and pre-R0 answers are skipped",
		wr.written === 2 && wr.skipped === 2 && lb.size === 2 && lb.get("t-101")?.verdict === "act" && lb.get("t-101")?.reviewed === true && (lb.get("t-101") as any)?.reviewed_by === "owner"
		&& lb.get("t-102")?.verdict === "unclear" && lb.get("t-102")?.reviewed === false && lb.get("t-102")?.note === "it was the backup", JSON.stringify(wr));
	const modeOf = (f: string) => (statSync(f).mode & 0o777).toString(8);
	check("export-cases: the folder is mode 700 and labels.json mode 600, and no cases/ is written", modeOf(out1) === "700" && modeOf(join(out1, "labels.json")) === "600" && !existsSync(join(out1, "cases")), JSON.stringify([modeOf(out1)]));

	// end to end
	const e1 = run(["explain", FK], { status: 200, body: JSON.stringify(kept) });
	check("e2e explain KEY: POSTs only the key, prints verdict, cause and evidence, exits 0, no control byte",
		e1.code === 0 && e1.stderr.includes(`STUB fetch POST http://agent.invalid:8470/api/explain BODY {"key":"${FK}"}`) && /verdict: act/.test(e1.stdout) && /cause: probably the fan/.test(e1.stdout) && e1.stdout.includes("[hw.ctrl@10:05]") && controlsIn(e1.stdout.replace(/\n/g, "")) === 0, JSON.stringify(e1));
	const e2 = run(["explain", "feed:not-a-key"], "none"), e3 = run(["explain"], "none");
	check("e2e explain: a malformed or missing key is a usage error (exit 2) and no request is made", e2.code === 2 && e3.code === 2 && !e2.stderr.includes("STUB fetch") && !e3.stderr.includes("STUB fetch"), JSON.stringify([e2, e3]));
	const ef = run(["explain", FK], { status: 200, body: JSON.stringify({ key: FK, status: "failed", reason: "not running: explain again" }) });
	check("e2e explain: a failed run prints its reason and exits 1", ef.code === 1 && /failed: not running/.test(ef.stdout), JSON.stringify(ef));
	const el = run(["explain", "list", "--since", "2026-12-14T00:00:00Z"], { status: 200, body: JSON.stringify({ explanations: [{ key: FK, kind: "feed", status: "kept", verdict: "act", at: "2026-12-14T10:00:00.000Z", flags: [] }] }) });
	check("e2e explain list: GET /api/explain?since=, one line", el.code === 0 && el.stderr.includes("GET http://agent.invalid:8470/api/explain?since=2026-12-14T00%3A00%3A00Z") && /^feed:0123456789ab/.test(el.stdout), JSON.stringify(el));
	const elb = run(["explain", "list", "--since", "yesterday"], "none");
	check("e2e explain list: a --since that is not a time is a usage error", elb.code === 2 && !elb.stderr.includes("STUB fetch"), JSON.stringify(elb));
	const er = run(["explain", "rate", FK, "wrong", "it", "was", "the", "backup"], { status: 200, body: JSON.stringify(kept) });
	check("e2e explain rate: POSTs the rating and the note to the key's rate route", er.code === 0 && er.stderr.includes(`POST http://agent.invalid:8470/api/explain/${encodeURIComponent(FK)}/rate BODY {"rating":"wrong","note":"it was the backup"}`), JSON.stringify(er));
	const erb = run(["explain", "rate", FK, "maybe"], "none");
	check("e2e explain rate: a rating other than right or wrong is a usage error", erb.code === 2 && !erb.stderr.includes("STUB fetch"), JSON.stringify(erb));
	// export-cases: HOME is the scratch folder, so the eval folder is <tmp>/.local/share/vmh000-xcpng/eval
	const evalDir = join(tmp, ".local", "share", "vmh000-xcpng", "eval");
	mkdirSync(evalDir, { recursive: true });
	const x1 = run(["explain", "export-cases", "/tmp/x"], "none");
	check("e2e export-cases /tmp/x: refused with exit 2 and no request made", x1.code === 2 && /must be inside/.test(x1.stderr) && !x1.stderr.includes("STUB fetch") && !existsSync("/tmp/x/labels.json"), JSON.stringify(x1));
	symlinkSync(outside, join(evalDir, "escape"));
	const x2 = run(["explain", "export-cases", join(evalDir, "escape")], "none");
	check("e2e export-cases: a symlink inside the eval folder that points outside is refused", x2.code === 2 && !x2.stderr.includes("STUB fetch") && readdirSync(outside).length === 0, JSON.stringify(x2));
	const listBody = { explanations: [{ key: FK, kind: "feed", status: "kept", verdict: "act", at: "2026-12-14T10:00:00.000Z", rating: "right", flags: [] }, { key: RK, kind: "rise", status: "kept", verdict: "watch", at: "2026-12-14T09:00:00.000Z", flags: [] }] };
	const x3 = run(["explain", "export-cases", join(evalDir, "set-e2e")], { seq: [{ status: 200, body: JSON.stringify(listBody) }, { status: 200, body: JSON.stringify({ key: FK, status: "kept", explanation: mk(FK, { rating: "right", submission: "101" }) }) }] });
	check("e2e export-cases: lists, reads each rated answer, writes the labels (only the rated one) and says how many",
		x3.code === 0 && /^wrote 1 label \(labels.json\) to /.test(x3.stdout) && loadLabels(join(evalDir, "set-e2e", "labels.json")).size === 1 && (statSync(join(evalDir, "set-e2e")).mode & 0o777) === 0o700, JSON.stringify(x3));
	// an earlier export's cases/ (made by hand here: R0 no longer writes cases/)
	mkdirSync(join(evalDir, "set-e2e", "cases"), { recursive: true });
	writeFileSync(join(evalDir, "set-e2e", "cases", "explain-first.json"), "{}");
	// I9 (final fix wave): a second export into a folder whose cases/ already holds cases is refused (old cases would stay with no
	// label); --replace removes only cases/*.json first, then writes.
	const x4 = run(["explain", "export-cases", join(evalDir, "set-e2e")], "none");
	check("I9: export-cases into a folder with cases already in it is refused (exit 2, no request), naming --replace", x4.code === 2 && /--replace/.test(x4.stderr) && !x4.stderr.includes("STUB fetch"), JSON.stringify(x4));
	writeFileSync(join(evalDir, "set-e2e", "cases", "keep-me.txt"), "not a case");
	writeFileSync(join(evalDir, "set-e2e", "cases", "explain-oldoldoldo.json"), "{}");
	const x5 = run(["explain", "export-cases", join(evalDir, "set-e2e"), "--replace"], { seq: [{ status: 200, body: JSON.stringify(listBody) }, { status: 200, body: JSON.stringify({ key: FK, status: "kept", explanation: mk(FK, { rating: "right", submission: "101" }) }) }] });
	const after5 = readdirSync(join(evalDir, "set-e2e", "cases")).sort();
	check("I9: --replace removes only the old cases/*.json, then writes the labels", x5.code === 0 && !after5.includes("explain-oldoldoldo.json") && after5.includes("keep-me.txt") && after5.filter((f) => f.endsWith(".json")).length === 0 && loadLabels(join(evalDir, "set-e2e", "labels.json")).size === 1, JSON.stringify({ x5, after5 }));
	// I7 (final fix wave): `explain KEY` polls the key the agent returned (a trend line's answer is kept under its rise: key).
	const RISEK = "rise:1765700000000:trend:ctrl";
	const x6 = run(["explain", FK], { seq: [{ status: 200, body: JSON.stringify({ key: RISEK, status: "queued", position: 1, waiting: 1 }) }, { status: 200, body: JSON.stringify({ ...kept, key: RISEK }) }] });  // one real 3 s poll
	check("I7: explain KEY polls the key the first answer names (rise:…), not the key typed", x6.code === 0 && x6.stderr.includes(`GET http://agent.invalid:8470/api/explain/${encodeURIComponent(RISEK)}`) && !x6.stderr.includes(`GET http://agent.invalid:8470/api/explain/${encodeURIComponent(FK)}`), JSON.stringify(x6));
}
} finally { rmSync(tmp, { recursive: true, force: true }); }

console.log(fails ? `\n${fails} check(s) FAILED` : "\nall checks passed");
process.exit(fails ? 1 : 0);
