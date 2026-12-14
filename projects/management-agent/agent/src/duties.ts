// duties.ts: the agent's STANDING DUTIES (PLAN.md phase 4b): what makes it "always on".
//
// Each duty is one durable pi-durable task ("vmh000.duty", input { duty }) that runs a READ-ONLY check
// through the broker, compares the result with what it saw last time (kept in its checkpoint), reports
// what CHANGED, then sleeps until its next time. The sleep is stored, so a restart or a stopped container
// costs nothing: a time missed while the agent was down is simply due at once when it comes back (the
// phase 4b gate checks exactly that).
//
// Reports go to:
//   - the Watch feed, a Session document (Feed below) that the console's "watch" tab and the MCP endpoint read;
//   - a macOS notification through the broker (POST /v1/notify) for alerts and recoveries.
// No LLM is involved: the checks and their wording are deterministic, so a duty cannot be steered by text
// it reads, and it costs nothing while the host is healthy. ONE EXCEPTION (2026-11-30): the "logs" duty asks the
// local model to classify new kinds of journal message; its limits are in logsweep.ts (classification only, a
// priority floor no verdict lowers, failures reported as unjudged, observe mode until the owner switches it).
//
// Duties never change anything. The tasks are owned (background) by the "watch" conversation, so they
// never make a chat conversation busy and a Stop in a chat never reaches them.
import { defineDoc, defineExtension, defineTask } from "@earendil-works/pi-durable";
import { brokerGet, brokerPost, type BrokerConfig } from "./skills.ts";
import { printableLine, scrubShapes } from "./scrub.ts";
import { clefAsk, ollamaJudge, runSweep, withClefShadow, type ShadowRecord } from "./logsweep.ts";
import { speedStep } from "./speed.ts";
import type { Scheduler } from "./scheduler.ts";
import { Ledger, ledgerItemsOrPlain, type LedgerDoc, type LedgerFeedItem } from "./ledger.ts";
import { chainFindings, localTime, proofState, restoreProblems, restoresFacts, skipFindings, UNAVAILABLE as RESTORES_UNAVAILABLE } from "./restores-view.ts";

/** fp and repeat (roadmap 0.5, ledger.ts): fp = the recurring-alert fingerprint of a ledgered alert; repeat = a repeat
 *  that triage leaves alone (it stays an alert in the feed). Items from before the ledger have neither.
 *  scope (roadmap 1.2, incidents.ts): the VM the event concerned, or "host", copied from the duty's Event (scopeItems);
 *  absent when the event named none (or on items from before), and then the item folds only into a host-wide window. */
/** conv (task 3b, M6): on a triage report, the per-incident conversation it came from (a code-written name). */
export type FeedItem = { at: string; duty: string; level: "alert" | "recovered" | "info"; text: string; fp?: string; repeat?: boolean; scope?: string; conv?: string };
/** pending (W0.6): the duty has nothing to judge yet (the firmware duty before the broker's first check). `ok` stays true then,
 *  so nothing counts it as a problem; the readers (console, CLI, status) show "pending" instead of "ok". */
type DutyStatus = { last: string; ok: boolean; summary: string; next: string; pending?: boolean };
/** The watch feed: newest items last, capped at FEED_MAX; plus each duty's latest status. */
export const Feed = defineDoc<{ items: FeedItem[]; status: Record<string, DutyStatus> }>({
	kind: "vmh000.watch-feed", version: 1, scope: "session", history: "latest",
	initial: () => ({ items: [], status: {} }), checkpointWhen: () => true,
} as any);
/** Which task runs which duty, so start-up creates each duty task once, ever. */
export const DutyTasks = defineDoc<{ byDuty: Record<string, number> }>({
	kind: "vmh000.duty-tasks", version: 1, scope: "session", history: "latest",
	initial: () => ({ byDuty: {} }), checkpointWhen: () => true,
} as any);
const FEED_MAX = 300;
/** Every feed text and status summary passes through this before the commit: secret shapes redacted, then reduced to
 *  one printable line (F03). Duty texts carry guest-written strings (journal lines, ssh error tails, a guard finding's
 *  evidence, a patch failure reason); the operator's CLI prints them raw and joins feed items with newlines, so a raw
 *  ESC could drive the terminal and an embedded line break could print as a forged feed item. */
export function feedText(s: string): string { return printableLine(scrubShapes(s)); }

/** W0.6 (carried over from W0.4): the body of POST /v1/notify. Title and text as before (the Mac notification); `duty` (the
 *  duty's identifier, or "diagnosis" for the triage report) and `level` let the broker title the phone's push "<level>: <duty>"
 *  with fixed text (it keeps its own allow-list of duty names). The broker's push levels are alert, warn and info: a
 *  "recovered" event goes as info, anything unknown as alert (the broker's own default). Both call sites use this. */
export function notifyBody(duty: string, level: FeedItem["level"] | "warn", title: string, text: string): { title: string; text: string; duty: string; level: "alert" | "warn" | "info" } {
	const push = level === "recovered" || level === "info" ? "info" : level === "warn" ? "warn" : "alert";
	return { title, text, duty, level: push };
}

/** One thing a duty reports. For the recurring-alert ledger (roadmap 0.5) an alert may also say what it concerns: scope =
 *  the VM ("host" when absent), subject = an exact identity key (a finding's key, a check's name: never a count or a time),
 *  pattern = the message part to fingerprint instead of the text, weight = its weight in the hourly rate (log lines). */
type Event = { level: FeedItem["level"]; text: string; scope?: string; subject?: string; pattern?: string; weight?: number;
	/** on a "recovered" event: the alert it reports cleared (ledger ruling 2), by subject (+ scope) or by the alert's text */
	clears?: { subject?: string; scope?: string; text?: string } };
type Result = { ok: boolean; summary: string; events: Event[]; state: any; pending?: boolean };
type Deps = { /** Wave 1.6: the agent's scheduler; the self duty reads its speed from it (absent in older tests: no speed line) */ scheduler?: Scheduler;
	/** RSI R0: how many world snapshots failed in the last 24 h (world.ts worldFailureCount); the self duty shows it only when non-zero. */ worldFailures?: () => number;
	broker: BrokerConfig; ollamaUrl: string; modelId: string; dbFile: string; statSize: (f: string) => number | undefined;
	/** F23 (2026-12-02): the bearer token the LLM proxy in front of the agent's Ollama requires (Compose secret llm_token);
	 *  undefined when none is mounted (then no Authorization header is sent). */ ollamaToken?: string;
	/** log sweep: report findings as alerts (true) or Watch-feed info only (observe mode, false) */ logAlerts: boolean;
	/** log sweep, Windows guests: their findings are alerts only when this is ALSO true (AGENT_LOGSWEEP_WIN_ALERTS=1) */ logWinAlerts?: boolean; log: (m: string) => void;
	/** log sweep: a second judge in SHADOW (AGENT_LOGSWEEP_JUDGE + AGENT_LOGSWEEP_JUDGE_MODE=shadow, 2026-12-08): asked after the
	 *  main judge, never deciding; `record` receives each sweep's compared verdicts. Undefined = off. */
	shadowJudge?: { model: string; record?: (r: ShadowRecord[]) => void;
		/** AGENT_LOGSWEEP_JUDGE_KEEP=1: leave the judge model loaded after each sweep (default: unload it, roadmap 0.2) */ keepLoaded?: boolean };
	/** Roadmap 0.2: true while an owner submission (console or MCP) waits or runs. The shadow judge is asked only when this
	 *  answers false; when it is missing (or throws) the judge is skipped and counted as skipped_busy. */
	ownerBusy?: () => boolean;
	/** inventory duty (phase 9): findings as alerts (true, AGENT_INVENTORY_ALERTS=1) or Watch-feed info only (observe mode,
	 *  false, the default). Optional so older callers and tests keep observe mode. */ inventoryAlerts?: boolean;
	/** when the agent process started (default: when this module was loaded); tests set it (REVIEW-3) */ startedAt?: number;
	/** the clock the hardware duty judges a stalled monitor by (default Date.now); tests set it */ now?: () => number;
	/** Roadmap 2.3: true while incident reports are "on" and their loop is alive (alerts then reach the Mac only) */ reportsOn?: () => boolean };
/** When this module was loaded, i.e. when the agent process started. */
const AGENT_STARTED = Date.now();
/** quiet: the duty's info, recoveries and repeats go to the Watch feed only; its new alerts are still notified, and so pushed
 *  (fix I1, dutyNotices), except for the duties in PUSHES_ITSELF (guard, hardware), whose events the broker already pushed. */
/** fromStart: the next run is `every` after this run STARTED, not after it ended (the log sweep, E009). */
/** observeMode: true while the duty is in observe mode (phase 9, the inventory duty): its "could not check" and "checking
 *  works again" events are then Watch-feed info lines, so a deploy gap (a broker without the route yet) starts no triage. */
type Duty = { title: string; every?: number; dailyAt?: [number, number]; quiet?: boolean; fromStart?: boolean; observeMode?: (d: Deps) => boolean; check: (prev: any, d: Deps) => Promise<Result> };

const MIN = 60_000, HOUR = 60 * MIN;
/** Alert when a name appears in a set, report recovery when it leaves: the pattern most duties share.
 *  `key` (roadmap 0.5): the names are identities with no count or time in them (a check's name, an SR, a VM), so the alert
 *  carries the name as its exact ledger subject; "vm" also makes the name the alert's scope. Left out where a name holds
 *  counts or dates (the sandboxes' quota texts, the patching problems): those are fingerprinted from their text alone. */
function diff(prev: string[] = [], now: string[], what: (n: string) => string, back: (n: string) => string, key?: "subject" | "vm"): Event[] {
	return [...now.filter((n) => !prev.includes(n)).map((n) => ({ level: "alert" as const, text: what(n), ...(key ? { subject: n } : {}), ...(key === "vm" ? { scope: n } : {}) })),
		// The recovery names the alert it clears (ledger ruling 2): by subject when keyed, else by the alert's own text.
		...prev.filter((n) => !now.includes(n)).map((n) => ({ level: "recovered" as const, text: back(n),
			clears: key ? { subject: n, ...(key === "vm" ? { scope: n } : {}) } : { text: what(n) } }))];
}

/** The inventory duty's thresholds (phase 9 contract). Clocks are this duty's own first-seen times, kept in its
 *  checkpoint, so they survive agent restarts the way every duty's state does. */
export const INVENTORY_LIMITS = { securityDays: 14, rebootDays: 3, kernelDays: 3, staleHours: 13, unreachableRuns: 2 } as const;
/** State of the inventory duty. Keys are FIXED per VM and condition ("security:<vm>", "unit:<vm>:<unit>", "stale" ...),
 *  never carrying a count or an age, so a changing number does not report the same finding again.
 *    alerts    the mode of the previous run (a switch to alerts raises the standing findings once, as alerts)
 *    since     condition key → when this duty first saw it (and which VM it belongs to)
 *    unreach   per VM: unreachable collections in a row, and the collection marker last counted
 *    problems  active finding key → its VM ("" for host-wide) and the text it was raised with */
type InvState = {
	alerts: boolean;
	since: Record<string, { vm: string; at: string }>;
	unreach: Record<string, { n: number; mark: string }>;
	problems: Record<string, { vm: string; text: string }>;
};
/** A watched unit counts as up when its state is "active". The broker normalises Windows services to active/inactive
 *  (raw state, lower case, in `sub`); "running" is still accepted, case-insensitively, in case a raw state slips through. */
const unitUp = (active: unknown) => /^(active|running)$/i.test(String(active ?? ""));
const clip = (v: unknown, n = 120) => String(v ?? "").slice(0, n);
/** A prototype-free copy of a stored map's OWN entries (review fix 2). The inventory duty's maps are keyed by VM and unit
 *  names, which come from XO and the guests: on a plain object, a VM called "__proto__" or "constructor" would read
 *  Object.prototype (prevUnreach["__proto__"]) or, when written, change the map's prototype instead of adding a key.
 *  Every map the duty reads or builds is therefore an Object.create(null) dictionary; such objects store and restore as
 *  ordinary JSON, and a restored one is copied back into a dictionary here. */
function dict<T>(o: unknown): Record<string, T> {
	const d: Record<string, T> = Object.create(null);
	if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) d[k] = v as T;
	return d;
}

/** The inventory duty's decision, in code (no model involved): what /v1/inventory says now, compared with this duty's
 *  previous state. Pure (no I/O; `now` given), so the tests drive it directly. `prev` arrives deep-frozen and is never
 *  mutated.
 *
 *  Findings (one fixed key each):
 *    security:<vm>     security updates pending for more than 14 days (since this duty first saw them)
 *    reboot:<vm>       a reboot pending for more than 3 days (patch.reboot_needed or, on Windows, windows.reboot_pending)
 *    kernel:<vm>       the running kernel is not the installed one for more than 3 days
 *    unit:<vm>:<unit>  a watched unit (remediation.json services ∪ watch_units) is not active, at once
 *    unreachable:<vm>  the VM was unreachable in two COLLECTIONS in a row (not two runs of this duty: a collection runs
 *                      every 6 h and this duty every 30 min). A collection is told apart by the VM's collected_at, or
 *                      the inventory's generated_at when the entry has none; the same marker seen again does not count.
 *    stale             the newest collection is more than 13 h old; with no collection at all (a fresh broker), only once
 *                      this duty has seen "none" for 13 h, so a deployment does not alert at once.
 *  Only an entry with fresh data (status ok or incomplete, not stale) is judged. A value the broker could not tell (null)
 *  neither starts nor stops a clock, and an entry not judged this time (unreachable, skipped, failed, stale) keeps its
 *  clocks and its earlier findings as they were: one bad collection must not restart a 14-day count or clear an alert.
 *  A VM that left the inventory (deleted, or now a sandbox) loses its clocks and findings (reported as resolved).
 *
 *  Levels: observe mode (alerts false, the default) reports everything as Watch-feed "info"; alerts mode raises new
 *  findings as "alert" (triage investigates those) and their end as "recovered". */
export function inventoryFindings(inv: any, prev: Partial<InvState> | null | undefined, now: number, alerts: boolean): Result {
	const p = prev ?? {};
	const prevSince = dict<InvState["since"][string]>(p.since), prevUnreach = dict<InvState["unreach"][string]>(p.unreach), prevProblems = dict<InvState["problems"][string]>(p.problems);
	const vms: any[] = Array.isArray(inv?.vms) ? inv.vms.filter((e: any) => e && typeof e.vm === "string" && e.vm) : [];
	const generated: string | null = typeof inv?.generated_at === "string" ? inv.generated_at : null;
	const nowIso = new Date(now).toISOString();
	const since: InvState["since"] = dict(null), unreach: InvState["unreach"] = dict(null), problems: InvState["problems"] = dict(null);
	const days = (iso: string) => Math.floor((now - Date.parse(iso)) / (24 * HOUR));
	/** Run one condition's clock: true starts it (or keeps its start), null (cannot tell) keeps whatever was there, false
	 *  stops it. Returns the start time while it runs. */
	const clock = (key: string, vm: string, cond: boolean | null): string | undefined => {
		if (cond === true) since[key] = prevSince[key] ?? { vm, at: nowIso };
		else if (cond === null && prevSince[key]) since[key] = prevSince[key];
		return since[key]?.at;
	};
	for (const e of vms) {
		const vm: string = e.vm;
		const judged = (e.status === "ok" || e.status === "incomplete") && e.stale !== true;
		if (judged) {
			const sec = e.patch?.security;
			const secAt = clock(`security:${vm}`, vm, typeof sec === "number" ? sec > 0 : null);
			if (secAt && now - Date.parse(secAt) > INVENTORY_LIMITS.securityDays * 24 * HOUR)
				problems[`security:${vm}`] = { vm, text: `${vm} has had security updates pending for ${days(secAt)} days (${typeof sec === "number" ? sec : "?"} now; first seen ${secAt.slice(0, 10)})` };
			const rb = [e.patch?.reboot_needed, e.windows?.reboot_pending].filter((v) => typeof v === "boolean");
			const rbAt = clock(`reboot:${vm}`, vm, rb.includes(true) ? true : rb.length ? false : null);
			if (rbAt && now - Date.parse(rbAt) > INVENTORY_LIMITS.rebootDays * 24 * HOUR)
				problems[`reboot:${vm}`] = { vm, text: `${vm} has needed a reboot for ${days(rbAt)} days (first seen ${rbAt.slice(0, 10)})` };
			const kc = e.os?.kernel_current;
			const kAt = clock(`kernel:${vm}`, vm, kc === false ? true : kc === true ? false : null);
			if (kAt && now - Date.parse(kAt) > INVENTORY_LIMITS.kernelDays * 24 * HOUR)
				problems[`kernel:${vm}`] = { vm, text: `${vm} runs kernel ${clip(e.os?.kernel_running, 60) || "?"} but ${clip(e.os?.kernel_installed, 60) || "?"} is installed, for ${days(kAt)} days` };
			// Housekeeping (2026-12-04, "OS only, report XO"): on the Xen Orchestra VM the broker attaches xo_updates (XO built
			// from source and Node.js are not Debian packages, so apt never reports them). Reported at once when behind (a
			// release is news, not a slow clock); a check that could not tell (null) keeps an earlier finding, like a unit's
			// "unknown". Updating them is the owner's decision (Touch ID), never the agent's.
			const xu = e.xo_updates;
			if (xu && typeof xu === "object") {
				const keep = (k: string) => { if (prevProblems[k]) problems[k] = prevProblems[k]; };
				const v = (x: unknown) => clip(typeof x === "string" ? x : "?", 20) || "?";
				if (xu.xo_behind === true) problems[`xo:${vm}`] = { vm, text: `${vm}: Xen Orchestra is behind (xo-server ${v(xu.installed?.xo_server)} installed, ${v(xu.upstream?.xo_server)} on master; checkout of ${v(xu.installed?.commit_date)}): updating it is the owner's decision, with Touch ID` };
				else if (xu.xo_behind !== false) keep(`xo:${vm}`);
				if (xu.node_behind === true) problems[`node:${vm}`] = { vm, text: `${vm}: Node.js is behind (${v(xu.installed?.node)} installed, newest LTS ${v(xu.upstream?.node_lts)}): updating it is the owner's decision, with Touch ID` };
				else if (xu.node_behind !== false) keep(`node:${vm}`);
			}
			for (const u of Array.isArray(e.units?.watched) ? e.units.watched : []) {
				if (!u || typeof u.unit !== "string" || unitUp(u.active)) continue;
				// "unknown" = the broker has no data for the unit (it does not count it as watched_down): like a null, it neither
				// raises a finding nor clears one raised before. A unit the guest does not have is "inactive" (sub "not-found").
				if (/^unknown$/i.test(String(u.active ?? ""))) {
					const k = `unit:${vm}:${u.unit}`;
					if (prevProblems[k]) problems[k] = prevProblems[k];
					continue;
				}
				problems[`unit:${vm}:${u.unit}`] = { vm, text: `${vm}: watched unit ${clip(u.unit, 80)} is ${clip(u.active, 20) || "?"}${u.sub ? `/${clip(u.sub, 20)}` : ""}` };
			}
		} else {
			// Not judged this time: keep this VM's clocks and its earlier findings (except unreachable, worked out below).
			for (const [k, v] of Object.entries(prevSince)) if (v?.vm === vm) since[k] = v;
			for (const [k, v] of Object.entries(prevProblems)) if (v?.vm === vm && !k.startsWith("unreachable:")) problems[k] = v;
		}
		// Unreachable in collections in a row: count only when this VM's collection marker changed.
		const mark = String(e.collected_at ?? generated ?? "");
		const pu = prevUnreach[vm];
		unreach[vm] = !mark || (pu && pu.mark === mark) ? (pu ?? { n: 0, mark }) : { n: e.status === "unreachable" ? (pu?.n ?? 0) + 1 : 0, mark };
		if (unreach[vm].n >= INVENTORY_LIMITS.unreachableRuns)
			problems[`unreachable:${vm}`] = { vm, text: `${vm} was unreachable in ${unreach[vm].n} inventory collections in a row${e.detail ? ` (${clip(e.detail)})` : ""}` };
	}
	// Collection age: host-wide.
	if (generated === null) {
		const at = clock("never", "", true)!;
		if (now - Date.parse(at) > INVENTORY_LIMITS.staleHours * HOUR)
			problems.stale = { vm: "", text: `no inventory has been collected in the ${INVENTORY_LIMITS.staleHours} h or more since this duty first looked (the broker collects every 6 h)` };
	} else {
		const ageH = (now - Date.parse(generated)) / HOUR;
		if (ageH > INVENTORY_LIMITS.staleHours) problems.stale = { vm: "", text: `the newest inventory collection is ${Math.floor(ageH)} h old (${generated.slice(0, 16).replace("T", " ")}Z; the broker collects every 6 h)` };
	}
	// A switch from observe to alerts raises every standing finding once, as an alert (they are already in prev, so a plain
	// diff would never raise them).
	const known = alerts && p.alerts !== true ? dict<InvState["problems"][string]>(null) : prevProblems;
	const events: Event[] = [
		// The problem key ("security:<vm>", "unit:<vm>:<unit>" ...) is fixed per VM and condition, never a count: the ledger subject.
		...Object.keys(problems).filter((k) => !Object.hasOwn(known, k)).map((k) => ({ level: (alerts ? "alert" : "info") as Event["level"], text: `inventory: ${problems[k].text}`, scope: problems[k].vm || "host", subject: k })),
		...Object.keys(prevProblems).filter((k) => !Object.hasOwn(problems, k)).map((k) => ({ level: (alerts ? "recovered" : "info") as Event["level"], text: `inventory: resolved: ${prevProblems[k].text}`, clears: { subject: k, scope: prevProblems[k].vm || "host" } })),
	];
	const s = inv?.summary ?? {};
	const n = (v: unknown) => (typeof v === "number" ? v : "?");
	const age = generated ? `${Math.floor((now - Date.parse(generated)) / HOUR)} h ago` : "never";
	const count = Object.keys(problems).length;
	// ok: with alerts on, false while findings stand. In observe mode it says only whether the duty itself ran (as the log
	// sweep does), so the console's watch tag is not lit for good before the owner switches alerts on; the standing
	// findings are counted in the summary instead.
	return { ok: alerts ? count === 0 : true,
		summary: `${n(s.collected)}/${n(s.vms)} VMs collected (${age}); updates pending ${n(s.pending_updates)} (security ${n(s.security_updates)}); reboot pending ${n(s.reboot_pending)}; kernel behind ${n(s.kernel_behind)}; watched units down ${n(s.watched_down)}; unreachable ${n(s.unreachable)}${count ? `; ${alerts ? "FINDINGS" : "findings standing"}: ${count}` : ""}; ${alerts ? "alerts on" : "observe mode"}`,
		state: { alerts, since, unreach, problems } satisfies InvState, events };
}

export const DUTIES: Record<string, Duty> = {
	health: {
		title: "host health", every: 15 * MIN,
		async check(prev, d) {
			const h: any = await brokerGet(d.broker, "health");
			const fails = h.checks.filter((c: any) => c.result === "FAIL");
			const detail = new Map(fails.map((c: any) => [c.check, c.detail]));
			const counted = h.checks.filter((c: any) => c.result !== "INFO").length;
			return { ok: fails.length === 0, summary: `${counted - fails.length}/${counted} checks pass`, state: { failing: fails.map((c: any) => c.check) },
				events: diff(prev?.failing, fails.map((c: any) => c.check), (n) => `FAIL ${n}: ${detail.get(n)}`, (n) => `${n} passes again`, "subject") };
		},
	},
	backups: {
		title: "backups", dailyAt: [7, 0],
		async check(_prev, d) {
			const b: any = await brokerGet(d.broker, "backups");
			const since = Date.now() - 26 * HOUR;
			// [job, text]: the job's name is the ledger subject (a job called "nightly 2" must not share a fingerprint with "nightly 3").
			const problems: [string, string][] = [];
			for (const j of b.jobs) {
				const runs = b.recent_runs.filter((r: any) => r.job === j.name && Date.parse(r.started) > since);
				if (!runs.length) problems.push([j.name, `${j.name}: no run in the last 26 h`]);
				else if (runs[0].status !== "success") problems.push([j.name, `${j.name}: last run ${runs[0].status} (${runs[0].started.slice(0, 16).replace("T", " ")})`]);
			}
			return { ok: !problems.length, summary: problems.length ? `${problems.length} job(s) need a look` : `${b.jobs.length} job${b.jobs.length === 1 ? "" : "s"} ran fine in the last 26 h`, state: {},
				events: problems.map(([job, t]) => ({ level: "alert" as const, text: `backup ${t}`, subject: String(job) })) };
		},
	},
	// Roadmap 2.7 (restore proofs, design docs/superpowers/specs/2026-12-13-restore-proof-design.md): daily at 09:15, after the
	// backups duty and before the rotation's 11:00 slot. Reads GET /v1/restores through restores-view.ts (field by field; no
	// reason text). A standing problem alerts once and recovers once: a long-lived VM whose newest proof is over the limit (35
	// days), or missing once 35 days have passed since this duty FIRST ran (ruling J: `first` in its state, kept in the agent's
	// durable store in its volume; a lost state starts the 35 days again), a failed or interrupted run (keyed per run, review
	// M2), a restore copy left behind. Keys are fixed per VM and condition, so the proof's growing age never alerts again.
	// While the broker's RESTORE_OFF switch is on (ruling L): one info line when it goes off and one when it comes back, no proof
	// alerts, and a standing proof alert is carried quietly (never "recovered" by the switch); failed runs and leftovers still
	// alert. Ruling N: a gap in the backup chain or a newest point over 36 h is a watch-level info line (never pushed), once.
	// A broker that has no restore proofs to give answers 200 with `error`: that is thrown (the runner's could-not-check, state
	// kept), never read as "every problem cleared". Pushes: none of its own; its alerts take the normal path (dutyNotices; the
	// broker's PUSH_DUTIES lists "restores"). A passing weekly test is never an event (anti-goal: noise).
	restores: {
		title: "restore proofs", dailyAt: [9, 15],
		async check(prev, d) {
			const f = restoresFacts(await brokerGet(d.broker, "restores"));
			if (f.error) throw new Error(RESTORES_UNAVAILABLE);
			const now = d.now?.() ?? Date.now();
			const first = typeof prev?.first === "number" && Number.isFinite(prev.first) ? prev.first : now;
			const problems = restoreProblems(f, now, { graceFrom: first });
			// Prototype-free maps (keys hold uuids only, but the inventory duty's rule costs nothing here: dict above).
			const was = dict<{ vm: string; text: string }>(prev?.problems), cur = dict<{ vm: string; text: string }>(null);
			for (const p of problems) cur[p.key] = { vm: p.vm, text: p.text };
			// While off, a standing proof alert is kept as it is: the switch is not a recovery, and switching back on must not
			// raise it again.
			if (f.off) for (const k of Object.keys(was)) if (k.startsWith("proof:") && !Object.hasOwn(cur, k)) cur[k] = was[k];
			const wasChain = dict<{ vm: string; text: string }>(prev?.chain), curChain = dict<{ vm: string; text: string }>(null);
			for (const c of chainFindings(f)) curChain[c.key] = { vm: c.vm, text: c.text };
			// Ruling P (final review I4): a VM refused at its rotation slot, in fixed words (info: the rotation moved on; a VM that
			// stays unproven still raises its own proof alert). Each skip is said once (its key holds the rotation week).
			const wasSkips = dict<{ vm: string; text: string }>(prev?.skips), curSkips = dict<{ vm: string; text: string }>(null);
			for (const k of skipFindings(f, now)) curSkips[k.key] = { vm: k.vm, text: k.text };
			const strip = (t: unknown) => String(t ?? "").replace(/^restore proof: /, "");
			const events: Event[] = [
				...(f.off && prev?.off !== true ? [{ level: "info" as const, text: "restore proof: restore tests are switched off (RESTORE_OFF): no stale or missing proof alerts until they are back on; failed runs and leftover copies still alert" }] : []),
				...(!f.off && prev?.off === true ? [{ level: "info" as const, text: "restore proof: restore tests are back on (RESTORE_OFF cleared)" }] : []),
				...problems.filter((p) => !Object.hasOwn(was, p.key)).map((p) => ({ level: "alert" as const, text: p.text, subject: p.key, scope: p.vm })),
				...Object.keys(was).filter((k) => !Object.hasOwn(cur, k)).map((k) => ({ level: "recovered" as const, text: `restore proof: resolved: ${strip(was[k]?.text ?? k)}`,
					clears: { subject: k, scope: String(was[k]?.vm ?? "host") } })),
				...Object.keys(curChain).filter((k) => !Object.hasOwn(wasChain, k)).map((k) => ({ level: "info" as const, text: curChain[k].text, scope: curChain[k].vm })),
				...Object.keys(wasChain).filter((k) => !Object.hasOwn(curChain, k)).map((k) => ({ level: "info" as const, text: `restore proof: resolved: ${strip(wasChain[k]?.text ?? k)}`, scope: String(wasChain[k]?.vm ?? "host") })),
				...Object.keys(curSkips).filter((k) => !Object.hasOwn(wasSkips, k)).map((k) => ({ level: "info" as const, text: curSkips[k].text, scope: curSkips[k].vm })),
			];
			const proven = f.vms.filter((v) => proofState(v.last_ok_at, f.max_age_days, now) === "ok").length;
			const none = f.vms.filter((v) => !v.last_ok_at).length;
			const n = f.next;
			const nx = n.state === "off" ? "restore tests switched off (RESTORE_OFF)" : n.state === "card" ? `next: ${n.vm ?? "?"} (plan ${n.plan ?? "?"} ${n.plan_status ?? ""})`
				: n.vm ? `next: ${n.vm} ${localTime(n.due_at)}${n.state === "skipped" ? " (today's slot skipped)" : ""}` : "next: none can be proven now";
			return { ok: Object.keys(cur).length === 0,
				summary: `${proven}/${f.vms.length} long-lived VM${f.vms.length === 1 ? "" : "s"} proven within ${f.max_age_days} days${none ? `; no proof yet: ${none}` : ""}${f.leftovers.length ? `; ${f.leftovers.length} leftover cop${f.leftovers.length === 1 ? "y" : "ies"}` : ""}${Object.keys(curChain).length ? `; backup chain findings: ${Object.keys(curChain).length}` : ""}${Object.keys(curSkips).length ? `; skipped at the slot this week: ${Object.values(curSkips).map((x) => x.vm).join(", ")}` : ""}; ${nx}; approval ${f.policy === "auto" ? "by policy" : "by the owner"}`,
				state: { first, off: f.off, problems: cur, chain: curChain, skips: curSkips }, events };
		},
	},
	storage: {
		title: "storage", every: HOUR,
		async check(prev, d) {
			const srs: any[] = (await brokerGet(d.broker, "srs")) as any[];
			const t = Date.now();
			// Samples per SR for the growth rate: one an hour, the last 7 days.
			const samples: Record<string, [number, number][]> = { ...(prev?.samples ?? {}) };
			const over: string[] = [], soon: string[] = [];
			const notes: string[] = [];
			for (const s of srs) {
				samples[s.name] = [...(samples[s.name] ?? []), [t, s.physical_used_gib] as [number, number]].filter(([at]) => at > t - 7 * 24 * HOUR);
				if (s.physical_used_pct >= 80) over.push(s.name);
				const list = samples[s.name];
				if (list.length >= 2 && list.at(-1)![0] - list[0][0] >= 24 * HOUR) {
					const perDay = (list.at(-1)![1] - list[0][1]) / ((list.at(-1)![0] - list[0][0]) / (24 * HOUR));
					if (perDay > 0) {
						const days = (s.size_gib - s.physical_used_gib) / perDay;
						notes.push(`${s.name} +${perDay.toFixed(1)} GiB/day`);
						if (days < 14) soon.push(s.name);
					}
				}
			}
			const pct = new Map(srs.map((s) => [s.name, s.physical_used_pct]));
			return { ok: !over.length && !soon.length,
				summary: srs.map((s) => `${s.name} ${s.physical_used_pct} %`).join(", ") + (notes.length ? `; ${notes.join(", ")}` : ""),
				state: { samples, over, soon },
				events: [...diff(prev?.over, over, (n) => `storage ${n} is ${pct.get(n)} % used (alert at 80 %)`, (n) => `storage ${n} is below 80 % again`, "subject"),
					...diff(prev?.soon, soon, (n) => `storage ${n} is full within 14 days at its current growth`, (n) => `storage ${n} growth no longer fills it within 14 days`, "subject")] };
		},
	},
	patching: {
		title: "patching", dailyAt: [9, 0],
		async check(prev, d) {
			const p: any = await brokerGet(d.broker, "patch-status");
			const done = (p.latest_log_summary as string[]).filter((l) => / done\. /.test(l)).at(-1) ?? "";
			let failed = done.match(/failed: ([^;]*)/)?.[1]?.trim();
			// H15 (autopilot E085), reworked after review (REVIEW-1/2/3): the autopilot retries a VM whose monthly patch failed;
			// the run's summary line keeps naming it for the rest of the month. Which VMs failed, and which were patched
			// successfully since the run, come from the broker's machine-readable fields (/v1/patch-status last_run_failed and
			// retried_ok, from the run's result line and the plan records), never from the summary: a failure reason may hold
			// "; " itself (patch-linux.sh joins several post-update checks), so names cannot be cut out of it.
			// - A broker without the fields (older code): the text is exactly as before.
			// - The text names only the FIRST failure (the old pattern). It changes only when that VM was retried: then it
			//   names the remaining failed VMs (names only), or none; a retry of another VM leaves it as it is, so the
			//   problem key (and the alert) does not change for VMs that were failing all along.
			const runFailed: string[] | undefined = Array.isArray(p.last_run_failed) ? p.last_run_failed.filter((v: unknown) => typeof v === "string") : undefined;
			const retriedHere: string[] = runFailed && Array.isArray(p.retried_ok) ? runFailed.filter((v) => p.retried_ok.includes(v)) : [];
			if (runFailed?.length && retriedHere.includes(runFailed[0])) {
				const left = runFailed.filter((v) => !retriedHere.includes(v));
				failed = left.length ? left.join(", ") : "none";
			}
			let news = done.match(/waiting on Arch news review: ([^;]*)/)?.[1]?.trim();
			// 2026-12-12: a VM the run left waiting on an Arch news review and patched OK since (by hand, with --news-read: a
			// patch-OK record after the run's result line) is in the broker's news_cleared (/v1/patch-status) and leaves this
			// problem (names only, as the failed rework above). A broker without the field, or nothing cleared: the text is
			// exactly as before, so the problem key (and the alert) does not change.
			const newsCleared: string[] = Array.isArray(p.news_cleared) ? p.news_cleared.filter((v: unknown) => typeof v === "string") : [];
			const clearedHere: string[] = [];
			if (news && news !== "none" && newsCleared.length) {
				const named = news.split(",").map((s) => s.trim()).filter(Boolean);
				clearedHere.push(...named.filter((v) => newsCleared.includes(v)));
				if (clearedHere.length) { const left = named.filter((v) => !clearedHere.includes(v)); news = left.length ? left.join(", ") : "none"; }
			}
			const problems = [
				...(p.overdue ? [`the monthly patch run is overdue (last month done: ${p.last_month_done ?? "never"})`] : []),
				...(!p.launch_agent_loaded ? ["the patch LaunchAgent is not loaded"] : []),
				...(failed && failed !== "none" ? [`last run failed on: ${failed}`] : []),
				...(news && news !== "none" ? [`Arch news review waiting for: ${news}`] : []),
			];
			// Report a given month's run once; overdue and LaunchAgent problems as they appear and clear.
			return { ok: !problems.length, summary: (problems.length ? problems.join("; ") : `last month done ${p.last_month_done ?? "never"}, next ${p.next_run_day}`) + (retriedHere.length ? `; retried successfully: ${retriedHere.join(", ")}` : "") + (clearedHere.length ? `; patched since: ${clearedHere.join(", ")}` : ""),
				state: { problems }, events: diff(prev?.problems, problems, (n) => `patching: ${n}`, (n) => `patching: cleared: ${n}`) };
		},
	},
	sandboxes: {
		title: "sandboxes", every: HOUR,
		// Quota use (PHASE7.md S4): alert when all sandboxes together, or one owner, reach 80 % of a limit.
		// Phase 11 (PHASE11.md): hourly, and the broker's findings: an expired sandbox that is still running is an alert
		// (once; recovered when it is reset to a new lifetime, halted or destroyed); idle sandboxes and stale templates are
		// named in the summary only. The finding text is composed by the broker from build tags (names and times).
		async check(prev, d) {
			const s: any = await brokerGet(d.broker, "sandboxes");
			const near: string[] = [];
			const dims = ["vcpus", "memory_gib", "disk_gib"] as const;
			for (const k of dims) if (s.use.total[k] >= 0.8 * s.quota.total[k]) near.push(`all sandboxes ${k} ${s.use.total[k]}/${s.quota.total[k]}`);
			for (const [o, u] of Object.entries<any>(s.use.by_owner)) for (const k of dims) if (u[k] >= 0.8 * s.quota.owner[k]) near.push(`owner ${o} ${k} ${u[k]}/${s.quota.owner[k]}`);
			const findings: any[] = Array.isArray(s.findings) ? s.findings : [];
			const expired = findings.filter((f) => f?.kind === "expired" && f.level === "warn").map((f) => String(f.text).slice(0, 200));
			const idle = findings.filter((f) => f?.kind === "idle").map((f) => String(f.subject).slice(0, 40));
			const stale = findings.filter((f) => f?.kind === "template-stale").map((f) => String(f.subject).slice(0, 40));
			const extra = [idle.length ? `idle: ${idle.join(", ")}` : "", ...stale.map((t) => `template ${t} is over two weeks old`)].filter(Boolean);
			return { ok: !near.length && !expired.length,
				summary: `${s.sandboxes.length} sandbox(es); use ${dims.map((k) => `${k} ${s.use.total[k]}/${s.quota.total[k]}`).join(", ")}${extra.length ? `; ${extra.join("; ")}` : ""}`,
				state: { near, expired },
				events: [...diff(prev?.near, near, (n) => `sandboxes: ${n} (80 % of the quota or more)`, (n) => `sandboxes: back under 80 %: ${n}`),
					...diff(prev?.expired, expired, (n) => `sandboxes: ${n}`, (n) => `sandboxes: no longer an expired running sandbox: ${n.split(" ")[0]}`)] };
		},
	},
	guard: {
		// PHASE8.md 8c: the broker's guard (emergency containment) runs on its own every 30 s and notifies; this duty
		// copies its new findings and containments into the Watch feed, and alerts when the guard itself stops working.
		title: "guard", every: 2 * MIN, quiet: true,
		async check(prev, d) {
			const g: any = await brokerGet(d.broker, "guard");
			const seen: string[] = prev?.seen ?? [];
			const fresh = (g.findings ?? []).filter((f: any) => !seen.includes(f.id)).reverse();
			const contained = Array.isArray(g.contained) ? g.contained.map((c: any) => c.name) : (prev?.contained ?? []);
			const broken = g.running === false ? ["the guard is not running in the broker"] : (g.errors ?? 0) >= 4 ? [`the guard cannot sample the host: ${g.last_error ?? "?"}`] : [];
			const modes = g.config ? `${g.config.enabled ? "on" : "OFF"}; sandboxes ${g.config.sandboxes}, others ${g.config.others}` : "not running";
			// E052: a guard switched off is not ok, with one alert when it goes off and one when it comes back (before, only
			// the summary said OFF and the status row stayed green); a scope's mode change (observe <-> act, by the owner
			// or on its act-from date) is reported once as info. Without a config (guard not running) both are kept as
			// they were: `broken` already reports that case.
			const off = g.config ? (g.config.enabled === false ? ["the guard is switched OFF in the broker (only the owner turns it on, on the Mac)"] : []) : (prev?.off ?? []);
			const modesNow: Record<string, string> | undefined = g.config ? { sandboxes: String(g.config.sandboxes), others: String(g.config.others) } : prev?.modes;
			// H13 (guard E103, E027): trouble the guard reports about itself only in its status. Fixed texts (they are the
			// diff keys, so a changing error message does not alert again); the details go into the summary. Staleness is
			// judged by last_tick NOT MOVING over three later runs of this duty (about 6 minutes, twelve 30-second ticks), never by
			// comparing it with this container's clock (a skew between the Mac and the container would give false alerts).
			// It is judged only while the guard is on (a switched-off guard stops ticking on purpose, E052 reports that) and
			// only when the broker reports last_tick at all (an older broker does not).
			const tick: string | undefined = typeof g.last_tick === "string" ? g.last_tick : undefined;
			const tickSame = g.config && g.config.enabled !== false && tick !== undefined && prev?.tick === tick ? (prev?.tickSame ?? 0) + 1 : 0;
			const issues = [
				...(g.save_error ? ["the guard cannot save its state file (it keeps checking, but a broker restart would lose its findings and observe count)"] : []),
				// REVIEW-4 (b): only when the previous run saw it too, as the guard itself reports it from its second bad tick.
				...(g.config_error && prev?.cfgErr ? ["guard.json cannot be read: the guard keeps its last good settings and nothing switches to act until it is fixed (scripts/guard-ctl.sh)"] : []),
				...(g.state_lost ? ["the guard's state file was unreadable at start: its observe count started again (this clears itself after a day)"] : []),
				// REVIEW-4 (a): three runs (about 6 minutes), so one slow round (a pause that hangs for its 120 s limit, twice)
				// is not reported as a guard that stopped.
				...(tickSame >= 3 ? ["the guard has not finished a round of checks for 6 minutes or more (its last tick does not move)"] : []),
			];
			const issueDetail = [g.save_error ? `save: ${String(g.save_error).slice(0, 120)}` : "", g.config_error ? `guard.json: ${String(g.config_error).slice(0, 120)}` : "",
				tickSame >= 3 ? `last tick ${tick}` : ""].filter(Boolean).join(", ");
			const modeEvents = prev?.modes && modesNow ? Object.keys(modesNow).filter((k) => prev.modes[k] !== undefined && prev.modes[k] !== modesNow[k])
				.map((k) => ({ level: "info" as const, text: `guard mode for ${k}: ${prev.modes[k]} -> ${modesNow[k]}` })) : [];
			return { ok: !broken.length && !contained.length && !off.length && !issues.length,
				// H14 (guard E016): the sources that failed in the last tick (the rules still ran on the others); the alert
				// still comes from errors >= 4 above.
				summary: `guard ${modes}; ${contained.length ? `CONTAINED: ${contained.join(", ")}` : "nothing contained"}${issues.length ? `; PROBLEMS: ${issues.length}${issueDetail ? ` (${issueDetail})` : ""}` : ""}${Array.isArray(g.source_errors) && g.source_errors.length ? `; sources failing: ${g.source_errors.map((x: unknown) => String(x).slice(0, 120)).join("; ")}` : ""}`,
				state: { seen: [...seen, ...fresh.map((f: any) => f.id)].slice(-300), contained, broken, off, issues, cfgErr: !!g.config_error, ...(tick !== undefined ? { tick, tickSame } : {}), ...(modesNow ? { modes: modesNow } : {}) },
				events: [
					...fresh.map((f: any) => ({ level: "alert" as const, text: `guard ${f.rule} ${f.vm}: ${f.action ?? ""} (${String(f.evidence).slice(0, 160)})`, scope: String(f.vm ?? "host").slice(0, 80), subject: String(f.rule ?? "").slice(0, 40) })),
					...diff(prev?.contained, contained, (n) => `${n} is CONTAINED (paused by an emergency stop); only the owner releases it`, (n) => `${n} released from containment`, "vm"),
					...diff(prev?.broken, broken, (n) => n, () => "the guard works again"),
					...diff(prev?.off, off, (n) => n, () => "the guard is switched on again"),
					...diff(prev?.issues, issues, (n) => n, (n) => `resolved: ${n}`),
					...modeEvents,
				] };
		},
	},
	autopilot: {
		// PHASE8.md 8b: the broker's autopilot runs the routine fixes and notifies; this duty copies its fixes and their
		// outcomes, open circuit breakers and VMs waiting to be started into the Watch feed (and so into triage).
		title: "autopilot", every: 2 * MIN, quiet: true,
		async check(prev, d) {
			const a: any = await brokerGet(d.broker, "autopilot");
			// E008: `down` is remembered in the state, so the alert is written once when the autopilot stops (before,
			// nothing set it and the same alert, each starting a triage, came every 2 minutes) and a recovery once when it
			// runs again. The rest of the state (seen, breakers ...) is kept for when it comes back.
			if (a.running === false) return { ok: false, summary: "not running in the broker", state: { ...(prev ?? {}), down: true }, events: prev?.down ? [] : [{ level: "alert" as const, text: "the autopilot is not running in the broker", subject: "down" }] };
			const key = (r: any) => `${r.at}|${r.rb}|${r.target}|${r.outcome ?? "running"}`;
			const seen: string[] = prev?.seen ?? [];
			const fresh = (a.recent ?? []).filter((r: any) => !seen.includes(key(r))).reverse();
			const breakers = Object.keys(a.breaker ?? {}).filter((k) => (a.breaker[k] ?? 0) >= 2);
			const waiting = Object.keys(a.halted_waiting ?? {});
			const failing = Object.entries<any>(a.liveness ?? {}).filter(([, l]) => l.failingSince).map(([vm]) => vm);
			const apProblems = [a.save_error ? `save: ${String(a.save_error).slice(0, 120)}` : "", a.config_error ? `config: ${String(a.config_error).slice(0, 120)}` : "",
				a.state_lost ? `state lost at ${String(a.state_lost).slice(0, 30)}` : ""].filter(Boolean);
			return { ok: a.enabled && !breakers.length && !failing.length,
				// REVIEW-10 (w2-broker H02/H03/H08): the autopilot's own trouble, when the broker reports it (shown only; no alert).
				summary: `autopilot ${a.enabled ? "on" : "OFF"}; ${failing.length ? `NOT ANSWERING: ${failing.join(", ")}` : "keep-running VMs answer"}${breakers.length ? `; breakers open: ${breakers.join(", ")}` : ""}${apProblems.length ? `; problems: ${apProblems.join(", ")}` : ""}`,
				state: { seen: [...seen, ...fresh.map(key)].slice(-400), breakers, waiting, failing },
				events: [
					...(prev?.down ? [{ level: "recovered" as const, text: "the autopilot runs again in the broker", clears: { subject: "down" } }] : []),
					...fresh.map((r: any) => ({ level: (r.outcome === "failed" || r.outcome === "interrupted" ? "alert" : "info") as any,
						text: `autopilot ${r.rb} ${r.target}: ${r.outcome ?? "started"} (${String(r.why).slice(0, 140)})`, scope: String(r.target ?? "host").slice(0, 80), subject: `${String(r.rb).slice(0, 40)}:${String(r.outcome ?? "started").slice(0, 20)}` })),
					...diff(prev?.breakers, breakers, (n) => `autopilot stopped trying ${n} after 2 failures: needs the owner`, (n) => `autopilot breaker cleared: ${n}`, "subject"),
					...diff(prev?.waiting, waiting, (n) => `${n} halted by itself; the autopilot will start it after the grace time`, (n) => `${n} no longer waiting to be started`, "vm"),
					...diff(prev?.failing, failing, (n) => `${n} does not answer its liveness probe`, (n) => `${n} answers its liveness probe again`, "vm"),
				] };
		},
	},
	logs: {
		// The log sweep (logsweep.ts): guests' warning-and-worse journal lines of the last hour, new kinds judged by the
		// local model. Quiet: no macOS notification in either mode (findings are in the Watch feed; alerts reach triage).
		// fromStart (E009): the broker reads a fixed 65-minute window, so the next sweep must start an hour after this one
		// STARTED; counted from the end, a slow sweep (ssh to every guest, the judge) ate the 5 minutes of overlap.
		title: "log sweep", every: HOUR, quiet: true, fromStart: true,
		async check(prev, d) {
			const sweep: any = await brokerGet({ ...d.broker, timeoutMs: 120_000 }, "logs/sweep");
			// The main judge decides. With AGENT_LOGSWEEP_JUDGE set (model.conf; mode "shadow", the only mode so far), the clef
			// decision model is asked too, AFTER the main judge, and only counted and recorded (withClefShadow): verdicts and
			// the cache key stay the main judge's (the cache key is built from d.modelId alone).
			const main = ollamaJudge({ ollamaUrl: d.ollamaUrl, model: d.modelId, token: d.ollamaToken, log: d.log });
			const judge = d.shadowJudge ? withClefShadow(main, clefAsk({ ollamaUrl: d.ollamaUrl, model: d.shadowJudge.model, token: d.ollamaToken, log: d.log, keepLoaded: d.shadowJudge.keepLoaded }),
				{ record: d.shadowJudge.record, log: d.log, busy: d.ownerBusy ?? (() => true) }) : main;
			return runSweep(sweep, prev, judge, { model: d.modelId, alerts: d.logAlerts, winAlerts: d.logWinAlerts === true });
		},
	},
	hardware: {
		// Phase 12: the broker's hardware monitor (iLO Redfish + dom0 ssacli/xl readings, deterministic rules) runs on its own
		// every 30 s and pushes alert/critical findings to the owner's phone itself; this duty only READS GET /v1/hardware and
		// copies it into the Watch feed (and so into triage). Quiet: no second macOS notification. Items are keyed by the
		// finding's key (never its text, which carries changing readings), so a finding standing for hours alerts once and its
		// disappearance is reported as a recovery. alert/critical -> alert (a RISE to critical alerts again; a fall from critical
		// to alert is quiet); a fall to watch -> one "recovered ... down to watch" item; new watch -> info; a tripped breaker ->
		// alert (needs the owner), recovered when cleared; the monitor's own actions (overheat shutdown, a hung-host reset) and
		// would-acts (observe mode) -> info, once each, with the records that exist on the FIRST run seeded silently.
		// No data (monitor not running, a non-object body, or no tick completed yet): the findings are neither judged nor
		// cleared; the previous state is carried forward unchanged, so nothing is reported as "recovered" by mistake.
		// iLO log lines and sensor names are host data: every text is clipped here and passes feedText in the runner.
		title: "hardware", every: 2 * MIN, quiet: true,
		async check(prev, d) {
			const h: any = await brokerGet(d.broker, "hardware");
			const isObj = !!h && typeof h === "object" && !Array.isArray(h);
			// A monitor that has stopped ticking while it is running and enabled (a hung loop, a dependency that never returns): its
			// last finished tick is older than 10 minutes (it ticks every 30 s). One alert, recovered when the ticks are fresh again.
			// The text carries no minute count, so the alert is not repeated as the silence grows.
			const lastDone = isObj && typeof h.last_complete_tick === "string" ? Date.parse(h.last_complete_tick) : NaN;
			const stalled = isObj && h.running !== false && h.enabled !== false && Number.isFinite(lastDone) && (d.now ? d.now() : Date.now()) - lastDone > 10 * MIN;
			const broken = !isObj ? ["the hardware monitor returned no data"] : h.running === false ? ["the hardware monitor is not running in the broker"]
				: stalled ? ["the hardware monitor has not completed a tick for over 10 minutes"] : [];
			// "No data" also covers a monitor whose first tick has not FINISHED (last_complete_tick, set when a tick ends; last_tick
			// is set when one starts, and a restarted monitor starts with empty findings), so an empty list is never read as "clear".
			const noTick = isObj && h.running !== false && typeof h.last_complete_tick !== "string";
			const brokenEvents = diff(prev?.broken, broken, (n) => n, () => "the hardware monitor runs again in the broker");
			// gone: judged polls in a row without the finding (hold-off: recovery needs two).
			const prevAlerts: { key: string; level: string; text: string; gone?: number }[] = prev?.alerts ?? [];
			const prevWatch: string[] = prev?.watch ?? [];
			if (broken.length || noTick) {
				return { ok: !broken.length && !prevAlerts.length && !prev?.breaker,
					summary: broken.length ? `hardware monitor: ${broken[0]}; findings as last seen: ${prevAlerts.length} alert/critical` : "hardware monitor started; waiting for its first completed tick",
					// seen stays undefined until a judged run: the first judged run then seeds the existing records silently.
					state: { alerts: prevAlerts, watch: prevWatch, seen: prev?.seen, broken, breaker: prev?.breaker === true }, events: brokenEvents };
			}
			const findings: any[] = Array.isArray(h.findings) ? h.findings.filter((f: any) => f && typeof f.key === "string") : [];
			// Stored as arrays of {key, ...}, not objects keyed by broker text (no prototype-key surprises).
			const rank = (l: string) => (l === "critical" ? 2 : 1);
			const alerts = findings.filter((f) => f.level === "alert" || f.level === "critical").map((f) => ({ key: clip(f.key, 80), level: String(f.level), text: clip(f.text, 160) }));
			const watch = findings.filter((f) => f.level === "watch").map((f) => ({ key: clip(f.key, 80), text: clip(f.text, 160) }));
			const droppedToWatch = prevAlerts.filter((p) => !alerts.some((a) => a.key === p.key) && watch.some((w) => w.key === p.key));
			// A standing alert whose key is absent: carried while a slow source is still pending (power, dom0 controller, IML/IEL:
			// the broker leaves their findings out until the first read), and otherwise held for one judged poll before it is
			// recovered. Which source a key belongs to is not mapped here, so any pending source carries every absent key.
			const pendingNow = Array.isArray(h.pending) && h.pending.length > 0;
			const absent = prevAlerts.filter((p) => !alerts.some((a) => a.key === p.key) && !droppedToWatch.includes(p));
			const carried = absent.filter((p) => pendingNow || (p.gone ?? 0) < 1).map((p) => ({ ...p, gone: pendingNow ? (p.gone ?? 0) : (p.gone ?? 0) + 1 }));
			const cleared = absent.filter((p) => !pendingNow && (p.gone ?? 0) >= 1);
			// Actions are remembered by their own timestamp so each is reported once; the lists are capped.
			const acts: { id: string; text: string }[] = [];
			if (h.a1?.at) acts.push({ id: `a1:${clip(h.a1.at, 40)}:${clip(h.a1.phase, 20)}`, text: `hardware: overheat action (${clip(h.a1.phase, 20)}), ${Array.isArray(h.a1.stopped) ? h.a1.stopped.length : 0} guest(s) stopped since ${clip(h.a1.at, 30)}` });
			if (h.a2?.at) acts.push({ id: `a2:${clip(h.a2.at, 40)}:${clip(h.a2.phase, 20)}`, text: `hardware: hung-host action (${clip(h.a2.phase, 20)}) at ${clip(h.a2.at, 30)}` });
			if (h.lastResetAt) {
				// The broker sets the reset time itself after losing its state file (a guard against a second reset): not a reset.
				const fromLoss = h.last_reset_from_state_loss && h.last_reset_from_state_loss === h.lastResetAt;
				acts.push({ id: `reset:${clip(h.lastResetAt, 40)}`, text: fromLoss ? `hardware: after a state loss the monitor set its 24 h reset guard from ${clip(h.lastResetAt, 30)} (no reset happened then)` : `hardware: the monitor reset the host at ${clip(h.lastResetAt, 30)}` });
			}
			for (const w of Array.isArray(h.wouldAct) ? h.wouldAct : []) acts.push({ id: `wa:${clip(w?.at, 40)}:${clip(w?.scope, 20)}:${clip(w?.what, 40)}`, text: `hardware (observe): would have acted, ${clip(w?.scope, 20)}: ${clip(w?.what, 60)} at ${clip(w?.at, 30)}` });
			const seen: string[] = prev?.seen ?? [];
			// First run (no previous state): the records that exist already are marked seen, not reported.
			// (Seeding happens when no judged run has stored `seen` yet, not when there is no previous state at all.)
			const fresh = prev?.seen ? acts.filter((a) => !seen.includes(a.id)) : [];
			const keepSeen = [...seen, ...acts.filter((a) => !seen.includes(a.id)).map((a) => a.id)].slice(-200);
			const breaker = h.breaker === true;
			const events: Event[] = [
				...alerts.filter((a) => !prevAlerts.some((p) => p.key === a.key)).map((a) => ({ level: "alert" as const, text: `hardware ${a.level} ${a.key}: ${a.text}`, subject: a.key })),
				...alerts.filter((a) => prevAlerts.some((p) => p.key === a.key && rank(p.level) < rank(a.level))).map((a) => ({ level: "alert" as const, text: `hardware ${a.key} rose to ${a.level}: ${a.text}`, subject: a.key })),
				...droppedToWatch.map((p) => ({ level: "recovered" as const, text: `hardware ${p.key} is down to watch (was ${p.level})`, clears: { subject: p.key } })),
				...cleared.map((p) => ({ level: "recovered" as const, text: `hardware ${p.key} is clear again (was: ${p.text})`, clears: { subject: p.key } })),
				...watch.filter((w) => !prevWatch.includes(w.key) && !droppedToWatch.some((p) => p.key === w.key)).map((w) => ({ level: "info" as const, text: `hardware watch ${w.key}: ${w.text}` })),
				...fresh.map((a) => ({ level: "info" as const, text: a.text })),
				...(breaker && !prev?.breaker ? [{ level: "alert" as const, text: "hardware: the monitor's circuit breaker is tripped; it will not act until the owner resets it (hardware-ctl.sh reset)", subject: "breaker" }] : []),
				...(!breaker && prev?.breaker ? [{ level: "recovered" as const, text: "hardware: the monitor's circuit breaker was reset", clears: { subject: "breaker" } }] : []),
				...brokenEvents,
			];
			const sc = h.scopes ?? {};
			const standing = [...alerts.map((a) => ({ ...a, gone: 0 })), ...carried];
			return { ok: !standing.length && !breaker,
				summary: `hardware monitor ${h.enabled === false ? "OFF" : "on"}; overheat ${clip(sc.overheat?.mode, 10) || "?"}, hung ${clip(sc.hung?.mode, 10) || "?"}; findings: ${standing.length} alert/critical, ${watch.length} watch${breaker ? "; BREAKER tripped" : ""}`,
				state: { alerts: standing, watch: watch.map((w) => w.key), seen: keepSeen, broken, breaker }, events };
		},
	},
	firmware: {
		// Phase 13: the broker compares the running iLO 4, H240 and System ROM versions with HPE's published ones every 24 h itself;
		// this duty only READS GET /v1/firmware (never ?refresh=1) and copies the result into the Watch feed. Quiet and info only: an
		// update being available is not a fault, so it never raises an alert (and starts no triage), and the agent never proposes
		// an update by itself (the owner asks; host_firmware always waits for the owner's Touch ID). One info per updatable
		// component and published version (update-catalogued or update-not-catalogued), a "recovered" when the component is current
		// again; a System ROM with no public package (not-published) is mentioned once a day (UTC), as the owner has to supply one.
		// No check yet (latest null): nothing is judged and the previous state is carried forward. Versions are data from HPE's pages
		// and are clipped here and pass feedText in the runner.
		title: "firmware", every: 6 * HOUR, quiet: true,
		async check(prev, d) {
			const f: any = await brokerGet(d.broker, "firmware");
			const comps: any[] | undefined = f?.latest && Array.isArray(f.latest.components) ? f.latest.components : undefined;
			const prevUpdates: string[] = prev?.updates ?? [];
			// W0.6: before the broker's first check there is nothing to judge: "pending", never "ok" (ok stays true so nothing counts
			// it as a problem; the readers show pending).
			if (!comps) return { ok: true, pending: true, summary: "no firmware check has completed yet", state: { updates: prevUpdates, rom_day: prev?.rom_day }, events: [] };
			// W0.6: when the broker last checked, from its result's `at`; only a well-formed ISO time is copied (it is the broker's,
			// but the summary is shown everywhere), shown as "YYYY-MM-DD HH:MMZ".
			const at = typeof f.latest.at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(f.latest.at) && Number.isFinite(Date.parse(f.latest.at))
				? `checked ${f.latest.at.slice(0, 10)} ${f.latest.at.slice(11, 16)}Z` : "checked at an unknown time";
			const ver = (v: unknown) => clip(v, 40).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
			const behind = comps.filter((c) => c && (c.state === "update-catalogued" || c.state === "update-not-catalogued"));
			// Keyed by component and published version, so a newer publication is reported again but a standing one is not.
			const updates = behind.map((c) => `${ver(c.component)}:${ver(c.published)}`);
			const events: Event[] = [
				...behind.filter((c, i) => !prevUpdates.includes(updates[i])).map((c) => ({ level: "info" as const,
					text: `firmware: ${ver(c.component)} ${ver(c.running)} can be updated to ${ver(c.published)}${c.state === "update-catalogued" ? ` (catalogue entry ${ver(c.catalogue_key)}; ask the agent to apply it)` : " (not in the reviewed catalogue yet)"}` })),
				...prevUpdates.filter((u) => !updates.includes(u) && !updates.some((n) => n.split(":")[0] === u.split(":")[0]))
					.map((u) => ({ level: "recovered" as const, text: `firmware: ${u.split(":")[0]} is up to date again` })),
			];
			// The System ROM is not published publicly: once per UTC day, not on each 6-hourly run.
			const today = new Date(d.now ? d.now() : Date.now()).toISOString().slice(0, 10);
			const rom = comps.some((c) => c && c.component === "system-rom" && c.state === "not-published");
			let romDay: string | undefined = prev?.rom_day;
			if (rom && romDay !== today) { events.push({ level: "info", text: "firmware: the System ROM has no public package; supply one to have it checked and updated" }); romDay = today; }
			else if (!rom) romDay = undefined;
			return { ok: true, summary: `${updates.length ? `firmware behind: ${updates.join(", ")}` : "firmware up to date"} (${at})`, state: { updates, rom_day: romDay }, events };
		},
	},
	inventory: {
		// Phase 9: the broker collects each guest's inventory (patch level, processes, watched units) every 6 h; this duty
		// only READS the latest result (GET /v1/inventory, never a refresh, so it cannot cause guest load) and judges it in
		// code (inventoryFindings below). Quiet: no macOS notification in either mode. In observe mode (the default) every
		// event is a Watch-feed info line, which triage ignores; AGENT_INVENTORY_ALERTS=1 in model.conf makes findings alerts.
		title: "inventory", every: 30 * MIN, quiet: true, observeMode: (d) => d.inventoryAlerts !== true,
		async check(prev, d) {
			const inv: any = await brokerGet(d.broker, "inventory");
			return inventoryFindings(inv, prev, Date.now(), d.inventoryAlerts === true);
		},
	},
	self: {
		title: "the agent itself", every: HOUR,
		async check(prev, d) {
			const down: string[] = [];
			try { await brokerGet(d.broker, "ping"); } catch { down.push("broker"); }
			// The LLM counts as up only if it answers AND still has the configured model (model.conf): a model
			// removed from Ollama, or a typo set by hand, would otherwise fail only at the next conversation.
			try {
				// F23: through the token proxy (llm/llm-proxy.ts), which refuses a call without the agent's LLM token.
				const r = await fetch(`${d.ollamaUrl}/models`, { signal: AbortSignal.timeout(10_000), ...(d.ollamaToken ? { headers: { authorization: `Bearer ${d.ollamaToken}` } } : {}) });
				const ids: string[] = r.ok ? ((await r.json()) as any)?.data?.map((m: any) => m?.id) ?? [] : [];
				if (!r.ok) down.push("LLM");
				else if (!ids.includes(d.modelId)) down.push(`model ${d.modelId}`);
			} catch { down.push("LLM"); }
			const size = d.statSize(d.dbFile);
			const mb = size === undefined ? "?" : (size / 2 ** 20).toFixed(1);
			if (size !== undefined && size > 2 * 2 ** 30) down.push("store over 2 GiB");
			// Wave 1.6: the agent's speed (speed.ts). Omitted without a scheduler; the owner-p90 alert is an ordinary alert of this duty.
			const sp = speedStep(d.scheduler, prev, (d.now ?? Date.now)());
			// RSI R0: world-snapshot failures of the last 24 h, in the status line only when there are some (never an alert: the record is best effort).
			let snapFails = 0;
			try { snapFails = d.worldFailures?.() ?? 0; } catch { snapFails = 0; }
			return { ok: !down.length && !sp.alerting, summary: `broker ${down.includes("broker") ? "DOWN" : "ok"}, LLM ${down.includes("LLM") ? "DOWN" : down.includes(`model ${d.modelId}`) ? `up, but ${d.modelId} is MISSING` : `ok (${d.modelId})`}, store ${mb} MiB${sp.line ? `, ${sp.line}` : ""}${snapFails ? `, snapshot_failures ${snapFails}` : ""}`,
				state: { down, ...sp.state }, events: [...diff(prev?.down, down, (n) => `agent: ${n} is down or unreachable`, (n) => `agent: ${n} is back`, "subject"), ...(sp.event ? [sp.event] : [])] };
		},
	},
};

/** Duties whose next run is more than one interval in the past (E053): a duty task that ended or got stuck would
 *  otherwise leave its last result, ok = true, in the status table for ever. The interval is `every`, or a day for
 *  daily duties. 'self' is not judged here (it is the one asking). `status` is the Watch feed's status table. */
export function overdueDuties(status: Readonly<Record<string, DutyStatus>>, now: number): string[] {
	return Object.keys(DUTIES).filter((n) => {
		const s = status?.[n];
		if (n === "self" || !s) return false;
		const due = Date.parse(s.next);
		return Number.isFinite(due) && now - due > (DUTIES[n].every ?? 24 * HOUR);
	});
}

/** The next time a duty is due after `now`: every N ms, or daily at HH:MM local time (TZ is set in compose). */
export function nextRun(duty: Duty, now: number): number {
	if (duty.every) return now + duty.every;
	const [h, m] = duty.dailyAt!;
	const t = new Date(now); t.setHours(h, m, 0, 0);
	if (t.getTime() <= now) t.setDate(t.getDate() + 1);
	return t.getTime();
}

/** When a duty runs next after a run that started at `started` and ended at `now`. A fromStart duty is due `every` after
 *  its start; if the run took longer than that, `every` after its end, as for every other duty (never at once, so a
 *  check that keeps timing out cannot run back to back). */
export function nextAfter(duty: Duty, started: number, now: number): number {
	if (duty.every && duty.fromStart && started + duty.every > now) return started + duty.every;
	return nextRun(duty, now);
}

/** One duty run's events as Watch-feed items (roadmap 0.5): every text through feedText, then alerts counted in the
 *  ledger (`ledger` is the commit's draft of the Ledger document, or a plain object in the tests). The runner does the
 *  same two steps inline, and notifies from the resulting items afterwards (dutyNotices). Exported for the tests. */
export function feedItemsFor(duty: string, events: Event[], ledger: LedgerDoc | undefined, now: number, at: string, log: (m: string) => void = () => {}): LedgerFeedItem[] {
	const cleaned = events.map(cleanEvent);
	return scopeItems(ledgerItemsOrPlain(ledger, duty, cleaned, now, at, log), cleaned);
}
/** Roadmap 1.2: copy each Event's scope onto the feed item(s) made from it, cleaned (feedText, 80 characters: the scope is
 *  shown in the console and the guard's comes from a broker finding). The ledger (ledger.ts) makes one item per event, in
 *  order, plus, after an alert whose rate doubled, one extra alert with the same fp whose text starts "recurring alert ":
 *  that extra inherits the scope. The walk checks each item against its event (level and text); if they ever fall out of
 *  step, the remaining items get no scope, which is the safe side (an unscoped alert folds only into a host window).
 *  Returns new item objects; the ledger's are not changed. */
export function scopeItems<T extends LedgerFeedItem>(items: T[], events: Event[]): (T & { scope?: string })[] {
	const out: (T & { scope?: string })[] = items.map((i) => ({ ...i }));
	const tag = (k: number, e: Event) => { if (typeof e.scope === "string" && e.scope) out[k].scope = feedText(e.scope).slice(0, 80); };
	let j = 0;
	for (let i = 0; i < events.length && j < out.length; i++) {
		const e = events[i];
		if (out[j].level !== e.level || out[j].text !== e.text) {
			for (let k = 0; k < out.length; k++) delete out[k].scope; // out of step: no scope at all rather than a wrong one
			return out;
		}
		tag(j, e);
		const fp = out[j].fp;
		j++;
		const nextText = events[i + 1]?.text;
		if (e.level === "alert" && j < out.length && out[j].level === "alert" && fp !== undefined && out[j].fp === fp
			&& out[j].text.startsWith("recurring alert ") && out[j].text !== nextText) { tag(j, e); j++; }
	}
	return out;
}
/** feedText on the text, and on a `clears` text too (it is fingerprinted the way the cleaned alert text was). */
function cleanEvent(e: Event): Event {
	return { ...e, text: feedText(e.text), ...(e.clears?.text !== undefined ? { clears: { ...e.clears, text: feedText(e.clears.text) } } : {}) };
}

/** Duties that reach the phone by themselves through the broker (the guard's containments, the hardware monitor): the agent
 *  never notifies for their events, as before. */
export const PUSHES_ITSELF: ReadonlySet<string> = new Set(["guard", "hardware"]);
/** Final-review fix I1 (spec 0.4 "every alert-level event pushed", 0.5 "push when a rate doubles"): what the runner notifies
 *  for one duty run, decided from the LEDGERED feed items (the ledger step runs first). The broker pushes only level "alert"
 *  (fix I3), so the level chosen here is the phone decision:
 *    - an alert the ledger did NOT mark repeat (new, returned, an exempt duty's, the extra "rate doubled" item, or a plain item
 *      after the ledger failed open): level alert, pushed;
 *    - an alert the ledger marked repeat (also the original of a doubled rate: its extra item is the one pushed): level info,
 *      Mac notification only;
 *    - info and recovered events: their own level (Mac only).
 *  A quiet duty (its events used to stay in the Watch feed) is notified for the pushed alerts only, so its info, recoveries and
 *  repeats stay off the Mac as before. Each feed item gives at most one notification, so one event is never pushed twice (its
 *  triage diagnosis, later, is a second and distinct push). Exported for the tests. */
// Roadmap 2.3 (incident reports): opts.reportsOn = AGENT_REPORTS is "on" AND the report loop is alive (reports-wire.ts
// reportsLive): the alert's report pushes instead ("Alerts inside an open report: no push"), so every alert is notified
// as info (the Mac only). The decision of WHICH items are notified is unchanged, and guard and hardware stay the broker's.
// The self-check is exempt (spec anti-goal: a report must never suppress the self-check's pushes): its alerts push as before.
export function dutyNotices(duty: string, quiet: boolean | undefined, items: readonly LedgerFeedItem[], opts: { reportsOn?: boolean } = {}): { level: FeedItem["level"]; text: string }[] {
	if (PUSHES_ITSELF.has(duty)) return [];
	const out: { level: FeedItem["level"]; text: string }[] = [];
	for (const it of items) {
		const pushAlert = it.level === "alert" && it.repeat !== true;
		if (quiet && !pushAlert) continue;
		out.push({ level: it.level === "alert" && (!pushAlert || (opts.reportsOn === true && duty !== "self")) ? "info" : it.level, text: it.text });
	}
	return out;
}

type Checkpoint = { phase: "run"; state: any; erroring?: boolean };
export function createDuties(deps: Deps, log: (m: string) => void) {
	const notify = (duty: string, e: { level: FeedItem["level"]; text: string }) => brokerPost(deps.broker, "notify", notifyBody(duty, e.level, `vmh000 · ${e.level}`, e.text)).catch(() => undefined);
	const DutyTask = defineTask<{ duty: string }, Checkpoint, null>({
		name: "vmh000.duty", version: 1,
		initial: () => ({ phase: "run", state: null }),
		phases: {
			run: async (task, runtime, context) => {
				const duty = DUTIES[task.input.duty];
				if (!duty) { await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context); return; }
				const cp = task.state.checkpoint;
				let res: Result, erroring = false;
				const started = Date.now();
				try { res = await duty.check(cp.state, deps); }
				catch (e: any) {
					// The check itself could not run (broker or XO down): one alert when that starts, one when it ends;
					// the duty's own state is kept, so its comparisons carry on afterwards.
					erroring = true;
					res = { ok: false, summary: `could not check: ${String(e?.message ?? e).slice(0, 160)}`, state: cp.state,
						events: cp.erroring ? [] : [{ level: duty.observeMode?.(deps) ? "info" : "alert", text: `${duty.title}: could not check (${String(e?.message ?? e).slice(0, 160)})`, subject: "could-not-check" }] };
				}
				if (!erroring && cp.erroring) res.events.push({ level: duty.observeMode?.(deps) ? "info" : "recovered", text: `${duty.title}: checking works again`, clears: { subject: "could-not-check" } });
				// E053: the 'self' duty also checks its siblings: one whose next run is more than one interval in the past
				// (its task ended or is stuck) makes 'self' not ok, with one alert when that starts and one when it ends.
				// Read from the Watch feed's status table, outside the commit (a read inside a commit may never resolve).
				if (task.input.duty === "self" && !erroring) {
					let status: Record<string, DutyStatus> | undefined;
					try { status = ((await runtime.snapshot(Feed as any, context)) as any)?.status; } catch { status = undefined; }
					if (status) {
						// When 'self' is itself late (the agent or the Mac was away), every sibling is late for the same reason
						// and due at once: keep the previous verdict and judge again at the next run.
						const selfLate = !!status.self && Date.now() - Date.parse(status.self.next) > 10 * MIN;
						// REVIEW-3: in the first 10 minutes after the agent started, siblings that fell due during a short
						// downtime may not have committed their new `next` yet: no verdict either (keep the previous one).
						const justStarted = Date.now() - (deps.startedAt ?? AGENT_STARTED) < 10 * MIN;
						const overdue: string[] = selfLate || justStarted ? (cp.state?.overdue ?? []) : overdueDuties(status, Date.now());
						res = { ...res, ok: res.ok && !overdue.length, summary: res.summary + (overdue.length ? `; OVERDUE: ${overdue.join(", ")}` : ""),
							state: { ...(res.state ?? {}), overdue },
							events: [...res.events, ...diff(cp.state?.overdue, overdue, (n) => `duty ${n} is overdue: its next run is more than one interval in the past (restarting the agent creates an ended duty task again)`, (n) => `duty ${n} runs on time again`)] };
					}
				}
				const now = Date.now(), next = nextAfter(duty, started, now);
				const events = res.events.map(cleanEvent);
				// The feed items the commit writes (ledgered), kept for the notifications after it (fix I1). A commit that runs its
				// callback again (a retried transaction) overwrites them, so the last, committed run's items are notified.
				let written: LedgerFeedItem[] = [];
				if (events.length) log(`duty ${task.input.duty}: ${events.map((e) => `${e.level}: ${e.text}`).join(" | ")}`);
				await runtime.commit(async (tx: any) => {
					const f = await tx.doc(Feed);
					// H16 (E060): stamped here, inside the commit, so the feed's order (commit order) and its stamps agree. A
					// stamp taken before awaiting the notifications and the commit let a slower duty commit an earlier stamp
					// after a later one, which made a time cursor over the feed (main.ts triage) skip alerts.
					const at = new Date().toISOString();
					// Roadmap 0.5: alerts are counted in the recurring-alert ledger in the same commit; a repeat is still written
					// to the feed (marked, so triage leaves it), and a doubled rate adds one alert that triage takes. The texts
					// went through feedText above; scope, subject and pattern are only hashed (the stored pattern is cleaned there).
					// Fail open (ruling 3): a ledger that cannot be read, or any error in the ledger step, gives the plain items.
					let ledger: LedgerDoc | undefined;
					try { ledger = await tx.doc(Ledger); } catch (e: any) { ledger = undefined; log(`ledger: cannot read its document: ${String(e?.message ?? e).slice(0, 160)}`); }
					// Roadmap 1.2: each item also carries its event's scope (scopeItems), for the incidents' folding.
					written = scopeItems(ledgerItemsOrPlain(ledger, task.input.duty, events, Date.parse(at), at, log), events);
					for (const item of written) f.items.push(item);
					if (f.items.length > FEED_MAX) f.items.splice(0, f.items.length - FEED_MAX);
					f.status[task.input.duty] = { last: new Date(now).toISOString(), ok: res.ok, summary: feedText(res.summary), next: new Date(next).toISOString(), ...(res.pending ? { pending: true } : {}) };
					return { status: "sleeping", until: next, checkpoint: { phase: "run", state: res.state, erroring } };
				}, context);
				// Fix I1: notified AFTER the ledger step (it decides repeat), from the committed items; H10 (E002): each titled
				// with its own level. Limit: an agent that stops between the commit and these posts loses this run's
				// notifications (the events are in the Watch feed and triage still takes them); before, it could notify twice.
				for (const n of dutyNotices(task.input.duty, duty.quiet, written, { reportsOn: deps.reportsOn?.() === true })) await notify(task.input.duty, n);
			},
		},
		abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	} as any);

	/** Create any duty task that does not exist yet, owned (background) by the watch conversation. E053: also create
	 *  it again when its recorded task has ended (terminal: an abort, or a failure the run phase did not catch) or its
	 *  record is gone; before, a duty created once whose task ended never ran again, with nothing to show it. A task
	 *  that is still live (sleeping, running, waiting, completing) is left alone, so a duty never runs twice. */
	async function ensure(harness: any, watchConversationId: number, context: any) {
		const doc = (await harness.snapshot(DutyTasks as any, context)) as any;
		const have = doc?.byDuty ?? {};
		for (const name of Object.keys(DUTIES)) {
			if (Object.hasOwn(have, name)) {
				const rec = await harness.getTask(have[name], context);
				if (rec && rec.state?.status !== "terminal") continue;
				log(`duty ${name}: its task ${have[name]} ${rec ? "has ended" : "is gone"}; creating it again`);
			}
			await harness.commit(async (tx: any) => {
				const id = await tx.createTask(DutyTask, { duty: name }, { ownership: { kind: "conversation" }, conversationId: watchConversationId, background: true });
				(await tx.doc(DutyTasks)).byDuty[name] = id;
			}, context);
			log(`duty ${name}: task created`);
		}
	}
	return { extension: defineExtension({ name: "vmh000-duties", tasks: [DutyTask] } as any), ensure };
}
