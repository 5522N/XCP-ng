// bios-view.ts: the agent's ONE reading of the broker's GET /v1/bios (roadmap 2.2, host_bios: a BIOS cooling experiment
// under one owner Touch ID; spec docs/superpowers/specs/2026-12-13-host-bios-design.md, "Surfaces"). PURE: no clock
// (callers pass `now`), no I/O, no model; importing it starts nothing.
//
// Who reads it: the model's tools (skills.ts bios_status, writes.ts host_bios's check before proposing), the MCP tool
// agent_bios (mcp.ts), `cli.ts bios`, the console's host tab (ui.ts consoleBios, then web/bios.js) and the digest's wiring
// (digest-wire.ts, then digest.ts / digest-extra.ts). Each takes biosFacts()'s output, never the raw answer.
//
// The broker's shape (broker/plans.ts biosView, types in broker/bios.ts): { active, pending, read_error?, catalogue:
// { <setting>: { values, backout: { watch_min, ctrl_c, slot_c, consecutive, blind_min } } } | null, catalogue_error?,
// running: { plan, status, setting, value, phase, watch_started, readings_tail: [epoch s, ctrl|null, slot|null][] } | null,
// experiments: BiosRun[] (newest first, at most 10), budget_ms, latest_start_today } or { error } when the broker has no plans.
//
// Text safety (AGENTS.md rule 4): the mapping is FIELD BY FIELD into fixed shapes. Numbers must be finite, times must parse
// (re-written as ISO), states are fixed words, plan ids, settings and values must match their pattern. Free text is never
// copied: read_error, catalogue_error and a run's note (the hand runs' LOG.md words) are dropped. Two strings the broker builds
// in code from fixed words are passed on VERBATIM (never reworded) but only when they have a conservative shape: a report's
// verdict and its sampling sentence; anything else becomes null. The latest-start text is kept only in its two fixed forms.
// The output is a fixed point: biosFacts(biosFacts(x)) gives the same facts (the CLI reads the console's view again).

/** The verdict as the broker's verdictOf words it (lower-case words, a reason in brackets, ";" and ":"), at most 120 chars. */
const VERDICT_RE = /^[a-z0-9 (),;:-]{1,120}$/;
/** The report's fixed sampling sentence (bios.ts BIOS_REPORT_SAMPLING): plain prose, no markup, at most 300 characters. */
const SAMPLING_RE = /^[A-Za-z0-9 ,.;:()'\/-]{1,300}$/;
/** A setting or one of its values (the catalogue's words: ThermalConfig, OptimalCooling...). */
const WORD_RE = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
/** A plan id, or a hand run's id (bios.ts HAND_RUNS: hand-2026-12-10-optimal). */
const PLAN_RE = /^p-[a-z0-9]{6,40}$/;
const RUN_ID_RE = /^(p-[a-z0-9]{6,40}|hand-[a-z0-9-]{1,40})$/;
/** A back-out reason code (bios-apply.sh BIOS_BACKED_OUT … (<reason>)). */
const REASON_RE = /^[a-z0-9-]{1,20}$/;
/** The two forms of the broker's latest-start text (bios.ts biosLatestStartText). */
const LATEST_RE = /^(before \d{2}:\d{2}|not today \(quiet hours or too late\): it would be held to \d{2}:\d{2})$/;
const FAN_RE = /^hw\.fan\.\d{1,2}$/;

/** The broker's words when it has no BIOS view to give (no plans, or an answer of another shape): neutral, for every reader. */
export const UNAVAILABLE = "the broker could not give the BIOS state now";

export type BiosRule = { watch_min: number; ctrl_c: number; slot_c: number; consecutive: number; blind_min: number };
/** A reading: [epoch SECONDS, controller C or null, slot sensor C or null] (the ledger's and the job's own unit). */
export type BiosReading = [number, number | null, number | null];
export type BiosStat = { peak: number | null; mean: number | null };
/** A report window: from and to in epoch MILLISECONDS (the metrics store's unit), fans by series name (hw.fan.N). */
export type BiosWindow = { from: number; to: number; ctrl: BiosStat; slot: BiosStat; inlet: number | null; fans: Record<string, number | null> };
export type BiosReport = {
	watch: BiosWindow & { rise_ctrl: number | null; rise_slot: number | null }; before: BiosWindow; band7: BiosWindow & { days: number };
	fan_delta: number | null; inlet_delta: number | null;
	/** the broker's verdict, verbatim; null when it was not of the expected shape */ verdict: string | null;
	/** the broker's fixed sampling sentence, verbatim; null when not of the expected shape */ sampling: string | null;
};
export type BiosRunFact = {
	plan: string; by: "hand" | "plan"; setting: string; from: string | null; to: string; started: string; ended: string | null;
	outcome: "ok" | "backed_out" | "failed"; reason: string | null; quiet_hours_backout: boolean;
	/** a run that only put the previous value back (nothing was watched) */ restore: boolean;
	readings: BiosReading[]; watched_s: number | null; cycle_s: number[];
	/** hand runs only: fan percentages read by hand; null = not recorded */ fans_pct: number[] | null; inlet: number | null;
	report: BiosReport | null;
};
export type BiosPhase = "experiment" | "watch" | "backout" | "done";
export type BiosRunning = { plan: string; status: "executing" | "resuming"; setting: string | null; value: string | null; phase: BiosPhase | null;
	/** epoch SECONDS the current (or last) watch began: it stays set after the watch, through a back-out; null only before the first watch, when unreadable, or from an older broker */ watch_started: number | null;
	readings_tail: BiosReading[] };
export type BiosFacts = {
	/** false: the broker's 200 { error } or an answer it could not give; everything else is then empty because UNKNOWN */ error: boolean;
	active: string | null; pending: string | null;
	/** both values read (read_error's text is never passed on) */ readable: boolean;
	catalogue: Record<string, { values: string[]; backout: BiosRule }> | null;
	running: BiosRunning | null;
	/** newest first, at most 10 (as the broker sends them) */ experiments: BiosRunFact[];
	budget_ms: number | null; latest_start_today: string | null;
};

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const fin = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const pos = (x: unknown): number | null => { const n = fin(x); return n !== null && n >= 0 ? n : null; };
/** A temperature as the broker's validTemp keeps it (5..125 C), else null. */
const temp = (x: unknown): number | null => { const n = fin(x); return n !== null && n >= 5 && n <= 125 ? n : null; };
const iso = (x: unknown): string | null => (typeof x === "string" && x.length <= 40 && Number.isFinite(Date.parse(x)) ? new Date(Date.parse(x)).toISOString() : null);
const pick = (x: unknown, re: RegExp): string | null => (typeof x === "string" && re.test(x) ? x : null);
const word = (x: unknown) => pick(x, WORD_RE);

/** Readings of [epoch s, ctrl, slot] (or the job's { at, ctrl, slot }), at most `max` (the last), each epoch a positive whole number. */
function readingsOf(x: unknown, max: number): BiosReading[] {
	const out: BiosReading[] = [];
	for (const r of Array.isArray(x) ? x : []) {
		const a = Array.isArray(r) ? r : isObj(r) ? [r.at, r.ctrl, r.slot] : null;
		if (!a || !(Number.isSafeInteger(a[0]) && a[0] > 0)) continue;
		out.push([a[0], temp(a[1]), temp(a[2])]);
	}
	return out.slice(-max);
}
const statOf = (x: unknown): BiosStat => (isObj(x) ? { peak: temp(x.peak), mean: temp(x.mean) } : { peak: null, mean: null });
function windowOf(x: unknown): BiosWindow | null {
	if (!isObj(x)) return null;
	const from = pos(x.from), to = pos(x.to);
	if (from === null || to === null) return null;
	const fans: Record<string, number | null> = {};
	if (isObj(x.fans)) for (const [k, v] of Object.entries(x.fans).slice(0, 16)) if (FAN_RE.test(k)) { const n = fin(v); fans[k] = n !== null && n >= 0 && n <= 100 ? n : null; }
	return { from, to, ctrl: statOf(x.ctrl), slot: statOf(x.slot), inlet: temp(x.inlet), fans };
}
function reportOf(x: unknown): BiosReport | null {
	if (!isObj(x)) return null;
	const w = windowOf(x.watch), b = windowOf(x.before), b7 = windowOf(x.band7);
	if (!w || !b || !b7) return null;
	return { watch: { ...w, rise_ctrl: fin(x.watch.rise_ctrl), rise_slot: fin(x.watch.rise_slot) }, before: b, band7: { ...b7, days: pos(x.band7.days) ?? 7 },
		fan_delta: fin(x.fan_delta), inlet_delta: fin(x.inlet_delta), verdict: pick(x.verdict, VERDICT_RE), sampling: pick(x.sampling, SAMPLING_RE) };
}
function runOf(r: unknown): BiosRunFact | null {
	if (!isObj(r)) return null;
	const plan = pick(r.plan, RUN_ID_RE), setting = word(r.setting), to = word(r.to), started = iso(r.started);
	const outcome = r.outcome === "ok" || r.outcome === "backed_out" || r.outcome === "failed" ? r.outcome : null;
	if (!plan || !setting || !to || !started || !outcome) return null;
	const by = r.by === "hand" ? "hand" : "plan";
	return { plan, by, setting, from: word(r.from), to, started, ended: iso(r.ended), outcome, reason: pick(r.reason, REASON_RE),
		quiet_hours_backout: r.quiet_hours_backout === true, restore: r.restore === true, readings: readingsOf(r.readings, 200),
		watched_s: pos(r.watched_s), cycle_s: (Array.isArray(r.cycle_s) ? r.cycle_s : []).map(pos).filter((n): n is number => n !== null).slice(0, 4),
		fans_pct: Array.isArray(r.fans_pct) ? r.fans_pct.map(pos).filter((n): n is number => n !== null && n <= 100).slice(0, 16) : null,
		inlet: temp(r.inlet), report: reportOf(r.report) };
}
function ruleOf(x: unknown): BiosRule | null {
	if (!isObj(x)) return null;
	const r = { watch_min: pos(x.watch_min), ctrl_c: temp(x.ctrl_c), slot_c: temp(x.slot_c), consecutive: pos(x.consecutive), blind_min: pos(x.blind_min) };
	return Object.values(r).every((v) => v !== null) ? (r as BiosRule) : null;
}

/**
 * The broker's answer as BiosFacts. Throws (a fixed message) only when the answer is not an object at all; the broker's
 * { error } (no plans) is facts with error true; a row of the wrong shape is skipped, a field of the wrong shape is null.
 */
export function biosFacts(raw: unknown): BiosFacts {
	if (!isObj(raw)) throw new Error("the BIOS answer was malformed");
	const error = typeof raw.error === "string" || raw.error === true || !Array.isArray(raw.experiments);
	const active = word(raw.active), pending = word(raw.pending);
	let catalogue: BiosFacts["catalogue"] = null;
	if (isObj(raw.catalogue)) {
		catalogue = {};
		for (const [k, e] of Object.entries(raw.catalogue).slice(0, 8)) {
			const rule = isObj(e) ? ruleOf(e.backout) : null;
			const values = isObj(e) && Array.isArray(e.values) ? e.values.map(word).filter((v): v is string => !!v).slice(0, 8) : [];
			if (WORD_RE.test(k) && rule && values.length) catalogue[k] = { values, backout: rule };
		}
	}
	let running: BiosRunning | null = null;
	const rr = raw.running;
	if (isObj(rr) && pick(rr.plan, PLAN_RE) && (rr.status === "executing" || rr.status === "resuming")) {
		const ws = rr.watch_started;
		running = { plan: rr.plan, status: rr.status, setting: word(rr.setting), value: word(rr.value),
			phase: rr.phase === "experiment" || rr.phase === "watch" || rr.phase === "backout" || rr.phase === "done" ? rr.phase : null,
			watch_started: Number.isSafeInteger(ws) && ws > 0 ? ws : null, readings_tail: readingsOf(rr.readings_tail, 20) };
	}
	const experiments = (Array.isArray(raw.experiments) ? raw.experiments : []).slice(0, 10).map(runOf).filter((r): r is BiosRunFact => !!r);
	return { error, active, pending, readable: !!active && !!pending, catalogue, running, experiments,
		budget_ms: pos(raw.budget_ms), latest_start_today: pick(raw.latest_start_today, LATEST_RE) };
}

// ------------------------------------------------------------------------------------------------ the proposal's check

/**
 * Controller's ruling: the agent proposes host_bios only with a setting and a value from the catalogue the broker serves, and
 * never a value equal to the active one (the broker refuses anyway; this says why before a card is made). Returns the refusal
 * text (one line, ending "Nothing was changed."), or null to go on. Also refused here: an unreadable BIOS (the broker's own
 * gate refuses it too), a change already pending (pending differs from active), and a running experiment.
 */
export function biosProposalRefusal(f: BiosFacts, setting: unknown, value: unknown): string | null {
	const nothing = " Nothing was changed.";
	if (f.error) return `Refused: ${UNAVAILABLE}, so no BIOS experiment is proposed.${nothing}`;
	const cat = f.catalogue ?? {};
	const known = Object.keys(cat);
	const s = typeof setting === "string" ? setting : "";
	if (!known.length) return `Refused: the broker serves no BIOS catalogue now, so no BIOS experiment can be proposed.${nothing}`;
	if (!Object.hasOwn(cat, s)) return `Refused: that is not a setting of the BIOS catalogue (known: ${known.join(", ")}).${nothing}`;
	const values = cat[s].values, v = typeof value === "string" ? value : "";
	if (!values.includes(v)) return `Refused: that is not one of ${s}'s values in the catalogue (${values.join(", ")}).${nothing}`;
	if (f.running) return `Refused: a BIOS experiment is already running (plan ${f.running.plan}); only one at a time.${nothing}`;
	if (!f.readable) return `Refused: the BIOS's active and pending values could not be read now, and an experiment starts only from a known value; ask again later.${nothing}`;
	if (f.pending !== f.active) return `Refused: a BIOS change is already pending (${s} active ${f.active}, pending ${f.pending}); it must be settled by hand before an experiment.${nothing}`;
	if (v === f.active) return `Refused: ${s} is already ${v} (the active value); an experiment needs another value: ${values.filter((x) => x !== v).join(" or ")}.${nothing}`;
	return null;
}

// ------------------------------------------------------------------------------------------------ the compact view (model, MCP)

const MCP_MAX = 4 * 1024;
/** A run in a few facts: who, what, outcome and reason code, the verdict (verbatim), how long it was watched, the controller
 *  and slot peaks of the watch, the fan change. Never the readings themselves. */
function runBrief(r: BiosRunFact) {
	const peak = (i: 1 | 2, rep: BiosStat | undefined) => rep?.peak ?? (r.readings.length ? Math.max(...r.readings.map((x) => x[i] ?? -Infinity)) : null);
	const p = (n: number | null) => (n === null || !Number.isFinite(n) ? null : n);
	return { plan: r.plan, by: r.by, setting: r.setting, from: r.from, to: r.to, started: r.started, ended: r.ended, outcome: r.outcome, reason: r.reason,
		...(r.restore ? { restore: true } : {}), ...(r.quiet_hours_backout ? { quiet_hours_backout: true } : {}),
		verdict: r.report?.verdict ?? null, watched_min: r.watched_s === null ? null : Math.round(r.watched_s / 60),
		ctrl_peak_c: p(peak(1, r.report?.watch.ctrl)), slot_peak_c: p(peak(2, r.report?.watch.slot)), fan_delta_pct: r.report?.fan_delta ?? null,
		readings: r.readings.length };
}
/**
 * agent_bios and the model's bios_status: facts only (no free text, no guest text: the BIOS has none). Active, pending,
 * the catalogue with its back-out rule, a running experiment's phase and watch start (and how many readings it has, the last
 * one), the last experiments with their verdict, the cycle budget and today's latest start. Capped at 4 KiB as sent: the
 * experiments are cut from the oldest, with `truncated: true`.
 */
export function biosMcpView(f: BiosFacts) {
	const rn = f.running;
	const res: any = {
		...(f.error ? { unavailable: true, note: UNAVAILABLE } : {}),
		active: f.active, pending: f.pending, readable: f.readable, catalogue: f.catalogue,
		running: rn ? { plan: rn.plan, status: rn.status, setting: rn.setting, value: rn.value, phase: rn.phase,
			watch_started: rn.watch_started === null ? null : new Date(rn.watch_started * 1000).toISOString(), readings: rn.readings_tail.length,
			last_reading: rn.readings_tail.length ? { at: new Date(rn.readings_tail[rn.readings_tail.length - 1][0] * 1000).toISOString(), ctrl_c: rn.readings_tail[rn.readings_tail.length - 1][1], slot_c: rn.readings_tail[rn.readings_tail.length - 1][2] } : null } : null,
		experiments: f.experiments.map(runBrief),
		cycle_budget_min: f.budget_ms === null ? null : Math.round(f.budget_ms / 60_000), latest_start_today: f.latest_start_today,
	};
	const size = () => JSON.stringify(res, null, 1).length;
	while (res.experiments.length > 0 && size() > MCP_MAX) { res.experiments = res.experiments.slice(0, -1); res.truncated = true; }
	return res;
}

// ------------------------------------------------------------------------------------------------ words (CLI, digest)

/** An outcome in fixed words: "kept", "backed out (ctrl)", "failed"; a restore says so. */
export function outcomeWords(r: Pick<BiosRunFact, "outcome" | "reason" | "restore">): string {
	if (r.restore) return "restored (not an experiment)";
	return r.outcome === "ok" ? "kept" : r.outcome === "backed_out" ? `backed out${r.reason ? ` (${r.reason})` : ""}` : `failed${r.reason ? ` (${r.reason})` : ""}`;
}
/** The phase of a running experiment in fixed words. */
export const PHASE_WORDS: Record<BiosPhase, string> = { experiment: "host cycle with the new value", watch: "watching the controller", backout: "backing out (second host cycle)", done: "finishing" };
