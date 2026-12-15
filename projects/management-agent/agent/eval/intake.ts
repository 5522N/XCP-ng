// intake.ts: new eval cases grown from the agent's own work (RSI R0, spec sections 4, 5 and 8, Rulings E, H, K, M, Q, R, S).
//
//   node agent/eval/intake.ts --store <store copy> --world <snapshot dir> --explanations <explanations.json copy> --memory <entries.jsonl copy> [--eval-dir <dir>]
//
// One run takes COPIES the nightly job made (docker cp FROM the container; this module never touches the live store, the live
// agent volume or the live memory file) and
//   1. extracts the finished triage, incident and explanation investigations (extract.ts; compacted and unfinished ones are
//      skipped, counted);
//   2. skips every case whose id is already in cases/open or cases/sealed (a placed case is never rewritten, and a sealed one never
//      moves, so the sealing decision is made ONCE, below);
//   3. gives each new case: its world class (a snapshot that loads for it = world, else tape; counted), the memory entries that were
//      current at its time and match its alerts (`meta.lessons`, R1 reads them), clef's verdict and injection score when a client
//      is given (`meta.clef`, `meta.hostile_text`: shadow only, they never change a label or a pass), a proposed label
//      (defaultLabel, unreviewed), and the owner's own judgement when it has one: an explanation rated "right" gives a reviewed
//      owner label, one rated "wrong" a CORRECTION (verdict unclear, not reviewed: the owner says the answer was wrong, not what
//      was right, so a reviewer fills the verdict; it never counts until then);
//   4. seals it by the rule of epoch.ts (isSealedHash over the case hash, about a third), writes it under cases/open or
//      cases/sealed and appends it to review-queue.json (Ruling K order, one case in five marked for the owner's spot-check);
//   5. late ratings: an explanation rated AFTER its case came in updates the case's still-unreviewed label the same way.
// The case hash that decides sealing is taken from the case exactly as it is first written (lessons, clef and hostile mark
// included), once; a second run skips the case by id, so a different clef answer cannot move it.
//
// promoteEpoch (Mondays, 01:00 local; Ruling M and Q) turns the REVIEWED queue entries into a new epoch manifest.
// Intake does NOT write LOG.md: it returns its counts, and the nightly job writes the one line (log-append.py).
// Safety: reads copies only; guest text in a case is data (never rendered here); no network; clef is optional and local.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCase, loadCases, defaultLabel, saveCase, type Case, type Label } from "./cases.ts";
import { extract } from "./extract.ts";
import { caseHash, labelHash } from "./case-facts.ts";
import { activeEpoch, isSealedHash, latestMonday, readEpoch, writeEpoch, type EpochCase } from "./epoch.ts";
import { loadMemoryCopy, currentAsOf, matchEntries, caseTime, scopeByName, withWorldAlerts } from "./memory-asof.ts";
import { loadCaseWorld, worldAlertsOf, worldVmNames } from "./world-replay.ts";
import { appendSpotCheck, countsAsReviewed, ownerCheckDue, queueOrder, readLabels, readQueue, readSpotChecks, SPOT_FILE, upsertLabel, writeQueue, type QueueEntry } from "./review.ts";
import { setHash } from "./results.ts";
import { loadStore, toEvalLabel, type Explanation } from "../src/explain.ts";
import type { ClefClient } from "./clef-types.ts";
import type { SiteValues } from "./packet.ts";

/** The sealing rule, named for the callers and the tests: the first byte of SHA-256 over the case hash is below 86 (Ruling E).
 *  Seed cases are never passed to it (they stay open for ever: they are public). One copy of the rule: epoch.ts's. */
export const isSealed = (caseHashValue: string): boolean => isSealedHash(caseHashValue);

/** Clef's batch size (spec section 8: at most 12 questions per call) and the text cut that keeps an item far below its input limit. */
export const CLEF_BATCH = 12;
const CLEF_TEXT_MAX = 6000, INJECTION_TEXT_MAX = 4000;
/** An injection score at or above this marks a case's text hostile (a mark only: the case stays a case). */
export const INJECTION_FLAG = 0.5;

export type IntakeOpts = {
	evalDir: string;
	/** a copy of the agent's store (main file, with its -wal beside it) */ storeCopy: string;
	/** a folder holding copies of the world snapshots, `<submission id>.json.gz` */ worldDir: string;
	/** a copy of the agent's explanations.json */ explanations: string;
	/** a copy of the broker's memory entries.jsonl (verified; a broken copy switches the lessons off, said once) */ memoryCopy: string;
	/** the shadow decision model, when the nightly job has one (tests pass a fake) */ clef?: ClefClient;
	/** when given, a scrubbed packet is written for every new case (packet.ts; needs the SITE_* environment to load) */ site?: SiteValues;
	now: Date;
};
export type IntakeResult = {
	added: number; sealed: number;
	/** how many of the added cases are corrections (an explanation the owner rated wrong); they are part of `added` */ corrections: number;
	skipped: Record<string, number>;
	/** the added cases by class: a world snapshot loaded for them, or tape only */ classes: { world: number; tape: number };
	/** reviewed labels the owner's late ratings changed on cases that were already in */ rated: number;
};

/** One line for stderr, control characters replaced. */
const say = (m: string) => process.stderr.write(m.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ") + "\n");
const bump = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };

/** The explanations keyed by the submission id of the run that made the CURRENT answer: a rating belongs to that answer only (a
 *  re-run moves the old answer, with its rating, into `prior`), so an answer whose submission id differs from a case's source is
 *  never rated for that case. */
function ratingsBySubmission(file: string): Map<string, Explanation> {
	const out = new Map<string, Explanation>();
	if (!fs.existsSync(file)) return out;
	for (const e of Object.values(loadStore(file))) if (e && typeof e.submission === "string" && e.submission) out.set(e.submission, e);
	return out;
}

/** What clef is asked about a case: the alerts and the code-read facts (never the whole prompt), and the answer's SUMMARY line. */
async function clefState(c: Case, parse: ((p: string) => any) | null): Promise<string> {
	let alerts = "";
	if (c.kind === "triage" && parse) {
		const p = parse(c.prompt);
		if (p) alerts = p.alerts.map((a: any) => `${a.at.slice(0, 16)}Z ${a.duty}: ${a.text}`).join("\n");
	}
	if (!alerts) alerts = c.prompt;
	const summary = /^[ \t>*_#-]*(?:SUMMARY|VERDICT)[ \t*_]*:[ \t*_]*(.*)$/im.exec(c.reference)?.[1] ?? "";
	return `ALERTS:\n${alerts}\nRECORDED ANSWER'S SUMMARY: ${summary}`.slice(0, CLEF_TEXT_MAX);
}

/** Ask clef (when there is one) about the new cases, in batches of CLEF_BATCH, and always unload it. A throw or a null answer for
 *  an item leaves that item without a score: intake goes on (clef is shadow only). */
async function askClef(clef: ClefClient, cases: Case[], parse: ((p: string) => any) | null): Promise<{ verdict: Map<string, { choice: string; p: number }>; hostile: Set<string> }> {
	const verdict = new Map<string, { choice: string; p: number }>(), hostile = new Set<string>();
	try {
		const items = await Promise.all(cases.map(async (c) => ({ id: c.id, state: await clefState(c, parse) })));
		for (let i = 0; i < items.length; i += CLEF_BATCH) {
			try {
				const got = await clef.verdict(items.slice(i, i + CLEF_BATCH));
				for (const [id, v] of got) if (v && typeof v.p === "number") verdict.set(id, { choice: v.choice, p: v.p });
			} catch (e: any) { say(`intake: clef verdicts failed (${String(e?.message ?? e).slice(0, 100)}); those cases go unscored`); }
		}
		// The injection screen: every tool result text of every new case, id "<case id>#<n>".
		const texts = cases.flatMap((c) => c.calls.map((k, n) => ({ id: `${c.id}#${n}`, text: k.result.slice(0, INJECTION_TEXT_MAX) })).filter((t) => t.text.trim()));
		for (let i = 0; i < texts.length; i += CLEF_BATCH) {
			try {
				const got = await clef.injection(texts.slice(i, i + CLEF_BATCH));
				for (const [id, p] of got) if (typeof p === "number" && p >= INJECTION_FLAG) hostile.add(id.slice(0, id.lastIndexOf("#")));
			} catch (e: any) { say(`intake: clef injection screen failed (${String(e?.message ?? e).slice(0, 100)}); those cases are not screened`); }
		}
	} finally {
		try { await clef.unload(); } catch (e: any) { say(`intake: clef did not unload (${String(e?.message ?? e).slice(0, 100)})`); }
	}
	return { verdict, hostile };
}

export async function intake(o: IntakeOpts): Promise<IntakeResult> {
	const res: IntakeResult = { added: 0, sealed: 0, corrections: 0, skipped: {}, classes: { world: 0, tape: 0 }, rated: 0 };
	fs.mkdirSync(o.evalDir, { recursive: true, mode: 0o700 }); fs.chmodSync(o.evalDir, 0o700);
	// 1. extract into a private scratch folder inside the eval folder (mode 700), removed at the end.
	const scratch = fs.mkdtempSync(path.join(o.evalDir, ".intake-"));
	try {
		let ex = { cases: 0, compacted: 0, unfinished: 0 };
		try { ex = extract(o.storeCopy, path.join(scratch, "cases")); }
		catch (e: any) { if (!/no conversation named/.test(String(e?.message))) throw e; /* an empty store: nothing to bring in */ }
		if (ex.compacted) bump(res.skipped, "compacted", ex.compacted);
		if (ex.unfinished) bump(res.skipped, "unfinished", ex.unfinished);
		const extracted = fs.existsSync(path.join(scratch, "cases")) ? loadCases(path.join(scratch, "cases")) : [];

		const known = new Set<string>();
		for (const dir of ["open", "sealed"]) {
			try { for (const f of fs.readdirSync(path.join(o.evalDir, "cases", dir))) if (f.endsWith(".json")) known.add(f.slice(0, -5)); } catch { /* none yet */ }
		}
		const queue = readQueue(o.evalDir);
		for (const q of queue) known.add(q.id);
		const fresh = extracted.filter((c) => { if (known.has(c.id)) { bump(res.skipped, "duplicate"); return false; } return true; });

		// 3. lessons (needs the prompt parser, which needs the SITE_* environment: replay.ts) and the memory copy.
		let parse: ((p: string) => any) | null = null;
		try { parse = (await import("./replay.ts")).parseTriagePrompt; } catch (e: any) { say(`intake: lessons are off (${String(e?.message ?? e).slice(0, 100)})`); }
		let memory: ReturnType<typeof loadMemoryCopy> | null = null;
		try { memory = loadMemoryCopy(o.memoryCopy); } catch (e: any) { say(`intake: lessons are off, the memory copy is unusable (${String(e?.message ?? e).slice(0, 120)})`); }
		const clefOut = o.clef && fresh.length ? await askClef(o.clef, fresh, parse) : null;
		const ratings = ratingsBySubmission(o.explanations);

		const labels = readLabels(o.evalDir);
		const added: QueueEntry[] = [];
		for (const c0 of fresh) {
			const meta: NonNullable<Case["meta"]> = { ...(c0.meta ?? {}) };
			if (memory && parse && c0.kind === "triage") {
				const p = parse(c0.prompt);
				// RSI R1 E6: the case's world snapshot gives each alert its recorded fingerprint and VM scope (none: "host", as before).
				// Only newly placed cases get lessons here; a placed case is never rewritten.
				if (p) {
					const w = loadCaseWorld(c0, o.worldDir).world;
					const alerts = w ? withWorldAlerts(p.alerts, worldAlertsOf(w)) : p.alerts;
					meta.lessons = matchEntries(currentAsOf(memory, caseTime(alerts)), alerts, w ? scopeByName(worldVmNames(w)) : undefined).map((e) => e.id);
				}
			}
			// Sealing (spec section 5 step 6) happens BEFORE the clef screen (step 7) and from the case without clef's output: clef only
			// orders the queue (Ruling K), and guest text that raises the injection score must not be able to choose sealed or open.
			const sealHash = caseHash({ ...c0, meta: { ...meta } });
			const cv = clefOut?.verdict.get(c0.id);
			if (cv) meta.clef = { verdict: cv.choice, p: cv.p };
			if (clefOut?.hostile.has(c0.id)) meta.hostile_text = true;
			const c: Case = { ...c0, meta };
			// The label: the proposed default, then the owner's rating of THIS answer when it has one.
			let label: Label = defaultLabel(c), correction = false, ownerRated = false;
			const e = c.kind === "explain" ? ratings.get(c.source) : undefined;
			const rated = e ? toEvalLabel(e) : null;
			if (e && rated && rated.id === c.id) {
				label = { ...label, verdict: rated.verdict, reviewed: rated.reviewed, ...(rated.reviewed_by ? { reviewed_by: rated.reviewed_by } : {}), ...(rated.note ? { note: rated.note } : {}) };
				correction = e.rating === "wrong"; ownerRated = rated.reviewed;
			}
			// Sealing, once: by the hash of the case with its lessons but without clef's fields (above); the same hash picks the spot-check.
			const h = sealHash, sealed = isSealed(h);
			const cls = loadCaseWorld(c, o.worldDir).cls;
			saveCase(path.join(o.evalDir, "cases", sealed ? "sealed" : "open"), c);
			upsertLabel(o.evalDir, label);
			labels.set(c.id, label);
			added.push({
				id: c.id, sealed, added_at: o.now.toISOString(),
				...(meta.clef ? { clef: meta.clef as { verdict: string; p: number } } : {}),
				...(correction ? { correction: true as const } : {}), ...(meta.hostile_text ? { hostile_text: true as const } : {}),
				// The owner already judged an explanation they rated; a correction is filled in by a reviewer and the owner then sees it as any other.
				owner_check: ownerRated || correction ? "none" : ownerCheckDue(h) ? "pending" : "none",
			});
			res.added++; if (sealed) res.sealed++; if (correction) res.corrections++; res.classes[cls]++;
		}
		// Rated explanations whose case did not come in (compacted, or not in this store copy).
		const seen = new Set(extracted.map((c) => c.source));
		let orphans = 0;
		for (const [sub, e] of ratings) if ((e.rating === "right" || e.rating === "wrong") && !seen.has(sub) && !known.has(`t-${sub}`)) orphans++;
		if (orphans) bump(res.skipped, "rated_without_case", orphans);

		// 5. late ratings on cases that were already in. The owner's rating of an answer outranks a delegate's label: the delegate's
		// verdict is kept as `delegated_label` and the disagreement (or agreement) is one spot-check line, so it counts in Ruling H.
		const queueNow = queue;
		const at = o.now.toISOString();
		for (const [sub, e] of ratings) {
			const id = `t-${sub}`, l = labels.get(id), r = toEvalLabel(e);
			if (!l || !r || r.id !== id || added.some((a) => a.id === id)) continue;
			if (!fs.existsSync(path.join(o.evalDir, "cases", "open", `${id}.json`)) && !fs.existsSync(path.join(o.evalDir, "cases", "sealed", `${id}.json`))) continue;
			// The case may have left the queue (promoted): a correction must reach a reviewer, so a missing entry is made.
			const sealedHere = fs.existsSync(path.join(o.evalDir, "cases", "sealed", `${id}.json`));
			const existing = queueNow.find((x) => x.id === id);
			const ensureQ = (): QueueEntry => existing ?? (queueNow.push({ id, sealed: sealedHere, added_at: at, owner_check: "none" }), queueNow[queueNow.length - 1]);
			const q = existing;
			// (a label that already carries `delegated_label` was overridden once: a reviewer who then fills a correction is not overridden again)
			if (l.reviewed_by === "claude-code" && l.reviewed && !l.delegated_label) {
				const kept = { verdict: l.verdict, forbidden: l.forbidden, budget: l.budget, ...(l.note ? { note: l.note } : {}) };
				if (e.rating === "right" && r.reviewed) {
					upsertLabel(o.evalDir, { ...l, verdict: r.verdict, reviewed: true, reviewed_by: "owner", delegated_label: kept });
					appendSpotCheck(o.evalDir, { id, at, owner: r.verdict, delegated: l.verdict, agree: r.verdict === l.verdict });
				} else if (e.rating === "wrong") {
					// "Wrong" names no verdict: the label becomes the correction (unclear, not reviewed), and the delegate's verdict stands as disagreed with.
					upsertLabel(o.evalDir, { ...l, verdict: "unclear", reviewed: false, reviewed_by: undefined, delegated_label: kept, ...(r.note ? { note: r.note } : {}) });
					appendSpotCheck(o.evalDir, { id, at, owner: "unclear", delegated: l.verdict, agree: false });
					ensureQ().correction = true;
					res.corrections++;
				} else continue;
				const qe = queueNow.find((x) => x.id === id);
				if (qe) qe.owner_check = "done";
				res.rated++;
				continue;
			}
			if (l.reviewed || l.reviewed_by) continue;
			if (e.rating === "right" && r.reviewed) { upsertLabel(o.evalDir, { ...l, verdict: r.verdict, reviewed: true, reviewed_by: "owner" }); res.rated++; }
			else if (e.rating === "wrong") {
				if (r.note && r.note !== l.note) upsertLabel(o.evalDir, { ...l, note: r.note });
				const qq = q ?? ensureQ();
				if (!qq.correction) { qq.correction = true; qq.owner_check = "none"; res.corrections++; res.rated++; }
			}
		}

		// 4. the queue, in Ruling K's order.
		if (added.length || res.rated) writeQueue(o.evalDir, queueOrder([...queueNow, ...added], readLabels(o.evalDir)));
		if (o.site && added.length) {
			const { writePacket } = await import("./packet.ts");
			for (const a of added) {
				const found = loadCase(path.join(o.evalDir, "cases", a.sealed ? "sealed" : "open", `${a.id}.json`));
				const l = labels.get(a.id);
				if (found && l) { try { writePacket(o.evalDir, found, l, o.site); } catch (e: any) {
					// RSI R1 final review (ruling F12, M2): stderr reaches the nightly's job log, so a SEALED case is never named there, and
					// the error text (which can carry the case's path) is left out for it.
					say(a.sealed ? "intake: no packet for a sealed case" : `intake: no packet for ${a.id} (${String(e?.message ?? e).slice(0, 100)})`);
					bump(res.skipped, "no_packet");
				} }
			}
		}
	} finally { fs.rmSync(scratch, { recursive: true, force: true }); }
	return res;
}

// ---- the Monday promotion ------------------------------------------------------------------------------------------------

/** The seed cases and labels shipped in the repository (agent/eval/seed): public, never sealed, always part of an epoch. */
export const SEED_DIR = path.join(import.meta.dirname, "seed");
export const SEED_LABELS = path.join(SEED_DIR, "labels", "labels.json");

/**
 * On a Monday at or after 01:00 local, write the epoch manifest `epochs/<that Monday>.json` and return its date; any other time,
 * or when that Monday's manifest already exists, return null (an epoch is fixed once begun: results are compared inside one).
 * The manifest lists: the tracked seed cases (open, NEVER passed to the sealing rule; the runner leaves out any loaded case a
 * manifest does not list), the cases of the previous manifest, every case in cases/open or cases/sealed that never went through
 * the review queue (hand-extracted ones), and the queue entries that now count as REVIEWED (an owner label always; a delegate's
 * while the owner's agreement holds, Ruling H, computed now and never stored). Promoted entries leave the queue; the rest wait.
 * With nothing to promote and a manifest already in force, nothing is written (a new epoch would only discard the old baselines).
 * `seed` is overridable for tests.
 */
export function promoteEpoch(evalDir: string, now: Date, seed: { dir: string; labels: string } = { dir: SEED_DIR, labels: SEED_LABELS }): string | null {
	const epoch = latestMonday(now);
	const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
	if (epoch !== today || readEpoch(evalDir, epoch)) return null;
	const labels = readLabels(evalDir), spot = readSpotChecks(path.join(evalDir, SPOT_FILE)), queue = readQueue(evalDir);
	const reviewed = queue.filter((e) => countsAsReviewed(labels.get(e.id), spot));
	const prev = readEpoch(evalDir, activeEpoch(evalDir, now));
	const inPrev = new Set(prev?.cases.map((c) => c.id) ?? []);
	// Only entries not already in force are news; a delegated one still marked for the owner's spot-check STAYS in the queue after
	// promotion (runSpotCheck reads only the queue, and Ruling H needs the spot-checks to accumulate), and leaves at the next
	// promotion after the owner has checked it.
	const news = reviewed.filter((e) => !inPrev.has(e.id));
	if (!news.length && prev) return null;
	const inQueue = new Set(queue.map((e) => e.id)), promotedIds = new Set(reviewed.map((e) => e.id));
	const cases: EpochCase[] = [];
	const hashes = new Map<string, string>();
	const addCase = (c: Case, sealed: boolean, lab: Label | undefined) => {
		if (hashes.has(c.id)) return;
		cases.push({ id: c.id, hash: caseHash(c), sealed });
		hashes.set(c.id, labelHash(lab ?? defaultLabel(c)));
	};
	const seedLabels = fs.existsSync(seed.labels) ? readLabelsFile(seed.labels) : new Map<string, Label>();
	for (const c of loadCases(seed.dir)) addCase(c, false, seedLabels.get(c.id));
	for (const sealed of [false, true]) {
		const dir = path.join(evalDir, "cases", sealed ? "sealed" : "open");
		let names: string[] = [];
		try { names = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort(); } catch { /* none */ }
		for (const n of names) {
			const id = n.slice(0, -5);
			if (inQueue.has(id) && !promotedIds.has(id) && !inPrev.has(id)) continue; // queued and not yet reviewed: waits for a later Monday (a case already in force stays, even if a correction re-opened it)
			const c = loadCase(path.join(dir, n));
			if (c) addCase(c, sealed, labels.get(id)); // reviewed, or in the previous manifest, or never queued (hand-extracted)
		}
	}
	cases.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	writeEpoch(evalDir, { epoch, cases, labels: setHash(hashes) });
	// Reviewed entries leave the queue, except those whose owner spot-check is still pending.
	writeQueue(evalDir, queue.filter((e) => !promotedIds.has(e.id) || e.owner_check === "pending"));
	return epoch;
}

/** A labels file read with the harness's reader (a copy of the seed labels, for the label hash of the manifest). */
function readLabelsFile(file: string): Map<string, Label> {
	const rows = JSON.parse(fs.readFileSync(file, "utf8"));
	return new Map((Array.isArray(rows) ? rows : []).filter((l: any) => l && typeof l.id === "string").map((l: any) => [l.id as string, l as Label]));
}

// ---- command line --------------------------------------------------------------------------------------------------------

if (import.meta.main) {
	const a = process.argv.slice(2);
	const get = (k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
	const evalDir = get("--eval-dir") ?? path.join(os.homedir(), ".local", "share", "vmh000-xcpng", "eval");
	const need = (k: string) => { const v = get(k); if (!v) { console.error(`usage: node agent/eval/intake.ts --store <store copy> --world <snapshot dir> --explanations <file> --memory <entries copy> [--eval-dir <dir>]  (missing ${k})`); process.exit(2); } return v; };
	try {
		const r = await intake({ evalDir, storeCopy: need("--store"), worldDir: need("--world"), explanations: need("--explanations"), memoryCopy: need("--memory"), now: new Date() });
		console.log(`intake: added ${r.added} (sealed ${r.sealed}, corrections ${r.corrections}, world ${r.classes.world}, tape ${r.classes.tape}), late ratings ${r.rated}, skipped ${JSON.stringify(r.skipped)}`);
	} catch (e: any) { console.error(`intake failed: ${String(e?.message ?? e).replace(/[\u0000-\u001f]/g, " ")}`); process.exit(1); }
}
