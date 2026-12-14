// hardware.ts: the broker's hardware monitor loop (phase 12; design docs/superpowers/specs/2026-12-08-hardware-monitor-design.md).
//
// Every 30 s (tick): the iLO's Thermal and System documents, the reachability probes and XO's VM list. Every 5 min
// (slowTick, and at once after an A1/A2 event): the iLO's Power document, the IML and IEL tails, and the fixed
// read-only dom0 script (ssacli, xl dmesg). The pure rules in hw-rules.ts judge the readings (evaluate) and decide the
// two actions (decideOverheat for A1/A1b, decideHung for A2); this file gathers, persists, acts and tells.
//
// Fail-safe rules this file keeps (Review Focus 1-4 and the task 5 review):
//  - ONE evaluate per 30 s thermal read: evaluate's "two consecutive readings" count is a count of calls.
//  - A ssacli sample counts once: the controller temperature from dom0 is passed to evaluate only on the first tick
//    after a fresh dom0 read (afterwards tempC is null). While the controller is warm the tick starts a fresh dom0
//    read every 30 s, so two REAL readings 30 s apart can still make it critical.
//  - A gap (no tick for over 2 min: a broker restart, a stalled tick) breaks "consecutive": the hot counts, the
//    previous temperature ratio and the A2 silence clock are cleared before anything is decided.
//  - The state (lastResetAt, a1, a2) is written to disk BEFORE every iLO reset and before A1 starts; a write that
//    fails means no action. A state file that is present but unreadable trips the breaker (no reset until the owner
//    resets it): a lost lastResetAt must never allow a second reset within 24 h.
//  - "The iLO answers" means this tick's System read succeeded; power and POST state come from that read only.
//  - Observe mode records a would-act and pushes once per episode, and never writes a1, a2 or lastResetAt.
//  - Long work (XO shutdowns, host-health.sh, VM starts) runs off the tick, so temperatures keep being read.
//  - Push texts carry no VM names, no addresses and no links (pushText strips addresses and links as a backstop).
import { copyFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
	DEFAULT_HW_CONFIG, decideHung, decideOverheat, evaluate, parseDom0, parsePower, parseSystem, parseThermal, pctOfCritical, powerWatts,
	type Baseline, type Ctrl, type Finding, type HwConfig, type HwState, type Level, type LogEntry, type Prev, type Probes, type Readings,
} from "./hw-rules.ts";
import type { createIlo } from "./ilo.ts";
import type { Marker, MetricsQuery, MetricsResult, Sample } from "./metrics.ts";
import { biosThermal, createSeen, hwSamples, seenChange } from "./metrics-wire.ts";
import { TREND_WINDOW_MS, trendFindings, type TrendState } from "./trend-rules.ts";
import { isRestoreCopy } from "./vmtags.ts";
/** Roadmap 2.7 re-review N1: a restore-test copy needs the tag AND the name prefix "[restore test] " (the tag alone could be on
 *  a real guest by mistake, which A2 must still record and start again). */
const isCopyVm = (v: { tags: unknown; name: unknown }) => isRestoreCopy(v.tags) && typeof v.name === "string" && v.name.startsWith("[restore test] ");

/** One VM as the monitor sees it (from the broker's XO list). ip is the guest-reported address (null when none). */
export type HwVm = { uuid: string; name: string; ip: string | null; running: boolean; tags: string[] };
export type HardwareDeps = {
	stateDir: string;
	ilo: Pick<ReturnType<typeof createIlo>, "get" | "getLogTail" | "reset">;
	/** the dom0 read script's output (hw-read.sh over ssh); throws when ssh fails */
	dom0Read: () => Promise<string>;
	/** dom0 ssh, XAPI through XO, the XO port, any keep-running VM's probe, the router, the iLO port (power/post come from the iLO read) */
	probes: () => Promise<Omit<Probes, "power" | "post">>;
	vms: () => Promise<HwVm[]>;
	/** the XO VM's XAPI uuid (SITE_XO_UUID, "" or null when not set): the ONLY way XO is identified. That VM is never shut down by A1
	 *  and never started again by A2 (it starts by itself). Without it the overheat actions refuse to act (status says so). */
	xoVmUuid: string | null;
	/** the keep-running VMs' names (remediation.json keep_running): A2 starts these first. Optional: none -> plain order */
	keepNames?: () => string[];
	shutdown: (uuid: string) => Promise<boolean>;
	startVm: (uuid: string) => Promise<boolean>;
	/** switch the autopilot off (STATE_DIR/autopilot.json enabled false), so it cannot restart what A1 stops */
	autopilotOff: (why: string) => Promise<void>;
	/** the autopilot's switch as it stands now (true on, false off, null unreadable); A2 remembers it before switching the autopilot off */
	autopilotEnabled: () => boolean | null;
	/** switch the autopilot on again (only after A2's clean finish, and only when it was on before) */
	autopilotOn: (why: string) => Promise<boolean>;
	/** host-health.sh run fresh (no cache): pass = exit 0 and complete */
	health: () => Promise<{ pass: boolean; line: string }>;
	/** the ops lock's record while one is held, else null. kind "maintenance" holds back A1b and A2; unreadable = the lock directory
	 *  exists but its record cannot be read (reported as maintenance, but A1's clean shutdown still goes ahead) */
	lock: () => { kind?: string; holder?: string; unreadable?: boolean } | null;
	push: (prio: -1 | 0 | 1 | 2, title: string, text: string, opts?: { unlimited?: boolean }) => Promise<void>;
	logmd: (text: string) => Promise<void>;
	changesmd: (what: string, where: string, undo: string) => Promise<void>;
	notify: (title: string, text: string) => Promise<void>;
	/** Roadmap 2.3 (incident reports): true while the agent's reports are on and alive (its POST /v1/reports/alive under 3 min
	 *  old with mode "on"). While true, ORDINARY alert-level findings are not pushed (the agent's report pushes instead);
	 *  critical findings and every action push (A1/A1b/A2, the SITE_XO_UUID notices, WOULD-act, breaker) push as before.
	 *  Optional: absent or throwing counts as false (push as today, the safe direction). */
	reportsGateActive?: (now: number) => boolean;
	/** Roadmap 2.3 (review M2): the gate as the broker holds it, shown in status() as reports_gate (with the pushes held since
	 *  start). Optional: absent -> inactive, no mode, no alive call. */
	reportsGateStatus?: (now: number) => { gate: boolean; mode: string | null; last_alive: string | null };
	/** Wave 1.1: the history store (metrics.ts), or undefined (METRICS_OFF=1, self-tests): then nothing is recorded and the
	 *  BIOS setting is never read. Every call is wrapped here too: a throwing store never stops a tick. */
	metrics?: { add: (samples: Sample[]) => void; mark: (m: Marker) => void; query?: (q: MetricsQuery) => MetricsResult; ok?: () => boolean };
	now?: () => number;
};

const MIN = 60_000;
const TICK_MS = 30_000, SLOW_MS = 5 * MIN;
/** The BIOS settings document (only ThermalConfig is used, for bios markers) is read at most this often, failures included. */
const BIOS_EVERY_MS = 30 * MIN;
/** No tick for longer than this and the next reading is not "consecutive" with the last (hot counts and the silence clock restart). */
const GAP_MS = 2 * MIN;
/** The previous temperature ratio pairs with the current one (ruling 1) only when it is at most this old: the same window
 *  as the gap rule, so a tick delayed by a slow dependency (ticks 90 s apart) still pairs, and anything older has
 *  already been cleared by the gap rule. */
const PAIR_MS = GAP_MS;
/** IML/IEL findings appear in one evaluate only (the watermark moves on): status keeps them this long. */
const LOG_KEEP_MS = 24 * 3600_000;
/** Roadmap 2.3, final review I1: an ordinary alert whose push the incident reports gate held stays in status() this long
 *  (from the tick that held it), even when it cleared at once. The agent's hardware duty reads GET /v1/hardware only every
 *  2 minutes, and the held push assumed the duty would see the finding: without this, an alert that appears and clears
 *  between two duty reads would be neither pushed nor reported. 15 min covers several duty reads (and a slow one). */
export const HELD_KEEP_MS = 15 * 60_000;
/** Staged starts after a forced restart wait at most this long for temperatures below watch, then stop. */
const PAUSE_MAX_MS = 30 * MIN;
/** A1 re-runs (guests that did not stop) at most this often. */
const A1_RETRY_MS = 2 * MIN;
/** A2's staged starts wait at most this long for an unreadable VM list, then end failed. */
const A2_LIST_MAX_MS = 30 * MIN;
/** An overheat episode ends after this long with no temperature finding at alert or above (and a readable thermal
 *  document): the next overheat is then a new episode (autopilot off again, a new CHANGES row, a new a1.at), and an old
 *  a1 record no longer counts for A1b or for "guests are down" when XO cannot be read. Guests are never restarted. */
const A1_EPISODE_COOL_MS = 30 * MIN;
const RANK: Record<Level, number> = { info: 0, watch: 1, alert: 2, critical: 3 };
const TITLE = "Hardware monitor";
/** A finding's emergency push is repeated at most this often (unless its level rises). */
const P2_KEY_MS = 30 * MIN;

/** Write a whole file atomically (a temporary file, then a rename), mode 0600: the guard's writeAtomic. */
function writeAtomic(f: string, text: string) {
	const tmp = `${f}.tmp-${process.pid}`;
	try { writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, f); }
	catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}

/** One CHANGES.md table row: `| YYYY-MM-DD HH:MM | what | where | undo |`, local time from ONE clock reading; each cell
 *  one line (control characters and Unicode line breaks become a space) with "|" escaped, so a cell can never end the
 *  row or add a column. Pure (the broker's changesmd appends it). */
export function changesRow(what: string, where: string, undo: string, now = new Date()): string {
	const cell = (s: string) => String(s ?? "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/\|/g, "\\|").trim();
	const p2 = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())}`;
	return `| ${stamp} | ${cell(what)} | ${cell(where)} | ${cell(undo)} |`;
}

/** A push text: one line, no IPv4 address, no link, at most 200 characters (the design's limit). The callers already
 *  leave VM names and addresses out; this is the backstop for text that comes from the iLO (IML/IEL messages). */
export function pushText(s: string): string {
	return String(s ?? "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ")
		.replace(/\b(?:https?|ftp):\/\/\S+/gi, "[link]").replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[address]").trim().slice(0, 200);
}

/** Why a parsed hardware.json cannot be used, or undefined when it can (only what hardware-ctl.sh writes is accepted). */
function checkConfig(raw: any): string | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "not a JSON object";
	for (const k of ["overheat", "hung"]) if (raw[k] !== undefined && raw[k] !== "observe" && raw[k] !== "act") return `${k} is "${String(raw[k]).slice(0, 20)}", not observe or act`;
	if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return "enabled is not true or false";
	const nums = (o: any) => o === undefined || (o && typeof o === "object" && !Array.isArray(o) && Object.values(o).every((v) => typeof v === "number" && Number.isFinite(v) && v > 0));
	if (!nums(raw.ctrl)) return "ctrl limits are not positive numbers";
	if (!nums(raw.pct)) return "pct limits are not positive numbers";
	for (const k of ["silentMin", "nmiWaitMin", "bootWaitMin"]) if (raw[k] !== undefined && !(typeof raw[k] === "number" && Number.isFinite(raw[k]) && raw[k] > 0)) return `${k} is not a positive number`;
	if (raw.baselineNoise !== undefined && !(Array.isArray(raw.baselineNoise) && raw.baselineNoise.every((x: unknown) => typeof x === "string" && x !== ""))) return "baselineNoise is not a list of texts";
	return undefined;
}

const errText = (e: any) => String(e?.kind ? `${e.kind}: ${e.message}` : e?.message ?? e).replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 160);
const hhmm = (ms: number) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

/** Everything kept in hardware-state.json. st is hw-rules' HwState; the rest is this loop's bookkeeping. */
type Saved = {
	v: 1;
	st: HwState;
	base: Baseline;
	/** which parts of the baseline have been taken (each from its first good read) */
	baseHave: { thermal: boolean; system: boolean; power: boolean };
	/** re-baseline parts waiting to be retaken (fans / health / power -> the old values, for the LOG), and the identities of the request files already applied (last 8) */
	rebasePending: Partial<Record<"fans" | "health" | "power", string>>;
	rebaseDone: string[];
	prev: Prev;
	/** when the last tick started: the gap rule compares against it */
	lastTickAt: string | null;
	/** the previous tick's worst temperature ratio (ruling 1: decideOverheat gets the lower of two readings) */
	lastPct: { at: string; pct: number } | null;
	readings: Readings | null;
	/** alert/critical findings already pushed, by key, at the highest level pushed: a finding is pushed when it appears or rises */
	active: Record<string, Level>;
	logFindings: { at: string; f: Finding }[];
	/** Final review I1: findings whose push the reports gate held (key, level, fixed text; `at` = the holding tick), shown in
	 *  status() for HELD_KEEP_MS. Saved, so a broker restart inside that time does not lose them (S.active, also saved, keeps
	 *  them from being pushed after the restart). */
	heldFindings: { at: string; f: Finding }[];
	/** the last good VM list (A2 records the running VMs from it; names for the records) */
	known: HwVm[];
	/** once-per-episode notices: key -> when */
	marks: Record<string, string>;
	/** A2's staged starts: started and failed uuids, and since when the starts have been paused by temperature */
	a2x: { started: string[]; failed: string[]; pausedSince: string | null; noListSince?: string | null };
	/** when the last A1 shutdown run ended (re-runs for guests that did not stop wait A1_RETRY_MS) */
	a1LastRun: string | null;
	/** the current A1 episode has ended (cool for A1_EPISODE_COOL_MS); st.a1 stays as the owner's record of what stopped */
	a1Closed: boolean;
	/** since when no temperature finding at alert or above has been seen (null while one is) */
	a1CoolSince: string | null;
	/** the failure set of the last A1 run (sorted names joined), so pushes and LOG lines repeat only when it changes */
	a1Failed: string | null;
	/** set when lastResetAt was not a real reset but the time the state file was lost (the conservative 24 h guard) */
	lastResetFromLoss: string | null;
	/** A2's recovery switched the autopilot off at `at`; `prev` is its state before (true = on, so it is switched on again after a clean finish) */
	a2ap: { at: string; prev: boolean | null } | null;
};
/** `p`, or a rejection after `ms` (real time). For the monitor's own XO actions: a guest that hangs in its clean
 *  shutdown must not hold the A1 run (and with it the overheat decision) for XO's own 10-minute limit. The action itself
 *  goes on in XO; the caller counts it as failed and the next run retries it. */
export function withinMs<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${what}: no answer within ${Math.round(ms / 1000)} s`)), ms);
		p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
	});
}

/** Roadmap 2.1: how old the last tick's probes may be for hostReachable() to answer true or false (four 30 s ticks). */
export const HOST_REACHABLE_FRESH_MS = 2 * 60_000;
export function createHardware(d: HardwareDeps) {
	const now = () => (d.now ? d.now() : Date.now());
	const iso = (ms: number) => new Date(ms).toISOString();
	const cfgFile = join(d.stateDir, "hardware.json"), stFile = join(d.stateDir, "hardware-state.json");
	// The marker the first successful save leaves beside the state file: a MISSING state file next to a marker means the
	// monitor has run here before and lost its state (the 24 h reset guard with it), which is not a first start.
	const markFile = join(d.stateDir, "hardware-started");
	if (!existsSync(cfgFile)) { try { writeAtomic(cfgFile, JSON.stringify(DEFAULT_HW_CONFIG, null, 1)); } catch (e) { console.error(`hardware: cannot write ${basename(cfgFile)}: ${errText(e)}`); } }

	// Background work (shutdowns, health, starts, pushes, LOG.md lines): tracked so settle() can wait for it (tests)
	// and so nothing is fire-and-forget without a catch.
	const bg = new Set<Promise<unknown>>();
	const track = (p: Promise<unknown>) => { const q = p.catch((e) => console.error(`hardware: background step failed: ${errText(e)}`)).finally(() => bg.delete(q)); bg.add(q); return q; };
	const later = (fn: () => Promise<unknown> | unknown) => track(Promise.resolve().then(fn));
	const push = (prio: -1 | 0 | 1 | 2, text: string, opts?: { unlimited?: boolean }) => later(() => d.push(prio, TITLE, pushText(text), opts));
	const logmd = (text: string) => later(() => d.logmd(`Hardware** ${text}`));
	const changes = (what: string, where: string, undo: string) => later(() => d.changesmd(what, where, undo));

	const fresh = (): Saved => ({
		v: 1, st: { silentSince: null, a1: null, a2: null, lastResetAt: null, breaker: false, observedTicks: { overheat: 0, hung: 0 }, wouldAct: [] },
		base: { fansMissing: [], psus: {}, health: "", firmware: "" }, baseHave: { thermal: false, system: false, power: false }, rebasePending: {}, rebaseDone: [],
		prev: { hot: {}, seenLog: { iml: "", iel: "" } }, lastTickAt: null, lastPct: null, readings: null, active: {}, logFindings: [], heldFindings: [], known: [],
		marks: {}, a2x: { started: [], failed: [], pausedSince: null }, a1LastRun: null, a1Closed: false, a1CoolSince: null, a1Failed: null, lastResetFromLoss: null,
		a2ap: null,
	});
	let S = fresh();
	/** Roadmap 2.3: ordinary alert pushes held by the incident reports gate since this monitor started (memory only). */
	let reportsHeld = 0;
	let stateLost: string | undefined, saveError: string | undefined, stateLostAck: string | undefined, markWritten = existsSync(markFile);
	// Present but unreadable, or missing after earlier runs: never start again as if nothing had happened. A lost lastResetAt
	// or a2 must not allow a second reset, so the breaker goes on (only the owner resets it) and the owner is told. A1 (guest
	// shutdown) stays possible: repeating it only stops guests that still run.
	const loseState = (why: string, keepCopy: boolean) => {
		const when = iso(now());
		const keep = `${stFile}.unreadable-${when.replace(/[:.]/g, "-")}`;
		if (keepCopy) { try { copyFileSync(stFile, keep); } catch {} }
		stateLost = when;
		S.st.breaker = true;
		// The lost file may have held a reset made in the last 24 h. The breaker alone would be cleared by the owner's reset
		// and then nothing would hold back a second reset, so the 24 h guard is set from the time of the loss (persisted below).
		S.st.lastResetAt = when; S.lastResetFromLoss = when;
		const text = `hardware-state.json ${why}${keepCopy ? `; a copy was kept as ${basename(keep)}` : ""}. The breaker is on, and the 24 h guard counts from now (the last reset time is unknown), so the monitor will not reset the host until the owner resets the breaker (hardware-ctl.sh reset) and, even then, not within 24 h of ${when}.`;
		logmd(`state ${keepCopy ? "unreadable" : "missing"}: ${text}`);
		later(() => d.notify(TITLE, text.slice(0, 240)));
	};
	if (existsSync(stFile)) {
		try {
			const raw = JSON.parse(readFileSync(stFile, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw) || !raw.st || typeof raw.st !== "object") throw new Error("not a hardware state object");
			const f = fresh();
			S = { ...f, ...raw, st: { ...f.st, ...raw.st, observedTicks: { ...f.st.observedTicks, ...raw.st.observedTicks } }, base: { ...f.base, ...raw.base },
				baseHave: { ...f.baseHave, ...raw.baseHave }, prev: { hot: { ...raw.prev?.hot }, seenLog: { ...f.prev.seenLog, ...raw.prev?.seenLog }, ...(typeof raw.prev?.postSince === "string" ? { postSince: raw.prev.postSince } : {}) }, // postSince: the POST suspension's start survives a broker restart
				a2x: { ...f.a2x, ...raw.a2x },
				rebasePending: Object.fromEntries(Object.entries(raw.rebasePending && typeof raw.rebasePending === "object" ? raw.rebasePending : {}).filter(([k]) => k === "fans" || k === "health" || k === "power").map(([k, v]) => [k, String(v).slice(0, 200)])),
				rebaseDone: (Array.isArray(raw.rebaseDone) ? raw.rebaseDone : []).filter((x: any) => typeof x === "string").slice(-8), marks: { ...raw.marks }, active: { ...raw.active },
				// The iLO log findings (kept 24 h) survive a restart: they are rebuilt from the file entry by entry (bounded to 50,
				// only iml:/iel: keys, a known level, text clipped), never trusted as a whole, so a damaged file cannot throw here.
				logFindings: (Array.isArray(raw.logFindings) ? raw.logFindings : []).filter((x: any) => x && typeof x.at === "string" && x.f && typeof x.f.key === "string" && /^(iml|iel):/.test(x.f.key) && ["info", "watch", "alert", "critical"].includes(x.f.level))
					.slice(-50).map((x: any) => ({ at: x.at, f: { key: String(x.f.key).slice(0, 80), level: x.f.level, text: String(x.f.text ?? "").slice(0, 240) } })),
				// Final review I1: the held findings, rebuilt the same way (bounded to 50, alert level only, a parsable time).
				heldFindings: (Array.isArray(raw.heldFindings) ? raw.heldFindings : []).filter((x: any) => x && typeof x.at === "string" && Number.isFinite(Date.parse(x.at)) && x.f && typeof x.f.key === "string" && x.f.level === "alert")
					.slice(-50).map((x: any) => ({ at: x.at, f: { key: String(x.f.key).slice(0, 80), level: "alert" as Level, text: String(x.f.text ?? "").slice(0, 240) } })),
				a2ap: raw.a2ap && typeof raw.a2ap.at === "string" ? { at: raw.a2ap.at.slice(0, 40), prev: typeof raw.a2ap.prev === "boolean" ? raw.a2ap.prev : null } : null };
		} catch (e: any) { loseState(`could not be read (${errText(e)})`, true); }
	} else if (existsSync(markFile)) {
		// An earlier run saved a state here (it left the marker) but the file is gone: the same conservative path.
		loseState("is missing although the monitor has run here before", false);
	}
	/** Write the state; false when it could not be written (the caller then does not act). */
	const save = (): boolean => {
		try {
			writeAtomic(stFile, JSON.stringify(S, null, 1)); saveError = undefined;
			// The marker goes down after the first good save (a failed marker write only means a lost state is not recognised later).
			if (!markWritten) { try { writeAtomic(markFile, iso(now())); markWritten = true; } catch {} }
			return true;
		}
		catch (e) { saveError = errText(e); console.error(`hardware: cannot save ${basename(stFile)}: ${saveError}`); return false; }
	};
	if (stateLost) save();

	// hardware.json: an unreadable file keeps the last good settings (never the defaults over it), as the guard does.
	let goodCfg: HwConfig | undefined, cfgError: string | undefined;
	const config = (trackErr = true): HwConfig => {
		try {
			const raw = JSON.parse(readFileSync(cfgFile, "utf8"));
			const bad = checkConfig(raw);
			if (bad) throw new Error(bad);
			const c: HwConfig = { ...DEFAULT_HW_CONFIG, ...raw, ctrl: { ...DEFAULT_HW_CONFIG.ctrl, ...raw.ctrl }, pct: { ...DEFAULT_HW_CONFIG.pct, ...raw.pct } };
			if (trackErr) { goodCfg = c; cfgError = undefined; }
			return c;
		} catch (e) {
			if (!existsSync(cfgFile)) return structuredClone(DEFAULT_HW_CONFIG);
			if (trackErr) cfgError = errText(e);
			return goodCfg ?? structuredClone(DEFAULT_HW_CONFIG); // the defaults are observe in both scopes
		}
	};
	/** The breaker's "scope returns to observe": rewrite hardware.json with the scope in observe, keeping every other key. */
	const scopeToObserve = (scope: "overheat" | "hung") => {
		if (goodCfg) goodCfg = { ...goodCfg, [scope]: "observe" };
		try {
			const raw = existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, "utf8")) : { ...DEFAULT_HW_CONFIG };
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
			raw[scope] = "observe";
			writeAtomic(cfgFile, JSON.stringify(raw, null, 1));
		} catch (e) { console.error(`hardware: could not set ${scope} to observe in ${basename(cfgFile)}: ${errText(e)}`); }
	};

	// The slow readings (in memory: after a restart they are "pending" until the first slow read).
	// ok: null = not tried yet (pending: listed as stale to evaluate so nothing is judged from it, but no stale finding).
	const slow = {
		power: null as Readings["psus"] | null, powerOk: null as boolean | null,
		// Wave 1.1: the consumed watts of the last Power read; wattsFresh is true until the next tick has stored it once.
		watts: null as number | null, wattsFresh: false,
		imlNew: null as LogEntry[] | null, imlOk: null as boolean | null, ielNew: null as LogEntry[] | null, ielOk: null as boolean | null,
		dom0: null as { ctrl: Ctrl | null; xen: string[] } | null, dom0Ok: null as boolean | null, ctrlFresh: false,
		// The last REAL controller temperature and when ssacli gave it. For display only (status ctrl_last): the rules
		// still see each sample once (readings.ctrl.tempC is null on the ticks between fresh reads), so a stale value
		// shown here can never count as a second reading. Kept when a later read fails, so the age tells how old it is.
		ctrlLast: null as { tempC: number; at: string } | null,
		// The last REAL controller firmware ssacli gave, with its time (phase 13: firmware.ts reads it through
		// ctrlFirmware(); no monitoring rule uses it).
		ctrlFw: null as { firmware: string; at: number } | null,
		why: {} as Record<string, string>, at: null as string | null,
	};
	let dom0Inflight: Promise<void> | null = null;
	const readDom0 = (): Promise<void> => {
		if (dom0Inflight) return dom0Inflight;
		const p = (async () => {
			try {
				const out = parseDom0(await d.dom0Read());
				slow.dom0 = out; slow.dom0Ok = true; slow.ctrlFresh = true; delete slow.why.dom0;
				if (out.ctrl && typeof out.ctrl.tempC === "number") slow.ctrlLast = { tempC: out.ctrl.tempC, at: iso(now()) };
				if (out.ctrl && typeof out.ctrl.firmware === "string" && out.ctrl.firmware) slow.ctrlFw = { firmware: out.ctrl.firmware, at: now() };
				// The controller's slot and firmware from the first ssacli read that has a controller (hw-rules keeps the
				// fixed limits and the offline rule on that slot when ssacli later stops answering).
				if (out.ctrl && S.base.ctrlSlot === undefined) S.base.ctrlSlot = out.ctrl.slot;
				if (out.ctrl && S.base.firmware === "" && out.ctrl.firmware) S.base.firmware = out.ctrl.firmware;
			} catch (e) {
				slow.dom0 = null; slow.dom0Ok = false; slow.ctrlFresh = false; slow.why.dom0 = errText(e);
			}
		})().finally(() => { dom0Inflight = null; });
		dom0Inflight = p;
		track(p);
		return p;
	};

	let ticking = false, slowRunning = false, started = false, a1Busy = false, a2Busy = false;
	/** when a tick last FINISHED (not saved: empty after a restart). lastTickAt is set at a tick's START and keeps its gap-rule meaning. */
	let lastCompleteTick: string | null = null;
	/** Roadmap 2.1 (host_maintenance gates, ruling 14): the last tick's reachability probes, kept read-only for
	 *  hostReachable(). silentSince cannot answer "is the host reachable": decideHung clears it whenever the iLO power is
	 *  not On, so a powered-off host reads null there. In memory only: after a restart there is none until the first tick. */
	let lastProbes: { at: number; dom0: boolean; xapi: boolean; power: string } | null = null;
	/** consecutive ticks each stale:* finding has been present (in memory: after a restart it needs two ticks again) */
	const staleRun: Record<string, number> = {};
	/** the configured XO uuid was absent from the last fresh, non-empty VM list (set each tick that has a list) */
	let xoNotFound = false;
	/** the last priority-2 push per finding key (in memory): at most one per key per P2_KEY_MS unless its level rises */
	const p2Last: Record<string, { at: number; level: Level }> = {};
	let lastFindings: Finding[] = [], tickWhy: Record<string, string> = {}, pending: string[] = [];

	const once = (key: string, fn: () => void) => { if (S.marks[key]) return; S.marks[key] = iso(now()); fn(); };
	const clearMarks = (prefix: string) => { for (const k of Object.keys(S.marks)) if (k.startsWith(prefix)) delete S.marks[k]; };
	const wouldAct = (scope: "overheat" | "hung", what: string, text: string) => once(`wa:${scope}:${what}`, () => {
		S.st.wouldAct = [...S.st.wouldAct, { at: iso(now()), scope, what }].slice(-100);
		push(0, `WOULD have acted (${scope}, observe mode): ${text}`, { unlimited: true });
		logmd(`would act (${scope} in observe mode): ${text}`);
	});
	const nameOf = (uuid: string) => S.known.find((v) => v.uuid === uuid)?.name ?? uuid;

	/** The breaker: the hung scope stops acting until the owner resets it (hardware-ctl.sh reset); it returns to observe. */
	const tripBreaker = (why: string) => {
		S.st.breaker = true; save();
		scopeToObserve("hung");
		logmd(`breaker tripped: ${why}. The hung scope is back in observe; only the owner resets the breaker (hardware-ctl.sh reset).`);
		push(2, `Host monitor stopped acting: ${why}. Owner reset needed.`);
	};

	// ---- A1: clean guest shutdown (off the tick: XO's clean shutdown can take minutes per VM) ----
	/** XO is identified by SITE_XO_UUID alone (wave 2, owner's decision): never by address (a guest agent may report none or another
	 *  one, and a rebuilt or spoofed VM may carry XO's), never by a remembered sighting. */
	const xoUuid = (d.xoVmUuid ?? "").trim().toLowerCase();
	const isXo = (v: HwVm) => xoUuid !== "" && v.uuid.toLowerCase() === xoUuid;
	/** The running VMs A1 shuts down: every running VM except XO (a halted XO record is simply not a target). */
	const candidates = (list: HwVm[]) => list.filter((v) => v.running && !isXo(v));
	/** "The guests are down": a FRESH VM list in which every VM except XO is halted. Callers pass this tick's list only; with no
	 *  list (vmsNow null: XO or its API cannot be reached) nothing is proven and the answer is "not down". Accepted trade-off: if XO
	 *  itself is down there is no list, so A1b (the power button) never fires on that evidence. */
	const guestsAreDown = (list: HwVm[]) => xoUuid !== "" && candidates(list).length === 0;
	const shutdownOrder = (list: HwVm[]) => [...list.filter((v) => v.tags.includes("sandbox")), ...list.filter((v) => !v.tags.includes("sandbox") && v.tags.includes("agent-built")),
		...list.filter((v) => !v.tags.includes("sandbox") && !v.tags.includes("agent-built"))];
	/** An A1 episode is open: a1 exists and has not been closed by a cool period. */
	const a1Open = () => S.st.a1 !== null && !S.a1Closed;
	function startA1(list: HwVm[], cause: string, holder: string | undefined) {
		// First run of an EPISODE (none yet, or the last one closed): a new a1.at; the uuids stopped in earlier episodes
		// stay on the owner's list (nothing restarts them).
		const first = !a1Open();
		const before = { a1: S.st.a1, closed: S.a1Closed, failedSet: S.a1Failed };
		S.st.a1 = first ? { at: iso(now()), stopped: [...(S.st.a1?.stopped ?? [])], phase: "shutting" } : { ...S.st.a1!, phase: "shutting" };
		if (first) { S.a1Closed = false; S.a1Failed = null; }
		if (!save()) { S.st.a1 = before.a1; S.a1Closed = before.closed; S.a1Failed = before.failedSet; once("a1:nosave", () => push(2, "Overheat: could NOT act (the monitor's state could not be saved). Check the host now.")); return; }
		// Final-review I3: the marker is written AFTER the shutdown run (inside later(), below), never before it, so a store
		// that blocks or throws cannot delay the first clean shutdown; it carries the episode's own time.
		const markAt = now();
		a1Busy = true;
		const targets = shutdownOrder(candidates(list));
		const extra = "";
		later(async () => {
			try {
				// Every run switches the autopilot off (idempotent): the owner may have switched it on between runs.
				try { await d.autopilotOff(`hardware monitor A1 (overheat): ${cause}`); } catch (e) { once(`a1:apoff:${S.st.a1!.at}`, () => logmd(`could not switch the autopilot off: ${errText(e)}`)); }
				if (first) {
					push(2, targets.length ? `Overheat: ${cause}. Shutting down ${targets.length} guest(s), XO left running${extra}.`
						: `Overheat: ${cause}. The guests are already down (XO left running)${extra}; the power button follows at ${config().pct.powerbutton} % of a limit.`);
					logmd(`A1 overheat (${cause}): autopilot off; clean shutdown through XO of ${targets.map((v) => v.name).join(", ") || "no guests"}; XO VM left running${extra}${holder ? `; ops lock held by ${holder} (not waited for)` : ""}.`);
					changes(`Hardware monitor A1 (overheat: ${cause}): autopilot switched off; clean shutdown of ${targets.map((v) => v.name).join(", ") || "no guests"}${extra}`,
						"host guests (through XO); STATE_DIR/autopilot.json",
						"Once the cause is fixed: start the stopped VMs again (hardware-ctl.sh status lists them) and switch the autopilot on (autopilot-ctl.sh on)");
				}
				let ok = 0;
				const failed: string[] = [], errors: string[] = [];
				for (const v of targets) {
					let r = false;
					// A throw (including the deps' own time limit) is a failed shutdown; the next run retries it.
					try { r = await d.shutdown(v.uuid); } catch (e) { errors.push(`${v.name}: ${errText(e)}`); }
					if (r) { ok++; if (!S.st.a1!.stopped.includes(v.uuid)) S.st.a1!.stopped.push(v.uuid); save(); } else failed.push(v.name);
				}
				if (first) metricMark("hardware", "overheat episode opened (A1)", markAt);
				S.st.a1 = { ...S.st.a1!, phase: "down" };
				S.a1LastRun = iso(now());
				// Re-runs (every A1_RETRY_MS while a guest refuses) push and log only when the outcome changes: the first run
				// of an episode, or a different set of failed guests.
				const failedSet = [...failed].sort().join(",");
				const changed = first || failedSet !== S.a1Failed;
				S.a1Failed = failedSet;
				save();
				if (changed) {
					logmd(`A1 shutdown run ended: ${ok} of ${targets.length} guest(s) shut down${failed.length ? `; failed: ${failed.join(", ")}` : ""}${errors.length ? ` (${errors.join("; ")})` : ""}.`);
					push(2, `Overheat: ${ok} of ${targets.length} guest(s) shut down${failed.length ? `, ${failed.length} failed (retrying every ${A1_RETRY_MS / MIN} min)` : ""}. Nothing restarts by itself.`);
				}
			} finally { a1Busy = false; triggerSlow(); }
		});
	}
	async function pressPowerButton(sysState: string | undefined, pct: number) {
		// The button toggles: pressed on a host that is already off it would power it ON. So press only when this tick's
		// System read says On, and record phase "powerbutton" first (decideOverheat answers "none" after that).
		if (sysState !== "On") { once("oh:pb-not-on", () => logmd(`A1b due (${Math.round(pct * 100)} % of a critical limit, guests down) but the iLO does not report power On (${sysState || "no reading"}): the power button is not pressed.`)); return; }
		const before = S.st.a1;
		S.st.a1 = { ...S.st.a1!, phase: "powerbutton" };
		if (!save()) { S.st.a1 = before; once("a1b:nosave", () => push(2, "Overheat with guests down: could NOT press the power button (state not saved). Check the host now.")); return; }
		let res: { ok: boolean; detail: string };
		try { res = await d.ilo.reset("PushPowerButton"); } catch (e) { res = { ok: false, detail: errText(e) }; }
		logmd(`A1b: ${Math.round(pct * 100)} % of a critical limit on two readings with the guests down: power button ${res.ok ? "pressed" : "NOT pressed"} through the iLO (${res.detail}).`);
		changes(`Hardware monitor A1b (overheat, guests down, ${Math.round(pct * 100)} % of a critical limit): iLO PushPowerButton (${res.detail})`, "host (iLO)",
			"Fix the cause, then power the host on (iLO or the front button); start the VMs and switch the autopilot on by hand");
		push(2, res.ok ? `Overheat with guests down at ${Math.round(pct * 100)} % of a critical limit: power button pressed (orderly host shutdown). Power on by hand once fixed.`
			: `Overheat with guests down: power button NOT pressed (${res.detail}). Check the host now.`);
		triggerSlow();
	}

	// ---- A2: NMI, ForceRestart, boot wait, health, staged starts ----
	async function sendNmi(silentSince: string | null) {
		const before = { lastResetAt: S.st.lastResetAt, a2: S.st.a2, a2x: S.a2x };
		const t = now();
		S.st.lastResetAt = iso(t);
		// Roadmap 2.7 final review I5 / M1 (Ruling O): a restore-test copy is never a guest of the hung-host recovery: it is not
		// recorded here, so A2 never starts it again (it has no network, and nothing would supervise it after the start).
		S.st.a2 = { phase: "nmi-sent", at: iso(t), running: S.known.filter((v) => v.running && !isCopyVm(v)).map((v) => v.uuid) };
		S.a2x = { started: [], failed: [], pausedSince: null };
		// Review Focus 4: on disk BEFORE the NMI, so a broker restarted from here on never resets twice within 24 h.
		if (!save()) {
			S.st.lastResetAt = before.lastResetAt; S.st.a2 = before.a2; S.a2x = before.a2x;
			once(`a2:nosave:${silentSince}`, () => push(2, "Host hung: could NOT act (the monitor's state could not be saved). Check the host now."));
			return;
		}
		const mins = silentSince ? Math.round((t - Date.parse(silentSince)) / MIN) : 0;
		push(2, `Host silent ${mins} min while the iLO says it is on: sending NMI; forced restart in ${config().nmiWaitMin} min if still silent.`);
		let res: { ok: boolean; detail: string };
		try { res = await d.ilo.reset("Nmi"); } catch (e) { res = { ok: false, detail: errText(e) }; }
		// Final-review I3: the marker only after the NMI request has returned (a blocking store cannot delay it), at the record's time.
		metricMark("hardware", "hung host record opened (A2 NMI)", t);
		logmd(`A2 hung host: silent ${mins} min (dom0 SSH, XAPI, XO and every keep-running probe), router and iLO answering, power On, POST finished: NMI ${res.ok ? "sent" : "NOT sent"} (${res.detail}). VMs running at the last good read: ${S.st.a2.running.map(nameOf).join(", ") || "none"}.`);
		changes(`Hardware monitor A2 (hung host, silent ${mins} min): NMI through the iLO (${res.detail})`, "host (iLO)", "None: an NMI asks Xen for a crash dump (see /var/crash on dom0); the monitor forces a restart if the host stays silent");
		if (!res.ok) push(2, `Host hung: the NMI was NOT sent (${res.detail}).`);
		triggerSlow();
	}
	async function sendForce() {
		const before = S.st.a2;
		const t = now();
		S.st.a2 = { ...S.st.a2!, phase: "forced", at: iso(t) };
		if (!save()) { S.st.a2 = before; once(`a2:nosave-force:${before?.at}`, () => push(2, "Host hung: could NOT force a restart (state not saved). Check the host now.")); return; }
		let res: { ok: boolean; detail: string };
		try { res = await d.ilo.reset("ForceRestart"); } catch (e) { res = { ok: false, detail: errText(e) }; }
		logmd(`A2: host still silent ${config().nmiWaitMin} min after the NMI: ForceRestart ${res.ok ? "sent" : "NOT sent"} through the iLO (${res.detail}).`);
		changes(`Hardware monitor A2 (hung host): ForceRestart through the iLO (${res.detail})`, "host (iLO)", "None: a forced restart cannot be undone; the monitor waits for the host, runs host-health.sh and starts the recorded VMs");
		if (!res.ok) { S.st.a2 = { ...S.st.a2!, phase: "failed" }; tripBreaker(`the forced restart was not sent (${res.detail})`); return; }
		push(2, `Host still silent after the NMI: forced restart sent at ${hhmm(t)}.`);
		triggerSlow();
	}
	/** The autopilot is switched off while A2's recovery runs (it would start the keep-running VMs whatever the temperature), after
	 *  remembering its switch. Idempotent (a2ap is persisted: a broker restart in the middle does not forget the previous state). */
	function a2ApOff() {
		if (S.a2ap) return;
		let prev: boolean | null = null;
		try { prev = d.autopilotEnabled(); } catch { prev = null; }
		S.a2ap = { at: iso(now()), prev }; save();
		later(async () => { try { await d.autopilotOff("hardware monitor A2 (hung host): recovery after the forced restart"); } catch (e) { logmd(`A2: could not switch the autopilot off: ${errText(e)}`); } });
		logmd(`A2: autopilot switched off for the recovery (it was ${prev === true ? "on" : prev === false ? "already off" : "in an unreadable state"}).`);
		changes("Hardware monitor A2 (hung host): autopilot switched off while the host boots and the VMs start again", "STATE_DIR/autopilot.json",
			"Switch it on again by hand (autopilot-ctl.sh on) if the monitor did not (it does so only after every recorded VM started)");
	}
	/** The end of A2's recovery. restore = a clean finish: the autopilot goes back on, but only when it was on before and no overheat
	 *  shutdown (A1) is in force. Every other end leaves it OFF and tells the owner (as A1 does). */
	function a2ApEnd(restore: boolean, why: string) {
		const ap = S.a2ap;
		if (!ap) return;
		S.a2ap = null; save();
		if (ap.prev !== true) { logmd(`A2: recovery over (${why}); the autopilot stays as it was before (${ap.prev === false ? "off" : "unreadable"}).`); return; }
		if (restore && !a1Open()) {
			// Only when the switch still carries the monitor's own off_by note: if anyone else changed it meanwhile (the owner's
			// autopilot-ctl.sh), their setting stands and nothing is switched on.
			later(async () => {
				try {
					if (await d.autopilotOn("hardware monitor A2 (hung host): recovery finished")) { logmd(`A2: recovery finished (${why}); the autopilot is switched on again.`); push(2, "Autopilot switched on again after the host recovery."); }
					else logmd(`A2: recovery finished (${why}); the autopilot's switch was changed by someone else meanwhile, so it is left as it is.`);
				} catch (e) { logmd(`A2: could not switch the autopilot on again: ${errText(e)}`); push(2, "Autopilot could NOT be switched on again after the recovery. Switch it on by hand."); }
			});
		} else {
			logmd(`A2: recovery ended (${why}); the autopilot is left OFF.`);
			push(2, `Autopilot left OFF (${why}). Switch it on by hand (autopilot-ctl.sh on) once the host is checked.`);
		}
	}
	/** One step of the recovery after a forced restart, per tick (never a long wait inside one tick). */
	function recoveryStep(p: Probes | null, vmsNow: HwVm[] | null, findings: Finding[], thermalOk: boolean, cfg: HwConfig) {
		const a2 = S.st.a2;
		if (!a2 || a2Busy) return;
		const t = now();
		// "forced": the restart went out; "nmi-sent" with dom0, XAPI and XO all answering: the host came back after the NMI
		// alone (Xen may write its crash dump and reboot by itself). Either way the same boot, health and start path follows.
		if (a2.phase === "forced" || (a2.phase === "nmi-sent" && p && p.dom0 && p.xapi && p.xo)) {
			if (a2.phase === "nmi-sent") logmd("A2: the host answers again after the NMI (no forced restart needed); checking its health.");
			S.st.a2 = { ...a2, phase: "booting" }; save();
		}
		// From here to the end of the recovery the autopilot is off (a state saved before this existed gets it on the next tick).
		if (!S.a2ap && (S.st.a2!.phase === "booting" || S.st.a2!.phase === "starting")) a2ApOff();
		if (S.st.a2!.phase === "booting") {
			const at = Date.parse(S.st.a2!.at);
			if (p && p.dom0 && p.xapi && p.xo) {
				a2Busy = true;
				later(async () => {
					try {
						let h: { pass: boolean; line: string };
						try { h = await d.health(); } catch (e) { h = { pass: false, line: errText(e) }; }
						if (!h.pass) { S.st.a2 = { ...S.st.a2!, phase: "failed" }; tripBreaker(`host-health failed after the forced restart (${h.line.slice(0, 80)})`); a2ApEnd(false, "host-health failed"); return; }
						if (a1Open()) {
							S.st.a2 = { ...S.st.a2!, phase: "done" }; save();
							logmd(`A2: host back after the forced restart and host-health passed; an overheat shutdown (A1) was in force, so no VM is started (the owner decides).`);
							push(2, `Host back after a forced restart, health passed. An overheat shutdown was in force: nothing started.`);
							a2ApEnd(false, "an overheat shutdown is in force");
							return;
						}
						S.st.a2 = { ...S.st.a2!, phase: "starting" }; save();
						logmd(`A2: host back after the forced restart and host-health passed (${h.line.slice(0, 120)}); starting the recorded VMs one at a time.`);
					} finally { a2Busy = false; }
				});
			} else if (!(t - at <= cfg.bootWaitMin * MIN)) {
				// An unreadable time counts as expired: it ends in "failed" with the breaker on, never in a further reset.
				S.st.a2 = { ...S.st.a2!, phase: "failed" };
				tripBreaker(`the host did not come back within ${cfg.bootWaitMin} min of the forced restart`);
				a2ApEnd(false, "the host boot failed");
			}
			return;
		}
		if (S.st.a2!.phase !== "starting") return;
		if (!vmsNow) {
			// XO's VM list is not readable: wait for it, but not for ever. After A2_LIST_MAX_MS the recovery ends "failed" (the
			// autopilot stays off) and the owner is told.
			S.a2x.noListSince ??= iso(t);
			if (t - Date.parse(S.a2x.noListSince) > A2_LIST_MAX_MS) {
				S.st.a2 = { ...S.st.a2!, phase: "failed" }; S.a2x.noListSince = null; save();
				logmd(`A2: XO's VM list stayed unreadable for ${A2_LIST_MAX_MS / MIN} min after the host came back; the staged starts end here.`);
				push(2, `Host restarted but XO's VM list has been unreadable for ${A2_LIST_MAX_MS / MIN} min: no VM was started by the monitor. Check XO.`);
				a2ApEnd(false, "XO's VM list stayed unreadable");
			} else save();
			return;
		}
		S.a2x.noListSince = null;
		const cur = S.st.a2!;
		const running = new Set(vmsNow.filter((v) => v.running).map((v) => v.uuid));
		const exists = new Set(vmsNow.map((v) => v.uuid));
		const keep = new Set(d.keepNames?.() ?? []);
		// Ruling O (N1: tag AND prefix): a restore copy NOW is never started (an A2 record written before this rule may still list one).
		const copies = new Set(vmsNow.filter(isCopyVm).map((v) => v.uuid));
		const todo = cur.running.filter((u) => exists.has(u) && !copies.has(u) && !running.has(u) && !S.a2x.started.includes(u) && !S.a2x.failed.includes(u));
		todo.sort((a, b) => Number(keep.has(nameOf(b))) - Number(keep.has(nameOf(a))));
		const finish = (why: string, clean = false) => {
			S.st.a2 = { ...cur, phase: "done" }; S.a2x.pausedSince = null; save();
			const up = cur.running.filter((u) => running.has(u)).length;
			logmd(`A2 finished: ${why}; ${up} of ${cur.running.length} recorded VMs running${S.a2x.failed.length ? `; failed to start: ${S.a2x.failed.map(nameOf).join(", ")}` : ""}.`);
			push(2, `Host restarted at ${hhmm(Date.parse(cur.at))}: ${why}; ${up}/${cur.running.length} VMs running.`);
			{ const restore = clean && S.a2x.failed.length === 0; a2ApEnd(restore, restore ? "all recorded VMs started" : clean ? "some VMs failed to start" : "the starts were stopped early"); }
		};
		if (todo.length === 0) { finish("all recorded VMs started", true); return; }
		// Gate on temperatures only (temp:* findings): an IML entry from the reboot is not a reason to keep VMs down.
		// Pause on a temperature at watch; stop on a temperature, an offline sensor (the controller's slot sensor vanishes
		// when it hangs) or a vanished controller at alert or above (design: "stop starting if one reaches alert").
		const temps = findings.filter((f) => f.key.startsWith("temp:"));
		const hot = findings.find((f) => (f.key.startsWith("temp:") || f.key.startsWith("sensor-offline:") || f.key === "ctrl:gone") && RANK[f.level] >= RANK.alert);
		if (hot) { finish(`starts stopped at a hardware alert (${hot.text})`); return; }
		if (!thermalOk || temps.some((f) => f.level === "watch")) {
			S.a2x.pausedSince ??= iso(t);
			if (t - Date.parse(S.a2x.pausedSince) > PAUSE_MAX_MS) finish(`starts stopped: temperatures not clear for ${PAUSE_MAX_MS / MIN} min`);
			else save();
			return;
		}
		S.a2x.pausedSince = null;
		const u = todo[0];
		a2Busy = true;
		later(async () => {
			try {
				let ok = false;
				try { ok = await d.startVm(u); } catch (e) { logmd(`A2: start of ${nameOf(u)} failed: ${errText(e)}`); }
				(ok ? S.a2x.started : S.a2x.failed).push(u);
				save();
			} finally { a2Busy = false; }
		});
	}

	function triggerSlow() { later(() => slowTick()); }

	async function slowTick() {
		if (slowRunning) return;
		slowRunning = true;
		try {
			const cfg = config();
			if (!cfg.enabled) return;
			const [pw, iml, iel] = await Promise.allSettled([d.ilo.get("Chassis/1/Power/"), d.ilo.getLogTail("IML"), d.ilo.getLogTail("IEL")]);
			if (pw.status === "fulfilled") {
				slow.power = parsePower(pw.value); slow.powerOk = true; delete slow.why.power;
				slow.watts = powerWatts(pw.value); slow.wattsFresh = true;
				if (!S.baseHave.power && slow.power.length > 0) { S.base.psus = Object.fromEntries(slow.power.map((p) => [p.name, p.present ? p.health : "Absent"])); S.baseHave.power = true; }
			} else { slow.powerOk = false; slow.why.power = errText(pw.reason); }
			if (iml.status === "fulfilled") { slow.imlNew = iml.value; slow.imlOk = true; delete slow.why.iml; } else { slow.imlOk = false; slow.why.iml = errText(iml.reason); }
			if (iel.status === "fulfilled") { slow.ielNew = iel.value; slow.ielOk = true; delete slow.why.iel; } else { slow.ielOk = false; slow.why.iel = errText(iel.reason); }
			await readDom0();
			slow.at = iso(now());
			save();
			// Off this run's busy window (slowRunning would drop a triggerSlow from A1/A2 meanwhile): tracked in the background.
			if (d.metrics) later(() => readBios());
		} finally { slowRunning = false; }
	}

	// ---- Wave 1.1: history store hooks (all fail-open: one console line an hour at most per kind) ----
	const metricLog: Record<string, number> = {};
	const metricFail = (what: string, e: unknown) => {
		const t = now();
		if (metricLog[what] !== undefined && t - metricLog[what] < 60 * MIN) return;
		metricLog[what] = t;
		console.error(`hardware: metrics ${what} failed: ${errText(e)}`);
	};
	/** One marker; `at` defaults to now. Never throws (the act paths call it after their action has started). */
	const metricMark = (kind: Marker["kind"], label: string, at: number = now()) => {
		if (!d.metrics) return;
		try { d.metrics.mark({ at, kind, label }); } catch (e) { metricFail("mark", e); }
	};
	/** The two trend findings from the last 15 minutes of raw hw.ctrl.slot / hw.inlet. The query is synchronous SQLite, so it
	 *  asks for exactly these two series (at most 60 points each). The tick's own reading is stored after this runs, so
	 *  the latest point is the previous tick's (30 s old at most). Skipped quietly when the store is missing, off or not ok. */
	const trendState: TrendState = {}; // the rules' hysteresis, in memory only (a restart starts clean)
	/** The highest reading of a series inside the 15-minute window ending at t, rounded to whole C; null when there is none. */
	const highest = (pts: [number, number | null][], t: number): number | null => {
		let hi: number | null = null;
		for (const p of pts) if (p[0] >= t - TREND_WINDOW_MS && p[0] <= t && typeof p[1] === "number" && Number.isFinite(p[1]) && (hi === null || p[1] > hi)) hi = p[1];
		return hi === null ? null : Math.round(hi);
	};
	function trendNow(t: number): Finding[] {
		const m = d.metrics;
		if (!m || typeof m.query !== "function" || (typeof m.ok === "function" && !m.ok())) return [];
		try {
			const res = m.query({ series: ["hw.ctrl.slot", "hw.inlet"], from: t - TREND_WINDOW_MS, to: t, maxPoints: 60 });
			if (res.error) return [];
			const pick = (n: string) => { const s = res.series.find((x) => x.name === n); return s && s.step === "raw" ? s.points : []; };
			const ctrl = pick("hw.ctrl.slot"), inlet = pick("hw.inlet");
			// Roadmap 3.6: a fast rise is kept as a marker so a chart can show it after the finding is gone. One marker per
			// episode: written only when the key is NEW in the hysteresis state (absent -> present); clearing writes none.
			// Known limit (Task 2 minor, kept): the hysteresis lives in memory, so a broker restart in the middle of a rise
			// writes a SECOND marker for the same episode at the first tick after the start. Both are real rise keys; the
			// agent's feed-line match takes the nearest marker in its window (Ruling L, I6), so the feed line still maps to one.
			const had = new Set(Object.keys(trendState));
			const out = trendFindings({ ctrl, inlet }, t, trendState);
			for (const f of out) {
				if (had.has(f.key)) continue;
				const peak = highest(f.key === "trend:ctrl" ? ctrl : inlet, t);
				// The finding's own words are fixed ("controller +11 C in 8 min"); the peak is the highest reading in its window.
				metricMark("trend", peak === null ? f.text : `${f.text} (peak ${peak} C)`, t);
			}
			return out;
		} catch (e) { metricFail("trend", e); return []; }
	}
	const seen = createSeen(join(d.stateDir, "metrics-seen.json"));
	let biosAt = -Infinity, biosWarned = false, biosBusy = false;
	/** The BIOS ThermalConfig (iLO Systems/1/Bios/, read-only, the monitor account), at most every 30 min. A change against the
	 *  last value seen (kept in metrics-seen.json) is one bios marker; the first sighting is none. Any other answer (an error,
	 *  a 404, not an object, no ThermalConfig) is logged once per broker run and makes no marker. The path is not yet proven
	 *  on this iLO 4 (the deploy step checks it live). */
	async function readBios() {
		if (!d.metrics || biosBusy || now() - biosAt < BIOS_EVERY_MS) return;
		biosBusy = true; biosAt = now();
		try {
			let v: string | null = null, why = "";
			try { v = biosThermal(await d.ilo.get("Systems/1/Bios/")); if (v === null) why = "the answer holds no ThermalConfig text"; } catch (e) { why = errText(e); }
			if (v === null) {
				if (!biosWarned) { biosWarned = true; console.error(`hardware: BIOS ThermalConfig not readable (Systems/1/Bios/: ${why}); no bios markers until it is`); }
				return;
			}
			const old = seenChange(seen, "bios_thermal", v);
			if (old !== null) metricMark("bios", `ThermalConfig ${old} -> ${v}`);
		} catch (e) { metricFail("bios", e); } finally { biosBusy = false; }
	}

	type Part = "fans" | "health" | "power";
	const PARTS: Part[] = ["fans", "health", "power"];
	const baseText = (part: Part, b: Baseline = S.base) =>
		part === "fans" ? `missing fans ${b.fansMissing.join(", ") || "none"}` : part === "health" ? `system health ${b.health || "unknown"}` : `power supplies ${Object.entries(b.psus).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`;
	/** Is a re-baseline allowed to take effect right now? null = yes, else the reason. Episodes (a1 open, a2 not done), an
	 *  unacknowledged state loss and a maintenance lock all defer it: a baseline taken then could hide a real fault. */
	const rebaseBlock = (): string | null => {
		if (a1Open()) return "an overheat episode (a1) is open";
		if (S.st.a2 && S.st.a2.phase !== "done") return `a hung-host record (a2, phase ${S.st.a2.phase}) is open`;
		if (stateLost && !stateLostAck) return "the monitor's state was lost and not yet acknowledged (hardware-ctl.sh reset)";
		let lock: ReturnType<HardwareDeps["lock"]> = null;
		try { lock = d.lock(); } catch { lock = { kind: "maintenance", holder: "unreadable lock" }; }
		if (lock?.kind === "maintenance") return "a maintenance lock is held";
		return null;
	};

	/** hardware-rebaseline.json (written by hardware-ctl.sh rebaseline, owner only): {parts: ["fans"|"health"|"power", ...], actor, at}.
	 *  Read at the start of a tick (also while the monitor is disabled), AFTER consumeReset. It does not touch the baseline: it
	 *  records the request as PENDING in the saved state, together with the request's identity (its "at" and the file's mtime),
	 *  in the same save; only then is the file deleted. A file whose identity is already recorded is never applied again (it is
	 *  deleted again, logged once), so a file that cannot be deleted, or a broker that died between the save and the delete,
	 *  cannot make the baseline follow live readings. REFUSED (file deleted, reason logged) while an a1 / a2 episode is open or
	 *  the state loss is unacknowledged. An unreadable file is deleted and logged, nothing changed. A state that cannot be saved
	 *  keeps the file and records nothing. The retake itself is retakePending, at the end of a tick. */
	function consumeRebaseline() {
		const f = join(d.stateDir, "hardware-rebaseline.json");
		if (!existsSync(f)) return;
		const drop = () => { try { unlinkSync(f); return true; } catch (e) { console.error(`hardware: cannot delete ${basename(f)}: ${errText(e)}`); return false; } };
		let raw: any, parts: Part[], ident: string;
		try {
			raw = JSON.parse(readFileSync(f, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
			if (!Array.isArray(raw.parts) || raw.parts.length === 0 || !raw.parts.every((p: any) => PARTS.includes(p))) throw new Error("parts must be a non-empty list of fans, health, power");
			parts = [...new Set<Part>(raw.parts)];
			ident = `${String(raw.at ?? "").slice(0, 40)}|${Math.round(statSync(f).mtimeMs)}`;
		} catch (e) {
			drop();
			logmd(`hardware-rebaseline.json could not be read (${errText(e)}); it was deleted and the baseline was not changed.`);
			return;
		}
		if (S.rebaseDone.includes(ident)) {
			once(`rebaseline:dup:${ident}`, () => logmd("hardware-rebaseline.json was already applied (same request identity); it is deleted again and not applied twice."));
			drop();
			return;
		}
		const actor = String(typeof raw.actor === "string" ? raw.actor : "an unknown session").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 60);
		const refuse = rebaseBlock();
		if (refuse !== null && !/maintenance/.test(refuse)) {
			// Episodes and a lost state refuse outright; a maintenance lock only defers (the request waits as pending).
			S.rebaseDone = [...S.rebaseDone, ident].slice(-8);
			save();
			drop();
			logmd(`rebaseline requested by ${actor} REFUSED: ${refuse} (a new baseline then could hide a real fault). Close it with hardware-ctl.sh reset, then ask again. The request was deleted; the baseline is unchanged.`);
			return;
		}
		const before = { pending: { ...S.rebasePending }, done: S.rebaseDone };
		const olds: string[] = [];
		for (const p of parts) { if (S.rebasePending[p] === undefined) S.rebasePending[p] = baseText(p); olds.push(`${p}: ${S.rebasePending[p]}`); }
		S.rebaseDone = [...S.rebaseDone, ident].slice(-8);
		if (!save()) { S.rebasePending = before.pending; S.rebaseDone = before.done; once("rebaseline:nosave", () => logmd(`rebaseline requested by ${actor} could not be saved; the request file is kept and tried again.`)); return; }
		drop();
		clearMarks("rebaseline:nosave");
		logmd(`rebaseline by ${actor} (hardware-ctl.sh): ${parts.join(", ")} will be retaken from the next good reading, when no episode is open and no maintenance lock is held. Old baseline: ${olds.join("; ")}.`);
		changes(`hardware monitor baseline retake requested (${parts.join(", ")}) by ${actor}`, "hardware-state.json (base), on the Mac", `old values: ${olds.join("; ")}. To go back, stop the broker and edit "base" in hardware-state.json`);
	}

	const RANK_PSU = (v: string) => (v === "OK" ? 0 : v === "Absent" ? 2 : 1);
	/** Retake the pending baseline parts, at the END of a tick (after the tick's decisions), and only when nothing is going on:
	 *  no episode, no unacknowledged state loss, no maintenance lock, no critical finding and no hot controller count this tick.
	 *  A part whose source did not read well this tick stays pending. The retake is MONOTONIC (it can only forgive what has
	 *  mended, never absorb a new fault): a fan leaves fansMissing only when it reads (> 0 %) with health OK, and a fan that is
	 *  dead now is never added; health is accepted only when OK (or equal to the old one); a PSU only when no worse than before
	 *  (OK, then Warning or other, then Absent). Whatever was not retaken is logged on one line. */
	function retakePending(thermal: { fans: { name: string; pct: number | null; health: string }[] } | null, sys: { health: string } | null, findings: Finding[]) {
		const want = PARTS.filter((p) => S.rebasePending[p] !== undefined);
		if (want.length === 0) return;
		const block = rebaseBlock() ?? (findings.some((f) => f.level === "critical") || Object.values(S.prev.hot).some((n) => n > 0) ? "a critical finding or a hot controller reading this tick" : null);
		if (block !== null) { once("rebaseline:deferred", () => logmd(`rebaseline deferred: ${block}; it stays pending in the saved state and is taken when that is over.`)); return; }
		const done: string[] = [], skipped: string[] = [];
		for (const p of want) {
			if (p === "fans") {
				if (!thermal || thermal.fans.length === 0 || thermal.fans.every((f) => f.pct === null)) continue; // not a good read: stays pending
				const keep: string[] = [];
				for (const name of S.base.fansMissing) {
					const f = thermal.fans.find((x) => x.name === name);
					if (f && f.pct !== null && f.pct > 0 && f.health === "OK") continue; // mended: forgiven
					keep.push(name); skipped.push(f ? `${name} is not reading` : `${name} was not in the reading`);
				}
				for (const f of thermal.fans) if ((f.pct === null || f.pct === 0) && !S.base.fansMissing.includes(f.name)) skipped.push(`${f.name} is not reading (not added: it stays an alert)`);
				S.base.fansMissing = keep;
			} else if (p === "health") {
				if (!sys || sys.health === "") continue;
				if (sys.health === "OK" || sys.health === S.base.health) S.base.health = sys.health; else skipped.push(`system health is ${sys.health}`);
			} else {
				if (!slow.powerOk || slow.power.length === 0) continue;
				const next: Record<string, string> = { ...S.base.psus };
				for (const q of slow.power) {
					const now = q.present ? q.health : "Absent", old = S.base.psus[q.name] ?? "OK";
					if (RANK_PSU(now) <= RANK_PSU(old)) next[q.name] = now; else skipped.push(`${q.name} is ${now}`);
				}
				S.base.psus = next;
			}
			done.push(`${p}: ${baseText(p)}`);
			delete S.rebasePending[p];
		}
		if (done.length === 0 && skipped.length === 0) { once("rebaseline:deferred", () => logmd("rebaseline deferred: no good reading of the requested parts yet; it stays pending.")); return; }
		clearMarks("rebaseline:deferred");
		logmd(`${done.length ? `new baseline taken (${done.join("; ")})` : "baseline unchanged"}${skipped.length ? `; not retaken: ${skipped.join("; ")}` : ""}.`);
	}

	/** hardware-reset.json (written by hardware-ctl.sh reset, owner only): clears the breaker, and closes a1 / a2 only when the
	 *  file says {"a1":"close"} / {"a2":"close"}. Read at the start of a tick (also while the monitor is disabled), applied,
	 *  saved, then deleted. An unreadable file is deleted and logged, and nothing is cleared. A close of a1 only marks the
	 *  episode as over (the record of what stopped stays); a2 is closed only when it is finished (done or failed), never
	 *  while an NMI, restart or boot wait is under way. A state that cannot be saved keeps the file for the next tick. */
	function consumeReset() {
		const f = join(d.stateDir, "hardware-reset.json");
		if (!existsSync(f)) return;
		const drop = () => { try { unlinkSync(f); } catch (e) { console.error(`hardware: cannot delete ${basename(f)}: ${errText(e)}`); } };
		let raw: any;
		try {
			raw = JSON.parse(readFileSync(f, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
		} catch (e) {
			drop();
			logmd(`hardware-reset.json could not be read (${errText(e)}); it was deleted and nothing was cleared.`);
			return;
		}
		const actor = String(typeof raw.actor === "string" ? raw.actor : "an unknown session").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 60);
		const done: string[] = [];
		const before = { breaker: S.st.breaker, a1Closed: S.a1Closed, a2: S.st.a2, ack: stateLostAck };
		if (S.st.breaker) done.push("breaker cleared");
		S.st.breaker = false;
		clearMarks("a2skip:"); clearMarks("hung:breaker");
		if (raw.a1 === "close") {
			if (S.st.a1 !== null && !S.a1Closed) { S.a1Closed = true; done.push("overheat episode (a1) closed"); } else done.push("a1: nothing open to close");
		}
		if (raw.a2 === "close") {
			if (S.st.a2 && (S.st.a2.phase === "done" || S.st.a2.phase === "failed")) { S.st.a2 = null; done.push("hung-host record (a2) closed"); }
			else done.push(S.st.a2 ? `a2 left as it is (phase ${S.st.a2.phase}: not finished)` : "a2: nothing to close");
		}
		if (stateLost && !stateLostAck) { stateLostAck = iso(now()); done.push("state-loss notice acknowledged (the 24 h guard from the loss stays)"); }
		if (!save()) { S.st.breaker = before.breaker; S.a1Closed = before.a1Closed; S.st.a2 = before.a2; stateLostAck = before.ack; once("reset:nosave", () => logmd(`reset requested by ${actor} could not be saved; the request file is kept and tried again.`)); return; }
		drop();
		clearMarks("reset:nosave");
		logmd(`reset by ${actor} (hardware-ctl.sh): ${done.join("; ") || "nothing to clear"}.`);
	}

	async function tick() {
		if (ticking) return;
		ticking = true;
		try {
			consumeReset();
			consumeRebaseline();
			const cfg = config();
			if (!cfg.enabled) return;
			const t = now(), at = iso(t);
			// The gap rule: no tick for over GAP_MS (or none recorded) and nothing carried over is "consecutive".
			const last = S.lastTickAt ? Date.parse(S.lastTickAt) : NaN;
			if (!(t - last <= GAP_MS)) { S.prev = { hot: {}, seenLog: S.prev.seenLog }; S.lastPct = null; S.st.silentSince = null; }
			S.lastTickAt = at;

			// The fast readings, the probes and the VM list, all at once (each failure is caught on its own).
			const [th, sy, pr, vl] = await Promise.allSettled([d.ilo.get("Chassis/1/Thermal/"), d.ilo.get("Systems/1/"), d.probes(), d.vms()]);
			const why: Record<string, string> = {};
			const thermal = th.status === "fulfilled" ? parseThermal(th.value) : (why.thermal = errText(th.reason), null);
			const sys = sy.status === "fulfilled" ? parseSystem(sy.value) : (why.system = errText(sy.reason), null);
			// An EMPTY list counts as unreadable: XO lists nothing while it is disconnected from the pool or still loading
			// after a boot, and "no VMs" would read as "guests down" (A1 would do nothing) or "all started" (A2).
			const vmsNow = vl.status === "fulfilled" && Array.isArray(vl.value) && vl.value.length > 0 ? vl.value : null;
			if (vmsNow) S.known = vmsNow;
			const stale: string[] = [];
			if (!thermal && !sys) stale.push("ilo"); else { if (!thermal) stale.push("thermal"); if (!sys) stale.push("system"); }

			// Baseline parts from their first good read.
			if (thermal && !S.baseHave.thermal) { S.base.fansMissing = thermal.fans.filter((f) => f.pct === null || f.pct === 0).map((f) => f.name); S.baseHave.thermal = true; }
			if (sys && !S.baseHave.system && sys.health !== "") { S.base.health = sys.health; S.baseHave.system = true; }

			// The slow sources: carried (power, controller status, Xen lines), or consumed once (log pages, ssacli temperature).
			pending = [];
			const slowState = (src: string, ok: boolean | null) => { if (ok === null) { pending.push(src); stale.push(src); } else if (!ok) { stale.push(src); if (slow.why[src]) why[src] = slow.why[src]; } };
			slowState("power", slow.powerOk); slowState("iml", slow.imlOk); slowState("iel", slow.ielOk); slowState("dom0", slow.dom0Ok);
			const iml = slow.imlOk ? slow.imlNew ?? [] : [], iel = slow.ielOk ? slow.ielNew ?? [] : [];
			slow.imlNew = null; slow.ielNew = null;
			let ctrl: Ctrl | null = null, xen: string[] = [];
			if (slow.dom0Ok && slow.dom0) {
				ctrl = slow.dom0.ctrl ? { ...slow.dom0.ctrl, tempC: slow.ctrlFresh ? slow.dom0.ctrl.tempC : null } : null;
				xen = slow.dom0.xen;
			}
			slow.ctrlFresh = false;
			const r: Readings = { at, sensors: thermal?.sensors ?? [], fans: thermal?.fans ?? [], power: sys ?? { state: "", post: "", health: "" },
				psus: slow.powerOk ? slow.power ?? [] : [], iml, iel, ctrl, xen, stale };
			const ev = evaluate(r, cfg, S.base, S.prev);
			S.prev = ev.prev;
			S.readings = r;
			// A source not read yet since the start is "pending", not stale: no stale finding for it.
			const findings = ev.findings.filter((f) => !(f.key.startsWith("stale:") && pending.includes(f.key.slice(6))));
			// Wave 1.1 trend rules (observe): watch findings from the history, so the Watch feed shows them like any other.
			// Never pushed (the push loop below skips everything under alert) and fail-open (a store error adds nothing).
			findings.push(...trendNow(t));
			lastFindings = findings;
			tickWhy = why;
			S.logFindings = [...S.logFindings.filter((x) => t - Date.parse(x.at) < LOG_KEEP_MS), ...findings.filter((f) => /^(iml|iel):/.test(f.key)).map((f) => ({ at, f }))].slice(-50);

			// Push alert/critical findings when they appear or rise (priority 1); watch and info go to the Watch feed only.
			const next: Record<string, Level> = {};
			// A stale:* finding (a source cannot be read) is pushed only after two consecutive ticks: one slow iLO answer is noise.
			const staleNow = new Set(findings.filter((f) => f.key.startsWith("stale:")).map((f) => f.key));
			for (const k of Object.keys(staleRun)) if (!staleNow.has(k)) delete staleRun[k];
			for (const k of staleNow) staleRun[k] = (staleRun[k] ?? 0) + 1;
			// Roadmap 2.3: read the incident reports gate once per tick (a throwing dependency is "inactive": push as today). The
			// clock is read HERE, not the tick's start time `t`: an alive call that arrived during this tick's reads is newer than
			// `t`, and its age against `t` would be negative (not fresh), so an alert would leak out as a push.
			let reportsGate = false;
			try { reportsGate = d.reportsGateActive?.(now()) === true; } catch { reportsGate = false; }
			// Final review I1: held findings older than HELD_KEEP_MS leave status (the duty has read them several times by then).
			S.heldFindings = S.heldFindings.filter((x) => t - Date.parse(x.at) < HELD_KEEP_MS);
			for (const f of findings) {
				if (RANK[f.level] < RANK.alert) continue;
				if (f.key.startsWith("stale:") && (staleRun[f.key] ?? 0) < 2) continue;
				const was = S.active[f.key];
				// IML/IEL messages are the iLO's free text (they can name accounts, hosts or MACs): their push says only which
				// log has a new entry; the text stays in the console and LOG.md.
				const text = /^(iml|iel):/.test(f.key) ? `New ${f.level === "alert" ? "critical" : f.level} entry in the iLO's ${f.key.slice(0, 3).toUpperCase()} (details in the console).` : f.text;
				// A critical finding is an emergency (priority 2: never rate-limited); alert is priority 1.
				if (!was || RANK[was] < RANK[f.level]) {
					const prio = f.level === "critical" ? 2 : 1;
					// At most one emergency per finding key per 30 min unless its level rises (a flapping source must not repeat it).
					const last = p2Last[f.key];
					if (prio === 2 && last && t - last.at < P2_KEY_MS && RANK[last.level] >= RANK[f.level]) { /* already told */ }
					// Roadmap 2.3: an ORDINARY alert (not critical; IML/IEL and stale:* entries included) is held while the agent's
					// reports are on and alive: the report pushes for it. Only the push is skipped: `next` below still records the
					// finding as told, so it is NOT pushed late when the gate closes (it would only push again on rising to critical).
					// Review I1: a reading AT a critical limit (graded alert by the A1 debounce, criticalReading) is never held.
					// Final review I1: the held finding is recorded (key, level, fixed text, time) and kept in status() for
					// HELD_KEEP_MS, so the agent's duty (every 2 min) still raises it even when it clears before that read.
					// The push text is used, so an IML/IEL entry is kept by its fixed "new entry" line, never the iLO's text.
					else if (f.level === "alert" && !f.criticalReading && reportsGate) {
						reportsHeld++;
						S.heldFindings = [...S.heldFindings.filter((x) => x.f.key !== f.key), { at, f: { key: f.key, level: "alert", text } }].slice(-50);
					}
					else { if (prio === 2) p2Last[f.key] = { at: t, level: f.level }; push(prio, text); }
				}
				if (!/^(iml|iel):/.test(f.key)) next[f.key] = was && RANK[was] > RANK[f.level] ? was : f.level;
			}
			// A finding whose source cannot be read this tick is not "gone": its entry is carried (no re-push when the source
			// answers again) until a tick in which that source reads fine and the finding is absent.
			const staleSrc = (k: string): boolean => {
				if (k.startsWith("temp:ctrl") || k.startsWith("sensor-offline:")) return stale.some((x) => ["ilo", "thermal", "dom0"].includes(x));
				if (k.startsWith("temp:") || k.startsWith("fan:")) return stale.some((x) => ["ilo", "thermal"].includes(x));
				if (k === "health") return stale.some((x) => ["ilo", "system"].includes(x));
				if (k.startsWith("psu:")) return stale.some((x) => ["ilo", "power"].includes(x));
				if (/^(ctrl:|array:|disk:)/.test(k)) return stale.includes("dom0");
				return false;
			};
			for (const [k, lv] of Object.entries(S.active)) if (!(k in next) && !findings.some((f) => f.key === k) && staleSrc(k)) next[k] = lv;
			S.active = next;

			// While the controller is warm (or the iLO cannot be read), re-read ssacli every tick: its temperature counts
			// once per real reading, so only fresh reads 30 s apart can make two consecutive ones.
			const slotC = S.base.ctrlSlot !== undefined ? thermal?.sensors.find((s) => s.name.endsWith(`PCI ${S.base.ctrlSlot}`))?.c ?? null : null;
			const warm = (slow.dom0?.ctrl?.tempC ?? 0) >= cfg.ctrl.watch || (slotC ?? 0) >= cfg.ctrl.watch || (!thermal && S.base.ctrlSlot !== undefined);
			if (warm && slow.dom0Ok !== null) readDom0();

			// Ruling 1: the lower of this and the previous tick's worst ratio (0 when there is no previous one close enough).
			const pct = pctOfCritical(r);
			const pctLow = S.lastPct && t - Date.parse(S.lastPct.at) <= PAIR_MS ? Math.min(S.lastPct.pct, pct) : 0;
			S.lastPct = { at, pct };

			// A lock dependency that throws is an unreadable lock: maintenance for A1b and A2 (never reset or press the button on
			// unknown), while A1's clean shutdown still goes ahead.
			let lock: { kind?: string; holder?: string; unreadable?: boolean } | null = null;
			try { lock = d.lock(); } catch { lock = { kind: "maintenance", holder: "unreadable lock", unreadable: true }; }

			// ---- A1 / A1b ----
			if (thermal && cfg.overheat === "observe") S.st.observedTicks.overheat++;
			if (!a1Busy) {
				// Episode bookkeeping: a cool period (no temperature finding at alert or above, thermal readable) of
				// A1_EPISODE_COOL_MS closes the open episode. An unreadable thermal document is neither hot nor cool.
				const heat = findings.some((f) => f.key.startsWith("temp:") && RANK[f.level] >= RANK.alert);
				if (heat) S.a1CoolSince = null;
				else if (thermal) S.a1CoolSince ??= at;
				if (a1Open() && S.a1CoolSince && t - Date.parse(S.a1CoolSince) >= A1_EPISODE_COOL_MS) {
					S.a1Closed = true;
					logmd(`overheat episode of ${S.st.a1!.at} closed: no temperature alert for ${A1_EPISODE_COOL_MS / MIN} min. The guests it stopped stay down (the owner starts them); a new overheat starts a new episode.`);
				}
				// "Guests down" needs THIS tick's VM list with every VM but XO halted. No list (XO unreachable, or its list empty) is
				// "not down", never an old record standing in: the power button is never pressed on an unproven state.
				const guestsDown = vmsNow ? guestsAreDown(vmsNow) : false;
				// decideOverheat sees a1 only while its episode is open (A1b's "A1 ran" guard).
				const oh = decideOverheat(findings, a1Open() ? S.st : { ...S.st, a1: null }, cfg, lock, guestsDown, pctLow);
				const cause = findings.find((f) => f.key.startsWith("temp:") && f.level === "critical")?.text ?? `${Math.round(pctLow * 100)} % of a critical limit`;
				// Heat with the guests ALREADY down (a closed episode left them down; nothing restarts them) and no open episode:
				// decideOverheat cannot open one (it answers "shutdown" only with guests up, and A1b needs an a1 of this episode).
				// Open the episode here with an A1 run that has no targets (autopilot off, record, push), so A1b applies its own
				// rule from the next readings.
				const critical = findings.some((f) => f.key.startsWith("temp:") && f.level === "critical");
				const reopen = critical && !a1Open() && vmsNow !== null && guestsAreDown(vmsNow);
				// A well-formed uuid that is not in a fresh, non-empty VM list is stale (XO rebuilt or restored with a new uuid): it
				// would make the live XO the first VM to be shut down. Treated as missing: no A1/A1b, said in status and in one push.
				if (vmsNow) xoNotFound = xoUuid !== "" && !vmsNow.some(isXo);
				const xoMissing = xoUuid === "" || xoNotFound;
				if (xoNotFound) once("xo:uuid-notfound", () => { push(1, "SITE_XO_UUID matches no VM in XO's list (XO rebuilt or restored with a new uuid?): the monitor's overheat actions are disabled. Correct it in site.conf and restart the broker."); logmd("SITE_XO_UUID is not in XO's VM list: overheat actions (A1, A1b) refuse to act until it is corrected."); });
				if (xoUuid === "") once("xo:uuid-missing", () => { push(1, "SITE_XO_UUID is not set: the monitor's overheat actions are disabled (it cannot tell which VM is XO). Set it in site.conf and restart the broker."); logmd("SITE_XO_UUID is not set: overheat actions (A1, A1b) refuse to act; observe-mode records and A2 are unaffected."); });
				if (xoMissing && cfg.overheat === "act" && (oh !== "none" || reopen)) {
					once("oh:no-xo-uuid", () => { push(2, `Overheat (${cause}): NOT acting, SITE_XO_UUID is ${xoNotFound ? "not found in XO's VM list" : "not set"} so XO cannot be told from the guests. Check the host now.`); logmd(`overheat (${cause}) but SITE_XO_UUID is ${xoNotFound ? "not found in the VM list" : "not set"}: no shutdown, no power button.`); });
				} else if (reopen && cfg.overheat === "act") {
					if (lock?.kind === "maintenance") once("oh:maint", () => { push(2, `Overheat during maintenance: not acting (${cause}). Check the host now.`); logmd(`overheat during a maintenance lock (${lock?.holder ?? "?"}): not acting (${cause}).`); });
					else startA1(vmsNow!, cause, lock?.holder);
				} else {
				// The power button is due (A1 ran, the readings say so) but there is no fresh VM list to prove the guests down.
				if (cfg.overheat === "act" && !vmsNow && !xoMissing && a1Open() && S.st.a1!.phase !== "powerbutton" && pctLow >= cfg.pct.powerbutton / 100) {
					once(`a1bu:${S.st.a1!.at}`, () => { push(2, `Overheat at ${Math.round(pctLow * 100)} % of a critical limit: the power button would be pressed now, but XO's VM list cannot be read, so the guests cannot be proven down. Check the host now.`); logmd("A1b due but no fresh VM list: the power button is not pressed (guests not proven down)."); });
				}
				// An unreadable thermal or dom0 read says nothing about the heat: the would-act marks and notices stay (a flapping iLO
				// must not repeat them every other tick).
				const heatReadable = !!thermal && slow.dom0Ok !== false;
				if (oh === "none" && heatReadable) clearMarks("wa:overheat:");
				if (oh === "none" && heatReadable) clearMarks("oh:");
				else if (oh === "none") { /* source stale: keep the marks */ }
				else if (cfg.overheat === "observe") wouldAct("overheat", oh, oh === "shutdown" ? `shut down the guests (${cause})` : oh === "powerbutton" ? "press the power button" : `refuse: maintenance lock (${cause})`);
				else if (oh === "refuse-maintenance") once("oh:maint", () => { push(2, `Overheat during maintenance: not acting (${cause}). Check the host now.`); logmd(`overheat during a maintenance lock (${lock?.holder ?? "?"}): not acting (${cause}).`); });
				else if (oh === "shutdown") {
					const lastRun = S.a1LastRun ? Date.parse(S.a1LastRun) : NaN;
					if (!vmsNow) once("oh:no-xo", () => { push(2, "Overheat: could NOT shut the guests down (XO cannot be read). Check the host now."); logmd(`A1 due (${cause}) but XO's VM list cannot be read: no guest was shut down.`); });
					else if (!a1Open() || !(t - lastRun < A1_RETRY_MS)) startA1(vmsNow, cause, lock?.holder);
				} else if (oh === "powerbutton") await pressPowerButton(sys?.state, pctLow);
				}
			}

			// ---- A2 ----
			let probes: Probes | null = null;
			if (pr.status === "fulfilled") probes = { ...pr.value, ilo: !!pr.value.ilo && sys !== null, power: sys?.state ?? "", post: sys?.post ?? "" };
			else why.probes = errText(pr.reason);
			// Roadmap 2.1: a tick whose probes failed CLEARS the kept reading (fail closed: nothing known is never "reachable").
			lastProbes = probes ? { at: t, dom0: probes.dom0 === true, xapi: probes.xapi === true, power: probes.power } : null;
			if (!probes) S.st.silentSince = null; // nothing known: never let a clock run on missing evidence
			else {
				if (cfg.hung === "observe") S.st.observedTicks.hung++;
				const hl = lock;
				const h = decideHung(probes, S.st, cfg, hl, t);
				S.st.silentSince = h.silentSince;
				// A pending ForceRestart that only the breaker holds back: tell the owner once per NMI.
				if (S.st.breaker && S.st.a2?.phase === "nmi-sent" && decideHung(probes, { ...S.st, breaker: false }, cfg, hl, t).action === "force") {
					once(`a2skip:${S.st.a2.at}`, () => { push(2, "Host still silent after the NMI: forced restart skipped: breaker is on. Check the host now."); logmd("A2: a forced restart was due but the breaker is on: not sent."); });
				}
				if (h.action === "none" || h.action === "clock") clearMarks("wa:hung:");
				if (h.action === "none" || h.action === "clock") clearMarks("hung:");
				else if (cfg.hung === "observe") {
					const mins = h.silentSince ? Math.round((t - Date.parse(h.silentSince)) / MIN) : 0;
					wouldAct("hung", h.action, h.action === "nmi" ? `send an NMI (host silent ${mins} min)` : h.action === "force" ? "force a restart" : h.action === "breaker" ? "trip the breaker (silent again within 24 h of a reset)" : `refuse: maintenance lock (host silent ${mins} min)`);
				} else if (!a2Busy) {
					if (h.action === "nmi") await sendNmi(h.silentSince);
					else if (h.action === "force") await sendForce();
					else if (h.action === "breaker") once("hung:breaker", () => tripBreaker("the host went silent again within 24 h of a reset"));
					else if (h.action === "refuse-maintenance") once("hung:maint", () => { push(2, "Host silent during maintenance: not resetting. Check the host now."); logmd(`host silent during a maintenance lock (${lock?.holder ?? "?"}): not resetting.`); });
				}
			}
			recoveryStep(probes, vmsNow, findings, !!thermal, cfg);
			retakePending(thermal, sys, findings);
			save();
			lastCompleteTick = at;
			// Wave 1.1: the history, LAST and fail-open (Review Focus 2): this tick's own readings only (no thermal read, no
			// sensors), the watts once per fresh Power read. A throwing store is logged at most hourly and changes nothing above.
			if (d.metrics) {
				const watts = slow.wattsFresh ? slow.watts : null;
				slow.wattsFresh = false;
				try { d.metrics.add(hwSamples(r, { at: t, ctrlSlot: S.base.ctrlSlot ?? null, watts })); } catch (e) { metricFail("add", e); }
			}
		} finally { ticking = false; }
	}

	/** observed ticks as hours of successful ticks (the loop's own interval), one decimal */
	const hours = (ticks: number) => Math.round((ticks * TICK_MS) / 360_000) / 10;
	/** Roadmap 2.3 (review M2): the reports gate for status(); a throwing dependency reads as inactive. */
	function reportsGateView() {
		let g: { gate: boolean; mode: string | null; last_alive: string | null } | undefined;
		try { g = d.reportsGateStatus?.(now()); } catch { g = undefined; }
		return { active: g?.gate === true, mode: typeof g?.mode === "string" ? g.mode : null, last_alive: typeof g?.last_alive === "string" ? g.last_alive : null, held_since_start: reportsHeld };
	}
	function status() {
		const c = config(false);
		const keys = new Set(lastFindings.map((f) => f.key));
		const logShown = S.logFindings.filter((x) => !keys.has(x.f.key)).map((x) => x.f);
		for (const f of logShown) keys.add(f.key);
		// Final review I1: findings the reports gate held in the last HELD_KEEP_MS, unless the same key is shown already (a
		// current finding, or an IML/IEL entry kept above): one entry per key, so the duty raises it once.
		const heldShown = S.heldFindings.filter((x) => now() - Date.parse(x.at) < HELD_KEEP_MS && !keys.has(x.f.key)).map((x) => ({ ...x.f, held_by_reports: x.at }));
		const shown = [...lastFindings, ...logShown, ...heldShown];
		const vmNames: Record<string, string> = {};
		for (const u of [...(S.st.a1?.stopped ?? []), ...(S.st.a2?.running ?? [])]) vmNames[u] = nameOf(u);
		return {
			running: started, enabled: c.enabled, config: c, config_error: cfgError,
			scopes: { overheat: { mode: c.overheat, observedTicks: S.st.observedTicks.overheat, observedHours: hours(S.st.observedTicks.overheat) }, hung: { mode: c.hung, observedTicks: S.st.observedTicks.hung, observedHours: hours(S.st.observedTicks.hung) } },
			readings: S.readings, findings: shown, baseline: S.base, a1: S.st.a1, a2: S.st.a2, lastResetAt: S.st.lastResetAt, breaker: S.st.breaker,
			silentSince: S.st.silentSince, wouldAct: S.st.wouldAct.slice(-20),
			stale: (S.readings?.stale ?? []).filter((s) => !pending.includes(s)), pending, stale_why: tickWhy,
			vm_names: vmNames, xo_uuid_missing: xoUuid === "", xo_uuid_not_found: xoNotFound, overheat_actions_disabled: xoUuid === "" ? "SITE_XO_UUID is not set: A1 and A1b refuse to act" : xoNotFound ? "SITE_XO_UUID matches no VM in XO's list: A1 and A1b refuse to act" : null, a2_starts: S.a2x, last_tick: S.lastTickAt, last_complete_tick: lastCompleteTick, last_slow: slow.at, ctrl_last: slow.ctrlLast, state_lost: stateLost, state_lost_acknowledged: stateLostAck ?? null, last_reset_from_state_loss: S.lastResetFromLoss, save_error: saveError,
			reports_gate: reportsGateView(),
			// Roadmap 2.3, ruling P: the open-episode signal (openEpisodes: a closed a1 keeps its record above, so a1 !== null is
			// not the test). The agent's incident reports close an A1/A2 report only once these read false.
			...openEpisodes(),
		};
	}

	/** A test push (POST /v1/hardware/test-push): priority 0, no site value. */
	async function testPush() { await d.push(0, TITLE, "Test push from the hardware monitor."); return { ok: true }; }

	/** Wait until every background step (shutdowns, health, starts, pushes, LOG.md lines) has finished. For tests. */
	async function settle() { while (bg.size) await Promise.allSettled([...bg]); }

	/** The controller firmware from the latest real ssacli reading, only while that reading is younger than `maxAgeMs`
	 *  (default 15 min); else null. Read-only accessor for firmware.ts (phase 13); it changes no monitoring rule. */
	function ctrlFirmware(maxAgeMs = 15 * 60_000): string | null {
		return slow.ctrlFw && now() - slow.ctrlFw.at < maxAgeMs ? slow.ctrlFw.firmware : null;
	}

	/** Phase 13 (host_firmware plans): is an overheat episode (A1) or a hung-host record (A2) open? The same rules as
	 *  rebaseBlock: A1 is open until closed (status() shows `a1` but not whether it was closed, so a1 !== null is NOT the
	 *  test); A2 is open in every phase but "done" ("failed" stays open until hardware-ctl.sh reset closes it). Read-only. */
	function openEpisodes(): { a1_open: boolean; a2_open: boolean } {
		return { a1_open: a1Open(), a2_open: S.st.a2 !== null && S.st.a2.phase !== "done" };
	}

	/** Roadmap 2.1 (host_maintenance and host_guests_up gates, ruling 14): is the host reachable now? true when the last
	 *  tick's probes are at most HOST_REACHABLE_FRESH_MS old, the iLO reads PowerState On and dom0 or XAPI answered; false when
	 *  they are fresh and not (a powered-off host, or one that does not answer); null when there is no fresh reading (no tick
	 *  yet, the probes failed, the monitor is disabled or stalled, or the clock went backwards). `at` is when that reading was
	 *  taken (null when there is none). Read-only: no monitoring rule reads or changes it. */
	function hostReachable(): { reachable: boolean | null; at: string | null } {
		if (!lastProbes) return { reachable: null, at: null };
		const age = now() - lastProbes.at, at = iso(lastProbes.at);
		if (!(age >= 0 && age <= HOST_REACHABLE_FRESH_MS)) return { reachable: null, at };
		return { reachable: lastProbes.power === "On" && (lastProbes.dom0 || lastProbes.xapi), at };
	}

	return {
		tick, slowTick, status, settle, testPush, ctrlFirmware, openEpisodes, hostReachable,
		start: () => {
			started = true;
			// The slow read first (in the background: it can take a minute), the first tick at once; the slow sources are
			// "pending" until that read has finished.
			triggerSlow();
			const go = () => { tick().catch((e) => console.error(`hardware: tick failed: ${errText(e)}`)); };
			go();
			setInterval(go, TICK_MS).unref();
			setInterval(() => { slowTick().catch((e) => console.error(`hardware: slow tick failed: ${errText(e)}`)); }, SLOW_MS).unref();
		},
	};
}
