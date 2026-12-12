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
/**
 * One iLO log entry. The iLO folds a repeated event into an existing entry (same Id, newer Updated, higher Number) and
 * restarts Ids after a clear, so an Id alone says nothing about newness: updated, number (IML) and event (IEL's
 * Oem.Hp.EventNumber) are carried too. parseLogPage is the only place that maps Redfish fields to these.
 */
export type LogEntry = { id: string; created: string; severity: string; message: string; updated: string; number: number | null; event: number | null };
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
/** criticalReading (roadmap 2.3, review I1): set on a temperature finding whose reading is AT its critical limit but which is
 *  graded "alert" for now by the two-reading debounce (A1 must not act on one spike). It is still a critical temperature:
 *  the incident reports gate never holds its push. */
export type Finding = { key: string; level: Level; text: string; criticalReading?: true };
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
export type Baseline = {
	fansMissing: string[]; psus: Record<string, string>; health: string; firmware: string;
	/** the RAID controller's PCI slot as ssacli first reported it: lets the fixed limits and the offline rule keep applying to its iLO sensor when ssacli no longer answers */
	ctrlSlot?: number;
};
/**
 * State threaded between evaluate calls. hot: consecutive readings at critical level per sensor key ("ctrl" for the
 * RAID controller). seenLog: a watermark per log (see logKey; the highest entry already handled; "" = not yet looked:
 * the first page is adopted as history, so an old log never raises a storm of findings). It is compared as text and
 * never depends on the order the entries arrive in.
 */
/** postSince (2026-12-12 review): when the iLO first reported power On without FinishedPost in the current run of such
 *  readings (ISO); absent when the server is up or off. Bounds how long thermal judging may stay suspended. */
export type Prev = { hot: Record<string, number>; seenLog: { iml: string; iel: string }; postSince?: string };

/** How long the server may report power On without FinishedPost before its temperatures and fans are judged again
 *  (and an alert says it is stuck): a host stuck at a boot prompt must not lose its thermal cover for ever. */
export const POST_JUDGE_AFTER_MS = 15 * 60e3;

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
/** The same Power document's consumed watts (PowerControl[0].PowerConsumedWatts, else the top-level PowerConsumedWatts),
 *  kept beside parsePower's supply list for the history store (hw.psu.watts). 0 is not a reading: the live capture of
 *  2026-12-08 shows 0 throughout (an iLO 4 without a power meter reading, or a host that is off), so 0, a negative or a
 *  non-number gives null and nothing is stored. Never judged by a rule. */
export function powerWatts(j: any): number | null {
	const pc = Array.isArray(j?.PowerControl) ? j.PowerControl[0]?.PowerConsumedWatts : undefined;
	const w = typeof pc === "number" ? pc : j?.PowerConsumedWatts;
	return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : null;
}

/** One page of IML or IEL entries (Items, or Members on other firmware). created prefers the OEM "Updated" time. */
export function parseLogPage(j: any): LogEntry[] {
	const list = Array.isArray(j?.Items) ? j.Items : Array.isArray(j?.Members) ? j.Members : [];
	return list.map((e: any) => ({
		id: String(e?.Id ?? ""), created: String(e?.Oem?.Hp?.Updated ?? e?.Created ?? ""),
		severity: String(e?.Severity ?? ""), message: String(e?.Message ?? ""),
		updated: String(e?.Oem?.Hp?.Updated ?? e?.Created ?? ""),
		number: typeof e?.Number === "number" ? e.Number : null,
		event: typeof e?.Oem?.Hp?.EventNumber === "number" ? e.Oem.Hp.EventNumber : null,
	}));
}

// Xen's ring buffer also holds harmless boot lines ("MCA Capability: ..."), so only lines that report an actual error count.
const XEN_ERROR_RE = /machine check|hardware error|uncorrect|unrecoverable|\bfatal\b|\bpanic\b|\bMCE:/i;
// Live capture 2026-12-08: a healthy boot also prints "Intel machine check reporting enabled", "Machine check polling timer
// started" and "ACPI: MCEJ" (a table name); hw-read.sh's grep is broad on purpose, so these are dropped here.
const XEN_BENIGN_RE = /reporting enabled|polling timer started|MCA Capability|ACPI: MCEJ/i;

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
	return { ctrl, xen: (sec["xl-dmesg"] ?? []).filter((l) => XEN_ERROR_RE.test(l) && !XEN_BENIGN_RE.test(l)).map((l) => l.trim()) };
}

/** The iLO sensor for the card in PCI slot N: its name ends "PCI N" ("27-PCI 4"; the "PCI 4 Zone" sensor is another). */
export function controllerSlotSensor(sensors: Sensor[], slot: number): Sensor | null {
	const re = new RegExp(`PCI ${slot}$`);
	return sensors.find((s) => re.test(s.name)) ?? null;
}

// ---- rules ----

const RANK: Record<Level, number> = { info: 0, watch: 1, alert: 2, critical: 3 };
const noise = (cfg: HwConfig, msg: string) => cfg.baselineNoise.some((n) => msg.includes(n));
const pad = (n: number | string, w: number) => String(n).padStart(w, "0");
/**
 * A sortable text key for "how new is this entry". IEL: its event number (the Ids restart after a clear, the event
 * numbers do not). IML: Updated time, then the repeat number, then Id (a folded repeat keeps its Id but gains a newer
 * Updated and a higher Number). Keys of one log compare as plain strings.
 */
function logKey(kind: "iml" | "iel", e: LogEntry): string {
	if (kind === "iel" && e.event !== null) return `e${pad(e.event, 12)}`;
	return `u${e.updated}|${pad(e.number ?? 0, 9)}|${pad(e.id, 9)}`;
}

/**
 * The worst temperature as a fraction (0..1+) of its critical limit, for A1b (95 % with the guests down). The RAID
 * controller counts against its iLO slot limit and against ssacli's 100 C default, whichever is higher. Offline
 * sensors (c null) count for nothing.
 */
/**
 * True when the iLO's system document says the server is not up and running: powered anything but On, or On with a
 * POST state other than FinishedPost. Then the thermal readings are placeholders and are not judged (see evaluate).
 * An empty power state (the system document was not read) is NOT "not running": the readings are judged as before.
 */
export function notRunningForThermal(p: Readings["power"]): boolean {
	const state = String(p?.state ?? "").trim().toLowerCase(), post = String(p?.post ?? "").trim().toLowerCase();
	if (state === "") return false;
	if (state !== "on") return true;
	return post !== "" && post !== "finishedpost";
}

export function pctOfCritical(r: Readings): number {
	if (notRunningForThermal(r.power)) return 0; // off or in POST: placeholder readings, never an A1b escalation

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
	const add = (key: string, level: Level, text: string, criticalReading = false) => { findings.push(criticalReading ? { key, level, text, criticalReading: true } : { key, level, text }); };

	// A source that could not be read is a finding of its own and is never taken as "all fine" or "all cold".
	for (const s of r.stale) add(`stale:${s}`, "alert", `cannot read ${s}: its readings are not trusted`);
	// While the server is off or in its power-on self-test the iLO's thermal document holds placeholder values (seen
	// 2026-12-12: both CPUs at exactly their 70 C critical limit, every fan 0 %). They are not judged at all, exactly
	// like a stale thermal read (the consecutive-critical counts are carried, never raised), so a power-on can never
	// make an A1 by itself. An unread system document (empty power state) changes nothing: the readings are judged.
	// Review (2026-12-12): while the power reads On the suspension lasts at most POST_JUDGE_AFTER_MS from the first such
	// reading (postSince, carried in prev); after that the readings are judged again and an alert says POST never ended.
	const placeholder = notRunningForThermal(r.power);
	const onInPost = placeholder && String(r.power.state).trim().toLowerCase() === "on";
	// A saved start that is not a valid time, or lies after this reading, is replaced by this reading's time (re-review
	// minor 2: a bad value would otherwise keep the suspension going for ever).
	const ps = prev.postSince, psT = typeof ps === "string" ? Date.parse(ps) : NaN;
	const postSince = onInPost ? (Number.isFinite(psT) && psT <= Date.parse(r.at) ? ps as string : r.at) : undefined;
	const stuck = onInPost && Date.parse(r.at) - Date.parse(postSince as string) >= POST_JUDGE_AFTER_MS;
	const notRunning = placeholder && !stuck;
	if (stuck) add("thermal:post-stuck", "alert", `the server has reported power On without finishing its self-test (${r.power.post || "no POST state"}) since ${postSince}: temperatures and fans are judged again`);
	else if (notRunning) add("thermal:post", "info", `the server is ${onInPost ? `in its power-on self-test (${r.power.post || "no POST state"})` : `powered ${String(r.power.state).toLowerCase()}`}: temperatures and fans are not judged`);
	const thermalStale = r.stale.includes("thermal") || r.stale.includes("ilo") || notRunning;
	const iloStale = r.stale.includes("ilo");

	// ---- temperatures ----
	// hot counts consecutive readings at critical level per key; only two in a row make `critical` (the A1 trigger).
	// Off or in POST (review item 1): the iLO sensors' consecutive-critical counts are DROPPED, not carried, so the first
	// real reading after a power cycle starts again from one; the controller's count (ssacli, still judged) is carried.
	const hot: Record<string, number> = notRunning ? (prev.hot.ctrl !== undefined ? { ctrl: prev.hot.ctrl } : {})
		: thermalStale ? { ...prev.hot } : {};
	// The controller's slot comes from ssacli, or from the baseline when ssacli no longer answers: a hung or vanished
	// controller must keep its fixed limits and its offline rule, never fall back to the 90 % rule.
	const slot = r.ctrl?.slot ?? base.ctrlSlot ?? null;
	const slotSensor = slot !== null ? controllerSlotSensor(r.sensors, slot) : null;
	if (!thermalStale) {
		for (const s of r.sensors) {
			if (s === slotSensor || s.c === null || s.critical === null) continue; // offline or no limit: not a temperature
			const pct = (s.c / s.critical) * 100;
			const raw: Level = pct >= cfg.pct.critical ? "critical" : pct >= cfg.pct.alert ? "alert" : pct >= cfg.pct.watch ? "watch" : "info";
			hot[s.name] = raw === "critical" ? (prev.hot[s.name] ?? 0) + 1 : 0;
			if (raw === "info") continue;
			const level: Level = raw === "critical" && hot[s.name] < 2 ? "alert" : raw;
			add(`temp:${s.name}`, level, `${s.name} at ${s.c} C, ${Math.round(pct)} % of its ${s.critical} C limit`, raw === "critical" && level === "alert");
		}
	}
	if (!r.stale.includes("dom0") && r.ctrl === null && base.ctrlSlot !== undefined) {
		add("ctrl:gone", "alert", `ssacli reports no RAID controller (slot ${base.ctrlSlot} had one at the baseline)`);
	}
	if (slot !== null) {
		// Two sources, either can trigger: the iLO slot sensor (only when the iLO answered) and ssacli (always, even
		// while the iLO is stale: it is a separate path). A missing sensor or a 0 is "offline", never a temperature.
		const reads: number[] = [];
		if (!thermalStale && slotSensor?.c != null) reads.push(slotSensor.c);
		if (r.ctrl?.tempC != null) reads.push(r.ctrl.tempC);
		if (!thermalStale && (slotSensor === null || slotSensor.c === null)) {
			add("sensor-offline:ctrl", "alert", `RAID controller slot ${slot} temperature sensor is offline or gone (the controller may have hung)`);
		}
		if (reads.length === 0) { if (!thermalStale) hot.ctrl = 0; } // nothing to read: never hot or cold (stale: count carried)
		else {
			const c = Math.max(...reads);
			const raw: Level = c >= cfg.ctrl.critical ? "critical" : c >= cfg.ctrl.alert ? "alert" : c >= cfg.ctrl.watch ? "watch" : "info";
			hot.ctrl = raw === "critical" ? (prev.hot.ctrl ?? 0) + 1 : 0;
			if (raw !== "info") {
				const level: Level = raw === "critical" && hot.ctrl < 2 ? "alert" : raw;
				add("temp:ctrl", level, `RAID controller at ${c} C (limits ${cfg.ctrl.watch}/${cfg.ctrl.alert}/${cfg.ctrl.critical} C)`, raw === "critical" && level === "alert");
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

	// ---- iLO logs: entries newer than the watermark (see logKey) ----
	const seenLog = { ...prev.seenLog };
	const newLog: LogEntry[] = [];
	for (const [kind, entries] of [["iml", r.iml], ["iel", r.iel]] as const) {
		if (r.stale.includes(kind) || iloStale || entries.length === 0) continue;
		const seen = prev.seenLog[kind];
		const keyed = entries.map((e) => ({ e, k: logKey(kind, e) }));
		const top = keyed.reduce((m, x) => (x.k > m ? x.k : m), "");
		if (seen === "") { seenLog[kind] = top; continue; } // first look: adopt as history
		if (top < seen) {
			// Nothing on the page is as new as the watermark: the log was cleared (or restarted). Start again from here
			// without judging entries we cannot place in time, and say so.
			seenLog[kind] = top;
			add(`log-reset:${kind}`, "info", `${kind.toUpperCase()} looks cleared or restarted; watching it again from here`);
			continue;
		}
		const fresh = keyed.filter((x) => x.k > seen).sort((a, b) => (a.k < b.k ? -1 : 1)).map((x) => x.e);
		newLog.push(...fresh);
		seenLog[kind] = top;
		for (const e of fresh) {
			if (noise(cfg, e.message)) continue;
			// The key includes the repeat number / event number so a folded repeat is a new finding, not a duplicate.
			const key = `${kind}:${e.id}:${kind === "iel" ? e.event ?? "" : e.number ?? ""}`;
			if (e.severity === "Critical") add(key, "alert", `${kind.toUpperCase()} critical: ${e.message.slice(0, 160)}`);
			else if (e.severity === "Warning") add(key, "watch", `${kind.toUpperCase()} warning: ${e.message.slice(0, 160)}`);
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
	return { findings, prev: postSince !== undefined ? { hot, seenLog, postSince } : { hot, seenLog }, newLog };
}

// ---------------------------------------------------------------------------------------------------
// Decisions for A1 (overheat: clean guest shutdown), A1b (power-button escalation) and A2 (hung host: NMI, then forced
// restart). All pure: no clock is read (the caller passes nowMs), nothing is sent. The broker loop (Task 5) acts on
// the answer and persists the state; observe mode only records what would have happened.
// ---------------------------------------------------------------------------------------------------

/** One round of reachability probes. keep = at least one keep-running VM answers; power/post are the iLO's words. */
export type Probes = { dom0: boolean; xapi: boolean; xo: boolean; keep: boolean; router: boolean; ilo: boolean; power: string; post: string };
/** What the actions have done so far; persisted by the caller so a broker restart resumes in the right phase. */
export type HwState = {
	silentSince: string | null;
	a1: null | { at: string; stopped: string[]; phase: "shutting" | "down" | "powerbutton" };
	a2: null | { phase: "nmi-sent" | "forced" | "booting" | "starting" | "done" | "failed"; at: string; running: string[] };
	lastResetAt: string | null;
	breaker: boolean;
	observedTicks: { overheat: number; hung: number };
	wouldAct: { at: string; scope: string; what: string }[];
};

/**
 * A1 and A1b. `lock` is the ops lock record (null when none is held): only kind "maintenance" stops the action; an
 * ordinary job lock is never waited for (a hot host cannot queue behind a job).
 *
 * pctOfCritical CONTRACT (ruling 1): the caller passes the LOWER of the last two readings' highest sensor-to-critical
 * ratio (0..1+, see pctOfCritical(Readings)), so this one number already encodes "on two consecutive readings".
 * Do not pass a single reading's value.
 *
 * Answers: "shutdown" (guests still up and a temp:* finding is critical; the caller stops only the guests that still
 * run, so repeating it is harmless), "powerbutton" (guests are down and the ratio reached cfg.pct.powerbutton; once
 * only: after phase "powerbutton" is recorded the answer is "none", so the monitor stops), "refuse-maintenance" (a
 * trigger holds but the owner has the host in maintenance), else "none".
 */
export function decideOverheat(findings: Finding[], st: HwState, cfg: HwConfig, lock: { kind?: string; unreadable?: boolean } | null, guestsDown: boolean, pctOfCritical: number): "none" | "shutdown" | "powerbutton" | "refuse-maintenance" {
	const critical = findings.some((f) => f.key.startsWith("temp:") && f.level === "critical");
	// A1b is the escalation AFTER A1 shut the guests: it needs A1's record (st.a1), not merely guests that happen to be down.
	const escalate = guestsDown && st.a1 !== null && pctOfCritical >= cfg.pct.powerbutton / 100;
	const act = guestsDown ? (escalate && st.a1!.phase !== "powerbutton") : critical;
	if (!act) return "none";
	// A lock directory whose record cannot be read is reported as maintenance with unreadable set: it holds back the power
	// button (A1b) and A2, but never the clean guest shutdown (A1), which only stops guests and is safe to repeat.
	if (lock?.kind === "maintenance" && !(lock.unreadable && !guestsDown)) return "refuse-maintenance";
	return guestsDown ? "powerbutton" : "shutdown";
}

/**
 * A2. Returns what to do and the silence clock to store. The clock starts at the first tick on which EVERYTHING is
 * silent while the Mac's network (router) and the iLO answer, power is On and POST has finished; any answer, a
 * silent router or iLO, a host that is off or in POST clears it. So a Mac that lost its own network, or an iLO that
 * cannot be read, can never lead to a reset (Review Focus 2 and 3).
 * Answers: "clock" (silent, not yet cfg.silentMin), "nmi", "force" (an NMI went out cfg.nmiWaitMin ago and the host
 * is still silent), "refuse-maintenance", "breaker" (a reset already happened within 24 h: do not reset again, tell
 * the owner), "none".
 */
export function decideHung(p: Probes, st: HwState, cfg: HwConfig, lock: { kind?: string; unreadable?: boolean } | null, nowMs: number): { action: "none" | "clock" | "nmi" | "force" | "refuse-maintenance" | "breaker"; silentSince: string | null } {
	// Not a hang: the monitor cannot see (router or iLO silent), the machine is not running normally, or something answers.
	if (!p.router || !p.ilo || p.power !== "On" || p.post !== "FinishedPost" || p.dom0 || p.xapi || p.xo || p.keep) return { action: "none", silentSince: null };
	const r = hungStep(st, cfg, nowMs);
	// While the owner holds a maintenance lock nothing acts and the clock is cleared (not started), so the host gets a
	// fresh silentMin after the lock ends; "refuse-maintenance" says an action was due, for the caller's record.
	if (lock?.kind === "maintenance") return { action: r.action === "nmi" || r.action === "force" ? "refuse-maintenance" : "none", silentSince: null };
	return r;
}
/** decideHung without the lock: everything is silent and the monitor can see. Unparseable timestamps fail safe. */
function hungStep(st: HwState, cfg: HwConfig, nowMs: number): { action: "none" | "clock" | "nmi" | "force" | "breaker"; silentSince: string | null } {
	let since = st.silentSince !== null ? Date.parse(st.silentSince) : NaN;
	if (Number.isNaN(since)) since = nowMs; // no clock yet (or an unreadable one): it starts now
	const silentSince = new Date(since).toISOString();
	if (st.breaker) return { action: "none", silentSince };
	const waiting = st.a2 !== null && st.a2.phase !== "done" && st.a2.phase !== "failed";
	if (waiting) {
		const at = Date.parse(st.a2!.at);
		// A reset is under way. Only the NMI's grace period can still lead to a step (the forced restart), and only if the
		// host has been silent ever since the NMI: a clock that began after it means the host answered in between, so the
		// normal path below (15-minute clock, 24 h breaker) applies again. An unreadable time is never a licence to force.
		const silentSinceNmi = st.silentSince !== null && since <= at;
		if (Number.isNaN(at)) return { action: "none", silentSince };
		if (silentSinceNmi) return { action: st.a2!.phase === "nmi-sent" && nowMs - at >= cfg.nmiWaitMin * 60_000 ? "force" : "none", silentSince };
	}
	if (nowMs - since < cfg.silentMin * 60_000) return { action: "clock", silentSince };
	// Never a second reset inside 24 h: a repeat hang means the cause is not found, and a person must look. A
	// lastResetAt that cannot be read counts as recent.
	if (st.lastResetAt !== null) { const lr = Date.parse(st.lastResetAt); if (Number.isNaN(lr) || nowMs - lr < 24 * 3600_000) return { action: "breaker", silentSince }; }
	return { action: "nmi", silentSince };
}
