// hw-rules.ts: the hardware monitor's parsers and detection rules (phase 12). Pure code: no clock reads, no network,
// no files. The readings come from the iLO's Redfish API (Thermal, System, Power, IML, IEL) and from a fixed read-only
// dom0 script (ssacli and xl dmesg); the broker loop (a later task) gathers them into `Readings` and calls `evaluate`
// every 30 s, threading `prev` from one call to the next.
//
// Levels inside the monitor are info | watch | alert | critical. The agent's Watch feed only knows alert, recovered
// and info; the mapping (watch -> info; alert and critical -> alert) is done where findings are published, not here.
// `critical` is the only level that may trigger an action (A1, overheat), so it needs two consecutive readings.

export type Level = "info" | "watch" | "alert" | "critical";
/** One iLO temperature sensor. c is null when the sensor reads 0 (not a temperature: it is offline). */
export type Sensor = { name: string; c: number | null; critical: number | null };
export type Fan = { name: string; pct: number | null; health: string };
export type LogEntry = { id: string; created: string; severity: string; message: string };
export type Ctrl = { slot: number; status: string; tempC: number | null; firmware: string; arrays: { name: string; status: string }[]; disks: { bay: string; status: string }[] };
export type Readings = {
	/** when the readings were taken (ISO); evaluate never reads the clock itself */
	at: string;
	sensors: Sensor[]; fans: Fan[];
	power: { state: string; post: string; health: string };
	psus: { name: string; present: boolean; health: string }[];
	iml: LogEntry[]; iel: LogEntry[];
	ctrl: Ctrl | null; xen: string[];
	/** sources that could not be read this time ("ilo", "thermal", "system", "power", "iml", "iel", "dom0"): never treated as OK */
	stale: string[];
};
export type Finding = { key: string; level: Level; text: string };
export type HwConfig = {
	enabled: boolean; overheat: "observe" | "act"; hung: "observe" | "act";
	/** the RAID controller's fixed limits in degrees C (the owner's override of the percentage rule) */
	ctrl: { watch: number; alert: number; critical: number };
	/** sensor limits as a percentage of the sensor's own critical limit; powerbutton is the A1b escalation point */
	pct: { watch: number; alert: number; critical: number; powerbutton: number };
	silentMin: number; nmiWaitMin: number; bootWaitMin: number;
	/** log messages (substrings) that are known daily noise, never findings */
	baselineNoise: string[];
};
export const DEFAULT_HW_CONFIG: HwConfig = {
	enabled: true, overheat: "observe", hung: "observe",
	ctrl: { watch: 65, alert: 75, critical: 80 },
	pct: { watch: 75, alert: 85, critical: 90, powerbutton: 95 },
	silentMin: 15, nmiWaitMin: 5, bootWaitMin: 20,
	baselineNoise: ["Fan 2 Missing", "could not be authenticated as genuine HPE Memory"],
};
/** What was true when the monitor first ran: known-missing fans, PSU health by name, aggregate health, controller firmware. */
export type Baseline = { fansMissing: string[]; psus: Record<string, string>; health: string; firmware: string };
/**
 * State threaded between evaluate calls. hot: consecutive readings at critical level per sensor key ("ctrl" for the
 * RAID controller). seenLog: the highest log entry id already handled ("" = not yet looked: the first page is adopted
 * as history, so an old log never raises a storm of findings).
 */
export type Prev = { hot: Record<string, number>; seenLog: { iml: string; iel: string } };

/** The ssacli default critical temperature, used for the A1b percentage of the controller (see pctOfCritical). */
export const SSACLI_CRITICAL_C = 100;

// ---- parsers (they never throw on missing fields: a malformed document gives empty lists) ----

/** Redfish Chassis/1/Thermal: skips Absent sensors/fans; a reading of 0 becomes null (offline, never a temperature). */
export function parseThermal(j: any): { sensors: Sensor[]; fans: Fan[] } {
	const sensors: Sensor[] = [];
	for (const t of Array.isArray(j?.Temperatures) ? j.Temperatures : []) {
		if (t?.Status?.State === "Absent") continue;
		const raw = t.CurrentReading ?? t.ReadingCelsius;
		const lim = t.UpperThresholdCritical;
		sensors.push({ name: String(t.Name ?? ""), c: typeof raw === "number" && raw !== 0 ? raw : null, critical: typeof lim === "number" && lim > 0 ? lim : null });
	}
	const fans: Fan[] = [];
	for (const f of Array.isArray(j?.Fans) ? j.Fans : []) {
		if (f?.Status?.State === "Absent") continue;
		const raw = f.CurrentReading ?? f.Reading;
		fans.push({ name: String(f.FanName ?? f.Name ?? ""), pct: typeof raw === "number" ? raw : null, health: String(f?.Status?.Health ?? "") });
	}
	return { sensors, fans };
}

/** Redfish Systems/1: power state, POST state (iLO 4 OEM block) and aggregate health. */
export function parseSystem(j: any): Readings["power"] {
	return { state: String(j?.PowerState ?? ""), post: String(j?.Oem?.Hp?.PostState ?? ""), health: String(j?.Status?.Health ?? "") };
}

/** Redfish Chassis/1/Power: one entry per supply slot, named by bay ("PSU 1"); the iLO gives every supply the same Name. */
export function parsePower(j: any): Readings["psus"] {
	const out: Readings["psus"] = [];
	(Array.isArray(j?.PowerSupplies) ? j.PowerSupplies : []).forEach((p: any, i: number) => {
		const bay = p?.Oem?.Hp?.BayNumber ?? i + 1;
		out.push({ name: `PSU ${bay}`, present: p?.Status?.State !== "Absent", health: String(p?.Status?.Health ?? "") });
	});
	return out;
}

/** One page of IML or IEL entries (Items, or Members on other firmware). created prefers the OEM "Updated" time. */
export function parseLogPage(j: any): LogEntry[] {
	const list = Array.isArray(j?.Items) ? j.Items : Array.isArray(j?.Members) ? j.Members : [];
	return list.map((e: any) => ({
		id: String(e?.Id ?? ""), created: String(e?.Oem?.Hp?.Updated ?? e?.Created ?? ""),
		severity: String(e?.Severity ?? ""), message: String(e?.Message ?? ""),
	}));
}

// Xen's ring buffer also holds harmless boot lines ("MCA Capability: ..."), so only lines that report an actual error count.
const XEN_ERROR_RE = /machine check|hardware error|uncorrect|unrecoverable|\bfatal\b|\bpanic\b|\bMCE:/i;

/**
 * The dom0 read script's output: sections start with a line "### <name>" and hold that command's raw output
 * (ssacli-status, ssacli-detail, ssacli-config, xl-dmesg). Returns the controller (null when ssacli gave nothing
 * usable) and the xl dmesg lines that report hardware errors. Guest-writable text never reaches here (dom0 only).
 */
export function parseDom0(text: string): { ctrl: Ctrl | null; xen: string[] } {
	const sec: Record<string, string[]> = {};
	let cur = "";
	for (const line of String(text ?? "").split(/\r?\n/)) {
		const m = /^### (\S+)\s*$/.exec(line);
		if (m) { cur = m[1]; sec[cur] = []; } else if (cur) sec[cur].push(line);
	}
	const field = (lines: string[], re: RegExp) => { for (const l of lines) { const m = re.exec(l); if (m) return m[1].trim(); } return ""; };
	const detail = sec["ssacli-detail"] ?? [];
	const slotText = field(detail, /^\s*Slot:\s*(\d+)\s*$/) || field(detail, /\bin Slot (\d+)\b/);
	const status = field(detail, /^\s*Controller Status:\s*(.+)$/);
	let ctrl: Ctrl | null = null;
	if (slotText && status) {
		const t = field(detail, /^\s*Controller Temperature \(C\):\s*(\d+)\s*$/);
		const arrays: Ctrl["arrays"] = [], disks: Ctrl["disks"] = [];
		for (const l of sec["ssacli-config"] ?? []) {
			// "logicaldrive 1 (1.82 TB, RAID 1+0, OK)": status is everything after size and RAID level ("Recovering, 3% complete").
			const ld = /^\s*logicaldrive (\d+) \((.*)\)\s*$/.exec(l);
			if (ld) { arrays.push({ name: `logicaldrive ${ld[1]}`, status: ld[2].split(", ").slice(2).join(", ") || "unknown" }); continue; }
			// "physicaldrive 1I:2:1 (port 1I:box 2:bay 1, SAS HDD, 1 TB, OK)": status follows port, type and size.
			const pd = /^\s*physicaldrive (\S+) \((.*)\)\s*$/.exec(l);
			if (pd) disks.push({ bay: pd[1], status: pd[2].split(", ").slice(3).join(", ") || "unknown" });
		}
		ctrl = { slot: Number(slotText), status, tempC: t === "" ? null : Number(t), firmware: field(detail, /^\s*Firmware Version:\s*(.+)$/), arrays, disks };
	}
	return { ctrl, xen: (sec["xl-dmesg"] ?? []).filter((l) => XEN_ERROR_RE.test(l)).map((l) => l.trim()) };
}

/** The iLO sensor for the card in PCI slot N: its name ends "PCI N" ("27-PCI 4"; the "PCI 4 Zone" sensor is another). */
export function controllerSlotSensor(sensors: Sensor[], slot: number): Sensor | null {
	const re = new RegExp(`PCI ${slot}$`);
	return sensors.find((s) => re.test(s.name)) ?? null;
}

// ---- rules ----

const RANK: Record<Level, number> = { info: 0, watch: 1, alert: 2, critical: 3 };
const noise = (cfg: HwConfig, msg: string) => cfg.baselineNoise.some((n) => msg.includes(n));
const idNum = (s: string) => (/^\d+$/.test(s) ? Number(s) : NaN);

/**
 * The worst temperature as a fraction (0..1+) of its critical limit, for A1b (95 % with the guests down). The RAID
 * controller counts against its iLO slot limit and against ssacli's 100 C default, whichever is higher. Offline
 * sensors (c null) count for nothing.
 */
export function pctOfCritical(r: Readings): number {
	let worst = 0;
	// The slot sensor is in r.sensors with its own iLO limit; ssacli's reading is judged against its 100 C default.
	for (const s of r.sensors) if (s.c !== null && s.critical) worst = Math.max(worst, s.c / s.critical);
	if (r.ctrl?.tempC != null) worst = Math.max(worst, r.ctrl.tempC / SSACLI_CRITICAL_C);
	return worst;
}

/**
 * Apply the detection rules to one set of readings. Returns the findings that hold NOW (the caller de-duplicates by
 * key), the state for the next call, and the log entries not seen before. Pure: the clock is never read.
 */
export function evaluate(r: Readings, cfg: HwConfig, base: Baseline, prev: Prev): { findings: Finding[]; prev: Prev; newLog: LogEntry[] } {
	const findings: Finding[] = [];
	const add = (key: string, level: Level, text: string) => { findings.push({ key, level, text }); };

	// A source that could not be read is a finding of its own and is never taken as "all fine" or "all cold".
	for (const s of r.stale) add(`stale:${s}`, "alert", `cannot read ${s}: its readings are not trusted`);
	const thermalStale = r.stale.includes("thermal") || r.stale.includes("ilo");
	const iloStale = r.stale.includes("ilo");

	// ---- temperatures ----
	// hot counts consecutive readings at critical level per key; only two in a row make `critical` (the A1 trigger).
	const hot: Record<string, number> = thermalStale ? { ...prev.hot } : {};
	const slotSensor = r.ctrl ? controllerSlotSensor(r.sensors, r.ctrl.slot) : null;
	if (!thermalStale) {
		for (const s of r.sensors) {
			if (s === slotSensor || s.c === null || s.critical === null) continue; // offline or no limit: not a temperature
			const pct = (s.c / s.critical) * 100;
			const raw: Level = pct >= cfg.pct.critical ? "critical" : pct >= cfg.pct.alert ? "alert" : pct >= cfg.pct.watch ? "watch" : "info";
			hot[s.name] = raw === "critical" ? (prev.hot[s.name] ?? 0) + 1 : 0;
			if (raw === "info") continue;
			const level: Level = raw === "critical" && hot[s.name] < 2 ? "alert" : raw;
			add(`temp:${s.name}`, level, `${s.name} at ${s.c} C, ${Math.round(pct)} % of its ${s.critical} C limit`);
		}
	}
	if (r.ctrl && !thermalStale) {
		// The RAID controller has fixed limits and two sources (iLO slot sensor, ssacli); either one can trigger.
		const reads: number[] = [];
		if (slotSensor?.c != null) reads.push(slotSensor.c);
		if (r.ctrl.tempC !== null) reads.push(r.ctrl.tempC);
		if (slotSensor === null || slotSensor.c === null) {
			add("sensor-offline:ctrl", "alert", `RAID controller slot ${r.ctrl.slot} temperature sensor is offline or gone (the controller may have hung)`);
		}
		if (reads.length === 0) hot.ctrl = 0; // nothing to read: never counts as hot or cold
		else {
			const c = Math.max(...reads);
			const raw: Level = c >= cfg.ctrl.critical ? "critical" : c >= cfg.ctrl.alert ? "alert" : c >= cfg.ctrl.watch ? "watch" : "info";
			hot.ctrl = raw === "critical" ? (prev.hot.ctrl ?? 0) + 1 : 0;
			if (raw !== "info") {
				const level: Level = raw === "critical" && hot.ctrl < 2 ? "alert" : raw;
				add("temp:ctrl", level, `RAID controller at ${c} C (limits ${cfg.ctrl.watch}/${cfg.ctrl.alert}/${cfg.ctrl.critical} C)`);
			}
		}
	}

	// ---- fans (only when the thermal document was read) ----
	if (!thermalStale) {
		for (const f of r.fans) {
			const known = base.fansMissing.includes(f.name);
			const dead = f.pct === null || f.pct === 0;
			if (known && dead) add(`fan-missing:${f.name}`, "info", `${f.name} is still missing (known since the first reading)`);
			else if (known) add(`fan-back:${f.name}`, "info", `${f.name} is back at ${f.pct} %`);
			else if (f.health !== "OK") add(`fan:${f.name}`, "alert", `${f.name} health ${f.health || "unknown"}, reading ${f.pct ?? "none"} %`);
			else if (dead) add(`fan:${f.name}`, "alert", `${f.name} reads ${f.pct ?? "no"} % though reported healthy`);
		}
	}

	// ---- aggregate health and power supplies ----
	if (!r.stale.includes("system") && !iloStale && r.power.health !== "" && base.health !== "" && r.power.health !== base.health) {
		add("health", "alert", `host health ${r.power.health} (baseline ${base.health})`);
	}
	if (!r.stale.includes("power") && !iloStale) {
		for (const p of r.psus) {
			const now = p.present ? p.health : "Absent";
			const was = base.psus[p.name] ?? "OK";
			if (now !== was) add(`psu:${p.name}`, "alert", `${p.name} is ${now} (baseline ${was})`);
		}
	}

	// ---- iLO logs: entries above the highest id already seen ----
	const seenLog = { ...prev.seenLog };
	const newLog: LogEntry[] = [];
	for (const [kind, entries] of [["iml", r.iml], ["iel", r.iel]] as const) {
		if (r.stale.includes(kind) || iloStale || entries.length === 0) continue;
		const top = entries.reduce((m, e) => (idNum(e.id) > m ? idNum(e.id) : m), 0);
		const seen = idNum(prev.seenLog[kind]);
		if (Number.isNaN(seen)) { seenLog[kind] = String(top); continue; } // first look: adopt as history
		const fresh = entries.filter((e) => idNum(e.id) > seen);
		newLog.push(...fresh);
		if (top > seen) seenLog[kind] = String(top);
		for (const e of fresh) {
			if (noise(cfg, e.message)) continue;
			if (e.severity === "Critical") add(`${kind}:${e.id}`, "alert", `${kind.toUpperCase()} critical: ${e.message.slice(0, 160)}`);
			else if (e.severity === "Warning") add(`${kind}:${e.id}`, "watch", `${kind.toUpperCase()} warning: ${e.message.slice(0, 160)}`);
		}
	}

	// ---- controller, array, disks, firmware (dom0) ----
	if (r.ctrl) {
		const c = r.ctrl;
		if (c.status !== "OK") add("ctrl:status", "alert", `RAID controller status ${c.status}`);
		for (const a of c.arrays) if (a.status !== "OK") add(`array:${a.name}`, "alert", `${a.name} is ${a.status}`);
		for (const d of c.disks) if (d.status !== "OK") add(`disk:${d.bay}`, "alert", `disk ${d.bay} is ${d.status}`);
		if (base.firmware !== "" && c.firmware !== "" && c.firmware !== base.firmware) add("ctrl:firmware", "watch", `RAID controller firmware changed to ${c.firmware} (baseline ${base.firmware})`);
	}
	if (r.xen.length > 0) add("xen:mce", "alert", `Xen reports a hardware error: ${r.xen[0].slice(0, 160)}`);

	findings.sort((a, b) => RANK[b.level] - RANK[a.level]);
	return { findings, prev: { hot, seenLog }, newLog };
}
