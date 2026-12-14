// memory-insight-test.ts: unit tests for the incident memory's computed figures (roadmap 3.3, Task 5: ambitions 1-5 and 8):
// src/memory-insight.ts (matching, fixHold, checkCitations, groundDraft, contradictionDraft, fixHoldDraft, obsolete, the
// digest facts), and where they are used: memory_draft's grounding (src/skills.ts), the citation check on a report's answer
// and the contradiction draft (src/reports-wire.ts through src/reports-insight.ts), the fix-check words on the context line
// (src/triage-context.ts), the console view (src/ui.ts consoleMemory) and the digest's Memory section (src/digest.ts,
// src/digest-view.ts).
// Offline: the broker is a stub getter or a stub of globalThis.fetch; main.ts and broker.ts are never imported (the broker's
// PURE matcher module broker/memory.ts is, for a parity check of the glob rule). Fixed dates; generic names; placeholder
// fingerprints; no site values.
// Run: node projects/management-agent/agent/tests/memory-insight-test.ts   (PASS/FAIL per check; exit 1 on a failure)

// skills.ts loads site.ts, which refuses to load without these (up.sh sets them in the container). Documentation values only,
// set BEFORE the modules load (static imports are hoisted, so the modules are imported dynamically below).
Object.assign(process.env, { SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.8", SITE_AGW: "192.0.2.9", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" });
const MI = await import("../src/memory-insight.ts");
const MV = await import("../src/memory-view.ts");
const { globMatch, createMemory } = await import("../../broker/memory.ts");
const { ledgerFeedItems, newLedger } = await import("../src/ledger.ts");
const { mkdtempSync, rmSync, readFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { createMemoryTools } = await import("../src/skills.ts");
const { triageContext } = await import("../src/triage-context.ts");
const { reportsTick } = await import("../src/reports-wire.ts");
const { emptyReports } = await import("../src/reports.ts");
const { reportDetailView } = await import("../src/reports-view.ts");
const { consoleMemory } = await import("../src/ui.ts");
const { buildDigest } = await import("../src/digest.ts");
const { digestConsoleView } = await import("../src/digest-view.ts");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const J = JSON.stringify;
const DAY = 24 * 3600_000;
const FP_A = "0123456789abcdef", FP_B = "fedcba9876543210";

/** A current entry as memory-view.ts reads it from the broker (memoryFacts), so every test uses the real reader. */
const view = (o: Record<string, unknown>) => MV.memoryFacts({ current: [{ id: "m1", kind: "entry", author: "claude-code", at: "2026-06-01T10:00:00Z",
	match: { duty: "hardware", pattern: "controller * hot" }, title: "Controller hot", cause: "PLANTEDCAUSE the slot sensor", fix: "PLANTEDFIX wait", plans: [], refs: [], ...o }] }).entries[0];
/** A closed report with alert items at the given times (duty hardware, host scope, the text the entry's pattern fits). */
let rn = 0;
const report = (times: number[], o: { text?: string; fp?: string; duty?: string; scope?: string; insight?: unknown } = {}) => ({
	id: `r${++rn}`, kind: "standard", status: "closed", scope: "host", opened: times[0] ?? 0, lastItem: times[times.length - 1] ?? 0, closed: (times[times.length - 1] ?? 0) + 60_000,
	items: times.map((t) => ({ at: new Date(t).toISOString(), duty: o.duty ?? "hardware", level: "alert", text: o.text ?? "controller 71 C hot", ...(o.scope ? { scope: o.scope } : {}), ...(o.fp ? { fp: o.fp } : {}) })),
	dropped: 0, links: [], pushed: {}, logged: {}, triage: { runs: 0, fpsAtLast: [] }, ...(o.insight ? { insight: o.insight } : {}),
});

// ---- matching: the broker's rule, agent-side -------------------------------------------------------------------------------
{
	const cases: [string, string][] = [["controller * hot", "Controller 71 C hot"], ["a*b", "xxaYYb"], ["a*b", "ba"], ["*x*", "abc"], ["slot", "SLOT sensor"], ["c*c*c", "cc"], ["**z", "az"]];
	check("globFits agrees with the broker's globMatch on every sample (case-insensitive, unanchored, * only)", cases.every(([p, t]) => MI.globFits(p, t) === globMatch(p, t)), J(cases.map(([p, t]) => [MI.globFits(p, t), globMatch(p, t)])));
	check("globFits: a pattern of only * fits nothing here (the broker refuses such patterns at storage)", MI.globFits("**", "anything") === false);
	check("globFits: regular-expression characters in a pattern are plain text", MI.globFits("a.b(c", "xa.b(cx") && !MI.globFits("a.b", "axb"));
	const e = view({ match: { fingerprints: [FP_A], duty: "hardware", pattern: "controller * hot", subject: "host" } });
	const a = MI.alertOf({ duty: "Hardware", text: "controller 71 C hot", fp: FP_B });
	check("entryFits: duty + pattern over the NORMALISED text (numbers folded), subject host by default", MI.entryFits(e.match, a) && a.text === "controller <n> C hot" && a.subject === "host", J(a));
	check("entryFits: a fingerprint fits whatever the text; another subject never fits a pattern", MI.entryFits(e.match, MI.alertOf({ duty: "logs", text: "x", fp: FP_A }))
		&& !MI.entryFits(e.match, MI.alertOf({ duty: "hardware", text: "controller 71 C hot", scope: "lab-a" })));
}

// ---- ambition 1: does the fix hold? ----------------------------------------------------------------------------------------
const FIX = Date.parse("2026-12-01T12:00:00Z");
const plansDone = new Map([["p-fixplan0001", { status: "done", finished: FIX }]]);
const fixed = view({ plans: ["p-fixplan0001"] });
const before9 = Array.from({ length: 9 }, (_, i) => FIX - (9 - i) * DAY + 3600_000); // 9 sightings in the 14 days before, oldest first (a report opens at its first item)
const older = [FIX - 20 * DAY]; // outside the 14 days: not counted
{
	const now = Date.parse("2026-12-13T12:00:00Z");
	const h = MI.fixHold(fixed, { byId: {} }, [report([...older, ...before9])], now, plansDone);
	check("fixHold: a fix plan finished 2026-12-01, 9 matches in the 14 days before, 0 since: holding", h.verdict === "holding" && h.before14d === 9 && h.since === 0 && h.fixed_at === "2026-12-01T12:00:00.000Z", J(h));
	const since3 = [FIX + DAY, FIX + 2 * DAY, FIX + 3 * DAY];
	// coveredFrom: reports were on since 30 days before the fix (else the oldest report kept marks the before-window partial).
	const h3 = MI.fixHold(fixed, { byId: {} }, [report(before9), report(since3)], now, plansDone, FIX - 30 * DAY);
	check("fixHold: 3 matches since the fix: may-not-hold", h3.verdict === "may-not-hold" && h3.since === 3 && h3.before14d === 9, J(h3));
	check("fixHoldWords: fixed words, labelled computed, with the date", MI.fixHoldWords(h) === "fix check (computed from the kept reports): 9 in the 14 days before the fix (2026-12-01), 0 since"
		&& MI.fixHoldWords(h3) === "fix check (computed from the kept reports): fired 3 times since the fix (2026-12-01), 9 in the 14 days before the fix (2026-12-01): the fix may not hold", MI.fixHoldWords(h3));
	// The suggestion: a SUPERSEDE draft of the entry for the owner (fix round 1), never an alert.
	const body = MI.fixHoldDraft(fixed, h3, [MI.alertOf({ duty: "hardware", text: "controller 71 C hot" }), MI.alertOf({ duty: "logs", text: "unrelated" })]);
	check("fixHoldDraft: a supersede of its entry (top-level kind, target, computed reason), the entry's own content, source.by \"triage\", evidence = fitting lines and plans",
		body.kind === "supersede" && body.target === "m1" && body.source.by === "triage" && body.source.conversation === MI.FIX_CHECK_SOURCE && J(Object.keys(body.source)) === J(["conversation", "by"])
		&& body.title === "Controller hot" && body.cause === "PLANTEDCAUSE the slot sensor" && body.refs[0] === "m1"
		&& body.reason === "Fix may not hold (computed by the agent from the kept incident reports): m1's match fired 3 times since its last fix plan finished (2026-12-01), 9 in the 14 days before."
		&& J(body.evidence) === J({ alerts: ["controller 71 C hot"], plans: ["p-fixplan0001"] }) && J(body.match) === J({ duty: "hardware", pattern: "controller * hot" }), J(body));
	check("fixHoldDraft: within the broker's limits (title 100, cause 1,000, reason 500, evidence 5 lines of 200)", body.title.length <= MV.TITLE_MAX && body.cause.length <= MV.CAUSE_MAX && body.reason.length <= MV.DRAFT_REASON_MAX && body.evidence.alerts.length <= 5);
	check("fixHoldKey: one key per entry and fix time", MI.fixHoldKey(fixed, h3) === "hold:m1:2026-12-01T12:00:00.000Z");
	// Fix round 1 (I3): sightings count only after the later of the fix and the entry's writing.
	const later = view({ plans: ["p-fixplan0001"], at: new Date(FIX + 2 * DAY + 3600_000).toISOString() });
	const h3late = MI.fixHold(later, { byId: {} }, [report(before9), report(since3)], now, plansDone, FIX - 30 * DAY);
	check("fixHold (I3): an entry written after two of the three recurrences counts only the one after it (since_from = its writing)",
		h3late.since === 1 && h3late.verdict === "may-not-hold" && h3late.since_from === later.at, J(h3late));
	const reborn = view({ plans: ["p-fixplan0001"], at: new Date(FIX + 4 * DAY).toISOString() });
	check("fixHold (I3): a confirmed fix-hold draft's new entry (same match and plans, written after the recurrences) starts from zero: holding",
		MI.fixHold(reborn, { byId: {} }, [report(before9), report(since3)], now, plansDone, FIX - 30 * DAY).verdict === "holding");
	// Fix round 1 (I4): the batch being triaged counts on top of the snapshot.
	const snapAt = FIX + 5 * DAY, batchAt = FIX + 6 * DAY;
	const batch = [{ ...MI.alertOf({ duty: "hardware", text: "controller 72 C hot" }), at: batchAt }, { ...MI.alertOf({ duty: "logs", text: "x" }), at: batchAt }, { ...MI.alertOf({ duty: "hardware", text: "controller 70 C hot" }), at: snapAt - 1 }];
	const wb = MI.fixHoldWithBatch(h, fixed, batch, snapAt);
	check("fixHoldWithBatch (I4): a holding snapshot plus the batch's own fitting alert after the snapshot is may-not-hold, said in the words; alerts before the snapshot are not counted twice",
		wb.verdict === "may-not-hold" && wb.since === 1 && wb.in_batch === 1 && / 1 of them among the alerts below,/.test(MI.fixHoldWords(wb)) && MI.fixHoldWithBatch(h, fixed, [], snapAt) === h, MI.fixHoldWords(wb));
	// Unknowns: never 0 or holding from missing data.
	const no = MI.fixHold(view({}), { byId: {} }, [], now, plansDone);
	const unread = MI.fixHold(fixed, { byId: {} }, [], now, new Map());
	const gone = MI.fixHold(fixed, { byId: {} }, [], now, new Map([["p-fixplan0001", null]]));
	const failed = MI.fixHold(fixed, { byId: {} }, [], now, new Map([["p-fixplan0001", { status: "failed", finished: FIX }]]));
	const noRep = MI.fixHold(fixed, { byId: {} }, null, now, plansDone);
	const noPlans = MI.fixHold(fixed, { byId: {} }, [], now);
	check("fixHold: no plan ids is no-fix-plans; an unreadable or unknown plan, no done plan, unreadable reports or no plan records are unknown (never holding)",
		no.verdict === "no-fix-plans" && [unread, gone, failed, noRep, noPlans].every((x) => x.verdict === "unknown" && !!x.why), J([unread.why, gone.why, failed.why, noRep.why, noPlans.why]));
	const old = MI.fixHold(fixed, { byId: {} }, [], FIX + 100 * DAY, plansDone);
	check("fixHold: a fix older than the kept reports with nothing since is unknown (a quiet stretch nobody kept proves nothing)", old.verdict === "unknown" && /do not reach back to the fix/.test(old.why ?? "") && old.before_partial === true, J(old));
	// Review fix 1: the store's REAL start (reports switched on 2026-12-12), not the 90-day retention, bounds what is covered.
	const empty = MI.fixHold(fixed, { byId: {} }, [], now, plansDone);
	check("fixHold: no report kept at all and a done fix plan: unknown, never 'holding'", empty.verdict === "unknown" && empty.since === 0, J(empty));
	const lateStart = MI.fixHold(fixed, { byId: {} }, [report([Date.parse("2026-12-12T12:00:00Z")], { text: "something else" })], now, plansDone);
	check("fixHold: reports that start after the fix (oldest kept report 2026-12-12) with nothing since: unknown", lateStart.verdict === "unknown" && lateStart.before_partial === true, J(lateStart));
	const onSince = MI.fixHold(fixed, { byId: {} }, [report([Date.parse("2026-12-12T12:00:00Z")], { text: "something else" })], now, plansDone, FIX - 20 * DAY);
	const offSince = MI.fixHold(fixed, { byId: {} }, [report(before9)], now, plansDone, Date.parse("2026-12-12T00:00:00Z"));
	check("fixHold: coveredFrom (the reports' switch-on time) before the fix gives holding; after the fix gives unknown with the before-window partial",
		onSince.verdict === "holding" && !onSince.before_partial && offSince.verdict === "unknown" && offSince.before_partial === true, J([onSince, offSince]));
	// Review fix 2: sightings built from the ledger's REAL feed items: repeats carry the original text (a pattern-only entry
	// fits them), and the extra "rate doubled" item is not counted a second time.
	const doc = newLedger(), patOnly = view({ plans: ["p-fixplan0001"], match: { duty: "hardware", pattern: "controller * hot" } });
	const feed: any[] = [];
	const t0 = FIX + DAY;
	for (let k = 0; k < 4; k++) feed.push(...ledgerFeedItems(doc, "hardware", [{ level: "alert", text: `controller ${70 + k} C hot` }], t0 + k * 60_000, new Date(t0 + k * 60_000).toISOString()));
	const doubled = feed.filter((i) => /^recurring alert /.test(i.text)).length, repeats = feed.filter((i) => i.repeat === true).length;
	const real = MI.fixHold(patOnly, doc, [{ ...report([]), opened: FIX - 20 * DAY, items: feed }], now, plansDone);
	check("fixHold over real ledgerFeedItems: 4 sightings (3 marked repeat, at least one 'rate doubled' extra item) count 4 since, not more",
		repeats === 3 && doubled >= 1 && real.since === 4 && real.verdict === "may-not-hold", J({ repeats, doubled, real, texts: feed.map((i) => i.text) }));
	const ledger = { byId: { [FP_A]: { id: FP_A, duty: "hardware", scope: "host", pattern: "controller <n> C hot", last_seen: new Date(FIX + DAY).toISOString(), first_seen: new Date(FIX - DAY).toISOString(), count: 2, hours: {}, base_rate: 1, state: "open", triaged: 1 } } };
	const viaLedger = MI.fixHold(fixed, ledger, [report(before9)], now, plansDone);
	check("fixHold: a matching ledger entry seen after the fix (no kept report item) makes since at least 1: may-not-hold", viaLedger.verdict === "may-not-hold" && viaLedger.since === 1, J(viaLedger));
	const latest = MI.fixHold(view({ plans: ["p-fixplan0001", "p-fixplan0002"] }), { byId: {} }, [report([FIX + DAY])], now, new Map([...plansDone, ["p-fixplan0002", { status: "done", finished: FIX + 2 * DAY }]]));
	check("fixHold: the LAST fix plan's finish is the fix time (a sighting between two fixes counts before the second)", latest.verdict === "holding" && latest.before14d === 1 && latest.fixed_at === new Date(FIX + 2 * DAY).toISOString(), J(latest));
}

// ---- ambition 8: possibly obsolete -----------------------------------------------------------------------------------------
{
	const now = Date.parse("2026-12-13T12:00:00Z");
	const at = (days: number) => new Date(now - days * DAY).toISOString();
	const e181 = view({ id: "m1", at: at(181) }), e179 = MV.memoryFacts({ current: [{ id: "m2", kind: "entry", author: "owner", at: at(179), match: { duty: "hardware", pattern: "controller * hot" }, title: "t", cause: "c", fix: "f", plans: [], refs: [] }] }).entries[0];
	check("obsolete: an entry written 181 days ago with no match in the kept history is listed; one of 179 days is not", J(MI.obsolete([e181, e179], { byId: {} }, now, { reports: [] })) === J(["m1"]));
	check("obsolete: the last-match boundary: a match 179 days ago keeps it off, one 181 days ago does not",
		J(MI.obsolete([e181], { byId: {} }, now, { reports: [report([now - 179 * DAY])] })) === "[]" && J(MI.obsolete([e181], { byId: {} }, now, { reports: [report([now - 181 * DAY])] })) === J(["m1"]));
	check("obsolete: a match in a kept report within 180 days keeps it off the list; unreadable reports list nothing",
		J(MI.obsolete([e181], { byId: {} }, now, { reports: [report([now - 30 * DAY])] })) === "[]" && J(MI.obsolete([e181], { byId: {} }, now, {})) === "[]");
	const withPlan = view({ id: "m3", at: at(300), plans: ["p-fixplan0001"] });
	check("obsolete: a plan finished within 180 days keeps it off; one finished 200 days ago does not; an unreadable plan keeps it off",
		J(MI.obsolete([withPlan], { byId: {} }, now, { reports: [], plans: new Map([["p-fixplan0001", { status: "done", finished: now - 10 * DAY }]]) })) === "[]"
		&& J(MI.obsolete([withPlan], { byId: {} }, now, { reports: [], plans: new Map([["p-fixplan0001", { status: "done", finished: now - 200 * DAY }]]) })) === J(["m3"])
		&& J(MI.obsolete([withPlan], { byId: {} }, now, { reports: [], plans: new Map() })) === "[]");
}

// ---- ambition 2: citations checked in code ---------------------------------------------------------------------------------
{
	const fits = view({ id: "m4", match: { duty: "hardware", pattern: "controller * hot" } });
	const other = MV.memoryFacts({ current: [{ id: "m5", kind: "entry", author: "owner", at: "2026-12-01T00:00:00Z", match: { duty: "logs", pattern: "sshd principal" }, title: "t", cause: "c", fix: "f", plans: [], refs: [] }] }).entries[0];
	const alerts = [MI.alertOf({ duty: "hardware", text: "controller 71 C hot" })];
	const txt = "EVIDENCE: matches memory m4 and matches memory m99\nCAUSE: matches memory m5; contradicts memory m4 because the slot is cool";
	const c = MI.checkCitations(txt, ["m4", "m6"], [fits, other], alerts);
	check("checkCitations: a cited m99 that does not exist is removed; a cited entry whose match does not fit is removed; the fitting one is kept",
		J(c.kept) === J(["m4"]) && J(c.removed) === J([{ id: "m99", why: "not a current entry" }, { id: "m5", why: "its match does not fit this incident's alerts" }]), J(c));
	check("checkCitations: uncited = in the context, not cited", J(c.uncited) === J(["m6"]));
	const u = MI.checkCitations(txt, ["m4"], null, alerts);
	check("checkCitations: memory unreadable: every citation removed as unverifiable (fail closed), nothing counted as uncited", u.kept.length === 0 && u.removed.every((x) => x.why === "the memory could not be read to check it") && u.uncited.length === 0, J(u));
	check("contextIdsFor: the fitting entries in the broker's ranking (fingerprint first, newest first), at most five",
		J(MI.contextIdsFor([fits, view({ id: "m7", match: { fingerprints: [FP_A] } }), view({ id: "m8" })], [MI.alertOf({ duty: "hardware", text: "controller 71 C hot", fp: FP_A })])) === J(["m7", "m8", "m4"]));
}

// ---- ambition 3: grounded drafts --------------------------------------------------------------------------------------------
{
	const alerts = [MI.alertOf({ duty: "hardware", text: "controller 71 C hot", fp: FP_A })];
	const d = { match: { fingerprints: [FP_A] }, plans: ["p-fixplan0001"] };
	check("groundDraft: final plans and a match that fits an alert: ok", MI.groundDraft(d, { alerts, plans: plansDone }).ok === true);
	const pending = MI.groundDraft(d, { alerts, plans: new Map([["p-fixplan0001", { status: "pending", finished: null }]]) });
	check("groundDraft: a draft naming a pending plan is refused, naming the plan", !pending.ok && pending.why === "plan p-fixplan0001 has not finished (it is pending)", J(pending));
	const denied = MI.groundDraft(d, { alerts, plans: new Map([["p-fixplan0001", { status: "denied", finished: null }]]) });
	const failed = MI.groundDraft(d, { alerts, plans: new Map([["p-fixplan0001", { status: "failed", finished: FIX }]]) });
	check("groundDraft (minor 8): only done or failed plans: a denied one never ran; a failed one is accepted", !denied.ok && /never ran \(it is denied\)/.test(denied.why ?? "") && failed.ok === true, J(denied));
	const missing = MI.groundDraft(d, { alerts, plans: new Map([["p-fixplan0001", null]]) }), unread = MI.groundDraft(d, { alerts, plans: new Map() });
	const nofit = MI.groundDraft({ match: { duty: "logs", pattern: "nothing like it" }, plans: [] }, { alerts, plans: new Map() });
	const noinv = MI.groundDraft(d, undefined);
	// Review: the model sees "controller 71 C hot"; matching runs on the folded text, so a pattern with the number is refused,
	// with the hint to write * for it.
	const num = MI.groundDraft({ match: { duty: "hardware", pattern: "controller 71 C" }, plans: [] }, { alerts, plans: new Map() });
	check("groundDraft: a pattern with a literal number is refused with the * hint; the same pattern with * passes",
		!num.ok && /write \* for them/.test(num.why ?? "") && MI.groundDraft({ match: { duty: "hardware", pattern: "controller * C" }, plans: [] }, { alerts, plans: new Map() }).ok, J(num));
	check("groundDraft: a plan that does not exist, one that cannot be read, a match that fits no alert, and an unknown investigation are refused",
		/does not exist/.test(missing.why ?? "") && /could not be read/.test(unread.why ?? "") && /fits none/.test(nofit.why ?? "") && /not known/.test(noinv.why ?? ""), J([missing, unread, nofit, noinv]));

	// Through memory_draft: the tool refuses with the reason and sends nothing.
	const realFetch = globalThis.fetch;
	const posts: string[] = [], bodies: any[] = [];
	(globalThis as any).fetch = async (u: any, init: any = {}) => {
		if (/\/v1\/plans\/p-/.test(String(u))) return new Response(J({ id: "p-fixplan0001", status: "pending" }), { status: 200 });
		posts.push(String(u)); bodies.push(init.body ? JSON.parse(init.body) : null); return new Response(J({ id: "d1" }), { status: 201 });
	};
	try {
		const tool = (createMemoryTools({ url: "http://broker.invalid", token: "t" }, { nameOf: async () => "incident-hardware-host-1", alertsOf: () => alerts }) as any).tools[0];
		const args = { match: { fingerprints: [FP_A] }, title: "Controller hot", cause: "c", fix: "f", plans: ["p-fixplan0001"] };
		const r = await tool.execute(args, { conversationId: 5 });
		check("memory_draft: a draft naming a pending plan is refused with the reason, nothing sent", r.isError === true && /^not drafted: plan p-fixplan0001 has not finished/.test(r.output[0].text) && posts.length === 0, r.output[0].text);
		const r2 = await (createMemoryTools({ url: "http://broker.invalid", token: "t" }, { nameOf: async () => "incident-hardware-host-1" }) as any).tools[0].execute({ ...args, plans: [] }, { conversationId: 5 });
		check("memory_draft: without the investigation's alerts (not wired, or the agent restarted) it is refused, nothing sent", r2.isError === true && /alerts are not known/.test(r2.output[0].text) && posts.length === 0);
		const r3 = await tool.execute({ ...args, plans: [] }, { conversationId: 5 });
		check("memory_draft: grounded (no plans, the fingerprint is the alert's): sent once", !r3.isError && posts.length === 1 && /drafted d1/.test(r3.output[0].text), r3.output[0].text);
		check("memory_draft (fix round 1): the body carries the evidence (the investigation's fitting alert line, the plan ids) and no supersede fields",
			J(bodies[0]?.evidence) === J({ alerts: ["controller 71 C hot"], plans: [] }) && !("kind" in bodies[0]) && !("target" in bodies[0]), J(bodies[0]));
	} finally { globalThis.fetch = realFetch; }
}

// ---- ambition 4: contradiction drafts ---------------------------------------------------------------------------------------
{
	const e = view({ id: "m12", match: { fingerprints: [FP_A], duty: "hardware", pattern: "controller * hot" }, plans: ["p-fixplan0001"], refs: ["abc1234", "see a link"] });
	const d = MI.contradictionDraft(e, "the slot is cool <b>now</b>\u202e", { conversation: "incident-hardware-host-4", submission: 17 }, [MI.alertOf({ duty: "hardware", text: "controller 71 C hot", fp: FP_A }), MI.alertOf({ duty: "logs", text: "other" })]);
	check("contradictionDraft: a SUPERSEDE draft (top-level kind, target, triage's reason), the entry's own content, refs start with the target, evidence = fitting lines",
		d.kind === "supersede" && d.target === "m12" && d.reason === "Triage said the facts contradict m12: the slot is cool <b>now</b>" && d.refs[0] === "m12" && J(d.refs) === J(["m12", "abc1234"])
		&& d.title === "Controller hot" && d.cause === "PLANTEDCAUSE the slot sensor" && d.fix === "PLANTEDFIX wait" && J(d.evidence) === J({ alerts: ["controller 71 C hot"], plans: [] })
		&& J(d.source) === J({ conversation: "incident-hardware-host-4", submission: 17, by: "triage" }) && J(d.match) === J({ fingerprints: [FP_A], duty: "hardware", pattern: "controller * hot" }), J(d));
	// Both code-raised bodies pass the broker's OWN store as supersede drafts (broker/memory.ts createMemory, a scratch folder).
	const dir = mkdtempSync(join(tmpdir(), "t5-memory-insight-"));
	try {
		const store = createMemory(dir, { now: () => new Date("2026-12-13T12:00:00Z"), scrub: (t: string) => t, planExists: (id: string) => id === "p-fixplan0001" });
		const m1 = store.append("entry", { match: { duty: "hardware", pattern: "controller * hot" }, title: "Controller hot", cause: "c", fix: "f", plans: ["p-fixplan0001"], refs: [] } as any, { author: "claude-code" } as any);
		const ev = MV.memoryFacts({ current: [{ ...m1, prev: undefined, hash: undefined }] }).entries[0];
		const cd = MI.contradictionDraft(ev, "the slot reads cool", { conversation: "incident-hardware-host-4" });
		const a = store.addDraft({ match: cd.match, title: cd.title, cause: cd.cause, fix: cd.fix, plans: cd.plans, refs: cd.refs } as any, cd.source as any, { kind: cd.kind, target: cd.target, reason: cd.reason });
		check("broker store: the contradiction body is accepted as a supersede draft of m1 with its reason",
			a.kind === "supersede" && a.target === "m1" && a.reason === cd.reason && readFileSync(join(dir, "drafts.jsonl"), "utf8").split("\n").filter(Boolean).length === 1, J(a));
		const h1 = MI.fixHold(ev, { byId: {} }, [report([FIX - DAY, Date.parse("2026-12-13T12:30:00Z")])], Date.parse("2026-12-13T13:00:00Z"), plansDone, FIX - 30 * DAY); // after the entry's writing (12:00)
		const fb = MI.fixHoldDraft(ev, h1);
		const dir2 = mkdtempSync(join(tmpdir(), "t5-memory-insight-"));
		try {
			const s2 = createMemory(dir2, { now: () => new Date("2026-12-13T12:00:00Z"), scrub: (t: string) => t, planExists: (id: string) => id === "p-fixplan0001" });
			s2.append("entry", { match: { duty: "hardware", pattern: "controller * hot" }, title: "Controller hot", cause: "c", fix: "f", plans: ["p-fixplan0001"], refs: [] } as any, { author: "claude-code" } as any);
			const b = s2.addDraft({ match: fb.match, title: fb.title, cause: fb.cause, fix: fb.fix, plans: fb.plans, refs: fb.refs } as any, fb.source as any, { kind: fb.kind, target: fb.target, reason: fb.reason });
			check("broker store: the fix-hold body is accepted as a supersede draft of m1", b.kind === "supersede" && b.target === "m1" && h1.verdict === "may-not-hold", J([b, h1]));
		} finally { rmSync(dir2, { recursive: true, force: true }); }
	} finally { rmSync(dir, { recursive: true, force: true }); }

	// Through the reports tick: a checked contradiction files ONE draft; a removed citation is counted; the reason stays off the report.
	const T0 = Date.parse("2026-12-11T19:18:00Z"), MIN = 60_000;
	const mem = { current: [{ id: "m12", kind: "entry", author: "owner", at: "2026-12-01T00:00:00Z", match: { duty: "health", pattern: "does not answer" }, title: "t", cause: "c", fix: "f", plans: [], refs: [] }], drafts_open: 0 };
	const get = async (p: string): Promise<unknown> => (p === "/v1/plans" ? [] : p === "/v1/memory" ? mem : p === "/v1/autopilot" ? { recent: [] } : p === "/v1/guard" ? { findings: [] } : p.startsWith("/v1/availability/outages") ? { outages: [] } : p.startsWith("/v1/metrics") ? { series: [] } : {});
	let state: any = emptyReports();
	const answers = new Map(), cited = new Map(), citedSource = new Map(), drafts: any[] = [], logs: string[] = [];
	const contraPending = new Map(), keys = MI.memoryDraftKeys();
	let draftReply: () => Promise<unknown> = async () => ({ id: "d9" });
	const item = (t: number) => ({ at: new Date(t).toISOString(), duty: "health", level: "alert", text: "lab-a does not answer", scope: "lab-a", fp: "f1" });
	const tick = async (items: any[], now: number) => {
		state = await reportsTick({ state, mode: "on", items, windows: [], ledger: undefined, status: { health: { ok: false } }, get, post: async () => ({ written: true, ok: true }), vms: async () => ["lab-a"], since: T0 - 60 * MIN,
			answers, cited, citedSource, contraPending, draftKeys: keys, memoryDraft: async (b: any) => { const r = await draftReply(); drafts.push(b); return r; },
			askTriage: async (r: any) => { cited.set(r.id, MV.citations("CAUSE: contradicts memory m12 because PLANTEDREASON the host answers\nalso matches memory m77")); citedSource.set(r.id, { conversation: "incident-health-lab-a-1", submission: 33 }); return ["lab-a does not answer"]; },
			notifyMac: () => {}, log: (m: string) => logs.push(m), save: (s: any) => { state = s; }, dropped: [] } as any, now);
		await new Promise((r) => setImmediate(r));
	};
	await tick([item(T0)], T0);
	await tick([], T0 + 2 * MIN);
	const r: any = state.reports[0];
	check("reports: the contradiction passed the check and filed ONE supersede draft of m12 (top-level kind/target/reason, by triage, the incident conversation, the report's line as evidence)",
		drafts.length === 1 && drafts[0].kind === "supersede" && drafts[0].target === "m12" && /PLANTEDREASON/.test(drafts[0].reason) && J(drafts[0].evidence) === J({ alerts: ["lab-a does not answer"], plans: [] })
		&& J(drafts[0].source) === J({ conversation: "incident-health-lab-a-1", submission: 33, by: "triage" }) && contraPending.size === 0, J(drafts));
	check("reports: the removed citation (m77, not current) is counted with its fixed reason; the reason text never lands on the report",
		J(r?.insight?.memoryCited) === J([{ id: "m12", how: "contradicts" }]) && r?.insight?.memoryCheck?.removed === 1 && J(r.insight.memoryCheck.reasons) === J(["not a current entry"])
		&& J(r.insight.memoryDrafted) === J(["m12"]) && !J(state).includes("PLANTEDREASON"), J(r?.insight));
	const dv: any = reportDetailView({ mode: "on", state }, r.id);
	check("reports view: memoryCheck served as counts, ids and fixed words", J(dv?.memoryCheck) === J({ removed: 1, reasons: ["not a current entry"], uncited: [], checked: true }), J(dv?.memoryCheck));
	// A second answer (same or another report) contradicting m12 again: no second draft while the first may be open (I2).
	cited.set(r.id, MV.citations("contradicts memory m12 again"));
	await tick([], T0 + 3 * MIN);
	check("reports (I2): a contradiction draft is filed once per ENTRY while one may be open (key contra:m12, 14 days)", drafts.length === 1 && keys.has("contra:m12", T0 + 13 * 24 * 60 * MIN) && !keys.has("contra:m12", T0 + 15 * 24 * 60 * MIN));
}

// ---- fileDraft and the fix-hold suggestions (fix round 1: the filing logic, unit-tested) ------------------------------------
{
	// Final fix wave M5: the broker's 409s carry a machine reason (brokerPost puts it on the error); fileDraft keys on it.
	const err = (status: number, message: string, reason?: string) => Object.assign(new Error(message), { status, ...(reason ? { reason } : {}) });
	const run = async (fail: unknown, open: number | null = 3) => {
		const keys = MI.memoryDraftKeys(), logs: string[] = [], ctx = { keys, post: async () => { if (fail) throw fail; return { id: "d1" }; }, log: (m: string) => logs.push(m), now: 1000, open: { count: open } };
		const r = await MI.fileDraft({} as any, "k", ctx);
		return { r, marked: keys.has("k", 1000), open: ctx.open.count, logs };
	};
	const ok = await run(null), full = await run(err(409, "broker: 20 drafts are already open (at most 20)", "open_limit")), covered = await run(err(409, "broker: a supersede draft for m3 is already open", "target_open"));
	const fp = await run(err(409, "broker: draft d4 is already open for this fingerprint", "fingerprint_open")), bad = await run(err(400, "broker: no plan p-x")), down = await run(err(503, "broker: memory writes are refused"));
	const local = await run(null, 20);
	// The words alone no longer decide (an older broker without a reason, or a reworded text): a 409 without a known reason is
	// "no room now", never filed or covered.
	const wordsOnly = await run(err(409, "broker: a supersede draft for m3 is already open")), oddReason = await run(err(409, "broker: x", "something_new"));
	check("fileDraft (M5): accepted = filed, marked, the open count goes up; open_limit = full, NOT marked; target_open = covered, marked; fingerprint_open = clash, NOT marked (never 'a supersede draft waits')",
		ok.r === "filed" && ok.marked && ok.open === 4 && full.r === "full" && !full.marked && full.open === 20 && covered.r === "covered" && covered.marked && fp.r === "clash" && !fp.marked && fp.open === 3, J([ok, full, covered, fp]));
	check("fileDraft (M5): a 409 is told apart by its reason, never its words: the same text without a reason, or an unknown reason, is full and NOT marked",
		wordsOnly.r === "full" && !wordsOnly.marked && oddReason.r === "full" && !oddReason.marked, J([wordsOnly, oddReason]));
	check("fileDraft: 400 = refused, marked, one log line; 503 = failed, NOT marked; 20 open counted locally = full, nothing sent", bad.r === "refused" && bad.marked && bad.logs.length === 1 && down.r === "failed" && !down.marked && local.r === "full" && !local.marked);
	// The suggestions loop: two entries may not hold; the broker has room for one more draft.
	const now = Date.parse("2026-12-13T12:00:00Z");
	const e1 = view({ id: "m1", plans: ["p-fixplan0001"] }), e2 = view({ id: "m2", plans: ["p-fixplan0001"] });
	const reps = [report([FIX - DAY, FIX + DAY])];
	const byId = MI.entryInsights([e1, e2], { ledger: { byId: {} }, reports: reps, plans: plansDone, now, coveredFrom: FIX - 30 * DAY });
	const posts: any[] = [];
	const keys = MI.memoryDraftKeys();
	const ctx = { keys, post: async (b: any) => { if (posts.length >= 1) throw err(409, "broker: 20 drafts are already open (at most 20)", "open_limit"); posts.push(b); return {}; }, log: () => {}, now, open: { count: 19 } };
	const out = await MI.fileFixHoldSuggestions([e1, e2], byId, reps, ctx);
	check("fileFixHoldSuggestions: one supersede per entry whose fix may not hold; at 20 open (counted locally) the rest waits unmarked",
		J(out) === J({ m1: "filed", m2: "full" }) && posts.length === 1 && posts[0].target === "m1" && keys.has(MI.fixHoldKey(e1, byId.m1.hold), now) && !keys.has(MI.fixHoldKey(e2, byId.m2.hold), now), J(out));
	const again = await MI.fileFixHoldSuggestions([e1, e2], byId, reps, { ...ctx, open: { count: 5 }, post: async (b: any) => { posts.push(b); return {}; } });
	check("fileFixHoldSuggestions: the next tick skips the filed one and files the waiting one", J(again) === J({ m1: "skipped", m2: "filed" }) && posts.length === 2 && posts[1].target === "m2");
	// The key file.
	const dir = mkdtempSync(join(tmpdir(), "t5-memory-keys-"));
	try {
		const f = join(dir, "keys.json"), k1 = MI.draftKeysAt(f);
		k1.add("hold:m1:x", 1000); k1.add("contra:m2", 1000, 500);
		const k2 = MI.draftKeysAt(f);
		const { statSync } = await import("node:fs");
		check("draftKeysAt: keys survive a reload (a restart); a timed key expires; the file is mode 600; an unreadable file starts empty",
			k2.has("hold:m1:x", 9e12) && k2.has("contra:m2", 1400) && !k2.has("contra:m2", 1600) && (statSync(f).mode & 0o777) === 0o600 && !MI.draftKeysAt(join(dir, "missing.json")).has("hold:m1:x", 0));
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- the context line, the console, the digest ------------------------------------------------------------------------------
{
	const cfg = { url: "http://broker.invalid", token: "t" };
	const mem = { current: [{ id: "m4", kind: "entry", author: "owner", at: "2026-12-01T00:00:00Z", match: { duty: "hardware", pattern: "controller * hot" }, title: "Controller hot", cause: "c", fix: "f", plans: ["p-fixplan0001"], refs: [] }], drafts_open: 0 };
	const get = async (_b: unknown, v: string) => (v.startsWith("memory?match=") ? mem : v === "lock" ? { held: false } : v === "plans" ? [] : v.startsWith("log") ? { entries: [] } : { findings: [] });
	const ctx = await triageContext(cfg as any, [{ at: "2026-12-13T10:00:00Z", duty: "hardware", text: "controller 71 C hot" }], null, get as any, undefined, (id: string) => (id === "m4" ? "fix check (computed from the kept reports): 9 in the 14 days before the fix (2026-12-01), 0 since\nFAKE LINE" : undefined));
	const line = ctx.split("\n").find((l) => l.startsWith("m4 ")) ?? "";
	check("context: the fix check rides on its entry's own line (flattened: no second line can be forged)", line.endsWith("| fix check (computed from the kept reports): 9 in the 14 days before the fix (2026-12-01), 0 since FAKE LINE") && !ctx.split("\n").includes("FAKE LINE"), line);
	const ctx0 = await triageContext(cfg as any, [{ at: "2026-12-13T10:00:00Z", duty: "hardware", text: "controller 71 C hot" }], null, get as any);
	check("context: without the figures (eval, older wiring) the line is as before", (ctx0.split("\n").find((l) => l.startsWith("m4 ")) ?? "").endsWith("| plans: p-fixplan0001"));

	const now = Date.parse("2026-12-13T12:00:00Z");
	const entries = MV.memoryFacts(mem).entries;
	const insights = MI.entryInsights(entries, { ledger: { byId: {} }, reports: [report([FIX - DAY]), report([FIX + DAY], { insight: { memoryCited: [{ id: "m4", how: "contradicts" }] } })], plans: plansDone, now });
	const cv: any = consoleMemory(mem, { at: now, byId: insights });
	check("console: each entry carries its computed figures (verdict, counts, words, contradicted reports) and the time they were computed",
		cv.entries[0].insight?.verdict === "may-not-hold" && cv.entries[0].insight.since === 1 && /may not hold/.test(cv.entries[0].insight.words) && cv.entries[0].insight.contradicted_in.length === 1 && cv.insight_at === new Date(now).toISOString(), J(cv.entries[0]));
	check("console: supersede_filed passes through (the tab says a draft waits only then)", cv.entries[0].insight.supersede_filed === false);
	check("console: without figures the view is as before", !("insight" in consoleMemory(mem).entries[0]) && !("insight_at" in consoleMemory(mem)));

	// Digest: ids and counts only, never cause or fix text.
	const planted = MV.memoryFacts({ current: [
		{ id: "m7", kind: "entry", author: "owner", at: "2026-12-12T15:00:00Z", match: { duty: "hardware", pattern: "PLANTEDPATTERN" }, title: "PLANTEDTITLE", cause: "PLANTEDCAUSE", fix: "PLANTEDFIX", plans: [], refs: [] },
		{ id: "m9", kind: "supersede", target: "m8", author: "claude-code", at: "2026-12-01T00:00:00Z", match: { fingerprints: [FP_A] }, title: "PLANTEDTITLE", cause: "PLANTEDCAUSE", fix: "PLANTEDFIX", plans: [], refs: [] }] }).entries;
	const from = Date.parse("2026-12-12T09:00:00Z"), to = Date.parse("2026-12-13T09:00:00Z");
	const reps = [report([from + 3600_000], { insight: { memoryCited: [{ id: "m7", how: "matches" }, { id: "m9", how: "contradicts" }], memoryCheck: { removed: 2, reasons: [], uncited: ["m7"], checked: true } } })];
	const facts = MI.memoryDigestFacts({ current: planted, drafts_open: 3, retracts: [{ id: "m10", at: "2026-12-12T20:00:00Z" }, { id: "m6", at: "2026-11-01T00:00:00Z" }], reports: reps,
		insights: { m7: { hold: { before14d: 0, since: 2, verdict: "may-not-hold", fixed_at: null }, obsolete: false, contradicted_in: [], cited_in: 1 }, m9: { hold: { before14d: 0, since: 0, verdict: "no-fix-plans", fixed_at: null }, obsolete: true, contradicted_in: [], cited_in: 1 } } }, from, to);
	check("memoryDigestFacts: added in the window, retracted in the window, cited, contradicted, uncited and removed counts, drafts, may-not-hold, obsolete",
		J(facts) === J({ added: ["m7"], retracted: ["m10"], cited: ["m7"], contradicted: ["m9"], uncited: 1, removed: 2, drafts_open: 3, may_not_hold: ["m7"], obsolete: ["m9"] }), J(facts));
	const d = buildDigest("daily", from, to, { memory: facts } as any, to);
	const sec = d.sections.memory;
	check("digest: the Memory section has ids and counts only (no title, cause, fix or pattern text)", !!sec && !J(sec).includes("PLANTED") && J(sec.lines) === J([
		"Memory: 1 added (m7); 1 retracted (m10).",
		"Cited by incident reports: 1 matched (m7), 1 contradicted (m9); an estimated 1 given in context but not cited; 2 citations removed by the check.",
		"Drafts waiting for your Touch ID: 3.",
		"Fixes that may not hold (computed from the kept reports): 1 entry (m7).",
		"Possibly obsolete (at least 180 days old, every plan older, no match in the kept history: reports 90 days, ledger 30 days; never retracted by itself): 1 entry (m9).",
	]), J(sec?.lines));
	const unk = buildDigest("daily", from, to, { memory: { ...facts, retracted: null, drafts_open: null } } as any, to).sections.memory!;
	check("digest: an unknown retract count and drafts are said as unknown, never 0", (unk.lines[0] as string).endsWith("retracted unknown.") && unk.lines[2] === "Drafts waiting for your Touch ID: unknown.", J(unk.lines));
	check("digest: an unreadable memory is ONE line; no source gives no section", J(buildDigest("daily", from, to, { memory: { unreadable: "the broker could not give the incident memory now" } } as any, to).sections.memory?.lines) === J(["Could not read the incident memory: the broker could not give the incident memory now."])
		&& buildDigest("daily", from, to, {} as any, to).sections.memory === undefined);
	const v: any = digestConsoleView({ ...d, id: "2026-12-13" } as any);
	const vs = (v?.sections ?? []).find((s: any) => s.key === "memory");
	check("digest view: the section is shown last, labelled Incident memory", !!vs && vs.label === "Incident memory" && v.sections[v.sections.length - 1].key === "memory", J(v?.sections?.map((s: any) => s.key)));
	check("retractsOf / idsToProbe: retract records from history answers; the ids not current up to the highest known",
		J(MI.retractsOf([{ history: [{ id: "m2", kind: "entry", at: "2026-12-01T00:00:00Z" }, { id: "m3", kind: "retract", target: "m2", at: "2026-12-12T10:00:00Z" }] }, { history: [] }, null])) === J([{ id: "m3", at: "2026-12-12T10:00:00.000Z" }])
		&& J(MI.idsToProbe(planted, 0)) === J(["m1", "m2", "m3", "m4", "m5", "m6", "m8"]) && MI.idsToProbe(planted, 0, 3) === null);
}

// ---- parity with the broker's own matching() (broker/memory.ts imports only node built-ins and canonical.ts, itself node:crypto) ----
{
	const dir = mkdtempSync(join(tmpdir(), "t5-memory-parity-"));
	try {
		const store = createMemory(dir, { now: () => new Date("2026-12-13T12:00:00Z"), scrub: (t: string) => t, planExists: () => true });
		const add = (match: Record<string, unknown>) => store.append("entry", { match, title: "t", cause: "c", fix: "f", plans: [], refs: [] } as any, { author: "claude-code" } as any);
		add({ duty: "hardware", pattern: "controller * hot" }); add({ duty: "hardware", pattern: "controller * hot", subject: "lab-a" }); add({ fingerprints: [FP_A] });
		add({ duty: "logs", pattern: "principal" }); add({ duty: "hardware", pattern: "fan" }); add({ duty: "hardware", pattern: "controller", subject: "host" }); add({ fingerprints: [FP_B], duty: "logs", pattern: "never" });
		const current = MV.memoryFacts({ current: store.current() }).entries;
		const samples = [
			[{ duty: "hardware", text: "controller 71 C hot", fp: "", scope: "lab-a" }], [{ duty: "hardware", text: "controller 71 C hot", fp: FP_A }],
			[{ duty: "logs", text: "certificate does not contain an authorized principal", fp: FP_B }], [{ duty: "HARDWARE", text: "Fan 3 failed", scope: "host" }, { duty: "hardware", text: "controller warm", scope: "lab-b" }],
		];
		const mismatch: unknown[] = [];
		for (const al of samples) {
			const agent = MI.contextIdsFor(current, al.map((a: any) => MI.alertOf(a)));
			const broker = store.matching(al.map((a: any) => { const x = MI.alertOf(a); return { duty: x.duty, text: x.text, fingerprint: x.fingerprint, subject: x.subject }; })).map((e: any) => e.id);
			if (J(agent) !== J(broker)) mismatch.push({ al, agent, broker });
		}
		check("parity (minor 7): contextIdsFor picks and ranks exactly as the broker's createMemory().matching on every sample", mismatch.length === 0, J(mismatch));
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- the prompt version moves on purpose (fix round 1) -----------------------------------------------------------------------
{
	const { promptVersion } = await import("../eval/replay.ts");
	const { triageInstructions, FIX_CHECK_LINE_TEXT } = await import("../src/triage-prompt.ts");
	check("prompt version: the fix-check line is in the triage instructions, so the version is no longer the pre-Task-5 5c72a8557f5e",
		triageInstructions().includes(FIX_CHECK_LINE_TEXT) && promptVersion() !== "5c72a8557f5e" && /^[0-9a-f]{12}$/.test(promptVersion()), promptVersion());
}

// ---- main.ts wiring (main.ts cannot be imported: it starts the agent; its source is read instead) --------------------------
{
	const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
	const at = (re: RegExp) => src.search(re);
	check("main.ts: the investigation's alerts are kept for memory_draft's grounding (bounded) and passed as alertsOf",
		/investigationAlerts\.set\(name, ctxAlerts\.map\(alertOf\)\)/.test(src) && /INVESTIGATIONS_KEPT/.test(src) && /alertsOf: \(c\) => investigationAlerts\.get\(c\)/.test(src));
	check("main.ts: the reports tick gets citedSource and memoryDraft (POST memory/drafts); reportAnswer gets the incident conversation",
		/cited: reportCited, citedSource: reportCitedSource,/.test(src) && /memoryDraft: \(body\) => brokerPost\(cfg, "memory\/drafts", body\), contraPending, draftKeys: memoryKeys,/.test(src) && /reportAnswer\(rep, id, r, rec\.conv\)/.test(src));
	check("main.ts: the insight tick reads plans with the all-entries cap and cache, the reports' switch-on floor (also given to the digest), and files through fileFixHoldSuggestions with the open count",
		/PLAN_READS_ALL_MAX, memoryPlanCache\)/.test(src) && /coveredFrom: reportsCoveredFrom\(\)/.test(src) && /reportsSince: \(\) => reportsCoveredFrom\(\), planCache: memoryPlanCache/.test(src)
		&& /await fileFixHoldSuggestions\(f\.entries, byId, reports, \{ keys: memoryKeys, post: \(body\) => brokerPost\(cfg, "memory\/drafts", body\), log, now, open: \{ count: f\.drafts_open \} \}\)/.test(src));
	check("main.ts (I4): the triage context's fix words count the batch's own alerts (fixHoldWithBatch over the batch, after the snapshot)",
		/const batchSightings = ctxAlerts\.map\(\(a\) => \(\{ \.\.\.alertOf\(a\), at: Date\.parse\(a\.at\) \}\)\)/.test(src) && /fixHoldWithBatch\(x\.hold, entry, batchSightings, memoryInsightNow!\.at\)/.test(src));
	check("main.ts: the new module-level state is declared before the first timer or server that can use it, with no top-level await in between",
		at(/^const investigationAlerts/m) < at(/^registry\.install\(createMemoryTools/m) && at(/^let memoryInsightNow/m) < at(/^setTimeout\(\(\) => \{ memoryInsightTick/m)
		&& at(/^let memoryInsightNow/m) < at(/^createServer\(/m) && at(/^const reportCitedSource/m) < at(/^createServer\(/m)
		&& at(/^const memoryPlanCache/m) < at(/^const digests = createDigests/m) && at(/^const memoryKeys/m) < at(/^createServer\(/m) && at(/^const contraPending/m) < at(/^createServer\(/m)
		&& !/^await /m.test(src.slice(at(/^const ui = createUi/m), at(/^createServer\(/m))));
}

// ---- digest-wire: the memory source read from stub broker routes -----------------------------------------------------------
{
	const { readSources } = await import("../src/digest-wire.ts");
	const from = Date.parse("2026-12-12T09:00:00Z"), to = Date.parse("2026-12-13T09:00:00Z");
	const cur = [{ id: "m3", kind: "supersede", target: "m1", author: "owner", at: "2026-12-12T10:00:00Z", match: { duty: "hardware", pattern: "controller * hot" }, title: "PLANTEDTITLE", cause: "PLANTEDCAUSE", fix: "PLANTEDFIX", plans: ["p-fixplan0001"], refs: [] }];
	const hist: Record<string, unknown> = {
		m1: { history: [{ id: "m1", kind: "entry", at: "2026-12-01T00:00:00Z" }, { id: "m3", kind: "supersede", target: "m1", at: "2026-12-12T10:00:00Z" }] },
		m2: { history: [{ id: "m2", kind: "entry", at: "2026-12-02T00:00:00Z" }, { id: "m4", kind: "retract", target: "m2", at: "2026-12-12T12:00:00Z" }] },
		m4: { history: [{ id: "m2", kind: "entry", at: "2026-12-02T00:00:00Z" }, { id: "m4", kind: "retract", target: "m2", at: "2026-12-12T12:00:00Z" }] },
	};
	const asked: string[] = [];
	const broker = async (p: string) => {
		asked.push(p);
		if (p === "memory") return { current: cur, drafts_open: 1 };
		const h = /^memory\?history=(m\d+)$/.exec(p);
		if (h) return hist[h[1]] ?? { history: [] };
		if (p === "plans/p-fixplan0001") return { id: "p-fixplan0001", status: "done", job: { finished: "2026-12-01T12:00:00Z" } };
		throw Object.assign(new Error("not stubbed"), { status: 503 });
	};
	const src: any = await readSources({ broker, reports: async () => [report([Date.parse("2026-12-12T11:00:00Z")])], ledger: async () => ({ byId: {} }), duties: async () => ({}), model: async () => [], now: () => to, dir: "/nonexistent", log: () => {} } as any, from, to);
	check("digest-wire: the memory source reads /v1/memory, the chains of the ids not current (then upwards to the first empty one) and the plans; ids and counts only",
		J(src.memory) === J({ added: ["m3"], retracted: ["m4"], cited: [], contradicted: [], uncited: 0, removed: 0, drafts_open: 1, may_not_hold: ["m3"], obsolete: [] }) && !J(src.memory).includes("PLANTED")
		&& asked.includes("memory?history=m2") && asked.includes("memory?history=m4") && asked.includes("memory?history=m5") && !asked.includes("memory?history=m6"), J([src.memory, asked.filter((a) => a.startsWith("memory"))]));
	const bad: any = await readSources({ broker: async (p: string) => { if (p === "memory") return { nope: 1 }; throw new Error("x"); }, reports: async () => [], ledger: async () => ({ byId: {} }), duties: async () => ({}), model: async () => [], now: () => to, dir: "/nonexistent", log: () => {} } as any, from, to);
	check("digest-wire: a malformed memory answer is unreadable with the fixed words", J(bad.memory) === J({ unreadable: MV.UNAVAILABLE }), J(bad.memory));
}

if (fails) { console.log(`${fails} FAILED`); process.exit(1); }
console.log("ALL PASS");
