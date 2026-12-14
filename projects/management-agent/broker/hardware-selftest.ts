// hardware-selftest.ts: the hardware monitor's parsers and rules (hw-rules.ts, phase 12), tested on fixtures made from
// read-only captures of the iLO and hand-built dom0 output, with every site value replaced (fixtures/hardware/).
// Called from broker.ts --selftest; prints through its check(). Never touches the host, the iLO or the live state.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createReportsGate } from "./reports-log.ts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	controllerSlotSensor, DEFAULT_HW_CONFIG, decideHung, decideOverheat, evaluate, parseDom0, parseLogPage, parsePower, parseSystem, parseThermal, pctOfCritical, powerWatts,
	type Baseline, type Ctrl, type Finding, type HwState, type LogEntry, type Prev, type Probes, type Readings,
} from "./hw-rules.ts";
import { createIlo, IloError } from "./ilo.ts";
import { createDecipheriv, createHmac } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { createPush, e2eEncrypt, pushText, vmNamesForScrub } from "./push.ts";
import { trendFindings, type TrendState } from "./trend-rules.ts";
import { changesRow, createHardware, HELD_KEEP_MS, withinMs, type HardwareDeps } from "./hardware.ts";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "hardware");
const json = (n: string) => JSON.parse(readFileSync(join(FIX, n), "utf8"));
const text = (n: string) => readFileSync(join(FIX, n), "utf8");

export async function hardwareSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const cfg = DEFAULT_HW_CONFIG;
	const base: Baseline = { fansMissing: ["Fan 2"], psus: { "PSU 1": "OK" }, health: "Warning", firmware: "7.00" };
	const fresh = (): Prev => ({ hot: {}, seenLog: { iml: "u0", iel: "e0" } }); // old watermarks: every sample entry is "new"
	const ctrlOf = (o: Partial<Ctrl> = {}): Ctrl => ({ slot: 4, status: "OK", tempC: 45, firmware: "7.00", arrays: [{ name: "logicaldrive 1", status: "OK" }], disks: [{ bay: "1I:2:1", status: "OK" }], ...o });
	const reading = (thermal: string, o: Partial<Readings> = {}): Readings => ({
		at: "2026-12-08T18:00:00Z", ...parseThermal(json(thermal)), power: parseSystem(json("system-on.json")), psus: parsePower(json("power.json")),
		iml: [], iel: [], ctrl: ctrlOf(), xen: [], stale: [], ...o,
	});
	const lvl = (f: Finding[], key: string) => f.find((x) => x.key === key)?.level;
	const top = (f: Finding[]) => f.reduce((m, x) => Math.max(m, ["info", "watch", "alert", "critical"].indexOf(x.level)), -1);
	const show = (f: Finding[]) => JSON.stringify(f.map((x) => `${x.key}:${x.level}`));

	// ---- parsers on the captured fixtures ----
	const normal = parseThermal(json("thermal-normal.json"));
	const slot4 = controllerSlotSensor(normal.sensors, 4);
	check("hw: controller slot sensor reads 45 C with critical limit 100", slot4?.c === 45 && slot4?.critical === 100, JSON.stringify(slot4));
	check("hw: the 'PCI 4 Zone' sensor is not taken for the slot sensor", slot4?.name.endsWith("PCI 4") === true && controllerSlotSensor(normal.sensors, 9) === null);
	const fan2 = normal.fans.find((f) => f.name === "Fan 2");
	check("hw: the never-fitted Fan 2 reads 0 % with health Critical", fan2?.pct === 0 && fan2?.health === "Critical", JSON.stringify(fan2));
	check("hw: Absent sensors are skipped by parseThermal", !normal.sensors.some((s) => s.name === "11-P/S 1") && normal.sensors.length > 10);
	check("hw: a sensor reading 0 parses as null (offline), never 0 C",
		parseThermal({ Temperatures: [{ Name: "27-PCI 4", CurrentReading: 0, ReadingCelsius: 0, UpperThresholdCritical: 100, Status: { State: "Enabled" } }] }).sensors[0].c === null);
	check("hw: the hot capture's slot sensor reads 85 C and the fans 12/0/6 %",
		(() => { const h = parseThermal(json("thermal-2026-12-08-hot.json")); return controllerSlotSensor(h.sensors, 4)?.c === 85 && JSON.stringify(h.fans.map((f) => f.pct)) === "[12,0,6]"; })());
	check("hw: the controller-gone capture has no slot sensor", controllerSlotSensor(parseThermal(json("thermal-controller-gone.json")).sensors, 4) === null);
	const sys = parseSystem(json("system-on.json"));
	check("hw: parseSystem reads power state, POST state and aggregate health", sys.state === "On" && sys.post === "FinishedPost" && sys.health === "Warning", JSON.stringify(sys));
	const psus = parsePower(json("power.json"));
	check("hw: parsePower names supplies by bay", psus.length >= 1 && psus[0].name === "PSU 1" && psus[0].present && psus[0].health === "OK", JSON.stringify(psus));
	const iml = parseLogPage(json("iml-page.json")), iel = parseLogPage(json("iel-page.json"));
	check("hw: parseLogPage reads id, created and severity for IML and IEL",
		iml.length === 10 && iml[0].id === "1" && iml.some((e) => e.severity === "Critical") && iel.length === 6 && iel[0].created.startsWith("2026-12-08") && /^\d{4}-/.test(iml[2].created));
	check("hw: parseLogPage accepts Members when there is no Items", parseLogPage({ Members: [{ Id: "7", Severity: "OK", Message: "m", Created: "2026-01-01T00:00:00Z" }] })[0]?.created === "2026-01-01T00:00:00Z");
	const ok = parseDom0(text("dom0-ok.txt")), bad = parseDom0(text("dom0-degraded.txt"));
	check("hw: parseDom0 reads slot, status, temperature, firmware, array and disks",
		ok.ctrl?.slot === 4 && ok.ctrl.status === "OK" && ok.ctrl.tempC === 45 && ok.ctrl.firmware === "7.00" && ok.ctrl.arrays.length === 1 && ok.ctrl.disks.length === 4, JSON.stringify(ok.ctrl));
	check("hw: parseDom0 keeps the degraded array and the failed disk statuses",
		bad.ctrl?.arrays[0].status === "Interim Recovery Mode" && bad.ctrl.disks.find((d) => d.bay === "1I:2:2")?.status === "Failed", JSON.stringify(bad.ctrl));
	check("hw: the harmless 'MCA Capability' boot line is not a Xen error", ok.xen.length === 0, JSON.stringify(ok.xen));
	check("hw: parseDom0 on empty or garbled text gives no controller and no lines", (() => { const e = parseDom0(""), g = parseDom0("### ssacli-detail\nError: no controllers\n"); return e.ctrl === null && g.ctrl === null && g.xen.length === 0; })());

	// ---- normal readings ----
	const nr = evaluate(reading("thermal-normal.json"), cfg, base, fresh());
	check("hw: normal readings with Fan 2 in the baseline give nothing above info", top(nr.findings) <= 0, show(nr.findings));
	check("hw: the known-missing fan is reported at info", lvl(nr.findings, "fan-missing:Fan 2") === "info", show(nr.findings));
	check("hw: the same readings with Fan 2 NOT in the baseline are an alert", lvl(evaluate(reading("thermal-normal.json"), cfg, { ...base, fansMissing: [] }, fresh()).findings, "fan:Fan 2") === "alert");
	check("hw: a returned baseline fan is reported at info", (() => {
		const r = reading("thermal-normal.json"); r.fans = r.fans.map((f) => (f.name === "Fan 2" ? { ...f, pct: 40, health: "OK" } : f));
		return lvl(evaluate(r, cfg, base, fresh()).findings, "fan-back:Fan 2") === "info";
	})());

	// ---- RAID controller: fixed limits, either source, two readings for critical ----
	const hotR = (c: number, tempC: number | null = null) => {
		const r = reading("thermal-2026-12-08-hot.json", { ctrl: ctrlOf({ tempC }) });
		for (const s of r.sensors) if (s.name.endsWith("PCI 4")) s.c = c;
		return r;
	};

	// ---- power-on self-test (POST) and power off: the iLO's thermal readings are not judged (2026-12-12) ----
	// Seen live at the power-on of 2026-12-12 10:08: both CPUs read 70 C = their 70 C critical limit and every fan 0 %
	// while the server was in POST. Two such readings in a row would have been critical (A1) with the guests down.
	const postR = (post: string, state = "On") => {
		const r = reading("thermal-normal.json", { power: { ...sys, state, post } });
		r.sensors = r.sensors.map((s) => (s.critical ? { ...s, c: s.critical } : s)); // every sensor AT its critical limit
		r.fans = r.fans.map((f) => ({ ...f, pct: 0, health: "OK" }));
		return r;
	};
	const pa = evaluate(postR("InPost"), cfg, base, fresh()), pb = evaluate(postR("InPostDiscoveryComplete"), cfg, base, pa.prev);
	check("hw: readings during POST raise no temperature or fan finding, and never count towards critical",
		!pa.findings.concat(pb.findings).some((f) => f.key.startsWith("temp:") || f.key.startsWith("fan:")) && Object.values(pb.prev.hot).every((n) => n === 0),
		show(pb.findings) + JSON.stringify(pb.prev.hot));
	check("hw: during POST one info finding says the readings are not judged", lvl(pa.findings, "thermal:post") === "info", show(pa.findings));
	check("hw: with the power Off the thermal readings are not judged either", (() => {
		const f = evaluate(postR("PowerOff", "Off"), cfg, base, fresh()).findings;
		return !f.some((x) => x.key.startsWith("temp:") || x.key.startsWith("fan:")) && lvl(f, "thermal:post") === "info";
	})());
	check("hw: the same readings after FinishedPost are judged (critical on the second)", (() => {
		const a = evaluate(postR("FinishedPost"), cfg, base, fresh()), b = evaluate(postR("FinishedPost"), cfg, base, a.prev);
		return b.findings.some((f) => f.key.startsWith("temp:") && f.level === "critical") && !b.findings.some((f) => f.key === "thermal:post");
	})());
	check("hw: an unread system document (empty power state) keeps judging the readings as before", (() => {
		const a = evaluate(postR("", ""), cfg, base, fresh()), b = evaluate(postR("", ""), cfg, base, a.prev);
		return b.findings.some((f) => f.key.startsWith("temp:") && f.level === "critical");
	})());
	// Review fixes (2026-12-12): dropped counts across a power cycle, a time bound while On, case, the controller path.
	check("hw: a critical count from before a power-off is dropped: the first real reading after POST is alert, not critical", (() => {
		const a = evaluate(postR("FinishedPost"), cfg, base, fresh()), b = evaluate(postR("FinishedPost"), cfg, base, a.prev); // critical, counts 2
		const off = evaluate(postR("PowerOff", "Off"), cfg, base, b.prev), inPost = evaluate(postR("InPost"), cfg, base, off.prev);
		const up = evaluate(postR("FinishedPost"), cfg, base, inPost.prev);
		return b.findings.some((f) => f.level === "critical") && !up.findings.some((f) => f.level === "critical") && up.findings.some((f) => f.key.startsWith("temp:") && f.level === "alert");
	})());
	check("hw: On without FinishedPost for 15 minutes is judged again, with an alert thermal:post-stuck", (() => {
		const at = (min: number) => new Date(Date.parse("2026-12-12T10:00:00Z") + min * 60e3).toISOString();
		let p = fresh(); let last: ReturnType<typeof evaluate> | null = null;
		for (const m of [0, 5, 10, 14]) { const r = postR("InPost"); r.at = at(m); last = evaluate(r, cfg, base, p); p = last.prev; }
		const before = last!.findings;
		const r15 = postR("InPost"); r15.at = at(15); const s15 = evaluate(r15, cfg, base, p);
		return p.postSince === at(0) && lvl(before, "thermal:post") === "info" && lvl(s15.findings, "thermal:post-stuck") === "alert"
			&& s15.findings.some((f) => f.key.startsWith("temp:")) && !s15.findings.some((f) => f.key === "thermal:post");
	})());
	check("hw: the POST timer starts again after FinishedPost (postSince cleared)", (() => {
		const a = evaluate(postR("InPost"), cfg, base, fresh()), b = evaluate(postR("FinishedPost"), cfg, base, a.prev);
		return a.prev.postSince !== undefined && b.prev.postSince === undefined;
	})());
	check("hw: power and POST states are compared without regard to case", (() => {
		const f = evaluate(postR("finishedpost", "on"), cfg, base, fresh()).findings, g = evaluate(postR("inpost", "ON"), cfg, base, fresh()).findings;
		return !f.some((x) => x.key === "thermal:post") && lvl(g, "thermal:post") === "info";
	})());
	check("hw: during POST a hot controller read by ssacli is still judged", (() => {
		const r = postR("InPost"); r.ctrl = ctrlOf({ tempC: 81 });
		const a = evaluate(r, cfg, base, fresh()), r2 = postR("InPost"); r2.ctrl = ctrlOf({ tempC: 82 });
		return lvl(a.findings, "temp:ctrl") === "alert" && lvl(evaluate(r2, cfg, base, a.prev).findings, "temp:ctrl") === "critical";
	})());
	check("hw: a saved postSince that is not a time, or is in the future, restarts the POST timer at this reading", (() => {
		const r = postR("InPost"); r.at = "2026-12-12T10:00:00.000Z";
		const bad = evaluate(r, cfg, base, { ...fresh(), postSince: "garbage" }), fut = evaluate(r, cfg, base, { ...fresh(), postSince: "2027-01-01T00:00:00Z" });
		return bad.prev.postSince === r.at && fut.prev.postSince === r.at && lvl(bad.findings, "thermal:post") === "info";
	})());
	check("hw: pctOfCritical is 0 during POST and with the power off", pctOfCritical(postR("InPost")) === 0 && pctOfCritical(postR("PowerOff", "Off")) === 0 && pctOfCritical(postR("FinishedPost")) >= 1);
	const one = evaluate(hotR(81), cfg, base, fresh());
	check("hw: controller at 81 C on ONE reading is alert, not critical", lvl(one.findings, "temp:ctrl") === "alert" && one.prev.hot.ctrl === 1, show(one.findings));
	const two = evaluate(hotR(82), cfg, base, one.prev);
	check("hw: controller at 81 then 82 C is critical", lvl(two.findings, "temp:ctrl") === "critical", show(two.findings));
	check("hw: a cooler reading in between resets the count", (() => {
		const mid = evaluate(hotR(70), cfg, base, one.prev);
		return lvl(mid.findings, "temp:ctrl") === "watch" && mid.prev.hot.ctrl === 0 && lvl(evaluate(hotR(82), cfg, base, mid.prev).findings, "temp:ctrl") === "alert";
	})());
	const s1 = evaluate(hotR(73, 80), cfg, base, fresh()), s2 = evaluate(hotR(73, 80), cfg, base, s1.prev);
	check("hw: ssacli at 80 C with the slot sensor at 73 is critical on the second reading (either source)", lvl(s1.findings, "temp:ctrl") === "alert" && lvl(s2.findings, "temp:ctrl") === "critical", show(s2.findings));
	check("hw: controller 65 C is watch, 75 C is alert", lvl(evaluate(hotR(65), cfg, base, fresh()).findings, "temp:ctrl") === "watch" && lvl(evaluate(hotR(75), cfg, base, fresh()).findings, "temp:ctrl") === "alert");
	check("hw: the controller slot sensor is judged only by the fixed limits (85 C of 100 is not a second, percentage finding)",
		!evaluate(hotR(85), cfg, base, fresh()).findings.some((f) => f.key.startsWith("temp:") && f.key !== "temp:ctrl"));
	// The real series from 2026-12-08 (pci4.log): hot, cooling, then the sensor reading 0 while the controller was hung, then back.
	const series = [84, 85, 85, 85, 85, 84, 83, 82, 81, 80, 79, 78, 78, 77, 77, 76, 76, 76, 76, 75, 75, 75, 75, 75, 0, 0, 0, 44, 43, 43, 43, 43, 44];
	let p = fresh(), crit = 0, offline = 0, sawCritDuringZero = false, hotAfterZero = -1;
	series.forEach((c, i) => {
		const r = reading("thermal-2026-12-08-hot.json", { ctrl: ctrlOf({ tempC: null }) });
		r.sensors = r.sensors.map((s) => (s.name.endsWith("PCI 4") ? { ...s, c: c === 0 ? null : c } : s));
		const e = evaluate(r, cfg, base, p); p = e.prev;
		if (lvl(e.findings, "temp:ctrl") === "critical") crit++;
		if (lvl(e.findings, "sensor-offline:ctrl") === "alert") offline++;
		if (c === 0 && lvl(e.findings, "temp:ctrl") !== undefined) sawCritDuringZero = true;
		if (i === 25) hotAfterZero = p.hot.ctrl;
	});
	check("hw: replaying the 2026-12-08 series: critical from the second 80+ reading until it drops below 80 (9 readings)", crit === 9, `crit=${crit}`);
	check("hw: the three 0 readings are sensor offline (alert), never a temperature, and reset the count", offline === 3 && !sawCritDuringZero && hotAfterZero === 0, `offline=${offline} zero=${sawCritDuringZero} hot=${hotAfterZero}`);

	// ---- sensor offline / controller gone ----
	const gone = evaluate(reading("thermal-controller-gone.json", { ctrl: ctrlOf({ tempC: null }) }), cfg, base, { ...fresh(), hot: { ctrl: 1 } });
	check("hw: slot sensor absent: sensor-offline:ctrl at alert, no critical, controller count reset to 0",
		lvl(gone.findings, "sensor-offline:ctrl") === "alert" && !gone.findings.some((f) => f.level === "critical") && gone.prev.hot.ctrl === 0, show(gone.findings));
	const zero = evaluate((() => { const r = reading("thermal-normal.json", { ctrl: ctrlOf({ tempC: null }) }); for (const s of r.sensors) if (s.name.endsWith("PCI 4")) s.c = null; return r; })(), cfg, base, { ...fresh(), hot: { ctrl: 1 } });
	check("hw: slot sensor reading 0: sensor-offline:ctrl at alert, no critical, count reset", lvl(zero.findings, "sensor-offline:ctrl") === "alert" && !zero.findings.some((f) => f.level === "critical") && zero.prev.hot.ctrl === 0, show(zero.findings));
	check("hw: with the sensor gone, ssacli's own reading still counts (80 C twice is critical)", (() => {
		const mk = () => reading("thermal-controller-gone.json", { ctrl: ctrlOf({ tempC: 80 }) });
		const a = evaluate(mk(), cfg, base, fresh()); return lvl(evaluate(mk(), cfg, base, a.prev).findings, "temp:ctrl") === "critical";
	})());

	// ---- controller gone (ssacli answers "no controllers" or fails): the baseline slot keeps the fixed limits and the offline rule ----
	const baseSlot: Baseline = { ...base, ctrlSlot: 4 };
	const nullCtrl = (c: number | null, stale: string[] = []) => {
		const r = reading("thermal-2026-12-08-hot.json", { ctrl: null, stale });
		r.sensors = r.sensors.map((s) => (s.name.endsWith("PCI 4") ? { ...s, c } : s));
		return r;
	};
	const n0 = evaluate(nullCtrl(null), cfg, baseSlot, { ...fresh(), hot: { ctrl: 1 } });
	check("hw: ssacli gone (ctrl null) with the slot sensor at 0: sensor-offline:ctrl and ctrl:gone are alerts, no critical, count reset",
		lvl(n0.findings, "sensor-offline:ctrl") === "alert" && lvl(n0.findings, "ctrl:gone") === "alert" && !n0.findings.some((f) => f.level === "critical") && n0.prev.hot.ctrl === 0, show(n0.findings));
	const n81a = evaluate(nullCtrl(81), cfg, baseSlot, fresh()), n81b = evaluate(nullCtrl(81), cfg, baseSlot, n81a.prev);
	check("hw: ssacli gone with the slot sensor at 81 C twice: the 80 C override applies (alert, then critical), not the 90 % rule",
		lvl(n81a.findings, "temp:ctrl") === "alert" && lvl(n81b.findings, "temp:ctrl") === "critical" && !n81b.findings.some((f) => f.key === "temp:27-PCI 4"), show(n81b.findings));
	check("hw: without a baseline slot a null controller says nothing about it (no invented ctrl:gone)", !evaluate(nullCtrl(45), cfg, base, fresh()).findings.some((f) => f.key === "ctrl:gone"));
	check("hw: a stale dom0 is reported as stale, not as ctrl:gone, and the slot sensor is still judged",
		(() => { const e = evaluate(nullCtrl(null, ["dom0"]), cfg, baseSlot, fresh()); return !e.findings.some((f) => f.key === "ctrl:gone") && lvl(e.findings, "stale:dom0") === "alert" && lvl(e.findings, "sensor-offline:ctrl") === "alert"; })());
	// ssacli is a separate path: with the iLO stale its reading still drives (and advances) the controller count.
	const iloOut = (t: number, hot = 0) => evaluate(reading("thermal-normal.json", { sensors: [], fans: [], stale: ["ilo"], ctrl: ctrlOf({ tempC: t }) }), cfg, base, { ...fresh(), hot: { ctrl: hot } });
	const i1 = iloOut(81), i2 = evaluate(reading("thermal-normal.json", { sensors: [], fans: [], stale: ["ilo"], ctrl: ctrlOf({ tempC: 81 }) }), cfg, base, i1.prev);
	check("hw: iLO stale but ssacli at 81 C twice: critical from that source alone (alert, then critical), plus the stale alert",
		lvl(i1.findings, "temp:ctrl") === "alert" && lvl(i2.findings, "temp:ctrl") === "critical" && lvl(i2.findings, "stale:ilo") === "alert" && !i2.findings.some((f) => f.key === "sensor-offline:ctrl"), show(i2.findings));
	check("hw: iLO stale and ssacli cool (45 C) resets the controller count; no ssacli reading carries it", iloOut(45, 1).prev.hot.ctrl === 0
		&& evaluate(reading("thermal-normal.json", { sensors: [], fans: [], stale: ["ilo"], ctrl: ctrlOf({ tempC: null }) }), cfg, base, { ...fresh(), hot: { ctrl: 1 } }).prev.hot.ctrl === 1);

	// ---- generic sensors: percentage of the sensor's own limit ----
	const gen = (c: number) => { const r = reading("thermal-normal.json"); r.sensors = r.sensors.map((s) => (s.name === "02-CPU 1" ? { ...s, c, critical: 100 } : s)); return r; };
	const g91a = evaluate(gen(91), cfg, base, fresh()), g91b = evaluate(gen(91), cfg, base, g91a.prev);
	check("hw: a generic sensor with limit 100 at 91 twice is critical (once: alert)", lvl(g91a.findings, "temp:02-CPU 1") === "alert" && lvl(g91b.findings, "temp:02-CPU 1") === "critical", show(g91b.findings));
	check("hw: a generic sensor at 76 is watch, at 86 is alert", lvl(evaluate(gen(76), cfg, base, fresh()).findings, "temp:02-CPU 1") === "watch" && lvl(evaluate(gen(86), cfg, base, fresh()).findings, "temp:02-CPU 1") === "alert");
	check("hw: a sensor without a limit or without a reading raises nothing", (() => {
		const r = reading("thermal-normal.json"); r.sensors = [{ name: "x", c: 99, critical: null }, { name: "y", c: null, critical: 50 }];
		return !evaluate(r, cfg, base, fresh()).findings.some((f) => f.key.startsWith("temp:x") || f.key.startsWith("temp:y"));
	})());
	check("hw: pctOfCritical: slot sensor 85 of 100 and ssacli 90 give 0.90; offline gives 0",
		Math.abs(pctOfCritical(hotR(85, 90)) - 0.9) < 1e-9 && pctOfCritical(reading("thermal-controller-gone.json", { ctrl: ctrlOf({ tempC: null }) })) < 0.9);

	// ---- stale sources ----
	const st = evaluate(reading("thermal-normal.json", { sensors: [], fans: [], stale: ["ilo"], ctrl: null }), cfg, base, { ...fresh(), hot: { ctrl: 1 } });
	check("hw: an unreadable iLO is an alert, never OK, and does not reset or invent temperatures",
		lvl(st.findings, "stale:ilo") === "alert" && !st.findings.some((f) => f.key.startsWith("sensor-offline") || f.key.startsWith("temp:")) && st.prev.hot.ctrl === 1, show(st.findings));
	check("hw: an unreadable dom0 is an alert", lvl(evaluate(reading("thermal-normal.json", { ctrl: null, stale: ["dom0"] }), cfg, base, fresh()).findings, "stale:dom0") === "alert");

	// ---- logs: watermark by (Updated, Number, Id) for IML and EventNumber for IEL, independent of order and of Id reuse ----
	const ent = (o: Partial<LogEntry>): LogEntry => ({ id: "1", created: "", updated: "2026-12-08T10:00:00Z", severity: "OK", message: "m", number: 1, event: null, ...o });
	const adopt = (kind: "iml" | "iel", entries: LogEntry[]): Prev => evaluate(reading("thermal-normal.json", { [kind]: entries }), cfg, base, { hot: {}, seenLog: { iml: "", iel: "" } }).prev;
	const run = (kind: "iml" | "iel", entries: LogEntry[], p: Prev) => evaluate(reading("thermal-normal.json", { [kind]: entries }), cfg, base, p);
	const logF = (f: Finding[], kind: string) => f.filter((x) => x.key.startsWith(`${kind}:`));
	const history = iml.map((e) => ({ ...e }));
	const p0 = adopt("iml", history);
	check("hw: the first look at a log adopts it as history: no findings, nothing new", (() => {
		const f = evaluate(reading("thermal-normal.json", { iml: history }), cfg, base, { hot: {}, seenLog: { iml: "", iel: "" } });
		return logF(f.findings, "iml").length === 0 && f.newLog.length === 0 && f.prev.seenLog.iml !== "";
	})());
	const newCrit = ent({ id: "26", updated: "2026-12-09T19:00:00Z", number: 1, severity: "Critical", message: "Drive Array Controller Failure (Slot 4)" });
	const noisy = ent({ id: "27", updated: "2026-12-09T19:00:05Z", number: 1, severity: "Warning", message: "POST Error: 308-Required Fan Not Installed- Fan 2 Missing." });
	const page = [...history, newCrit, noisy];
	const l1 = run("iml", page, p0);
	const logAlerts = logF(l1.findings, "iml");
	check("hw: one new Critical IML entry with Fan 2 baseline noise: exactly one new alert", logAlerts.length === 1 && logAlerts[0].level === "alert" && /Slot 4/.test(logAlerts[0].text), show(logAlerts));
	check("hw: the watermark advances, and newLog lists the new entries (noise included, for display)", l1.prev.seenLog.iml > p0.seenLog.iml && l1.newLog.length === 2, `${l1.newLog.length}`);
	const l2 = run("iml", page, l1.prev);
	check("hw: the same page again yields nothing new", l2.newLog.length === 0 && logF(l2.findings, "iml").length === 0 && l2.prev.seenLog.iml === l1.prev.seenLog.iml);
	check("hw: the page order does not matter (reversed page gives the same findings and watermark)", (() => {
		const r = run("iml", [...page].reverse(), p0);
		return r.prev.seenLog.iml === l1.prev.seenLog.iml && show(logF(r.findings, "iml")) === show(logAlerts) && r.newLog.length === 2;
	})());
	// The iLO folds a repeat into an existing entry: same Id, newer Updated, higher Number.
	const rep1 = ent({ id: "3", updated: "2026-12-08T11:00:00Z", number: 78, severity: "Critical", message: "Server Critical Fault" });
	const pr = adopt("iml", [rep1]);
	const rep2 = { ...rep1, updated: "2026-12-08T12:00:00Z", number: 79 };
	const fr = run("iml", [rep2], pr);
	check("hw: a folded repeat (same Id, newer Updated, higher Number) is a NEW alert with its own key", logF(fr.findings, "iml").length === 1 && fr.findings[0].key !== `iml:${rep1.id}:${rep1.number}` && fr.newLog.length === 1, show(fr.findings));
	check("hw: the unchanged folded entry is not reported again", run("iml", [rep2], fr.prev).newLog.length === 0);
	// IEL: event numbers; Ids restart after a clear, so the Id is never the key.
	const ev = (id: string, event: number, severity = "OK", message = "m") => ent({ id, event, number: null, severity, message });
	const pe = adopt("iel", [ev("1", 1521), ev("2", 1522)]);
	const e1 = run("iel", [ev("1", 1521), ev("2", 1522), ev("3", 1523, "Warning", "Power supply redundancy lost"), ev("4", 1524, "OK", "Browser login")], pe);
	check("hw: a new IEL Warning (by event number) is watch; a new OK entry is no finding", logF(e1.findings, "iel").length === 1 && e1.findings.find((f) => f.key.startsWith("iel:3"))?.level === "watch" && e1.newLog.length === 2, show(e1.findings));
	const ec = run("iel", [ev("1", 3), ev("2", 4, "Critical", "x")], e1.prev);
	check("hw: a reset (nothing on the page as new as the watermark, e.g. after a clear) is reported at info, adopts the page and judges nothing",
		ec.findings.find((f) => f.key === "log-reset:iel")?.level === "info" && logF(ec.findings, "iel").length === 0 && ec.newLog.length === 0 && run("iel", [ev("1", 3), ev("2", 4, "Critical", "x"), ev("3", 5, "Critical", "y")], ec.prev).findings.some((f) => f.key.startsWith("iel:3")));
	check("hw: IEL entries reusing old Ids with newer event numbers are new (Id reuse after a clear)", run("iel", [ev("1", 1530, "Critical", "z")], pe).findings.some((f) => f.key.startsWith("iel:1:1530")));
	check("hw: parseLogPage carries Updated, Number and EventNumber", iel[0].event !== null && iel[0].event > 1000 && iml[2].number !== null && iml[2].updated.startsWith("2026-12-08"), JSON.stringify([iel[0], iml[2]]).slice(0, 300));

	// ---- controller, array, disks, Xen ----
	const dOk = evaluate(reading("thermal-normal.json", { ctrl: ok.ctrl, xen: ok.xen }), cfg, base, fresh());
	check("hw: dom0-ok gives no finding above info", top(dOk.findings) <= 0, show(dOk.findings));
	const dBad = evaluate(reading("thermal-normal.json", { ctrl: bad.ctrl, xen: bad.xen }), cfg, base, fresh());
	check("hw: dom0-degraded gives two alerts: the array in recovery mode and the failed disk",
		dBad.findings.filter((f) => f.level === "alert").length === 2 && lvl(dBad.findings, "array:logicaldrive 1") === "alert" && lvl(dBad.findings, "disk:1I:2:2") === "alert", show(dBad.findings));
	check("hw: a Xen machine-check line is an alert", lvl(evaluate(reading("thermal-normal.json", { xen: ["(XEN) CPU3: Machine Check Exception: 0000000000000004"] }), cfg, base, fresh()).findings, "xen:mce") === "alert"
		&& parseDom0(text("dom0-ok.txt") + "(XEN) [  123.4] Hardware Error: uncorrected\n").xen.length === 1);
	check("hw: a controller status other than OK, or new firmware, is reported", lvl(evaluate(reading("thermal-normal.json", { ctrl: ctrlOf({ status: "Failed" }) }), cfg, base, fresh()).findings, "ctrl:status") === "alert"
		&& lvl(evaluate(reading("thermal-normal.json", { ctrl: ctrlOf({ firmware: "7.20" }) }), cfg, base, fresh()).findings, "ctrl:firmware") === "watch");

	// ---- power supplies and aggregate health ----
	const psuBad = evaluate(reading("thermal-normal.json", { psus: [{ name: "PSU 1", present: true, health: "Critical" }] }), cfg, base, fresh());
	check("hw: a PSU going from baseline OK to Critical is an alert", lvl(psuBad.findings, "psu:PSU 1") === "alert", show(psuBad.findings));
	check("hw: a PSU that vanished from baseline OK is an alert", lvl(evaluate(reading("thermal-normal.json", { psus: [{ name: "PSU 1", present: false, health: "" }] }), cfg, base, fresh()).findings, "psu:PSU 1") === "alert");
	check("hw: aggregate health unchanged at the baseline Warning gives nothing; a change to Critical is an alert",
		!nr.findings.some((f) => f.key === "health") && lvl(evaluate(reading("thermal-normal.json", { power: { ...sys, health: "Critical" } }), cfg, base, fresh()).findings, "health") === "alert");

	// ---- purity ----
	const pin: Prev = { hot: { ctrl: 1 }, seenLog: { iml: "30", iel: "30" } };
	evaluate(hotR(82), cfg, base, pin);
	check("hw: evaluate does not modify the prev it is given", pin.hot.ctrl === 1 && pin.seenLog.iml === "30");

	// ---- the real dom0 output (captured read-only 2026-12-08, serials replaced) ----
	const live = parseDom0(text("dom0-live-2026-12-08.txt"));
	check("hw: the live ssacli shapes ('in Slot 4 (RAID Mode)', blank lines, drive cages) parse to slot, status, 47 C, 1 array, 4 disks",
		live.ctrl?.slot === 4 && live.ctrl.status === "OK" && live.ctrl.tempC === 47 && live.ctrl.firmware === "7.00" && live.ctrl.arrays.length === 1 && live.ctrl.disks.length === 4
		&& live.ctrl.disks.every((d) => d.status === "OK"), JSON.stringify(live.ctrl));
	check("hw: Xen's harmless boot lines ('machine check reporting enabled', 'polling timer started', 'ACPI: MCEJ') are not hardware errors",
		live.xen.length === 0, JSON.stringify(live.xen));
	check("hw: a real machine-check report is still a Xen error", parseDom0("### xl-dmesg\n(XEN) [1] CMCI: MCE: Hardware Error on CPU3\n(XEN) Machine check: uncorrectable error\n").xen.length === 2);

	// ---- iLO client (phase 12 task 3), against a fake run: no host, no Keychain ----
	const PIN = "sha256//" + "A".repeat(43) + "=";
	type Call = { cmd: string; args: string[]; input?: string };
	const mk = (reply: (c: Call) => { code: number; out: string; err?: string; incomplete?: "time limit" | "output limit" }, creds: any = { user: "mon", pass: "s3cr3t-pw" }) => {
		const calls: Call[] = [], roles: string[] = [];
		const run = async (cmd: string, args: string[], o: any = {}) => { const c = { cmd, args, input: o.input }; calls.push(c); const r = reply(c); return { err: "", ...r }; };
		const ilo = createIlo({ host: "192.0.2.3", pin: PIN, cred: async (role) => { roles.push(role); return creds; }, run: run as any });
		return { ilo, calls, roles };
	};
	const http = (status: number, body: unknown) => ({ code: 0, out: `${typeof body === "string" ? body : JSON.stringify(body)}\n${status}` });
	const kindOf = async (p: Promise<any>) => { try { await p; return "none"; } catch (e) { return e instanceof IloError ? e.kind : "other:" + String(e); } };

	const g = mk(() => http(200, { PowerState: "On" }));
	const gv = await g.ilo.get("Systems/1/");
	check("ilo: get returns the parsed JSON body", gv?.PowerState === "On");
	const gc = g.calls[0];
	check("ilo: get runs curl with the pin, a 20 s limit, -K - and the URL under /redfish/v1/",
		gc.cmd === "curl" && gc.args.includes("--pinnedpubkey") && gc.args[gc.args.indexOf("--pinnedpubkey") + 1] === PIN && gc.args.includes("--max-time") && gc.args[gc.args.indexOf("--max-time") + 1] === "20"
		&& gc.args.includes("-K") && gc.args[gc.args.indexOf("-K") + 1] === "-" && gc.args.some((a) => a === "https://192.0.2.3/redfish/v1/Systems/1/"), JSON.stringify(gc.args));
	check("ilo: the credentials reach curl on stdin only, never in argv", gc.input === 'user = "mon:s3cr3t-pw"\n' && !gc.args.join(" ").includes("s3cr3t") && !gc.args.join(" ").includes("mon:"), JSON.stringify(gc.input));
	check("ilo: get asks for the monitor role", JSON.stringify(g.roles) === '["monitor"]');
	check("ilo: a quote or backslash in a password is escaped for the curl config", await (async () => { const m = mk(() => http(200, {}), { user: "mon", pass: 'a"b\\c' }); await m.ilo.get("x/"); return m.calls[0].input === 'user = "mon:a\\"b\\\\c"\n'; })());
	check("ilo: a newline in the credentials is refused before curl runs", await (async () => { const m = mk(() => http(200, {}), { user: "mon", pass: "a\nb" }); const k = await kindOf(m.ilo.get("x/")); return k === "auth" && m.calls.length === 0; })());

	const e90 = mk(() => ({ code: 90, out: "" }));
	check("ilo: curl exit 90 is IloError kind pin", await kindOf(e90.ilo.get("Systems/1/")) === "pin");
	check("ilo: curl exit 28 is kind timeout; a killed curl (time limit) too", await kindOf(mk(() => ({ code: 28, out: "" })).ilo.get("x/")) === "timeout" && await kindOf(mk(() => ({ code: 1, out: "", incomplete: "time limit" })).ilo.get("x/")) === "timeout");
	check("ilo: other curl failures (refused, DNS) are kind http", await kindOf(mk(() => ({ code: 7, out: "" })).ilo.get("x/")) === "http");
	check("ilo: HTTP 401 and 403 are kind auth", await kindOf(mk(() => http(401, { error: {} })).ilo.get("x/")) === "auth" && await kindOf(mk(() => http(403, "")).ilo.get("x/")) === "auth");
	check("ilo: HTTP 404 and 500 are kind http", await kindOf(mk(() => http(404, { error: {} })).ilo.get("x/")) === "http" && await kindOf(mk(() => http(500, "")).ilo.get("x/")) === "http");
	check("ilo: a 200 with a body that is not JSON is kind parse", await kindOf(mk(() => http(200, "<html>")).ilo.get("x/")) === "parse");
	check("ilo: a bad pin is refused before run is called (kind pin)", await (async () => {
		let n = 0; const run = async () => { n++; return { code: 0, out: "{}\n200", err: "" }; };
		let all = true;
		for (const pin of ["", "sha256//short=", "/etc/ssl/key.pem", PIN + ";bad", ";" + PIN]) {
			const ilo = createIlo({ host: "192.0.2.3", pin, cred: async () => ({ user: "u", pass: "p" }), run: run as any });
			all = all && (await kindOf(ilo.get("x/"))) === "pin";
		}
		const two = createIlo({ host: "192.0.2.3", pin: `${PIN};${PIN}`, cred: async () => ({ user: "u", pass: "p" }), run: run as any });
		await two.get("x/");
		return all && n === 1; // only the valid two-hash pin reached run
	})());
	check("ilo: cred returning null is refused (kind auth), no request is made", await (async () => { const m = mk(() => http(200, {}), null); const k = await kindOf(m.ilo.get("x/")); return k === "auth" && m.calls.length === 0; })());

	// getLogTail: page size 30; IML and IEL both hold the OLDEST entries on page 1 (live check 2026-12-08: IML 82 entries, IEL 305),
	// so the newest are on the last page. A short last page also reads the page before it.
	const entry = (i: number) => ({ Id: String(i), Created: "2026-12-08T10:00:00Z", Severity: "OK", Message: "m" + i });
	const pager = (count: number) => (c: Call) => {
		const url = c.args[c.args.length - 1]; const page = Number(/page=(\d+)/.exec(url)?.[1] ?? 1);
		const from = (page - 1) * 30 + 1, to = Math.min(count, page * 30);
		return http(200, { "Members@odata.count": count, Items: Array.from({ length: Math.max(0, to - from + 1) }, (_, k) => entry(from + k)) });
	};
	const pages = (calls: Call[]) => calls.map((c) => /page=(\d+)/.exec(c.args[c.args.length - 1])?.[1] ?? (c.args[c.args.length - 1].includes("?") ? "?" : "none"));
	const t80 = mk(pager(80)); const e80 = await t80.ilo.getLogTail("IML");
	check("ilo: getLogTail IML with 80 entries requests only the first count read and page 3, and returns LogEntry objects",
		JSON.stringify(pages(t80.calls.slice(-1))) === '["3"]' && e80.length === 20 && e80[0].id === "61" && e80[19].id === "80", JSON.stringify(pages(t80.calls)));
	const t61 = mk(pager(61)); const e61 = await t61.ilo.getLogTail("IML");
	check("ilo: getLogTail IML with 61 entries requests page 3 (1 entry) and page 2, in time order", JSON.stringify(pages(t61.calls).slice(-2)) === '["3","2"]' && e61.length === 31 && e61[0].id === "31" && e61[30].id === "61", JSON.stringify(pages(t61.calls)));
	const t305 = mk(pager(305)); const e305 = await t305.ilo.getLogTail("IEL");
	check("ilo: getLogTail IEL with 305 entries reads the last page 11 (5 entries) and page 10, from the Managers path",
		JSON.stringify(pages(t305.calls).slice(-2)) === '["11","10"]' && e305.length === 35 && e305[34].id === "305" && t305.calls.every((c) => c.args[c.args.length - 1].includes("/Managers/1/LogServices/IEL/Entries/")), JSON.stringify(pages(t305.calls)));
	check("ilo: getLogTail with 5 entries makes one request (the count read is page 1) and returns all 5",
		await (async () => { const m = mk(pager(5)); const e = await m.ilo.getLogTail("IML"); return m.calls.length === 1 && e.length === 5; })());
	check("ilo: getLogTail with NO count field in the answer is kind parse (a missing count must not read as an empty log)", await kindOf(mk(() => http(200, { Items: [{ Id: "1", Created: "2026-12-08T10:00:00Z", Severity: "OK", Message: "m" }] })).ilo.getLogTail("IML")) === "parse");
	check("ilo: getLogTail with an empty log gives an empty list", (await mk(pager(0)).ilo.getLogTail("IEL")).length === 0);
	check("ilo: getLogTail goes through parseLogPage (Updated wins over Created)", await (async () => {
		const m = mk(() => http(200, { "Members@odata.count": 1, Items: [{ Id: "9", Created: "2020-01-01T00:00:00Z", Oem: { Hp: { Updated: "2026-01-01T00:00:00Z", EventNumber: 7 } }, Severity: "Critical", Message: "x" }] }));
		const e = await m.ilo.getLogTail("IML"); return e[0].created === "2026-01-01T00:00:00Z" && e[0].event === 7;
	})());

	// reset: POST with the admin role
	const rs = mk(() => http(200, { error: { code: "iLO.0.10.ExtendedInfo", "@Message.ExtendedInfo": [{ MessageID: "iLO.2.0.Success" }] } }));
	const rr = await rs.ilo.reset("Nmi");
	const rc = rs.calls[0];
	check("ilo: reset('Nmi') POSTs {\"ResetType\":\"Nmi\"} to Systems/1/Actions/ComputerSystem.Reset/ with the admin role",
		JSON.stringify(rs.roles) === '["admin"]' && rc.args.includes("POST") && rc.args[rc.args.indexOf("-d") + 1] === '{"ResetType":"Nmi"}'
		&& rc.args[rc.args.length - 1] === "https://192.0.2.3/redfish/v1/Systems/1/Actions/ComputerSystem.Reset/" && rc.args.some((a) => /Content-Type: application\/json/i.test(a)) && rr.ok === true, JSON.stringify([rc.args, rr]));
	check("ilo: reset refuses an unknown type before any request", await (async () => { const m = mk(() => http(200, {})); const k = await kindOf((m.ilo.reset as any)("Delete")); return k !== "none" && m.calls.length === 0; })());
	const rf = await mk(() => http(400, { error: { "@Message.ExtendedInfo": [{ MessageID: "Base.0.10.PropertyValueNotInList" }] } })).ilo.reset("ForceRestart");
	check("ilo: reset reports a refusal as ok:false with the status, and never throws on an HTTP error", rf.ok === false && /400/.test(rf.detail), JSON.stringify(rf));
	const rpin = await mk(() => ({ code: 90, out: "" })).ilo.reset("PushPowerButton");
	check("ilo: reset on a pin mismatch reports ok:false (no request reached the iLO)", rpin.ok === false && /pin/i.test(rpin.detail), JSON.stringify(rpin));

	// ---- A1 / A1b: decideOverheat (pure; the caller passes the LOWER of the last two readings' worst ratio) ----
	const st0 = (o: Partial<HwState> = {}): HwState => ({ silentSince: null, a1: null, a2: null, lastResetAt: null, breaker: false, observedTicks: { overheat: 0, hung: 0 }, wouldAct: [], ...o });
	const critTemp: Finding[] = [{ key: "temp:Inlet Ambient", level: "critical", text: "hot" }];
	const critCtrl: Finding[] = [{ key: "temp:ctrl", level: "critical", text: "hot" }];
	const alertTemp: Finding[] = [{ key: "temp:Inlet Ambient", level: "alert", text: "warm" }];
	const a1down = { at: "2026-12-08T18:00:00Z", stopped: ["vm"], phase: "down" as const };
	check("A1: a critical temp:* finding -> shutdown", decideOverheat(critTemp, st0(), cfg, null, false, 0.9) === "shutdown");
	check("A1: a critical controller finding -> shutdown", decideOverheat(critCtrl, st0(), cfg, null, false, 0.8) === "shutdown");
	check("A1: only an alert -> none", decideOverheat(alertTemp, st0(), cfg, null, false, 0.86) === "none");
	check("A1: a critical non-temperature finding does not start a shutdown", decideOverheat([{ key: "fan:Fan 1", level: "critical", text: "x" }], st0(), cfg, null, false, 0) === "none");
	check("A1: under a maintenance lock -> refuse-maintenance", decideOverheat(critTemp, st0(), cfg, { kind: "maintenance" }, false, 0.9) === "refuse-maintenance");
	check("A1: under a job lock (no kind) A1 does not wait -> shutdown", decideOverheat(critTemp, st0(), cfg, {}, false, 0.9) === "shutdown");
	check("A1: guests already shut down and the shutdown recorded -> none while below 95 %", decideOverheat(critTemp, st0({ a1: { at: "2026-12-08T18:00:00Z", stopped: [], phase: "down" } }), cfg, null, true, 0.9) === "none");
	check("A1b: guests down and 95 % on two readings -> powerbutton", decideOverheat(critTemp, st0({ a1: a1down }), cfg, null, true, 0.95) === "powerbutton");
	check("A1b: guests down and 94 % -> none", decideOverheat(critTemp, st0({ a1: a1down }), cfg, null, true, 0.94) === "none");
	check("A1b: guests down but A1 never ran (no a1 record) -> none, even at 99 %", decideOverheat(critTemp, st0(), cfg, null, true, 0.99) === "none");
	check("A1b: 95 % with guests still up is a shutdown, not a power button", decideOverheat(critTemp, st0(), cfg, null, false, 0.97) === "shutdown");
	check("A1b: already pressed once (phase powerbutton) -> none, then stop", decideOverheat(critTemp, st0({ a1: { at: "2026-12-08T18:00:00Z", stopped: [], phase: "powerbutton" } }), cfg, null, true, 0.99) === "none");
	check("A1b: 95 % under a maintenance lock -> refuse-maintenance", decideOverheat(critTemp, st0({ a1: a1down }), cfg, { kind: "maintenance" }, true, 0.96) === "refuse-maintenance");

	// ---- A2: decideHung ----
	const NOW = Date.parse("2026-12-08T18:00:00Z");
	const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
	const silent = (o: Partial<Probes> = {}): Probes => ({ dom0: false, xapi: false, xo: false, keep: false, router: true, ilo: true, power: "On", post: "FinishedPost", ...o });
	const h = (p: Probes, st: HwState, lock: { kind?: string } | null = null) => decideHung(p, st, cfg, lock, NOW);
	const first = h(silent(), st0());
	check("A2: the first silent tick starts the clock at nowMs and does nothing", first.action === "clock" && first.silentSince === new Date(NOW).toISOString(), JSON.stringify(first));
	const m14 = h(silent(), st0({ silentSince: ago(14) }));
	check("A2: silent 14 min -> clock (keeps the start)", m14.action === "clock" && m14.silentSince === ago(14), JSON.stringify(m14));
	check("A2: silent 15 min -> nmi", h(silent(), st0({ silentSince: ago(15) })).action === "nmi");
	const rt = h(silent({ router: false }), st0({ silentSince: ago(30) }));
	check("A2: router silent -> none and the clock is cleared (Review Focus 3)", rt.action === "none" && rt.silentSince === null, JSON.stringify(rt));
	const rt0 = h(silent({ router: false }), st0());
	check("A2: router silent from the start -> no clock either", rt0.action === "none" && rt0.silentSince === null, JSON.stringify(rt0));
	check("A2: iLO silent -> none (Review Focus 2), never nmi", h(silent({ ilo: false }), st0({ silentSince: ago(60) })).action === "none");
	check("A2: iLO silent clears the clock", h(silent({ ilo: false }), st0({ silentSince: ago(60) })).silentSince === null);
	check("A2: power Off -> none", h(silent({ power: "Off" }), st0({ silentSince: ago(60) })).action === "none");
	check("A2: POST not finished -> none", h(silent({ post: "InPost" }), st0({ silentSince: ago(60) })).action === "none");
	const kp = h(silent({ keep: true }), st0({ silentSince: ago(60) }));
	check("A2: a keep-running VM answers -> none and the clock is cleared", kp.action === "none" && kp.silentSince === null, JSON.stringify(kp));
	for (const k of ["dom0", "xapi", "xo"] as const) {
		const r = h(silent({ [k]: true }), st0({ silentSince: ago(60) }));
		check(`A2: ${k} answering -> none, clock cleared`, r.action === "none" && r.silentSince === null, JSON.stringify(r));
	}
	check("A2: a maintenance lock -> refuse-maintenance", h(silent(), st0({ silentSince: ago(60) }), { kind: "maintenance" }).action === "refuse-maintenance");
	check("A2: a job lock (no kind) does not stop A2", h(silent(), st0({ silentSince: ago(60) }), {}).action === "nmi");
	check("A2: last reset 23 h ago -> breaker", h(silent(), st0({ silentSince: ago(60), lastResetAt: ago(23 * 60) })).action === "breaker");
	check("A2: last reset 25 h ago -> nmi", h(silent(), st0({ silentSince: ago(60), lastResetAt: ago(25 * 60) })).action === "nmi");
	check("A2: breaker already tripped -> none", h(silent(), st0({ silentSince: ago(60), breaker: true })).action === "none");
	const nmi5 = h(silent(), st0({ silentSince: ago(30), a2: { phase: "nmi-sent", at: ago(5), running: [] } }));
	check("A2: nmi-sent 5 min ago and still silent -> force", nmi5.action === "force", JSON.stringify(nmi5));
	check("A2: nmi-sent 4 min ago -> none (still waiting)", h(silent(), st0({ silentSince: ago(30), a2: { phase: "nmi-sent", at: ago(4), running: [] } })).action === "none");
	check("A2: nmi-sent and the host answers again -> none, clock cleared", (() => { const r = h(silent({ dom0: true }), st0({ silentSince: ago(30), a2: { phase: "nmi-sent", at: ago(6), running: [] } })); return r.action === "none" && r.silentSince === null; })());
	check("A2: nmi-sent but the router fell silent -> none", h(silent({ router: false }), st0({ silentSince: ago(30), a2: { phase: "nmi-sent", at: ago(6), running: [] } })).action === "none");
	check("A2: no new nmi while a reset is in progress (phase forced)", h(silent(), st0({ silentSince: ago(60), a2: { phase: "forced", at: ago(1), running: [] } })).action === "none");
	// review round: a stale nmi-sent must not allow an instant force; unparseable timestamps fail safe; maintenance clears the clock
	const stale = h(silent(), st0({ silentSince: ago(1), a2: { phase: "nmi-sent", at: ago(60), running: [] }, lastResetAt: ago(60) }));
	check("A2: answered after the NMI, silent again an hour later (clock restarted after a2.at) -> clock, never an instant force", stale.action === "clock", JSON.stringify(stale));
	const stale2 = h(silent(), st0({ silentSince: ago(20), a2: { phase: "nmi-sent", at: ago(300), running: [] }, lastResetAt: ago(300) }));
	check("A2: the same, silent 15+ min -> breaker (a hang again within 24 h), not force", stale2.action === "breaker", JSON.stringify(stale2));
	check("A2: nmi-sent with no clock at all -> clock (the clock starts now), not force", h(silent(), st0({ silentSince: null, a2: { phase: "nmi-sent", at: ago(30), running: [] } })).action === "clock");
	check("A2: nmi-sent with an unparseable at -> none, never force", h(silent(), st0({ silentSince: ago(60), a2: { phase: "nmi-sent", at: "", running: [] } })).action === "none");
	check("A2: an unparseable lastResetAt counts as a recent reset -> breaker, never nmi", h(silent(), st0({ silentSince: ago(60), lastResetAt: "garbage" })).action === "breaker");
	const mt = h(silent(), st0({ silentSince: ago(60) }), { kind: "maintenance" });
	check("A2: a maintenance lock clears the silence clock (a fresh 15 min after the lock ends)", mt.silentSince === null && mt.action === "refuse-maintenance", JSON.stringify(mt));
	const mt2 = h(silent(), st0({ silentSince: ago(5) }), { kind: "maintenance" });
	check("A2: a maintenance lock before 15 min: no action, clock cleared", mt2.action === "none" && mt2.silentSince === null, JSON.stringify(mt2));
	const after = h(silent(), st0({ silentSince: mt.silentSince }));
	check("A2: the first tick after the lock ends starts a new clock", after.action === "clock" && after.silentSince === new Date(NOW).toISOString(), JSON.stringify(after));

	await hardwareLoopSelftest(check);
}

// ---------------------------------------------------------------------------------------------------
// The loop (hardware.ts, phase 12 task 5): fake dependencies, a temporary state directory and an injected clock. No
// host, no iLO, no XO, no Keychain: every action is a recorded call. Each environment `e` holds the documents the fake
// iLO serves, the probes, the VM list and the call records; `mk(e)` builds a monitor on e.dir (a second call on the
// same directory is "the broker restarted").
// ---------------------------------------------------------------------------------------------------
type Check = (name: string, ok: boolean, detail?: string) => void;
async function hardwareLoopSelftest(check: Check) {
	const T0 = Date.parse("2026-12-08T18:00:00Z");
	const XO = "192.0.2.8";
	const dirs: string[] = [];
	type Vm = { uuid: string; name: string; ip: string | null; running: boolean; tags: string[] };
	type Env = ReturnType<typeof newEnv>;
	const newEnv = (o: { overheat?: "observe" | "act"; hung?: "observe" | "act" } = {}) => {
		const dir = mkdtempSync(join(tmpdir(), "p12-t5-hw-"));
		dirs.push(dir);
		writeFileSync(join(dir, "hardware.json"), JSON.stringify({ ...DEFAULT_HW_CONFIG, overheat: o.overheat ?? "observe", hung: o.hung ?? "observe" }));
		return {
			dir, t: T0,
			thermal: json("thermal-normal.json"), system: json("system-on.json"), power: json("power.json"),
			dom0: text("dom0-ok.txt"), dom0Fail: false, dom0Calls: 0,
			iloFail: null as IloError | null,
			probes: { dom0: true, xapi: true, xo: true, keep: true, router: true, ilo: true },
			vms: [
				{ uuid: "u-lab", name: "lab-a", ip: "192.0.2.21", running: true, tags: [] },
				{ uuid: "u-sbx", name: "sbx-a", ip: "192.0.2.22", running: true, tags: ["sandbox"] },
				{ uuid: "u-built", name: "built-a", ip: "192.0.2.23", running: true, tags: ["agent-built"] },
				{ uuid: "u-xo", name: "orch", ip: XO, running: true, tags: [] },
				{ uuid: "u-keep", name: "keep-a", ip: "192.0.2.24", running: true, tags: [] },
			] as Vm[],
			keep: ["keep-a"],
			resets: [] as { type: string; disk: any }[], resetOk: true,
			shutdowns: [] as string[], starts: [] as string[], autopilotOff: 0, changes: [] as string[], health: 0, healthPass: true,
			pushes: [] as { prio: number; title: string; text: string; unlimited: boolean }[], logs: [] as string[], notes: [] as string[],
			// apEnabled: the autopilot's switch as the fake keeps it (autopilotOff clears it, autopilotOn sets it); apOn counts the switch-ons.
			apEnabled: true as boolean | null, apOn: 0, apTouched: false, xoUuid: "u-xo" as string | null, vmsFail: false,
			lockVal: null as { kind?: string; holder?: string; unreadable?: boolean } | null, lockThrows: false, imlTail: [] as LogEntry[],
			refuse: [] as string[], hangUp: [] as string[],
			// Roadmap 2.3: the incident reports gate as the broker would answer it (true: the agent is alive with reports on; "throw": a broken dependency).
			gate: false as boolean | "throw" | ((now: number) => boolean),
			/** called inside the fake VM read, i.e. in the middle of a tick (the clock can move there) */
			onVms: undefined as undefined | (() => void),
			// Wave 1.1: the BIOS settings document (undefined: the fake iLO answers 404) and a recording history store.
			bios: undefined as unknown, biosReads: 0,
			metrics: undefined as undefined | { samples: { series: string; at: number; value: number }[]; marks: { at: number; kind: string; label: string }[]; throws: boolean;
				/** the fake history for the trend rules: raw points by series, the queries asked, and the store's health */
				hist?: Record<string, [number, number | null][]>; queries?: any[]; healthy?: boolean },
		};
	};
	const stateOf = (dir: string) => { try { return JSON.parse(readFileSync(join(dir, "hardware-state.json"), "utf8")); } catch { return null; } };
	const mk = (e: Env) => {
		const d: HardwareDeps = {
			stateDir: e.dir, xoVmUuid: e.xoUuid, now: () => e.t,
			ilo: {
				get: async (rel: string) => {
					if (e.iloFail) throw e.iloFail;
					if (rel.startsWith("Chassis/1/Thermal")) return structuredClone(e.thermal);
					if (rel.startsWith("Systems/1/Bios")) { e.biosReads++; if (e.bios === undefined) throw new IloError("http", "the iLO answered HTTP 404 for Systems/1/Bios/"); return structuredClone(e.bios); }
					if (rel.startsWith("Systems/1")) return structuredClone(e.system);
					if (rel.startsWith("Chassis/1/Power")) return structuredClone(e.power);
					throw new IloError("http", `no fixture for ${rel}`);
				},
				getLogTail: async (kind: "IML" | "IEL") => { if (e.iloFail) throw e.iloFail; return kind === "IML" ? e.imlTail.map((x) => ({ ...x })) : []; },
				// The fake reset reads the state file at the moment of the call: what a broker restarted right now would see.
				reset: async (type: "Nmi" | "ForceRestart" | "PushPowerButton") => { e.resets.push({ type, disk: stateOf(e.dir) }); return { ok: e.resetOk, detail: `${type} ${e.resetOk ? "accepted" : "refused"}` }; },
			} as any,
			dom0Read: async () => { if ((e as any).slowDom0) return (e as any).slowDom0(); e.dom0Calls++; if (e.dom0Fail) throw new Error("ssh: timed out"); return e.dom0; },
			probes: async () => ({ ...e.probes }),
			vms: async () => { e.onVms?.(); if (e.vmsFail) throw new Error("XO VM list: no answer"); return e.vms.map((v) => ({ ...v })); },
			keepNames: () => e.keep,
			shutdown: async (uuid: string) => {
				e.shutdowns.push(uuid);
				// refuse: XO reports the clean shutdown failed; hangUp: the deps' own time limit fired (withinMs rejects).
				if (e.refuse.includes(uuid)) return false;
				if (e.hangUp.includes(uuid)) throw new Error("XO clean_shutdown: no answer within 120 s");
				const v = e.vms.find((x) => x.uuid === uuid); if (v) v.running = false; return true; },
			startVm: async (uuid: string) => { e.starts.push(uuid); const v = e.vms.find((x) => x.uuid === uuid); if (v) v.running = true; return true; },
			autopilotOff: async () => { e.autopilotOff++; e.apEnabled = false; },
			autopilotEnabled: () => e.apEnabled,
			// apTouched: someone else changed the switch meanwhile (the broker's autopilotOn then switches nothing on and says false).
			autopilotOn: async () => { if (e.apTouched) return false; e.apOn++; e.apEnabled = true; return true; },
			health: async () => { e.health++; return { pass: e.healthPass, line: e.healthPass ? "11 PASS" : "FAIL dom0 storage" }; },
			lock: () => { if (e.lockThrows) throw new Error("lock unreadable"); return e.lockVal; },
			push: async (prio, title, t, o) => { e.pushes.push({ prio, title, text: t, unlimited: o?.unlimited === true }); },
			logmd: async (t: string) => { e.logs.push(t); },
			changesmd: async (what: string) => { e.changes.push(what); },
			notify: async (_title: string, t: string) => { e.notes.push(t); },
			...((e as any).gateStatus ? { reportsGateStatus: (now: number) => (e as any).gateStatus(now) } : {}),
			reportsGateActive: (now: number) => { if (typeof e.gate === "function") return e.gate(now); if (e.gate === "throw") throw new Error("gate unreadable"); return e.gate === true; },
			...(e.metrics ? { metrics: {
				add: (xs: { series: string; at: number; value: number }[]) => { if (e.metrics!.throws) throw new Error("store on fire"); e.metrics!.samples.push(...xs); },
				mark: (m: { at: number; kind: string; label: string }) => { if ((e as any).markHook) return (e as any).markHook(m); if (e.metrics!.throws) throw new Error("store on fire"); e.metrics!.marks.push(m); },
				query: (q: any) => { (e.metrics!.queries ??= []).push(q); return { series: Object.entries(e.metrics!.hist ?? {}).filter(([n]) => q.series.includes(n)).map(([name, points]) => ({ name, step: "raw" as const, points })), markers: [] }; },
				ok: () => e.metrics!.healthy !== false,
			} } : {}),
		};
		return createHardware(d);
	};
	/** n ticks 30 s apart (the clock moves first), each followed by settle() so background work finishes. */
	const step = async (e: Env, h: ReturnType<typeof createHardware>, n = 1) => { for (let i = 0; i < n; i++) { e.t += 30_000; await h.tick(); await h.settle(); } };
	const setSlot = (e: Env, c: number) => { for (const s of e.thermal.Temperatures) if (String(s.Name).endsWith("PCI 4")) s.CurrentReading = c; };
	const silentHost = (e: Env) => { e.probes = { dom0: false, xapi: false, xo: false, keep: false, router: true, ilo: true }; };
	const ctrlTemp = (c: number) => text("dom0-ok.txt").replace(/Controller Temperature \(C\): \d+/, `Controller Temperature (C): ${c}`);

	try {
		// ---- Roadmap 2.1: hostReachable (the host_maintenance gates' "host reachable", ruling 14), read-only ----
		{
			const e = newEnv(); const h = mk(e);
			const none = h.hostReachable();
			await step(e, h);
			const on = h.hostReachable();
			e.probes = { ...e.probes, dom0: false }; await step(e, h);
			const xapiOnly = h.hostReachable();
			silentHost(e); await step(e, h);
			const silent = h.hostReachable();
			e.probes = { dom0: true, xapi: true, xo: true, keep: true, router: true, ilo: true };
			e.system = { ...e.system, PowerState: "Off" }; await step(e, h);
			const off = h.hostReachable();
			e.t += 2 * 60_000 + 1;
			const old = h.hostReachable();
			const e2 = newEnv(); const h2 = mk(e2); await step(e2, h2);
			Object.defineProperty(e2, "probes", { get() { throw new Error("probes: no answer"); } }); // that tick's probes call rejects
			const before = h2.hostReachable().reachable; await step(e2, h2);
			const failed = h2.hostReachable();
			check("hostReachable: fresh On + dom0 → true; fresh Off → false; no tick or older than 2 min → null",
				none.reachable === null && none.at === null && on.reachable === true && on.at === new Date(T0 + 30_000).toISOString()
				&& xapiOnly.reachable === true && silent.reachable === false && off.reachable === false && old.reachable === null && old.at !== null
				&& before === true && failed.reachable === null && failed.at === null,
				JSON.stringify({ none, on, xapiOnly, silent, off, old, before, failed }));
		}
		// ---- A1 in act: a hot controller on two readings -> shutdown in order, XO left running ----
		{
			const e = newEnv({ overheat: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h);
			check("loop: normal readings take a baseline (Fan 2 missing, controller slot 4) and act on nothing",
				JSON.stringify((h.status() as any).baseline?.fansMissing) === '["Fan 2"]' && (h.status() as any).baseline?.ctrlSlot === 4 && e.shutdowns.length === 0, JSON.stringify((h.status() as any).baseline));
			setSlot(e, 81); await step(e, h);
			check("loop: controller 81 C on ONE reading does not shut anything down", e.shutdowns.length === 0);
			setSlot(e, 82); await step(e, h);
			const order = e.shutdowns.join(",");
			check("loop A1: 81 then 82 C in act shuts the guests down: sandboxes first, then agent-built, then the rest", order.startsWith("u-sbx,u-built,") && e.shutdowns.length === 4, order);
			check("loop A1: the VM whose address is the XO VM's is never shut down", !e.shutdowns.includes("u-xo"), order);
			check("loop A1: the autopilot is switched off once, and one CHANGES.md row is written", e.autopilotOff === 1 && e.changes.length === 1, `${e.autopilotOff} / ${e.changes.length}`);
			check("loop A1: an emergency push (priority 2) without VM names or addresses", e.pushes.some((p) => p.prio === 2) && !e.pushes.some((p) => /lab-a|sbx-a|192\.0\.2\./.test(p.text)), JSON.stringify(e.pushes));
			check("loop A1: a1 is recorded with phase down and the stopped VMs", (h.status() as any).a1?.phase === "down" && (h.status() as any).a1?.stopped.length === 4, JSON.stringify((h.status() as any).a1));
			await step(e, h, 3);
			check("loop A1: still hot with the guests down (82 % of the slot limit): no second shutdown run, no second CHANGES row", e.shutdowns.length === 4 && e.autopilotOff === 1 && e.changes.length === 1 && e.resets.length === 0);
			// A1b: 96 C on the slot sensor (96 % of its 100 C limit) on two readings with the guests down -> power button, once.
			setSlot(e, 96); await step(e, h);
			check("loop A1b: 96 % on ONE reading does not press the power button", e.resets.length === 0);
			await step(e, h);
			check("loop A1b: 96 % on two readings with the guests down presses PushPowerButton once, phase powerbutton on disk BEFORE the call",
				e.resets.length === 1 && e.resets[0].type === "PushPowerButton" && e.resets[0].disk?.st?.a1?.phase === "powerbutton", JSON.stringify(e.resets));
			await step(e, h, 4);
			check("loop A1b: never pressed a second time (the button toggles)", e.resets.length === 1);
		}
		// ---- A1b refuses when this tick's System read does not say On ----
		{
			const e = newEnv({ overheat: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h);
			setSlot(e, 85); await step(e, h, 2);
			e.system = { ...e.system, PowerState: "Off" };
			setSlot(e, 97); await step(e, h, 3);
			check("loop A1b: with the System read not saying On the power button is never pressed", e.resets.length === 0 && e.shutdowns.length === 4, JSON.stringify(e.resets));
		}
		// ---- A1 in observe: one would-act record and one priority-0 push per episode, no action ----
		{
			const e = newEnv({ overheat: "observe" }); const h = mk(e);
			await h.slowTick(); await step(e, h);
			setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 4);
			const s: any = h.status();
			check("loop observe A1: no shutdown, no autopilot change, no CHANGES row", e.shutdowns.length === 0 && e.autopilotOff === 0 && e.changes.length === 0);
			check("loop observe A1: exactly one wouldAct record (scope overheat) over several hot ticks", s.wouldAct.filter((w: any) => w.scope === "overheat").length === 1, JSON.stringify(s.wouldAct));
			check("loop observe A1: exactly one priority-0 WOULD push", e.pushes.filter((p) => p.prio === 0).length === 1 && /WOULD/i.test(e.pushes.find((p) => p.prio === 0)?.text ?? ""), JSON.stringify(e.pushes));
			check("loop observe: observedTicks counts per scope", s.scopes.overheat.mode === "observe" && s.scopes.overheat.observedTicks >= 5 && s.scopes.hung.observedTicks >= 5, JSON.stringify(s.scopes));
			check("loop observe: a1 stays null", s.a1 === null);
		}
		// ---- XO is identified by its uuid only: a VM with no address, or one carrying XO's address, is an ordinary guest ----
		{
			const e = newEnv({ overheat: "act" });
			e.vms = e.vms.filter((v) => v.uuid !== "u-xo").concat([{ uuid: "u-xo", name: "orch", ip: null, running: true, tags: [] }, { uuid: "u-noip", name: "noaddr", ip: null, running: true, tags: [] }]);
			const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			check("loop A1: XO (by uuid, reporting no address) is not shut down; a running guest without an address IS", !e.shutdowns.includes("u-xo") && e.shutdowns.includes("u-noip") && e.shutdowns.length === 5, JSON.stringify(e.shutdowns));
		}
		// ---- ctrl_last on a healthy host: the ticks between fresh dom0 reads carry no temperature, the display still has one ----
		{
			const e = newEnv({ overheat: "observe" }); e.dom0 = ctrlTemp(46); const h = mk(e);
			await h.slowTick(); await step(e, h); await step(e, h);
			const cs: any = h.status();
			check("loop: a cool controller between fresh reads: readings.ctrl.tempC is null, ctrl_last shows 46 C with its time",
				cs.readings?.ctrl?.status === "OK" && cs.readings.ctrl.tempC === null && cs.ctrl_last?.tempC === 46 && cs.ctrl_last.at === new Date(Date.parse(cs.last_slow)).toISOString(),
				JSON.stringify({ last: cs.ctrl_last, ctrl: cs.readings?.ctrl?.tempC, slow: cs.last_slow }));
		}
		// ---- a replayed ssacli sample is not a second reading ----
		{
			const e = newEnv({ overheat: "act" }); e.dom0 = ctrlTemp(85); const h = mk(e);
			await h.slowTick();
			e.dom0Fail = true; // every later dom0 read fails: the one 85 C sample must count once only
			await step(e, h, 4);
			check("loop: one ssacli sample at 85 C (dom0 unreadable afterwards) never becomes critical: no shutdown", e.shutdowns.length === 0 && !(h.status() as any).findings.some((f: any) => f.level === "critical"), JSON.stringify((h.status() as any).findings));
			check("loop: the failed dom0 read is listed as stale", (h.status() as any).stale.includes("dom0"), JSON.stringify((h.status() as any).stale));
			// The display keeps the last real sample (with its time) while the rules see none: ctrl_last is for people only.
			const cs: any = h.status();
			check("loop: ctrl_last keeps the last real ssacli sample (85 C, with its time) while readings.ctrl carries no temperature",
				cs.ctrl_last?.tempC === 85 && typeof cs.ctrl_last?.at === "string" && !Number.isNaN(Date.parse(cs.ctrl_last.at)) && (cs.readings?.ctrl?.tempC ?? null) === null, JSON.stringify({ last: cs.ctrl_last, ctrl: cs.readings?.ctrl }));
		}
		{
			// The re-read is still running at the next ticks (a slow ssh): the old sample must not be counted again meanwhile.
			const e = newEnv({ overheat: "act" }); e.dom0 = ctrlTemp(85); const h = mk(e);
			await h.slowTick();
			// From now on every dom0 read waits for release() (the fake's dom0Read uses e.slowDom0 when it is set).
			let release = () => {};
			const slowRead = new Promise<void>((res) => { release = res; });
			let calls = 0;
			(e as any).slowDom0 = async () => { calls++; await slowRead; return e.dom0; };
			// tick() without settle(): settle would wait for the held read.
			for (let i = 0; i < 4; i++) { e.t += 30_000; await h.tick(); }
			const s: any = h.status();
			check("loop: a re-read still running at the next ticks does not let the old 85 C sample count again (no critical, no A1)",
				s.a1 === null && !s.findings.some((f: any) => f.level === "critical") && calls >= 1, JSON.stringify({ a1: s.a1, calls, f: s.findings.map((f: any) => `${f.key}:${f.level}`) }));
			release(); await h.settle();
		}
		{
			const e = newEnv({ overheat: "act" }); e.dom0 = ctrlTemp(85); const h = mk(e);
			await h.slowTick(); await step(e, h, 2);
			check("loop: ssacli at 85 C on two REAL reads 30 s apart (re-read while hot) is critical and shuts down", e.dom0Calls >= 2 && e.shutdowns.length === 4, `${e.dom0Calls} reads, ${e.shutdowns.length} shut`);
		}
		// ---- a gap between readings: a persisted count is not "consecutive" ----
		{
			const e = newEnv({ overheat: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h);
			e.t += 5 * 60_000; // the broker was down 5 minutes
			const h2 = mk(e); await h2.slowTick(); await step(e, h2);
			check("loop: after a 5-minute gap a persisted hot count does not combine with a new reading (no shutdown)", e.shutdowns.length === 0, `${e.shutdowns.length}`);
		}
		// ---- A2 in act: 15 min silent -> NMI (state on disk first), restart resumes, 5 min later ForceRestart ----
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h);
			silentHost(e);
			await step(e, h, 29);
			check("loop A2: 14.5 min silent -> no reset yet", e.resets.length === 0);
			await step(e, h, 2);
			check("loop A2: 15 min silent in act -> one NMI", e.resets.length === 1 && e.resets[0].type === "Nmi", JSON.stringify(e.resets.map((r) => r.type)));
			const disk = e.resets[0]?.disk;
			check("loop A2: lastResetAt and a2.phase nmi-sent are on disk BEFORE the NMI call", !!disk?.st?.lastResetAt && disk?.st?.a2?.phase === "nmi-sent", JSON.stringify(disk?.st));
			check("loop A2: a2 records the VMs running at the last good read", JSON.stringify([...(disk?.st?.a2?.running ?? [])].sort()) === JSON.stringify(["u-built", "u-keep", "u-lab", "u-sbx", "u-xo"]), JSON.stringify(disk?.st?.a2));
			check("loop A2: an emergency push and a CHANGES row for the NMI", e.pushes.some((p) => p.prio === 2 && /NMI/.test(p.text)) && e.changes.length === 1, JSON.stringify(e.pushes));
			// the broker restarts
			const h2 = mk(e); await step(e, h2);
			check("loop A2: a restarted monitor after nmi-sent sends no second NMI", e.resets.length === 1);
			await step(e, h2, 9);
			check("loop A2: still silent 5 min after the NMI -> ForceRestart once, phase forced on disk before the call",
				e.resets.length === 2 && e.resets[1].type === "ForceRestart" && e.resets[1].disk?.st?.a2?.phase === "forced", JSON.stringify(e.resets.map((r) => [r.type, r.disk?.st?.a2?.phase])));
			await step(e, h2, 2);
			check("loop A2: no further reset while it boots", e.resets.length === 2);
			// it comes back, but host-health fails
			e.probes = { dom0: true, xapi: true, xo: true, keep: false, router: true, ilo: true }; e.healthPass = false;
			await step(e, h2, 2);
			const s: any = h2.status();
			check("loop A2: health fails after the restart -> breaker on, phase failed, priority-2 push, hung scope back to observe",
				e.health >= 1 && s.breaker === true && s.a2?.phase === "failed" && e.pushes.some((p) => p.prio === 2 && /health/i.test(p.text)) && s.scopes.hung.mode === "observe", JSON.stringify({ b: s.breaker, a2: s.a2, mode: s.scopes.hung.mode }));
			check("loop A2: nothing was started after a failed health check", e.starts.length === 0);
		}
		// ---- A2 recovery that passes: staged starts, keep-running first ----
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h);
			silentHost(e); await step(e, h, 31 + 10);
			check("loop A2 (pass): NMI then ForceRestart", e.resets.map((r) => r.type).join() === "Nmi,ForceRestart", e.resets.map((r) => r.type).join());
			for (const v of e.vms) v.running = v.uuid === "u-xo"; // after the restart only XO came back by itself
			e.probes = { dom0: true, xapi: true, xo: true, keep: false, router: true, ilo: true };
			await step(e, h, 12);
			const s: any = h.status();
			check("loop A2 (pass): health passes -> the recorded VMs are started one at a time, keep-running first, XO not started again",
				e.starts[0] === "u-keep" && e.starts.length === 4 && !e.starts.includes("u-xo") && s.a2?.phase === "done", JSON.stringify({ starts: e.starts, a2: s.a2 }));
		}
		// ---- roadmap 2.7 final review I5 / M1 (Ruling O): a restore-test copy is never recorded or started by A2 ----
		{
			const e = newEnv({ hung: "act" });
			e.vms.push({ uuid: "u-copy", name: "[restore test] keep-a (20261213T110000Z)", ip: null, running: true, tags: ["restore-test", "no-auto-patch", "maintenance"] } as Vm);
			const h = mk(e);
			await h.slowTick(); await step(e, h);
			silentHost(e); await step(e, h, 31 + 10);
			const disk = e.resets[0]?.disk;
			check("loop A2 (restore copy): the running copy is not in the NMI's record", !!disk && !(disk?.st?.a2?.running ?? []).includes("u-copy") && (disk?.st?.a2?.running ?? []).includes("u-keep"), JSON.stringify(disk?.st?.a2));
			for (const v of e.vms) v.running = v.uuid === "u-xo";
			e.probes = { dom0: true, xapi: true, xo: true, keep: false, router: true, ilo: true };
			await step(e, h, 12);
			check("loop A2 (restore copy): the staged starts never start the copy", e.starts.length === 4 && !e.starts.includes("u-copy"), JSON.stringify(e.starts));
		}
		// ---- re-review N1: a REAL guest that carries the tag (no "[restore test] " prefix) is still recorded and started by A2 ----
		{
			const e = newEnv({ hung: "act" });
			e.vms.push({ uuid: "u-tagged", name: "real-b", ip: "192.0.2.25", running: true, tags: ["restore-test"] } as Vm);
			const h = mk(e);
			await h.slowTick(); await step(e, h);
			silentHost(e); await step(e, h, 31 + 10);
			check("loop A2 (N1): a tagged VM without the copy prefix is recorded as a guest", (e.resets[0]?.disk?.st?.a2?.running ?? []).includes("u-tagged"), JSON.stringify(e.resets[0]?.disk?.st?.a2));
			for (const v of e.vms) v.running = v.uuid === "u-xo";
			e.probes = { dom0: true, xapi: true, xo: true, keep: false, router: true, ilo: true };
			await step(e, h, 14);
			check("loop A2 (N1): and it is started again", e.starts.includes("u-tagged"), JSON.stringify(e.starts));
		}
		// ---- A2 in observe ----
		{
			const e = newEnv({ hung: "observe" }); const h = mk(e);
			await h.slowTick(); await step(e, h); silentHost(e); await step(e, h, 40);
			const s: any = h.status();
			check("loop observe A2: 20 min silent -> no reset, lastResetAt stays null, one wouldAct and one priority-0 push",
				e.resets.length === 0 && s.lastResetAt === null && s.a2 === null && s.wouldAct.filter((w: any) => w.scope === "hung").length === 1 && e.pushes.filter((p) => p.prio === 0).length === 1, JSON.stringify({ w: s.wouldAct, p: e.pushes }));
		}
		// ---- the iLO times out: stale, never an action ----
		{
			const e = newEnv({ hung: "act", overheat: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h);
			e.iloFail = new IloError("timeout", "the iLO did not answer within 20 s"); silentHost(e);
			await step(e, h, 40);
			const s: any = h.status();
			check("loop: iLO get throwing timeout -> status().stale lists it, a cannot-read finding, no reset, no shutdown",
				s.stale.includes("ilo") && s.findings.some((f: any) => f.key === "stale:ilo" && f.level === "alert") && e.resets.length === 0 && e.shutdowns.length === 0, JSON.stringify({ stale: s.stale, f: s.findings.map((f: any) => f.key) }));
		}
		// ---- a gap in the silence clock: a restart 10 min later starts the clock again ----
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h); silentHost(e); await step(e, h, 10);
			e.t += 10 * 60_000;
			const h2 = mk(e); await step(e, h2, 4);
			check("loop A2: after a 10-minute gap the silence clock starts again (no NMI at 15 min from the first silent tick)", e.resets.length === 0);
		}
		// ---- the state file is unreadable at start: breaker on, nothing reset, owner told ----
		{
			const e = newEnv({ hung: "act" });
			writeFileSync(join(e.dir, "hardware-state.json"), "{ half a file");
			const h = mk(e); await h.settle();
			await h.slowTick(); await step(e, h); silentHost(e); await step(e, h, 40);
			const s: any = h.status();
			check("loop: an unreadable state file -> breaker on, no reset however long the host is silent, the owner is told",
				s.breaker === true && e.resets.length === 0 && (e.notes.length + e.logs.filter((l) => /unreadable/i.test(l)).length) >= 1 && existsSync(join(e.dir, "hardware-state.json")), JSON.stringify({ b: s.breaker, n: e.notes, r: e.resets.length }));
		}
		// ---- a state write that fails before an action: no action ----
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h); silentHost(e); await step(e, h, 29);
			chmodSync(e.dir, 0o500); // the next save (before the NMI) cannot create its temporary file
			try { await step(e, h, 3); } finally { chmodSync(e.dir, 0o700); }
			check("loop A2: the state cannot be saved before the NMI -> the NMI is not sent", e.resets.length === 0, JSON.stringify(e.resets.map((r) => r.type)));
		}
		// ---- the breaker blocks a pending ForceRestart: one priority-2 push ----
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h); silentHost(e); await step(e, h, 31);
			const st = stateOf(e.dir); st.st.breaker = true; writeFileSync(join(e.dir, "hardware-state.json"), JSON.stringify(st));
			const h2 = mk(e); await step(e, h2, 14);
			check("loop A2: breaker on while nmi-sent -> no ForceRestart, and exactly one priority-2 'forced restart skipped: breaker' push",
				e.resets.length === 1 && e.pushes.filter((p) => p.prio === 2 && /skipped/i.test(p.text)).length === 1, JSON.stringify({ r: e.resets.map((r) => r.type), p: e.pushes.map((p) => p.text) }));
		}
		// ---- hardware-reset.json (hardware-ctl.sh reset): the loop clears the breaker; a1 / a2 close only on request ----
		{
			const seed = (e: Env, extra: any = {}) => {
				const h0 = mk(e); void h0; // a first start writes nothing; the state is seeded by hand below
				writeFileSync(join(e.dir, "hardware-state.json"), JSON.stringify({ v: 1, st: { silentSince: null, a1: { at: "2026-12-08T17:00:00.000Z", stopped: ["u-lab"], phase: "down" }, a2: { phase: "failed", at: "2026-12-08T17:00:00.000Z", running: [] }, lastResetAt: null, breaker: true, observedTicks: { overheat: 0, hung: 0 }, wouldAct: [] }, ...extra }));
			};
			const resetFile = (e: Env) => join(e.dir, "hardware-reset.json");
			// breaker only: a1 and a2 stay as they were
			{
				const e = newEnv(); seed(e); writeFileSync(resetFile(e), JSON.stringify({ actor: "owner" }));
				const h = mk(e); await step(e, h);
				const st = stateOf(e.dir), s: any = h.status();
				check("loop reset: the breaker is cleared, a1 stays open and a2 stays recorded when the file does not ask to close them",
					st.st.breaker === false && s.breaker === false && st.a1Closed === false && st.st.a1 !== null && st.st.a2?.phase === "failed", JSON.stringify({ b: st.st.breaker, c: st.a1Closed, a2: st.st.a2 }));
				check("loop reset: the request file is deleted and a LOG line names the actor", !existsSync(resetFile(e)) && e.logs.some((l) => /reset by owner/.test(l) && /breaker cleared/.test(l)), JSON.stringify(e.logs));
				// Phase 13 (host_firmware refuses while either is open): an a1 not closed is open; an a2 in phase "failed" stays open.
				const o = h.openEpisodes();
				check("openEpisodes (phase 13): a1 not closed and a2 in phase failed both read open", o.a1_open === true && o.a2_open === true, JSON.stringify(o));
				const so: any = h.status();
				check("2.3 (ruling P): status() shows a1_open and a2_open true while open (a1 not closed, a2 failed)", so.a1_open === true && so.a2_open === true, JSON.stringify({ a1_open: so.a1_open, a2_open: so.a2_open }));
			}
			// a1 and a2 closed on request
			{
				const e = newEnv(); seed(e); writeFileSync(resetFile(e), JSON.stringify({ actor: "owner", a1: "close", a2: "close" }));
				const h = mk(e); await step(e, h);
				const st = stateOf(e.dir);
				check("loop reset: {a1:close, a2:close} closes the overheat episode (record kept) and the finished a2", st.st.breaker === false && st.a1Closed === true && st.st.a1 !== null && st.st.a2 === null, JSON.stringify({ c: st.a1Closed, a1: st.st.a1, a2: st.st.a2 }));
				const o = h.openEpisodes();
				check("openEpisodes (phase 13): a closed a1 whose record is still present reads closed (status().a1 is not null), and a closed a2 reads closed",
					o.a1_open === false && o.a2_open === false && (h.status() as any).a1 !== null, JSON.stringify(o));
				// Roadmap 2.3, ruling P: GET /v1/hardware (status()) carries the same open-episode signal, so the agent's incident
				// reports close an A1/A2 report only when the record is closed (a closed a1 keeps its record in status().a1).
				const so: any = h.status();
				check("2.3 (ruling P): status() shows a1_open and a2_open false once both are closed (the a1 record is kept)",
					so.a1_open === false && so.a2_open === false && so.a1 !== null, JSON.stringify({ a1_open: so.a1_open, a2_open: so.a2_open }));
			}
			// openEpisodes: an a2 in phase "done" reads closed, as rebaseBlock judges it
			{
				const e = newEnv(); seed(e); const st0 = stateOf(e.dir); st0.st.a2.phase = "done"; writeFileSync(join(e.dir, "hardware-state.json"), JSON.stringify(st0));
				const h = mk(e); await step(e, h);
				const o = h.openEpisodes(), a2 = stateOf(e.dir).st.a2;
				check("openEpisodes (phase 13): an a2 in phase done reads closed", o.a2_open === false && (a2 === null || a2.phase === "done"), JSON.stringify({ o, a2 }));
			}
			// a2 still under way is never closed
			{
				const e = newEnv(); seed(e); const st0 = stateOf(e.dir); st0.st.a2.phase = "nmi-sent"; st0.st.a2.at = new Date(T0).toISOString(); silentHost(e); writeFileSync(join(e.dir, "hardware-state.json"), JSON.stringify(st0));
				writeFileSync(resetFile(e), JSON.stringify({ actor: "owner", a2: "close" }));
				const h = mk(e); await step(e, h);
				check("loop reset: an a2 that is not finished (nmi-sent) is not closed", stateOf(e.dir).st.a2?.phase === "nmi-sent" && stateOf(e.dir).st.breaker === false, JSON.stringify(stateOf(e.dir).st.a2)); // host silent and the NMI fresh: the recovery step leaves it, and the reset must too
			}
			// unreadable file: deleted, nothing cleared
			{
				const e = newEnv(); seed(e); writeFileSync(resetFile(e), "{ not json");
				const h = mk(e); await step(e, h);
				const st = stateOf(e.dir);
				check("loop reset: an unreadable request file is deleted, logged, and clears nothing (breaker still on, a1 open)",
					!existsSync(resetFile(e)) && st.st.breaker === true && st.a1Closed === false && e.logs.some((l) => /hardware-reset\.json could not be read/.test(l)), JSON.stringify({ b: st.st.breaker, l: e.logs }));
			}
		}
		// ---- hardware-rebaseline.json (hardware-ctl.sh rebaseline): the next good reading becomes the new baseline, monotonically ----
		{
			const rbFile = (e: Env) => join(e.dir, "hardware-rebaseline.json");
			const req = (e: Env, parts: string[], at = "2026-12-08T18:00:00Z") => writeFileSync(rbFile(e), JSON.stringify({ parts, actor: "owner", at }));
			const keys = (h: ReturnType<typeof createHardware>) => ((h.status() as any).findings as Finding[]).map((f) => f.key);
			const base0 = (h: ReturnType<typeof createHardware>): any => JSON.parse(JSON.stringify((h.status() as any).baseline));
			const addFans = (e: Env) => { for (const n of ["Fan 4", "Fan 5"]) e.thermal.Fans.push({ ...structuredClone(e.thermal.Fans[0]), FanName: n }); };
			const fan = (e: Env, name: string, pct: number | null, health = "OK") => { const f = e.thermal.Fans.find((x: any) => x.FanName === name); f.CurrentReading = pct; f.Status.Health = health; };
			// A monitor with its first baseline taken (Fan 2 missing, health Warning), then the new fan fitted and the health back to OK.
			const fitted = async () => {
				const e = newEnv(); const h = mk(e);
				await h.slowTick(); await step(e, h);
				const b0 = base0(h);
				fan(e, "Fan 2", 40); e.system.Status.Health = "OK";
				await step(e, h);
				return { e, h, b0 };
			};
			{
				const { e, h, b0 } = await fitted();
				check("loop rebaseline: before the request the old baseline stands (Fan 2 missing, health Warning) and the standing findings show", JSON.stringify(b0.fansMissing) === '["Fan 2"]' && b0.health === "Warning" && keys(h).includes("health") && keys(h).includes("fan-back:Fan 2"), JSON.stringify({ b0, k: keys(h) }));
				req(e, ["fans", "health", "power"]);
				await step(e, h); await h.slowTick(); await step(e, h);
				const b = base0(h), st = stateOf(e.dir);
				check("loop rebaseline all: the baseline is retaken (no missing fan, health OK, ctrlSlot kept) and nothing stays pending", b.fansMissing.length === 0 && b.health === "OK" && b.ctrlSlot === 4 && Object.keys(st.rebasePending ?? { x: 1 }).length === 0, JSON.stringify({ b, p: st.rebasePending }));
				check("loop rebaseline all: the health-vs-baseline finding and the fan-back info are gone", !keys(h).includes("health") && !keys(h).some((k) => k.startsWith("fan-back:") || k.startsWith("fan-missing:")), JSON.stringify(keys(h)));
				check("loop rebaseline all: file deleted, LOG names the actor and the old baseline, one CHANGES row, the new values logged",
					!existsSync(rbFile(e)) && e.logs.some((l) => /rebaseline by owner/.test(l) && /Fan 2/.test(l) && /Warning/.test(l)) && e.changes.some((c) => /baseline/i.test(c)) && e.logs.some((l) => /new baseline/i.test(l) && /OK/.test(l)), JSON.stringify({ l: e.logs, c: e.changes }));
			}
			// a part only: the others are untouched
			{
				const { e, h } = await fitted();
				req(e, ["fans"]); await step(e, h, 2);
				const b = base0(h);
				check("loop rebaseline fans only: the fan list is retaken, the health baseline (Warning) and its finding stay", b.fansMissing.length === 0 && b.health === "Warning" && keys(h).includes("health"), JSON.stringify({ b, k: keys(h) }));
			}
			// monotonic: fan 3 fitted + fan 5 dead -> fan 3 leaves the list, fan 5 is not added and still alerts
			{
				const e = newEnv(); const h = mk(e); addFans(e); fan(e, "Fan 3", 0, "Critical");
				await h.slowTick(); await step(e, h);
				const b0 = base0(h);
				fan(e, "Fan 3", 40); fan(e, "Fan 5", 0, "Critical");
				req(e, ["fans"]); await step(e, h, 2);
				const b = base0(h);
				check("loop rebaseline: Fan 3 (fitted) leaves fansMissing, Fan 5 (dead now, was reading) is NOT added and still alerts; Fan 2 stays",
					JSON.stringify(b0.fansMissing) === '["Fan 2","Fan 3"]' && JSON.stringify(b.fansMissing) === '["Fan 2"]' && keys(h).includes("fan:Fan 5") && !keys(h).includes("fan-back:Fan 3"), JSON.stringify({ b0: b0.fansMissing, b: b.fansMissing, k: keys(h) }));
				check("loop rebaseline: what was not retaken is logged on one line", e.logs.filter((l) => /not retaken/.test(l) && /Fan 5/.test(l)).length === 1, JSON.stringify(e.logs));
			}
			// all fan readings null: nothing retaken (looks like a bad read; stays pending)
			{
				const { e, h } = await fitted();
				for (const f of e.thermal.Fans) f.CurrentReading = null;
				req(e, ["fans"]); await step(e, h, 2);
				check("loop rebaseline: every fan pct null -> nothing retaken, the request stays pending", JSON.stringify(base0(h).fansMissing) === '["Fan 2"]' && stateOf(e.dir).rebasePending?.fans !== undefined, JSON.stringify({ b: base0(h), p: stateOf(e.dir).rebasePending }));
			}
			// health Warning is not accepted as a new baseline
			{
				const e = newEnv(); const h = mk(e); e.system.Status.Health = "OK";
				await h.slowTick(); await step(e, h);
				e.system.Status.Health = "Warning"; await step(e, h);
				req(e, ["health"]); await step(e, h, 2);
				check("loop rebaseline: a health of Warning is not retaken (baseline stays OK, the finding stays)", base0(h).health === "OK" && keys(h).includes("health") && e.logs.some((l) => /not retaken/.test(l) && /health/i.test(l)), JSON.stringify({ b: base0(h), k: keys(h) }));
			}
			// a failed PSU is not accepted
			{
				const e = newEnv(); const h = mk(e);
				await h.slowTick(); await step(e, h);
				e.power.PowerSupplies[0].Status.Health = "Critical"; await h.slowTick(); await step(e, h);
				req(e, ["power"]); await step(e, h, 2); await h.slowTick(); await step(e, h);
				check("loop rebaseline: a failed PSU is not retaken (baseline stays OK, the psu finding stays)", base0(h).psus["PSU 1"] === "OK" && keys(h).includes("psu:PSU 1") && e.logs.some((l) => /not retaken/.test(l) && /PSU 1/.test(l)), JSON.stringify({ b: base0(h).psus, k: keys(h) }));
			}
			// deferred under a maintenance lock; the pending request survives a restart and is applied later; the new-baseline line is not lost
			{
				const { e, h } = await fitted();
				e.lockVal = { kind: "maintenance", holder: "owner-work" };
				req(e, ["fans", "health"]); await step(e, h, 3);
				check("loop rebaseline: under a maintenance lock nothing is retaken, the request is pending in the SAVED state, 'deferred' is logged once",
					base0(h).health === "Warning" && Object.keys(stateOf(e.dir).rebasePending ?? {}).length === 2 && e.logs.filter((l) => /deferred/.test(l)).length === 1, JSON.stringify({ b: base0(h), p: stateOf(e.dir).rebasePending, l: e.logs }));
				e.lockVal = null; const h2 = mk(e); await h2.settle(); await step(e, h2, 2);
				check("loop rebaseline: after the lock goes (and a broker restart) the pending parts are retaken and the new values are logged", base0(h2).health === "OK" && base0(h2).fansMissing.length === 0 && e.logs.some((l) => /new baseline/i.test(l)) && Object.keys(stateOf(e.dir).rebasePending ?? {}).length === 0, JSON.stringify({ b: base0(h2), l: e.logs }));
			}
			// deferred while the monitor cannot read the source (iLO down): flags are not cleared and the baseline is not touched
			{
				const { e, h } = await fitted();
				e.iloFail = new IloError("timeout", "iLO silent");
				req(e, ["fans", "health"]); await step(e, h, 2);
				check("loop rebaseline: with the iLO unreadable nothing is retaken (pending stays)", base0(h).health === "Warning" && Object.keys(stateOf(e.dir).rebasePending ?? {}).length === 2, JSON.stringify(stateOf(e.dir).rebasePending));
				e.iloFail = null; await step(e, h, 2);
				check("loop rebaseline: once the iLO answers again the pending parts are retaken", base0(h).health === "OK", JSON.stringify(base0(h)));
			}
			// refused while an overheat (A1) episode is open; and while an a2 record is open
			{
				const { e } = await fitted();
				const st = stateOf(e.dir); st.st.a1 = { at: "2026-12-08T17:00:00.000Z", stopped: ["u-lab"], phase: "down" }; writeFileSync(join(e.dir, "hardware-state.json"), JSON.stringify(st));
				const h2 = mk(e); await h2.settle(); req(e, ["fans", "health", "power"]); await step(e, h2, 2);
				check("loop rebaseline: refused while an overheat episode (a1) is open: file deleted, reason logged, baseline unchanged, nothing pending",
					!existsSync(rbFile(e)) && JSON.stringify(base0(h2).fansMissing) === '["Fan 2"]' && base0(h2).health === "Warning" && Object.keys(stateOf(e.dir).rebasePending ?? {}).length === 0 && e.logs.some((l) => /REFUSED/.test(l) && /a1/.test(l)), JSON.stringify(e.logs));
			}
			{
				const { e } = await fitted();
				const st = stateOf(e.dir); st.st.a2 = { phase: "nmi-sent", at: new Date(T0).toISOString(), running: [] }; writeFileSync(join(e.dir, "hardware-state.json"), JSON.stringify(st));
				silentHost(e); const h2 = mk(e); await h2.settle(); req(e, ["health"]); await step(e, h2);
				check("loop rebaseline: refused while a hung-host record (a2) is open", !existsSync(rbFile(e)) && base0(h2).health === "Warning" && e.logs.some((l) => /REFUSED/.test(l) && /a2/.test(l)), JSON.stringify(e.logs));
			}
			// an episode that opens AFTER the request, before the retake: the request waits
			{
				const { e, h } = await fitted();
				req(e, ["health"]);
				const st = stateOf(e.dir); st.st.a1 = { at: "2026-12-08T17:00:00.000Z", stopped: [], phase: "down" }; st.rebasePending = { health: "system health Warning" }; writeFileSync(join(e.dir, "hardware-state.json"), JSON.stringify(st)); rmSync(rbFile(e));
				const h2 = mk(e); await h2.settle(); await step(e, h2, 2);
				check("loop rebaseline: a pending request is not retaken while an a1 episode is open", base0(h2).health === "Warning" && stateOf(e.dir).rebasePending?.health !== undefined, JSON.stringify({ b: base0(h2), p: stateOf(e.dir).rebasePending }));
				void h;
			}
			// the state was lost and not acknowledged: refused
			{
				const e = newEnv(); writeFileSync(join(e.dir, "hardware-state.json"), "{ half a file");
				const h = mk(e); await h.settle(); await h.slowTick(); await step(e, h);
				req(e, ["fans"]); await step(e, h);
				check("loop rebaseline: refused while the state was lost and not yet acknowledged", !existsSync(rbFile(e)) && e.logs.some((l) => /REFUSED/.test(l) && /state/i.test(l)), JSON.stringify(e.logs));
			}
			// reset --close-a1 and a rebaseline written together both work (reset runs first)
			{
				const { e } = await fitted();
				const st = stateOf(e.dir); st.st.a1 = { at: "2026-12-08T17:00:00.000Z", stopped: [], phase: "down" }; writeFileSync(join(e.dir, "hardware-state.json"), JSON.stringify(st));
				const h2 = mk(e); await h2.settle();
				writeFileSync(join(e.dir, "hardware-reset.json"), JSON.stringify({ actor: "owner", a1: "close" })); req(e, ["health"]); await step(e, h2, 2);
				check("loop rebaseline: a reset closing a1 written together with a rebaseline: both applied", base0(h2).health === "OK" && stateOf(e.dir).a1Closed === true && !existsSync(rbFile(e)), JSON.stringify({ b: base0(h2), c: stateOf(e.dir).a1Closed, l: e.logs }));
			}
			// unreadable files
			for (const body of ["{ not json", JSON.stringify({ parts: ["bogus"], actor: "owner" }), JSON.stringify({ actor: "owner" })]) {
				const { e, h } = await fitted();
				writeFileSync(rbFile(e), body); await step(e, h);
				check(`loop rebaseline: an unreadable request (${body.slice(0, 14)}) is deleted, logged, and changes nothing`,
					!existsSync(rbFile(e)) && JSON.stringify(base0(h).fansMissing) === '["Fan 2"]' && base0(h).health === "Warning" && e.logs.some((l) => /hardware-rebaseline\.json could not be read/.test(l)), JSON.stringify({ b: base0(h), l: e.logs }));
			}
			// a state that cannot be saved: the file stays and nothing is pending; the next tick that can save finishes the job
			{
				const { e, h } = await fitted();
				req(e, ["fans", "health"]); chmodSync(e.dir, 0o500);
				try { await step(e, h); } finally { chmodSync(e.dir, 0o700); }
				check("loop rebaseline: a state that cannot be saved keeps the request file and the old baseline", existsSync(rbFile(e)) && JSON.stringify(base0(h).fansMissing) === '["Fan 2"]' && base0(h).health === "Warning" && Object.keys(stateOf(e.dir).rebasePending ?? {}).length === 0, JSON.stringify({ f: existsSync(rbFile(e)), b: base0(h) }));
				await step(e, h, 2);
				check("loop rebaseline: once the state saves again the kept request is applied", !existsSync(rbFile(e)) && base0(h).health === "OK", JSON.stringify(base0(h)));
			}
			// a request file that CANNOT be deleted is applied once only (its identity is in the saved state): the baseline never follows later readings
			if (process.platform === "darwin") {
				const { e, h } = await fitted();
				req(e, ["fans", "health"]); const { execFileSync } = await import("node:child_process");
				execFileSync("chflags", ["uchg", rbFile(e)]);
				try {
					await step(e, h, 2);
					fan(e, "Fan 1", 0, "Critical"); e.system.Status.Health = "Critical";
					await step(e, h, 3);
					const b = base0(h);
					check("loop rebaseline: a request file that cannot be deleted is applied once; a later dead fan and Critical health are NOT absorbed into the baseline",
						b.health === "OK" && !b.fansMissing.includes("Fan 1") && keys(h).includes("fan:Fan 1") && keys(h).includes("health") && existsSync(rbFile(e)) && e.logs.filter((l) => /already applied/.test(l)).length === 1, JSON.stringify({ b, k: keys(h), l: e.logs }));
				} finally { execFileSync("chflags", ["nouchg", rbFile(e)]); }
				await step(e, h);
				check("loop rebaseline: once the file can be deleted it is removed without a second application", !existsSync(rbFile(e)), "");
			}
		}
		// ---- reset after a lost state file keeps the 24 h guard (review fix 1) ----
		{
			const e = newEnv({ hung: "act" });
			writeFileSync(join(e.dir, "hardware-state.json"), "{ half a file");
			const h = mk(e); await h.settle(); await h.slowTick(); await step(e, h);
			const s0: any = h.status();
			check("loop: after a lost state file the 24 h guard counts from the loss, and status says so", !!s0.last_reset_from_state_loss && stateOf(e.dir).st.lastResetAt === s0.last_reset_from_state_loss && s0.state_lost_acknowledged === null, JSON.stringify({ l: s0.last_reset_from_state_loss, a: s0.state_lost_acknowledged }));
			writeFileSync(join(e.dir, "hardware-reset.json"), JSON.stringify({ actor: "owner" }));
			await step(e, h); silentHost(e); await step(e, h, 45);
			const s1: any = h.status();
			check("loop: owner's reset after the lost state, host silent within 24 h -> no NMI, no ForceRestart, breaker on again; the notice is acknowledged",
				e.resets.length === 0 && s1.breaker === true && !!s1.state_lost_acknowledged && s1.last_reset_from_state_loss === s0.last_reset_from_state_loss, JSON.stringify({ r: e.resets.length, b: s1.breaker, ack: s1.state_lost_acknowledged }));
			const h2 = mk(e); await h2.settle();
			check("loop: the guard from the loss survives a broker restart", stateOf(e.dir).st.lastResetAt === s0.last_reset_from_state_loss && (h2.status() as any).last_reset_from_state_loss === s0.last_reset_from_state_loss);
		}
		// ---- a reset whose state cannot be saved puts the in-memory flags back (review fix 2) ----
		{
			const e = newEnv(); const h = mk(e);
			const st0 = { v: 1, st: { silentSince: null, a1: { at: "2026-12-08T17:00:00.000Z", stopped: [], phase: "down" }, a2: null, lastResetAt: null, breaker: true, observedTicks: { overheat: 0, hung: 0 }, wouldAct: [] } };
			writeFileSync(join(e.dir, "hardware-state.json"), JSON.stringify(st0));
			const h2 = mk(e);
			writeFileSync(join(e.dir, "hardware-reset.json"), JSON.stringify({ actor: "owner", a1: "close" }));
			chmodSync(e.dir, 0o500);
			try { await step(e, h2); } finally { chmodSync(e.dir, 0o700); }
			const s: any = h2.status();
			check("loop reset: a state that cannot be saved leaves the breaker on and the request file in place", s.breaker === true && existsSync(join(e.dir, "hardware-reset.json")) && stateOf(e.dir).st.breaker === true, JSON.stringify({ b: s.breaker, f: existsSync(join(e.dir, "hardware-reset.json")), d: stateOf(e.dir)?.st?.breaker }));
			void h;
		}
		// ---- review round: half-hung states, slow ticks, every reset outcome, locks, the start gate ----
		const pushed = (e: Env, prio: number, re: RegExp) => e.pushes.filter((p) => p.prio === prio && re.test(p.text)).length;
		const toForce = async (e: Env, h: ReturnType<typeof createHardware>) => { await h.slowTick(); await step(e, h); silentHost(e); await step(e, h, 41); };
		const back = (e: Env) => { e.probes = { dom0: true, xapi: true, xo: true, keep: false, router: true, ilo: true }; };
		{
			const e = newEnv({ overheat: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h);
			e.vms = [] as Vm[]; // XO answers with an empty list (disconnected from the pool, or still loading)
			setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 3);
			check("loop A1: an EMPTY VM list is not 'guests down': no shutdown, no power button, one priority-2 'could NOT shut' push",
				e.shutdowns.length === 0 && e.resets.length === 0 && pushed(e, 2, /could NOT shut/) === 1 && (h.status() as any).a1 === null, JSON.stringify(e.pushes.map((p) => p.text)));
		}
		{
			const e = newEnv({ overheat: "act" }); const h = mk(e);
			const slowStep = async (n: number) => { for (let i = 0; i < n; i++) { e.t += 90_500; await h.tick(); await h.settle(); } };
			await h.slowTick(); await slowStep(1); setSlot(e, 81); await slowStep(1); setSlot(e, 82); await slowStep(1);
			check("loop A1: ticks 90.5 s apart (a slow dependency) still pair: 81 then 82 C shuts the guests down", e.shutdowns.length === 4, `${e.shutdowns.length}`);
			setSlot(e, 96); await slowStep(2);
			check("loop A1b: 96 % on two ticks 90.5 s apart still presses the power button (pair window = gap window)", e.resets.map((r) => r.type).join() === "PushPowerButton", e.resets.map((r) => r.type).join());
		}
		{
			const e = newEnv({ hung: "act" }); e.resetOk = false; const h = mk(e);
			await toForce(e, h);
			const s: any = h.status();
			check("loop A2: NMI refused -> pushed (priority 2); ForceRestart refused 5 min later -> phase failed, breaker on, hung scope observe",
				e.resets.map((r) => r.type).join() === "Nmi,ForceRestart" && pushed(e, 2, /NMI was NOT sent/) === 1 && s.a2?.phase === "failed" && s.breaker === true && s.scopes.hung.mode === "observe",
				JSON.stringify({ r: e.resets.map((r) => r.type), a2: s.a2?.phase, b: s.breaker, p: e.pushes.map((p) => p.text) }));
			await step(e, h, 40);
			check("loop A2: after a refused ForceRestart nothing is reset again", e.resets.length === 2);
		}
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await toForce(e, h);
			await step(e, h, 39);
			check("loop A2: 19.5 min after the ForceRestart and still silent: still waiting (booting, no breaker)", (h.status() as any).a2?.phase === "booting" && (h.status() as any).breaker === false);
			await step(e, h, 3); // 21 min after the force, still silent
			const s: any = h.status();
			check("loop A2: the host does not come back within 20 min of the ForceRestart -> phase failed, breaker on, a priority-2 push, no further reset",
				s.a2?.phase === "failed" && s.breaker === true && pushed(e, 2, /did not come back/) === 1 && e.resets.length === 2, JSON.stringify({ a2: s.a2?.phase, b: s.breaker, r: e.resets.length }));
		}
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await toForce(e, h); await step(e, h, 2);
			const h2 = mk(e); // the broker restarts while the host boots
			for (const v of e.vms) v.running = v.uuid === "u-xo";
			back(e); await step(e, h2, 10);
			const s: any = h2.status();
			check("loop A2: a broker restart during booting resumes: health, then the staged starts, no further reset",
				e.health === 1 && e.starts.length === 4 && s.a2?.phase === "done" && e.resets.length === 2, JSON.stringify({ h: e.health, st: e.starts, a2: s.a2?.phase }));
			silentHost(e); await step(e, h2, 31);
			const s2: any = h2.status();
			check("loop A2: silent again within 24 h of the reset -> breaker on, no second NMI, one priority-2 push",
				s2.breaker === true && e.resets.length === 2 && pushed(e, 2, /again within 24 h/) === 1 && s2.scopes.hung.mode === "observe", JSON.stringify({ b: s2.breaker, r: e.resets.length, p: e.pushes.map((p) => p.text) }));
		}
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h); silentHost(e); await step(e, h, 31);
			for (const v of e.vms) v.running = v.uuid === "u-xo" || v.uuid === "u-lab"; // Xen dumped and rebooted by itself
			back(e); await step(e, h, 8);
			const s: any = h.status();
			check("loop A2: the host answers after the NMI alone -> health, staged starts, done; no ForceRestart",
				e.resets.map((r) => r.type).join() === "Nmi" && e.health === 1 && s.a2?.phase === "done" && e.starts.length === 3 && e.starts[0] === "u-keep", JSON.stringify({ r: e.resets.map((r) => r.type), a2: s.a2, st: e.starts }));
		}
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await toForce(e, h);
			for (const v of e.vms) v.running = v.uuid === "u-xo";
			const all = e.vms; e.vms = [] as Vm[]; back(e); await step(e, h, 6);
			const s: any = h.status();
			check("loop A2: in the start phase an EMPTY VM list waits (never 'all started')", s.a2?.phase === "starting" && e.starts.length === 0, JSON.stringify({ a2: s.a2?.phase, st: e.starts }));
			e.vms = all;
			// the start gate: a sensor at watch pauses the starts, one at alert stops them
			const cpu = (c: number) => { for (const t of e.thermal.Temperatures) if (t.Name === "02-CPU 1") t.CurrentReading = c; };
			cpu(55); await step(e, h, 4);
			const p: any = h.status();
			check("loop A2: a temperature at watch (CPU 55 of 70) pauses the staged starts", e.starts.length === 0 && p.a2?.phase === "starting" && !!p.a2_starts?.pausedSince, JSON.stringify({ st: e.starts, a2: p.a2?.phase, x: p.a2_starts }));
			cpu(40); await step(e, h); cpu(62); await step(e, h, 2);
			const q: any = h.status();
			check("loop A2: a temperature at alert (CPU 62 of 70) stops the staged starts (phase done, priority-2 push)",
				q.a2?.phase === "done" && e.starts.length <= 1 && pushed(e, 2, /starts stopped/) === 1, JSON.stringify({ st: e.starts, a2: q.a2?.phase, p: e.pushes.map((x) => x.text) }));
		}
		{
			const e = newEnv({ overheat: "act" }); e.lockVal = { kind: "maintenance", holder: "owner-fw" }; const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 4);
			check("loop A1: under a maintenance lock: no shutdown, no autopilot change, exactly one priority-2 'during maintenance' push",
				e.shutdowns.length === 0 && e.autopilotOff === 0 && pushed(e, 2, /during maintenance/) === 1, JSON.stringify(e.pushes.map((p) => p.text)));
		}
		{
			const e = newEnv({ overheat: "act" }); e.lockVal = { holder: "patch-run" }; const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			check("loop A1: an ordinary job lock is not waited for (shutdown goes ahead, the holder is logged)", e.shutdowns.length === 4 && e.logs.some((l) => /patch-run/.test(l)));
		}
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h); silentHost(e); await step(e, h, 30);
			e.lockVal = { kind: "maintenance", holder: "owner-bios" }; await step(e, h, 10);
			check("loop A2: a maintenance lock when the reset falls due: no reset, exactly one priority-2 'during maintenance' push",
				e.resets.length === 0 && pushed(e, 2, /during maintenance/) === 1, JSON.stringify({ r: e.resets.length, p: e.pushes.map((p) => p.text) }));
		}
		{
			const e = newEnv(); const h = mk(e);
			const le = (id: string, number: number, severity: string, message: string): LogEntry => ({ id, created: "", updated: `2026-12-08T1${id}:00:00Z`, severity, message, number, event: null });
			e.imlTail = [le("1", 1, "OK", "boot")];
			await h.slowTick(); await step(e, h);
			e.imlTail = [le("1", 1, "OK", "boot"), le("2", 1, "Critical", "Login failure: user backupadmin from 192.0.2.50 (host lab-gw.example.org, 02:00:00:00:00:09)")];
			await h.slowTick(); await step(e, h);
			const p1 = e.pushes.filter((p) => p.prio === 1);
			check("loop: a new critical IML entry is pushed with a fixed text (no account, address, host or MAC from the iLO's message)",
				p1.length === 1 && /IML/.test(p1[0].text) && !/backupadmin|192\.0\.2|lab-gw|02:00/.test(p1[0].text), JSON.stringify(p1));
			await step(e, h, 2);
			check("loop: the log finding stays in status after its tick (24 h)", (h.status() as any).findings.some((f: any) => f.key.startsWith("iml:2")));
			// Task 8 fix round 2: last_complete_tick is set when a tick has FINISHED (lastTickAt is set at its start), is empty
			// after a restart, and the IML finding survives the restart from hardware-state.json (bounded and clipped on load).
			const s0: any = h.status();
			check("loop: status().last_complete_tick is set after a finished tick", typeof s0.last_complete_tick === "string" && !!s0.last_tick);
			const fresh0 = mk(newEnv());
			check("loop: before its first finished tick the monitor reports no last_complete_tick", (fresh0.status() as any).last_complete_tick === null);
			const hr = mk(e); await hr.settle();
			const sr: any = hr.status();
			check("loop: after a broker restart the IML finding is still in status, and last_complete_tick is empty until a tick ends",
				sr.findings.some((f: any) => f.key.startsWith("iml:2")) && sr.last_complete_tick === null, JSON.stringify([sr.findings.map((f: any) => f.key), sr.last_complete_tick]));
			const sf = join(e.dir, "hardware-state.json"), saved = JSON.parse(readFileSync(sf, "utf8"));
			saved.logFindings = [{ at: saved.logFindings[0].at, f: { key: "iml:evil", level: "alert", text: "t".repeat(5000) } }, { at: "x", f: { key: "temp:ctrl", level: "critical", text: "not a log key" } }, "junk", ...Array.from({ length: 80 }, (_, i) => ({ at: saved.logFindings[0].at, f: { key: `iml:b${i}`, level: "alert", text: "b" } }))];
			writeFileSync(sf, JSON.stringify(saved));
			const hb: any = mk(e); await hb.settle();
			const lf = (hb.status() as any).findings;
			check("loop: a state file's log findings are bounded (50), keep only iml/iel keys, and their text is clipped",
				lf.length <= 50 && !lf.some((f: any) => f.key === "temp:ctrl") && lf.every((f: any) => f.text.length <= 300), JSON.stringify([lf.length, lf.map((f: any) => f.key).slice(0, 3)]));
		}
		// ---- Roadmap 2.3 (incident reports): while the agent's reports gate is active, ORDINARY alert-level findings are not
		// pushed (the report pushes instead); critical findings and the monitor's own action pushes go out exactly as before,
		// and a finding held under the gate is never pushed late when the gate closes. ----
		{
			const n = (e: Env, prio: number, re: RegExp) => e.pushes.filter((p) => p.prio === prio && re.test(p.text)).length;
			// Gate inactive: a controller at 76 C (alert) pushes once at priority 1, as today.
			const e0 = newEnv(); const h0 = mk(e0);
			await h0.slowTick(); await step(e0, h0); setSlot(e0, 76); await step(e0, h0, 2);
			check("2.3 gate: with the gate inactive an alert finding pushes once (priority 1), as today", n(e0, 1, /RAID controller at 76/) === 1, JSON.stringify(e0.pushes));
			// Gate active: the same finding is held; it stays in status; when the gate closes it is NOT pushed late.
			const e = newEnv(); const h = mk(e);
			await h.slowTick(); await step(e, h);
			e.gate = true; setSlot(e, 76); await step(e, h, 2);
			const held = n(e, 1, /RAID controller/), inStatus = (h.status() as any).findings.some((f: any) => f.key === "temp:ctrl" && f.level === "alert");
			e.gate = false; await step(e, h, 3);
			check("2.3 gate: while active an ordinary alert finding is not pushed but stays in status; after the gate closes it is not pushed late",
				held === 0 && inStatus && n(e, 1, /RAID controller/) === 0, JSON.stringify({ held, inStatus, p: e.pushes }));
			// Under the gate the finding rises to critical (two readings over 80 C): the emergency push goes out.
			e.gate = true; setSlot(e, 81); await step(e, h); await step(e, h);
			check("2.3 gate: an alert that rises to critical under the gate pushes at priority 2", n(e, 2, /RAID controller at 81/) === 1, JSON.stringify(e.pushes));
			// A new critical IML entry (an alert-level finding) is held under the gate too.
			const le = (id: string, severity: string, message: string): LogEntry => ({ id, created: "", updated: `2026-12-08T1${id}:00:00Z`, severity, message, number: 1, event: null });
			const ei = newEnv(); const hi = mk(ei); ei.gate = true;
			ei.imlTail = [le("1", "OK", "boot")]; await hi.slowTick(); await step(ei, hi);
			ei.imlTail = [le("1", "OK", "boot"), le("2", "Critical", "Fan failure")]; await hi.slowTick(); await step(ei, hi);
			check("2.3 gate: a new critical IML entry (alert level) is held while the gate is active", n(ei, 1, /IML/) === 0 && (hi.status() as any).findings.some((f: any) => f.key.startsWith("iml:2")), JSON.stringify(ei.pushes));
			// A1 in act, no SITE_XO_UUID notice: the monitor's own pushes go out under the gate.
			const ea = newEnv({ overheat: "act" }); const ha = mk(ea); ea.gate = true;
			await ha.slowTick(); await step(ea, ha); setSlot(ea, 81); await step(ea, ha); setSlot(ea, 82); await step(ea, ha);
			check("2.3 gate: an A1 shutdown under the gate still pushes its emergency (priority 2) and the critical finding pushes",
				ea.shutdowns.length === 4 && n(ea, 2, /Overheat/) >= 1 && n(ea, 2, /^RAID controller at 82/) === 1, JSON.stringify(ea.pushes.map((p) => [p.prio, p.text.slice(0, 50)])));
			const ex = newEnv({ overheat: "act" }); ex.xoUuid = null; const hx = mk(ex); ex.gate = true;
			await hx.slowTick(); await step(ex, hx); setSlot(ex, 81); await step(ex, hx); setSlot(ex, 82); await step(ex, hx, 2);
			check("2.3 gate: the SITE_XO_UUID notice (priority 1) and the overheat refusal still push under the gate",
				n(ex, 1, /SITE_XO_UUID is not set/) === 1 && n(ex, 2, /NOT acting, SITE_XO_UUID/) === 1, JSON.stringify(ex.pushes.map((p) => [p.prio, p.text.slice(0, 50)])));
			// A gate dependency that throws counts as inactive (push as today: the safe direction).
			const et = newEnv(); const ht = mk(et); et.gate = "throw";
			await ht.slowTick(); await step(et, ht); setSlot(et, 76); await step(et, ht);
			check("2.3 gate: a gate dependency that throws counts as inactive (the alert pushes)", n(et, 1, /RAID controller at 76/) === 1, JSON.stringify(et.pushes));
			// The real gate, with the agent's alive call landing in the middle of a tick (after the tick's start time): the gate is
			// read with the clock at the push decision, so it is active and the alert is held.
			const em = newEnv(); const hm = mk(em); const g = createReportsGate(); em.gate = (t: number) => g.active(t);
			await hm.slowTick(); await step(em, hm);
			em.onVms = () => { em.t += 5_000; g.alive({ mode: "on" }, em.t); };
			setSlot(em, 76); await step(em, hm);
			check("2.3 gate: an alive call made during the tick (newer than the tick's start) holds that tick's alert", n(em, 1, /RAID controller/) === 0, JSON.stringify(em.pushes));
			// Fix round 1 (review I1): a reading AT a critical limit is graded alert for one reading (the A1 debounce), but it is a
			// critical temperature: it pushes at once under the gate (priority 1, as today), then priority 2 on the second reading.
			const ec = newEnv(); const hc = mk(ec); ec.gate = true;
			await hc.slowTick(); await step(ec, hc); setSlot(ec, 81); await step(ec, hc);
			const first = n(ec, 1, /^RAID controller at 81/);
			await step(ec, hc);
			check("2.3 gate (I1): a first reading at a critical limit pushes at once (priority 1) under the gate; the second pushes priority 2",
				first === 1 && n(ec, 2, /^RAID controller at 81/) === 1, JSON.stringify(ec.pushes.map((p) => [p.prio, p.text.slice(0, 40)])));
			const es = newEnv(); const hs = mk(es); es.gate = true;
			await hs.slowTick(); await step(es, hs); setSlot(es, 81); await step(es, hs); setSlot(es, 70); await step(es, hs, 2);
			check("2.3 gate (I1): a one-reading spike to a critical limit that drops back still reached the phone (priority 1)",
				n(es, 1, /^RAID controller at 81/) === 1 && n(es, 2, /RAID controller/) === 0, JSON.stringify(es.pushes.map((p) => [p.prio, p.text.slice(0, 40)])));
			// Review M2 (controller ruling): the gate is visible in the hardware status, with the pushes held since start.
			const ev = newEnv(); const gv = createReportsGate();
			ev.gate = (t: number) => gv.active(t); (ev as any).gateStatus = (t: number) => gv.status(t);
			const hv = mk(ev);
			await hv.slowTick(); await step(ev, hv); gv.alive({ mode: "on" }, ev.t); setSlot(ev, 76); await step(ev, hv);
			const rg: any = (hv.status() as any).reports_gate;
			const plain: any = (mk(newEnv()).status() as any).reports_gate;
			check("2.3 gate (M2): hardware status shows reports_gate { active, mode, last_alive, held_since_start }",
				rg?.active === true && rg?.mode === "on" && typeof rg?.last_alive === "string" && rg?.held_since_start === 1
				&& plain?.active === false && plain?.mode === null && plain?.last_alive === null && plain?.held_since_start === 0, JSON.stringify({ rg, plain }));
			// Final review I1: a finding held under the gate for ONE tick (it clears at the next) is still in the status view at
			// the next duty read (2 min later) and for HELD_KEEP_MS; one entry per key while it is also current; gone after.
			const eh = newEnv(); const hh = mk(eh); eh.gate = true;
			await hh.slowTick(); await step(eh, hh); setSlot(eh, 76); await step(eh, hh);
			const curView = ((hh.status() as any).findings as any[]).filter((f) => f.key === "temp:ctrl");
			setSlot(eh, 60); await step(eh, hh); await step(eh, hh, 3); // cleared at once; the duty reads 2 min after the hold
			const dutyRead = ((hh.status() as any).findings as any[]).filter((f) => f.key === "temp:ctrl");
			check("2.3 gate (final review I1): a finding held for one tick is still in the status view at the next duty read (alert, fixed text, held time); one entry while current",
				n(eh, 1, /RAID controller/) === 0 && curView.length === 1 && dutyRead.length === 1 && dutyRead[0].level === "alert" && /RAID controller at 76/.test(dutyRead[0].text)
				&& typeof dutyRead[0].held_by_reports === "string", JSON.stringify({ curView, dutyRead }));
			// A broker restart keeps it (the held list is saved with the state); after HELD_KEEP_MS it is gone.
			const hh2 = mk(eh);
			const afterRestart = ((hh2.status() as any).findings as any[]).filter((f) => f.key === "temp:ctrl").length;
			await hh2.slowTick(); await step(eh, hh2, Math.ceil(HELD_KEEP_MS / 30_000));
			const later = ((hh2.status() as any).findings as any[]).filter((f) => f.key === "temp:ctrl").length;
			check("2.3 gate (final review I1): the held finding survives a broker restart and leaves the status view after HELD_KEEP_MS (15 min)",
				afterRestart === 1 && later === 0 && n(eh, 1, /RAID controller/) === 0, JSON.stringify({ afterRestart, later, p: eh.pushes }));
			// Gate inactive: nothing is recorded as held (the push went out; status shows only current findings).
			const en = newEnv(); const hn = mk(en);
			await hn.slowTick(); await step(en, hn); setSlot(en, 76); await step(en, hn); setSlot(en, 60); await step(en, hn, 4);
			check("2.3 gate (final review I1): with the gate inactive nothing is kept as held (the alert pushed; once cleared it leaves status)",
				n(en, 1, /RAID controller at 76/) === 1 && !((hn.status() as any).findings as any[]).some((f) => f.key === "temp:ctrl"), JSON.stringify(en.pushes));
		}
		// ---- task review round 2: A1 episodes, re-run pushes, timed-out shutdowns, the start gate on a hung controller ----
		{
			const e = newEnv({ overheat: "act" }); e.refuse = ["u-lab"]; const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 20); // 10 min hot
			const runs = e.shutdowns.filter((u) => u === "u-lab").length;
			check("loop A1: a guest that refuses its shutdown is retried every 2 min, but the result is pushed and logged ONCE while it stays the same",
				runs >= 4 && pushed(e, 2, /guest\(s\) shut down/) === 1 && e.logs.filter((l) => /A1 shutdown run ended/.test(l)).length === 1 && e.autopilotOff === runs && e.changes.length === 1,
				JSON.stringify({ runs, pushes: e.pushes.filter((p) => p.prio === 2).map((p) => p.text), ap: e.autopilotOff }));
			e.refuse = []; await step(e, h, 5);
			check("loop A1: when the failure set changes (the guest finally stops) one more push says so", pushed(e, 2, /guest\(s\) shut down/) === 2 && !(h.status() as any).a1.stopped.includes("u-xo"));
		}
		{
			const e = newEnv({ overheat: "act" }); e.hangUp = ["u-lab"]; const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			const s1: any = h.status();
			check("loop A1: a shutdown that hits its time limit counts as failed (not on the stopped list), the run still ends",
				s1.a1?.phase === "down" && !s1.a1.stopped.includes("u-lab") && s1.a1.stopped.length === 3 && e.logs.some((l) => /no answer within 120 s/.test(l)), JSON.stringify(s1.a1));
			e.hangUp = []; await step(e, h, 5);
			check("loop A1: the next run retries the timed-out guest", e.shutdowns.filter((u) => u === "u-lab").length === 2 && (h.status() as any).a1.stopped.includes("u-lab"));
		}
		{
			const e = newEnv({ overheat: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			const firstAt = (h.status() as any).a1?.at;
			setSlot(e, 45); await step(e, h, 62); // 31 min cool
			check("loop A1: 30 min without a temperature alert closes the episode (logged); the a1 record stays for the owner",
				e.logs.some((l) => /episode .* closed/.test(l)) && (h.status() as any).a1?.at === firstAt && e.starts.length === 0, JSON.stringify(e.logs.slice(-2)));
			// XO cannot be read now, and the controller climbs to 96 C: the old a1 must not count as "guests down".
			const all = e.vms; for (const v of all) v.running = true; e.vms = [] as Vm[];
			setSlot(e, 96); await step(e, h, 4);
			check("loop A1b: an OLD a1 (closed episode) with XO unreadable never presses the power button; the 'could NOT shut' push goes out instead",
				e.resets.length === 0 && pushed(e, 2, /could NOT shut/) === 1, JSON.stringify({ r: e.resets.map((r) => r.type), p: e.pushes.filter((p) => p.prio === 2).map((p) => p.text) }));
			// XO answers again (the owner had started the guests): a new episode, handled as a first one.
			e.vms = all; setSlot(e, 45); await step(e, h, 2); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			const s2: any = h.status();
			check("loop A1: a second episode switches the autopilot off again, writes its own CHANGES row and gets a new a1.at",
				e.autopilotOff === 2 && e.changes.length === 2 && s2.a1?.at !== firstAt && s2.a1?.phase === "down", JSON.stringify({ ap: e.autopilotOff, ch: e.changes.length, a1: s2.a1 }));
		}
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await toForce(e, h);
			for (const v of e.vms) v.running = v.uuid === "u-xo";
			back(e); await step(e, h, 2); // booting -> health -> starting, one VM started
			setSlot(e, 0); await step(e, h, 3); // the controller's slot sensor goes offline again (it hangs)
			const s: any = h.status();
			check("loop A2: a sensor-offline:ctrl alert after the restart stops the staged starts (phase done, priority-2 push)",
				s.a2?.phase === "done" && e.starts.length <= 1 && pushed(e, 2, /starts stopped at a hardware alert/) === 1, JSON.stringify({ st: e.starts, a2: s.a2?.phase, p: e.pushes.map((x) => x.text).slice(-3) }));
		}
		check("withinMs: a promise that never settles is rejected at the limit; a quick one passes its value",
			await withinMs(new Promise(() => {}), 20, "XO x").then(() => false, (err) => /no answer within/.test(String(err))) && (await withinMs(Promise.resolve(7), 1000, "y")) === 7);
		// ---- task review round 3: heat returning with the guests already down; a failed run never counts as "down" ----
		{
			const e = newEnv({ overheat: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			setSlot(e, 45); await step(e, h, 62); // episode 1 closes; the guests stay down (nothing restarts them)
			const firstAt = (h.status() as any).a1?.at;
			const p2Before = e.pushes.filter((p) => p.prio === 2).length;
			setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			const s: any = h.status();
			check("loop A1: heat returns to critical with the guests already down -> a new episode opens (autopilot off again, new a1.at, an emergency push, no shutdown called)",
				e.autopilotOff === 2 && s.a1?.at !== firstAt && s.a1?.phase === "down" && e.pushes.filter((p) => p.prio === 2).length > p2Before && pushed(e, 2, /already down/) === 1 && e.shutdowns.length === 4,
				JSON.stringify({ ap: e.autopilotOff, a1: s.a1, p: e.pushes.filter((p) => p.prio === 2).map((p) => p.text) }));
			setSlot(e, 96); await step(e, h, 2);
			check("loop A1b: in that new episode two readings at 96 % press the power button", e.resets.map((r) => r.type).join() === "PushPowerButton", e.resets.map((r) => r.type).join());
		}
		{
			const e = newEnv({ overheat: "act" }); e.lockVal = null; const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			setSlot(e, 45); await step(e, h, 62);
			e.lockVal = { kind: "maintenance", holder: "owner-fw" };
			setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 4);
			check("loop A1: heat with the guests down under a maintenance lock: no new episode, exactly one 'during maintenance' push",
				e.autopilotOff === 1 && pushed(e, 2, /during maintenance/) === 1, JSON.stringify({ ap: e.autopilotOff, p: e.pushes.filter((p) => p.prio === 2).map((p) => p.text) }));
		}
		{
			const e = newEnv({ overheat: "act" }); e.refuse = ["u-lab"]; const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			e.vms = [] as Vm[]; // XO unreadable after a run that left one guest running
			setSlot(e, 96); await step(e, h, 4);
			check("loop A1b (ruling 7): the run ended with a failed guest and XO is unreadable -> no power button; one 'could NOT shut' push",
				e.resets.length === 0 && pushed(e, 2, /could NOT shut/) === 1, JSON.stringify({ r: e.resets.map((r) => r.type), p: e.pushes.filter((p) => p.prio === 2).map((p) => p.text) }));
		}
		// ---- final review fixes (2026-12-08): the maintenance lock view, the XO VM by uuid, the state-loss marker, push limits, A2 and the autopilot ----
		// Item 1: a lock whose record cannot be read counts as maintenance for A2 and A1b, but never stops A1's clean shutdown.
		{
			const crit: Finding[] = [{ key: "temp:ctrl", level: "critical", text: "ctrl 82 C" }];
			const st0: HwState = { silentSince: null, a1: null, a2: null, lastResetAt: null, breaker: false, observedTicks: { overheat: 0, hung: 0 }, wouldAct: [] };
			const stA1: HwState = { ...st0, a1: { at: "2026-12-08T18:00:00Z", stopped: [], phase: "down" } };
			const unread = { kind: "maintenance", unreadable: true };
			check("lock rule: an unreadable lock record does not stop A1's shutdown (guests up)", decideOverheat(crit, st0, DEFAULT_HW_CONFIG, unread, false, 0) === "shutdown");
			check("lock rule: ... but refuses A1b's power button (guests down)", decideOverheat(crit, stA1, DEFAULT_HW_CONFIG, unread, true, 0.96) === "refuse-maintenance");
			check("lock rule: a real maintenance lock still refuses A1 and A1b", decideOverheat(crit, st0, DEFAULT_HW_CONFIG, { kind: "maintenance" }, false, 0) === "refuse-maintenance" && decideOverheat(crit, stA1, DEFAULT_HW_CONFIG, { kind: "maintenance" }, true, 0.96) === "refuse-maintenance");
		}
		{
			const e = newEnv({ overheat: "act" }); e.lockVal = { kind: "maintenance", holder: "unreadable lock record", unreadable: true }; const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			check("loop A1: a lock directory with an unreadable record does not stop the clean shutdown", e.shutdowns.length === 4 && e.autopilotOff === 1, JSON.stringify(e.shutdowns));
			setSlot(e, 96); await step(e, h, 3);
			check("loop A1b: ... but the power button is refused while the record is unreadable, with one 'during maintenance' push", e.resets.length === 0 && pushed(e, 2, /during maintenance/) === 1, JSON.stringify(e.pushes.map((p) => p.text)));
		}
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await h.slowTick(); await step(e, h); silentHost(e); await step(e, h, 30);
			e.lockThrows = true; await step(e, h, 10);
			check("loop A2: a lock dependency that throws counts as maintenance: no reset, one 'during maintenance' push", e.resets.length === 0 && pushed(e, 2, /during maintenance/) === 1, JSON.stringify({ r: e.resets.length, p: e.pushes.map((p) => p.text) }));
		}
		// Wave 2 (A-C): XO by SITE_XO_UUID only; "guests down" needs a fresh list with every VM but XO halted
		{
			// probe A: XO reports no address, a Windows guest reports none either; the VM list becomes unreadable after A1 ran.
			const e = newEnv({ overheat: "act" });
			e.vms = [{ uuid: "u-xo", name: "orch", ip: null, running: true, tags: [] }, { uuid: "u-win", name: "win-a", ip: null, running: true, tags: [] }, { uuid: "u-lab", name: "lab-a", ip: "192.0.2.21", running: true, tags: [] }];
			const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 2);
			check("loop A1: XO and a Windows guest both without an address: the guests (both) are shut down, XO is not", e.shutdowns.join() === "u-win,u-lab" || (e.shutdowns.length === 2 && !e.shutdowns.includes("u-xo")), JSON.stringify(e.shutdowns));
			e.vmsFail = true; setSlot(e, 96); await step(e, h, 4);
			check("loop A1b: the VM list unreadable (no proof the guests are down): the power button is NOT pressed, one emergency 'cannot be proven' push",
				e.resets.length === 0 && pushed(e, 2, /cannot be proven down/) === 1, JSON.stringify({ r: e.resets.map((r) => r.type), p: e.pushes.map((p) => p.text).slice(-3) }));
			e.vmsFail = false; await step(e, h, 2);
			check("loop A1b: the list readable again with every guest halted: the button follows", e.resets.map((r) => r.type).join() === "PushPowerButton", JSON.stringify(e.resets.map((r) => r.type)));
		}
		{
			// A1b never presses while any non-XO VM is running, whatever its address (a guest that refused to stop).
			const e = newEnv({ overheat: "act" }); e.refuse = ["u-lab"];
			e.vms.find((v) => v.uuid === "u-lab")!.ip = null;
			const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h); setSlot(e, 96); await step(e, h, 4);
			check("loop A1b: a running guest without an address keeps the guests 'not down': no power button", e.resets.length === 0, JSON.stringify(e.resets.map((r) => r.type)));
		}
		{
			// probe C/D: XO's uuid is the only identity. A second VM carrying XO's ADDRESS is an ordinary guest; XO halted is no target.
			const e = newEnv({ overheat: "act" });
			e.vms.push({ uuid: "u-xo2", name: "orch-new", ip: XO, running: true, tags: [] });
			const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h);
			check("loop A1: a second VM carrying XO's address is shut down (only SITE_XO_UUID is XO), XO itself is not", e.shutdowns.includes("u-xo2") && !e.shutdowns.includes("u-xo") && e.shutdowns.length === 5, JSON.stringify(e.shutdowns));
			const e2 = newEnv({ overheat: "act" });
			const x = e2.vms.find((v) => v.uuid === "u-xo")!; x.running = false; x.ip = null;
			e2.vms.push({ uuid: "u-xo2", name: "orch-new", ip: XO, running: true, tags: [] });
			const h2 = mk(e2);
			await h2.slowTick(); await step(e2, h2); setSlot(e2, 81); await step(e2, h2); setSlot(e2, 82); await step(e2, h2);
			check("loop A1: XO halted: its record is no target, and the VM that took its address is shut down like any guest", !e2.shutdowns.includes("u-xo") && e2.shutdowns.includes("u-xo2"), JSON.stringify(e2.shutdowns));
		}
		{
			// first start, XO reports an address that matches nothing configured: still known by its uuid
			const e = newEnv({ overheat: "act" }); e.vms.find((v) => v.uuid === "u-xo")!.ip = "192.0.2.99";
			const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h); setSlot(e, 96); await step(e, h, 3);
			check("loop A1/A1b: XO reporting an unexpected address on a first start is never shut down; the button follows once the rest are halted", !e.shutdowns.includes("u-xo") && e.shutdowns.length === 4 && e.resets.map((r) => r.type).join() === "PushPowerButton", JSON.stringify({ s: e.shutdowns, r: e.resets.map((r) => r.type) }));
		}
		{
			// no SITE_XO_UUID: the monitor runs, the overheat action refuses and says so (status and one push); observe still records
			const e = newEnv({ overheat: "act" }); e.xoUuid = null; const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 3); setSlot(e, 96); await step(e, h, 3);
			const s: any = h.status();
			check("loop: without SITE_XO_UUID nothing is shut down and no button pressed; status says why; one push each for the notice and the refusal",
				e.shutdowns.length === 0 && e.resets.length === 0 && s.xo_uuid_missing === true && /SITE_XO_UUID/.test(String(s.overheat_actions_disabled)) && pushed(e, 1, /SITE_XO_UUID is not set/) === 1 && pushed(e, 2, /NOT acting, SITE_XO_UUID/) === 1, JSON.stringify({ s: e.shutdowns, p: e.pushes.map((p) => p.text) }));
			const eo = newEnv({ overheat: "observe" }); eo.xoUuid = null; const ho = mk(eo);
			await ho.slowTick(); await step(eo, ho); setSlot(eo, 81); await step(eo, ho); setSlot(eo, 82); await step(eo, ho, 2);
			check("loop: without SITE_XO_UUID observe mode still records its would-act", (ho.status() as any).wouldAct.length === 1);
		}
		{
			// probe I: a well-formed SITE_XO_UUID that no VM in the fresh list carries (XO rebuilt, site.conf not updated): treated as missing
			const e = newEnv({ overheat: "act" }); e.xoUuid = "00000000-0000-4000-8000-0000000000ff"; const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 3); setSlot(e, 96); await step(e, h, 3);
			const s: any = h.status();
			check("loop: a stale SITE_XO_UUID (not in the VM list): nothing is shut down (XO is not the first victim), no button; status xo_uuid_not_found; one notice push and one refusal push",
				e.shutdowns.length === 0 && e.resets.length === 0 && s.xo_uuid_not_found === true && /matches no VM/.test(String(s.overheat_actions_disabled)) && pushed(e, 1, /matches no VM/) === 1 && pushed(e, 2, /NOT acting, SITE_XO_UUID is not found/) === 1, JSON.stringify({ s: e.shutdowns, st: s.xo_uuid_not_found, p: e.pushes.map((p) => p.text) }));
			const e2 = newEnv({ overheat: "act" }); const h2 = mk(e2);
			await h2.slowTick(); await step(e2, h2);
			check("loop: a correct SITE_XO_UUID is not flagged", (h2.status() as any).xo_uuid_not_found === false);
		}
		// Wave 2 (D): a flapping iLO must not repeat emergencies or would-act records
		{
			const e = newEnv({ overheat: "observe" });
			e.vms = [{ uuid: "u-xo", name: "orch", ip: XO, running: true, tags: [] }, { uuid: "u-lab", name: "lab-a", ip: "192.0.2.21", running: true, tags: [] }];
			const h = mk(e);
			await h.slowTick(); await step(e, h);
			for (const t of e.thermal.Temperatures) if (t.Name === "02-CPU 1") t.CurrentReading = 64; // 91 % of 70 C: critical
			await step(e, h, 2);
			for (let i = 0; i < 20; i++) { e.iloFail = i % 2 === 0 ? new IloError("timeout", "slow") : null; await step(e, h); }
			check("loop: a CPU sensor critical with the iLO failing every other tick for 10 min gives exactly ONE emergency push", e.pushes.filter((p) => p.prio === 2).length === 1, JSON.stringify(e.pushes.filter((p) => p.prio === 2).map((p) => p.text)));
			check("loop: ... and one would-act record, one would-act push, one would-act LOG line", (h.status() as any).wouldAct.length === 1 && e.pushes.filter((p) => p.prio === 0).length === 1 && e.logs.filter((l) => /would act/.test(l)).length === 1, JSON.stringify({ w: (h.status() as any).wouldAct.length, p0: e.pushes.filter((p) => p.prio === 0).length, l: e.logs.filter((l) => /would act/.test(l)).length }));
		}
		// Wave 2 minors
		{
			const e = newEnv({ hung: "act" }); e.apTouched = true; const h = mk(e);
			await toForce(e, h); for (const v of e.vms) v.running = v.uuid === "u-xo"; back(e); await step(e, h, 14);
			check("loop A2: an autopilot switch changed by someone else meanwhile is NOT switched on again, and no 'on again' push", (h.status() as any).a2?.phase === "done" && e.apOn === 0 && pushed(e, 2, /on again/) === 0, JSON.stringify(e.pushes.map((p) => p.text).slice(-2)));
		}
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await toForce(e, h); for (const v of e.vms) v.running = v.uuid === "u-xo"; back(e); await step(e, h, 14);
			check("loop A2: a clean finish logs 'all recorded VMs started', not a failure reason", e.logs.some((l) => /recovery finished \(all recorded VMs started\)/.test(l)) && !e.logs.some((l) => /some VMs failed/.test(l)), JSON.stringify(e.logs.slice(-3)));
		}
		{
			// A2 in 'starting' with the list unreadable: bounded at 30 min, then failed with a push and the autopilot left off
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await toForce(e, h); for (const v of e.vms) v.running = v.uuid === "u-xo"; back(e);
			e.vmsFail = true; await step(e, h, 4);
			check("loop A2: starting phase reached while the VM list is unreadable (nothing started yet)", (h.status() as any).a2?.phase === "starting" && e.starts.length === 0, String((h.status() as any).a2?.phase));
			await step(e, h, 50); // 25 min
			check("loop A2: still waiting after 25 min of an unreadable list", (h.status() as any).a2?.phase === "starting");
			await step(e, h, 20);
			const s: any = h.status();
			check("loop A2: after 30 min of an unreadable list the recovery ends failed, one priority-2 push, the autopilot stays off", s.a2?.phase === "failed" && pushed(e, 2, /VM list has been unreadable/) === 1 && e.apEnabled === false && e.apOn === 0, JSON.stringify({ a2: s.a2?.phase, p: e.pushes.map((p) => p.text).slice(-2) }));
		}
		// Item 3: a missing state file after the monitor has run here is a state loss, not a first start
		{
			const e = newEnv({ hung: "act" });
			check("loop: a first start (no state, no marker) is not a state loss", (mk(e).status() as any).state_lost === undefined);
			const h = mk(e); await h.slowTick(); await step(e, h);
			rmSync(join(e.dir, "hardware-state.json"));
			const h2 = mk(e); await h2.settle();
			const s: any = h2.status();
			check("loop: a state file that is MISSING after earlier runs takes the state-loss path: breaker on, 24 h guard from now, owner told",
				s.breaker === true && !!s.state_lost && !!s.last_reset_from_state_loss && s.lastResetAt === s.last_reset_from_state_loss && (e.notes.length + e.logs.filter((l) => /state/i.test(l)).length) >= 1, JSON.stringify({ b: s.breaker, l: s.state_lost, n: e.notes, g: e.logs }));
			silentHost(e); await h2.slowTick(); await step(e, h2, 45);
			check("loop: ... and no reset follows however long the host is silent", e.resets.length === 0);
		}
		// Item 4: critical findings are emergencies; would-act pushes and nothing else bypass the hourly limit; stale needs two ticks
		{
			const e = newEnv({ overheat: "observe" }); const h = mk(e);
			await h.slowTick(); await step(e, h); setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 2);
			check("loop: a critical finding is pushed at priority 2 (emergency)", e.pushes.filter((p) => p.prio === 2).length === 1 && e.pushes.filter((p) => p.prio === 1 && /ctrl|controller/i.test(p.text)).length === 1, JSON.stringify(e.pushes.map((p) => [p.prio, p.text])));
			check("loop: the would-act push (priority 0) bypasses the hourly limit; the alert push does not", e.pushes.filter((p) => p.prio === 0).every((p) => p.unlimited) && e.pushes.filter((p) => p.prio === 0).length === 1 && e.pushes.filter((p) => p.prio === 1).every((p) => !p.unlimited), JSON.stringify(e.pushes));
		}
		{
			const e = newEnv({ overheat: "observe" }); const h = mk(e);
			await h.slowTick(); await step(e, h);
			e.iloFail = new IloError("timeout", "the iLO did not answer within 20 s"); await step(e, h);
			check("loop: a stale finding is not pushed on its first tick", e.pushes.filter((p) => p.prio === 1).length === 0, JSON.stringify(e.pushes));
			await step(e, h);
			check("loop: ... and is pushed once on the second consecutive tick", e.pushes.filter((p) => p.prio === 1).length === 1, JSON.stringify(e.pushes));
			await step(e, h, 3);
			check("loop: ... and not again while it lasts", e.pushes.filter((p) => p.prio === 1).length === 1);
			e.iloFail = null; await step(e, h); e.iloFail = new IloError("timeout", "x"); await step(e, h);
			check("loop: a stale source that recovers in between starts its count again (one tick is not pushed)", e.pushes.filter((p) => p.prio === 1).length === 1, JSON.stringify(e.pushes));
		}
		// Item 5: A2's recovery switches the autopilot off while the host boots, and switches it on again only after a clean finish
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await toForce(e, h); await step(e, h, 2);
			check("loop A2: the autopilot is switched off when the recovery starts (host booting)", e.autopilotOff === 1 && e.apEnabled === false && (h.status() as any).a2?.phase === "booting", JSON.stringify({ off: e.autopilotOff, a2: (h.status() as any).a2?.phase }));
			for (const v of e.vms) v.running = v.uuid === "u-xo";
			back(e); await step(e, h, 12);
			check("loop A2: after every recorded VM started the autopilot is switched on again (it was on before), with a push", (h.status() as any).a2?.phase === "done" && e.apOn === 1 && e.apEnabled === true && pushed(e, 2, /autopilot.*on again/i) === 1, JSON.stringify({ on: e.apOn, p: e.pushes.map((p) => p.text).slice(-3) }));
		}
		{
			const e = newEnv({ hung: "act" }); e.apEnabled = false; const h = mk(e);
			await toForce(e, h); for (const v of e.vms) v.running = v.uuid === "u-xo"; back(e); await step(e, h, 14);
			check("loop A2: an autopilot that was already off is left off at the end", (h.status() as any).a2?.phase === "done" && e.apOn === 0 && e.apEnabled === false);
		}
		{
			const e = newEnv({ hung: "act" }); const h = mk(e);
			await toForce(e, h); for (const v of e.vms) v.running = v.uuid === "u-xo"; back(e);
			for (const t of e.thermal.Temperatures) if (t.Name === "02-CPU 1") t.CurrentReading = 62; // alert: the starts stop
			await step(e, h, 8);
			check("loop A2: starts stopped at a hardware alert: the autopilot stays OFF and the owner is told so", (h.status() as any).a2?.phase === "done" && e.apOn === 0 && e.apEnabled === false && pushed(e, 2, /autopilot.*(left|stays).*off/i) >= 1, JSON.stringify(e.pushes.map((p) => p.text).slice(-3)));
		}
		{
			const e = newEnv({ hung: "act" }); e.healthPass = false; const h = mk(e);
			await toForce(e, h); for (const v of e.vms) v.running = v.uuid === "u-xo"; back(e); await step(e, h, 8);
			check("loop A2: host-health failing after the restart: the autopilot stays OFF and the owner is told so", (h.status() as any).a2?.phase === "failed" && e.apOn === 0 && e.apEnabled === false && pushed(e, 2, /autopilot.*(left|stays).*off/i) >= 1, JSON.stringify(e.pushes.map((p) => p.text).slice(-3)));
		}
		// ---- Wave 1.1: the history store (metrics-wire.ts hwSamples; Review Focus 1 and 2) ----
		{
			const e = newEnv(); e.metrics = { samples: [], marks: [], throws: false }; e.power = json("power-metered.json"); e.dom0 = ctrlTemp(47);
			const h = mk(e); await h.slowTick(); await h.settle(); await step(e, h);
			const at1 = e.t;
			const got = (n: string) => e.metrics!.samples.filter((x) => x.series === n && x.at === at1).map((x) => x.value);
			// thermal-normal: inlet 23, CPUs 40/40, PCI 4 slot sensor 45, PCI zones 24..26, fans 41/0/41; dom0-ok's ssacli says the controller's own temperature.
			const ctrlFresh = parseDom0(e.dom0).ctrl?.tempC; // 47, apart from the slot sensor's 45
			// Final-review M4: the missing fan (Fan 2, reading 0, health Critical) adds NO hw.fan.2 sample (it was stored as 0 %).
			check("metrics wiring: a hardware tick fixture adds hw.inlet/cpu1/cpu2/ctrl/ctrl.slot/pcizone.max/fan.N, and nothing for the missing fan",
				got("hw.inlet")[0] === 23 && got("hw.cpu1")[0] === 40 && got("hw.cpu2")[0] === 40 && got("hw.pcizone.max")[0] === 26
				&& got("hw.fan.1")[0] === 41 && got("hw.fan.2").length === 0 && !e.metrics!.samples.some((x) => x.series === "hw.fan.2") && got("hw.fan.3")[0] === 41 && got("hw.ctrl").length === 1 && got("hw.ctrl")[0] === 47 && got("hw.ctrl.slot")[0] === 45 && ctrlFresh === 47,
				JSON.stringify(e.metrics!.samples.filter((x) => x.at === at1)));
			// The ssacli reading counted once: on the next tick only hw.ctrl.slot is written (set apart from ssacli's value).
			setSlot(e, 51); await step(e, h);
			const ctrl2 = e.metrics!.samples.filter((x) => x.series === "hw.ctrl.slot" && x.at === e.t).map((x) => x.value);
			const ctrl2s = e.metrics!.samples.filter((x) => x.series === "hw.ctrl" && x.at === e.t).length;
			check("metrics wiring: hw.ctrl is ssacli's FRESH temperature only, hw.ctrl.slot the slot sensor every tick (two sources, two series)", ctrlFresh !== 51 && JSON.stringify(ctrl2) === "[51]" && ctrl2s === 0, `${ctrlFresh} / ${JSON.stringify(ctrl2)} / ${ctrl2s}`);
			const watts = e.metrics!.samples.filter((x) => x.series === "hw.psu.watts");
			check("metrics wiring: parsePower's document keeps PowerConsumedWatts as hw.psu.watts (once per Power read; 0 is no reading)",
				watts.length === 1 && watts[0].value === 142 && powerWatts(json("power.json")) === null && powerWatts(json("power-metered.json")) === 142, JSON.stringify(watts));
			for (const t of e.thermal.Temperatures) if (t.Name === "02-CPU 1") t.CurrentReading = 0; // offline: parseThermal gives c null
			await step(e, h);
			const at3 = e.t;
			check("metrics wiring: a stale sensor (c:null) adds nothing for it", !e.metrics!.samples.some((x) => x.series === "hw.cpu1" && x.at === at3) && e.metrics!.samples.some((x) => x.series === "hw.cpu2" && x.at === at3));
			e.iloFail = new IloError("timeout", "the iLO did not answer within 20 s"); await step(e, h); e.iloFail = null;
			check("metrics wiring: a tick with the iLO unreadable stores no hw.* temperature (a gap stays a gap)", !e.metrics!.samples.some((x) => x.at === e.t && /^hw\.(inlet|cpu|pcizone|fan)/.test(x.series)));
			check("metrics wiring: the BIOS read answering 404 makes no marker (and is tried at most every 30 min)", e.metrics!.marks.length === 0 && e.biosReads === 1, `${e.biosReads}`);
		}
		{
			// The store throws on every call: the tick's findings still come out, its state is saved, nothing escapes.
			const e = newEnv({ overheat: "act" }); e.metrics = { samples: [], marks: [], throws: true }; const h = mk(e);
			await h.slowTick(); await h.settle(); await step(e, h);
			setSlot(e, 81); await step(e, h); setSlot(e, 82);
			let threw = false; try { await step(e, h); } catch { threw = true; }
			const s: any = h.status();
			check("metrics wiring: a throwing store never stops the hardware tick", !threw && s.findings.some((f: any) => f.key.startsWith("temp:") && f.level === "critical") && e.shutdowns.length === 4 && s.last_complete_tick === new Date(e.t).toISOString(), JSON.stringify(s.findings.map((f: any) => f.key)));
		}
		{
			// Markers from the monitor: an A1 episode opened (act), a BIOS ThermalConfig change (first sighting none, unchanged none).
			const e = newEnv({ overheat: "act" }); e.metrics = { samples: [], marks: [], throws: false }; e.bios = { ThermalConfig: "OptimalCooling", Other: 1 };
			const h = mk(e); await h.slowTick(); await h.settle(); await step(e, h);
			const first = e.metrics!.marks.length;
			e.t += 31 * 60_000; await h.slowTick(); await h.settle();
			const same = e.metrics!.marks.length;
			e.bios = { ThermalConfig: "Increased\u0007Cooling" + "x".repeat(60) };
			e.t += 10 * 60_000; await h.slowTick(); await h.settle();
			const early = e.metrics!.marks.length;
			e.t += 21 * 60_000; await h.slowTick(); await h.settle();
			const bios = e.metrics!.marks.filter((m) => m.kind === "bios");
			check("metrics wiring: a BIOS ThermalConfig change adds one bios marker; the first sighting, an unchanged value and a read within 30 min add none",
				first === 0 && same === 0 && early === 0 && bios.length === 1 && bios[0].label === `ThermalConfig OptimalCooling -> IncreasedCooling${"x".repeat(40 - 16)}`, JSON.stringify(e.metrics!.marks));
			setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h); await step(e, h, 2);
			const hw = e.metrics!.marks.filter((m) => m.kind === "hardware");
			check("metrics wiring: an A1 record opened adds one hardware marker", hw.length === 1 && /A1/.test(hw[0].label), JSON.stringify(hw));
		}
		{
			// An A2 record (NMI sent, act) adds one hardware marker; the hung scope in observe adds none.
			const e = newEnv({ hung: "act" }); e.metrics = { samples: [], marks: [], throws: false }; const h = mk(e);
			await h.slowTick(); await h.settle(); await step(e, h); silentHost(e); await step(e, h, 31);
			const hw = e.metrics!.marks.filter((m) => m.kind === "hardware");
			const o = newEnv(); o.metrics = { samples: [], marks: [], throws: false }; const ho = mk(o);
			await ho.slowTick(); await ho.settle(); await step(o, ho); silentHost(o); await step(o, ho, 31);
			check("metrics wiring: an A2 record opened (NMI) adds one hardware marker; observe adds none",
				e.resets.length === 1 && hw.length === 1 && /A2/.test(hw[0].label) && !o.metrics!.marks.some((m) => m.kind === "hardware"), JSON.stringify({ hw, o: o.metrics!.marks }));
		}
		{
			// Final-review I3: the A1 and A2 markers are written only AFTER the action has started (first clean shutdown, the NMI
			// request), in try/catch: a store whose mark() blocks (busy-waits 200 ms here) or throws neither delays nor prevents it.
			// One shared order log records the stubs' calls.
			const run = async (scope: "overheat" | "hung", markMode: "slow" | "throws") => {
				const e = newEnv(scope === "overheat" ? { overheat: "act" } : { hung: "act" });
				e.metrics = { samples: [], marks: [], throws: false };
				const order: string[] = [];
				const realMark = (m: { at: number; kind: string; label: string }) => {
					if (m.kind !== "hardware") return;
					order.push("mark");
					if (markMode === "throws") throw new Error("store locked");
					const until = Date.now() + 200; while (Date.now() < until) { /* a store blocked on a lock */ }
					e.metrics!.marks.push(m);
				};
				const origShutdowns = e.shutdowns, origResets = e.resets;
				e.shutdowns = new Proxy(origShutdowns, { get: (t, k) => (k === "push" ? (...a: string[]) => { order.push("shutdown"); return t.push(...a); } : (t as any)[k]) });
				e.resets = new Proxy(origResets, { get: (t, k) => (k === "push" ? (...a: any[]) => { order.push(`reset:${a[0]?.type}`); return t.push(...a); } : (t as any)[k]) });
				(e as any).markHook = realMark;
				const h = mk(e);
				await h.slowTick(); await h.settle(); await step(e, h);
				if (scope === "overheat") { setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h); await step(e, h, 2); }
				else { silentHost(e); await step(e, h, 31); }
				return { e, order };
			};
			const a1s = await run("overheat", "slow"), a1t = await run("overheat", "throws");
			const firstShut = (o: string[]) => o.indexOf("shutdown"), markAt = (o: string[]) => o.indexOf("mark");
			check("I3: the A1 marker is written after the clean shutdowns started (slow mark): order shutdown first, then mark, at the episode's open time",
				firstShut(a1s.order) === 0 && markAt(a1s.order) > firstShut(a1s.order) && a1s.e.shutdowns.length === 4 && a1s.e.metrics!.marks.filter((m) => m.kind === "hardware").length === 1
				&& a1s.e.metrics!.marks.find((m) => m.kind === "hardware")!.at < a1s.e.t, JSON.stringify(a1s.order));
			check("I3: a throwing mark() does not prevent the A1 shutdowns (all four guests, marker attempted after them)",
				a1t.e.shutdowns.length === 4 && firstShut(a1t.order) === 0 && markAt(a1t.order) > firstShut(a1t.order), JSON.stringify(a1t.order));
			const a2s = await run("hung", "slow"), a2t = await run("hung", "throws");
			check("I3: the A2 marker is written after the NMI request (slow or throwing mark): the NMI is sent either way",
				a2s.order.indexOf("reset:Nmi") === 0 && a2s.order.indexOf("mark") > 0 && a2t.order.indexOf("reset:Nmi") === 0 && a2t.order.indexOf("mark") > 0 && a2t.e.resets.length >= 1,
				JSON.stringify({ slow: a2s.order, throws: a2t.order }));
		}
		{
			// Observe mode never opens an A1 record, so it adds no hardware marker.
			const e = newEnv(); e.metrics = { samples: [], marks: [], throws: false }; const h = mk(e);
			await h.slowTick(); await h.settle(); await step(e, h);
			setSlot(e, 81); await step(e, h); setSlot(e, 82); await step(e, h, 3);
			check("metrics wiring: observe mode adds no hardware marker", !e.metrics!.marks.some((m) => m.kind === "hardware"), JSON.stringify(e.metrics!.marks));
		}
		// ---- Wave 1.1 task 3: trend rules (observe only: watch findings, never pushed) ----
		{
			const MIN_ = 60_000, T = 1_000_000_000_000;
			const ser = (vals: (number | null)[], everyMs: number, last = T): [number, number | null][] => vals.map((v, i) => [last - (vals.length - 1 - i) * everyMs, v]);
			// 48 -> 59 C over 12 minutes (13 points a minute apart)
			const up = ser([48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 58, 59], MIN_);
			const a = trendFindings({ ctrl: up, inlet: [] }, T);
			check("trend: controller 48 -> 59 C in 12 min gives trend:ctrl watch", a.length === 1 && a[0].key === "trend:ctrl" && a[0].level === "watch" && a[0].text === "controller +11 C in 12 min", JSON.stringify(a));
			const b = trendFindings({ ctrl: ser([48, 49, 50, 51, 52, 53, 54, 55], 2 * MIN_), inlet: [] }, T);
			check("trend: 48 -> 55 C gives nothing", b.length === 0, JSON.stringify(b));
			const gapSer: [number, number | null][] = [[T - 14 * MIN_, 48], [T - 13 * MIN_, 48], [T - 3 * MIN_, 58], [T - 2 * MIN_, 59], [T, 59]];
			check("trend: a rise across a gap (no samples for 10 min) gives nothing", trendFindings({ ctrl: gapSer, inlet: [] }, T).length === 0);
			const nullGap: [number, number | null][] = [[T - 12 * MIN_, 48], [T - 6 * MIN_, null], [T - 5 * MIN_, 57], [T, 59]];
			check("trend: a null (break) between the minimum and the latest point gives nothing; the run after it counts alone", trendFindings({ ctrl: nullGap, inlet: [] }, T).length === 0);
			const afterNull: [number, number | null][] = [[T - 12 * MIN_, 40], [T - 8 * MIN_, null], [T - 7 * MIN_, 48], [T - 3 * MIN_, 55], [T, 59]];
			const an = trendFindings({ ctrl: afterNull, inlet: [] }, T);
			check("trend: the minimum is taken inside the contiguous run after the last break (+11 C in 7 min)", an.length === 1 && an[0].text === "controller +11 C in 7 min", JSON.stringify(an));
			const old = ser([40, 60], 20 * MIN_);
			check("trend: points older than 15 min are outside the window", trendFindings({ ctrl: old, inlet: [] }, T).length === 0);
			const inl = trendFindings({ ctrl: [], inlet: ser([22, 24, 26, 27.6], 4 * MIN_) }, T);
			check("trend: inlet +5 C or more in 15 min gives trend:inlet watch with whole numbers and the minutes rounded up",
				inl.length === 1 && inl[0].key === "trend:inlet" && inl[0].level === "watch" && inl[0].text === "inlet +6 C in 12 min", JSON.stringify(inl));
			check("trend: a trailing null (silent sensor now) gives nothing", trendFindings({ ctrl: [[T - 5 * MIN_, 40], [T, null]], inlet: [] }, T).length === 0);

			// Fix round 1: two sources never mix, and hysteresis. Mixed fixture: ssacli 60 C every 10th tick (hw.ctrl, not read by
			// the rule), slot sensor 45 C every tick (hw.ctrl.slot): the rule sees 45 flat and raises nothing.
			{
				const slotFlat = ser(Array(31).fill(45), 30_000);
				check("trend: mixed sources (ssacli 60 C every 10th tick, slot sensor 45 C) raise no trend:ctrl", trendFindings({ ctrl: slotFlat, inlet: [] }, T, {}).length === 0);
				const real = trendFindings({ ctrl: ser([48, 50, 52, 54, 56, 57, 58, 59], MIN_), inlet: [] }, T, {});
				check("trend: a real slot rise of 48 to 59 C raises trend:ctrl", real.length === 1 && real[0].key === "trend:ctrl", JSON.stringify(real));
				// Hovering between 9 and 11 C for 20 minutes, a tick every 30 s: one Watch item (always present, raised once).
				const st: TrendState = {}; let raised = 0, present = 0, ticks = 0;
				for (let k = 0; k <= 40; k++) {
					const now = T + k * 30_000, wob = 9 + (k % 5) * 0.5; // 9 .. 11
					const pts: [number, number | null][] = [[now - 10 * MIN_, 40], [now - 5 * MIN_, 40], [now, 40 + wob]];
					const had = !!st["trend:ctrl"]; const f = trendFindings({ ctrl: pts, inlet: [] }, now, st);
					if (k >= 2) { ticks++; if (f.length) present++; }
					if (!had && f.length) raised++;
				}
				check("trend: a rise hovering between 9 and 11 C for 20 min gives the finding once, standing", raised === 1 && present === ticks, JSON.stringify({ raised, present, ticks }));
				// Then a drop below 7 C: held for 5 min, cleared after.
				let t0 = T + 40 * 30_000, held = true, gone = false;
				for (let k = 1; k <= 12; k++) {
					const now = t0 + k * 30_000, f = trendFindings({ ctrl: [[now - 10 * MIN_, 40], [now - 5 * MIN_, 40], [now, 45]], inlet: [] }, now, st);
					if (k < 10 && !f.length) held = false; // 4.5 min in: still held
					if (k >= 11 && !f.length) gone = true; // 5.5 min in: cleared
				}
				check("trend: after a drop below 7 C for 5 minutes the finding clears (and is held until then)", held && gone && !st["trend:ctrl"], JSON.stringify({ held, gone }));
			}
			// Wired into the tick: a history with a 11 C rise appears in the status findings, as watch, with no push; the store
			// is asked for the two raw series only, 15 minutes back, at most 60 points.
			const e = newEnv(); e.metrics = { samples: [], marks: [], throws: false }; const h = mk(e);
			await h.slowTick(); await h.settle(); await step(e, h);
			const tick = e.t + 30_000;
			e.metrics.hist = { "hw.ctrl.slot": ser([48, 55, 59], 4 * MIN_, tick - 30_000), "hw.inlet": ser([22, 22, 23], 4 * MIN_, tick - 30_000) };
			const before = e.pushes.length; await step(e, h);
			const f = (h.status() as any).findings.filter((x: any) => x.key.startsWith("trend:"));
			const q = e.metrics.queries![e.metrics.queries!.length - 1];
			check("trend: findings are watch only and never pushed (the sender records nothing for them)",
				f.length === 1 && f[0].key === "trend:ctrl" && f[0].level === "watch" && /^controller \+11 C in 8 min$/.test(f[0].text) && e.pushes.length === before, JSON.stringify({ f, pushes: e.pushes.slice(before) }));
			check("trend: the tick asks the store for hw.ctrl.slot and hw.inlet only, 15 min raw, at most 60 points",
				JSON.stringify(q.series) === JSON.stringify(["hw.ctrl.slot", "hw.inlet"]) && q.to - q.from === 15 * MIN_ && q.maxPoints === 60, JSON.stringify(q));
			// Roadmap 3.6 (Explain this): the finding's FIRST appearance is one `trend` marker, with the peak in whole C; five more
			// ticks of the same finding add none, a clear adds none, a second episode adds one.
			const trendMarks = () => e.metrics!.marks.filter((x) => x.kind === "trend");
			for (let i = 0; i < 4; i++) { e.metrics.hist = { "hw.ctrl.slot": ser([48, 55, 59.4], 4 * MIN_, e.t), "hw.inlet": ser([22, 22, 23], 4 * MIN_, e.t) }; await step(e, h); }
			check("trend marker: the finding present for 5 ticks writes exactly one trend marker, in fixed words with the peak",
				trendMarks().length === 1 && trendMarks()[0].label === "controller +11 C in 8 min (peak 59 C)", JSON.stringify(trendMarks()));
			// Flat for 11 minutes of ticks: the rise is below the clear line for over 5 min, the finding clears, nothing is written.
			for (let i = 0; i < 24; i++) { e.metrics.hist = { "hw.ctrl.slot": ser([50, 50, 50], 4 * MIN_, e.t), "hw.inlet": ser([22, 22, 22], 4 * MIN_, e.t) }; await step(e, h); }
			check("trend marker: clearing the finding writes none", trendMarks().length === 1 && !(h.status() as any).findings.some((x: any) => x.key === "trend:ctrl"), JSON.stringify(trendMarks()));
			e.metrics.hist = { "hw.ctrl.slot": ser([48, 55, 61], 4 * MIN_, e.t), "hw.inlet": ser([22, 22, 23], 4 * MIN_, e.t) }; await step(e, h);
			check("trend marker: a second episode after a clear writes a second marker",
				trendMarks().length === 2 && trendMarks()[1].label === "controller +13 C in 8 min (peak 61 C)", JSON.stringify(trendMarks()));
			e.metrics.hist = { "hw.ctrl.slot": ser([50, 50, 50], 4 * MIN_, e.t), "hw.inlet": ser([20, 22, 26.4], 4 * MIN_, e.t) }; await step(e, h);
			check("trend marker: the inlet series says inlet, with its own peak", trendMarks().some((x) => x.label === "inlet +6 C in 8 min (peak 26 C)"), JSON.stringify(trendMarks()));
			// Skipped quietly: store not ok, no store, a store without query, a throwing query.
			const n = newEnv(); n.metrics = { samples: [], marks: [], throws: false, healthy: false, hist: e.metrics.hist }; const hn = mk(n);
			await hn.slowTick(); await hn.settle(); await step(n, hn, 2);
			check("trend: a store that is not ok is skipped quietly (no query, no finding)", !(n.metrics.queries?.length) && !(hn.status() as any).findings.some((x: any) => x.key.startsWith("trend:")));
			const z = newEnv(); const hz = mk(z); await hz.slowTick(); await hz.settle(); await step(z, hz, 2);
			check("trend: no store at all gives no trend finding", !(hz.status() as any).findings.some((x: any) => x.key.startsWith("trend:")));
			const w = newEnv(); w.metrics = { samples: [], marks: [], throws: false, hist: e.metrics.hist }; const hw_ = mk(w);
			await hw_.slowTick(); await hw_.settle(); await step(w, hw_);
			const bad = (w.metrics as any); w.metrics.hist = { "hw.ctrl.slot": null as any };
			let threw = false; try { await step(w, hw_); } catch { threw = true; }
			check("trend: a query that fails inside the store never stops the tick", !threw && (hw_.status() as any).last_complete_tick === new Date(w.t).toISOString() && bad === w.metrics);
		}
		// ---- status shape (ruling 2) and the CHANGES.md row formatter ----
		{
			const e = newEnv(); const h = mk(e); await h.slowTick(); await step(e, h);
			const s: any = h.status();
			const keys = ["running", "config", "scopes", "readings", "findings", "baseline", "a1", "a2", "lastResetAt", "breaker", "wouldAct", "stale"];
			check("loop: status() carries the ruling-2 fields", keys.every((k) => k in s) && Array.isArray(s.findings) && Array.isArray(s.stale) && typeof s.scopes.overheat.observedTicks === "number", keys.filter((k) => !(k in s)).join(","));
			check("loop: the slow sources are not stale after a good slow read", s.stale.length === 0, JSON.stringify(s.stale));
		}
		const row = changesRow("Overheat | shut\nguests", "vmh host", "start them again", new Date(2026, 11, 8, 9, 5));
		check("changesmd: one table row, local date and time, pipes escaped, one line", row === "| 2026-12-08 09:05 | Overheat \\| shut guests | vmh host | start them again |", row);
	} finally {
		for (const d of dirs) { try { chmodSync(d, 0o700); } catch {} rmSync(d, { recursive: true, force: true }); }
	}
	await pushSelftest(check);
}

// ---- push.ts (task 6): the Pushover sender, with a fake curl; no network, no Keychain ----
async function pushSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const TOKEN = "tok-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", USER = "usr-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
	const KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
	const sv = ["192.0.2.7", "vm-alpha", "host-01"];
	const t = pushText("vm-alpha at 192.0.2.7 mac 02:00:00:00:00:01 see https://x.example/p now on host-01", sv);
	check("push: pushText removes an address, a VM name, a MAC and a link", !/192\.0\.2|vm-alpha|02:00|x\.example|host-01/.test(t) && t.includes("[vm]") && t.includes("[host]"), t);
	check("push: pushText clips 300 characters to 200 and drops line breaks", pushText("a".repeat(300), []).length === 200 && !/\n/.test(pushText("a\nb", [])));
	check("push: a short VM name only matches as a whole word", pushText("xo and next", ["xo"]) === "[vm] and next", pushText("xo and next", ["xo"]));
	check("push: the domain and any name under it become [host] (not '[vm].domain')", pushText("xo.lab.example down; lab.example; a.b.lab.example ok; notlab.example", ["xo"], ["lab.example"]) === "[host] down; [host]; [host] ok; notlab.example", pushText("xo.lab.example down; lab.example; a.b.lab.example ok; notlab.example", ["xo"], ["lab.example"]));
	check("push: names seeded from keep_running are scrubbed before any vms() read, and merge with the vms() names",
		pushText("vm-seed and vm-live down", vmNamesForScrub([], ["vm-seed", "vm-live"])) === "[vm] and [vm] down" && vmNamesForScrub(["a"], ["a", "b"]).join() === "a,b" && vmNamesForScrub([], []).length === 0);
	{
		const macs: string[] = [];
		const p = createPush({ secret: async () => null, run: async () => ({ code: 0, out: "200", err: "" }), mac: async (ti, x) => { macs.push(`${ti}|${x}`); }, logmd: async () => {}, siteValues: () => ["host-01"], siteDomains: () => ["lab.example"], now: () => 1 });
		await p.send(1, "host-01.lab.example", "xo.lab.example down");
		await p.send(1, "", "x");
		check("push: title and text lose the domain on the Mac fallback too", macs[0] === "[host]|[host] down", macs[0]);
		check("push: an empty title is 'Host monitor', never the host name", macs[1] === "Host monitor|x", macs[1]);
	}
	type Call = { cmd: string; args: string[]; input: string };
	const mkEnv = (items: Record<string, string>, curl: (c: Call) => { code: number; out: string } = () => ({ code: 0, out: "200" })) => {
		const calls: Call[] = [], macs: string[] = [], logs: string[] = [];
		let clock = 1_000_000;
		const p = createPush({
			secret: async (n) => items[n] ?? null,
			run: async (cmd, args, opts) => { const c = { cmd, args, input: opts?.input ?? "" }; calls.push(c); const r = curl(c); return { code: r.code, out: r.out, err: "" }; },
			mac: async (ti, x) => { macs.push(`${ti}|${x}`); }, logmd: async (x) => { logs.push(x); }, siteValues: () => sv, now: () => clock,
		});
		return { p, calls, macs, logs, tick: (ms: number) => { clock += ms; } };
	};
	const fields = (input: string) => Object.fromEntries([...input.matchAll(/^form-string = "(.*)"$/gm)].map((m) => { const i = m[1].indexOf("="); return [m[1].slice(0, i), m[1].slice(i + 1)]; }));
	// 1. a normal push: fields on stdin, secrets never on the command line
	{
		const e = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER });
		const r = await e.p.send(1, "Host monitor", "Fan 3 failed on vm-alpha");
		const c = e.calls[0], f = fields(c?.input ?? "");
		check("push: a good send is 'sent' with token, user, priority, title and scrubbed message on stdin", r === "sent" && f.token === TOKEN && f.user === USER && f.priority === "1" && f.message === "Fan 3 failed on [vm]" && !("encrypted" in f), JSON.stringify(f).replace(TOKEN, "T").replace(USER, "U"));
		check("push: the curl argv never contains the token or the user key and uses -K -", !!c && !c.args.join(" ").includes(TOKEN) && !c.args.join(" ").includes(USER) && c.args.includes("-K") && c.args.includes("--max-time") && c.args.includes("https://api.pushover.net/1/messages.json"), c?.args.join(" "));
		check("push: no E2E key means one LOG line (once an hour), not two", e.logs.length === 1 && /not configured/.test(e.logs[0]), JSON.stringify(e.logs));
		await e.p.send(1, "Host monitor", "again");
		check("push: the E2E-not-configured line is not repeated within the hour", e.logs.length === 1, JSON.stringify(e.logs));
		e.tick(3_600_001); await e.p.send(1, "Host monitor", "later");
		check("push: ... and comes again after an hour", e.logs.length === 2, JSON.stringify(e.logs));
	}
	// 2. quotes and backslashes are escaped, a line break in a secret is refused
	{
		const e = mkEnv({ PUSHOVER_APP_TOKEN: 'a"b\\c', PUSHOVER_USER_KEY: USER });
		await e.p.send(0, "T", "x");
		check("push: quote and backslash in a value are escaped for curl's config", /^form-string = "token=a\\"b\\\\c"$/m.test(e.calls[0]?.input ?? ""), e.calls[0]?.input.slice(0, 60));
		const bad = mkEnv({ PUSHOVER_APP_TOKEN: "ab\ncd", PUSHOVER_USER_KEY: USER });
		const r = await bad.p.send(0, "T", "x");
		check("push: a token with a line break is refused, nothing is run, the Mac shows it", r === "mac" && bad.calls.length === 0 && bad.macs.length === 1);
	}
	// 3. priority 2 adds retry and expire; rate limit of 6 non-emergency per rolling hour
	{
		const e = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER });
		const f2 = async () => { await e.p.send(2, "T", "emergency"); return fields(e.calls[e.calls.length - 1].input); };
		const f = await f2();
		check("push: priority 2 carries retry=60 and expire=3600", f.priority === "2" && f.retry === "60" && f.expire === "3600", JSON.stringify({ p: f.priority, r: f.retry, x: f.expire }));
		const n0 = e.calls.length;
		const rs: string[] = [];
		for (let i = 0; i < 7; i++) rs.push(await e.p.send(1, "T", `m${i}`));
		check("push: the seventh normal send in an hour is 'limited' and goes to the Mac", rs.slice(0, 6).every((x) => x === "sent") && rs[6] === "limited" && e.calls.length === n0 + 6 && e.macs.length === 1, rs.join(","));
		const r2 = await e.p.send(2, "T", "still urgent");
		check("push: a priority-2 send after the limit is still sent", r2 === "sent");
		const rU = await e.p.send(0, "T", "would-act", { unlimited: true });
		check("push: an 'unlimited' priority-0 send (a would-act) after the limit is still sent, not diverted to the Mac", rU === "sent" && e.macs.length === 1, rU);
		check("push: the rate-limit LOG line is written once", e.logs.filter((l) => /rate limit/.test(l)).length === 1, JSON.stringify(e.logs));
		e.tick(3_600_001);
		check("push: normal sends work again after the hour", (await e.p.send(1, "T", "m")) === "sent");
	}
	// 3b. W0.4: over the hourly limit the text is queued, and ONE merged push "and N more: <first two>" follows at the next
	// slot or 15 minutes after the first queued item (whichever is first), at most one per 15 minutes, never counted as
	// more than one over the limit, never touching emergencies. The clock is injected: no real waiting.
	{
		const e = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER });
		const rs: string[] = [];
		for (let i = 0; i < 9; i++) rs.push(await e.p.send(0, `title ${i}`, `alert number ${i}`));
		const sentNow = e.calls.length;
		check("merge: 9 normal pushes in an hour give 6 sent now and 3 queued ('limited', still shown on the Mac)", rs.slice(0, 6).every((x) => x === "sent") && rs.slice(6).every((x) => x === "limited") && sentNow === 6 && e.macs.length === 3, rs.join(","));
	e.tick(14 * 60_000);
	await e.p.flush();
	check("merge: nothing merged before the 15 minutes are up", e.calls.length === 6);
	e.tick(61_000); await e.p.flush();
	const m = e.calls.length === 7 ? fields(e.calls[6].input) : {};
	check("merge: after 15 minutes ONE push 'and 3 more: <first two>' (priority 0)", e.calls.length === 7 && m.priority === "0" && m.message === "and 3 more: title 6; title 7", JSON.stringify(m.message));
	await e.p.flush(); e.tick(60_000); await e.p.flush();
	check("merge: the queue is empty afterwards: no second merged push", e.calls.length === 7);
	// one merged push per 15 minutes, and at most one over the six-an-hour limit
	await e.p.send(0, "late a", "x"); await e.p.send(0, "late b", "x"); e.tick(16 * 60_000); await e.p.flush();
	check("merge: a second merged push within the same hour would be a second push over the limit: it waits for a free slot", e.calls.length === 7);
	e.tick(3_600_001); await e.p.flush();
	check("merge: once the hour has passed the waiting items go out merged", e.calls.length === 8 && fields(e.calls[7].input).message === "and 2 more: late a; late b", JSON.stringify(e.calls.length));
	// emergencies and unlimited sends are untouched and never queued
	const e2 = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER });
	for (let i = 0; i < 8; i++) await e2.p.send(0, `n${i}`, "free text");
	const r2 = await e2.p.send(2, "T", "urgent"), rU = await e2.p.send(1, "T", "contain", { unlimited: true });
	e2.tick(16 * 60_000); await e2.p.flush();
	const prios = e2.calls.map((c) => fields(c.input).priority);
	check("merge: an emergency and an unlimited send go out at once and are not part of the merge", r2 === "sent" && rU === "sent" && prios.slice(6, 8).join() === "2,1" && fields(e2.calls[8].input).message === "and 2 more: n6; n7" && e2.calls.length === 9, prios.join());
	// when the slot opens before the 15 minutes (the oldest push ages out), the merge goes then
	const e3 = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER });
	for (let i = 0; i < 6; i++) { await e3.p.send(0, "T", `s${i}`); e3.tick(9 * 60_000); }
	await e3.p.send(0, "queued one", "free text"); // 54 minutes after the first
	e3.tick(7 * 60_000); await e3.p.flush(); // the first push is now over an hour old: a slot is free
	check("merge: a free slot sends the merge at once, not after 15 minutes", e3.calls.length === 7 && fields(e3.calls[6].input).message === "and 1 more: queued one", JSON.stringify(e3.calls.length));
	// the race: while a merged push is in flight, two concurrent normal sends must not take the hour past 7
	{
		let release: () => void = () => {}; const gate = new Promise<void>((r) => { release = r; });
		let held = false;
		const e4 = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER }, () => ({ code: 0, out: "200" }));
		const slow = createPush({ secret: async (n) => (n === "PUSHOVER_APP_TOKEN" ? TOKEN : n === "PUSHOVER_USER_KEY" ? USER : null), run: async (cmd, args, opts) => { const c = { cmd, args, input: opts?.input ?? "" }; e4.calls.push(c); if (fields(c.input).message?.startsWith("and ") && !held) { held = true; await gate; } return { code: 0, out: "200", err: "" }; },
			mac: async () => {}, logmd: async () => {}, siteValues: () => sv, now: () => 1_000_000 + clockSlow.t });
		const clockSlow = { t: 0 };
		for (let i = 0; i < 8; i++) await slow.send(0, `r${i}`, "x"); // 6 sent, 2 queued
		clockSlow.t = 16 * 60_000;
		const merging = slow.flush(); // in flight (held in curl)
		await new Promise((r) => setImmediate(r));
		const rr = await Promise.all([slow.send(0, "a", "x"), slow.send(0, "b", "x")]);
		release(); await merging;
		const normal = e4.calls.length; // 6 sent + the merged push; nothing else may have gone out
		check("merge: two concurrent sends during an in-flight merged push do not take the hour past 7 (the merge's slot is counted first)", rr.every((x) => x === "limited") && normal === 7, `${rr.join()} ${normal}`);
	}
	}
	// 4. missing items, HTTP and curl failures: Mac fallback, LOG once an hour
	{
		const e = mkEnv({ PUSHOVER_USER_KEY: USER });
		const a = await e.p.send(1, "T", "x"), b = await e.p.send(1, "T", "y");
		check("push: missing PUSHOVER_APP_TOKEN gives 'mac', the Mac is told each time, LOG.md once across two calls", a === "mac" && b === "mac" && e.macs.length === 2 && e.logs.length === 1 && e.calls.length === 0, JSON.stringify(e.logs));
		const e2 = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER }, () => ({ code: 7, out: "" }));
		check("push: a failing curl gives 'mac'", (await e2.p.send(1, "T", "x")) === "mac" && e2.macs.length === 1);
		const e3 = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER }, () => ({ code: 0, out: "500" }));
		const rr = [await e3.p.send(1, "T", "x"), await e3.p.send(1, "T", "y")];
		check("push: HTTP 500 gives 'mac' and one LOG line for the two ticks", rr.join() === "mac,mac" && e3.logs.filter((l) => /HTTP 500/.test(l)).length === 1, JSON.stringify(e3.logs));
		const e4 = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER });
		const thrower = createPush({ secret: async () => { throw new Error("keychain locked"); }, run: async () => ({ code: 0, out: "200", err: "" }), mac: async () => { throw new Error("no osascript"); }, logmd: async () => { throw new Error("disk"); }, siteValues: () => [] });
		check("push: a throwing Keychain, Mac and log never throw out of send()", (await thrower.send(1, "T", "x")) === "mac" && !!e4);
	}
	// 5. end-to-end encryption: decrypt what was sent with the documented scheme
	{
		const decrypt = (b64: string) => {
			const raw = Buffer.from(b64, "base64"), key = Buffer.from(KEY, "hex");
			const iv = raw.subarray(0, 16), mac = raw.subarray(raw.length - 32), ct = raw.subarray(16, raw.length - 32);
			const want = createHmac("sha256", key).update(Buffer.concat([iv, ct])).digest();
			const d = createDecipheriv("aes-256-cbc", key, iv);
			return { macOk: want.equals(mac), plain: gunzipSync(Buffer.concat([d.update(ct), d.final()])).toString("utf8") };
		};
		const e = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER, PUSHOVER_E2E_KEY: KEY });
		const r = await e.p.send(1, "Host monitor", "Fan 3 failed on vm-alpha");
		const f = fields(e.calls[0].input);
		const dm = decrypt(f.message), dt = decrypt(f.title);
		check("push: with a key, encrypted=1 and message and title decrypt (gzip, AES-256-CBC, HMAC-SHA256 over IV+ciphertext) to the scrubbed text",
			r === "sent" && f.encrypted === "1" && dm.macOk && dt.macOk && dm.plain === "Fan 3 failed on [vm]" && dt.plain === "Host monitor" && f.priority === "1" && !("url" in f), JSON.stringify({ r, enc: f.encrypted, dm, dt }));
		check("push: the key is not in the argv, the stdin or the LOG, and no 'not configured' line is written", !e.calls[0].args.join(" ").includes(KEY) && !e.calls[0].input.includes(KEY) && e.logs.length === 0, JSON.stringify(e.logs));
		check("push: e2eEncrypt is random per call (IV) and refuses a short key", e2eEncrypt("a", KEY) !== e2eEncrypt("a", KEY) && (() => { try { e2eEncrypt("a", "abcd"); return false; } catch { return true; } })());
		const bad = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER, PUSHOVER_E2E_KEY: "tooshort" });
		await bad.p.send(1, "T", "x");
		check("push: a malformed E2E key sends unencrypted and says so once", fields(bad.calls[0].input).encrypted === undefined && bad.logs.length === 1 && /not 64 hex/.test(bad.logs[0]) && !bad.logs[0].includes("tooshort"), JSON.stringify(bad.logs));
		// emergency refused when encrypted: repeated unencrypted, logged; non-emergency refusal is NOT downgraded
		const em = mkEnv({ PUSHOVER_APP_TOKEN: TOKEN, PUSHOVER_USER_KEY: USER, PUSHOVER_E2E_KEY: KEY }, (c) => ({ code: 0, out: /encrypted=1/.test(c.input) ? "400" : "200" }));
		const er = await em.p.send(2, "T", "Host hung");
		check("push: an encrypted priority-2 push the API refuses is repeated unencrypted and logged",
			er === "sent" && em.calls.length === 2 && fields(em.calls[1].input).encrypted === undefined && fields(em.calls[1].input).message === "Host hung" && em.logs.some((l) => /sent unencrypted \(emergency\)/.test(l)), JSON.stringify(em.logs));
		const nr = await em.p.send(1, "T", "Fan");
		check("push: a refused encrypted NORMAL push is not downgraded (Mac instead)", nr === "mac" && em.calls.length === 3 && em.macs.length === 1);
	}
}
