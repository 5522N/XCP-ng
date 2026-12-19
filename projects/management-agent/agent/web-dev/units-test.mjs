// units-test.mjs: DEV ONLY. Node unit checks of the console's import-clean (pure) web modules, no browser (Atlas phase 2; spec
// "Import-clean modules for Node tests"). It starts with chat-logic.js (Task 9: following(), the pill and return-point labels, the
// anchor arithmetic, the switcher's "new activity" rule, the entries/live subscriber registry) and grows in Tasks 11-13. Since Task 15
// it also runs richtext-units-test.mjs and chartblock-units-test.mjs (each still runs alone too) and checks chartblock's scope hook.
//
//   node projects/management-agent/agent/web-dev/units-test.mjs      (exit code = number of failures)
//
// Only modules that touch no DOM, timer or storage at import may be imported here (they import nothing but other such modules).

const L = await import("../web/chat-logic.js");
let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };

// ---- following(): within 48 px of the bottom ---------------------------------------------------------------------------------
check("following: 48 px from the bottom is following (952, 400, 1400)", L.following(952, 400, 1400) === true);
check("following: 100 px from the bottom is not (900, 400, 1400)", L.following(900, 400, 1400) === false);
check("following: exactly at the bottom", L.following(1000, 400, 1400) === true);
check("following: content shorter than the box always follows", L.following(0, 400, 120) === true);
check("following: 49 px up is not following", L.following(951, 400, 1400) === false);
check("following: a fractional scrollTop (zoom) at the bottom still follows", L.following(999.5, 400, 1400) === true);
check("following: non-numbers are treated as following (no box yet)", L.following(undefined, undefined, undefined) === true);

// ---- labels --------------------------------------------------------------------------------------------------------------------
check("pill label: '5 new ↓'", L.pillLabel(5) === "5 new ↓", L.pillLabel(5));
check("pill label: '1 new ↓'", L.pillLabel(1) === "1 new ↓");
check("return-point label: '↑ back to #42'", L.returnLabel(42) === "↑ back to #42", L.returnLabel(42));
check("load-earlier label names the first entry shown", L.earlierLabel(251) === "load earlier entries (before #251)", L.earlierLabel(251));

// ---- anchoring: the scrollTop that puts an entry back at its old offset ----------------------------------------------------------
// anchorScrollTop(scrollTop now, the entry's offset from the box's top now, its offset before) → the new scrollTop
check("anchor: a 100-entry prepend that pushed the entry down by 3000 px adds 3000", L.anchorScrollTop(0, 3020, 20) === 3000);
check("anchor: unchanged offset keeps scrollTop", L.anchorScrollTop(500, 12, 12) === 500);
check("anchor: never negative", L.anchorScrollTop(0, -50, 10) === 0);

// ---- the switcher's "new activity" dot (plan decision: last_active later than when this page last showed it) ------------------
const t0 = Date.parse("2026-12-16T10:00:00Z");
check("activity: active after it was last shown → dot", L.newActivity("2026-12-16T10:05:00Z", t0) === true);
check("activity: active before it was last shown → no dot", L.newActivity("2026-12-16T09:55:00Z", t0) === false);
check("activity: no last_active → no dot", L.newActivity(null, t0) === false && L.newActivity("garbage", t0) === false);

// ---- the subscriber registry (Tasks 10 and 11 subscribe; chat.js emits) ---------------------------------------------------------
{
	const got = [];
	const off = L.onEntries((conv, entries) => got.push(`${conv}:${entries.map((e) => e.id).join("+")}`));
	L.onLive((conv, live) => got.push(`${conv}:live:${live.busy}`));
	L.onEntries(() => { throw new Error("a broken subscriber"); }); // must not stop the others
	L.emitEntries("ops", [{ id: 1 }, { id: 2 }]);
	L.emitLive("ops", { busy: true });
	L.emitEntries("ops", []); // nothing new: no call
	check("registry: entries and live reach their subscribers in order; an empty batch is not sent; a throwing subscriber is contained",
		got.join() === "ops:1+2,ops:live:true", got.join());
	off();
	L.emitEntries("ops", [{ id: 3 }]);
	check("registry: the returned function unsubscribes", !got.includes("ops:3"), got.join());
}

// ---- Task 10: toolRows(), the activity strip's tool lifecycle (pure: a new Map, prev untouched) --------------------------------
// The live summary carries only { name, status } per tool still in flight (ui.ts drops "done" ones), so a tool that leaves the
// list is "finished" (never "ok": the summary does not say how it ended), at the time it was first seen gone.
{
	const t = 1_000_000;
	const r1 = L.toolRows(new Map(), { busy: true, tools: [{ name: "vm_inventory", status: "running" }, { name: "vm_clean_reboot", status: "sleeping" }] }, t);
	const a = r1.get("vm_inventory"), b = r1.get("vm_clean_reboot");
	check("toolRows: a new tool is running since now; a sleeping one is 'waiting'",
		a?.name === "vm_inventory" && a.status === "running" && a.since === t && a.ended === undefined && b?.status === "waiting" && b.since === t, JSON.stringify([...r1]));
	const r2 = L.toolRows(r1, { busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }, t + 2400);
	const a2 = r2.get("vm_inventory"), b2 = r2.get("vm_clean_reboot");
	check("toolRows: a tool that leaves the live list is finished with its end time; a sleeping tool stays waiting (since kept)",
		a2?.status === "finished" && a2.since === t && a2.ended === t + 2400 && b2?.status === "waiting" && b2.since === t && b2.ended === undefined, JSON.stringify([...r2]));
	check("toolRows: pure (the previous map is not changed)", r1.get("vm_inventory").status === "running" && r1.get("vm_inventory").ended === undefined);
	const r3 = L.toolRows(r2, { busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }, t + 9000);
	check("toolRows: a finished row keeps its first end time", r3.get("vm_inventory").ended === t + 2400);
	const r4 = L.toolRows(r2, { busy: false }, t + 5000);
	check("toolRows: busy false finishes every tool still listed", [...r4.values()].every((x) => x.status === "finished") && r4.get("vm_clean_reboot").ended === t + 5000);
	const r5 = L.toolRows(r2, { busy: true, tools: [{ name: "vm_inventory", status: "running" }, { name: "vm_clean_reboot", status: "sleeping" }] }, t + 6000);
	const again = [...r5.values()].filter((x) => x.name === "vm_inventory");
	check("toolRows: a tool that comes back after it finished is a new row (the finished one kept)",
		again.length === 2 && again.some((x) => x.status === "finished" && x.ended === t + 2400) && again.some((x) => x.status === "running" && x.since === t + 6000), JSON.stringify([...r5]));
	const r6 = L.toolRows(new Map(), { busy: true, tools: [{ name: "vm_exec", status: "running" }, { name: "vm_exec", status: "running" }, { status: "running" }, null] }, t);
	check("toolRows: two calls of the same tool are two rows; nameless entries are skipped", r6.size === 2 && [...r6.values()].every((x) => x.name === "vm_exec"), JSON.stringify([...r6]));
	check("toolRows: a missing live or tools list gives an empty map from an empty one", L.toolRows(new Map(), null, t).size === 0 && L.toolRows(undefined, { busy: true }, t).size === 0);
	// Pre-004 R7: pi-durable's "pending" (queued in its slot, not started) is its own status, never "running"; when the tool starts,
	// its "since" is the time it was first seen running.
	const p1 = L.toolRows(new Map(), { busy: true, tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "pending" }] }, t);
	const p2 = L.toolRows(p1, { busy: true, tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "running" }] }, t + 3000);
	check("toolRows: a pending tool is 'pending' (not running); once it runs it is 'running' since it started",
		p1.get("vm_inventory")?.status === "pending" && p1.get("backup_status")?.status === "running" && p2.get("vm_inventory")?.status === "running" && p2.get("vm_inventory")?.since === t + 3000 && p2.get("backup_status")?.since === t,
		JSON.stringify([[...p1], [...p2]]));
}
// observed(): durations are what this console saw between two live events, labelled so.
check("observed: 2.4 s", L.observed(2400) === "observed 2.4 s", L.observed(2400));
check("observed: 75 s reads 1 min 15 s", L.observed(75_000) === "observed 1 min 15 s", L.observed(75_000));
check("observed: never negative", L.observed(-5) === "observed 0.0 s", L.observed(-5));

// ---- Task 10: agentWord(), the one wording of the agent's run state (the strip, #run-state and the header chip) ------------------
check("agentWord: idle, working", L.agentWord({ busy: false }) === "idle" && L.agentWord({ busy: true, tools: [] }) === "working");
check("agentWord: compacting and retrying read as such while busy", L.agentWord({ busy: true, compacting: "threshold" }) === "compacting" && L.agentWord({ busy: true, retry: "503" }) === "retrying");
check("agentWord: a failed run reads 'stopped: <reason>'", L.agentWord({ busy: false, failure: "aborted: by the owner" }) === "stopped: aborted: by the owner", L.agentWord({ busy: false, failure: "aborted: by the owner" }));
check("agentWord: no live summary is unknown; with the stream down it says so",
	L.agentWord(null) === "unknown" && L.agentWord(null, "reconnecting") === "unknown (stream reconnecting)" && L.agentWord(null, "offline") === "unknown (stream offline)" && L.agentWord(null, "live") === "unknown");
check("agentWord: control characters in a reason become spaces", L.agentWord({ busy: false, failure: "a\nb" }) === "stopped: a b");
// Final review A3 (PAR-1, TST-6): a parked change tool ("sleeping") reads "waiting for approval"; a call parked on its child tasks
// (pi-durable's "waiting") reads "waiting", and its strip row is "children", never "running" or the approval wording.
check("agentWord: a sleeping tool reads 'waiting for approval'; a tool waiting on child tasks reads 'waiting'",
	L.agentWord({ busy: true, tools: [{ name: "vm_exec", status: "running" }, { name: "x", status: "sleeping" }] }) === "waiting for approval"
	&& L.agentWord({ busy: true, tools: [{ name: "x", status: "waiting" }] }) === "waiting" && L.agentWord({ busy: true, tools: [{ name: "x", status: "pending" }] }) === "working"
	&& L.agentWord({ busy: true, compacting: "threshold", tools: [{ name: "x", status: "sleeping" }] }) === "compacting",
	L.agentWord({ busy: true, tools: [{ name: "x", status: "sleeping" }] }));
{
	const r = L.toolRows(new Map(), { busy: true, tools: [{ name: "spawn", status: "waiting" }, { name: "vm_clean_reboot", status: "sleeping" }] }, 5);
	check("toolRows: a tool waiting on child tasks is 'children', a sleeping one 'waiting'", r.get("spawn")?.status === "children" && r.get("vm_clean_reboot")?.status === "waiting", JSON.stringify([...r]));
}
check("agentConsequential: only idle is not consequential (busy, stopped, unknown are)",
	!L.agentConsequential({ busy: false }) && L.agentConsequential({ busy: true }) && L.agentConsequential({ busy: false, failure: "x" }) && L.agentConsequential(null));

// ---- Task 11: drafts.js, the per-conversation drafts (storage injected, clock injected) and the send's pure rules -------------
// A fake store (a Map behind getItem/setItem/removeItem) and a clock the checks move by hand.
{
	const D = await import("../web/drafts.js");
	const DAY = 86_400_000;
	const fakeStore = () => { const m = new Map(); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } }; };
	check("drafts: the constants are vmh-drafts, 30 days and 50", D.DRAFT_KEY === "vmh-drafts" && D.DRAFT_DAYS === 30 && D.DRAFT_MAX === 50);
	{
		const s = fakeStore(); let t = 1_700_000_000_000;
		const d = D.createDrafts(s, () => t);
		// (Task 20: chips are { uuid, name } guests; a pending send keeps the chips it was sent with.)
		const U1 = "00000001-0000-4000-8000-000000000001", U3 = "00000003-0000-4000-8000-000000000003";
		const pending = { request_id: "r-1", text: `About: "web-01" (uuid ${U1})\nwhy?`, ctx: [{ uuid: U1, name: "web-01" }], state: "unknown" };
		const ok = d.put("ops", { text: "half a question", ctx: [{ uuid: U1, name: "web-01" }, { uuid: U3, name: "web-03" }], at: t, pending });
		const got = d.get("ops");
		check("drafts: put/get round trip (text, chips by uuid, time and the pending send with its request id)",
			ok === true && got?.text === "half a question" && got.ctx.map((c) => `${c.name}:${c.uuid}`).join() === `web-01:${U1},web-03:${U3}` && got.at === t && got.pending?.request_id === "r-1" && got.pending.state === "unknown" && got.pending.text === pending.text && got.pending.ctx[0]?.uuid === U1 && d.get("lab") === null,
			JSON.stringify(got));
		got.ctx.push({ uuid: "x", name: "mutated" });
		check("drafts: get returns a copy (changing it changes nothing stored)", d.get("ops").ctx.length === 2);
		check("drafts: each conversation has its own draft", d.put("lab", { text: "other", ctx: [], at: t }) && d.get("lab").text === "other" && d.get("ops").text === "half a question");
		d.clear("lab");
		check("drafts: clear(conv) removes that conversation's draft only", d.get("lab") === null && d.get("ops") !== null);
		d.put("ops", { text: "", ctx: [], at: t });
		check("drafts: an empty draft with no pending send is not kept", d.get("ops") === null);
	}
	{
		const s = fakeStore(); let t = 1_700_000_000_000;
		const d = D.createDrafts(s, () => t);
		d.put("old-one", { text: "from last month", ctx: [], at: t - 31 * DAY });
		d.put("fresh", { text: "from yesterday", ctx: [], at: t - DAY });
		check("drafts: a 31-day-old draft is pruned on read; a 1-day-old one stays", d.get("old-one") === null && d.get("fresh")?.text === "from yesterday");
		t += 30 * DAY;
		check("drafts: the same draft is pruned once the clock passes 30 days", d.get("fresh") === null);
	}
	{
		const s = fakeStore(); const t = 1_700_000_000_000;
		const d = D.createDrafts(s, () => t);
		for (let i = 0; i < 51; i++) d.put(`c-${i}`, { text: `draft ${i}`, ctx: [], at: t - (51 - i) * 1000 }); // c-0 the oldest
		const kept = Object.keys(JSON.parse(s.getItem(D.DRAFT_KEY)));
		check("drafts: the 51st draft drops the oldest (50 newest by time kept)", kept.length === 50 && !kept.includes("c-0") && d.get("c-0") === null && d.get("c-1")?.text === "draft 1" && d.get("c-50")?.text === "draft 50", `${kept.length} kept`);
	}
	{
		const s = fakeStore(); const t = 1_700_000_000_000;
		s.setItem = () => { const e = new Error("full"); e.name = "QuotaExceededError"; throw e; };
		const d = D.createDrafts(s, () => t);
		check("drafts: a throwing setItem makes put return false (and nothing throws)", d.put("ops", { text: "x", ctx: [], at: t }) === false);
		const blocked = D.createDrafts({ getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); } }, () => t);
		let threw = false;
		try { blocked.get("ops"); blocked.put("ops", { text: "x", ctx: [], at: t }); blocked.clear("ops"); blocked.clearAll(); } catch { threw = true; }
		check("drafts: storage that throws on every call reads as empty and never throws", !threw && blocked.get("ops") === null);
	}
	{
		const t = 1_700_000_000_000;
		const bad = ["{not json", "null", "[1,2]", '"text"', JSON.stringify({ ops: "a string" }), JSON.stringify({ ops: { text: 5, ctx: [], at: t } })];
		const empty = bad.map((raw) => { const s = fakeStore(); s.setItem(D.DRAFT_KEY, raw); return D.createDrafts(s, () => t).get("ops") === null; });
		check("drafts: corrupt JSON (or a wrong shape) reads as empty", empty.every(Boolean), JSON.stringify(empty));
		const s = fakeStore(); s.setItem(D.DRAFT_KEY, JSON.stringify({ ops: { text: "kept", ctx: ["web-01", 7], at: t, pending: { request_id: 3, text: "x", ctx: [], state: "sending", after: 1 } } }));
		const g = D.createDrafts(s, () => t).get("ops");
		check("drafts: a malformed pending is dropped and chips of no usable shape are skipped (the text is kept; an old name-only chip is kept as identity unknown)",
			g?.text === "kept" && g.ctx.length === 1 && g.ctx[0].name === "web-01" && g.ctx[0].unknown === true && !g.ctx[0].uuid && g.pending === undefined, JSON.stringify(g));
		const p = fakeStore(); p.setItem(D.DRAFT_KEY, JSON.stringify({ constructor: { text: "c", ctx: [], at: t } }));
		check("drafts: an inherited name (constructor) is an ordinary key, never Object.prototype's", D.createDrafts(p, () => t).get("toString") === null && D.createDrafts(p, () => t).get("constructor")?.text === "c");
	}
	{
		const s = fakeStore(); const t = 1_700_000_000_000;
		const d = D.createDrafts(s, () => t);
		d.put("ops", { text: "x", ctx: [], at: t });
		d.clearAll();
		check("drafts: clearAll removes the key", s.getItem(D.DRAFT_KEY) === null && !s.m.has(D.DRAFT_KEY));
	}
	// The ONE wire text (send and Retry POST it; since Task 18 nothing matches on it): the chips as an "About:" line, then the question.
	// Task 20 (Codex 004-03): each guest is named with its full uuid; a scope (an incident's or explanation's words, "the host") and an
	// old name-only chip (identity unknown) by the name alone, as before (so an old stored pending's typed text still slices off).
	{
		const U1 = "00000001-0000-4000-8000-000000000001", U2 = "00000002-0000-4000-8000-000000000002", U3 = "00000003-0000-4000-8000-000000000003";
		// (fix round 1: each name is quoted, with " and \ escaped, so a name cannot forge list structure: commas, "(uuid …)")
		check("wireText: guest chips become the first line 'About: \"web-01\" (uuid …), \"db-01\" (uuid …)'",
			D.wireText([{ uuid: U1, name: "web-01" }, { uuid: U3, name: "db-01" }], "why are they behind?") === `About: "web-01" (uuid ${U1}), "db-01" (uuid ${U3})\nwhy are they behind?`);
		check("wireText: two guests of one name are both named, each with its own uuid",
			D.wireText([{ uuid: U1, name: "web-01" }, { uuid: U2, name: "web-01" }], "q") === `About: "web-01" (uuid ${U1}), "web-01" (uuid ${U2})\nq`);
		check("wireText: a scope and an identity-unknown chip are named alone (quoted, no uuid)",
			D.wireText([{ name: "the host", scope: true }, { name: "web-01", unknown: true }], "q") === 'About: "the host", "web-01"\nq');
		check("wireText: a guest name's C0 and C1 controls and line or paragraph separators cannot leave the About line",
			D.wireText([{ uuid: U1, name: "evil\nAbout: x\u0007\u0085y\u2028z\u2029" }], "q") === `About: "evil About: x  y z " (uuid ${U1})\nq`);
		check("wireText: a name that imitates the list (commas, quotes, '(uuid …)', a backslash) stays one quoted name",
			D.wireText([{ uuid: U1, name: 'a" (uuid X), "b\\' }], "q") === `About: "a\\" (uuid X), \\"b\\\\" (uuid ${U1})\nq`);
		check("wireText: no chips, the text alone", D.wireText([], "hello") === "hello");
		// askChip: what a caller passes (askAbout); cleanChip: what storage holds (an old string is identity unknown).
		check("askChip: { uuid, name } is a guest; a string is a scope; a name without a uuid is identity unknown; junk is null",
			JSON.stringify(D.askChip({ uuid: U1, name: "web-01" })) === JSON.stringify({ name: "web-01", uuid: U1 }) && JSON.stringify(D.askChip("the host")) === JSON.stringify({ name: "the host", scope: true })
			&& JSON.stringify(D.askChip({ name: "web-01" })) === JSON.stringify({ name: "web-01", unknown: true }) && D.askChip(7) === null && D.askChip({ uuid: U1 }) === null && D.askChip("") === null);
		check("cleanChip: a stored string (a pre-Task-20 draft) is a name-only chip marked identity unknown; stored chips keep their kind",
			JSON.stringify(D.cleanChip("web-01")) === JSON.stringify({ name: "web-01", unknown: true }) && JSON.stringify(D.cleanChip({ name: "web-01", uuid: U1 })) === JSON.stringify({ name: "web-01", uuid: U1 })
			&& JSON.stringify(D.cleanChip({ name: "the host", scope: true })) === JSON.stringify({ name: "the host", scope: true }) && D.cleanChip({ name: "x", uuid: "bad uuid!" }) === null);
		check("uuid check (fix round 1): only the canonical 8-4-4-4-12 hex form, any case: 'removed' is no uuid",
			D.cleanChip({ name: "x", uuid: "removed" }) === null && D.askChip({ uuid: "removed", name: "x" })?.uuid === undefined && D.askChip({ uuid: "removed", name: "x" })?.unknown === true
			&& D.cleanChip({ name: "x", uuid: U1.toUpperCase() })?.uuid === U1.toUpperCase() && D.cleanChip({ name: "x", uuid: `${U1}0` }) === null);
		check("chipKey: a guest by its uuid (one name, two keys), a scope and an unknown chip by name",
			D.chipKey({ uuid: U1, name: "web-01" }) !== D.chipKey({ uuid: U2, name: "web-01" }) && D.chipKey({ uuid: U1, name: "a" }) === D.chipKey({ uuid: U1, name: "b" }) && D.chipKey({ name: "web-01", scope: true }) !== D.chipKey({ name: "web-01", unknown: true }));
		// addChips: no dedupe by name; the same uuid once; the cap (20) is never silent: the guests left out are counted.
		const g = (i) => ({ uuid: `0000${String(i).padStart(4, "0")}-0000-4000-8000-000000000000`, name: `vm-${i}` });
		const a = D.addChips([], [{ uuid: U1, name: "web-01" }, { uuid: U2, name: "web-01" }, { uuid: U1, name: "web-01" }]);
		check("addChips: two guests of one name are both kept; the same uuid twice is one chip", a.ctx.length === 2 && a.ctx[0].uuid === U1 && a.ctx[1].uuid === U2 && a.left.length === 0, JSON.stringify(a));
		const b = D.addChips([], Array.from({ length: 23 }, (_, i) => g(i)));
		check("addChips: 23 guests → 20 chips and 3 not included", D.CTX_MAX === 20 && b.ctx.length === 20 && b.left.map((x) => x.name).join() === "vm-20,vm-21,vm-22" && b.ctx[19].name === "vm-19", JSON.stringify({ n: b.ctx.length, o: b.left }));
		const c = D.addChips(b.ctx, [g(0), g(30)], b.left);
		check("addChips: a guest already a chip is not counted as left out; a new one past the cap is (added to those already left out)", c.ctx.length === 20 && c.left.length === 4 && c.left[3].name === "vm-30");
		// (Task 20 fix: the left-out guests are a list by key, never a running count, so the same Ask twice counts them once.)
		const twice = D.addChips(b.ctx, Array.from({ length: 23 }, (_, i) => g(i)), b.left);
		check("addChips: the same 23 guests asked about again still leave out 3 (not 6)", twice.ctx.length === 20 && twice.left.length === 3, JSON.stringify({ n: twice.left.length }));
		const freed = D.addChips(b.ctx.slice(1), [g(20)], b.left);
		check("addChips: a guest left out that fits on a later Ask becomes a chip and leaves the list", freed.ctx.length === 20 && freed.ctx[19].name === "vm-20" && freed.left.map((x) => x.name).join() === "vm-21,vm-22", JSON.stringify(freed.left));
		check("omissionLine: '20 of 23 guests included'; none left out → null", D.omissionLine(20, 3) === "20 of 23 guests included" && D.omissionLine(20, 0) === null);
		// Ruling P5-D (pre-005): the omission line names the guests left out: up to 3 names, then "and N more"; the full list apart.
		const ow1 = D.omittedWords(["sbx-alpha-03"]), ow3 = D.omittedWords(["a", "b", "c"]), ow5 = D.omittedWords(["a", "b", "c", "d", "e"]);
		check("omittedWords: one name, three names, five names ('and 2 more'), the full list naming all; none → null",
			D.OMIT_SHOWN === 3 && ow1.short === "Not included: sbx-alpha-03" && ow3.short === "Not included: a, b, c" && ow5.short === "Not included: a, b, c and 2 more"
			&& ow5.full === "Not included, more guests than one message carries (5): a, b, c, d, e" && D.omittedWords([]) === null && D.omittedWords(null) === null,
			JSON.stringify({ ow1, ow3, ow5 }));
		// chipMark: what the chip says beside its name, from the fleet's current rows (never re-pointed by name).
		const rows = [{ uuid: U1, name: "web-01" }, { uuid: U2, name: "web-01" }, { uuid: U3, name: "db-01" }];
		check("chipMark: a guest whose name two guests carry says 'name shared by 2 guests'; a unique one says nothing",
			D.chipMark({ uuid: U1, name: "web-01" }, rows, true) === "name shared by 2 guests" && D.chipMark({ uuid: U3, name: "db-01" }, rows, true) === null);
		const U9 = "00000009-0000-4000-8000-000000000009";
		check("chipMark: a uuid no longer in the fleet says 'removed', even when a guest now carries its name (never re-pointed)",
			D.chipMark({ uuid: U9, name: "db-01" }, rows, true) === "removed" && D.chipMark({ uuid: U9, name: "db-01" }, rows, false) === null);
		check("chipMark: an old name-only chip says 'identity unknown'; a scope says what a shared name means only if guests share it",
			D.chipMark({ name: "web-01", unknown: true }, rows, true) === "identity unknown" && D.chipMark({ name: "the host", scope: true }, rows, true) === null && D.chipMark({ name: "web-01", scope: true }, rows, true) === "name shared by 2 guests");
		// The draft store keeps the count left out (so a reload cannot make the cap silent again).
		const s = fakeStore(); const t = 1_700_000_000_000; const d = D.createDrafts(s, () => t);
		d.put("ops", { text: "", ctx: b.ctx, left: b.left, at: t });
		check("drafts: the guests not included survive a reload (by uuid)", d.get("ops")?.left?.map((x) => x.uuid).join() === b.left.map((x) => x.uuid).join() && d.get("ops").ctx.length === 20);
	}
	// Task 22 (Codex hypothesis 4): the field clears at Send, so nothing is cut from it on acceptance: nextDraftText is gone.
	check("Task 22: nextDraftText (cutting the sent text out of the field on acceptance) is gone", !("nextDraftText" in D));
	{
		// Task 22: a withdrawn or refused message is kept with the draft (read-only until Restore to draft) and survives a reload; a
		// kept message of another kind is dropped. Task 25 (Codex 005-05, ruling R5-E): the draft holds a LIST of kept messages, each
		// with its own id; a kept message beside a pending send is no longer dropped (never drops a kept id that is not ended).
		const s = fakeStore(), t = 1_700_000_000_000, d = D.createDrafts(s, () => t);
		d.put("ops", { text: "", ctx: [], at: t, kept: [{ id: "k-ops-1", at: t, text: "About: \"web-01\"\nreboot it", ctx: [{ name: "web-01", unknown: true }], why: "withdrawn" }] });
		const k = d.get("ops")?.kept?.[0];
		d.put("dev", { text: "", ctx: [], at: t, kept: [{ id: "k-dev-1", at: t, text: "x", ctx: [], why: "refused", note: "conversation archived" }] });
		d.put("odd", { text: "", ctx: [], at: t, kept: [{ id: "k-odd-1", at: t, text: "x", ctx: [], why: "lost" }] });
		d.put("both", { text: "", ctx: [], at: t, pending: { request_id: "r1", text: "y", ctx: [], state: "queued" }, kept: [{ id: "k-both-1", at: t, text: "x", ctx: [], why: "withdrawn" }] });
		check("Task 22/25: a kept message is stored with its id, text, chips, kind and note; another kind is dropped; beside a pending send it is kept (Task 25)",
			k?.why === "withdrawn" && k.id === "k-ops-1" && k.text === "About: \"web-01\"\nreboot it" && k.ctx.length === 1 && d.get("dev")?.kept?.[0]?.note === "conversation archived"
			&& d.get("odd") === null && d.get("both")?.kept?.[0]?.id === "k-both-1" && d.get("both")?.pending?.request_id === "r1", JSON.stringify({ k, both: d.get("both") }));
	}
	// Task 18 (Codex H1, ST-7): a send settles ONLY on the entry its own request id maps to (the agent's POST reply or its
	// GET …/requests/<id>), never by text; isOwnEntry (the text match) is gone.
	check("Task 18: isOwnEntry (settling by text) is gone", !("isOwnEntry" in D));
	check("sendOutcome: an entry id from the request's own record is accepted (any state that carries one)",
		D.sendOutcome({ state: "placed", entry: 41 }) === "accepted" && D.sendOutcome({ state: "done", entry: 7 }) === "accepted");
	check("sendOutcome: queued (no entry yet) is queued; placed or done without an entry is queued too (the agent has it)",
		D.sendOutcome({ state: "queued" }) === "queued" && D.sendOutcome({ state: "placed" }) === "queued" && D.sendOutcome({ state: "done" }) === "queued");
	check("sendOutcome: withdrawn (ended before it was placed) is withdrawn", D.sendOutcome({ state: "withdrawn" }) === "withdrawn");
	check("sendOutcome: unknown, a missing or odd reply, or a bad entry id is unknown",
		D.sendOutcome({ state: "unknown" }) === "unknown" && D.sendOutcome(undefined) === "unknown" && D.sendOutcome({}) === "unknown" && D.sendOutcome("placed") === "unknown"
		&& D.sendOutcome({ state: "unknown", entry: 5 }) === "unknown" && D.sendOutcome({ state: "placed", entry: "41" }) === "queued" && D.sendOutcome({ state: "placed", entry: 0 }) === "queued");
	{
		// The pending send's stored shape: sending, queued and unknown are kept; an older shape with `after` (the floor read, gone
		// in Task 18) still loads, without it; any other state drops the pending (the text stays).
		const t = 1_700_000_000_000;
		const load = (pending) => { const s = fakeStore(); s.setItem(D.DRAFT_KEY, JSON.stringify({ ops: { text: "x", ctx: [], at: t, pending } })); return D.createDrafts(s, () => t).get("ops")?.pending; };
		const q = load({ request_id: "r-2", text: "hi", ctx: [], state: "queued" });
		const old = load({ request_id: "r-3", text: "hi", ctx: [], state: "unknown", after: 40 });
		check("drafts: a queued pending send is kept (a reload keeps the send, never re-enables Send with a new id)", q?.state === "queued" && q.request_id === "r-2", JSON.stringify(q));
		check("drafts: an older stored pending with `after` still loads (without `after`)", old?.state === "unknown" && old.request_id === "r-3" && !("after" in old), JSON.stringify(old));
		check("drafts: a pending of another state is dropped", load({ request_id: "r-4", text: "hi", ctx: [], state: "accepted" }) === undefined);
	}
}

// ---- Task 13: immutable-id chips and "find <name>" in richtext.js parseRich (spec §12, review 001-01) -----------------------------
// Inline nodes (the tree's existing key `t`): { t: "plan", id } for a whole word matching core.js PLAN_ID_RE, { t: "memory", id } for a
// whole lower-case word matching /^m[1-9]\d{0,5}$/, and { t: "find", name } AFTER the first occurrence per entry of a whole word in
// ctx.vmNames (the name itself stays text). Never inside code, links or URLs.
{
	const R = await import("../web/richtext.js");
	/** Every inline node of a parse, depth first (paragraphs, headings, list items, table cells, emphasis). */
	const inl = (blocks) => {
		const out = [];
		const walkI = (list) => { for (const n of list) { out.push(n); if (n.c) walkI(n.c); } };
		const walkB = (bs) => { for (const b of bs) { if (b.inl) walkI(b.inl); if (b.blocks) walkB(b.blocks); if (b.items) for (const it of b.items) walkB(it.blocks); if (b.head) { for (const c of b.head) walkI(c); for (const r of b.rows) for (const c of r) walkI(c); } } };
		walkB(blocks);
		return out;
	};
	const kinds = (src, ctx) => inl(R.parseRich(src, ctx)).filter((n) => n.t === "plan" || n.t === "memory" || n.t === "find").map((n) => `${n.t}:${n.id ?? n.name}`);
	const names = new Set(["db-01", "web-01"]);
	check("chips: p-abcdef1234 and m12 become plan and memory nodes", kinds("See p-abcdef1234 and m12 for this.").join() === "plan:p-abcdef1234,memory:m12", kinds("See p-abcdef1234 and m12 for this.").join());
	check("chips: P-ABCDEF1234, xp-abcdef1234, m0 and m1234567 are not chips", kinds("P-ABCDEF1234 xp-abcdef1234 m0 m1234567 M12").join() === "", kinds("P-ABCDEF1234 xp-abcdef1234 m0 m1234567 M12").join());
	check("chips: ids inside backticks and fenced code are not chips", kinds("`p-abcdef1234` and `m12`\n\n```\np-abcdef1234 m12\n```").join() === "");
	check("chips: sentence punctuation and brackets around an id still make a chip: m12. (p-abcdef1234) m3,",
		kinds("Entry m12. Plan (p-abcdef1234) and m3, done.").join() === "memory:m12,plan:p-abcdef1234,memory:m3", kinds("Entry m12. Plan (p-abcdef1234) and m3, done.").join());
	check("chips: m12.5, m12-x, /var/p-abcdef1234, p-abcdef1234_x and a 41-character id are not chips",
		kinds(`m12.5 m12-x /var/p-abcdef1234 p-abcdef1234_x p-${"a".repeat(41)}`).join() === "", kinds(`m12.5 m12-x /var/p-abcdef1234 p-abcdef1234_x p-${"a".repeat(41)}`).join()); // (the detail parses the asserted input: E5, TRI-13)
	check("chips: an id inside a URL, an image or a refused labelled link is not a chip",
		kinds("https://example.com/p-abcdef1234 ![m12](https://example.com/m12) [p-abcdef1234](http://localhost:8471/approve/p-abcdef1234) http://localhost:8471/approve/p-abcdef1234").join() === "",
		kinds("https://example.com/p-abcdef1234 ![m12](https://example.com/m12) [p-abcdef1234](http://localhost:8471/approve/p-abcdef1234) http://localhost:8471/approve/p-abcdef1234").join());
	check("chips: an id inside an accepted link's label stays the label's text (no chip)", kinds("[see m12](https://example.com/x)").join() === "");
	check("chips: inside emphasis, lists, quotes and tables an id is still a chip",
		kinds("**m4** text\n\n- item p-abcdef1234\n\n> quoted m5\n\n| a | b |\n|---|---|\n| m6 | x |").join() === "memory:m4,plan:p-abcdef1234,memory:m5,memory:m6");
	check("find: no vmNames, no find node", kinds("db-01 is behind").join() === "");
	check("find: the first occurrence of a fleet name is followed by one find node; the name stays text",
		(() => { const b = R.parseRich("db-01 is behind; db-01 again", { vmNames: names }); const l = b[0].inl; return l.length === 3 && l[0].t === "text" && l[0].v === "db-01" && l[1].t === "find" && l[1].name === "db-01" && l[2].t === "text" && l[2].v.includes("db-01 again"); })(),
		JSON.stringify(R.parseRich("db-01 is behind; db-01 again", { vmNames: names })[0].inl));
	check("find: only the first occurrence per entry gets one, across paragraphs, cells and emphasis; each name its own",
		kinds("**db-01** first\n\ndb-01 second, web-01 too\n\n| h |\n|---|\n| web-01 |", { vmNames: names }).join() === "find:db-01,find:web-01",
		kinds("**db-01** first\n\ndb-01 second, web-01 too\n\n| h |\n|---|\n| web-01 |", { vmNames: names }).join());
	check("find: a table's head comes before its rows (the first occurrence is in the head)",
		(() => { const b = R.parseRich("| web-01 |\n|---|\n| web-01 |", { vmNames: names }); return b[0].head[0].some((n) => n.t === "find") && !b[0].rows[0][0].some((n) => n.t === "find"); })());
	check("find: a fleet name inside a code span or a fence gets no find button", kinds("`db-01` and\n\n```\nweb-01\n```", { vmNames: names }).join() === "");
	check("find: whole words only: db-01b, xdb-01, db-01.example.net and db-01-x are not the fleet name, 'db-01,' is",
		kinds("db-01b xdb-01 db-01.example.net db-01-x then db-01, done", { vmNames: names }).join() === "find:db-01", kinds("db-01b xdb-01 db-01.example.net db-01-x then db-01, done", { vmNames: names }).join());
	check("find: case-sensitive (DB-01 is not db-01)", kinds("DB-01 here", { vmNames: names }).join() === "");
	check("find: never inside a link or a URL", kinds("https://db-01.example.com/x [db-01](https://example.com/db-01)", { vmNames: names }).join() === "");
	check("find: an id chip and a name in the same text both appear, in order", kinds("Reboot db-01 under p-abcdef1234 (see m7).", { vmNames: names }).join() === "find:db-01,plan:p-abcdef1234,memory:m7");
	{
		const many = "m1 ".repeat(20_000);
		const t0 = performance.now(); const b = R.parseRich(many); const ms = performance.now() - t0;
		const n = inl(b).filter((x) => x.t === "memory").length;
		check(`chips: at most CHIP_CAP (${R.CHIP_CAP}) id chips per entry; the rest stay text, parsed quickly (${ms.toFixed(0)} ms)`, n === R.CHIP_CAP && ms < 200, `${n} chips`);
	}
	check("chips: INERT_CTX (the activity strip's) carries no chip or find hook", !("onPlan" in R.INERT_CTX) && !("onMemory" in R.INERT_CTX) && !("onFind" in R.INERT_CTX) && !("vmNames" in R.INERT_CTX));
}

// ---- Atlas Task 15: chartblock.js's scope hook (the fallback swap tells chat.js which node to watch) ----------------------------------
{
	const C = await import("../web/chartblock.js");
	const f = () => {};
	check("chart scope: no onReplace unless one is given; a given function is kept, anything else is dropped",
		C.chartScope().onReplace === null && C.chartScope({ onReplace: f }).onReplace === f && C.chartScope({ onReplace: "x" }).onReplace === null);
	const sc = C.chartScope(); sc.used = 4;
	C.releaseBlocks(null, sc); C.releaseBlocks({}, sc);
	check("chart scope: releaseBlocks with no DOM root gives nothing back and does not throw", sc.used === 4);
}

// ---- Atlas Task 16: guest identity (model.js resolveName and guestId; Codex 003-02, ruling 001-01 "find, not identity") ---------
// A bare name selects or opens a guest only when EXACTLY one guest carries it; otherwise nothing, with the reason in words. A row's
// identity is its uuid (a row the model has no uuid for: "name:<name>", as the scene's sceneId).
{
	const M = await import("../web/model.js");
	const a = { name: "web-01", uuid: "00000001-0000-4000-8000-000000000001" }, b = { name: "web-01", uuid: "00000002-0000-4000-8000-000000000002" };
	const c = { name: "db-01", uuid: "00000003-0000-4000-8000-000000000003" }, d = { name: "old-01", uuid: null };
	const rows = [a, b, c, d];
	const one = M.resolveName("db-01", rows), two = M.resolveName("web-01", rows), none = M.resolveName("web-09", rows);
	check("resolveName: a unique name resolves to its one guest", one.row === c && one.count === 1 && one.why === null, JSON.stringify(one));
	check("resolveName: a shared name resolves to NOTHING and says '2 guests named web-01'", two.row === null && two.count === 2 && two.why === "2 guests named web-01", JSON.stringify(two));
	check("resolveName: an unknown name resolves to nothing and says so", none.row === null && none.count === 0 && none.why === "no guest named web-09", JSON.stringify(none));
	const odd = [null, undefined, "", 42, {}, "constructor", "__proto__"].map((n) => M.resolveName(n, rows));
	check("resolveName: a non-string, empty or inherited-looking name resolves to nothing and never throws", odd.every((x) => x.row === null && typeof x.why === "string"), JSON.stringify(odd));
	check("resolveName: three guests sharing a name are counted", M.resolveName("web-01", [a, b, { ...a, uuid: "x" }]).why === "3 guests named web-01");
	check("resolveName: with no rows given it reads the fleet model (empty before the first read)", M.resolveName("web-01").row === null && M.resolveName("web-01").count === 0);
	check("guestId: a row's identity is its uuid, else name:<name> (the scene's sceneId)", M.guestId(a) === a.uuid && M.guestId(b) !== M.guestId(a) && M.guestId(d) === "name:old-01" && M.guestId({ name: "x", uuid: "" }) === "name:x");
}

// ---- Atlas Task 19: authority.js, the one model of the ops lock and the plans waiting (Codex 004-01, 004-02) ---------------------
// (a missing module is a counted failure, not a crash: the check below fails first on f26e92b, where the module did not exist)
{
	let A = null;
	try { A = await import("../web/authority.js"); } catch (e) { check("authority: web/authority.js loads", false, String(e?.message ?? e).slice(0, 120)); }
	if (A) {
		const t = (hh, mm) => new Date(2026, 11, 16, hh, mm).getTime(), at = A.hhmmOf;
		// The lock: nothing read → unknown (never read), never free.
		const L0 = { answer: null, readAt: null, failedAt: null };
		const v0 = A.lockView(L0);
		check("authority: before any read the lock is unknown (never read), not free", v0.state === "unknown" && v0.last === null && A.lockWords(v0) === "unknown (never read)", JSON.stringify(v0));
		// A first-load failure: still unknown (never read).
		A.noteLock(false, null, t(9, 0), L0);
		check("authority: a first-load failure is unknown (never read)", A.lockView(L0).state === "unknown" && A.lockWords(A.lockView(L0)) === "unknown (never read)");
		// A good read: free; then a failure: unknown with the last good free and its time.
		A.noteLock(true, { held: false }, t(9, 5), L0);
		check("authority: a good free read is free", A.lockView(L0).state === "free" && A.lockWords(A.lockView(L0)) === "free");
		A.noteLock(false, null, t(9, 6), L0);
		const vf = A.lockView(L0);
		check("authority: a failed read after free is unknown (last good: free, HH:MM)", vf.state === "unknown" && A.lockWords(vf) === `unknown (last good: free, ${at(t(9, 5))})` && vf.failedAt === t(9, 6), A.lockWords(vf));
		// Recovery to held: held by the holder; then a failure: unknown (last good: held by …).
		A.noteLock(true, { held: true, info: { holder: "patch web-01" } }, t(9, 10), L0);
		const vh = A.lockView(L0);
		check("authority: a good held read is held by its holder", vh.state === "held" && vh.holder === "patch web-01" && A.lockWords(vh) === "held by patch web-01" && vh.failedAt === null, JSON.stringify(vh));
		A.noteLock(false, null, t(9, 11), L0);
		const vhu = A.lockView(L0);
		check("authority: a failed read after held is unknown (last good: held by …, HH:MM) and names no current holder", vhu.state === "unknown" && vhu.holder === null && A.lockWords(vhu) === `unknown (last good: held by patch web-01, ${at(t(9, 10))})`, A.lockWords(vhu));
		A.noteLock(true, { held: true, patch_run: true }, t(9, 20), L0);
		check("authority: the patch run's lock is held by 'patch run' with patchRun set", A.lockView(L0).holder === "patch run" && A.lockView(L0).patchRun === true);
		// The plans waiting.
		const P0 = { count: null, readAt: null, failedAt: null };
		check("authority: plans before any read are unknown (never read), not 0", A.plansView(P0).state === "unknown" && A.plansView(P0).count === null && A.plansWords(A.plansView(P0)) === "unknown (never read)");
		A.notePlans(true, 3, t(10, 0), P0);
		check("authority: a good plans read is known with its count", A.plansView(P0).state === "known" && A.plansView(P0).count === 3 && A.plansWords(A.plansView(P0)) === "3");
		A.notePlans(false, 0, t(10, 1), P0);
		check("authority: a failed plans read is unknown, last good N at HH:MM (count null)", A.plansView(P0).count === null && A.plansWords(A.plansView(P0)) === `unknown, last good 3 at ${at(t(10, 0))}`, A.plansWords(A.plansView(P0)));
		// The tray's sources.
		const good = { label: "approvals", readAt: t(11, 0), failedAt: null }, bad = { label: "delegations", readAt: t(10, 30), failedAt: t(11, 0) };
		check("authority: a source read well has no line and counts as good", A.sourceLine(good) === null && A.allGood([good]) === true);
		check("authority: a failed source says 'Could not read <source> · last good HH:MM'", A.sourceLine(bad) === `Could not read delegations · last good ${at(t(10, 30))}` && A.allGood([good, bad]) === false, A.sourceLine(bad));
		check("authority: a failed source with no good read says 'never read', with its reason", A.sourceLine({ label: "delegations", readAt: null, failedAt: t(11, 0), reason: "windows: route not found" }) === "Could not read delegations (windows: route not found) · never read");
		check("authority: a source not read yet is not good (no assurance) but has no failure line", A.allGood([{ label: "approvals", readAt: null, failedAt: null }]) === false && A.sourceLine({ label: "approvals", readAt: null, failedAt: null }) === null);
		check("authority: the shared records start unknown", A.lockView().state === "unknown" && A.plansView().state === "unknown");
	}
}

// ---- Atlas Task 23 (Codex 005-01): an answer of the wrong shape is a FAILED read, never free, zero or none ----------------------
// Each authority source accepts only the shape it needs (lock: an object with boolean `held`; approvals: an object whose `pending`
// is a list; delegations: a list). Anything else keeps the last good answer, reads unknown and carries the reason "unreadable
// answer". The whole shape matrix runs here; the browser checks (ui-test, "Task 23") prove the same on every surface for a subset.
{
	let A = null;
	try { A = await import("../web/authority.js"); } catch (e) { check("t23 authority: loads", false, String(e?.message ?? e).slice(0, 120)); }
	if (A) {
		const t = (hh, mm) => new Date(2026, 11, 18, hh, mm).getTime();
		const has = (k) => typeof A[k] === "function";
		check("t23 authority: exports lockShapeOk, plansShapeOk and windowsShapeOk, and the reason word 'unreadable answer'",
			has("lockShapeOk") && has("plansShapeOk") && has("windowsShapeOk") && A.UNREADABLE === "unreadable answer", String(A.UNREADABLE));
		const BAD_LOCK = [["null", null], ["{}", {}], ["[]", []], ["a string", "held"], ["held as a string", { held: "false" }], ["held as 0", { held: 0 }], ["held null", { held: null }], ["patch_run as a string", { held: false, patch_run: "true" }]];
		const GOOD_LOCK = [["free", { held: false, patch_run: false }], ["held with no holder record", { held: true }], ["held with stale and info", { held: true, stale: false, patch_run: false, info: { holder: "x" } }]];
		if (has("lockShapeOk")) {
			check("t23 authority: lockShapeOk refuses every bad lock shape", BAD_LOCK.every(([, a]) => A.lockShapeOk(a) === false), BAD_LOCK.filter(([, a]) => A.lockShapeOk(a)).map(([n]) => n).join(", "));
			check("t23 authority: lockShapeOk accepts the broker's shapes (held: true with no holder record included)", GOOD_LOCK.every(([, a]) => A.lockShapeOk(a) === true));
		}
		// noteLock itself refuses a bad shape on an `ok` call: from a held lock, and from a cold start.
		for (const [name, bad] of BAD_LOCK) {
			const L = { answer: null, readAt: null, failedAt: null };
			A.noteLock(true, { held: true, info: { holder: "t23 holder" } }, t(9, 0), L);
			const v = A.noteLock(true, bad, t(9, 1), L);
			const C = { answer: null, readAt: null, failedAt: null };
			const c = A.noteLock(true, bad, t(9, 2), C);
			check(`t23 authority: a lock answer of ${name} is a failed read: from held → unknown (last good held, reason 'unreadable answer'); cold → unknown (never read)`,
				v.state === "unknown" && v.last?.state === "held" && v.last.at === t(9, 0) && v.failedAt === t(9, 1) && v.why === "unreadable answer"
				&& c.state === "unknown" && c.last === null && c.why === "unreadable answer", JSON.stringify({ v, c }));
		}
		{
			const L = { answer: null, readAt: null, failedAt: null };
			A.noteLock(true, null, t(9, 0), L); A.noteLock(false, null, t(9, 1), L);
			const plain = A.lockView(L);
			A.noteLock(true, { held: false }, t(9, 2), L);
			check("t23 authority: a transport failure carries no reason (or its own); a good read clears the reason", plain.why !== "unreadable answer" && A.lockView(L).why === null && A.lockView(L).state === "free", JSON.stringify(plain));
		}
		// The plans: a count that is not a whole number 0 or more is a failed read, never a known 0.
		for (const [name, n] of [["NaN", NaN], ["-1", -1], ["1.5", 1.5], ["a string", "3"], ["undefined", undefined]]) {
			const P = { count: null, readAt: null, failedAt: null };
			A.notePlans(true, 2, t(10, 0), P);
			const v = A.notePlans(true, n, t(10, 1), P);
			check(`t23 authority: a plans count of ${name} is a failed read (unknown, last good 2, 'unreadable answer')`, v.state === "unknown" && v.count === null && v.last?.count === 2 && v.why === "unreadable answer", JSON.stringify(v));
		}
		if (has("plansShapeOk")) {
			const bad = [null, {}, [], "x", { pending: {} }, { pending: null }, { pending: "x" }, { pending: [], recent: {} }, { pending: [], running: "x" }];
			// (final review 2, D1: a member must be a usable plan: id, verb and summary strings)
			const good = [{ pending: [] }, { pending: [{ id: "p-abcdefghij12", verb: "vm_clean_reboot", summary: "Reboot web-01." }], recent: [], running: [] }];
			check("t23 authority: plansShapeOk refuses null, {}, a list, and a pending/recent/running that is not a list", bad.every((a) => A.plansShapeOk(a) === false), JSON.stringify(bad.filter((a) => A.plansShapeOk(a))));
			check("t23 authority: plansShapeOk accepts an object whose pending is a list (recent and running lists or absent)", good.every((a) => A.plansShapeOk(a) === true));
		}
		if (has("windowsShapeOk")) {
			check("t23 authority: windowsShapeOk accepts only a list", A.windowsShapeOk([]) && A.windowsShapeOk([{ id: "w", conversation: "ops", vms: [] }]) && ![null, {}, { windows: [] }, "x", 0].some((a) => A.windowsShapeOk(a)));
		}
		check("t23 authority: a source failed for an unreadable answer names it in the tray line",
			A.sourceLine({ label: "approvals", readAt: t(9, 0), failedAt: t(9, 1), reason: "unreadable answer" }) === `Could not read approvals (unreadable answer) · last good ${A.hhmmOf(t(9, 0))}`);
	}
}
// core.js api(): a 2xx answer whose body does not parse is a failed read (ApiError "unreadable answer", e.unreadable), never `{}`.
// The mock-up's transport hands bodies over already parsed, so this path is reachable only through fetch: stubbed here.
{
	globalThis.document ??= { hidden: false, addEventListener: () => {} };
	let C = null;
	try { C = await import("../web/core.js"); } catch (e) { check("t23 core: loads in Node", false, String(e?.message ?? e).slice(0, 160)); }
	if (C) {
		C.setTransport(null);
		const realFetch = globalThis.fetch;
		const answer = async (body, status = 200) => { globalThis.fetch = async () => new Response(body, { status, headers: { "content-type": "application/json" } }); try { return { ok: true, v: await C.api("/api/view/lock") }; } catch (e) { return { ok: false, e }; } };
		for (const [name, body] of [["a truncated body", "{\"held\": tr"], ["an empty body", ""], ["text", "not json"]]) {
			const r = await answer(body);
			check(`t23 core: api() on a 200 with ${name} rejects with 'unreadable answer' (never resolves to {})`, !r.ok && r.e?.unreadable === true && r.e?.message === "unreadable answer" && r.e?.status === 200, r.ok ? JSON.stringify(r.v) : `${r.e?.message} ${r.e?.unreadable}`);
		}
		const good = await answer("{\"held\": false}");
		check("t23 core: api() on a 200 with JSON resolves to it", good.ok && good.v?.held === false, JSON.stringify(good));
		const nul = await answer("null");
		check("t23 core: api() on a 200 with JSON null resolves to null (the source's shape check refuses it)", nul.ok && nul.v === null);
		const err = await answer("<html>bad gateway</html>", 502);
		check("t23 core: api() on a 502 with a non-JSON body still rejects with the HTTP status (not 'unreadable')", !err.ok && err.e?.status === 502 && err.e?.message === "HTTP 502" && !err.e?.unreadable, `${err.e?.message}`);
		globalThis.fetch = realFetch;
	}
}

// ---- Atlas Task 24 (Codex 005-03, 005-04, hypothesis 2): recall without a generated "About:" line, the occupied draft, the "not
// checked" chip mark. drafts.js holds the pure rules; composer.js only applies them.
{
	const D = await import("../web/drafts.js");
	const UA = "0000000a-0000-4000-8000-00000000000a", UB = "0000000b-0000-4000-8000-00000000000b";
	const has = (name) => typeof D[name] === "function";
	check("t24 drafts: recallText, typedOf, ownRecall, entryRecall, newerRecall and occupiedWords are exported functions",
		["recallText", "typedOf", "ownRecall", "entryRecall", "newerRecall", "occupiedWords"].every(has), ["recallText", "typedOf", "ownRecall", "entryRecall", "newerRecall", "occupiedWords"].filter((n) => !has(n)).join());
	if (["recallText", "typedOf", "ownRecall", "entryRecall", "newerRecall", "occupiedWords"].every(has)) {
		// recallText: every leading generated line ("About: " up to its newline) goes, so neither the line nor a uuid from it reaches
		// the field; a two-line About (the old double-About sends) loses both; a lone "About: x" with no newline was typed: kept whole.
		const wire = D.wireText([{ uuid: UA, name: "web-01" }], "recall me");
		check("t24 recallText: the wire text of a send about a guest recalls as the typed text alone (no About line, no uuid)",
			D.recallText(wire) === "recall me" && !D.recallText(wire).includes(UA), JSON.stringify(D.recallText(wire)));
		// (final review 2, D2: once, never repeatedly: a second line is the owner's text whatever its shape)
		check("t24 recallText: only the first generated About line goes; a second line, and a later line starting 'About: ', stay",
			D.recallText(`About: "b" (uuid ${UB})\nAbout: "a" (uuid ${UA})\nfirst\nAbout: later`) === `About: "a" (uuid ${UA})\nfirst\nAbout: later`);
		// (final review 2, T1: only the shapes wireText writes go; an unquoted names-only line carries no uuid and may be the owner's own
		// first line, so it is kept; the unquoted form WITH a uuid still goes: fx2 T1 below)
		check("t24 recallText: an older unquoted About line carrying a uuid goes too; plain text and a lone 'About: x' line are kept whole",
			D.recallText(`About: web-01 (uuid ${UA})\nhi`) === "hi" && D.recallText("plain words") === "plain words" && D.recallText("About: the weather") === "About: the weather" && D.recallText(null) === "");
		// typedOf moved from composer.js (the typed part of a pending or kept message).
		check("t24 typedOf: the typed part of a message sent about a guest", D.typedOf({ text: wire, ctx: [{ uuid: UA, name: "web-01" }] }) === "recall me");
		// The recall records: this page's own send keeps its chips (rebuilt as chips, judged like any chip); a transcript entry (CLI,
		// MCP, a reload's backlog) is text only, never chips.
		const own = D.ownRecall({ text: wire, ctx: [{ uuid: UA, name: "web-01" }] }, 5);
		const echo = D.entryRecall({ id: 5, role: "user", text: wire });
		check("t24 ownRecall: own send → its typed text and its own chips (copies), with its entry id",
			own.typed === "recall me" && own.ctx.length === 1 && own.ctx[0].uuid === UA && own.entry === 5 && own.own === true, JSON.stringify(own));
		check("t24 entryRecall: a transcript entry → its text without the About line and no chips", echo.typed === "recall me" && echo.ctx.length === 0 && echo.entry === 5, JSON.stringify(echo));
		// Whatever order the agent's reply and the stream's echo of the same send arrive in, the own record (with chips) wins; a newer
		// entry of another client wins over both; an older backlog entry never replaces a newer record.
		const replyFirst = D.newerRecall(D.newerRecall(null, own), echo), echoFirst = D.newerRecall(D.newerRecall(null, echo), own);
		const later = D.newerRecall(own, D.entryRecall({ id: 6, role: "user", text: "from the cli" })), older = D.newerRecall(own, D.entryRecall({ id: 4, role: "user", text: "older" }));
		const atSend = D.ownRecall({ text: wire, ctx: [{ uuid: UA, name: "web-01" }] }); // (no entry yet: the send is out)
		check("t24 newerRecall: the reply first or the echo first, the own send's chips are kept",
			replyFirst.ctx.length === 1 && echoFirst.ctx.length === 1 && replyFirst.own && echoFirst.own, JSON.stringify({ replyFirst, echoFirst }));
		check("t24 newerRecall: a newer entry (another client) wins; an older backlog entry never replaces a newer record; a send out now wins over an entry",
			later.typed === "from the cli" && later.ctx.length === 0 && older === own && D.newerRecall(echo, atSend) === atSend, JSON.stringify({ later, older }));
		// occupiedWords: what occupies a draft (Edit, Restore to draft and Up are off while any does), in one wording.
		const g = { uuid: UA, name: "web-01" }, sc = { name: "the host", scope: true };
		check("t24 occupiedWords: an empty draft (blank text too) is not occupied", D.occupiedWords({ text: "  \n", ctx: [], left: [] }) === null && D.occupiedWords({ text: "", ctx: [] }) === null);
		check("t24 occupiedWords: text → 'text'; guest chips or guests left out → 'guests'; both → 'text and guests'; scope chips alone → 'context'",
			D.occupiedWords({ text: "x", ctx: [], left: [] }) === "text" && D.occupiedWords({ text: "", ctx: [g], left: [] }) === "guests" && D.occupiedWords({ text: "", ctx: [], left: [g] }) === "guests"
			&& D.occupiedWords({ text: "x", ctx: [g], left: [] }) === "text and guests" && D.occupiedWords({ text: "", ctx: [sc], left: [] }) === "context"
			&& D.occupiedWords({ text: "x", ctx: [g, sc], left: [] }) === "text, guests and context");
	}
	// chipMark's fourth argument (ruling R5-B): the composer's fleet answer is "current", a read is out ("checking") or none is
	// current and none is out ("unchecked"): an unchecked guest chip says "not checked"; a uuid a loaded read lacked stays removed.
	const rows = [{ uuid: UB, name: "web-02" }];
	check("t24 chipMark: no current fleet answer and none out → a guest chip says 'not checked'; while a read is out it says nothing",
		D.chipMark({ uuid: UB, name: "web-02" }, [], false, "unchecked") === "not checked" && D.chipMark({ uuid: UB, name: "web-02" }, [], false, "checking") === null
		&& D.chipMark({ uuid: UB, name: "web-02" }, rows, true, "unchecked") === "not checked");
	check("t24 chipMark: a uuid an earlier good read lacked stays 'removed' whatever the check state; scope and name-only chips are unaffected; 'current' is today's rule",
		D.chipMark({ uuid: UA, name: "web-01" }, rows, true, "unchecked") === "removed" && D.chipMark({ uuid: UA, name: "web-01" }, rows, true, "checking") === "removed"
		&& D.chipMark({ name: "the host", scope: true }, [], false, "unchecked") === null && D.chipMark({ name: "x", unknown: true }, [], false, "unchecked") === "identity unknown"
		&& D.chipMark({ uuid: UA, name: "web-01" }, rows, true, "current") === "removed" && D.chipMark({ uuid: UB, name: "web-02" }, rows, true) === null);
}

// ---- Atlas Task 25 (Codex 005-05, ruling R5-E): kept messages across tabs. Each kept message has its own id; the stored draft
// holds the SET of kept messages and the ids already ended (discarded, restored); every write merges with what storage holds, so a
// tab's save never drops a kept id that is not ended and never brings back an ended one. Two stores over ONE fake storage play the
// two tabs (as two pages share localStorage).
{
	const D = await import("../web/drafts.js");
	const has = (name) => typeof D[name] === "function";
	check("t25 drafts: mergeKept and endKept are exported functions", has("mergeKept") && has("endKept"));
	const mk = () => { const m = new Map(); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } }; };
	const t = 1_700_000_000_000, K1 = { id: "k-1", rid: "r-1", at: t, text: "reboot web-01 tonight", ctx: [], why: "withdrawn" };
	if (has("mergeKept") && has("endKept")) {
		// (a) tab A stores a kept message; tab B (which never saw it) saves its own typing: the kept message stays in storage.
		const s = mk(), A = D.createDrafts(s, () => t), B = D.createDrafts(s, () => t);
		A.put("ops", { text: "", ctx: [], at: t, kept: [K1] });
		B.put("ops", { text: "b's words", ctx: [], at: t + 1 });
		const a = B.get("ops");
		check("t25 put: a save without the kept message never drops a stored kept id that is not ended (B's typing kept, A's kept message kept)",
			a?.text === "b's words" && a.kept?.length === 1 && a.kept[0].id === "k-1", JSON.stringify(a));
		// (b) tab A discards it (endKept: the id and its source request id are ended); the entry stays (it holds the ended ids) even
		// though nothing else is in it.
		const e = D.endKept({ kept: [K1], ended: [] }, "k-1");
		check("t25 endKept: the kept message leaves the set; its id and its source request id are ended",
			e.kept.length === 0 && e.ended.includes("k-1") && e.ended.includes("r-1"), JSON.stringify(e));
		A.put("ops", { text: "", ctx: [], at: t + 2, kept: e.kept, ended: e.ended });
		const b = A.get("ops");
		check("t25 put: after a discard the draft keeps the ended ids (the entry is not removed) and no kept message",
			!!b && !b.kept && b.ended?.includes("k-1"), JSON.stringify(b));
		// (c) tab B still holds the old kept message in memory and saves it back: it is not re-added (the second path).
		B.put("ops", { text: "b again", ctx: [], at: t + 3, kept: [K1] });
		const c = B.get("ops");
		check("t25 put: a stale tab writing back an ended kept message does not bring it back", c?.text === "b again" && !c.kept && c.ended?.includes("k-1"), JSON.stringify(c));
		// (d) both tabs settled the SAME send on their own (two kept ids, one source request id): one kept message, never two copies;
		// ending it in one tab ends the other's copy too (by its source request id).
		const K1b = { ...K1, id: "k-1b", at: t + 5 }, K2 = { id: "k-2", rid: "r-2", at: t + 6, text: "second", ctx: [], why: "refused", note: "text is required" };
		const m1 = D.mergeKept({ kept: [K1b] }, { kept: [{ ...K1, id: "k-1a" }] });
		check("t25 mergeKept: two kept messages from the same source request id are one", m1.kept.length === 1, JSON.stringify(m1));
		const m2 = D.mergeKept({ kept: [K1b, K2] }, { ended: ["k-1a", "r-1"] });
		check("t25 mergeKept: an ended source request id ends every kept copy of it; another kept message stays", m2.kept.map((x) => x.id).join() === "k-2", JSON.stringify(m2));
		// (e) the union is order-independent and sorted oldest first; the ended list is bounded to the newest ENDED_MAX ids.
		const u1 = D.mergeKept({ kept: [K2] }, { kept: [K1] }), u2 = D.mergeKept({ kept: [K1] }, { kept: [K2] });
		check("t25 mergeKept: the union of two tabs' kept messages, oldest first, whichever tab saves", u1.kept.map((x) => x.id).join() === "k-1,k-2" && u2.kept.map((x) => x.id).join() === "k-1,k-2");
		const many = Array.from({ length: 250 }, (_, i) => `e-${i}`), m3 = D.mergeKept({ ended: many }, {});
		check("t25 mergeKept: the ended ids are bounded to the newest ENDED_MAX (200)", D.ENDED_MAX === 200 && m3.ended.length === 200 && m3.ended[0] === "e-50" && m3.ended[199] === "e-249", String(m3.ended.length));
		// (f) a kept message stored before Task 25 (one object, no id) gets a DETERMINISTIC id: two tabs reading it agree, so the
		// merge cannot double it.
		const s2 = mk(), old = { text: "", ctx: [], at: t, kept: { text: "old words", ctx: [], why: "withdrawn" } };
		s2.setItem(D.DRAFT_KEY, JSON.stringify({ ops: old }));
		const x1 = D.createDrafts(s2, () => t).get("ops")?.kept, x2 = D.createDrafts(s2, () => t).get("ops")?.kept;
		check("t25 drafts: an old single kept object loads as a list of one with a deterministic id",
			x1?.length === 1 && x1[0].text === "old words" && typeof x1[0].id === "string" && x1[0].id === x2?.[0]?.id, JSON.stringify({ x1, x2 }));
		// (g) the accepted marker (the request id of the last send the agent added) is stored, so another tab can say "Added".
		const s3 = mk(), C = D.createDrafts(s3, () => t);
		C.put("ops", { text: "x", ctx: [], at: t, accepted: "r-9" });
		// (Task 26, item 1: the marker is an object naming what was sent; a request id string, as Task 25 stored it, loads as { rid })
		check("t25 drafts: the accepted marker is stored with the draft", C.get("ops")?.accepted?.rid === "r-9", JSON.stringify(C.get("ops")));
		C.put("dev", { text: "", ctx: [], at: t, accepted: "r-10" });
		check("t25 drafts: an entry holding only the accepted marker is kept (a tab holding that pending send reads it)", C.get("dev")?.accepted?.rid === "r-10");
	}
}

// ---- Final review 2 (fix wave): T4 (ended ids are filtered before the kept cap), T1 (recallText strips only the line shapes
// wireText writes, so an owner's own first line "About: …" survives Edit, Restore to draft and Up) and C1 (SEC-1: Unicode format
// characters in a guest name, bidi overrides and isolates among them, are escaped visibly in the About line and never dropped, so two
// names never merge and the chip shows what the line carries).
{
	const D = await import("../web/drafts.js");
	const UA = "0000000a-0000-4000-8000-00000000000a", UB = "0000000b-0000-4000-8000-00000000000b";
	const t = 1_700_000_000_000;
	// T4: 55 kept messages, the 10 oldest ended: the 45 that are not ended all survive (the cap of 50 applies after the filter).
	const many = Array.from({ length: 55 }, (_, i) => ({ id: `k-${String(i).padStart(2, "0")}`, rid: `r-${i}`, at: t + i, text: `kept ${i}`, ctx: [], why: "withdrawn" }));
	const ended = many.slice(0, 10).map((k) => k.id);
	const m = D.mergeKept({ kept: many, ended }, {});
	check("fx2 T4 mergeKept: ended ids are filtered before the kept cap (55 kept, 10 oldest ended → the 45 others all stay)",
		m.kept.length === 45 && m.kept[0].id === "k-10" && m.kept.at(-1).id === "k-54", `${m.kept.length} kept, last ${m.kept.at(-1)?.id}`);
	const mk = () => { const s = new Map(); return { getItem: (k) => (s.has(k) ? s.get(k) : null), setItem: (k, v) => { s.set(k, String(v)); }, removeItem: (k) => { s.delete(k); } }; };
	const st = mk();
	st.setItem(D.DRAFT_KEY, JSON.stringify({ ops: { text: "", ctx: [], at: t, kept: many, ended } }));
	const read = D.createDrafts(st, () => t + 100).get("ops")?.kept ?? [];
	check("fx2 T4 stored draft: a stored kept set read back filters its ended ids before the cap too (45 stay)",
		read.length === 45 && read.at(-1)?.id === "k-54", `${read.length} kept, last ${read.at(-1)?.id}`);
	// T1: only the generated shapes go.
	check("fx2 T1 recallText: an owner's own first line 'About: …' (not the generated form) is kept whole",
		D.recallText("About: my notes\nrestart it") === "About: my notes\nrestart it", JSON.stringify(D.recallText("About: my notes\nrestart it")));
	check("fx2 T1 recallText: today's generated line goes (quoted names, uuids, a scope), once only",
		D.recallText(D.wireText([{ uuid: UA, name: "web-01" }, { name: "the host", scope: true }], "q")) === "q");
	check("fx2 T1 recallText: the unquoted Task 20 form with a uuid goes (no uuid ever reaches the field); an unquoted names-only line is the owner's text (kept)",
		D.recallText(`About: web-01 (uuid ${UA})\nhi`) === "hi" && D.recallText("About: web-01\nhi") === "About: web-01\nhi");
	const typedOwn = D.typedOf({ text: D.wireText([{ uuid: UA, name: "web-01" }], "About: my notes\nrestart it"), ctx: [{ uuid: UA, name: "web-01" }] });
	check("fx2 T1 typedOf + recallText: a kept message about a guest whose typed text starts 'About: my notes' restores that line whole",
		D.recallText(typedOwn) === "About: my notes\nrestart it", JSON.stringify(D.recallText(typedOwn)));
	// D2 (Codex 006-02): structured provenance: a message that carried chips loses exactly its generated line, once; one with no
	// chips loses nothing; the owner's "About: …" lines (one or two) come back exactly, by Up (ownRecall), Edit and Restore (typedOf).
	const T1 = "About: web-01 only\nCheck the failed service.", T2 = "About: web-01 only\nAbout: and db-01\nCheck the failed service.";
	const g = [{ uuid: UA, name: "web-01" }];
	const exact = [T1, T2].every((t) => D.typedOf({ text: t, ctx: [] }) === t && D.typedOf({ text: D.wireText(g, t), ctx: g }) === t
		&& D.ownRecall({ text: t, ctx: [] }).typed === t && D.ownRecall({ text: D.wireText(g, t), ctx: g }).typed === t);
	check("fx2 D2 typedOf and ownRecall: the owner's text with one or two typed 'About:' lines comes back exactly, with no chips or with one (only the generated line goes, once)", exact);
	check("fx2 D2 typedOf: a generated line WITH its chips never reaches the field (no uuid); the line text of a message that carried chips is removed once only",
		!D.typedOf({ text: D.wireText(g, "x"), ctx: g }).includes(UA) && D.typedOf({ text: D.wireText(g, D.wireText(g, "x")), ctx: g }) === D.wireText(g, "x"));
	check("fx2 T1 ownRecall: this page's own send whose typed text starts 'About: my notes' recalls it whole",
		D.ownRecall({ text: D.wireText([{ uuid: UA, name: "web-01" }], "About: my notes\nx"), ctx: [{ uuid: UA, name: "web-01" }] }).typed === "About: my notes\nx");
	// C1: the review's crafted name (RLO, a quote, a decoy uuid), written with \u escapes.
	const crafted = `web‮10-bew" (uuid ${UB}), "x`;
	const w = D.wireText([{ uuid: UA, name: crafted }], "q"), head = w.split("\n")[0];
	check("fx2 C1 wireText: no Unicode format character (Cf: bidi overrides, isolates, marks, ZWJ, BOM) reaches the About line; the RLO is escaped visibly",
		!/\p{Cf}/u.test(w) && head.includes("⟨U+202E⟩") && head.endsWith(`(uuid ${UA})`), JSON.stringify(head));
	const pairs = ["a‎b", "a‏b", "a⁦b", "a⁩b", "a‪b", "a‍b", "a﻿b", "ab"].map((n) => D.wireText([{ uuid: UA, name: n }], ""));
	check("fx2 C1 wireText: names that differ only by a format character stay different on the wire (escaped, never dropped)",
		new Set(pairs).size === pairs.length && pairs.every((p) => !/\p{Cf}/u.test(p)), JSON.stringify(pairs));
	check("fx2 C1 visibleName: exported; escapes each run of format characters as '⟨U+XXXX …⟩' and leaves other text alone",
		typeof D.visibleName === "function" && D.visibleName("a‮⁦b") === "a⟨U+202E U+2066⟩b" && D.visibleName("web-01") === "web-01" && D.visibleName(null) === "",
		typeof D.visibleName === "function" ? JSON.stringify(D.visibleName("a‮⁦b")) : "missing");
	check("fx2 C1 recallText: the escaped crafted name's About line is still recognised as generated (recall gives the text alone)",
		D.recallText(w) === "q", JSON.stringify(D.recallText(w)));
}

// ---- Final review 2 (D1, Codex 006-01): every member of the plans and windows lists is checked before the answer counts as read.
{
	let A = null;
	try { A = await import("../web/authority.js"); } catch (e) { check("fx2 D1 authority: loads", false, String(e?.message ?? e).slice(0, 120)); }
	if (A) {
		const P = { id: "p-abcdefghij12", verb: "vm_clean_reboot", summary: "Reboot web-01.", status: "pending" };
		const W = { id: "w-1", conversation: "lab", vms: [{ name: "web-01", uuid: "00000000-0000-4000-8000-000000000001" }], end: "2026-12-19T10:00:00Z", note: null };
		const badPlans = { "pending [null]": { pending: [null] }, "pending [{}]": { pending: [{}] }, "pending mixed": { pending: [P, null] }, "id not a string": { pending: [{ ...P, id: 7 }] },
			"summary missing": { pending: [{ id: P.id, verb: P.verb }] }, "recent [null]": { pending: [], recent: [null] }, "running [{}]": { pending: [], running: [{}] } };
		const badPl = Object.entries(badPlans).filter(([, a]) => A.plansShapeOk(a)).map(([n]) => n);
		check("fx2 D1 plansShapeOk: a list holding an unusable member ([null], [{}], a mixed list, a wrong id, no summary, in pending, recent or running) is refused",
			badPl.length === 0 && A.plansShapeOk({ pending: [P], recent: [P], running: [P] }), badPl.join(", "));
		const badWins = { "[null]": [null], "[{}]": [{}], "mixed": [W, {}], "vms not a list": [{ ...W, vms: null }], "a vm without a name": [{ ...W, vms: [{}] }], "conversation missing": [{ id: "w-2", vms: [] }] };
		const badW = Object.entries(badWins).filter(([, a]) => A.windowsShapeOk(a)).map(([n]) => n);
		check("fx2 D1 windowsShapeOk: a list holding an unusable window ([null], [{}], a mixed list, vms not a list or without names, no conversation) is refused",
			badW.length === 0 && A.windowsShapeOk([W]) && A.windowsShapeOk([]), badW.join(", "));
	}
}

// ---- Atlas Task 26 (Codex 007-01, 007-02, 007-03; rulings R7-A, R7-B): drafts across tabs say what was sent and lose nothing ----
// The pure rules live in drafts.js: a draft's signature (its trimmed text, its chips by key and the guests left out past the cap, by
// key), the accepted marker that names what was sent and is ordered by the send's own time, the draft's revision, parking another
// tab's displaced draft as one kept, unsent entry (deduplicated by signature, refused at its cap), and recall that leaves out a
// generated-looking first line VISIBLY. Two stores over ONE fake storage play two tabs.
{
	const D = await import("../web/drafts.js");
	const has = (name) => typeof D[name] === "function";
	const fns = ["sameDraft", "newerMarker", "parkDraft", "recallSplit", "emptyDraft"];
	check("t26 drafts: sameDraft, newerMarker, parkDraft, recallSplit and emptyDraft are exported functions", fns.every(has), fns.filter((n) => !has(n)).join());
	const mk = () => { const m = new Map(); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } }; };
	const t = 1_700_000_000_000;
	const UA = "0000000a-0000-4000-8000-00000000000a", UB = "0000000b-0000-4000-8000-00000000000b", UC = "0000000c-0000-4000-8000-00000000000c";
	const A = { uuid: UA, name: "web-01" }, B = { uuid: UB, name: "db-01" }, C = { uuid: UC, name: "app-01" };
	// Item 1: the accepted marker names what was sent (text, chips, guests left out) and an OLDER marker never overwrites a NEWER one:
	// the order is the send's own time (stamped at Send), with the request id as the tie-break, never the time it settled.
	{
		const s = mk(), TA = D.createDrafts(s, () => t), TB = D.createDrafts(s, () => t);
		const m2 = { rid: "r-new", at: t + 20, text: "second words", ctx: [A], left: [] }, m1 = { rid: "r-old", at: t + 10, text: "first words", ctx: [], left: [] };
		TA.put("ops", { text: "", ctx: [], at: t, accepted: m2 }); // the newer send settled first
		TB.put("ops", { text: "", ctx: [], at: t + 1, accepted: m1 }); // the older send settled later: it must not overwrite
		const got = TA.get("ops")?.accepted;
		check("t26 item 1: two sends settle out of order; the marker of the NEWER send (by its send time) stands",
			got?.rid === "r-new" && got?.text === "second words" && got?.ctx?.[0]?.uuid === UA, JSON.stringify(got));
		check("t26 item 1: newerMarker orders by the send's time, then the request id; a missing marker loses",
			has("newerMarker") && D.newerMarker(m1, m2)?.rid === "r-new" && D.newerMarker(m2, m1)?.rid === "r-new" && D.newerMarker(null, m1)?.rid === "r-old"
			&& D.newerMarker({ ...m1, rid: "r-b" }, { ...m1, rid: "r-a" })?.rid === "r-b");
		// A marker stored before Task 26 (the request id alone, a string) still loads, with nothing to compare a draft against.
		const s2 = mk(); s2.setItem(D.DRAFT_KEY, JSON.stringify({ ops: { text: "", ctx: [], at: t, accepted: "r-legacy" } }));
		const leg = D.createDrafts(s2, () => t).get("ops")?.accepted;
		check("t26 item 1: a pre-Task-26 marker (a request id string) loads as { rid } with no words to compare", leg?.rid === "r-legacy" && leg.text === undefined, JSON.stringify(leg));
	}
	// The signature: text (trimmed, as Send trims it), chips by key (a guest by uuid, whatever its name; a scope by its words) and the
	// guests left out by key. Identical text with different chips is a DIFFERENT draft.
	if (has("sameDraft")) {
		check("t26 sameDraft: identical text with different chips is a different draft",
			!D.sameDraft({ text: "check it", ctx: [A] }, { text: "check it", ctx: [B] }) && !D.sameDraft({ text: "check it", ctx: [A] }, { text: "check it", ctx: [] }));
		check("t26 sameDraft: the same text (trimmed), the same chips in any order and a renamed guest (same uuid) are the same draft",
			D.sameDraft({ text: " check it \n", ctx: [A, B] }, { text: "check it", ctx: [B, { ...A, name: "web-01-renamed" }] }));
		check("t26 sameDraft: a different omission state (guests left out past the cap) is a different draft",
			!D.sameDraft({ text: "x", ctx: [A], left: [B] }, { text: "x", ctx: [A], left: [C] }) && !D.sameDraft({ text: "x", ctx: [A], left: [B] }, { text: "x", ctx: [A] }));
		check("t26 sameDraft: a scope chip counts (its words); an empty draft equals only an empty draft (null counts as empty)",
			!D.sameDraft({ text: "x", ctx: [{ name: "the host", scope: true }] }, { text: "x", ctx: [] }) && D.sameDraft(null, { text: "  ", ctx: [] }) && !D.sameDraft(null, { text: "x" }));
		check("t26 emptyDraft: no text (after trimming), no chips, no guests left out", D.emptyDraft({ text: " \n", ctx: [] }) && D.emptyDraft(null) && !D.emptyDraft({ text: "", ctx: [A] }));
	}
	// Item 3: the stored draft carries its revision; the pending send carries its send time and the guests left out.
	{
		const s = mk(), T = D.createDrafts(s, () => t);
		T.put("ops", { text: "words", ctx: [A], left: [B], at: t, rev: "rev-1", pending: { request_id: "r-1", text: "words", ctx: [A], left: [B], at: t + 5, state: "sending" } });
		const g = T.get("ops");
		check("t26 item 3: the revision is stored with the draft; the pending send keeps its send time and its guests left out",
			g?.rev === "rev-1" && g.pending?.at === t + 5 && g.pending?.left?.[0]?.uuid === UB, JSON.stringify(g));
		s.setItem(D.DRAFT_KEY, JSON.stringify({ ops: { text: "x", ctx: [], at: t, rev: "bad rev!" } }));
		check("t26 item 3: a revision of no usable shape is dropped (the draft still loads)", T.get("ops")?.text === "x" && T.get("ops").rev === undefined);
	}
	// Item 3: parking another tab's displaced draft as ONE kept, unsent entry ("parked"): text, chips and guests left out intact, it
	// survives a store round trip; the same displaced draft is never parked twice while it is kept; never an empty draft; at the cap
	// (PARK_MAX parked entries, or the kept list full) it is refused, so it can never push out a real kept message.
	if (has("parkDraft")) {
		const disp = { text: "b's own words", ctx: [A], left: [B] };
		const p1 = D.parkDraft([], disp, t, "park-1");
		const s = mk(), T = D.createDrafts(s, () => t);
		T.put("ops", { text: "a's words", ctx: [], at: t, kept: p1.kept });
		const back = T.get("ops")?.kept?.[0];
		check("t26 parkDraft: the displaced draft becomes one kept entry (why parked) with its text, chips and guests left out, and survives a store round trip",
			p1.parked === true && back?.why === "parked" && D.typedOf(back) === "b's own words" && back.ctx?.[0]?.uuid === UA && back.left?.[0]?.uuid === UB && back.id === "park-1", JSON.stringify(back));
		const p2 = D.parkDraft(p1.kept, { text: "b's own words ", ctx: [{ ...A, name: "renamed" }], left: [B] }, t + 1, "park-2");
		check("t26 parkDraft: the same displaced draft (same signature) is not parked twice while it is kept", p2.parked === false && p2.reason === "duplicate" && p2.kept.length === 1);
		const p3 = D.parkDraft(p1.kept, { text: "b's own words", ctx: [C], left: [B] }, t + 1, "park-3");
		check("t26 parkDraft: identical text with different chips is another draft: parked", p3.parked === true && p3.kept.length === 2);
		// (fix round 1, Minor 4: only PARKED entries count for the duplicate test: a displaced draft equal to a withdrawn or refused
		// kept message is still parked, or it would live only as long as that kept message)
		const wk = [{ id: "k-w", rid: "r-w", at: t, text: "b's own words", ctx: [], why: "withdrawn" }];
		const pw = D.parkDraft(wk, { text: "b's own words", ctx: [] }, t + 1, "park-w");
		check("t26 parkDraft: a displaced draft equal to a withdrawn kept message is still parked (dedup against parked entries only)", pw.parked === true && pw.kept.length === 2, JSON.stringify(pw));
		check("t26 parkDraft: an empty displaced draft is never parked", D.parkDraft([], { text: " ", ctx: [] }, t, "x").parked === false);
		let k = [];
		for (let i = 0; i < D.PARK_MAX; i++) k = D.parkDraft(k, { text: `draft ${i}`, ctx: [] }, t + i, `pk-${i}`).kept;
		const over = D.parkDraft(k, { text: "one too many", ctx: [] }, t + 99, "pk-x");
		check(`t26 parkDraft: at PARK_MAX (${D.PARK_MAX}) parked entries a further one is refused (reason cap), nothing dropped`,
			Number.isInteger(D.PARK_MAX) && D.PARK_MAX > 0 && D.PARK_MAX < 50 && over.parked === false && over.reason === "cap" && over.kept.length === D.PARK_MAX);
		const real = Array.from({ length: 49 }, (_, i) => ({ id: `k-${i}`, rid: `r-${i}`, at: t + i, text: `kept ${i}`, ctx: [], why: "withdrawn" }));
		const full = D.parkDraft([...real, { id: "k-49", rid: "r-49", at: t + 49, text: "kept 49", ctx: [], why: "refused" }], { text: "displaced", ctx: [] }, t + 60, "pk-y");
		check("t26 parkDraft: with the kept list full (50 real kept messages) parking is refused and no real kept message is pushed out",
			full.parked === false && full.reason === "cap" && full.kept.length === 50 && full.kept.every((x) => x.why !== "parked"));
	}
	// Item 4 (R7-B): recall from the TRANSCRIPT (no structured provenance) leaves a generated-looking first line out VISIBLY:
	// recallSplit gives the text Up puts in the field AND the line it left out, so the composer can show it ("Left out: …") and put it
	// back as plain text. recallText keeps its contract (the field's text).
	if (has("recallSplit")) {
		const q = D.recallSplit('About: "db-01"\nCheck it.');
		check("t26 recallSplit: an authored quoted first line (the generated shape) is left out and returned as the omitted line",
			q.typed === "Check it." && q.omitted === 'About: "db-01"', JSON.stringify(q));
		const g = D.recallSplit(D.wireText([A], "restart it"));
		check("t26 recallSplit: a real generated line is left out and named (uuid included, as plain text)",
			g.typed === "restart it" && g.omitted === `About: "web-01" (uuid ${UA})`, JSON.stringify(g));
		const u = D.recallSplit(`About: web-01 (uuid ${UA}) only\nhi`);
		check("t26 recallSplit: an authored uuid-bearing line is left out and named", u.typed === "hi" && u.omitted === `About: web-01 (uuid ${UA}) only`, JSON.stringify(u));
		const two = D.recallSplit('About: "a"\nAbout: "b"\nthe words');
		check("t26 recallSplit: of two successive authored lines only the first is left out (named); the second stays in the text",
			two.typed === 'About: "b"\nthe words' && two.omitted === 'About: "a"', JSON.stringify(two));
		const plain = D.recallSplit("About: web-01 only\nx");
		check("t26 recallSplit: text with no generated shape is kept whole and nothing is named", plain.typed === "About: web-01 only\nx" && plain.omitted === null);
		const e = D.entryRecall({ id: 7, role: "user", text: 'About: "db-01"\nCheck it.' });
		check("t26 entryRecall: a transcript recall carries the left-out line; recallText still gives the field's text",
			e.typed === "Check it." && e.omitted === 'About: "db-01"' && e.ctx.length === 0 && D.recallText('About: "db-01"\nCheck it.') === "Check it.", JSON.stringify(e));
		const o = D.ownRecall({ text: D.wireText([A], "own words"), ctx: [A] }, 9);
		check("t26 ownRecall: structured provenance is unchanged (nothing named as left out)", o.typed === "own words" && !o.omitted, JSON.stringify(o));
	}
}

// ---- Atlas Task 15: the two wave A unit suites run as part of this one (one command for the "pure web modules" row) ----------------
// richtext-units-test.mjs (Task 12: parseRich, linkTarget, langOf, tokenise) and chartblock-units-test.mjs (Task 14: the chart
// spec, caption, window, budget, coverage and load with a fake fetch) keep their own files and can still run alone; here each runs
// as a child process with its output shown, and a failing suite counts as (at least) one failure.
{
	const { spawnSync } = await import("node:child_process");
	const { fileURLToPath } = await import("node:url");
	// (final review E5, TRI-13/TST-10: poll-units-test.mjs, poll.js the one scheduler, is folded in too, so a poll.js change is
	// caught by the row's one command)
	// (Atlas phase 3 Task 2: scene3d-p3-units-test.mjs, the map's pure modules, folded in the same way)
	for (const f of ["richtext-units-test.mjs", "chartblock-units-test.mjs", "poll-units-test.mjs", "scene3d-p3-units-test.mjs"]) {
		const r = spawnSync(process.execPath, [fileURLToPath(new URL(`./${f}`, import.meta.url))], { encoding: "utf8" });
		const lines = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n");
		const ok = (l) => /^(PASS|ok)\s/.test(l) && !/^PASS (chartblock|richtext) units:/.test(l); // (a suite's own summary line is shown, as is poll's "ALL PASS")
		for (const l of lines) if (!ok(l)) console.log(`  ${f}: ${l}`);
		check(`suite: ${f} passes (${lines.filter(ok).length} passing checks)`, r.status === 0, r.status === 0 ? "" : `exit ${r.status}`);
	}
}

console.log(`${failures ? "FAIL" : "PASS"} units-test: ${failures} failure(s)`);
process.exit(failures);
