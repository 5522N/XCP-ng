// trials-night.ts: the nightly's lesson-trial step (RSI R1 Task 4; design docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md
// sections 3 "Order and budget" and 4 "The results file", "Resolved after the builder check" items 2, 7, 8 and 9). nightly.zsh
// is the driver: after the baseline it asks `mode`, then `queue`, then runs `run.sh --trial <spec> --until 07:20 ...` once per
// line `queue` printed (stopping at the deadline), then `record`. The engine (lessons, trial cases, prompts, verdicts) is
// trials.ts; the runner is run.ts --trial; this module only orders, writes the specs and reads the markers.
//
//   node agent/eval/trials-night.ts mode   --eval-dir <dir> --night <YYYY-MM-DD>
//        Prints one word: "loo" on a Saturday night while experiment e5 is on (E5's weekly leave-one-out replaces the trial
//        step), else "trials". A bad experiments.json (every experiment off) is said once on stderr. Needs no SITE_* values.
//   node agent/eval/trials-night.ts queue  --eval-dir <dir> --drafts <copy> --entries <copy> --night <date> --model <id> --specs <dir>
//        [--pv <prompt version>] [--now <ms>] [--world <dir>] [--seed-dir <dir>] [--clef]
//        --clef (RSI R1 E4, shadow): while experiment e4 is on, clef predicts each lesson's verdict before the runs (plan.json `clef`,
//        then latest.json and history.jsonl `clef` beside the verdict); open trial cases' alert lines only, never a sealed case's.
//        Builds tonight's queue from the COPIES (never the broker's own files) and writes one trial file per measurement into
//        --specs (the driver's scratch folder) and the night's plan to <eval>/trials/runs/<night>/plan.json. stdout: one line
//        "<lesson id> <spec file>" per measurement, in queue order (nothing else); stderr: one line of counts (never a case id).
//   node agent/eval/trials-night.ts record --eval-dir <dir> --night <date> --ran <file> [--now <ms>] [--reports <copy>] [--entries <copy>]
//        [--store <copy>]
//        Reads the plan, the runner's exits (--ran: lines "<lesson id> <exit code>", written by the driver) and the completion
//        markers, writes <eval>/trials/latest.json (atomic, mode 600), appends <eval>/trials/history.jsonl and rewrites
//        <eval>/trials/queue-state.json. stdout: ONE JSON line of counts for the LOG line. --reports (the agent's reports.json
//        copy) and --entries (the memory copy) feed the historian (Task 6: latest.json `historian`); either missing = no proposals.
//        --store (the copy of the agent's store, agent.sqlite) gives the quiet rule the alert ledger; without it, no quiet proposal.
//
// The queue (section 3, item 2): the lessons a cut trial left last night (queue-state.json `lead`) first; then open drafts with
// no verdict yet (oldest first); then open drafts with an older verdict (oldest verdict first); then confirmed entries, current
// and suspended (Resolved item 8: a suspended one is trialled as "reinstated"), by oldest last trial (never trialled first).
// "A verdict" here is a history line for the SAME lesson hash under tonight's model, prompt version, scorer version and epoch
// (section 2: history made under another combination counts towards no rule). Each lesson's trial cases are trials.ts
// trialCases over the CURRENT EPOCH MANIFEST's case set (open and sealed, the manifest's sealed flags; controller's ruling),
// loaded as run.sh gives them to run.ts (the tracked seed cases, cases/open, cases/sealed; the seed labels, then labels.json;
// spot-checks.jsonl; the world folder), so the runner accepts every spec it is handed. No manifest: no trial cases (said once).
// A lesson with no trial case is `untested` at once and costs no run. Two lessons with the same hash, the same trial cases and
// the same two prompts on every case (a suspended entry and its reinstate draft: ruling T3c) are ONE measurement: it runs once
// under the first lesson's id and its verdict is recorded under each id, each with its own hash and originKnown.
//
// The verdict (section 3, item 3; controller's ruling): ONLY from <eval>/trials/runs/<night>/<id>.complete.json, the marker the
// runner writes last and only for a whole trial, and only when the driver recorded exit 0 for that id tonight; the marker must
// name tonight's night, the lesson's hash and tonight's combination. Partial lines without a marker are never read. A lesson whose
// trial started but did not finish (cut by --until: exit 6; a failed run: 2; the agent busy or unreadable: 3, 5) gets no verdict
// and leads the next night's queue; a lead keeps its place until it gets a verdict (a lesson the runner refused, exit 65, does not).
//
// latest.json (section 4; the only file of the eval folder the broker reads, after that night's done marker):
//   { version: 1, night, at, model, promptVersion, scorer, epoch,
//     lessons: { "<id>": { verdict, hash, kind, night, originKnown, open: { n, mean, lo, hi }, sealed: { verdict, n } | { tooFew, n },
//                          floors: [kind...], cases, sealedCases } },
//     pending: [ids queued tonight with no verdict tonight (cut, failed or not reached)], historian: [], lab: [] }
// It names no case (open or sealed), holds no case, alert, lesson or model text: figures, words and ids of lessons only. A lesson
// with no verdict tonight is NOT in `lessons` (its older verdicts are in history.jsonl); `originKnown` false means its cases may
// include the incident it came from (ruling T3a: surfaces say "origin unknown").
// history.jsonl: one line per verdict made tonight (the 0-case `untested` ones included: they are that night's verdict),
//   { night, id, verdict, cases, sealedCases, sealedVerdict, originKnown, hash, model, promptVersion, scorer, epoch }; a night
//   recorded twice adds nothing. Controller's ruling T5a: `sealedVerdict` is the sealed aggregate's word or "too few" (an
//   aggregate only, never a sealed case id) and `originKnown` the lesson's T3a flag, so the broker's two-night harm rule can count
//   a sealed "hurts" and its cards can say "origin unknown" for an older night. Lines written before the ruling lack both.
//   RSI R1 final review: latest.json and every history line carry `trialRule` (ruling F10: broker/trials.ts trialRuleVersion, a
//   hash of trials.ts and seed.ts; a line judged under another version, or none, counts for no rule), and a lesson whose floor was
//   seen only on fewer than SEALED_TRIAL_MIN sealed cases carries `floorSealedOnly: true` (ruling F5: surfaces say "sealed: floor").
//
// RSI R1 Task 9 (E2, case variants; eval/variants.ts): while experiment e2 is on, every lesson with FEWER THAN 2 OPEN real trial
// cases tonight (an untested one included) is also measured on VARIANTS of its origin cases and of its open trial cases (open,
// never sealed, counting as reviewed), at most 3 per case, at most TRIAL_CASE_MAX per lesson, interleaved by source. Variants
// are written to <eval>/variants/<night>/ (cases/, world/, labels.json; folders 700, files 600), NEVER to <eval>/cases/, a
// manifest or the baseline; queue keeps only tonight's folder (every earlier night's is removed when it writes tonight's), so the
// last night's variants and runs stay on disk for a look. Their measurements follow every real one on stdout, as
// "<lesson id>-v <spec file>" (spec `<id>-v.json`, with `variants: { dir }`), so they run only after the real trials, inside the
// same deadline. plan.json `variants` lists them. record reads each variant marker (<eval>/variants/<night>/runs/<id>.complete.json,
// `variants: true`, the driver's exit 0 for "<id>-v") and adds `variants: { verdict, n, of }` (n variant cases, of real source
// cases) to that lesson's latest.json entry and history line, beside the real verdict and never in its place; a variant run
// that did not finish changes no lead and no pending list. Then variant-agreement.ts updates <eval>/variants/agreement.json and
// may switch e2 off (counts `e2Off`, said once in the LOG line). The broker shows the variant verdict on its own card line and
// never uses it in a rule.
//
// RSI R1 Task 12 (E1, lessons written from failures; eval/lab.ts): the lab child's VALID candidates (eval/lab/<night>/c<n>.json of a
// night whose done.json exists, not gated yet, at most LAB_PENDING_NIGHTS old) are trialled FIRST, on the live model, as new-entry
// lessons with ids c<n> (their origin case excluded like a draft's), and, with E2, on variants (they take part in the variant step
// like any lesson with fewer than 2 open cases; their "-v" lines follow the candidates' real lines, ahead of every other lesson's
// trials, so a candidate gated on variants is not starved). Candidates are NEVER in latest.json `lessons`, `pending`, history.jsonl, the
// queue-state leads or E4's predictions (the broker reads those by draft and entry id only): plan.json keeps them in `lab`, and
// record gates each one whose measurements finished (eval/lab.ts gate), writes its c<n>.gate.json beside it and lists the outcome
// in latest.json `lab` ({ file: "<night>/c<n>.json", hash, outcome }: no text). A candidate whose trial did not finish stays
// ungated and is queued again the next night; one not measured within LAB_PENDING_NIGHTS nights is dropped.
//
// Safety: reads copies and the eval folder only; writes only under the eval folder and the driver's --specs folder (folders 700,
// files 600); never prints a case id, a lesson's text or a marker's content; every printed message is one line.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
// The store's delta format (pi-durable documents), as extract.ts applies it to the names document.
import { apply as applyDelta } from "@earendil-works/chord/delta";
import { createMemory, currentOf, suspendedOf, type MemoryDraft } from "../../broker/memory.ts";
// RSI R1 final review (ruling F10): the trial-rule version (a hash of trials.ts and seed.ts), the broker's own definition (light:
// node built-ins and memory.ts), stamped on latest.json and every history line.
import { trialRuleVersion } from "../../broker/trials.ts";
import { activeEpoch, readEpoch } from "./epoch.ts";
import { historian, type HistorianItem } from "./historian.ts";
import { memoryFacts } from "../src/memory-view.ts";
import { loadCases, loadLabels, type Case, type Label } from "./cases.ts";
import { LABELS_FILE, oneLineText, readSpotChecks, SPOT_FILE, writeAtomic600 } from "./review.ts";
import { loadMemoryCopy } from "./memory-asof.ts";
import { readExperiments } from "./experiments.ts";
import type { ClefClient } from "./clef-types.ts";
import { validProbs, type ClefProbs } from "./clef-brier.ts";
// RSI R1 Task 9 (E2): the agreement measure and its switch (light: node built-ins and experiments.ts).
import { updateAgreement } from "./variant-agreement.ts";
// RSI R1 Task 12 (E1): the lab candidates, their gate and the lab folder (light: no SITE_* values needed).
import { candidateLesson, candidatesToTrial, expireCandidates, gate, writeGate, type GateReal, type GateVariants, type LabItem } from "./lab.ts";
// trials.ts, run.ts and replay.ts load the agent's prompt stack, which needs the SITE_* environment: they are imported lazily,
// inside queue only, so `mode` and `record` run without it.
import type { Lesson, Verdict } from "./trials.ts";

/** One stderr line, control characters replaced. */
const say = (m: string) => process.stderr.write(oneLineText(m) + "\n");

/** The tracked seed cases (run.sh always adds them; the epoch manifest lists them). Same folder as intake.ts SEED_DIR. */
export const SEED_DIR = path.join(import.meta.dirname, "seed");
/** The runner's deadline for a trial (07:30 minus the nightly's 10-minute margin; section 3, item 3). The driver passes it. */
export const TRIAL_UNTIL = "07:20";
const NIGHT_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[dm][1-9]\d{0,8}$/;
/** RSI R1 Task 12: a lab candidate's trial id (eval/lab.ts), never a draft's or an entry's. */
const isCand = (id: string) => /^c[1-9]\d{0,8}$/.test(id);
/** RSI R1 Task 9: a variant measurement's driver id is the lesson id + "-v". */
export const VARIANT_SUFFIX = "-v";
/** The night's variants folder (cases/, world/, labels.json, runs/). */
export const variantsNightDir = (evalDir: string, night: string) => path.join(evalDir, "variants", night);
const VERDICTS: readonly Verdict[] = ["untested", "helps", "no clear effect", "hurts", "floor"];
/** Runner exits that mean "started but did not finish": 6 cut by --until, 2 a run failed or was aborted, 3 or 5 the agent's
 *  status unreadable or busy too long. Such a lesson leads the next night's queue. (65, a refused trial file, does not.) */
const UNFINISHED: ReadonlySet<number> = new Set([2, 3, 5, 6]);

export const trialsDir = (evalDir: string) => path.join(evalDir, "trials");
export const planFile = (evalDir: string, night: string) => path.join(trialsDir(evalDir), "runs", night, "plan.json");
export const LATEST_FILE = "latest.json";
export const HISTORY_FILE = "history.jsonl";
export const QUEUE_STATE_FILE = "queue-state.json";
/** The detail of the last failed command (the job log only says "<cmd>: failed"). */
export const LAST_ERROR_FILE = "last-error.txt";

/** A real calendar date in YYYY-MM-DD (it becomes a folder name). */
export function isNight(s: unknown): s is string {
	if (typeof s !== "string" || !NIGHT_RE.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Make a folder (and its parents) and keep it mode 700. */
function dir700(d: string): void {
	fs.mkdirSync(d, { recursive: true, mode: 0o700 });
	fs.chmodSync(d, 0o700);
}

export type Combo = { model: string; promptVersion: string; scorer: string; epoch: string };
export type HistoryLine = { night: string; id: string; verdict: Verdict; cases: number; sealedCases: number; hash: string; sealedVerdict?: Verdict | "too few"; originKnown?: boolean; clef?: ClefProbs;
	/** ruling F10: the trial-rule version the verdict was judged under (absent on lines written before it) */ trialRule?: string;
	/** ruling F5: a floor seen only on too few sealed cases */ floorSealedOnly?: true } & Combo;

/** history.jsonl's lines (a missing file is none; a line that does not have the shape is skipped). */
export function readHistory(evalDir: string): HistoryLine[] {
	let text = "";
	try { text = fs.readFileSync(path.join(trialsDir(evalDir), HISTORY_FILE), "utf8"); } catch { return []; }
	const out: HistoryLine[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const h = JSON.parse(line);
			if (h && isNight(h.night) && typeof h.id === "string" && VERDICTS.includes(h.verdict) && typeof h.hash === "string") out.push(h);
		} catch { /* a torn line: skipped */ }
	}
	return out;
}

/** The lesson ids a cut trial left for the next night (queue-state.json `lead`), or none. */
export function readQueueState(evalDir: string): string[] {
	try {
		const s = JSON.parse(fs.readFileSync(path.join(trialsDir(evalDir), QUEUE_STATE_FILE), "utf8"));
		return Array.isArray(s?.lead) ? s.lead.filter((x: unknown): x is string => typeof x === "string" && ID_RE.test(x)) : [];
	} catch { return []; }
}

const sameCombo = (h: Combo, c: Combo) => h.model === c.model && h.promptVersion === c.promptVersion && h.scorer === c.scorer && h.epoch === c.epoch;
const idNum = (id: string) => Number(id.slice(1));

/**
 * The queue order (see the header). `lead` first (ids that are no lesson any more are ignored), then drafts (d<n>) with no
 * verdict for their current hash under `combo` (by draft number), then drafts with one (oldest newest-verdict night first, ties
 * by number), then entries (m<n>) by their newest verdict's night, never trialled first (ties by number). Pure.
 */
export function orderLessons<T extends { id: string; hash: string }>(lessons: readonly T[], history: readonly HistoryLine[], combo: Combo, lead: readonly string[], trialRule?: string): T[] {
	const byId = new Map(lessons.map((l) => [l.id, l]));
	const last = new Map<string, string>();
	for (const h of history) {
		const l = byId.get(h.id);
		// Ruling F10: given tonight's trial-rule version, a line judged under another (or none) is no verdict for the order either.
		if (!l || h.hash !== l.hash || !sameCombo(h, combo) || (trialRule !== undefined && h.trialRule !== trialRule)) continue;
		if (!last.has(h.id) || h.night > last.get(h.id)!) last.set(h.id, h.night);
	}
	const led = [...new Set(lead)].filter((id) => byId.has(id)).map((id) => byId.get(id)!);
	const ledIds = new Set(led.map((l) => l.id));
	const rest = lessons.filter((l) => !ledIds.has(l.id));
	const byNum = (a: T, b: T) => idNum(a.id) - idNum(b.id);
	const byLast = (a: T, b: T) => (last.get(a.id) ?? "").localeCompare(last.get(b.id) ?? "") || byNum(a, b);
	const drafts = rest.filter((l) => l.id.startsWith("d")), entries = rest.filter((l) => l.id.startsWith("m"));
	return [...led, ...drafts.filter((l) => !last.has(l.id)).sort(byNum), ...drafts.filter((l) => last.has(l.id)).sort(byLast), ...entries.sort(byLast)];
}

/**
 * The drafts of a COPY, read by the broker's own store (createMemory: its parser, its folded statuses, its expiry by the clock
 * and its reconcile with owner entries). The store appends status lines, so it is pointed at a private scratch folder holding
 * copies of the two copies, next to the drafts copy, removed after. No drafts file: no drafts. A file the parser refuses
 * throws: without drafts the origins of confirmed entries are unknown, so no trial may run (section 1: no origin case may enter).
 */
export function readDraftsCopy(draftsCopy: string, entriesCopy: string, now: Date): MemoryDraft[] {
	if (!fs.existsSync(draftsCopy)) return [];
	const scratch = fs.mkdtempSync(path.join(path.dirname(draftsCopy), ".trials-mem-"));
	try {
		fs.chmodSync(scratch, 0o700);
		fs.copyFileSync(entriesCopy, path.join(scratch, "entries.jsonl"));
		fs.copyFileSync(draftsCopy, path.join(scratch, "drafts.jsonl"));
		const store = createMemory(scratch, { now: () => now, scrub: (t) => t, planExists: () => true });
		try { return store.drafts(); }
		catch (e: any) { throw new Error(`drafts copy unreadable: ${oneLineText(e?.message ?? e).slice(0, 160)}`); }
	} finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

export type PlanItem = { id: string; members: string[]; hash: string; kind: string; cases: string[]; sealedCases: number };
/** RSI R1 Task 9: one variant measurement: the lesson, its variant case ids and how many real source cases they came from. */
export type VariantItem = { id: string; hash: string; kind: string; cases: string[]; sources: number;
	/** fix round 1 (item 3): the lessons this one measurement stands for (ruling T3c twins); absent on plans written before = [id] */ members?: string[] };
export type Plan = {
	version: 1; night: string; at: string; combo: Combo;
	/** one per measurement, in queue order; `cases` holds case ids (sealed ones too): the plan stays in the eval folder */ items: PlanItem[];
	/** lessons with no trial case tonight */ untested: { id: string; hash: string; kind: string }[];
	/** every lesson's own hash, kind and originKnown */ lessons: Record<string, { hash: string; kind: string; originKnown: boolean }>;
	/** entries suspended in the copy */ suspended: number;
	/** RSI R1 E4 (shadow): clef's predicted probabilities per lesson id (every member of a measurement), when asked tonight */ clef?: Record<string, ClefProbs>;
	/** RSI R1 Task 9 (E2): tonight's variant measurements (after every real one), when e2 is on */ variants?: VariantItem[];
	/** RSI R1 Task 12 (E1): the lab candidates queued tonight (first): id, the file relative to eval/lab, the content hash, whether a
	 *  real trial item was made (false: no real trial case) */ lab?: LabPlanItem[];
};
export type LabPlanItem = { id: string; file: string; candNight: string; hash: string; real: boolean };
export type QueueOpts = { evalDir: string; draftsCopy: string; entriesCopy: string; night: string; model: string; pv?: string; now: Date; specsDir: string; worldDir?: string; seedDir?: string;
	/** RSI R1 E4: the shadow clef client (nightly.ts lazyClef); absent = nothing is asked. Asked only while experiment e4 is on. */ clef?: ClefClient;
	/** tests only (fix round 1, item 2): replaces variants.ts variantsOf, so a test can make it throw */ variantsOfFn?: (...a: any[]) => any[] };

/** Alert lines handed to clef per lesson (E4), each cut to 200 characters. */
const CLEF_ALERTS_MAX = 8;
const toRunCount = (items: readonly { members: string[] }[]) => items.reduce((n, it) => n + it.members.length, 0);

/** Build tonight's queue: the plan, the spec files and the driver's run lines (see the header). Throws on a broken copy. */
export async function buildQueue(o: QueueOpts): Promise<{ plan: Plan; lines: string[]; notes: string[] }> {
	if (!isNight(o.night)) throw new Error("night must be a date such as 2026-12-16");
	const notes: string[] = [];
	const entries = loadMemoryCopy(o.entriesCopy);
	const drafts = readDraftsCopy(o.draftsCopy, o.entriesCopy, o.now);
	const { lessonsFrom, trialCases, trialPrompts, caseWorldFor, TRIAL_CASE_MAX } = await import("./trials.ts");
	const { SCORER_VERSION } = await import("./run.ts");
	const pv = o.pv ?? (await import("./replay.ts")).promptVersion();
	const combo: Combo = { model: o.model, promptVersion: pv, scorer: SCORER_VERSION, epoch: activeEpoch(o.evalDir, o.now) };
	const lessons = lessonsFrom(drafts, entries);
	// RSI R1 Task 12 (E1): the lab candidates to trial tonight, FIRST (see the header). E1 off: none are queued (they wait).
	const labCands = readExperiments(o.evalDir).e1 ? candidatesToTrial(o.evalDir, o.night) : [];
	const candLessons: Lesson[] = labCands.map((x) => candidateLesson(x.cand) as Lesson);
	const labPlan: LabPlanItem[] = [];

	// The case set as run.sh hands it to run.ts (seed + open + sealed), restricted to the epoch manifest (its sealed flags).
	const seedDir = o.seedDir ?? SEED_DIR;
	// The loaders' own messages name the file, and a case file's name is its case id (a sealed one's too): they reach the job's
	// log outside the eval folder, so a fault is reported in fixed words only.
	let loaded: Case[], labels: Map<string, Label>;
	try { loaded = [...loadCases(seedDir), ...loadCases(path.join(o.evalDir, "cases", "open")), ...loadCases(path.join(o.evalDir, "cases", "sealed"))]; }
	catch { throw new Error("a case file in the cases folders cannot be read (the runner would refuse the same set)"); }
	if (new Set(loaded.map((c) => c.id)).size !== loaded.length) throw new Error("a case id is found twice in the cases folders (the runner would refuse every trial)");
	try { labels = new Map<string, Label>([...loadLabels(path.join(seedDir, "labels", "labels.json")), ...loadLabels(path.join(o.evalDir, LABELS_FILE))]); }
	catch { throw new Error("a labels file cannot be read (the runner would refuse the same set)"); }
	const spot = readSpotChecks(path.join(o.evalDir, SPOT_FILE));
	const manifest = readEpoch(o.evalDir, combo.epoch);
	let caseSet: Case[] = [];
	const sealed = new Set<string>();
	if (!manifest) notes.push(`trials: no epoch manifest for ${combo.epoch}: no trial cases tonight, every lesson untested`);
	else {
		const listed = new Map(manifest.cases.map((k) => [k.id, k.sealed]));
		caseSet = loaded.filter((c) => listed.has(c.id));
		for (const [id, s] of listed) if (s) sealed.add(id);
	}
	const worldDir = o.worldDir ?? path.join(o.evalDir, "world");
	// Ruling T4b: a sealed case's world warning names it only as "a sealed case".
	const worlds = new Map<string, ReturnType<typeof caseWorldFor>["world"]>();
	const worldOf = (c: Case) => { if (!worlds.has(c.id)) worlds.set(c.id, caseWorldFor(c, worldDir, sealed.has(c.id)).world); return worlds.get(c.id)!; };
	const caseById = new Map(caseSet.map((c) => [c.id, c]));

	const ordered = [...candLessons, ...orderLessons(lessons, readHistory(o.evalDir), combo, readQueueState(o.evalDir), trialRuleVersion() ?? undefined)];
	const items: PlanItem[] = [];
	const lessonOf = new Map<string, Lesson>();
	const untested: Plan["untested"] = [];
	// Ruling T3c: the same measurement only when every prompt of every case is the same text (an equal hash is not enough: an
	// entry-kind draft renders under another id than a confirmed entry, and origins can differ).
	const samePrompts = (a: Lesson, b: Lesson, ids: string[]): boolean => {
		try {
			return ids.every((id) => {
				const c = caseById.get(id)!, w = worldOf(c);
				const pa = trialPrompts(a, c, entries, w), pb = trialPrompts(b, c, entries, w);
				return pa.with === pb.with && pa.without === pb.without;
			});
		} catch { return false; }
	};
	// RSI R1 Task 9 (E2): the lessons with fewer than 2 open real trial cases tonight, with those cases' ids, in queue order.
	const fewOpen: { l: Lesson; open: string[] }[] = [];
	for (const l of ordered) {
		const tc = trialCases(l, caseSet, sealed, { labels, spot }, TRIAL_CASE_MAX, worldOf);
		if (tc.filter((x) => !x.sealed).length < 2) fewOpen.push({ l, open: tc.filter((x) => !x.sealed).map((x) => x.id) });
		// RSI R1 Task 12: a candidate never joins `untested` (it is no lesson of the broker's) and never shares a measurement.
		if (isCand(l.id)) {
			const x = labCands.find((y) => y.cand.id === l.id)!;
			labPlan.push({ id: l.id, file: x.file, candNight: x.night, hash: l.hash, real: tc.length > 0 });
			if (tc.length) { items.push({ id: l.id, members: [l.id], hash: l.hash, kind: l.kind, cases: tc.map((y) => y.id), sealedCases: tc.filter((y) => y.sealed).length }); lessonOf.set(l.id, l); }
			continue;
		}
		if (!tc.length) { untested.push({ id: l.id, hash: l.hash, kind: l.kind }); continue; }
		const ids = tc.map((x) => x.id);
		const twin = items.find((it) => !isCand(it.id) && it.hash === l.hash && it.cases.join("\n") === ids.join("\n") && samePrompts(lessonOf.get(it.id)!, l, ids));
		if (twin) { twin.members.push(l.id); continue; }
		items.push({ id: l.id, members: [l.id], hash: l.hash, kind: l.kind, cases: ids, sealedCases: tc.filter((x) => x.sealed).length });
		lessonOf.set(l.id, l);
	}

	// RSI R1 E4 (shadow): before the trial runs, clef predicts each measurement's verdict. The state is the lesson's title, cause and
	// fix and the alert lines of its OPEN trial cases only: a sealed case's text never leaves the sealed handling (a lesson with only
	// sealed cases is asked with its own text alone). A null answer is absent. Never gates, never throws, always unloads.
	let clefPlan: Record<string, ClefProbs> | undefined;
	// RSI R1 Task 12: lab candidates are not predicted (no history line ever scores a prediction for them).
	const predItems = items.filter((it) => !isCand(it.id));
	if (o.clef && predItems.length && readExperiments(o.evalDir, (m) => notes.push(m)).e4) {
		try {
			const { parseTriagePrompt } = await import("./replay.ts");
			const asked = predItems.map((it) => {
				const l = lessonOf.get(it.id)!;
				const seen = new Set<string>(), alerts: string[] = [];
				for (const t of trialCases(l, caseSet, sealed, { labels, spot }, TRIAL_CASE_MAX, worldOf)) {
					if (t.sealed) continue;
					const c = caseById.get(t.id), p = c && c.kind === "triage" ? parseTriagePrompt(c.prompt) : null;
					for (const a of p?.alerts ?? []) { const line = oneLineText(`${a.duty}: ${a.text}`).slice(0, 200); if (!seen.has(line)) { seen.add(line); alerts.push(line); } }
				}
				return { id: it.id, lesson: oneLineText(`${l.content.title}. Cause: ${l.content.cause} Fix: ${l.content.fix}`), alerts: alerts.slice(0, CLEF_ALERTS_MAX) };
			});
			const got = await o.clef.predict(asked);
			clefPlan = {};
			for (const it of predItems) {
				const p = got.get(it.id) ? validProbs(got.get(it.id)!.probs) : null;
				if (p) for (const id of it.members) clefPlan[id] = p;
			}
			notes.push(`trials: clef predicted ${Object.keys(clefPlan).length} of ${toRunCount(predItems)} lessons`);
		} catch { notes.push("trials: clef prediction failed; the trials go on without it"); }
		finally { try { await o.clef.unload(); } catch { /* best effort */ } }
	}

	// RSI R1 Task 9 (E2): variant measurements, after every real one (see the header).
	let variantItems: VariantItem[] | undefined;
	const variantSpecs: { item: VariantItem; lesson: Lesson }[] = [];
	// Fix round 1 (item 2): variants FAIL OPEN. Any fault while building them (a world that makes a rewrite throw, a write that
	// fails) costs tonight's variants only: one fixed line (never the exception's text, which could quote a case), no variant
	// item, and the real trials' specs and lines below are written as before.
	if (manifest && fewOpen.length && readExperiments(o.evalDir).e2) {
		try {
			const made = await buildVariants({ evalDir: o.evalDir, night: o.night, fewOpen, caseSet, sealed, labels, spot, worldOf, realIds: new Set(loaded.map((c) => c.id)), entries, variantsOfFn: o.variantsOfFn });
			variantItems = made.items;
			for (const it of made.items) variantSpecs.push({ item: it, lesson: [...candLessons, ...lessons].find((x) => x.id === it.id)! });
			notes.push(`trials variants: ${made.items.length} measurement(s) for ${made.items.reduce((n, it) => n + (it.members?.length ?? 1), 0)} lesson(s) (${made.written} variant case(s) from ${made.sources} open case(s))${made.items.length ? "" : "; none fit"}`);
		} catch {
			variantItems = undefined; variantSpecs.length = 0;
			notes.push("trials variants: not built tonight");
		}
	}

	const plan: Plan = { version: 1, night: o.night, at: o.now.toISOString(), combo, items, untested, ...(clefPlan ? { clef: clefPlan } : {}), ...(variantItems ? { variants: variantItems } : {}),
		...(labPlan.length ? { lab: labPlan } : {}),
		lessons: Object.fromEntries(lessons.map((l) => [l.id, { hash: l.hash, kind: l.kind, originKnown: l.originKnown }])), suspended: suspendedOf(entries).length };
	dir700(trialsDir(o.evalDir));
	dir700(path.dirname(planFile(o.evalDir, o.night)));
	writeAtomic600(planFile(o.evalDir, o.night), JSON.stringify(plan, null, 2) + "\n");
	dir700(o.specsDir);
	const entriesAbs = path.resolve(o.entriesCopy);
	const realLines: { id: string; line: string }[] = [], varLines: { id: string; line: string }[] = [];
	for (const it of items) {
		const file = path.join(o.specsDir, `${it.id}.json`);
		// run.ts TrialSpec version 1 (readTrialSpec checks every field again).
		writeAtomic600(file, JSON.stringify({ version: 1, night: o.night, entries: entriesAbs, lesson: lessonOf.get(it.id), cases: it.cases }) + "\n");
		realLines.push({ id: it.id, line: `${it.id} ${file}` });
	}
	// RSI R1 Task 9: the variant measurements come after the real ones (inside the same deadline); RSI R1 Task 12: a lab candidate's
	// right after the candidates' real trials (queueLineOrder).
	const vdirAbs = path.resolve(variantsNightDir(o.evalDir, o.night));
	for (const { item, lesson } of variantSpecs) {
		const vid = `${item.id}${VARIANT_SUFFIX}`;
		const file = path.join(o.specsDir, `${vid}.json`);
		writeAtomic600(file, JSON.stringify({ version: 1, night: o.night, entries: entriesAbs, lesson, cases: item.cases, variants: { dir: vdirAbs } }) + "\n");
		varLines.push({ id: item.id, line: `${vid} ${file}` });
	}
	const lines = queueLineOrder(realLines, varLines);
	const toRun = toRunCount(items);
	notes.push(`trials queue: ${lessons.length} lessons, ${toRun} to run (${items.length} measurements), ${untested.length} untested (no trial case), ${plan.suspended} suspended`);
	if (labPlan.length) notes.push(`trials lab: ${labPlan.length} lab candidate(s) queued first (${labPlan.filter((x) => !x.real).length} with no real trial case)`);
	return { plan, lines, notes };
}

/**
 * RSI R1 Task 9 (E2): tonight's variants (see the header). Removes every earlier night's variants folder, writes tonight's fresh,
 * and returns one measurement per lesson that has at least one fitting variant. Sources: the lesson's open trial cases first,
 * then its origin cases (open, triage, counting as reviewed; trials.ts isOriginCase), each at most once. Variants are made once
 * per source case (seeded by its id, so the same every night) and written only when some lesson uses them.
 */
async function buildVariants(o: { evalDir: string; night: string; fewOpen: { l: Lesson; open: string[] }[]; caseSet: Case[]; sealed: ReadonlySet<string>; labels: Map<string, Label>;
	spot: ReturnType<typeof readSpotChecks>; worldOf: (c: Case) => any; realIds: ReadonlySet<string>; entries: any[]; variantsOfFn?: (...a: any[]) => any[] }): Promise<{ items: VariantItem[]; written: number; sources: number }> {
	const VA = await import("./variants.ts");
	const { vmPoolOf, VARIANTS_PER_CASE, shiftEntries, variantMetaOf } = VA;
	const variantsOf = (o.variantsOfFn ?? VA.variantsOf) as typeof VA.variantsOf;
	const { isOriginCase, variantTrialCases, trialPrompts, TRIAL_CASE_MAX } = await import("./trials.ts");
	const { INSTRUCTIONS } = await import("../src/skills.ts");
	const { countsAsReviewed } = await import("./review.ts");
	const { seedOf } = await import("./seed.ts");
	const { gzipSync } = await import("node:zlib");
	const root = path.join(o.evalDir, "variants");
	dir700(root);
	// Only tonight's folder is kept: every other night's (a dated folder) is removed. agreement.json and anything else stay.
	for (const n of fs.readdirSync(root)) if (isNight(n) && n !== o.night) fs.rmSync(path.join(root, n), { recursive: true, force: true });
	const vdir = variantsNightDir(o.evalDir, o.night);
	fs.rmSync(vdir, { recursive: true, force: true });
	const byId = new Map(o.caseSet.map((c) => [c.id, c]));
	const usable = (c: Case | undefined): c is Case => !!c && c.kind === "triage" && !o.sealed.has(c.id) && countsAsReviewed(o.labels.get(c.id), o.spot);
	const cache = new Map<string, { case: Case; world: any; label: Label }[]>();
	const variantsOfCase = (c: Case) => {
		if (!cache.has(c.id)) {
			const w = o.worldOf(c);
			const vs = variantsOf(c, w, o.labels.get(c.id)!, vmPoolOf(w, { reservedText: INSTRUCTIONS }), seedOf(`variant|${c.id}`), VARIANTS_PER_CASE)
				.filter((v) => !o.realIds.has(v.case.id));
			cache.set(c.id, vs);
		}
		return cache.get(c.id)!;
	};
	const vLabels = new Map<string, Label>(), vWorld = new Map<string, any>(), vCase = new Map<string, Case>();
	const used = new Set<string>();
	const items: VariantItem[] = [];
	const lessonById = new Map<string, Lesson>();
	const allSources = new Set<string>();
	for (const { l, open } of o.fewOpen) {
		const sources: Case[] = [];
		const add = (c: Case | undefined) => { if (usable(c) && !sources.some((s) => s.id === c.id)) sources.push(c); };
		for (const id of open) add(byId.get(id));
		for (const c of o.caseSet) if (usable(c) && isOriginCase(l, c, o.worldOf(c))) add(c);
		const lists = sources.map((c) => variantsOfCase(c));
		for (const vs of lists) for (const v of vs) { vLabels.set(v.case.id, v.label); vWorld.set(v.case.id, v.world); vCase.set(v.case.id, v.case); }
		// Interleaved by source (the first variant of each source, then the second ...), so one case cannot fill the lesson's 8.
		const inter: Case[] = [];
		for (let i = 0; i < VARIANTS_PER_CASE; i++) for (const vs of lists) if (vs[i]) inter.push(vs[i].case);
		const ids = variantTrialCases(l, inter, { labels: vLabels, spot: o.spot }, TRIAL_CASE_MAX, (c) => vWorld.get(c.id) ?? null);
		if (!ids.length) continue;
		const of = new Set(ids.map((id) => (vCase.get(id)!.meta as any).variant.of as string));
		// Fix round 1 (item 3), ruling T3c as for real trials: the same hash, the same variant cases and the same two prompts on
		// every one of them (rendered as run.ts renders them, from entries shifted by each variant's shift) are ONE measurement.
		const twin = isCand(l.id) ? undefined : items.find((it) => !isCand(it.id) && it.hash === l.hash && it.cases.join("\n") === ids.join("\n") && (() => {
			try {
				const first = lessonById.get(it.id)!;
				return ids.every((id) => {
					const c = vCase.get(id)!, sh = variantMetaOf(c)?.shiftMs ?? 0, ents = sh ? shiftEntries(o.entries, sh) : o.entries, w = vWorld.get(id) ?? null;
					const pa = trialPrompts(first, c, ents, w), pb = trialPrompts(l, c, ents, w);
					return pa.with === pb.with && pa.without === pb.without;
				});
			} catch { return false; }
		})());
		if (twin) { twin.members!.push(l.id); continue; }
		for (const s of of) allSources.add(s);
		for (const id of ids) used.add(id);
		items.push({ id: l.id, hash: l.hash, kind: l.kind, cases: ids, sources: of.size, members: [l.id] });
		lessonById.set(l.id, l);
	}
	if (used.size) {
		const { saveCase } = await import("./cases.ts");
		dir700(vdir); dir700(path.join(vdir, "cases")); dir700(path.join(vdir, "world"));
		for (const id of used) {
			saveCase(path.join(vdir, "cases"), vCase.get(id)!);
			const wf = path.join(vdir, "world", `${id}.json.gz`);
			fs.writeFileSync(wf, gzipSync(Buffer.from(JSON.stringify(vWorld.get(id)), "utf8")), { mode: 0o600 });
			fs.chmodSync(wf, 0o600);
		}
		writeAtomic600(path.join(vdir, "labels.json"), JSON.stringify([...used].map((id) => vLabels.get(id)), null, 1) + "\n");
	}
	return { items, written: used.size, sources: allSources.size };
}

/**
 * RSI R1 Task 12: the run lines' order. The lab candidates' real trials first, then THEIR variant trials (a candidate with fewer
 * than 2 open cases is gated on its variants, so they must not wait behind every other lesson's trials and expire unmeasured),
 * then every other lesson's real trials, then their variant trials (Task 9's rule: variants after the real ones). Pure.
 */
export function queueLineOrder(real: readonly { id: string; line: string }[], variants: readonly { id: string; line: string }[]): string[] {
	const c = (x: { id: string }) => isCand(x.id.replace(/-v$/, ""));  // a variant may be named by its lesson id or "<id>-v"
	return [...real.filter(c), ...variants.filter(c), ...real.filter((x) => !c(x)), ...variants.filter((x) => !c(x))].map((x) => x.line);
}

/** The driver's record of the runner's exits: lines "<lesson id> <exit code>" (a later line wins; any other line is ignored). */
export function readRan(file: string): Map<string, number> {
	const out = new Map<string, number>();
	let text = "";
	try { text = fs.readFileSync(file, "utf8"); } catch { return out; }
	for (const line of text.split("\n")) {
		// RSI R1 Task 9: a variant measurement's line carries "<lesson id>-v".
		// RSI R1 Task 12: a lab candidate's line carries "c<n>" (or "c<n>-v").
		const m = /^([dmc][1-9]\d{0,8}(?:-v)?) (\d{1,3})$/.exec(line.trim());
		if (m) out.set(m[1], Number(m[2]));
	}
	return out;
}

export type LatestLesson = {
	verdict: Verdict; hash: string; kind: string; night: string; originKnown: boolean;
	open: { n: number; mean: number | null; lo: number | null; hi: number | null };
	sealed: { verdict: Verdict; n: number } | { tooFew: true; n: number };
	floors: string[]; cases: number; sealedCases: number;
	/** RSI R1 E4 (shadow): clef's probabilities for this lesson's verdict, when it was asked and answered; never read by a rule */ clef?: ClefProbs;
	/** RSI R1 Task 9 (E2): the verdict on VARIANTS (separate evidence: never read by a broker rule): word, variant cases, source cases */ variants?: { verdict: Verdict; n: number; of: number };
	/** RSI R1 final review (ruling F5): the floor was seen only on fewer than SEALED_TRIAL_MIN sealed cases (trials.ts verdictOf) */ floorSealedOnly?: true;
};
export type Latest = { version: 1; night: string; at: string; lessons: Record<string, LatestLesson>; pending: string[]; historian: HistorianItem[];
	/** RSI R1 Task 12 (E1): the candidates gated tonight: the file (relative to eval/lab), the content hash, the outcome. No text. */ lab: LabItem[];
	/** RSI R1 final review (ruling F10): the trial-rule version tonight's verdicts were judged under */ trialRule?: string } & Combo;
export type Counts = { lessons: number; helps: number; hurts: number; untested: number; suspended: number; pending: number;
	/** RSI R1 Task 9: lessons with a variant verdict tonight; the reason when tonight's agreement switched e2 off */ variants: number; e2Off?: string;
	/** RSI R1 Task 12 (E1): tonight's lab gates (to file, to file as variant evidence only, dropped) and candidates still pending */
	lab?: { file: number; variantOnly: number; drop: number; pending: number } };

const nat = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const numOrNull = (x: unknown): x is number | null => x === null || (typeof x === "number" && Number.isFinite(x));
const r3 = (x: number | null) => (x === null ? null : Math.round(x * 1000) / 1000);

/** A marker's verdict, checked against tonight's plan item and combination and copied field by field (an extra field never
 *  travels on), or null with the reason (never the marker's content). */
function markerVerdict(evalDir: string, night: string, it: PlanItem, combo: Combo): { v: Omit<LatestLesson, "hash" | "kind" | "night" | "originKnown"> } | { why: string } {
	let m: any;
	try { m = JSON.parse(fs.readFileSync(path.join(trialsDir(evalDir), "runs", night, `${it.id}.complete.json`), "utf8")); } catch { return { why: "no completion marker" }; }
	if (!m || m.version !== 1 || m.trial !== it.id || m.night !== night || m.lessonHash !== it.hash) return { why: "the marker is not this lesson's for tonight" };
	if (m.model !== combo.model || m.promptVersion !== combo.promptVersion || m.scorer !== combo.scorer || m.epoch !== combo.epoch) return { why: "the marker was made under another model, prompt, scorer or epoch" };
	const v = m.verdict, o = v?.open, s = v?.sealed;
	if (!v || !VERDICTS.includes(v.verdict) || !o || !nat(o.n) || !numOrNull(o.mean) || !numOrNull(o.lo) || !numOrNull(o.hi)) return { why: "the marker's verdict has the wrong shape" };
	let sealedAgg: LatestLesson["sealed"];
	if (s && s.tooFew === true && nat(s.n)) sealedAgg = { tooFew: true, n: s.n };
	else if (s && VERDICTS.includes(s.verdict) && nat(s.n)) sealedAgg = { verdict: s.verdict, n: s.n };
	else return { why: "the marker's sealed aggregate has the wrong shape" };
	if (!Array.isArray(v.floors) || !v.floors.every((f: unknown) => typeof f === "string" && /^[a-z][a-z-]{0,39}$/.test(f))) return { why: "the marker's floors have the wrong shape" };
	if (!nat(m.cases) || !nat(m.sealedCases)) return { why: "the marker's counts have the wrong shape" };
	return { v: { verdict: v.verdict, open: { n: o.n, mean: r3(o.mean), lo: r3(o.lo), hi: r3(o.hi) }, sealed: sealedAgg, floors: [...v.floors], cases: m.cases, sealedCases: m.sealedCases,
		...(v.floorSealedOnly === true && v.verdict === "floor" ? { floorSealedOnly: true as const } : {}) } };
}

/** The agent's alert ledger (src/ledger.ts Ledger: the session document of this kind in the agent's store). */
const LEDGER_KIND = "vmh000.alert-ledger";

/**
 * RSI R1 final review (ruling F3): the recurring-alert ledger from the nightly's COPY of the agent's store (agent.sqlite, the
 * read-only docker cp copy intake reads too; the ledger is a session document there, not a file of its own). Opened read-only;
 * the newest live document of the ledger's kind, its newest base revision with every later delta applied (as extract.ts
 * readNames reads the names document). Null when the copy is missing, empty or unreadable, or holds no ledger of the right
 * shape: the caller then makes no QUIET proposal tonight (an absent ledger proves no quiet).
 */
export function readLedgerCopy(storeCopy: string | undefined): { byId: Record<string, unknown> } | null {
	if (!storeCopy) return null;
	let db: InstanceType<typeof DatabaseSync> | null = null;
	try {
		if (!fs.statSync(storeCopy).size) return null;
		db = new DatabaseSync(storeCopy, { readOnly: true });
		const doc: any = db.prepare("SELECT id FROM documents WHERE kind = ? AND retired_at IS NULL ORDER BY id DESC LIMIT 1").get(LEDGER_KIND);
		if (!doc) return null;
		const base: any = db.prepare("SELECT seq, content FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1").get(doc.id);
		if (!base) return null;
		let value: any = JSON.parse(base.content);
		for (const r of db.prepare("SELECT content FROM document_revisions WHERE document_id = ? AND seq > ? ORDER BY seq").all(doc.id, base.seq) as any[]) value = applyDelta(value, JSON.parse(r.content));
		return value && typeof value === "object" && value.byId && typeof value.byId === "object" && !Array.isArray(value.byId) ? value : null;
	} catch { return null; }
	finally { try { db?.close(); } catch { /* read-only */ } }
}

/**
 * Task 6: tonight's historian proposals (historian.ts) from the nightly's COPIES of the agent's reports.json and the memory's
 * entries.jsonl. Either copy missing or unreadable (or the memory copy failing its chain check): no proposals, said once,
 * never fatal (the trial verdicts are recorded either way). Only CURRENT entries count (currentOf leaves suspended and retracted
 * ones out). No plan facts exist in the nightly, so an entry that names plans is never called quiet.
 * RSI R1 final review (ruling F3, spec section 7 "no match in the kept history (reports, ledger)"): the quiet rule also reads the
 * ledger from the store copy (`storeCopy`). Without a readable ledger NO quiet proposal is made tonight (said once): a weekly
 * benign alert shows only in the ledger after its first report, so reports alone would call its lesson quiet falsely. The
 * ignored rule needs only the reports and still runs.
 */
export function historianList(reportsCopy: string | undefined, entriesCopy: string | undefined, now: Date, note?: (m: string) => void, storeCopy?: string): HistorianItem[] {
	if (!reportsCopy || !entriesCopy) return [];
	try {
		const raw = JSON.parse(fs.readFileSync(reportsCopy, "utf8"));
		const reports = Array.isArray(raw) ? raw : raw?.reports;
		const chain = loadMemoryCopy(entriesCopy);
		const facts = memoryFacts({ current: currentOf(chain) });
		if (facts.error) throw new Error("memory view");
		// Each chain's latest reinstate time, keyed by the chain's current head id (a reinstated lesson's streak starts again).
		const rootOf = new Map<string, string>(), reAt = new Map<string, number>();
		for (const e of chain) {
			const root = e.kind === "entry" ? e.id : rootOf.get(e.target!);
			if (root === undefined) continue;
			rootOf.set(e.id, root);
			if (e.kind === "reinstate") reAt.set(root, Date.parse(e.at));
		}
		const reinstatedAt = new Map<string, number>();
		for (const e of chain) { const t = reAt.get(rootOf.get(e.id) ?? ""); if (t !== undefined && Number.isFinite(t)) reinstatedAt.set(e.id, t); }
		const ledger = readLedgerCopy(storeCopy);
		const items = historian(facts.entries, reports, ledger, undefined, now.getTime(), reinstatedAt);
		if (ledger) return items;
		if (items.some((x) => x.rule === "quiet")) note?.("trials: the historian read no alert ledger tonight; no quiet proposals");
		return items.filter((x) => x.rule !== "quiet");
	} catch { note?.("trials: the historian read no reports or memory tonight"); return []; }
}

/** RSI R1 Task 9: a variants trial's marker, checked like markerVerdict (its night, hash, combination, `variants: true`), or why
 *  not. Only the verdict word and the two counts travel on. */
function variantMarker(evalDir: string, night: string, it: VariantItem, combo: Combo): { v: { verdict: Verdict; n: number; of: number } } | { why: string } {
	let m: any;
	try { m = JSON.parse(fs.readFileSync(path.join(variantsNightDir(evalDir, night), "runs", `${it.id}.complete.json`), "utf8")); } catch { return { why: "no variant completion marker" }; }
	if (!m || m.version !== 1 || m.variants !== true || m.trial !== it.id || m.night !== night || m.lessonHash !== it.hash) return { why: "the variant marker is not this lesson's for tonight" };
	if (m.model !== combo.model || m.promptVersion !== combo.promptVersion || m.scorer !== combo.scorer || m.epoch !== combo.epoch) return { why: "the variant marker was made under another model, prompt, scorer or epoch" };
	if (!VERDICTS.includes(m.verdict?.verdict) || !nat(m.cases) || !nat(m.sources) || m.cases > 1000 || m.sources > 1000) return { why: "the variant marker has the wrong shape" };
	return { v: { verdict: m.verdict.verdict, n: m.cases, of: m.sources } };
}

/** Record the night (see the header): latest.json, history.jsonl, queue-state.json. Throws when the night has no plan. */
export function recordNight(o: { evalDir: string; night: string; ran: ReadonlyMap<string, number>; now: Date; note?: (m: string) => void; reportsCopy?: string; entriesCopy?: string; storeCopy?: string }): { latest: Latest; counts: Counts } {
	if (!isNight(o.night)) throw new Error("night must be a date such as 2026-12-16");
	let plan: Plan;
	try { plan = JSON.parse(fs.readFileSync(planFile(o.evalDir, o.night), "utf8")); } catch { throw new Error(`no trial plan for ${o.night}`); }
	if (plan?.version !== 1 || plan.night !== o.night || !Array.isArray(plan.items) || !Array.isArray(plan.untested) || !plan.combo || !plan.lessons) throw new Error(`the trial plan for ${o.night} has the wrong shape`);
	const combo = plan.combo;
	const lessons: Record<string, LatestLesson> = {};
	const pending: string[] = [];
	const cut = new Set<string>();
	const own = (id: string) => plan.lessons[id] ?? { hash: "", kind: "entry", originKnown: false };
	for (const it of plan.items) {
		if (isCand(it.id)) continue; // RSI R1 Task 12: gated below, never a lesson of latest.json
		const rc = o.ran.get(it.id);
		const got = rc === 0 ? markerVerdict(o.evalDir, o.night, it, combo) : null;
		if (got && "v" in got) {
			// Ruling T3c: one measurement, recorded under each id with that id's own hash and kind. Ruling T4a: its originKnown is
			// false for every member when any member's is (they share the cases, so an unexcluded origin affects them all).
			const pairKnown = it.members.every((id) => own(id).originKnown);
			for (const id of it.members) {
				const cp = validProbs(plan.clef?.[id]);
				lessons[id] = { ...got.v, hash: own(id).hash, kind: own(id).kind, night: o.night, originKnown: pairKnown, ...(cp ? { clef: { better: r3(cp.better)!, same: r3(cp.same)!, worse: r3(cp.worse)! } } : {}) };
			}
			continue;
		}
		if (got && "why" in got) o.note?.(`trials: ${it.id}: no verdict tonight (${got.why})`);
		pending.push(...it.members);
		if (rc !== undefined && UNFINISHED.has(rc)) for (const id of it.members) cut.add(id);
	}
	for (const u of plan.untested) lessons[u.id] = { verdict: "untested", hash: u.hash, kind: u.kind, night: o.night, originKnown: own(u.id).originKnown,
		open: { n: 0, mean: null, lo: null, hi: null }, sealed: { tooFew: true, n: 0 }, floors: [], cases: 0, sealedCases: 0 };

	// RSI R1 Task 9 (E2): variant verdicts, added beside a real verdict of the same lesson and hash made tonight (never in its place:
	// a lesson with no real verdict tonight shows none). Only from a marker the runner wrote for a whole variants trial.
	for (const it of Array.isArray(plan.variants) ? plan.variants : []) {
		if (isCand(it.id)) continue; // RSI R1 Task 12: a candidate's variants are read by its gate below
		if (o.ran.get(`${it.id}${VARIANT_SUFFIX}`) !== 0) continue;
		const got = variantMarker(o.evalDir, o.night, it, combo);
		if ("why" in got) { o.note?.(`trials: ${it.id}: no variant verdict tonight (${got.why})`); continue; }
		// Fix round 1 (item 3): one measurement, recorded beside each member's own real verdict (its own hash checked).
		for (const id of Array.isArray(it.members) && it.members.length ? it.members : [it.id]) {
			const l = lessons[id];
			if (l && l.hash === (plan.lessons[id]?.hash ?? it.hash)) l.variants = { ...got.v };
		}
	}
	// RSI R1 Task 12 (E1): the gate of every lab candidate whose measurements finished tonight (see the header).
	const labItems: LabItem[] = [];
	const labCounts = { file: 0, variantOnly: 0, drop: 0, pending: 0 };
	for (const pl of Array.isArray(plan.lab) ? plan.lab : []) {
		if (!isCand(pl.id)) continue;
		let real: GateReal = null, pending = false, refused = false;
		if (pl.real) {
			const it = plan.items.find((x) => x.id === pl.id);
			const rc = o.ran.get(pl.id);
			const got = it && rc === 0 ? markerVerdict(o.evalDir, o.night, it, combo) : null;
			if (got && "v" in got) real = { verdict: got.v.verdict, open: { n: got.v.open.n }, sealed: got.v.sealed, floors: got.v.floors };
			else if (rc === 65) refused = true;
			else pending = true;
		}
		let variants: GateVariants = null;
		if (!pending && !refused && (!real || real.open.n < 2)) {
			const vi = (Array.isArray(plan.variants) ? plan.variants : []).find((x) => x.id === pl.id);
			if (vi) {
				const rcv = o.ran.get(`${pl.id}${VARIANT_SUFFIX}`);
				const got = rcv === 0 ? variantMarker(o.evalDir, o.night, vi, combo) : null;
				if (got && "v" in got) variants = { ...got.v };
				else if (rcv !== 65) pending = true;
			}
		}
		if (pending) { labCounts.pending++; continue; }
		const g = refused ? { outcome: "drop" as const, why: "the trial runner refused the candidate" } : gate(real, variants);
		try {
			writeGate(o.evalDir, pl.candNight, { version: 1, id: pl.id, hash: pl.hash, night: o.night, at: o.now.toISOString(), outcome: g.outcome, why: g.why, real, variants });
		} catch { o.note?.(`trials: lab ${pl.id}: its gate could not be written; it is tried again tomorrow`); labCounts.pending++; continue; }
		labItems.push({ file: pl.file, hash: pl.hash, outcome: g.outcome });
		if (g.outcome === "file") labCounts.file++; else if (g.outcome === "file-variant-only") labCounts.variantOnly++; else labCounts.drop++;
		o.note?.(`trials: lab ${pl.id}: ${g.outcome}`);
	}
	try { for (const x of expireCandidates(o.evalDir, o.night, o.now)) { labItems.push(x); labCounts.drop++; } }
	catch { o.note?.("trials: lab candidates could not be checked for expiry tonight"); }

	// Ruling F10: the trial-rule version of this checkout (unreadable: none, and then no history line of tonight counts later).
	const trialRule = trialRuleVersion() ?? undefined;
	const latest: Latest = { version: 1, night: o.night, at: o.now.toISOString(), model: combo.model, promptVersion: combo.promptVersion, scorer: combo.scorer, epoch: combo.epoch,
		...(trialRule ? { trialRule } : {}), lessons, pending, historian: historianList(o.reportsCopy, o.entriesCopy, o.now, o.note, o.storeCopy), lab: labItems };
	dir700(trialsDir(o.evalDir));
	writeAtomic600(path.join(trialsDir(o.evalDir), LATEST_FILE), JSON.stringify(latest, null, 2) + "\n");

	// History: one line per verdict made tonight, never twice for the same night and lesson.
	const seen = new Set(readHistory(o.evalDir).map((h) => `${h.night}\t${h.id}`));
	const add = Object.entries(lessons).filter(([id]) => !seen.has(`${o.night}\t${id}`))
		.map(([id, l]) => JSON.stringify({ night: o.night, id, verdict: l.verdict, cases: l.cases, sealedCases: l.sealedCases,
			sealedVerdict: "tooFew" in l.sealed ? "too few" : l.sealed.verdict, originKnown: l.originKnown, ...(l.clef ? { clef: l.clef } : {}), ...(l.variants ? { variants: l.variants } : {}),
			...(l.floorSealedOnly ? { floorSealedOnly: true } : {}), hash: l.hash, model: combo.model, promptVersion: combo.promptVersion, scorer: combo.scorer, epoch: combo.epoch, ...(trialRule ? { trialRule } : {}) }) + "\n");
	const hf = path.join(trialsDir(o.evalDir), HISTORY_FILE);
	if (add.length) { fs.appendFileSync(hf, add.join(""), { mode: 0o600 }); fs.chmodSync(hf, 0o600); }

	// The next night's leads (section 3: a trial that did not finish stays first): tonight's unfinished trials, and every earlier
	// lead that still has no verdict, unless its runner refused the lesson tonight (exit 65: it would be refused again, and would
	// hold the head of the queue for ever). In queue order.
	const prev = new Set(readQueueState(o.evalDir));
	const lead = plan.items.flatMap((it) => it.members.filter((id) => !isCand(id) && !(id in lessons) && (cut.has(id) || (prev.has(id) && o.ran.get(it.id) !== 65))));
	writeAtomic600(path.join(trialsDir(o.evalDir), QUEUE_STATE_FILE), JSON.stringify({ version: 1, night: o.night, lead }) + "\n");

	const vs = Object.values(lessons);
	const counts: Counts = { lessons: vs.length, helps: vs.filter((l) => l.verdict === "helps").length, hurts: vs.filter((l) => l.verdict === "hurts").length,
		untested: vs.filter((l) => l.verdict === "untested").length, suspended: Number.isSafeInteger(plan.suspended) ? plan.suspended : 0, pending: pending.length,
		variants: vs.filter((l) => l.variants).length, ...(plan.lab?.length || labItems.length ? { lab: labCounts } : {}) };
	// RSI R1 Task 9 (E2): the agreement table and its switch, from the whole history (never fatal: the verdicts are recorded).
	try {
		const u = updateAgreement(o.evalDir, o.now, readExperiments(o.evalDir).e2);
		if (u.offReason) { counts.e2Off = u.offReason; o.note?.(`trials: variants switched off: ${u.offReason}`); }
	} catch { o.note?.("trials: the variant agreement table could not be updated tonight"); }
	return { latest, counts };
}

/**
 * Tonight's step: "loo" on a Saturday (the night's date, local calendar: the same date as the done marker) while experiment e5
 * is on (E5, spec section 10: the weekly leave-one-out replaces the trial step), else "trials". With e5 off, or a bad
 * experiments.json (every experiment off), a Saturday runs the ordinary trials. `note` hears a bad file once.
 */
export function nightMode(evalDir: string, night: string, note?: (m: string) => void): "loo" | "trials" {
	if (!isNight(night)) throw new Error("night must be a date such as 2026-12-16");
	const exp = readExperiments(evalDir, note);
	const [y, m, d] = night.split("-").map(Number);
	return new Date(y, m - 1, d).getDay() === 6 && exp.e5 ? "loo" : "trials";
}

// ---- command line --------------------------------------------------------------------------------------------------------

if (import.meta.main) {
	const [cmd, ...a] = process.argv.slice(2);
	const get = (k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
	const need = (k: string) => { const v = get(k); if (!v) { say(`trials-night.ts ${cmd}: missing ${k}`); process.exit(64); } return v; };
	const evalDir = get("--eval-dir") ?? path.join(os.homedir(), ".local", "share", "vmh000-xcpng", "eval");
	const now = new Date(Number(get("--now")) || Date.now());
	const night = need("--night");
	if (!isNight(night)) { say(`trials-night.ts ${cmd}: --night must be a date such as 2026-12-16`); process.exit(64); }
	try {
		if (cmd === "mode") {
			console.log(nightMode(evalDir, night, say));
		} else if (cmd === "queue") {
			// E4: --clef asks the shadow clef client (tokens and model from the environment, as intake's) before the runs.
			const clef = a.includes("--clef") ? (await import("./nightly-clients.ts")).clefFromEnv() : undefined;
			const q = await buildQueue({ evalDir, draftsCopy: need("--drafts"), entriesCopy: need("--entries"), night, model: need("--model"), pv: get("--pv") || undefined, now,
				specsDir: need("--specs"), worldDir: get("--world"), seedDir: get("--seed-dir"), clef });
			for (const n of q.notes) say(n);
			if (q.lines.length) process.stdout.write(q.lines.join("\n") + "\n");
		} else if (cmd === "record") {
			const r = recordNight({ evalDir, night, ran: readRan(need("--ran")), now, note: say, reportsCopy: get("--reports"), entriesCopy: get("--entries"), storeCopy: get("--store") });
			console.log(JSON.stringify(r.counts));
		} else {
			say("usage: node agent/eval/trials-night.ts mode|queue|record ... (see the header)");
			process.exit(64);
		}
	} catch (e: any) {
		// Fix round 1 (review item 2): stderr reaches the job log (outside the eval folder) and a module's message could quote a
		// case or a draft, so stderr gets a FIXED line; the detail goes to <eval>/trials/last-error.txt (mode 600, folder 700).
		try {
			dir700(trialsDir(evalDir));
			writeAtomic600(path.join(trialsDir(evalDir), LAST_ERROR_FILE), `${new Date().toISOString()} ${cmd}: ${oneLineText(e?.message ?? e).slice(0, 2000)}\n`);
		} catch { /* the fixed line still goes out */ }
		say(`trials-night.ts ${cmd}: failed`);
		process.exit(1);
	}
}
