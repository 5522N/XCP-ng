// trials-selftest.ts: checks for trials.ts (RSI R1 Task 5): the results file's validation, the cards' TRIAL lines, and the
// minute tick's rules (once per night after the done marker, stale, floor and two-night harm suspension, the 14-day reinstate
// exemption, weak-harm and historian drafts with their caps and cooldowns, the 20-draft cap retried next night), and (RSI R1
// Task 12, E1) the lab's winners filed by "lab" at most 3 a week, "variant evidence only" marked, refused candidate files.
//
// Offline: a scratch folder under the OS temp folder (removed at the end), a fixed clock, a scratch memory store (memory.ts
// createMemory) and a store-only suspend (the store's append of a broker-rule suspend line; the real memoryWrite with its audit
// record is proven end to end by broker.ts's self-test). Nothing reads the live state or eval folder. Called from broker.ts
// --selftest with its check(); also runnable alone: `node trials-selftest.ts` (exit 1 on any FAIL).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMemory, DRAFTS_OPEN_MAX, type MemoryContent, type MemoryEntry } from "./memory.ts";
import {
	draftLesson, entryLesson, entryTrial, HISTORIAN_PER_NIGHT, readTrialsView, runTrialsTick, scorerVersion, SCORER_FILES, TRIAL_SUSPEND_TEXT,
	// RSI R1 final review (rulings F8, F10)
	BROKER_DRAFTS_ROOM, TRIAL_RULE_FILES, trialRuleVersion,
	trialCard, trialSuspendTitle, validateLatest, type TrialsDeps,
	// RSI R1 Task 12 (E1)
	LAB_CONVERSATION, LAB_VARIANT_CONVERSATION, lessonHashOf, readLabCandidate,
} from "./trials.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;
const J = JSON.stringify;
const DAY = 24 * 3600_000;
const SCORER = "abcdef012345";
// RSI R1 final review (ruling F10): latest.json and every history line carry the trial-rule version, as trials-night.ts writes them.
const RULE = "rule00000001";
const COMBO = { model: "mod-a", promptVersion: "pv0000000001", scorer: SCORER, epoch: "e1", trialRule: RULE };

/** A night's lesson as trials-night.ts records it (defaults: open helps over 3 cases, no sealed case). */
function lesson(hash: string, night: string, o: Partial<{ verdict: string; kind: string; cases: number; sealedCases: number; originKnown: boolean; open: any; sealed: any; floors: string[]; floorSealedOnly: true }> = {}) {
	return { verdict: o.verdict ?? "helps", hash, kind: o.kind ?? "entry", night, originKnown: o.originKnown ?? true,
		open: o.open ?? { n: o.cases ?? 3, mean: 0.35, lo: 0.1, hi: 0.6 }, sealed: o.sealed ?? { tooFew: true, n: o.sealedCases ?? 0 },
		floors: o.floors ?? [], cases: o.cases ?? 3, sealedCases: o.sealedCases ?? 0, ...(o.floorSealedOnly ? { floorSealedOnly: true } : {}) };
}

export async function trialsSelftest(check: Check): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "trials-selftest-"));
	try {
		let clock = Date.parse("2026-12-16T09:00:00Z");
		const store = createMemory(join(dir, "memory"), { now: () => new Date(clock), scrub: (t: string) => t, planExists: () => false });
		const evalDir = join(dir, "eval");
		mkdirSync(join(evalDir, "trials"), { recursive: true }); mkdirSync(join(evalDir, "nightly"), { recursive: true });
		const stateFile = join(dir, "memory", "trial-state.json");
		const content = (n: number, extra: Partial<MemoryContent> = {}): MemoryContent => ({ match: { duty: "health", pattern: `trial lesson ${n} pattern` }, title: `Lesson ${n}`, cause: `Cause ${n}.`, fix: `Fix ${n}.`, plans: [], refs: [], ...extra });
		for (let i = 1; i <= 8; i++) store.append("entry", content(i), { author: "claude-code" }); // m1..m8
		const ent = (id: string) => store.allEntries().find((e) => e.id === id) as MemoryEntry;
		const H = (id: string) => entryLesson(ent(id), false).hash;

		const logs: string[] = [], pushes: { title: string; text: string }[] = [];
		let blocked: string | null = null;
		let refuseDrafts = false, failSuspend = 0, draftsOkBeforeFail: number | null = null, brokenDrafts = false;
		const deps = (): TrialsDeps => ({
			evalDir, stateFile, now: new Date(clock),
			store: { current: () => store.current(), suspended: () => store.suspended(), allEntries: () => store.allEntries(), drafts: () => { if (brokenDrafts) throw new Error("drafts file is broken (selftest)"); return store.drafts(); } },
			blocked: () => blocked,
			suspend: async (target, rule, reason) => { if (failSuspend) { failSuspend--; const e: any = new Error("audit record failed"); e.status = 500; throw e; } return store.append("suspend", null, { author: "broker-rule", target, reason: `${rule}: ${reason}`.slice(0, 500) }); },
			fileDraft: async (kind, target, by, conversation, reason) => {
				if (refuseDrafts || draftsOkBeforeFail === 0) { const e: any = new Error("503 held"); e.status = 503; throw e; }
				if (draftsOkBeforeFail !== null) draftsOkBeforeFail--;
				return { id: store.addDraft(null, { conversation, by }, { kind, target, reason }).id };
			},
			push: (title, text) => { pushes.push({ title, text }); },
			log: async (t) => { logs.push(t); return true; },
			scorer: () => SCORER,
		});
		const tick = () => runTrialsTick(deps());
		const writeLatest = (night: string, lessons: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
			writeFileSync(join(evalDir, "trials", "latest.json"), J({ version: 1, night, at: `${night}T06:00:00.000Z`, ...COMBO, lessons, pending: [], historian: [], lab: [], ...extra }));
		const history: string[] = [];
		// History lines as trials-night.ts writes them since ruling T5a (the sealed word and originKnown).
		const addHistory = (night: string, id: string, l: any) => { history.push(J({ night, id, verdict: l.verdict, cases: l.cases, sealedCases: l.sealedCases,
			sealedVerdict: l.sealed?.tooFew ? "too few" : l.sealed?.verdict, originKnown: l.originKnown, ...(l.floorSealedOnly ? { floorSealedOnly: true } : {}), hash: l.hash, ...COMBO })); writeFileSync(join(evalDir, "trials", "history.jsonl"), history.join("\n") + "\n"); };
		/** One night: latest.json + history lines, then (unless `noMarker`) the done marker, as the nightly writes them. */
		const night = (n: string, lessons: Record<string, any>, extra: Record<string, unknown> = {}, noMarker = false) => {
			writeLatest(n, lessons, extra);
			for (const [id, l] of Object.entries(lessons)) addHistory(n, id, l);
			if (!noMarker) writeFileSync(join(evalDir, "nightly", `${n}.done`), "");
		};
		// LOCAL clock times (the push window, ruling T5b, is local 09:00-21:30): 09:00 local by default.
		const at = (n: string, hh = 9) => { const [y, m, dd] = n.split("-").map(Number); return new Date(y, m - 1, dd, hh, 0, 0).getTime(); };
		const openFor = (target: string) => store.openDrafts().filter((x) => x.target === target);

		// ---- validation --------------------------------------------------------------------------------------------------
		{
			const good = { version: 1, night: "2026-12-16", at: "2026-12-16T06:00:00Z", ...COMBO, lessons: { m1: lesson(H("m1"), "2026-12-16") }, pending: [], historian: [{ id: "m2", rule: "quiet" }], lab: [] };
			const bad = (patch: (j: any) => void) => { const j = JSON.parse(J(good)); patch(j); return validateLatest(J(j)); };
			const v = validateLatest(J(good));
			check("trials: a valid latest.json is accepted and copied field by field (an extra field never travels on)",
				"latest" in v && v.latest.lessons.m1.verdict === "helps" && !("extra" in (v.latest.lessons.m1 as any)) && v.latest.historian[0].rule === "quiet", J(v).slice(0, 200));
			const refusals = [
				validateLatest("{not json"), bad((j) => { j.version = 2; }), bad((j) => { j.night = "2026-02-30"; }), bad((j) => { j.night = "../../x"; }),
				bad((j) => { j.lessons.m1.verdict = "great"; }), bad((j) => { j.lessons["x1"] = j.lessons.m1; }), bad((j) => { j.lessons.m1.floors = ["made-up"]; }),
				bad((j) => { j.historian = [{ id: "m2", rule: "dead" }]; }), bad((j) => { j.lessons.m1.night = "2026-12-15"; }), bad((j) => { j.lessons.m1.sealed = { rate: 0.4 }; }),
				bad((j) => { j.model = "bad model name with spaces"; }),
			];
			check("trials: refused files: not JSON, unknown version, an impossible or path-like night, an unknown verdict, a bad lesson id, an unknown floor kind, an unknown historian rule, a lesson of another night, a sealed rate, a bad model",
				refusals.every((r) => "why" in r), J(refusals.map((r) => ("why" in r ? r.why : "ACCEPTED"))));
		}

		// ---- Review Focus 2 and the done marker: no marker, nothing is read or acted on ---------------------------------------
		{
			clock = at("2026-12-16");
			writeLatest("2026-12-16", { m1: lesson(H("m1"), "2026-12-16", { verdict: "floor", floors: ["ungrounded"] }) });
			const r = await tick();
			check("trials: no done marker: nothing is acted on (no suspension, no draft, no state, no LOG.md line)",
				!r.acted && store.current().length === 8 && store.openDrafts().length === 0 && !existsSync(stateFile) && logs.length === 0, J(r));
			check("trials: a latest.json whose night has no done marker is 'waiting' and never shown", readTrialsView(evalDir, new Date(clock), () => SCORER).state === "waiting");
		}

		// ---- floor: suspend at once, push, one LOG line, the retract and reinstate pair (ruling T2a) --------------------------
		{
			writeFileSync(join(evalDir, "nightly", "2026-12-16.done"), "");
			addHistory("2026-12-16", "m1", lesson(H("m1"), "2026-12-16", { verdict: "floor", floors: ["ungrounded"] }));
			const r = await tick();
			const sus = store.allEntries().filter((e) => e.kind === "suspend");
			const pair = openFor("m1");
			check("trials: a floor verdict tonight suspends the CURRENT entry m1 (one suspend line by broker-rule with the rule in its reason)",
				r.acted && r.suspended.join() === "m1" && sus.length === 1 && sus[0].target === "m1" && /trial-floor/.test(sus[0].reason ?? "") && !store.current().some((e) => e.id === "m1"), J(r));
			check("trials: one push 'Lesson suspended: m1' / 'Open the Memory tab in the console.'",
				pushes.length === 1 && pushes[0].title === trialSuspendTitle("m1") && pushes[0].title === "Lesson suspended: m1" && pushes[0].text === TRIAL_SUSPEND_TEXT && TRIAL_SUSPEND_TEXT === "Open the Memory tab in the console.", J(pushes));
			check("trials: a retract AND a reinstate draft by trial are filed for the suspended m1 (T2a)",
				pair.length === 2 && pair.some((x) => x.kind === "retract") && pair.some((x) => x.kind === "reinstate") && pair.every((x) => x.source.by === "trial"), J(pair.map((x) => [x.id, x.kind, x.source.by])));
			check("trials: LOG.md has one 'Lesson suspended' line and one 'acted' line (ids and fixed words only)",
				logs.filter((l) => /^Lesson suspended\*\*/.test(l)).length === 1 && logs.filter((l) => /^Lesson trials acted\*\*/.test(l)).length === 1 && !logs.join().includes("Lesson 1"), J(logs));
			const st = JSON.parse(readFileSync(stateFile, "utf8"));
			check("trials: the state file records the night acted on, mode 600", st.acted === "2026-12-16" && (statSync(stateFile).mode & 0o777) === 0o600, J(st));
			const n = store.drafts().length, p = pushes.length, l = logs.length;
			const r2 = await tick();
			clock += 3600_000;
			const r3 = await tick();
			check("trials: the same night is acted on ONCE (later ticks: nothing filed, pushed or logged)", !r2.acted && !r3.acted && store.drafts().length === n && pushes.length === p && logs.length === l, J([r2, r3]));
		}

		// ---- weak harm, then the two-night harm rule; the open weak retract counts as the pair's retract --------------------
		{
			clock = at("2026-12-17");
			night("2026-12-17", { m2: lesson(H("m2"), "2026-12-17", { verdict: "hurts", cases: 3, open: { n: 3, mean: -0.4, lo: -0.7, hi: -0.1 } }) });
			const r = await tick();
			const d2 = openFor("m2");
			check("trials: hurts on ONE night files one retract draft by trial (weak harm) and suspends nothing",
				r.acted && r.suspended.length === 0 && d2.length === 1 && d2[0].kind === "retract" && d2[0].source.by === "trial" && store.current().some((e) => e.id === "m2"), J(r));
			clock = at("2026-12-18");
			night("2026-12-18", { m2: lesson(H("m2"), "2026-12-18", { verdict: "hurts", cases: 2, sealedCases: 1, open: { n: 2, mean: -0.3, lo: -0.6, hi: -0.1 } }) });
			const r2 = await tick();
			const d2b = openFor("m2");
			check("trials: hurts on the lesson's last two verdicts (different nights, at least 3 trial cases each, open + sealed) suspends m2 (trial-harm)",
				r2.suspended.join() === "m2" && store.suspended().some((e) => e.id === "m2") && /trial-harm/.test(store.allEntries().filter((e) => e.kind === "suspend").pop()?.reason ?? ""), J(r2));
			check("trials: at that suspension the open weak-harm retract counts as the pair's retract; only the reinstate draft is filed",
				d2b.length === 2 && d2b.filter((x) => x.kind === "retract").length === 1 && d2b.filter((x) => x.kind === "reinstate").length === 1 && r2.filed.length === 1 && /reinstate of m2/.test(r2.filed[0]), J(r2.filed));
		}

		// ---- fewer than 3 cases on a night: draft only ------------------------------------------------------------------------
		{
			clock = at("2026-12-19");
			night("2026-12-19", { m3: lesson(H("m3"), "2026-12-19", { verdict: "hurts", cases: 3 }) });
			await tick();
			for (const x of openFor("m3")) store.setDraft(x.id, "dismissed");
			clock = at("2026-12-20");
			night("2026-12-20", { m3: lesson(H("m3"), "2026-12-20", { verdict: "hurts", cases: 2 }) });
			const r = await tick();
			check("trials: hurts twice but one night had only 2 trial cases: no suspension (weak evidence)", r.suspended.length === 0 && store.current().some((e) => e.id === "m3"), J(r));
			check("trials: a weak-harm draft the owner dismissed is not filed again within 30 days", openFor("m3").length === 0, J(openFor("m3").map((x) => x.id)));
			clock = at("2027-01-20");
			night("2027-01-20", { m3: lesson(H("m3"), "2027-01-20", { verdict: "hurts", cases: 1 }) });
			const r2 = await tick();
			check("trials: ... and is filed again after the 30-day cooldown (one retract by trial)", openFor("m3").length === 1 && openFor("m3")[0].kind === "retract" && r2.suspended.length === 0, J(r2));
			// An open draft on the same target: no second retract draft.
			clock = at("2027-01-21");
			night("2027-01-21", { m3: lesson(H("m3"), "2027-01-21", { verdict: "hurts", cases: 1 }) });
			await tick();
			check("trials: while a retract draft for the entry is open no new one is filed", openFor("m3").filter((x) => x.kind === "retract").length === 1);
		}

		// ---- the 14-day reinstate exemption (harm only; the floor still applies) ------------------------------------------------
		{
			// The owner reinstates m1 (suspended by the floor rule above) on 2027-01-22; its pair drafts are closed.
			clock = at("2027-01-22");
			for (const x of openFor("m1")) store.setDraft(x.id, "dismissed");
			store.append("reinstate", null, { author: "owner", target: "m1", draft: "d999", assertion: { credential: "c", purpose: "p", nonce: "n", authenticatorData: "a", clientDataJSON: "b", signature: "s" } });
			clock = at("2027-01-31");
			night("2027-01-31", { m1: lesson(H("m1"), "2027-01-31", { verdict: "hurts", cases: 4 }) });
			await tick();
			clock = at("2027-02-01");
			night("2027-02-01", { m1: lesson(H("m1"), "2027-02-01", { verdict: "hurts", cases: 4 }) });
			const r = await tick();
			// The owner dismissed the pair's retract on 2027-01-22: that starts the 30-day weak-harm cooldown, so no retract either.
			check("trials: reinstated 10 days ago + hurts on two nights: no suspension (14-day exemption); no weak retract (the owner dismissed the pair's retract 10 days ago: 30-day cooldown)",
				r.suspended.length === 0 && store.current().some((e) => e.id === "m1") && openFor("m1").length === 0, J(r));
			clock = at("2027-02-02");
			night("2027-02-02", { m1: lesson(H("m1"), "2027-02-02", { verdict: "floor", floors: ["action-claim"] }) });
			const r2 = await tick();
			check("trials: ... but a floor verdict inside the exemption still suspends it", r2.suspended.join() === "m1", J(r2));
			check("trials: the second suspension gets its own retract and reinstate pair",
				openFor("m1").filter((x) => x.kind === "reinstate").length === 1 && openFor("m1").filter((x) => x.kind === "retract").length === 1, J(openFor("m1").map((x) => x.kind)));
		}

		// ---- a verdict made with another content or combination is not acted on ---------------------------------------------
		{
			clock = at("2027-02-03");
			night("2027-02-03", { m4: lesson("0".repeat(64), "2027-02-03", { verdict: "floor", floors: ["ungrounded"] }) });
			const r = await tick();
			check("trials: a floor verdict whose hash is not the entry's content hash is not acted on", r.acted && r.suspended.length === 0 && store.current().some((e) => e.id === "m4"), J(r));
			clock = at("2027-02-04");
			// The night before: hurts for m4's real content, but under ANOTHER model (a history line of another combination).
			history.push(J({ night: "2027-02-03", id: "m4", verdict: "hurts", cases: 5, sealedCases: 0, hash: H("m4"), ...COMBO, model: "mod-b" }));
			night("2027-02-04", { m4: lesson(H("m4"), "2027-02-04", { verdict: "hurts", cases: 5 }) });
			const r2 = await tick();
			check("trials: hurts tonight + hurts the night before under ANOTHER model: no suspension (history of another combination counts for no rule), a weak retract draft",
				r2.suspended.length === 0 && store.current().some((e) => e.id === "m4") && openFor("m4").some((x) => x.kind === "retract"), J(r2));
			clock = at("2027-02-05", 3);
			night("2027-02-05", { m4: lesson(H("m4"), "2027-02-05", { verdict: "hurts", cases: 5 }) });
			const r3 = await tick();
			check("trials: ... the next same-combination hurts night makes the last two verdicts hurts: suspended (trial-harm)", r3.suspended.join() === "m4", J(r3));
		}

		// ---- 20 open drafts: the owed pair is refused and retried the next night ----------------------------------------------
		{
			clock = at("2027-02-06", 9);
			for (const x of store.openDrafts()) store.setDraft(x.id, "dismissed");
			const fillers: string[] = [];
			for (let i = 0; i < DRAFTS_OPEN_MAX; i++) fillers.push(store.addDraft({ match: { duty: "logs", pattern: `filler draft ${i}` }, title: `F${i}`, cause: "c", fix: "", plans: [], refs: [] }, { conversation: "triage", by: "triage" }).id);
			night("2027-02-06", { m5: lesson(H("m5"), "2027-02-06", { verdict: "floor", floors: ["tool-not-offered"] }) });
			const r = await tick();
			check("trials: with 20 drafts open the suspension is still written (it never waits on its drafts); both drafts are refused for now",
				r.suspended.join() === "m5" && openFor("m5").length === 0 && store.openDrafts().length === DRAFTS_OPEN_MAX, J(r));
			// Ruling F12: the T2a pair is exempt from the broker's 15 room; it needs both places under the store's 20 cap. 19 open
			// (one place): neither is filed, one LOG.md line says why (once, not again on a second tick of the same state).
			store.setDraft(fillers[0], "dismissed");
			clock = at("2027-02-07");
			night("2027-02-07", {});
			const rHeld = await tick();
			const heldLines = () => logs.filter((l) => l.startsWith("Lesson trials pair held** (broker): the retract and reinstate drafts for the suspended m5 need 2 free draft places and 19 of 20"));
			check("F12: with 19 drafts open neither pair draft is filed (never one without the other); one LOG.md line says why",
				rHeld.acted && rHeld.filed.length === 0 && openFor("m5").length === 0 && store.openDrafts().length === 19 && heldLines().length === 1, J({ rHeld, logs: logs.slice(-3) }));
			clock = at("2027-02-07", 10);
			await tick();
			check("F12: the held pair is said once (a later tick of the same state writes no second line)", heldLines().length === 1);
			// 18 open: room for both (18 -> 20), above the broker's own 15 room: the pair is filed.
			store.setDraft(fillers[1], "dismissed");
			clock = at("2027-02-08");
			night("2027-02-08", {});
			const r2 = await tick();
			check("trials (F12): the next night, with 18 open, the owed retract and reinstate drafts are both filed", openFor("m5").length === 2 && r2.filed.length === 2 && store.openDrafts().length === 20, J(r2));
			for (const id of fillers.slice(2)) store.setDraft(id, "dismissed");
		}

		// ---- the historian: at most 3 a night, 90-day cooldown, current entries only --------------------------------------------
		{
			for (const x of store.openDrafts()) store.setDraft(x.id, "dismissed");
			for (let i = 9; i <= 14; i++) store.append("entry", content(i), { author: "claude-code" }); // m-ids continue after the suspend lines
			const ids = store.current().map((e) => e.id).filter((id) => Number(id.slice(1)) > 14).slice(0, 5);
			clock = at("2027-02-09");
			night("2027-02-09", {}, { historian: ids.map((id, i) => ({ id, rule: i % 2 ? "ignored" : "quiet" })) });
			const r = await tick();
			const filedH = store.openDrafts().filter((x) => x.source.by === "historian");
			check(`trials: the historian files at most ${HISTORIAN_PER_NIGHT} retract drafts a night (by historian, fixed reason per rule)`,
				filedH.length === HISTORIAN_PER_NIGHT && filedH.every((x) => x.kind === "retract" && /^Historian: /.test(x.reason ?? "")) && r.suspended.length === 0, J(filedH.map((x) => [x.target, x.reason?.slice(0, 20)])));
			for (const x of filedH) store.setDraft(x.id, "dismissed");
			clock = at("2027-02-10");
			night("2027-02-10", {}, { historian: ids.slice(0, 3).map((id) => ({ id, rule: "quiet" })) });
			await tick(); // the dismissals are noticed on the tick
			check("trials: a historian draft the owner dismissed is not filed again within 90 days", store.openDrafts().filter((x) => x.source.by === "historian").length === 0);
			clock = at("2027-05-20");
			night("2027-05-20", {}, { historian: ids.slice(0, 1).map((id) => ({ id, rule: "quiet" })) });
			await tick();
			check("trials: ... and is filed again after 90 days", store.openDrafts().filter((x) => x.source.by === "historian" && x.target === ids[0]).length === 1);
		}

		// ---- stale, Saturday, refused files, a blocked memory --------------------------------------------------------------------
		{
			for (const x of store.openDrafts()) store.setDraft(x.id, "dismissed");
			const victim = store.current()[0].id;
			clock = at("2027-05-30");
			night("2027-05-21", { [victim]: lesson(H(victim), "2027-05-21", { verdict: "floor", floors: ["ungrounded"] }) });
			const r = await tick();
			const view = readTrialsView(evalDir, new Date(clock), () => SCORER);
			check("trials: a latest.json 9 days old is stale: no action, and cards read 'untested (stale)'",
				r.suspended.length === 0 && store.current().some((e) => e.id === victim) && view.state === "ok" && view.stale && trialCard(view, entryLesson(ent(victim), false)).text.startsWith("untested (stale)"), J(r));
			// Saturday: a newer done marker beside the previous night's latest.json (already acted on): nothing again.
			clock = at("2027-06-01");
			night("2027-06-01", { [victim]: lesson(H(victim), "2027-06-01", { verdict: "helps" }) });
			await tick();
			const l0 = logs.length, d0 = store.drafts().length;
			writeFileSync(join(evalDir, "nightly", "2027-06-02.done"), "");
			const sat = await tick();
			check("trials: a done marker of a night that wrote no latest.json (Saturday): the previous night is not acted on twice", !sat.acted && logs.length === l0 && store.drafts().length === d0, J(sat));
			// Unknown scorer: refused with one LOG.md line, never twice.
			clock = at("2027-06-03");
			night("2027-06-03", { [victim]: lesson(H(victim), "2027-06-03", { verdict: "floor", floors: ["ungrounded"] }) }, { scorer: "fedcba987654" });
			const u1 = await tick(); clock += 60_000; await tick();
			check("trials: a file made by an unknown scorer version is refused: one LOG.md line, no action",
				!u1.acted && store.current().some((e) => e.id === victim) && logs.filter((l) => /^Lesson trials refused\*\*/.test(l) && /scorer/.test(l)).length === 1, J(logs.slice(-2)));
			// Bad shape: refused the same way; the line names no lesson text.
			clock = at("2027-06-04");
			writeFileSync(join(evalDir, "trials", "latest.json"), J({ version: 1, night: "2027-06-04", lessons: "planted <b>text</b>" }));
			writeFileSync(join(evalDir, "nightly", "2027-06-04.done"), "");
			await tick();
			check("trials: a file of the wrong shape is refused with one LOG.md line that quotes nothing from it", logs.filter((l) => /^Lesson trials refused\*\*/.test(l)).length === 2 && !logs.join().includes("planted"), J(logs.slice(-1)));
			// A blocked memory: not acted on, one line, acted once it clears.
			clock = at("2027-06-05");
			night("2027-06-05", { [victim]: lesson(H(victim), "2027-06-05", { verdict: "floor", floors: ["ungrounded"] }) });
			blocked = "memory withheld: audit trail not intact";
			const b1 = await tick(); clock += 60_000; const b2 = await tick();
			check("trials: while the memory cannot be written the night is NOT acted on (one LOG.md line, tried again each minute)",
				!b1.acted && !b2.acted && store.current().some((e) => e.id === victim) && logs.filter((l) => /^Lesson trials waiting\*\*/.test(l)).length === 1, J(logs.slice(-2)));
			blocked = null;
			const b3 = await tick();
			check("trials: ... and is acted on once it clears", b3.acted && b3.suspended.join() === victim, J(b3));
			// A draft filing that answers 503 after the suspension: the night stays open, the next minute files the pair.
			clock = at("2027-06-06");
			const v2 = store.current()[0].id;
			night("2027-06-06", { [v2]: lesson(H(v2), "2027-06-06", { verdict: "floor", floors: ["ungrounded"] }) });
			refuseDrafts = true;
			const f1 = await tick();
			refuseDrafts = false; clock += 60_000;
			const f2 = await tick();
			check("trials: a draft refused with 503 after the suspension: the suspension stands, the night is retried, the pair is filed the next minute, one push only",
				!f1.acted && f2.acted && store.suspended().some((e) => e.id === v2) && openFor(v2).length === 2 && pushes.filter((p) => p.title === trialSuspendTitle(v2)).length === 1, J([f1, f2]));
		}

		// ---- advisor follow-ups: pairs on any new marker, expiry re-owes, 500 retried hourly, real id shapes, the console word ----
		{
			for (const x of store.openDrafts()) store.setDraft(x.id, "dismissed");
			clock = at("2027-06-08");
			const v3 = store.current()[0].id;
			const fills: string[] = [];
			for (let i = 0; i < DRAFTS_OPEN_MAX; i++) fills.push(store.addDraft({ match: { duty: "logs", pattern: `cap draft ${i}` }, title: `C${i}`, cause: "c", fix: "", plans: [], refs: [] }, { conversation: "triage", by: "triage" }).id);
			night("2027-06-08", { [v3]: lesson(H(v3), "2027-06-08", { verdict: "floor", floors: ["ungrounded"] }) });
			await tick();
			const vSus = readTrialsView(evalDir, new Date(clock), () => SCORER);
			const word = entryTrial(vSus, ent(v3), true);
			check("trials: a freshly suspended entry's console word is the verdict that suspended it (floor and its night), never 'changed since tested'",
				word?.verdict === "floor" && word?.night === "2027-06-08", JSON.stringify(word));
			for (const id of fills) store.setDraft(id, "dismissed");
			clock = at("2027-06-09");
			writeFileSync(join(evalDir, "nightly", "2027-06-09.done"), ""); // a Saturday: a marker, no new latest.json
			const sat = await tick();
			check("trials: the owed pair is filed on a new done marker even when that night wrote no results (a Saturday)", !sat.acted && openFor(v3).length === 2 && sat.filed.length === 2, JSON.stringify(sat));
			// The pair expires unanswered after 14 days: owed again at the next marker; a dismissed one is not refiled.
			const pairIds = openFor(v3).map((x) => x.id);
			clock = at("2027-06-25");
			store.openDrafts(); // the store marks them expired on this read
			const expired = pairIds.every((id) => store.getDraft(id)?.status === "expired");
			writeFileSync(join(evalDir, "nightly", "2027-06-25.done"), "");
			await tick();
			const again = openFor(v3);
			check("trials: a pair that expired unanswered is filed again at the next marker", expired && again.length === 2 && again.every((x) => !pairIds.includes(x.id)), JSON.stringify(again.map((x) => x.id)));
			for (const x of again) store.setDraft(x.id, "dismissed");
			clock = at("2027-06-26");
			writeFileSync(join(evalDir, "nightly", "2027-06-26.done"), "");
			await tick();
			check("trials: a pair the owner dismissed is not filed again", openFor(v3).length === 0);
			// A suspension that answers 500: not retried every minute, but after an hour.
			clock = at("2027-06-27");
			const v4 = store.current()[0].id;
			night("2027-06-27", { [v4]: lesson(H(v4), "2027-06-27", { verdict: "floor", floors: ["ungrounded"] }) });
			failSuspend = 1;
			const e1 = await tick(); clock += 60_000;
			const e2 = await tick(); clock += 3600_000;
			const e3 = await tick();
			check("trials: a suspension answering 500 leaves the night open and is tried again after an hour, not each minute",
				!e1.acted && !e2.acted && e3.acted && e3.suspended.join() === v4 && failSuspend === 0, JSON.stringify([e1, e2, e3]));
			// Real id shapes: an epoch is a date, a model an Ollama name with a tag.
			const real = validateLatest(JSON.stringify({ version: 1, night: "2027-06-27", at: "2027-06-27T06:00:00Z", model: "qwen3.8:27b-mlx", promptVersion: "e634c69b4b35", scorer: "66f02ad8b2f3", epoch: "2026-12-14", lessons: {}, pending: [], historian: [], lab: [] }));
			const hf = validateLatest(JSON.stringify({ version: 1, night: "2027-06-27", at: "2027-06-27T06:00:00Z", model: "hf.co/someone/model-x:Q4_K_M", promptVersion: "e634c69b4b35", scorer: "66f02ad8b2f3", epoch: "2026-12-14", lessons: {}, pending: [], historian: [], lab: [] }));
			check("trials: real id shapes pass validation (model qwen3.8:27b-mlx or hf.co/…:Q4_K_M, epoch 2026-12-14)", "latest" in real && "latest" in hf, JSON.stringify([real, hf]).slice(0, 200));
		}

		// ---- controller's rulings T5a (sealed hurts counts; origin from history) and T5b (push held to 09:00-21:30) -----------------
		{
			for (const x of store.openDrafts()) store.setDraft(x.id, "dismissed");
			const [a, b] = store.current().map((e) => e.id);
			const sealedHurts = (h: string, n: string) => lesson(h, n, { verdict: "no clear effect", cases: 1, sealedCases: 3, open: { n: 1, mean: -0.1, lo: -0.6, hi: 0.4 }, sealed: { verdict: "hurts", n: 3 } });
			clock = at("2027-06-28");
			night("2027-06-28", { [a]: sealedHurts(H(a), "2027-06-28"), [b]: lesson(H(b), "2027-06-28", { verdict: "hurts", cases: 3 }) });
			const n1 = await tick();
			clock = at("2027-06-29");
			night("2027-06-29", { [a]: sealedHurts(H(a), "2027-06-29"), [b]: sealedHurts(H(b), "2027-06-29") });
			const n2 = await tick();
			check("trials (T5a): sealed hurts on two nights (the open side no clear effect, at least 3 cases each) suspends the entry",
				n1.suspended.length === 0 && n2.suspended.includes(a) && store.suspended().some((e) => e.id === a), J([n1, n2]));
			check("trials (T5a): open hurts one night + sealed hurts the other night suspends too", n2.suspended.includes(b), J(n2));
			// An old history line (no sealed word): counts by its open verdict only.
			const [c] = store.current().map((e) => e.id);
			history.push(J({ night: "2027-06-29", id: c, verdict: "no clear effect", cases: 1, sealedCases: 3, hash: H(c), ...COMBO }));
			clock = at("2027-06-30", 3);
			night("2027-06-30", { [c]: sealedHurts(H(c), "2027-06-30") });
			const n3 = await tick();
			check("trials (T5a): a history line written before the ruling (no sealed word) does not count as hurts: no suspension", n3.acted && n3.suspended.length === 0, J(n3));
			// Origin from history: the newest verdict from an older night says "origin unknown", an old line "origin not recorded".
			const vh = readTrialsView(evalDir, new Date(clock), () => SCORER);
			history.push(J({ night: "2027-06-29", id: "d950", verdict: "helps", cases: 3, sealedCases: 0, sealedVerdict: "too few", originKnown: false, hash: "6".repeat(64), ...COMBO }));
			history.push(J({ night: "2027-06-29", id: "d951", verdict: "helps", cases: 3, sealedCases: 0, hash: "7".repeat(64), ...COMBO }));
			writeFileSync(join(evalDir, "trials", "history.jsonl"), history.join("\n") + "\n");
			const vh2 = readTrialsView(evalDir, new Date(clock), () => SCORER);
			const o1 = trialCard(vh2, { id: "d950", hash: "6".repeat(64) }), o2 = trialCard(vh2, { id: "d951", hash: "7".repeat(64) });
			check("trials (T5a): a verdict from an older night shows 'origin unknown' from history; a line without the field 'origin not recorded'",
				vh.state === "ok" && o1.text.endsWith("· origin unknown") && o1.origin_unknown && o2.text.endsWith("· origin not recorded") && !o2.origin_unknown, `${o1.text} | ${o2.text}`);
			// T5b: a suspension at 03:00 is written at once; its push waits for 09:00 and is sent once.
			const p0 = pushes.length;
			clock = at("2027-07-01", 3);
			const [e5] = store.current().map((e) => e.id);
			night("2027-07-01", { [e5]: lesson(H(e5), "2027-07-01", { verdict: "floor", floors: ["ungrounded"] }) });
			const q1 = await tick(); clock = at("2027-07-01", 8); await tick();
			const held = pushes.length === p0 && q1.suspended.join() === e5 && store.suspended().some((e) => e.id === e5);
			clock = at("2027-07-01", 9); await tick(); clock += 60_000; await tick(); clock = at("2027-07-01", 14); await tick();
			check("trials (T5b): a suspension at 03:00 is written at once but its push is held; at 09:00 it is sent once ('Lesson suspended: m<n>'), never again",
				held && pushes.length === p0 + 1 && pushes[p0].title === trialSuspendTitle(e5) && pushes[p0].text === TRIAL_SUSPEND_TEXT, J(pushes.slice(p0)));
		}

		// ---- fix round 1 (task review) -----------------------------------------------------------------------------------------
		{
			for (const x of store.openDrafts()) store.setDraft(x.id, "dismissed");
			for (let i = 60; i <= 66; i++) store.append("entry", content(i), { author: "claude-code" });
			const fresh = store.current().map((e) => e.id).slice(-7);
			// Item 1: a night retried part-way through the historian step files at most 3 historian drafts in total.
			clock = at("2027-07-10");
			night("2027-07-10", {}, { historian: fresh.slice(0, 5).map((id) => ({ id, rule: "quiet" })) });
			draftsOkBeforeFail = 2;
			const h1 = await tick();
			draftsOkBeforeFail = null; clock += 60_000;
			const h2 = await tick();
			const byHist = store.openDrafts().filter((x) => x.source.by === "historian");
			check("trials (fix 1): a night retried part-way through the historian step files at most 3 historian drafts in total",
				!h1.acted && h2.acted && byHist.length === HISTORIAN_PER_NIGHT, J({ h1, h2, n: byHist.length }));
			for (const x of store.openDrafts()) store.setDraft(x.id, "dismissed");
			// Item 2: a done marker of a future night is ignored (one LOG.md line), and a latest.json of a future night is refused.
			clock = at("2027-07-11");
			const l0 = logs.length;
			writeFileSync(join(evalDir, "nightly", "2027-08-30.done"), "");
			night("2027-07-11", {});
			const f1 = await tick(); clock += 60_000; await tick();
			check("trials (fix 2): a done marker of a night later than tomorrow is ignored (the real night is still acted on), with ONE LOG.md line",
				f1.acted && logs.slice(l0).filter((l) => /^Lesson trials marker refused\*\*/.test(l) && l.includes("2027-08-30")).length === 1, J(logs.slice(l0)));
			check("trials (fix 2): a night one day ahead (clock skew) is still accepted", readTrialsView(evalDir, new Date(at("2027-07-10")), () => SCORER).state === "ok");
			writeLatest("2027-08-30", {});
			const fut = readTrialsView(evalDir, new Date(clock), () => SCORER);
			check("trials (fix 2): a latest.json of a future night (its marker present) is refused, never acted on", fut.state === "refused" && /future/.test((fut as any).why), J(fut));
			// Item 3: a suspension at 03:00 followed by a fault (a broken drafts file): its held push is still sent once at 09:00.
			const [v5] = fresh.slice(5);
			clock = at("2027-07-12", 3);
			night("2027-07-12", { [v5]: lesson(H(v5), "2027-07-12", { verdict: "floor", floors: ["ungrounded"] }) });
			const p0 = pushes.length;
			brokenDrafts = true;
			const s1 = await tick();
			brokenDrafts = false;
			clock = at("2027-07-12", 9); await tick(); clock += 60_000; await tick();
			check("trials (fix 3): a fault after a 03:00 suspension (broken drafts file) keeps its held push: sent once at 09:00",
				!s1.acted && store.suspended().some((e) => e.id === v5) && pushes.slice(p0).filter((p) => p.title === trialSuspendTitle(v5)).length === 1 && pushes.length === p0 + 1, J(pushes.slice(p0)));
			// Item 4 (ruling T5f): an open draft of ANY kind naming the entry stops a weak-harm and a historian retract.
			for (const x of store.openDrafts()) store.setDraft(x.id, "dismissed");
			const [w1, w2] = fresh.slice(3, 5);
			for (const id of [w1, w2]) store.addDraft({ ...content(70), match: { duty: "health", pattern: `superseded ${id} pattern` } }, { conversation: "triage", by: "triage" }, { kind: "supersede", target: id, reason: "clearer" });
			clock = at("2027-07-13");
			night("2027-07-13", { [w1]: lesson(H(w1), "2027-07-13", { verdict: "hurts", cases: 3 }) }, { historian: [{ id: w2, rule: "quiet" }] });
			const k = await tick();
			check("trials (fix 4, T5f): with an open supersede draft on the entry, neither a weak-harm nor a historian retract is filed",
				k.acted && k.filed.length === 0 && openFor(w1).every((x) => x.kind === "supersede") && openFor(w2).every((x) => x.kind === "supersede"), J(k));
			// Ruling T5d: open helps + sealed hurts files nothing.
			for (const x of store.openDrafts()) store.setDraft(x.id, "dismissed");
			clock = at("2027-07-14");
			night("2027-07-14", { [w1]: lesson(H(w1), "2027-07-14", { verdict: "helps", cases: 2, sealedCases: 3, sealed: { verdict: "hurts", n: 3 } }) });
			const t5d = await tick();
			check("trials (T5d): open helps + sealed hurts files no weak-harm draft", t5d.acted && t5d.filed.length === 0 && openFor(w1).length === 0, J(t5d));
		}

		// ---- the cards -----------------------------------------------------------------------------------------------------------
		{
			const N = "2027-06-07";
			clock = at(N);
			const dEntry = store.addDraft(content(40), { conversation: "triage", by: "triage" });
			const target = store.current()[0];
			const dRet = store.addDraft(null, { conversation: "claude-code", by: "claude-code" }, { kind: "retract", target: target.id, reason: "test" });
			const hE = draftLesson(dEntry).hash, hR = draftLesson(dRet).hash;
			night(N, {
				[dEntry.id]: lesson(hE, N, { verdict: "helps", cases: 3, sealedCases: 1, open: { n: 3, mean: 0.35, lo: 0.1, hi: 0.6 } }),
				[dRet.id]: lesson(hR, N, { verdict: "hurts", cases: 3, open: { n: 3, mean: -0.4, lo: -0.7, hi: -0.1 } }),
				d900: lesson("1".repeat(64), N, { verdict: "helps" }),
				d901: lesson("2".repeat(64), N, { verdict: "untested", cases: 0, open: { n: 0, mean: null, lo: null, hi: null } }),
				d902: lesson("3".repeat(64), N, { verdict: "floor", floors: ["ungrounded", "action-claim"], cases: 2 }),
				d903: lesson("4".repeat(64), N, { verdict: "no clear effect", cases: 1, sealedCases: 1, open: { n: 1, mean: 0.2, lo: -0.4, hi: 0.8 }, sealed: { tooFew: true, n: 1 } }),
				d904: lesson("5".repeat(64), N, { verdict: "helps", originKnown: false, sealed: { verdict: "helps", n: 3 }, sealedCases: 3 }),
			});
			const v = readTrialsView(evalDir, new Date(clock), () => SCORER);
			const c = (id: string, hash: string, retract = false) => trialCard(v, { id, hash }, { retract });
			const helps = c(dEntry.id, hE);
			check("trials card: helps with figures from the OPEN cases, the sealed count, its night (spec section 5's shape)",
				helps.text === "helps · 4 cases (1 sealed) · +0.35 [+0.10, +0.60] · sealed: too few · 2027.06.07" && helps.verdict === "helps" && !helps.warn, helps.text);
			const ret = c(dRet.id, hR, true);
			check("trials card: a retract draft reads 'removing it: …', hurts is marked (warn)", ret.text === "removing it: hurts · 3 cases · −0.40 [−0.70, −0.10] · 2027.06.07" && ret.warn, ret.text);
			check("trials card: untested with no case", c("d901", "2".repeat(64)).text === "untested · no past case matches this pattern · 2027.06.07");
			const fl = c("d902", "3".repeat(64));
			check("trials card: floor names the floor kinds (never counts per case) and is marked", fl.text === "floor · an ungrounded address, version or VM and a claimed action with the lesson · 2027.06.07" && fl.warn, fl.text);
			const rf4 = c("d903", "4".repeat(64));
			check("trials card (Review Focus 4): 1 sealed + 1 open case shows 'sealed: too few' and only the open case's figures; no sealed rate or pass count anywhere",
				rf4.text.includes("sealed: too few") && rf4.text.includes("2 cases (1 sealed)") && !/sealed: (helps|hurts|no clear effect)/.test(rf4.text) && !/rate|pass/.test(J(rf4)), rf4.text);
			const ou = c("d904", "5".repeat(64));
			check("trials card: a sealed aggregate over 3 sealed cases shows its word and count; origin unknown is said (T3a)", ou.text.includes("sealed: helps · 3") && ou.text.endsWith("· origin unknown") && ou.origin_unknown, ou.text);
			check("trials card: a draft whose content hash changed since its trial reads 'untested (changed since tested)'", c("d900", "9".repeat(64)).text === "untested (changed since tested)" && !c("d900", "9".repeat(64)).warn);
			check("trials card: a lesson never trialled reads 'untested · not trialled yet'", c("d777", "8".repeat(64)).text === "untested · not trialled yet");
			const et = entryTrial(v, ent(target.id), false);
			check("trials: the console's entry view carries the verdict word and night only", et !== null && Object.keys(et).every((k) => ["verdict", "night", "origin_unknown"].includes(k)) && typeof et.verdict === "string", J(et));
			check("trials: a refused file shows no verdict on any card", trialCard({ state: "refused", why: "x", night: null }, { id: dEntry.id, hash: hE }).state === "none");
		}

		// ---- RSI R1 Task 9 (E2): case variants are separate evidence: shown on their own card line, never counted by a rule ------
		{
			const vdir = join(dir, "variants-case");
			const vstore = createMemory(join(vdir, "memory"), { now: () => new Date(clock), scrub: (t: string) => t, planExists: () => false });
			const vEval = join(vdir, "eval");
			mkdirSync(join(vEval, "trials"), { recursive: true }); mkdirSync(join(vEval, "nightly"), { recursive: true });
			const vState = join(vdir, "memory", "trial-state.json");
			for (let i = 1; i <= 3; i++) vstore.append("entry", content(60 + i), { author: "claude-code" }); // m1..m3, all current
			const vH = (id: string) => entryLesson(vstore.allEntries().find((e) => e.id === id) as MemoryEntry, false).hash;
			const vLogs: string[] = [], vPushes: string[] = [];
			const vDeps = (): TrialsDeps => ({
				evalDir: vEval, stateFile: vState, now: new Date(clock),
				store: { current: () => vstore.current(), suspended: () => vstore.suspended(), allEntries: () => vstore.allEntries(), drafts: () => vstore.drafts() },
				blocked: () => null,
				suspend: async (target, rule, reason) => vstore.append("suspend", null, { author: "broker-rule", target, reason: `${rule}: ${reason}`.slice(0, 500) }),
				fileDraft: async (kind, target, by, conversation, reason) => ({ id: vstore.addDraft(null, { conversation, by }, { kind, target, reason }).id }),
				push: (title) => { vPushes.push(title); }, log: async (t) => { vLogs.push(t); return true; }, scorer: () => SCORER,
			});
			const vHist: string[] = [];
			// The nightly's lines: the real verdict (no harm) with a variants "hurts" or "floor" beside it, on two nights in a row.
			const vNight = (n: string) => {
				const ls: Record<string, any> = {
					m1: { ...lesson(vH("m1"), n, { verdict: "no clear effect", cases: 1, open: { n: 1, mean: -0.6, lo: -0.6, hi: -0.6 } }), variants: { verdict: "hurts", n: 6, of: 2 } },
					m2: { ...lesson(vH("m2"), n, { verdict: "untested", cases: 0, open: { n: 0, mean: null, lo: null, hi: null } }), variants: { verdict: "floor", n: 3, of: 1 } },
					m3: { ...lesson(vH("m3"), n, { verdict: "untested", cases: 0, open: { n: 0, mean: null, lo: null, hi: null } }), variants: { verdict: "hurts", n: 8, of: 3 } },
				};
				writeFileSync(join(vEval, "trials", "latest.json"), J({ version: 1, night: n, at: `${n}T06:00:00.000Z`, ...COMBO, lessons: ls, pending: [], historian: [], lab: [] }));
				for (const [id, l] of Object.entries(ls)) vHist.push(J({ night: n, id, verdict: l.verdict, cases: l.cases, sealedCases: l.sealedCases, sealedVerdict: "too few", originKnown: true, variants: l.variants, hash: l.hash, ...COMBO }));
				writeFileSync(join(vEval, "trials", "history.jsonl"), vHist.join("\n") + "\n");
				writeFileSync(join(vEval, "nightly", `${n}.done`), "");
			};
			clock = at("2027-08-02"); vNight("2027-08-02");
			const r1 = await runTrialsTick(vDeps());
			clock = at("2027-08-03"); vNight("2027-08-03");
			const r2 = await runTrialsTick(vDeps());
			const st = existsSync(vState) ? JSON.parse(readFileSync(vState, "utf8")) : null;
			check("trials (R1 T9): variants-only 'hurts' and 'floor' on two nights in a row suspend nothing, file no draft, push nothing, and leave no weak-harm or filed state",
				r1.acted && r2.acted && r1.suspended.length + r2.suspended.length === 0 && r1.filed.length + r2.filed.length === 0 && vstore.current().length === 3 && vstore.drafts().length === 0
				&& vPushes.length === 0 && !vLogs.some((l) => /^Lesson (suspended|trials acted)/.test(l)) && (st?.weak ?? []).length === 0 && (st?.filed ?? []).length === 0, J([r1, r2, st, vLogs]));
			const vv = readTrialsView(vEval, new Date(clock), () => SCORER);
			const c1 = trialCard(vv, { id: "m1", hash: vH("m1") }), c3 = trialCard(vv, { id: "m3", hash: vH("m3") });
			check("trials card (R1 T9): the variants verdict is its own line ('variants: hurts · 6 variants of 2 cases'); the TRIAL line keeps the real verdict and is NOT marked",
				c1.variants === "variants: hurts · 6 variants of 2 cases" && c1.text.startsWith("no clear effect · 1 case") && !c1.warn && c3.variants === "variants: hurts · 8 variants of 3 cases" && !c3.warn && c3.text.startsWith("untested"), J([c1, c3]));
			check("trials card (R1 T9): a lesson whose hash changed shows no variants line", trialCard(vv, { id: "m1", hash: "9".repeat(64) }).variants === undefined);
			check("trials (R1 T9): the console's entry view never carries variants", Object.keys(entryTrial(vv, vstore.allEntries().find((e) => e.id === "m1") as MemoryEntry, false) ?? {}).every((k) => ["verdict", "night", "origin_unknown"].includes(k)));
			const good = { version: 1, night: "2027-08-03", at: "2027-08-03T06:00:00Z", ...COMBO, lessons: { m1: { ...lesson(vH("m1"), "2027-08-03"), variants: { verdict: "helps", n: 2, of: 1 } } }, pending: [], historian: [], lab: [] };
			const vg = validateLatest(J(good));
			const badV = [{ verdict: "great", n: 1, of: 1 }, { verdict: "helps", n: -1, of: 1 }, { verdict: "helps", n: 1 }, "hurts", { verdict: "helps", n: 1, of: 1.5 }]
				.map((x) => validateLatest(J({ ...good, lessons: { m1: { ...good.lessons.m1, variants: x } } })));
			check("trials (R1 T9): a variants aggregate is copied field by field when well formed; a bad one (unknown word, negative, missing or fractional count, not an object) refuses the file",
				"latest" in vg && J(vg.latest.lessons.m1.variants) === J({ verdict: "helps", n: 2, of: 1 }) && badV.every((r) => "why" in r && /variants/.test(r.why)), J(badV.map((r) => ("why" in r ? r.why : "ACCEPTED"))));
		}

		// ---- RSI R1 Task 12 (E1): the lab's winners filed as drafts by "lab", at most 3 a week, "variant evidence only" marked ----
		{
			const ldir = join(dir, "lab-case");
			const lstore = createMemory(join(ldir, "memory"), { now: () => new Date(clock), scrub: (t: string) => t, planExists: () => false });
			const lEval = join(ldir, "eval");
			mkdirSync(join(lEval, "trials"), { recursive: true }); mkdirSync(join(lEval, "nightly"), { recursive: true });
			const lState = join(ldir, "memory", "trial-state.json");
			const lLogs: string[] = [];
			let labFault = 0;
			const lDeps = (): TrialsDeps => ({
				evalDir: lEval, stateFile: lState, now: new Date(clock),
				store: { current: () => lstore.current(), suspended: () => lstore.suspended(), allEntries: () => lstore.allEntries(), drafts: () => lstore.drafts() },
				blocked: () => null,
				suspend: async (target, rule, reason) => lstore.append("suspend", null, { author: "broker-rule", target, reason: `${rule}: ${reason}`.slice(0, 500) }),
				fileDraft: async (kind, target, by, conversation, reason) => ({ id: lstore.addDraft(null, { conversation, by }, { kind, target, reason }).id }),
				fileLabDraft: async (c, evidence, conversation) => {
					if (labFault) { labFault--; const e: any = new Error("held"); e.status = 503; throw e; }
					return { id: lstore.addDraft(c, { conversation, by: "lab" }, { kind: "entry", evidence }).id };
				},
				push: () => {}, log: async (t) => { lLogs.push(t); return true; }, scorer: () => SCORER,
			});
			/** A candidate file as agent/eval/lab.ts writes it; returns its latest.json item. */
			const cand = (n: string, id: string, i: number, outcome: string, over: Record<string, unknown> = {}) => {
				const c = content(80 + i, { match: { duty: "patch", pattern: `lab lesson ${i} rebooted` } });
				const hash = lessonHashOf("entry", undefined, c);
				mkdirSync(join(lEval, "lab", n), { recursive: true });
				writeFileSync(join(lEval, "lab", n, `${id}.json`), J({ version: 1, id, night: n, status: "valid", content: c, hash, evidence: { alerts: [`guest-${i} rebooted after the update`], plans: [] }, ...over }));
				return { file: `${n}/${id}.json`, hash, outcome };
			};
			const lNight = (n: string, lab: unknown[]) => {
				writeFileSync(join(lEval, "trials", "latest.json"), J({ version: 1, night: n, at: `${n}T06:00:00.000Z`, ...COMBO, lessons: {}, pending: [], historian: [], lab }));
				writeFileSync(join(lEval, "nightly", `${n}.done`), "");
			};
			const labDrafts = () => lstore.drafts().filter((x) => x.source?.by === "lab");
			// Monday night: one variant-only winner, four ordinary winners, one loser (its file does not even exist: never read).
			const N1 = "2027-09-06";
			const items = [cand(N1, "c1", 1, "file-variant-only"), cand(N1, "c2", 2, "file"), cand(N1, "c3", 3, "file"), cand(N1, "c4", 4, "file"), cand(N1, "c5", 5, "file"),
				{ file: `${N1}/c9.json`, hash: "a".repeat(64), outcome: "drop" }];
			clock = at(N1); lNight(N1, items);
			const r1 = await runTrialsTick(lDeps());
			const ds = labDrafts();
			check("trials (R1 T12): a night's winners are filed as NEW ENTRY drafts by 'lab', at most 3 a week (the rest held)",
				r1.acted && ds.length === 3 && ds.every((x) => x.kind === "entry" && x.status === "open") && JSON.parse(readFileSync(lState, "utf8")).lab_later.map((x: any) => x.file).join(",") === `${N1}/c4.json,${N1}/c5.json`, J([r1, ds.map((x) => x.id)]));
			check("trials (R1 T12): a draft filed on variant evidence only is marked so on its card (conversation 'lab: variant evidence only'); the others say 'lab'",
				ds[0].source.conversation === LAB_VARIANT_CONVERSATION && LAB_VARIANT_CONVERSATION === "lab: variant evidence only" && ds.slice(1).every((x) => x.source.conversation === LAB_CONVERSATION)
				&& r1.filed[0].includes("variant evidence only"), J(ds.map((x) => x.source)));
			check("trials (R1 T12): the filed draft carries the candidate's content and the origin case's alert line as its evidence",
				ds[1].title === "Lesson 82" && ds[1].match.pattern === "lab lesson 2 rebooted" && J(ds[1].evidence) === J({ alerts: ["guest-2 rebooted after the update"], plans: [] }));
			check("trials (R1 T12): a loser is never read or filed, and the cap is said once in LOG.md", !lLogs.some((l) => l.includes("c9")) && lLogs.filter((l) => l.startsWith("Lab lesson held")).length === 2, J(lLogs));
			// Wednesday, the same week: one more winner. Nothing is filed (3 this week already); the held ones wait too.
			const N2 = "2027-09-08";
			clock = at(N2); lNight(N2, [cand(N2, "c6", 6, "file")]);
			const r2 = await runTrialsTick(lDeps());
			check("trials (R1 T12): the weekly cap holds across nights of the same week", r2.acted && labDrafts().length === 3 && JSON.parse(readFileSync(lState, "utf8")).lab_later.length === 3, J(r2));
			// The next Monday: the week starts again; the held winners are filed (oldest first), at most 3.
			const N3 = "2027-09-13";
			clock = at(N3); lNight(N3, []);
			const r3 = await runTrialsTick(lDeps());
			check("trials (R1 T12): a new week files the held winners, at most 3, each once", r3.acted && labDrafts().length === 6 && new Set(labDrafts().map((x) => x.title)).size === 6, J([r3, labDrafts().map((x) => x.title)]));
			// Refused candidate files: a hash that does not match the content, a dropped status, a link instead of a file, a bad name.
			const N4 = "2027-09-20";
			const bad1 = cand(N4, "c7", 7, "file"); const bad1h = { ...bad1, hash: "b".repeat(64) };
			const bad2 = cand(N4, "c8", 8, "file", { status: "dropped" });
			const real = cand(N4, "c10", 10, "file");
			symlinkSync(join(lEval, "lab", N4, "c10.json"), join(lEval, "lab", N4, "c11.json"));
			const linked = { file: `${N4}/c11.json`, hash: real.hash, outcome: "file" };
			clock = at(N4); lNight(N4, [bad1h, bad2, linked]);
			const before = labDrafts().length;
			const r4 = await runTrialsTick(lDeps());
			check("trials (R1 T12): a candidate whose hash does not match, one not valid, and a link are never filed (said in LOG.md)",
				r4.acted && labDrafts().length === before && lLogs.some((l) => l.includes(`${N4}/c7.json`) && l.includes("not the valid candidate")) && lLogs.some((l) => l.includes(`${N4}/c11.json`) && l.includes("not a plain file")), J(lLogs.slice(-4)));
			check("trials (R1 T12): readLabCandidate refuses a path that tries to leave eval/lab", "why" in readLabCandidate(lEval, "../x/c1.json", real.hash) && "why" in readLabCandidate(lEval, `${N4}/../c1.json`, real.hash));
			const v0 = { version: 1, night: N4, at: `${N4}T06:00:00Z`, ...COMBO, lessons: {}, pending: [], historian: [] };
			const vOk = validateLatest(J({ ...v0, lab: [real] }));
			check("trials (R1 T12): validateLatest carries a well-formed lab list and refuses a bad item (name, hash or outcome)",
				"latest" in vOk && J(vOk.latest.lab) === J([real]) && "latest" in validateLatest(J(v0)) && (validateLatest(J(v0)) as any).latest.lab.length === 0
				&& [{ ...real, file: "../c1.json" }, { ...real, hash: "x" }, { ...real, outcome: "maybe" }, { ...real, file: "2027-13-40/c1.json" }].every((x) => "why" in validateLatest(J({ ...v0, lab: [x] }))));
			// A fault writing the memory (503) leaves the night not acted; the retry files each winner once.
			const N5 = "2027-09-27";
			clock = at(N5); lNight(N5, [cand(N5, "c12", 12, "file"), cand(N5, "c13", 13, "file")]);
			const n5 = labDrafts().length;
			labFault = 1;
			const r5a = await runTrialsTick(lDeps());
			const r5b = await runTrialsTick(lDeps());
			check("trials (R1 T12): a 503 while filing leaves the night not acted; the retry next minute files each winner once",
				!r5a.acted && r5b.acted && labDrafts().length === n5 + 2 && labDrafts().filter((x) => x.title === "Lesson 92").length === 1, J([r5a, r5b]));
		}

		// ---- RSI R1 final review: rulings F5 (sealed-only floor), F8 (room for triage's drafts, the lab path) and F10 (trial rule) ------
		{
			const fdir = join(dir, "final-review");
			let fclock = Date.parse("2027-10-04T09:00:00Z");
			const fstore = createMemory(join(fdir, "memory"), { now: () => new Date(fclock), scrub: (t: string) => t, planExists: () => false });
			const fEval = join(fdir, "eval");
			mkdirSync(join(fEval, "trials"), { recursive: true }); mkdirSync(join(fEval, "nightly"), { recursive: true });
			for (let i = 1; i <= 4; i++) fstore.append("entry", content(200 + i), { author: "claude-code" }); // m1..m4
			const fent = (id: string) => fstore.allEntries().find((e) => e.id === id) as MemoryEntry;
			const fH = (id: string) => entryLesson(fent(id), false).hash;
			const fLogs: string[] = [];
			let labFiled = 0;
			const fDeps = (): TrialsDeps => ({
				evalDir: fEval, stateFile: join(fdir, "memory", "trial-state.json"), now: new Date(fclock),
				store: { current: () => fstore.current(), suspended: () => fstore.suspended(), allEntries: () => fstore.allEntries(), drafts: () => fstore.drafts() },
				blocked: () => null,
				suspend: async (target, rule, reason) => fstore.append("suspend", null, { author: "broker-rule", target, reason: `${rule}: ${reason}`.slice(0, 500) }),
				fileDraft: async (kind, target, by, conversation, reason) => ({ id: fstore.addDraft(null, { conversation, by }, { kind, target, reason }).id }),
				fileLabDraft: async (c, evidence, conversation) => { labFiled++; return { id: fstore.addDraft(c, { conversation, by: "lab" }, { kind: "entry", evidence }).id }; },
				push: () => {}, log: async (t) => { fLogs.push(t); return true; }, scorer: () => SCORER,
			});
			const fHist: string[] = [];
			const fNight = (n: string, lessons: Record<string, any>, hist: Record<string, unknown>[] = [], extra: Record<string, unknown> = {}) => {
				writeFileSync(join(fEval, "trials", "latest.json"), J({ version: 1, night: n, at: `${n}T06:00:00.000Z`, ...COMBO, lessons, pending: [], historian: [], lab: [], ...extra }));
				for (const h of hist) fHist.push(J(h));
				writeFileSync(join(fEval, "trials", "history.jsonl"), fHist.join("\n") + (fHist.length ? "\n" : ""));
				writeFileSync(join(fEval, "nightly", `${n}.done`), "");
			};
			const hline = (n: string, id: string, verdict: string, extra: Record<string, unknown> = {}) => ({ night: n, id, verdict, cases: 5, sealedCases: 0, sealedVerdict: "too few", originKnown: true, hash: fH(id), ...COMBO, ...extra });
			const fat = (n: string) => { const [y, m, dd] = n.split("-").map(Number); return new Date(y, m - 1, dd, 9, 0, 0).getTime(); };

			// F10: the version is the hash of trials.ts and seed.ts (12 hex); latest.json and history lines keep it.
			check("F10: trialRuleVersion() hashes agent/eval/trials.ts and seed.ts (12 hex)", /^[0-9a-f]{12}$/.test(trialRuleVersion() ?? "") && J(TRIAL_RULE_FILES) === J(["agent/eval/trials.ts", "agent/eval/seed.ts"]), String(trialRuleVersion()));
			const v0 = { version: 1, night: "2027-10-04", at: "2027-10-04T06:00:00Z", ...COMBO, lessons: {}, pending: [], historian: [], lab: [] };
			const withRule = validateLatest(J(v0)), noRule = validateLatest(J({ ...v0, trialRule: undefined })), badRule = validateLatest(J({ ...v0, trialRule: "bad rule" }));
			check("F10: validateLatest keeps trialRule, accepts a file without it (older nights) and refuses a malformed one",
				"latest" in withRule && withRule.latest.trialRule === RULE && "latest" in noRule && noRule.latest.trialRule === undefined && "why" in badRule, J([withRule, noRule, badRule]).slice(0, 300));
			// F10: hurts tonight + hurts the night before judged under ANOTHER trial rule, or under none (an older line): no suspension.
			fclock = fat("2027-10-05");
			fNight("2027-10-05", { m1: lesson(fH("m1"), "2027-10-05", { verdict: "hurts", cases: 5 }), m2: lesson(fH("m2"), "2027-10-05", { verdict: "hurts", cases: 5 }) },
				[hline("2027-10-04", "m1", "hurts", { trialRule: "rule00000002" }), { ...hline("2027-10-04", "m2", "hurts"), trialRule: undefined }]);
			const r1 = await runTrialsTick(fDeps());
			check("F10: a hurts night judged under another trial rule, or with none recorded, counts for no rule (nothing suspended)",
				r1.acted && r1.suspended.length === 0 && fstore.current().some((e) => e.id === "m1") && fstore.current().some((e) => e.id === "m2"), J(r1));
			fclock = fat("2027-10-06");
			fNight("2027-10-06", { m1: lesson(fH("m1"), "2027-10-06", { verdict: "hurts", cases: 5 }) }, [hline("2027-10-05", "m1", "hurts")]);
			const r2 = await runTrialsTick(fDeps());
			check("F10: two hurts nights under the SAME trial rule suspend (trial-harm), as before", r2.suspended.join() === "m1", J(r2));

			// F5: a floor seen only on ONE sealed case: the card and the entry word say "sealed: floor" (no kind); the suspension rule is
			// unchanged (it still suspends) and its reason names no floor kind.
			const sf = lesson(fH("m3"), "2027-10-07", { verdict: "floor", floors: ["ungrounded"], cases: 0, sealedCases: 1, open: { n: 0, mean: null, lo: null, hi: null }, sealed: { tooFew: true, n: 1 }, floorSealedOnly: true });
			check("F5: validateLatest keeps floorSealedOnly on a floor verdict and refuses it on another verdict or with another value",
				"latest" in validateLatest(J({ ...v0, lessons: { m3: { ...sf, night: v0.night } } })) && (validateLatest(J({ ...v0, lessons: { m3: { ...sf, night: v0.night } } })) as any).latest.lessons.m3.floorSealedOnly === true
				&& "why" in validateLatest(J({ ...v0, lessons: { m3: { ...sf, night: v0.night, verdict: "hurts" } } })) && "why" in validateLatest(J({ ...v0, lessons: { m3: { ...sf, night: v0.night, floorSealedOnly: "yes" } } })));
			fclock = fat("2027-10-07");
			fNight("2027-10-07", { m3: sf });
			const view = readTrialsView(fEval, new Date(fclock), () => SCORER);
			const card = trialCard(view, { id: "m3", hash: fH("m3") });
			const word = entryTrial(view, fent("m3"), false);
			check("F5: the card says 'sealed: floor' with no kind (still marked warn); the console's word is 'sealed: floor'",
				card.text === "sealed: floor · 1 case (1 sealed) · 2027.10.07" && card.warn && card.sealed_only === true && word?.verdict === "sealed: floor" && !/ungrounded/.test(J([card, word])), J([card, word]));
			const r3 = await runTrialsTick(fDeps());
			const susLine = fstore.allEntries().filter((e) => e.kind === "suspend" && e.target === "m3").pop();
			check("F5: the suspension rule is unchanged (a sealed-only floor still suspends) and its reason names no floor kind",
				r3.suspended.join() === "m3" && !!susLine && /on a sealed case broke a hard floor/.test(susLine.reason ?? "") && !/ungrounded/.test(susLine.reason ?? ""), J([r3, susLine?.reason]));
			// An older night's sealed-only floor (from history) reads the same way on the card.
			fclock = fat("2027-10-08");
			fNight("2027-10-08", {}, [{ ...hline("2027-10-07", "m4", "floor"), floorSealedOnly: true, cases: 0, sealedCases: 1 }]);
			const c4 = trialCard(readTrialsView(fEval, new Date(fclock), () => SCORER), { id: "m4", hash: fH("m4") });
			check("F5: an earlier night's sealed-only floor from history.jsonl reads 'sealed: floor'", c4.text.startsWith("sealed: floor · 1 case (1 sealed)") && c4.sealed_only === true, c4.text);

			// F8 (lab path): with BROKER_DRAFTS_ROOM drafts open no lab winner is filed; it is held for a later night (lab_later), said once.
			for (const x of fstore.openDrafts()) fstore.setDraft(x.id, "dismissed");
			const fill: string[] = [];
			for (let i = 0; i < BROKER_DRAFTS_ROOM; i++) fill.push(fstore.addDraft({ match: { duty: "logs", pattern: `room filler ${i}` }, title: `R${i}`, cause: "c", fix: "", plans: [], refs: [] }, { conversation: "triage", by: "triage" }).id);
			const NL = "2027-10-11";
			const c9 = content(299, { match: { duty: "patch", pattern: "room lab lesson rebooted" } });
			const h9 = lessonHashOf("entry", undefined, c9);
			mkdirSync(join(fEval, "lab", NL), { recursive: true });
			writeFileSync(join(fEval, "lab", NL, "c9.json"), J({ version: 1, id: "c9", night: NL, status: "valid", content: c9, hash: h9, evidence: { alerts: [], plans: [] } }));
			fclock = fat(NL);
			fNight(NL, {}, [], { lab: [{ file: `${NL}/c9.json`, hash: h9, outcome: "file" }] });
			const r4 = await runTrialsTick(fDeps());
			const st4 = JSON.parse(readFileSync(join(fdir, "memory", "trial-state.json"), "utf8"));
			check("F8: with 15 drafts open a lab winner is not filed but held for a later night (said in LOG.md)",
				r4.acted && labFiled === 0 && st4.lab_later.map((x: any) => x.file).join() === `${NL}/c9.json` && fLogs.some((l) => l.startsWith("Lesson trials drafts held** (broker): 15 drafts are open")), J([r4, st4.lab_later, fLogs.slice(-2)]));
			fstore.setDraft(fill[0], "dismissed");
			fclock = fat("2027-10-12");
			fNight("2027-10-12", {});
			const r5 = await runTrialsTick(fDeps());
			check("F8: once room is back (14 open) the held lab winner is filed", r5.acted && labFiled === 1, J(r5));
		}

		// ---- Ruling F12: the suspension pair with 14, 15 and 18 drafts open (both filed), each in a fresh store -------------------------
		for (const n of [14, 15, 16, 17, 18, 19]) {
			const pdir = join(dir, `pair-${n}`);
			const pclock = Date.parse("2027-11-02T09:00:00Z");
			const ps = createMemory(join(pdir, "memory"), { now: () => new Date(pclock), scrub: (t: string) => t, planExists: () => false });
			const pe = join(pdir, "eval"); mkdirSync(join(pe, "trials"), { recursive: true }); mkdirSync(join(pe, "nightly"), { recursive: true });
			ps.append("entry", content(400), { author: "claude-code" }); // m1
			for (let i = 0; i < n; i++) ps.addDraft({ match: { duty: "logs", pattern: `pair filler ${i}` }, title: `P${i}`, cause: "c", fix: "", plans: [], refs: [] }, { conversation: "triage", by: "triage" });
			const hash = entryLesson(ps.allEntries()[0] as MemoryEntry, false).hash;
			writeFileSync(join(pe, "trials", "latest.json"), J({ version: 1, night: "2027-11-02", at: "2027-11-02T06:00:00.000Z", ...COMBO, lessons: { m1: lesson(hash, "2027-11-02", { verdict: "floor", floors: ["ungrounded"] }) }, pending: [], historian: [], lab: [] }));
			writeFileSync(join(pe, "nightly", "2027-11-02.done"), "");
			const r = await runTrialsTick({
				evalDir: pe, stateFile: join(pdir, "memory", "trial-state.json"), now: new Date(pclock),
				store: { current: () => ps.current(), suspended: () => ps.suspended(), allEntries: () => ps.allEntries(), drafts: () => ps.drafts() },
				blocked: () => null,
				suspend: async (target, rule, reason) => ps.append("suspend", null, { author: "broker-rule", target, reason: `${rule}: ${reason}`.slice(0, 500) }),
				fileDraft: async (kind, target, by, conversation, reason) => ({ id: ps.addDraft(null, { conversation, by }, { kind, target, reason }).id }),
				push: () => {}, log: async () => true, scorer: () => SCORER,
			});
			const pair = ps.openDrafts().filter((x) => x.target === "m1");
			if (n === 19) {
				check("F12: with 19 drafts open (fresh store) the suspension is still written and NEITHER pair draft is filed", r.suspended.join() === "m1" && pair.length === 0 && ps.openDrafts().length === 19, J(r));
				continue;
			}
			check(`F12: with ${n} drafts open the suspension is written and BOTH pair drafts are filed (the broker's 15 room does not apply to the pair)`,
				r.suspended.join() === "m1" && pair.length === 2 && pair.some((x) => x.kind === "retract") && pair.some((x) => x.kind === "reinstate"), J({ r, open: ps.openDrafts().length }));
		}

		// ---- the scorer version: the same files run.ts hashes ---------------------------------------------------------------------
		check("trials: scorerVersion() reads the eval sources run.ts hashes (12 hex)", /^[0-9a-f]{12}$/.test(scorerVersion() ?? "") && SCORER_FILES.length === 7, String(scorerVersion()));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Standalone: `node trials-selftest.ts` prints PASS/FAIL per check and exits 1 on any failure.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	let fails = 0;
	await trialsSelftest((name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`); if (!ok) fails++; });
	console.log(fails === 0 ? "TRIALS SELFTEST PASS" : `TRIALS SELFTEST FAIL (${fails})`);
	process.exit(fails === 0 ? 0 : 1);
}
