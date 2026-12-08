// hardware-selftest.ts: the hardware monitor's parsers and rules (hw-rules.ts, phase 12), tested on fixtures made from
// read-only captures of the iLO and hand-built dom0 output, with every site value replaced (fixtures/hardware/).
// Called from broker.ts --selftest; prints through its check(). Never touches the host, the iLO or the live state.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	controllerSlotSensor, DEFAULT_HW_CONFIG, evaluate, parseDom0, parseLogPage, parsePower, parseSystem, parseThermal, pctOfCritical,
	type Baseline, type Ctrl, type Finding, type LogEntry, type Prev, type Readings,
} from "./hw-rules.ts";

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
}
