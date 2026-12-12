// reports-facts.ts: the FACTS of one incident report (roadmap 2.3, Task 2), built in code from what the broker already
// composes: plans, the autopilot's and the guard's actions, the hardware monitor's actions and iLO log lines, the
// temperature history and the VM outages. The model never adds a fact (design rule): everything here is read, filtered and
// bounded, then handed to the renderer and to the fact-check of the model's cause line.
//
// Rules:
//   - The span is the report's opening minus 5 minutes to its close (or `now`, for an open report) plus 5 minutes.
//   - Each of the six reads is bounded (default 8 s). A read that fails, times out or answers with an error shape adds its
//     NAME to `missing` and sets `complete=false`; the other sections are still filled (Review Focus 3). Nothing here throws.
//   - A report's scope is "host" or a list of VM names. A VM report keeps only its VMs' outages (and the actions and plans
//     that name another VM are left out); a host report keeps everything.
//   - Text from the broker routes can carry guest-written words (a guard finding's evidence, an iLO log line, an outage's
//     cause). Every text field is cut FIRST (so a huge text is not scrubbed whole), then scrubbed of secret shapes, then made
//     ONE printable line (control characters replaced), then cut to 300 characters (AGENTS.md rule 4). The broker's own
//     `scrubCut` lives in broker.ts, which must never be imported here (importing it starts a live broker); this is the
//     agent-side equivalent built on scrub.ts.
//   - Every list is bounded so a storm cannot make a large facts object.
import type { Report } from "./reports.ts";
import { printableLine, scrubShapes } from "./scrub.ts";

/** Longest text field kept in the facts (characters). */
export const FACT_TEXT_MAX = 300;
/** Padding of the span on both sides. */
export const SPAN_PAD_MS = 5 * 60e3;
/** Default bound of one broker read. */
export const READ_TIMEOUT_MS = 8000;
/** List bounds. */
const PLANS_MAX = 50, ACTIONS_MAX = 100, ILO_MAX = 50, OUTAGES_MAX = 100, GUESTS_MAX = 50, TEMP_POINTS_MAX = 200;
/** A text is cut to this before it is scrubbed (generous: the scrubber's own patterns need some context). */
const PRE_CUT = 2000;

export type Facts = {
	span: { from: string; to: string }; complete: boolean; missing: string[];
	plans: { id: string; verb: string; status: string; at: string; vm?: string }[];
	actions: { at: string; source: "autopilot" | "guard" | "hardware"; text: string }[];
	iloLines: { at: string; log: "IML" | "IEL"; text: string }[];
	temps: { series: string; min: number; max: number; points: [number, number][] }[];
	outages: { vm: string; from: string; to: string | null; minutes: number; cls: string; cause: string }[];
	guestsDown: { vm: string; minutes: number }[];
};

type Get = (path: string) => Promise<unknown>;
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);

/** Guest-influenced text as one safe line of at most FACT_TEXT_MAX characters (cut, scrub, printable, cut). */
export function factText(s: unknown): string {
	if (typeof s !== "string") return "";
	return printableLine(scrubShapes(s.slice(0, PRE_CUT))).slice(0, FACT_TEXT_MAX);
}
/** A VM name as the facts keep it: short, one safe line. */
const nameText = (s: unknown) => (typeof s === "string" ? factText(s).slice(0, 80) : "");
const timeOf = (s: unknown): number | undefined => { const t = typeof s === "string" ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : undefined; };

/** One read bounded by `ms`; the timer is always cleared. A never-resolving read is abandoned, not awaited. */
function bounded(p: () => Promise<unknown>, ms: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out")), ms);
		let q: Promise<unknown>;
		try { q = Promise.resolve(p()); } catch (e) { clearTimeout(timer); reject(e); return; }
		q.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
	});
}

export async function buildFacts(report: Report, get: Get, now: number, timeoutMs: number = READ_TIMEOUT_MS): Promise<Facts> {
	const fromMs = report.opened - SPAN_PAD_MS, toMs = (report.closed ?? now) + SPAN_PAD_MS;
	const q = (k: string, v: string) => `${k}=${encodeURIComponent(v)}`;
	const range = `${q("from", new Date(fromMs).toISOString())}&${q("to", new Date(toMs).toISOString())}`;
	// Fixed order: it is the order of `missing`.
	const reads: [string, string][] = [
		["plans", "/v1/plans"], ["autopilot", "/v1/autopilot"], ["guard", "/v1/guard"], ["hardware", "/v1/hardware"],
		["metrics", `/v1/metrics?series=hw.cpu1,hw.cpu2,hw.inlet,hw.ctrl.slot&${range}&points=120`],
		["availability", `/v1/availability/outages?${range}`],
	];
	const settled = await Promise.allSettled(reads.map(([, path]) => bounded(() => get(path), timeoutMs)));
	const got: Record<string, any> = {};
	const missing: string[] = [];
	reads.forEach(([name], i) => {
		const r = settled[i];
		// A route that answers {error} or {off:true} (store unavailable, feature off) gave no facts: missing.
		const ok = r.status === "fulfilled" && (name === "plans" ? Array.isArray(r.value) || (isObj(r.value) && Array.isArray(r.value.plans)) : isObj(r.value) && r.value.error === undefined && r.value.off !== true);
		if (ok) got[name] = (r as PromiseFulfilledResult<any>).value; else missing.push(name);
	});

	const scope = report.scope;
	const vmIn = (vm: string | undefined) => scope === "host" || (vm !== undefined && scope.includes(vm));
	/** Items that name another VM are left out of a VM report; items that name none stay. */
	const vmOk = (vm: string | undefined) => scope === "host" || vm === undefined || scope.includes(vm);
	const inSpan = (t: number | undefined) => t !== undefined && t >= fromMs && t <= toMs;

	// ---- plans ----
	const plans: Facts["plans"] = [];
	if (got.plans) {
		const list: any[] = Array.isArray(got.plans) ? got.plans : got.plans.plans;
		for (const p of list) {
			if (!isObj(p) || typeof p.id !== "string") continue;
			const t = timeOf(p.job?.finished) ?? timeOf(p.job?.started) ?? timeOf(p.decision?.at) ?? timeOf(p.created);
			if (!inSpan(t)) continue;
			const r = isObj(p.resolved) ? p.resolved : {};
			const vmRaw = typeof r.vm === "string" ? r.vm : /^(vm_build|vm_build_iso|sandbox_create)$/.test(String(p.verb)) && typeof r.name === "string" ? r.name : undefined;
			const vm = vmRaw !== undefined ? nameText(vmRaw) : undefined;
			if (!vmOk(vm)) continue;
			plans.push({ at: new Date(t!).toISOString(), id: factText(p.id).slice(0, 64), verb: factText(p.verb).slice(0, 40), status: factText(p.status).slice(0, 20), ...(vm ? { vm } : {}) });
		}
		plans.sort((a, b) => a.at.localeCompare(b.at));
		plans.splice(PLANS_MAX);
	}

	// ---- actions (autopilot, guard, hardware) ----
	const actions: Facts["actions"] = [];
	const addAction = (t: number | undefined, source: Facts["actions"][number]["source"], text: string) => { if (inSpan(t)) actions.push({ at: new Date(t!).toISOString(), source, text: factText(text) }); };
	if (got.autopilot && Array.isArray(got.autopilot.recent)) {
		for (const e of got.autopilot.recent) {
			if (!isObj(e) || !vmOk(typeof e.target === "string" ? e.target : undefined)) continue;
			addAction(timeOf(e.at), "autopilot", `${String(e.rb)} ${String(e.target)}${e.outcome ? ` (${String(e.outcome)})` : ""}: ${String(e.why ?? "")}`);
		}
	}
	if (got.guard && Array.isArray(got.guard.findings)) {
		for (const f of got.guard.findings) {
			if (!isObj(f) || !vmOk(typeof f.vm === "string" ? f.vm : undefined)) continue;
			addAction(timeOf(f.contained_at) ?? timeOf(f.first), "guard", `${String(f.rule)} ${String(f.vm)} (${String(f.mode)}${f.action ? `, ${String(f.action)}` : ""}): ${String(f.evidence ?? "")}`);
		}
	}
	const hw = got.hardware;
	if (hw) {
		for (const w of Array.isArray(hw.wouldAct) ? hw.wouldAct : []) if (isObj(w)) addAction(timeOf(w.at), "hardware", `would act (${String(w.scope)}): ${String(w.what)}`);
		for (const k of ["a1", "a2"] as const) if (isObj(hw[k])) addAction(timeOf(hw[k].at), "hardware", `${k.toUpperCase()} ${k === "a1" ? "overheat shutdown" : "hung-host recovery"}${hw[k].phase ? ` (${String(hw[k].phase)})` : ""}`);
	}
	actions.sort((a, b) => a.at.localeCompare(b.at));
	actions.splice(ACTIONS_MAX);

	// ---- iLO log lines (the monitor's last readings: IML and IEL) ----
	const iloLines: Facts["iloLines"] = [];
	if (hw && isObj(hw.readings)) {
		for (const [key, log] of [["iml", "IML"], ["iel", "IEL"]] as const) {
			for (const e of Array.isArray(hw.readings[key]) ? hw.readings[key] : []) {
				if (!isObj(e)) continue;
				const t = timeOf(e.updated) ?? timeOf(e.created);
				if (!inSpan(t)) continue;
				iloLines.push({ at: new Date(t!).toISOString(), log, text: factText(`${e.severity ? `${String(e.severity)}: ` : ""}${String(e.message ?? "")}`) });
			}
		}
		iloLines.sort((a, b) => a.at.localeCompare(b.at));
		iloLines.splice(ILO_MAX);
	}

	// ---- temperatures ----
	const temps: Facts["temps"] = [];
	if (got.metrics && Array.isArray(got.metrics.series)) {
		for (const s of got.metrics.series) {
			if (!isObj(s) || typeof s.name !== "string" || !Array.isArray(s.points)) continue;
			const pts: [number, number][] = [];
			for (const p of s.points) if (Array.isArray(p) && Number.isFinite(p[0]) && typeof p[1] === "number" && Number.isFinite(p[1])) pts.push([p[0], p[1]]);
			if (!pts.length) continue;
			const vals = pts.map((p) => p[1]);
			temps.push({ series: factText(s.name).slice(0, 60), min: Math.min(...vals), max: Math.max(...vals), points: pts.slice(0, TEMP_POINTS_MAX) });
		}
	}

	// ---- outages and the time guests were down ----
	const outages: Facts["outages"] = [];
	const down = new Map<string, number>();
	if (got.availability && Array.isArray(got.availability.outages)) {
		for (const o of got.availability.outages) {
			if (!isObj(o) || !Number.isFinite(o.start)) continue;
			const vm = nameText(o.name ?? o.uuid);
			if (!vm || !vmIn(vm)) continue;
			const end: number | null = Number.isFinite(o.end) ? o.end : null;
			if ((end ?? Infinity) < fromMs || o.start > toMs) continue; // does not touch the span
			// Minutes are those inside the span: a long outage that began earlier counts only from the span's start, and an
			// outage still open runs to the span's end.
			const minutes = Math.max(0, Math.round((Math.min(end ?? toMs, toMs) - Math.max(o.start, fromMs)) / 60e3));
			const cls = factText(o.mark?.cls ?? o.cause?.cls ?? "unexplained").slice(0, 20);
			outages.push({ vm, from: new Date(o.start).toISOString(), to: end === null ? null : new Date(end).toISOString(), minutes, cls, cause: factText(o.cause?.text ?? "") });
			down.set(vm, (down.get(vm) ?? 0) + minutes);
		}
		outages.sort((a, b) => a.from.localeCompare(b.from));
		outages.splice(OUTAGES_MAX);
	}
	const guestsDown = [...down].map(([vm, minutes]) => ({ vm, minutes })).sort((a, b) => b.minutes - a.minutes || a.vm.localeCompare(b.vm)).slice(0, GUESTS_MAX);

	return { span: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() }, complete: missing.length === 0, missing, plans, actions, iloLines, temps, outages, guestsDown };
}
