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
	// The suggestion: a DRAFT for the owner through the agent's draft route (by triage), never an alert.
	const d = MI.fixHoldDraft(fixed, h3), body = MI.draftRouteBody(d);
	check("fixHoldDraft: a draft through the draft route with source.by \"triage\", the target id first in refs, the computed figures in the cause",
		body.source.by === "triage" && body.source.conversation === MI.FIX_CHECK_SOURCE && !("kind" in body.source) && !("target" in body.source) && body.refs[0] === "m1"
		&& body.title === "Fix may not hold: Controller hot" && body.cause.startsWith("Computed by the agent from the kept incident reports: m1's match fired 3 times since its last fix plan finished (2026-12-01), 9 in the 14 days before.")
		&& J(body.match) === J({ duty: "hardware", pattern: "controller * hot" }) && J(body.plans) === J(["p-fixplan0001"]) && d.source.kind === "fix-check" && d.source.target === "m1", J(body));
	check("fixHoldDraft: the body passes the agent's own draft limits (title <= 100, cause <= 1,000)", body.title.length <= MV.TITLE_MAX && body.cause.length <= MV.CAUSE_MAX);
	check("fixHoldKey: one key per entry and fix time", MI.fixHoldKey(fixed, h3) === "hold:m1:2026-12-01T12:00:00.000Z");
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
	const posts: string[] = [];
	(globalThis as any).fetch = async (u: any, init: any = {}) => {
		if (/\/v1\/plans\/p-/.test(String(u))) return new Response(J({ id: "p-fixplan0001", status: "pending" }), { status: 200 });
		posts.push(String(u)); return new Response(J({ id: "d1" }), { status: 201 });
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
	} finally { globalThis.fetch = realFetch; }
}

// ---- ambition 4: contradiction drafts ---------------------------------------------------------------------------------------
{
	const e = view({ id: "m12", match: { fingerprints: [FP_A], duty: "hardware", pattern: "controller * hot" }, plans: ["p-fixplan0001"], refs: ["abc1234", "see a link"] });
	const d = MI.contradictionDraft(e, "the slot is cool <b>now</b>‮", { conversation: "incident-hardware-host-4", submission: 17 });
	check("contradictionDraft: a supersede draft that keeps the target id (source, refs first, title), the reason in the cause as text, the entry's match, fix and plans",
		d.source.kind === "supersede" && d.source.target === "m12" && d.refs[0] === "m12" && J(d.refs) === J(["m12", "abc1234"]) && d.title === "Contradicted: Controller hot"
		&& d.cause.startsWith("Triage said the facts contradict m12: the slot is cool <b>now</b>") && !d.cause.includes("‮") && d.fix === "PLANTEDFIX wait"
		&& J(d.match) === J({ fingerprints: [FP_A], duty: "hardware", pattern: "controller * hot" }) && J(d.plans) === J(["p-fixplan0001"]) && d.source.submission === 17 && d.source.by === "triage", J(d));
	const body = MI.draftRouteBody(d);
	check("draftRouteBody: the route's body (source: conversation, submission, by only)", J(body.source) === J({ conversation: "incident-hardware-host-4", submission: 17, by: "triage" }));
	// Review: both code-raised bodies pass the broker's OWN store (broker/memory.ts createMemory.addDraft, a scratch folder).
	const dir = mkdtempSync(join(tmpdir(), "t5-memory-insight-"));
	try {
		const store = createMemory(dir, { now: () => new Date("2026-12-13T12:00:00Z"), scrub: (t: string) => t, planExists: (id: string) => id === "p-fixplan0001" });
		const h3 = MI.fixHold(view({ id: "m12", plans: ["p-fixplan0001"] }), { byId: {} }, [report([FIX - DAY, FIX + DAY])], Date.parse("2026-12-13T12:00:00Z"), plansDone);
		const fb = MI.draftRouteBody(MI.fixHoldDraft(e, h3));
		const a = store.addDraft({ match: body.match, title: body.title, cause: body.cause, fix: body.fix, plans: body.plans, refs: body.refs } as any, body.source as any);
		const b = store.addDraft({ match: { duty: "hardware", pattern: "controller * hot" }, title: fb.title, cause: fb.cause, fix: fb.fix, plans: fb.plans, refs: fb.refs } as any, fb.source as any);
		check("broker store: the contradiction and fix-check draft bodies are accepted as drafts (d1, d2) with their text intact",
			a.id === "d1" && b.id === "d2" && a.refs[0] === "m12" && b.title.startsWith("Fix may not hold:") && readFileSync(join(dir, "drafts.jsonl"), "utf8").split("\n").filter(Boolean).length === 2, J([a.title, b.title]));
	} finally { rmSync(dir, { recursive: true, force: true }); }

	// Through the reports tick: a checked contradiction files ONE draft; a removed citation is counted; the reason stays off the report.
	const T0 = Date.parse("2026-12-11T19:18:00Z"), MIN = 60_000;
	const mem = { current: [{ id: "m12", kind: "entry", author: "owner", at: "2026-12-01T00:00:00Z", match: { duty: "health", pattern: "does not answer" }, title: "t", cause: "c", fix: "f", plans: [], refs: [] }], drafts_open: 0 };
	const get = async (p: string): Promise<unknown> => (p === "/v1/plans" ? [] : p === "/v1/memory" ? mem : p === "/v1/autopilot" ? { recent: [] } : p === "/v1/guard" ? { findings: [] } : p.startsWith("/v1/availability/outages") ? { outages: [] } : p.startsWith("/v1/metrics") ? { series: [] } : {});
	let state: any = emptyReports();
	const answers = new Map(), cited = new Map(), citedSource = new Map(), drafts: any[] = [], logs: string[] = [];
	const item = (t: number) => ({ at: new Date(t).toISOString(), duty: "health", level: "alert", text: "lab-a does not answer", scope: "lab-a", fp: "f1" });
	const tick = async (items: any[], now: number) => {
		state = await reportsTick({ state, mode: "on", items, windows: [], ledger: undefined, status: { health: { ok: false } }, get, post: async () => ({ written: true, ok: true }), vms: async () => ["lab-a"], since: T0 - 60 * MIN,
			answers, cited, citedSource, memoryDraft: async (b: any) => { drafts.push(b); return { id: "d9" }; },
			askTriage: async (r: any) => { cited.set(r.id, MV.citations("CAUSE: contradicts memory m12 because PLANTEDREASON the host answers\nalso matches memory m77")); citedSource.set(r.id, { conversation: "incident-health-lab-a-1", submission: 33 }); return ["lab-a does not answer"]; },
			notifyMac: () => {}, log: (m: string) => logs.push(m), save: (s: any) => { state = s; }, dropped: [] } as any, now);
		await new Promise((r) => setImmediate(r));
	};
	await tick([item(T0)], T0);
	await tick([], T0 + 2 * MIN);
	const r: any = state.reports[0];
	check("reports: the contradiction passed the check and filed ONE supersede draft for m12 (by triage, the incident conversation, refs start with m12)",
		drafts.length === 1 && drafts[0].refs[0] === "m12" && J(drafts[0].source) === J({ conversation: "incident-health-lab-a-1", submission: 33, by: "triage" }) && drafts[0].cause.includes("PLANTEDREASON"), J(drafts));
	check("reports: the removed citation (m77, not current) is counted with its fixed reason; the reason text never lands on the report",
		J(r?.insight?.memoryCited) === J([{ id: "m12", how: "contradicts" }]) && r?.insight?.memoryCheck?.removed === 1 && J(r.insight.memoryCheck.reasons) === J(["not a current entry"])
		&& J(r.insight.memoryDrafted) === J(["m12"]) && !J(state).includes("PLANTEDREASON"), J(r?.insight));
	const dv: any = reportDetailView({ mode: "on", state }, r.id);
	check("reports view: memoryCheck served as counts, ids and fixed words", J(dv?.memoryCheck) === J({ removed: 1, reasons: ["not a current entry"], uncited: [], checked: true }), J(dv?.memoryCheck));
	// A second answer for the same report contradicting m12 again: no second draft.
	cited.set(r.id, MV.citations("contradicts memory m12 again"));
	await tick([], T0 + 3 * MIN);
	check("reports: a contradiction draft is filed once per entry per report", drafts.length === 1);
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
		"Cited by incident reports: 1 matched (m7), 1 contradicted (m9); 1 given in context but not cited; 2 citations removed by the check.",
		"Drafts waiting for your Touch ID: 3.",
		"Fixes that may not hold (computed from the kept reports): 1 entry (m7).",
		"Possibly obsolete (no match in the kept history for 180 days; never retracted by itself): 1 entry (m9).",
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

// ---- main.ts wiring (main.ts cannot be imported: it starts the agent; its source is read instead) --------------------------
{
	const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
	const at = (re: RegExp) => src.search(re);
	check("main.ts: the investigation's alerts are kept for memory_draft's grounding (bounded) and passed as alertsOf",
		/investigationAlerts\.set\(name, ctxAlerts\.map\(alertOf\)\)/.test(src) && /INVESTIGATIONS_KEPT/.test(src) && /alertsOf: \(c\) => investigationAlerts\.get\(c\)/.test(src));
	check("main.ts: the reports tick gets citedSource and memoryDraft (POST memory/drafts); reportAnswer gets the incident conversation",
		/cited: reportCited, citedSource: reportCitedSource,/.test(src) && /memoryDraft: \(body\) => brokerPost\(cfg, "memory\/drafts", body\)/.test(src) && /reportAnswer\(rep, id, r, rec\.conv\)/.test(src));
	check("main.ts: the insight tick reads plans with the all-entries cap, uses the reports' switch-on time, skips at 20 open drafts, marks 400/422 final",
		/PLAN_READS_ALL_MAX\)/.test(src) && /coveredFrom: reportsSide\.since/.test(src) && /f\.drafts_open >= 20\) break/.test(src) && /st === 400 \|\| st === 422/.test(src));
	check("main.ts: the new module-level state is declared before the first timer or server that can use it, with no top-level await in between",
		at(/^const investigationAlerts/m) < at(/^registry\.install\(createMemoryTools/m) && at(/^let memoryInsightNow/m) < at(/^setTimeout\(\(\) => \{ memoryInsightTick/m)
		&& at(/^let memoryInsightNow/m) < at(/^createServer\(/m) && at(/^const reportCitedSource/m) < at(/^createServer\(/m)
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
