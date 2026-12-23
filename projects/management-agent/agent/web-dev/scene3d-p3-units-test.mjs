// scene3d-p3-units-test.mjs: DEV ONLY. Node unit checks of the Atlas phase 3 map's pure modules (no browser, no THREE, no DOM).
// Task 2 starts it with web/scene3d-look.js: how a guest's block state is composed from its row and its vm-stats sample (design
// section 15, R9-D: every property its own channel, and the channels combine), the two label lines, the metric chooser's values on
// their fixed domains, the scene summary's state words and the label column's fold rule (colliding labels fold into a counted group).
// Task 3 adds web/scene3d-host.js: the tower host's model (cage, disks, fans, zone tints) and its plate's words (R9-E).
// Later phase 3 tasks add their own pure modules here.
//
//   node projects/management-agent/agent/web-dev/scene3d-p3-units-test.mjs      (exit code = number of failures)
//
// Only modules that touch no DOM, timer or storage at import may be imported here.

import * as MODEL from "../web/model.js";
const { buildRow } = MODEL;

let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };
const J = (x) => JSON.stringify(x);

let LOOK = null;
try { LOOK = await import("../web/scene3d-look.js"); } catch (e) { check("scene3d-look.js loads in Node (pure: no THREE, no DOM)", false, String(e?.message ?? e).slice(0, 200)); }
const { blockState, labelLines, METRICS, metricValue, ageWords, blockSummary, placeLabels, seatFocused } = LOOK ?? {};
const fn = (f) => typeof f === "function";

// ---- fixtures: rows built exactly as the console builds them (model.js buildRow) --------------------------------------------------
const NOW = Date.parse("2026-12-19T14:00:00Z");
const vm = (name, extra = {}) => ({ name, uuid: `u-${name}`, power_state: "Running", vcpus: 2, memory_gib: 4, tags: [], networks: [], ...extra });
const okInv = (name, extra = {}) => ({ vm: name, uuid: `u-${name}`, status: "ok", collected_at: new Date(NOW - 600_000).toISOString(), units: { watched: [], failed: [] }, patch: { pending: 0, security: 0, reboot_needed: false }, os: { kernel_current: true }, ...extra });
const row = (name, vmExtra = {}, invExtra = {}) => buildRow(vm(name, vmExtra), okInv(name, invExtra));
const downInv = { units: { watched: [{ unit: "nginx.service", active: "failed" }], failed: [] } };
// A vm-stats sample as scene3d-layout.js statsSample keeps it (cpu = the sum over vCPUs, MiB/s figures, free MiB), plus diskw.
const sample = (o = {}, ageMs = 30_000) => ({ at: NOW - ageMs, cpu: null, tx: null, rx: null, free: null, diskw: null, none: false, ...o });

if (LOOK) {
	check("METRICS: exactly cpu, mem, netrx, diskw in the chooser's order", J(METRICS) === J(["cpu", "mem", "netrx", "diskw"]), J(METRICS));

	// ---- 015-01: what a guest's new entry says about its known faults (issueStep), as a table ------------------------------------------
	{
	// The skip reasons are the broker's own strings (broker/inventory.ts skipWhy, PATCHING_WHY).
	const iss = LOOK.issueStep, WHY = { sandbox: "sandbox (untrusted; it trusts only the sandbox key)", halted: "not running (halted)", patching: "patching in progress (an rb_patch or patch_vm plan is running)" };
	const N1 = { unit: "nginx.service", active: "active" }, R1 = { unit: "redis.service", active: "active" }, off = (u) => ({ ...u, active: "failed" }), unk = (u) => ({ ...u, active: "unknown" });
	const month = (m, result) => ({ month: m, result });
	/** An entry as the broker writes it: healthy, with `patch`, `os` and `units` fields laid over. */
	const ent = ({ patch = {}, os = {}, units = {}, ...o } = {}) => okInv("web-01", { ...o, os: { kernel_current: true, ...os }, patch: { manager: "dnf", pending: 0, security: 0, reboot_needed: false, monthly: month("2026-12", "ok"), ...patch }, units: { failed: [], watched: [N1], ...units } });
	const bare = (o = {}) => ent({ collected_at: null, stale: true, patch: { manager: "dnf", pending: null, security: null, reboot_needed: null, monthly: month("2026-12", "ok") }, os: { kernel_current: null }, units: { watched: [unk(N1)] }, ...o });
	const G = (o) => buildRow(vm("web-01"), ent(o)), B = (o) => buildRow(vm("web-01"), bare(o));
	const down = (o) => B({ status: "unreachable", stale: false, ...o }), skip = (o) => B({ status: "skipped", skipped_why: WHY.patching, ...o }), missing = () => buildRow(vm("web-01"), undefined), unread = () => buildRow(vm("web-01"), undefined, "not read");
	if (!fn(iss)) check("015-01: issueStep is there", false, "missing");
	else {
		/** Each step's words ("a+b", or null for silence), from a first row that is only the baseline. */
		const run = (...rows) => { let k; return rows.map((r) => { const x = iss(k, r); k = x.known; return [x.say ?? []].flat().join("+") || null; }); };
		const is = (name, got, want) => check(`015-01: ${name}`, J(got) === J(want), J(got));
		// Every fault kind (its healthy entry with that one fault), and the same entry with that part not read.
		const KIND = {
			unreachable: [{ status: "unreachable" }, null], "failed read": [{ status: "failed" }, null],
			watched: [{ units: { watched: [off(N1)] } }, { units: { watched: [unk(N1)] } }], security: [{ patch: { security: 3 } }, { patch: { security: null } }],
			reboot: [{ patch: { reboot_needed: true } }, { patch: { reboot_needed: null } }], kernel: [{ os: { kernel_current: false } }, { os: { kernel_current: null } }],
			"failed patch": [{ patch: { monthly: month("2026-12", "failed") } }, { patch: { monthly: month("2027-01", null) } }], "failed unit": [{ units: { failed: ["x.service"], watched: [N1] } }, null], stale: [{ stale: true }, null],
		};
		const bad = [];
		for (const [k, [fault, blank]] of Object.entries(KIND)) {
			const first = /^(unreachable|failed read)$/.test(k) ? down(fault) : G(fault), outage = /^(unreachable|failed read)$/.test(k);
			const lastOk = outage ? ent() : ent({ ...fault, stale: true });
			const NEXT = {
				"ok": [G(), "cleared"], "ok, old": [G({ stale: true }), k === "stale" ? null : "stale"], "ok, part not read": blank && [G(blank), null],
				"incomplete, part read": [G({ status: "incomplete" }), k === "failed unit" ? null : "cleared"], "incomplete, part not read": blank && [G({ status: "incomplete", ...blank }), null],
				"unreachable": [down(), outage ? null : "unreachable"], "unreachable, last_ok": [down({ last_ok: lastOk }), outage ? null : "unreachable"], "failed": [down({ status: "failed" }), outage ? null : "unreachable"],
				"skipped": [skip(), null], "skipped, last_ok": [skip({ last_ok: lastOk }), null], "no entry": [missing(), null], "unread": [unread(), null], "the same fault": [first, null],
			};
			for (const [n, c] of Object.entries(NEXT)) {
				if (!c) continue;
				const got = run(first, c[0], G(), G()), want = [null, c[1], c[1] === "cleared" ? null : "cleared", null];
				if (J(got) !== J(want)) bad.push([k, n, got]);
			}
		}
		check("015-01: every fault kind by every entry: only that part read well clears it, and it is cleared once", !bad.length, J(bad));
		// Two faults at once: "cleared" needs both.
		const pairs = Object.entries(KIND).filter(([k]) => ["watched", "security", "reboot", "kernel", "failed patch"].includes(k)), bad2 = [];
		const mix = (...os) => os.reduce((a, o) => ({ ...a, ...o, patch: { ...a.patch, ...o.patch }, os: { ...a.os, ...o.os }, units: { ...a.units, ...o.units } }), {});
		for (const [a, [fa]] of pairs) for (const [b, [fb, nb]] of pairs) if (a !== b) { const got = run(G(mix(fa, fb)), G(nb), G()); if (got[1] === "cleared" || got[2] !== "cleared") bad2.push([a, b, got]); }
		check("015-01: two faults, one read well and the other not read: not cleared until the second is", !bad2.length, J(bad2));
		is("a service down and 3 security updates, then the service up with security not read", run(G({ patch: { security: 3 }, units: { watched: [off(N1)] } }), G({ patch: { security: null } }), G()), [null, null, "cleared"]);
		is("unreachable with last_ok security 3, then an incomplete read with no count", run(G(), down({ last_ok: ent({ patch: { security: 3 }, stale: true }) }), G({ status: "incomplete", patch: { security: null } })), [null, "unreachable+security", null]);
		// The review's three silent new faults, and more of the kind.
		is("nginx down, nginx unwatched (forgotten silently), redis down later: said", run(G({ units: { watched: [off(N1), R1] } }), G({ units: { watched: [R1] } }), G({ units: { watched: [off(R1)] } })), [null, null, "watched"]);
		is("nginx down, unwatched, watched again and down: a new fault", run(G({ units: { watched: [off(N1)] } }), G({ units: { watched: [] } }), G({ units: { watched: [off(N1)] } })), [null, null, "watched"]);
		is("nginx down, unwatched, healthy: no clearance", run(G({ units: { watched: [off(N1)] } }), G({ units: { watched: [] } }), G({ units: { watched: [] } })), [null, null, null]);
		is("December's patch failed, January empty, January's fails: said", run(G({ patch: { monthly: month("2026-12", "failed") } }), G({ patch: { monthly: month("2027-01", null) } }), G({ patch: { monthly: month("2027-01", "failed") } }), G({ patch: { monthly: month("2027-01", "ok") } })), [null, null, "failed", "cleared"]);
		is("December's patch failed, January empty, a unit fails: said", run(G({ patch: { monthly: month("2026-12", "failed") } }), G({ patch: { monthly: month("2027-01", null) } }), G({ patch: { monthly: month("2027-01", null) }, units: { failed: ["x.service"] } })), [null, null, "failed"]);
		is("a failed patch, then not targeted: kept until a good run", run(G({ patch: { monthly: month("2026-12", "failed") } }), G({ patch: { monthly: month("2027-01", "not_targeted") } }), G({ patch: { monthly: month("2027-02", "ok") } })), [null, null, "cleared"]);
		is("security, unreachable, a good read with no count, unreachable again: the second outage is said", run(G({ patch: { security: 2 } }), down(), G({ patch: { security: null } }), down()), [null, "unreachable", null, "unreachable"]);
		is("a second service down, a second failed unit, a graver and a lesser new fault: each is said", [
			run(G({ units: { watched: [off(N1), R1] } }), G({ units: { watched: [off(N1), off(R1)] } }))[1], run(G({ units: { failed: ["x.service"] } }), G({ units: { failed: ["x.service", "y.service"] } }))[1],
			run(G({ patch: { security: 1 } }), G({ patch: { security: 1 }, units: { watched: [off(N1)] } }))[1], run(G({ units: { watched: [off(N1)] } }), G({ patch: { security: 1 }, units: { watched: [off(N1)] } }))[1]], ["watched", "failed", "watched", "security"]);
		is("an outage over with its known security updates still there: they are named, as before", run(G({ patch: { security: 2 } }), down(), G({ patch: { security: 2 } }), G({ patch: { security: 2 } })), [null, "unreachable", "security", null]);
		is("a skipped guest's old figures are no news; they are said when a read finds them", run(G(), skip({ last_ok: ent({ patch: { security: 3 }, stale: true }) }), G({ patch: { security: 3 } })), [null, null, "security"]);
		is("a guest first seen skipped: its first fault is said; first seen unread: it is the baseline", [run(skip(), down())[1], run(unread(), down())[1]], ["unreachable", null]);
	}
	// ---- R16: the last known urgent guests, while the inventory is unread (scene3d-focus.js lastKnownUrgent) ---------------------------------
	{
		const { lastKnownUrgent: LK } = await import("../web/scene3d-focus.js");
		if (!fn(LK)) check("R16: lastKnownUrgent is there", false, "missing");
		else {
			const now = new Date(2026, 11, 23, 9, 30).getTime(), iso = (...d) => new Date(...d).toISOString();
			const g = (n, u, o = {}, v = {}) => buildRow(vm(n, { uuid: u, ...v }), { ...ent(), uuid: u, vm: n, ...o }), cur = (n, u, v = {}) => buildRow(vm(n, { uuid: u, ...v }), undefined, "not read");
			const at = iso(2026, 11, 23, 8, 5), old = iso(2026, 11, 22, 23, 17), dn = { units: { failed: [], watched: [off(N1)] } };
			const last = { generated_at: iso(2026, 11, 23, 9, 0), rows: [g("log-01", "u-l", { status: "unreachable", collected_at: at }), g("web-03", "u-w", { ...dn, collected_at: old }), g("cache-01", "u-c", { ...dn, collected_at: null }), g("db-01", "u-d", { patch: { security: 3 } }), g("ok-01", "u-o")] };
			const L = (rows, l = last) => { const x = LK(l, rows, now); return [x.items.map((i) => `${i.uuid} ${i.name} ${(i.faults ?? []).map((f) => `${f.word} ${f.seen}`).join(", ")}${i.now ? ` ${i.now}` : ""}`), x.words]; };
			const all = [cur("log-01", "u-l"), cur("web-03", "u-w"), cur("cache-01", "u-c"), cur("db-01", "u-d"), cur("ok-01", "u-o")];
			const is = (n, got, want) => check(`R16: ${n}`, J(got) === J(want), J(got));
			is("the fault-level guests of the last good read, with the time the evidence was collected (the date when not today; time unknown with none)", L(all)[0], ["u-c cache-01 service down time unknown", "u-l log-01 unreachable seen 08:05", "u-w web-03 service down seen 22 Dec 23:17"]);
			is("a renamed guest keeps its record, a rebuilt one (same name, new uuid) and a removed one do not, a halted one says so", L([cur("log-02", "u-l"), cur("web-03", "u-new"), cur("cache-01", "u-c", { power_state: "Halted" })])[0], ["u-c cache-01 service down time unknown now halted", "u-l log-02 unreachable seen 08:05"]);
			const { knownFaults: KF } = await import("../web/scene3d-focus.js");
			/** The state after several good reads, each a list of rows, as model.js keeps it. */
			const after = (...reads) => { let faults; for (const x of reads) faults = KF?.(x, faults); return { ...last, rows: reads.at(-1), faults }; };
			const X = [cur("x", "u-x")], gx = (o) => g("x", "u-x", o), dead = (o = {}) => bare({ status: "unreachable", stale: false, collected_at: at, ...o }), none = (o = {}) => bare({ status: "skipped", skipped_why: WHY.patching, ...o });
			is("(fr1) an unreachable guest over an older service fault: each fault with its own time", L(X, { ...last, rows: [gx(dead({ last_ok: { ...ent(dn), collected_at: old } }))] }), [["u-x x unreachable seen 08:05, service down seen 22 Dec 23:17"], "last known urgent, not current: x unreachable, seen 08:05 and service down, seen 22 Dec 23:17"]);
			is("(fr1) a fault the feed still holds is listed with the time of the read that showed it: skipped since; no entry since; the unit's state not read since", [
				L(X, after([gx(dead())], [gx(none())]))[0], L(X, after([gx({ ...dn, collected_at: old })], [buildRow(vm("x", { uuid: "u-x" }), undefined)]))[0], L(X, after([gx({ ...dn, collected_at: old })], [gx({ units: { failed: [], watched: [unk(N1)] }, collected_at: at })]))[0]],
				[["u-x x unreachable seen 08:05"], ["u-x x service down seen 22 Dec 23:17"], ["u-x x service down seen 22 Dec 23:17"]]);
			is("(fr1) a fault a later read showed to be over is not listed; one seen again has the later time", [L(X, after([gx(dead())], [gx({ collected_at: at })])), L(X, after([gx({ ...dn, collected_at: old })], [gx({ ...dn, collected_at: at })]))[0]], [[[], "none urgent at the last read, 09:00"], ["u-x x service down seen 08:05"]]);
			is("(fr1) none urgent is said only when every guest was answered for: skipped, no entry and a unit not read are counted, a sandbox is not", L(all, { ...last, rows: [g("ok-01", "u-o"), g("a", "u-a", none()), buildRow(vm("b", { uuid: "u-b" }), undefined), g("c", "u-c", { units: { failed: [], watched: [unk(N1)] } }), buildRow(vm("s", { uuid: "u-s", tags: ["sandbox"] }), undefined)] }), [[], "none known urgent at the last read, 09:00; 3 guests not read then"]);
			is("(fr1) the year is said when it is not this one; a time to come and a number are no time", [iso(2025, 11, 31, 22, 0), iso(2026, 11, 23, 11, 0), 0].map((t) => L(X, { ...last, rows: [gx({ ...dn, collected_at: t })] })[0][0]), ["u-x x service down seen 31 Dec 2025 22:00", "u-x x service down time unknown", "u-x x service down time unknown"]);
			is("(fw2 N1) a guest whose own entry is stale is not answered for: none urgent is not said without it", L(all, { ...last, rows: [g("ok-01", "u-o"), g("a", "u-a", { stale: true })] }), [[], "none known urgent at the last read, 09:00; 1 guest not read then"]);
			is("the old figures of a guest that could not be read carry their own time", L([cur("x", "u-x")], { ...last, rows: [g("x", "u-x", { ...bare({ status: "skipped", skipped_why: WHY.halted }), last_ok: { ...ent(dn), collected_at: old } })] })[0], ["u-x x service down seen 22 Dec 23:17"]);
			is("nothing urgent at the last read: no list, and only that read is spoken of", L(all, { ...last, rows: [g("ok-01", "u-o")] }), [[], "none urgent at the last read, 09:00"]);
			is("no earlier read; every such guest gone from the list", [L(all, null), L([cur("ok-01", "u-o")])], [[[], "no earlier read is known"], [[], "the last known urgent guests are no longer in the list"]]);
		}
	}

	// ---- fw2 M1, M3: which inventory entry is a guest's, and an inventory that was never collected (model.js joinInventory) -------------------
	{
		const join = MODEL.joinInventory, X = [{ name: "new", uuid: "u-1", power_state: "Running" }, { name: "other", uuid: "u-2", power_state: "Running" }], e = (n, u, o = {}) => ({ vm: n, uuid: u, status: "ok", collected_at: "2026-12-23T08:00:00Z", ...o });
		const got = (vms) => (fn(join) ? X.map((v) => { const x = join(X, { generated_at: "x", vms })(v); return x ? `${x.vm} ${x.status}` : null; }) : "missing");
		const ghost = e("old", "u-1", { status: "skipped", skipped_why: "not in XO's list", collected_at: "2026-12-23T09:00:00Z" });
		check("model (fw2 M1): two inventory records with one uuid after a rename: the one under XO's current name, whatever the order and the times; with none under it, the newest; the uuid decides, never the name",
			J([got([e("new", "u-1"), ghost]), got([ghost, e("new", "u-1")]), got([e("old", "u-1", { collected_at: "2026-12-23T07:00:00Z" }), e("older", "u-1", { status: "failed", collected_at: "2026-12-23T08:30:00Z" })]), got([e("older", "u-1", { status: "failed", collected_at: "2026-12-23T08:30:00Z" }), e("old", "u-1", { collected_at: null })]), got([e("new", "u-9"), e("other", "u-2")])])
				=== J([["new ok", null], ["new ok", null], ["older failed", null], ["older failed", null], [null, "other ok"]]), J([got([e("new", "u-1"), ghost]), got([ghost, e("new", "u-1")])]));
		const un = (i) => { const w = MODEL.unreadOf?.(null, i); return w === undefined ? "missing" : w?.words ?? null; }, sk = (o = {}) => e("a", "u-1", { status: "skipped", skipped_why: "not collected yet", collected_at: null, ...o });
		check("model (fw2 M3): never collected is the broker's answer with no collection time and every guest skipped with nothing behind it; one real entry, or a full run, is not that",
			J([un({ generated_at: null, vms: [sk(), sk()] }), un({ generated_at: null, vms: [] }), un({ generated_at: null, vms: [sk(), e("b", "u-2")] }), un({ generated_at: null, vms: [sk({ last_ok: e("a", "u-1") })] }), un({ generated_at: "2026-12-23T08:00:00Z", vms: [sk()] })]) === J(["not collected yet", "not collected yet", null, null, null]), J([un({ generated_at: null, vms: [sk()] })]));
	}
	// (finish) A unit whose state was not read ("unknown") is not down: no fault on the row, and it is kept by name, so it does not vanish.
	{ const r = G({ units: { watched: [N1, unk(R1)] } }), m = G({ units: { watched: [off(N1), unk(R1)] } }), n = (x) => [x.issues.includes("watched"), x.issues.includes("attention"), x.watchedDown.map((u) => u.unit), x.watchedUnread?.map((u) => u.unit) ?? null];
		check("model: a watched unit whose state was not read is not down, and is kept as not read", J(n(r)) === J([false, false, [], ["redis.service"]]) && J(n(m)) === J([true, true, ["nginx.service"], ["redis.service"]]), J([n(r), n(m)])); }
	if (fn(iss)) { const say = (...rows) => { let k; return rows.map((r) => { const x = iss(k, r); k = x.known; return x.say.join("+") || null; }); }, W = (u) => G({ units: { watched: [u] } });
		const got = [say(W(N1), W(unk(N1)), W(N1)), say(W(N1), W(unk(N1)), W(off(N1))), say(W(off(N1)), W(unk(N1)), W(off(N1)), W(N1))];
		check("issueStep: a watched unit not read is no evidence: no new fault, no clearance, and the fault back is not new", J(got) === J([[null, null, null], [null, null, "watched"], [null, null, null, "cleared"]]), J(got)); }
	// ---- 015-01: the words for a guest whose faults are not (all) known -----------------------------------------------------------------
	const said = (r) => { const st = blockState(r, null, NOW); return [LOOK.tipParts(r, st, null, NOW).issue, st.fault?.level ?? null, labelLines(r, st)[1].includes("?")]; };
	const WORDS = [
		["healthy", G(), "no issue"], ["healthy Windows (no security count, no kernel answer, by design)", G({ kind: "windows", patch: { manager: "windows-update", security: null }, os: { kernel_current: null }, windows: { reboot_pending: false } }), "no issue"],
		["healthy Arch (no security data, by design)", G({ patch: { manager: "pacman", security: null } }), "no issue"],
		["no security count", G({ patch: { security: null } }), "? security not read"], ["no reboot answer", G({ patch: { reboot_needed: null } }), "? reboot not read"],
		["a watched unit not read", G({ units: { watched: [unk(N1)] } }), "? watched units not read"], ["one unit down, another not read", G({ units: { watched: [off(N1), unk(R1)] } }), "▼ service down"],
		["a read cut short", G({ status: "incomplete", patch: { security: null, reboot_needed: null } }), "? security, reboot, failed units not read"],
		["a fault and a part not read", G({ patch: { security: 2, reboot_needed: null } }), "◆ security"],
		["a sandbox", buildRow(vm("web-01", { tags: ["sandbox"] }), bare({ status: "skipped", skipped_why: WHY.sandbox })), "? not inventoried (sandbox)"],
		["halted", skip({ skipped_why: WHY.halted }), "? faults unknown (not running)"], ["being patched", skip(), "? faults unknown (patching in progress)"], ["no entry", missing(), "? faults unknown (not collected)"], ["unread", unread(), "? faults unknown"],
	];
	const badW = WORDS.map(([n, r, w]) => [n, said(r), w]).filter(([, [got, , drawn], w]) => got !== w || (w.startsWith("?") && drawn));
	check("015-01: the words: which part was not read, or why nothing is; a healthy guest's words as they were; none of it drawn on the label", !badW.length, J(badW));
	}

	// ---- blockState (R9-D) ----------------------------------------------------------------------------------------------------------
	const plain = row("web-01");
	const zero = blockState(plain, sample({ cpu: 0 }), NOW);
	check("blockState: a measured 0 is fill 0, not missing (an empty fill, never a hatch)", zero?.fill === 0 && zero.missing === false && zero.halted === false && zero.fault === null, J(zero));
	const none = blockState(plain, null, NOW);
	check("blockState: no sample (null) is fill null and missing (a hatch, never 0)", none?.fill === null && none.missing === true && none.halted === false, J(none));
	const noneAnswer = blockState(plain, sample({ none: true }), NOW);
	check("blockState: an empty successful answer (none) is missing too", noneAnswer?.fill === null && noneAnswer.missing === true, J(noneAnswer));
	const noCpu = blockState(plain, sample({ rx: 1.5 }), NOW);
	check("blockState: a sample without the chosen figure (CPU) is missing, never 0", noCpu?.fill === null && noCpu.missing === true, J(noCpu));
	const full = blockState(plain, sample({ cpu: 200 }), NOW);
	check("blockState: CPU is the share of the guest's OWN vCPUs (200 over 2 vCPUs = full)", full?.fill === 1 && full.missing === false, J(full));
	const over = blockState(plain, sample({ cpu: 260 }), NOW);
	check("blockState: a reading over the domain clamps to a full fill", over?.fill === 1, J(over));
	const halfway = blockState(plain, sample({ cpu: 100 }), NOW);
	check("blockState: 100 % summed over 2 vCPUs is half a fill", Math.abs((halfway?.fill ?? -1) - 0.5) < 1e-9, J(halfway));

	const halted = row("legacy-01", { power_state: "Halted" });
	const hStale = blockState(halted, sample({ cpu: 40 }, 9 * 60_000), NOW);
	check("blockState: halted with a stale sample is halted, fill null (halted wins the fill), and keeps the sample's age in words",
		hStale?.halted === true && hStale.fill === null && hStale.missing === false && hStale.ageWords === "9 min old", J(hStale));
	const hNone = blockState(halted, null, NOW);
	check("blockState: halted with no sample is halted, not missing, and has no age", hNone?.halted === true && hNone.fill === null && hNone.missing === false && hNone.ageWords === null, J(hNone));

	const down = row("web-03", {}, downInv);
	const svc = blockState(down, sample({ cpu: 30 }), NOW);
	check("blockState: a watched unit down is a fault with the glyph ▼ and the word \"service down\"", svc?.fault?.word === "service down" && svc.fault.glyph === "▼" && typeof svc.fill === "number", J(svc));
	const mf = blockState(down, null, NOW);
	check("blockState: missing + fault keep both flags (hatch AND the fault word)", mf?.missing === true && mf.fill === null && mf.fault?.word === "service down", J(mf));
	const hf = blockState(buildRow(vm("web-09", { power_state: "Halted" }), okInv("web-09", downInv)), null, NOW);
	check("blockState: halted + fault keep both flags", hf?.halted === true && hf.fault?.word === "service down", J(hf));
	const unreach = blockState(buildRow(vm("log-01"), { vm: "log-01", uuid: "u-log-01", status: "unreachable", collected_at: new Date(NOW).toISOString() }), sample({ cpu: 10 }), NOW);
	check("blockState: an unreachable guest is a fault with its own glyph and word", unreach?.fault?.word === "unreachable" && unreach.fault.glyph === "✕" && unreach.fault.level === "fault", J(unreach));
	const sec = blockState(row("web-02", {}, { patch: { pending: 3, security: 2, reboot_needed: false } }), sample({ cpu: 10 }), NOW);
	check("blockState: security updates are attention, not a fault, with a glyph and a word", sec?.fault?.word === "security" && sec.fault.level !== "fault" && Boolean(sec.fault.glyph), J(sec));

	const aged = blockState(plain, sample({ cpu: 50 }, 4 * 60_000 + 5000), NOW);
	check("blockState: a sample past 3 minutes carries its age in words (\"4 min old\") and still fills", aged?.ageWords === "4 min old" && typeof aged.fill === "number", J(aged));
	const fresh = blockState(plain, sample({ cpu: 50 }, 170_000), NOW);
	check("blockState: a sample within 3 minutes has no age words", fresh?.ageWords === null, J(fresh));
	const tooOld = blockState(plain, sample({ cpu: 50 }, 10 * 60_000), NOW, "cpu", { limitMs: 180_000 });
	check("blockState: past the caller's freshness limit the figure is no longer drawn (missing) but its age stays", tooOld?.missing === true && tooOld.fill === null && tooOld.ageWords === "10 min old", J(tooOld));
	const paused = blockState(row("sbx-03", { power_state: "Paused" }), null, NOW);
	check("blockState: a paused guest with no sample is missing, not halted", paused?.missing === true && paused.halted === false, J(paused));

	// metric argument: the chooser's metric drives the fill
	const memState = blockState(plain, sample({ cpu: 0, free: 1024 }), NOW, "mem");
	check("blockState: with metric mem the fill is memory used of the allocation (4 GiB, 1 GiB free = 0.75)", Math.abs((memState?.fill ?? -1) - 0.75) < 1e-9 && memState.missing === false, J(memState));
	const rxState = blockState(plain, sample({ rx: 0 }), NOW, "netrx");
	check("blockState: with metric netrx a measured 0 is fill 0", rxState?.fill === 0 && rxState.missing === false, J(rxState));

	// ---- labelLines ----------------------------------------------------------------------------------------------------------------
	const ll = (r, s, m = "cpu") => (fn(labelLines) ? labelLines(r, s, m) : null);
	const lz = ll(plain, zero);
	check("labelLines: two lines, the name first", Array.isArray(lz) && lz.length === 2 && lz[0] === "web-01", J(lz));
	check("labelLines: a measured 0 reads \"0 %\"", /(^|\s)0 %/.test(lz?.[1] ?? ""), J(lz));
	check("labelLines: no sample says \"no sample\"", /no sample/.test(ll(plain, none)?.[1] ?? ""), J(ll(plain, none)));
	const lh = ll(halted, hStale);
	check("labelLines: halted says \"halted\" and keeps the age", /halted/.test(lh?.[1] ?? "") && /9 min old/.test(lh?.[1] ?? ""), J(lh));
	const lmf = ll(down, mf);
	check("labelLines: missing + fault keep \"no sample\" AND the glyph and word", /no sample/.test(lmf?.[1] ?? "") && /▼ service down/.test(lmf?.[1] ?? ""), J(lmf));
	const la = ll(plain, aged);
	check("labelLines: the age stays on line 2 (\"4 min old\")", /4 min old/.test(la?.[1] ?? "") && /50 %/.test(la?.[1] ?? "") === false && /25 %/.test(la?.[1] ?? ""), J(la));
	const lto = ll(plain, tooOld);
	check("labelLines: a figure past the freshness limit says \"no sample\" and its age, never its old value", /no sample/.test(lto?.[1] ?? "") && /10 min old/.test(lto?.[1] ?? "") && !/25 %/.test(lto?.[1] ?? ""), J(lto));
	const lhf = ll(buildRow(vm("web-09", { power_state: "Halted" }), okInv("web-09", downInv)), hf);
	check("labelLines: halted + fault keep both words", /halted/.test(lhf?.[1] ?? "") && /service down/.test(lhf?.[1] ?? ""), J(lhf));
	const longName = "a-very-long-guest-name-that-goes-on-and-on-01";
	const lln = ll(row(longName), mf);
	check("labelLines: a long name never pushes a state word out (line 2 holds them whole)", lln?.[0] === longName && /no sample/.test(lln?.[1] ?? ""), J(lln));
	check("labelLines: the metric's own word and unit (mem in MiB, rx and disk in MB/s)",
		/mem 3072 MiB/.test(ll(plain, memState, "mem")?.[1] ?? "") && /rx 0 MB\/s/.test(ll(plain, rxState, "netrx")?.[1] ?? ""), J([ll(plain, memState, "mem"), ll(plain, rxState, "netrx")]));

	// ---- metricValue (fixed domains) -----------------------------------------------------------------------------------------------
	const mv = (m, r, s) => (fn(metricValue) ? metricValue(m, r, s) : null);
	const noAlloc = buildRow(vm("x-01", { memory_gib: undefined }), undefined);
	const memNo = mv("mem", noAlloc, sample({ free: 512 }));
	check("metricValue(mem) with no allocation: frac null, unit MiB (used cannot be read from free MiB alone, so value null)", memNo?.frac === null && memNo.unit === "MiB" && memNo.value === null, J(memNo));
	const memUsed = mv("mem", noAlloc, sample({ memUsed: 1800 }));
	check("metricValue(mem) with no allocation but a used figure: MiB with no fill", memUsed?.frac === null && memUsed.unit === "MiB" && memUsed.value === 1800, J(memUsed));
	const noAllocState = blockState(noAlloc, sample({ memUsed: 1800 }), NOW, "mem");
	check("blockState(mem) with a value but no allocation: no fill and NOT missing (a number with no scale, never a hatch)", noAllocState?.fill === null && noAllocState.missing === false, J(noAllocState));
	const cpuNoV = mv("cpu", buildRow(vm("x-02", { vcpus: undefined }), undefined), sample({ cpu: 40 }));
	check("metricValue(cpu) with no vCPU count: value null (it cannot be put on the per-vCPU domain)", cpuNoV?.value === null && cpuNoV.frac === null && cpuNoV.unit === "%", J(cpuNoV));
	const rx0 = mv("netrx", plain, sample({ rx: 0 })), rxTop = mv("netrx", plain, sample({ rx: 125 / 1.048576 })), rxMid = mv("netrx", plain, sample({ rx: 1 }));
	check("metricValue(netrx): MB/s, log scale over 0-125 MB/s, 0 gives frac 0 (never NaN), 125 MB/s gives 1, 1 MiB/s sits low but above 0",
		rx0?.frac === 0 && rx0.unit === "MB/s" && Math.abs((rxTop?.frac ?? 0) - 1) < 1e-9 && rxMid?.frac > 0.2 && rxMid.frac < 0.5 && Math.abs(rxMid.value - 1.048576) < 1e-9, J([rx0, rxTop, rxMid]));
	const dw = mv("diskw", plain, sample({ diskw: 500 / 1.048576 })), dwNull = mv("diskw", plain, sample({ cpu: 4 }));
	check("metricValue(diskw): 500 MB/s is the top of its log domain; no figure is null, never 0", Math.abs((dw?.frac ?? 0) - 1) < 1e-9 && dw.unit === "MB/s" && dwNull?.value === null && dwNull.frac === null, J([dw, dwNull]));
	const negative = mv("netrx", plain, sample({ rx: -3 }));
	check("metricValue: a negative or non-finite figure is no sample, not a number", negative?.value === null && mv("cpu", plain, sample({ cpu: NaN }))?.value === null, J(negative));

	// ---- ageWords ----------------------------------------------------------------------------------------------------------------------
	check("ageWords: none within 3 min, whole minutes after (floor), none for no sample or an empty answer",
		fn(ageWords) && ageWords(sample({}, 179_000), NOW) === null && ageWords(sample({}, 181_000), NOW) === "3 min old" && ageWords(sample({}, 7 * 60_000 + 59_000), NOW) === "7 min old"
		&& ageWords(null, NOW) === null && ageWords(sample({ none: true }, 600_000), NOW) === null);

	// ---- blockSummary: the text alternative names every state ---------------------------------------------------------------------
	if (fn(blockSummary)) {
		const entries = [["web-01", plain, zero], ["web-04", row("web-04"), full], ["dns-01", row("dns-01"), none], ["legacy-01", halted, hNone], ["cache-01", row("cache-01", {}, downInv), svc], ["web-03", down, mf]].map(([name, r, s]) => ({ name, row: r, state: s }));
		const t = blockSummary(entries, "cpu");
		check("blockSummary: names the metric and its domain, the lowest and highest readings, no sample, halted and each fault word",
			/CPU/.test(t) && /web-01 0 %/.test(t) && /web-04 100 %/.test(t) && /no sample: [^.;]*dns-01/.test(t) && /no sample: [^.;]*web-03/.test(t) && /halted: legacy-01/.test(t) && /cache-01 ▼ service down/.test(t) && /web-03 ▼ service down/.test(t), t);
	} else check("blockSummary exists", false);

	{ // (final fix wave item 3, final review I3: a failed read shows as "not read", never "no sample") the vm-stats read failing and the
		// guest with no sample in force: missing (the hatch stays) AND notRead, and every word says "not read"; a guest with a fresh sample
		// keeps its figure while reads fail; with reads working, no sample is "no sample"
		const { tipParts: tp, listEntry: le } = LOOK;
		const nr = blockState(plain, null, NOW, "cpu", { notRead: true }), nrOld = blockState(plain, sample({ cpu: 30 }, 900_000), NOW, "cpu", { limitMs: 180_000, notRead: true });
		const fr = blockState(plain, sample({ cpu: 30 }), NOW, "cpu", { notRead: true }), ok0 = blockState(plain, null, NOW, "cpu", { notRead: false });
		const w = (st, smp = null) => [labelLines(plain, st, "cpu")[1], fn(tp) ? tp(plain, st, smp, NOW, "cpu").metric : null, fn(le) ? le(plain, st, smp, NOW, "cpu").reading : null];
		const sum = blockSummary([{ name: "web-01", row: plain, state: nr }, { name: "dns-01", row: row("dns-01"), state: ok0 }], "cpu");
		check("final fix wave item 3: with the vm-stats read failing, a guest with no sample in force is missing (hatched) and notRead: its label, tooltip and list say 'cpu not read' (with the last sample's age when there is one), never 'no sample'; a fresh sample keeps its figure; reads working, no sample is 'no sample'; the summary names the two apart",
			nr.missing === true && nr.notRead === true && J(w(nr)) === J(["cpu not read", "cpu not read", "cpu not read"])
			&& nrOld.notRead === true && /^cpu not read · last sample 15 min old/.test(w(nrOld, sample({ cpu: 30 }, 900_000))[1] ?? "")
			&& fr.missing === false && fr.notRead === false && /cpu 15/.test(w(fr)[0]) && ok0.notRead === false && w(ok0)[0] === "cpu no sample"
			&& /not read: web-01/.test(sum) && /no sample: dns-01/.test(sum) && !/no sample: [^.;]*web-01/.test(sum), J({ nr: w(nr), old: w(nrOld, sample({ cpu: 30 }, 900_000)), fr: w(fr), ok0: w(ok0), sum }));
	}

	// ---- seatFocused (R14-2, Codex 014-02): the label with the keyboard focus, seated apart from the others ---------------------------
	if (fn(seatFocused)) {
		const B = { x0: 0, y0: 40, x1: 700, y1: 300 }, card = { x0: 200, y0: 60, x1: 540, y1: 280 }, it = { key: "vm:f", x0: 300, y0: 100, x1: 400, y1: 126, alts: [{ dx: 0, dy: 27 }, { dx: 270, dy: 0 }] };
		const at = (d) => ({ x0: it.x0 + d.dx, x1: it.x1 + d.dx, y0: it.y0 + d.dy, y1: it.y1 + d.dy }), over = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
		const inB = (r) => r.x0 >= B.x0 && r.x1 <= B.x1 && r.y0 >= B.y0 && r.y1 <= B.y1;
		const slot = { key: "vm:f", x0: 570, x1: 670, y0: 100, y1: 126 };
		const keep = seatFocused(it, slot, [slot], [], [card], B);
		check("seatFocused (R14-2): a label already placed clear of the open panels does not move when it takes the focus", keep.dx === 270 && keep.dy === 0 && keep.clear, JSON.stringify(keep));
		const alt = seatFocused(it, null, [], [], [card], B);
		check("seatFocused (R14-2): a label whose own place is under a panel takes its first slot clear of it", alt.dx === 270 && alt.dy === 0 && alt.clear, JSON.stringify(alt));
		const wall = { key: "wall", x0: 541, y0: 40, x1: 700, y1: 300, hard: true };
		const beside = seatFocused(it, null, [], [wall], [card], B), rb = at(beside);
		check("seatFocused (R14-2): with no slot clear, the nearest place beside the panel and every hard obstacle, inside the bounds", beside.clear && inB(rb) && !over(rb, card) && !over(rb, wall), JSON.stringify([beside, rb]));
		const other = { key: "vm:o", x0: 90, y0: 40, x1: 197, y1: 300 }, lone = seatFocused({ ...it, alts: [] }, null, [other], [], [card], B);
		check("seatFocused (R14-2): a place clear of the other labels is taken before a nearer one over them", lone.clear && !over(at(lone), other) && !over(at(lone), card), JSON.stringify(lone));
		const crowd = seatFocused(it, null, [{ key: "vm:o", x0: 0, y0: 0, x1: 700, y1: 400 }], [], [card], B);
		check("seatFocused (R14-2): with labels everywhere it lies over them, never under the panel", crowd.clear && !over(at(crowd), card), JSON.stringify(crowd));
		// (found by eye in this round's captures: a label went 550 px from its guest to be clear of the others)
		const row = { key: "vm:o", x0: 0, y0: 40, x1: 1240, y1: 300 }, far = seatFocused(it, null, [row], [], [card], { ...B, x1: 1400 });
		check("seatFocused (R14-2): a place clear of the other labels but much farther (over 160 px) does not take the label away from its guest", far.clear && Math.hypot(far.dx, far.dy) < 300 && !over(at(far), card), JSON.stringify(far));
		const none = seatFocused(it, null, [], [], [{ x0: 0, y0: 0, x1: 700, y1: 300 }], B);
		check("seatFocused (R14-2): with no room beside the panels it says so (clear false) and keeps its own place", none.clear === false && none.dx === 0 && none.dy === 0, JSON.stringify(none));
	} else check("seatFocused (R14-2) exists", false);
	// ---- placeLabels: the label column's collisions fold into counted groups ---------------------------------------------------------
	if (fn(placeLabels)) {
		// three VM labels in a row 20 px apart (each 80 px wide): the first wins, the other two fold into its group
		const lab = (key, x, y, prio = 4) => ({ key, x0: x, y0: y - 8, x1: x + 80, y1: y + 8, prio, fold: true });
		const r1 = placeLabels([lab("vm:a", 0, 0), lab("vm:b", 20, 0), lab("vm:c", 40, 0), lab("vm:d", 300, 0)], []);
		{ // (Task 7 fix round 1, I4; R9-C) an urgent (pinned) label under a hard panel escapes it, with an offset (its leader)
			const urgent = { key: "vm:u", x0: 400, y0: 200, x1: 480, y1: 216, prio: 3, pin: true, fold: true };
			const box = { key: "layers-box", x0: 380, x1: 700, y0: 150, y1: 400, hard: true };
			const ru = placeLabels([urgent], [box], { x0: 0, y0: 0, x1: 900, y1: 500 }), o = ru.offset.get("vm:u");
			const at = o && { x0: urgent.x0 + o.dx, x1: urgent.x1 + o.dx, y0: urgent.y0 + o.dy, y1: urgent.y1 + o.dy };
			check("placeLabels (Task 7 fix round 1, I4): an urgent label under a hard panel is shown OUTSIDE it, moved by an offset (a leader joins it to its block), never left under it",
				ru.shown.has("vm:u") && Boolean(o) && !(at.x0 < box.x1 && at.x1 > box.x0 && at.y0 < box.y1 && at.y1 > box.y0), J({ shown: [...ru.shown], o }));
		}
		{ // (final fix wave item 1) the same, with a second hard obstacle level with the label right beside the panel (the focus row, which
			// shows while Layers is open) and the space above, below and right of the panel out of bounds: the label escapes beside the panel a label height down
			const urgent = { key: "vm:u", x0: 400, y0: 60, x1: 480, y1: 76, prio: 3, pin: true, fold: true };
			const box = { key: "layers-box", x0: 380, x1: 700, y0: 50, y1: 400, hard: true }, row = { key: "focusrow", x0: 0, x1: 380, y0: 40, y1: 78, hard: true };
			const ru = placeLabels([urgent], [box, row], { x0: 0, y0: 40, x1: 720, y1: 400 }), o = ru.offset.get("vm:u");
			const at = o && { x0: urgent.x0 + o.dx, x1: urgent.x1 + o.dx, y0: urgent.y0 + o.dy, y1: urgent.y1 + o.dy };
			const hit = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
			check("placeLabels (final fix wave item 1): an urgent label under a hard panel, with another hard obstacle level with it beside the panel, escapes beside the panel a label height up or down, under neither",
				ru.shown.has("vm:u") && Boolean(o) && !hit(at, box) && !hit(at, row), J({ o, at }));
		}
		check("placeLabels: colliding VM labels fold into the first placed label's group; a clear one shows",
			r1.shown.has("vm:a") && r1.shown.has("vm:d") && !r1.shown.has("vm:b") && J(r1.groups.get("vm:a")) === J(["vm:b", "vm:c"]), J({ shown: [...r1.shown], groups: [...r1.groups] }));
		// priority: a fault label (prio 3) wins over an ordinary one that comes first in the list
		const r2 = placeLabels([lab("vm:plain", 0, 0, 4), lab("vm:fault", 10, 0, 3)], []);
		check("placeLabels: a priority label wins the collision", r2.shown.has("vm:fault") && !r2.shown.has("vm:plain") && J(r2.groups.get("vm:fault")) === J(["vm:plain"]), J({ shown: [...r2.shown], groups: [...r2.groups] }));
		// Fix round 1 (review Important 1): a label folds ONLY on a collision with another label. Over another guest's block it still
		// shows: in a free slot of its own column (an alt clear of blocks) when there is one, else where it is. Its own block never counts.
		const blk = [{ key: "vm:a", x0: -40, y0: -20, x1: -2, y1: 20 }, { key: "vm:x", x0: 230, y0: -20, x1: 260, y1: 20 }];
		const r3 = placeLabels([lab("vm:a", 0, 0), lab("vm:b", 200, 0)], blk);
		check("placeLabels: a label over another guest's block is still shown (folding is for label collisions only)", r3.shown.has("vm:a") && r3.shown.has("vm:b") && r3.groups.size === 0, J({ shown: [...r3.shown], groups: [...r3.groups] }));
		const r3b = placeLabels([lab("vm:a", 0, 0), { ...lab("vm:b", 200, 0), alts: [{ dx: 0, dy: -30 }] }], blk);
		check("placeLabels: a label over another block prefers a slot of its column clear of blocks", r3b.shown.has("vm:b") && J(r3b.offset.get("vm:b")) === J({ dx: 0, dy: -30 }), J({ offset: [...r3b.offset] }));
		// Fix round 1 (review Important 2, R9-C): an urgent (fault) label is exempt from label collisions: two colliding faults both show,
		// and a fault never folds behind a component, a lane or an ordinary label placed before it.
		const r7 = placeLabels([{ key: "c:host", x0: 0, y0: -8, x1: 90, y1: 8, prio: 1, fold: false }, { ...lab("vm:f1", 10, 0, 3), pin: true }, { ...lab("vm:f2", 20, 0, 3), pin: true }, lab("vm:p", 30, 0)], []);
		check("placeLabels: urgent (pinned) labels always show, two colliding faults included; the ordinary one folds",
			r7.shown.has("vm:f1") && r7.shown.has("vm:f2") && !r7.shown.has("vm:p") && ![...r7.groups.values()].flat().some((k) => k === "vm:f1" || k === "vm:f2"), J({ shown: [...r7.shown], groups: [...r7.groups] }));
		// a label that collides at its middle may take another slot to its block's right (above or below) before folding
		const r6 = placeLabels([lab("vm:a", 0, 0), { ...lab("vm:b", 20, 0), alts: [{ dx: 0, dy: -20 }, { dx: 0, dy: 20 }] }], []);
		check("placeLabels: a colliding label takes its first free other slot (reported in offset) instead of folding",
			r6.shown.has("vm:b") && J(r6.offset.get("vm:b")) === J({ dx: 0, dy: -20 }) && !r6.groups.size, J({ shown: [...r6.shown], offset: [...r6.offset], groups: [...r6.groups] }));
		// bounds: an alternative slot outside the stage is never taken (the own place stays a candidate)
		const r8 = placeLabels([lab("vm:a", 0, 0), { ...lab("vm:b", 20, 0), alts: [{ dx: 0, dy: -40 }, { dx: 0, dy: 40 }] }], [], { x0: -100, y0: -10, x1: 400, y1: 100 });
		check("placeLabels: an alternative slot outside the bounds is skipped for the next one inside", r8.shown.has("vm:b") && J(r8.offset.get("vm:b")) === J({ dx: 0, dy: 40 }), J({ offset: [...r8.offset] }));
		// Atlas phase 3 Task 3: the block under the pointer is a HARD obstacle: no label lands on it (a label moving under the pointer
		// would take the pointer off the canvas and drop the hover, so the tooltip vanished). The label takes another slot, else folds.
		const hard = [{ key: "vm:x", x0: 190, y0: -20, x1: 260, y1: 20, hard: true }];
		const r9 = placeLabels([lab("vm:a", 0, 0), { ...lab("vm:b", 200, 0), alts: [{ dx: 0, dy: -30 }] }], hard);
		check("placeLabels: a label never lands on the hovered block (hard obstacle): it takes another slot clear of it",
			r9.shown.has("vm:b") && J(r9.offset.get("vm:b")) === J({ dx: 0, dy: -30 }), J({ shown: [...r9.shown], offset: [...r9.offset] }));
		const r10 = placeLabels([lab("vm:a", 0, 0), lab("vm:b", 200, 0)], hard);
		check("placeLabels: a label whose every slot covers the hovered block folds rather than cover it", !r10.shown.has("vm:b") && [...r10.groups.values()].flat().includes("vm:b"), J({ shown: [...r10.shown], groups: [...r10.groups] }));
		const r11 = placeLabels([{ ...lab("vm:x", 200, 0), special: true }], hard);
		check("placeLabels: the hovered guest's own label is never kept off its own block's rectangle", r11.shown.has("vm:x"), J([...r11.shown]));
		// special (hovered, focused, the card's) always shows
		const r4 = placeLabels([lab("vm:a", 0, 0), { ...lab("vm:b", 10, 0), special: true, prio: 0 }], []);
		check("placeLabels: a hovered, focused or open label always shows", r4.shown.has("vm:b"), J({ shown: [...r4.shown], groups: [...r4.groups] }));
		// a non-folding label (a component) that collides is just hidden; every folding label is either shown or in exactly one group
		const many = Array.from({ length: 60 }, (_, i) => lab(`vm:${i}`, (i % 10) * 30, Math.floor(i / 10) * 12));
		const r5 = placeLabels([{ key: "c:host", x0: 0, y0: -8, x1: 60, y1: 8, prio: 1, fold: false }, ...many], []);
		const grouped = [...r5.groups.values()].flat();
		check("placeLabels: 60 crowded labels: every one is shown or in exactly one group (nothing lost, nothing twice)",
			many.every((m) => r5.shown.has(m.key) !== grouped.includes(m.key)) && new Set(grouped).size === grouped.length && r5.shown.has("c:host"), J({ shown: r5.shown.size, grouped: grouped.length }));
	} else check("placeLabels exists", false);
}

// ---- Atlas phase 3 Task 3: the schematic tower host (R9-E), web/scene3d-host.js hostModel and plateParts ------------------------------
// The cage tells a failed read from an empty one: a failed read is "not-read" (hatched, "disks not read", the last-read list kept only
// as words with its time), a good read with no disks is "empty" ("no disks reported"); reported disks are listed members in reported
// order (bay id and status), never a claimed position; a missing sensor gives no tint; fans are listed by name.
let HOST = null;
try { HOST = await import("../web/scene3d-host.js"); } catch (e) { check("scene3d-host.js loads in Node (pure: no THREE, no DOM at import)", false, String(e?.message ?? e).slice(0, 200)); }
if (HOST) {
	const { hostModel, plateParts } = HOST;
	const hw = (disks, extra = {}) => ({ config: { pct: { watch: 75, alert: 85, critical: 90 } }, readings: { at: new Date(NOW - 20_000).toISOString(),
		sensors: [{ name: "01-Inlet Ambient", c: 22, critical: 42 }, { name: "02-CPU 1", c: 51, critical: 70 }, { name: "03-CPU 2", c: 66, critical: 70 }],
		fans: [{ name: "Fan 1", pct: 32, health: "OK" }, { name: "Fan 2", pct: null, health: "OK" }],
		ctrl: disks === null ? null : { slot: 1, status: "OK", disks: disks.map(([bay, status]) => ({ bay, status })) }, ...extra } });
	const good = hostModel(hw([["1I:1:1", "OK"], ["2I:1:3", "Failed"]]), true, NOW - 20_000, NOW);
	check("hostModel: non-contiguous disks are listed members in reported order, the second not ok", good?.cage === "listed" && J(good.disks) === J([{ bay: "1I:1:1", status: "OK", ok: true }, { bay: "2I:1:3", status: "Failed", ok: false }]), J(good));
	check("hostModel: fans are listed by name, in the iLO's order", J(good?.fans) === J(["Fan 1", "Fan 2"]), J(good?.fans));
	{ // (final fix wave item 2, Task 3 review M2) a failed disk listed NOW is a fault; a failed read is "not read" (never a fault); a stale
		// last-read list is not a current fault; every disk OK is neither
		const { hostUrgency } = HOST;
		const okAll = hostModel(hw([["1I:1:1", "OK"]]), true, NOW - 20_000, NOW), failedRead = hostModel(hw([["2I:1:3", "Failed"]]), false, NOW - 20_000, NOW);
		const u = typeof hostUrgency === "function" ? [hostUrgency(good), hostUrgency(okAll), hostUrgency(failedRead)] : null;
		check("final fix wave item 2: hostUrgency: a disk listed now and not OK is a fault (its bay named); a failed read is notRead and no fault, even when the last list held a failed disk; all OK is neither",
			Boolean(u) && u[0].fault === true && J(u[0].failed) === J(["2I:1:3"]) && u[0].notRead === false && u[1].fault === false && u[1].notRead === false && u[2].fault === false && u[2].notRead === true, J(u));
	}
	check("hostModel: tints are the three zones' real readings (inlet, CPU 1, CPU 2)", J(good?.tint) === J({ inlet: 22, cpu1: 51, cpu2: 66 }), J(good?.tint));
	check("hostModel: a fresh good read says no age (under 3 minutes)", good?.readAtWords === null, J(good?.readAtWords));
	const empty = hostModel(hw([]), true, NOW - 20_000, NOW);
	check("hostModel: disks [] on a good read is cage \"empty\" (never \"not-read\")", empty?.cage === "empty" && J(empty.disks) === "[]", J(empty));
	const failed = hostModel(hw([["1I:1:1", "OK"], ["1I:1:2", "OK"]]), false, NOW - 12 * 60_000, NOW);
	check("hostModel: a failed read is cage \"not-read\", the disks kept only as the last-read list, its time in words",
		failed?.cage === "not-read" && J(failed.disks.map((d) => d.bay)) === J(["1I:1:1", "1I:1:2"]) && failed.readAtWords === "last read 12 min ago", J(failed));
	check("hostModel: a failed read gives no tint (the readings are not current)", J(failed?.tint) === J({ inlet: null, cpu1: null, cpu2: null }), J(failed?.tint));
	const failedSoon = hostModel(hw([["1I:1:1", "OK"]]), false, NOW - 70_000, NOW);
	check("hostModel: a failed read says its last-read time even under 3 minutes", typeof failedSoon?.readAtWords === "string" && /last read/.test(failedSoon.readAtWords), J(failedSoon?.readAtWords));
	const never = hostModel(null, false, null, NOW);
	check("hostModel: never read: not-read, no disks, no time, no tint, no fans", never?.cage === "not-read" && J(never.disks) === "[]" && never.readAtWords === null && J(never.tint) === J({ inlet: null, cpu1: null, cpu2: null }) && J(never.fans) === "[]", J(never));
	const noCtrl = hostModel(hw(null), true, NOW - 20_000, NOW);
	check("hostModel: a good answer whose controller was not read (ctrl null: dom0 stale) is not-read, never empty", noCtrl?.cage === "not-read" && J(noCtrl.disks) === "[]", J(noCtrl));
	const noCtrlKept = hostModel(hw(null), true, NOW - 20_000, NOW, { disks: [{ bay: "1I:1:1", status: "OK" }], at: NOW - 5 * 60_000 });
	check("hostModel: ctrl null with an earlier disk read keeps that list as last read, with its own time", noCtrlKept?.cage === "not-read" && noCtrlKept.disks.length === 1 && noCtrlKept.readAtWords === "last read 5 min ago", J(noCtrlKept));
	const noInlet = hostModel(hw([["1I:1:1", "OK"]], { sensors: [{ name: "02-CPU 1", c: 40, critical: 70 }, { name: "03-CPU 2", c: null, critical: 70 }] }), true, NOW - 20_000, NOW);
	check("hostModel: a missing inlet sensor gives tint.inlet null; a sensor reading nothing (c null) gives null too", noInlet?.tint?.inlet === null && noInlet.tint.cpu1 === 40 && noInlet.tint.cpu2 === null, J(noInlet?.tint));
	const old = hostModel(hw([["1I:1:1", "OK"]]), true, NOW - 4 * 60_000, NOW);
	check("hostModel: a good read past 3 minutes says its age in words", old?.readAtWords === "4 min old", J(old?.readAtWords));
	const noReadings = hostModel({ running: false, readings: null }, true, NOW - 20_000, NOW);
	check("hostModel: an answer with no readings (monitor off) is not-read, no fans, no tint", noReadings?.cage === "not-read" && J(noReadings.fans) === "[]" && noReadings.tint.inlet === null, J(noReadings));
	// The plate's words (plateParts): "schematic", the cage in words, each disk's bay and status, the zones, the fans by name.
	if (typeof plateParts === "function") {
		const txt = (m) => plateParts(m).map((p) => p.text).join(" | ");
		check("plateParts: says schematic", /schematic/.test(txt(good)), txt(good));
		check("plateParts: a failed disk shows its bay id and \"Failed\" in words", /2I:1:3[^|]*Failed/.test(txt(good)), txt(good));
		check("plateParts: a failed read says \"disks not read\" with the last-read time; never \"no disks\"", /disks not read/.test(txt(failed)) && /last read 12 min ago/.test(txt(failed)) && !/no disks/.test(txt(failed)), txt(failed));
		check("plateParts: a good empty read says \"no disks reported\"", /no disks reported/.test(txt(empty)) && !/not read/.test(txt(empty).split("|").find((s) => /disk/.test(s)) ?? ""), txt(empty));
		check("plateParts: fans by name (a fan with no reading says so, never 0)", /Fan 1 32 %/.test(txt(good)) && /Fan 2 no reading/.test(txt(good)), txt(good));
		check("plateParts: a missing zone sensor says \"no reading\", never a number", /inlet no reading/.test(txt(noInlet)) && /CPU 2 no reading/.test(txt(noInlet)), txt(noInlet));
		check("plateParts: fans not read on a failed read (never \"no fans\")", /fans not read/.test(txt(never)) && !/no fans/.test(txt(never)), txt(never));
	} else check("plateParts exists", false);
	// ---- Task 3 fix round 1 (review Important 1): the reading's own time and the monitor's state ------------------------------------------
	// The broker keeps its last reading (saved across restarts) and still serves it while the monitor is off or its tick stalls, so a
	// good FETCH can carry an old READING: the age comes from readings.at (the fetch time only when it is missing); a monitor switched
	// off (enabled false) or not running (running false) is not read, in words; past the stale limit nothing is drawn as current.
	const at = (ms) => new Date(NOW - ms).toISOString();
	const withAt = (ms, extra = {}) => { const x = hw([["1I:1:1", "OK"], ["1I:1:2", "Failed"]]); x.readings.at = at(ms); return Object.assign(x, extra); };
	const off = hostModel(withAt(2 * 3600_000, { enabled: false }), true, NOW - 20_000, NOW);
	check("fix 1: enabled:false with old readings is not read (no current disks, no tint, no fans), and says \"monitor switched off\"",
		off?.cage === "not-read" && J(off.tint) === J({ inlet: null, cpu1: null, cpu2: null }) && J(off.fans) === "[]" && /monitor switched off/.test(plateParts(off).map((p) => p.text).join(" | ")), J(off));
	const notRunning = hostModel(withAt(20_000, { running: false }), true, NOW - 20_000, NOW);
	check("fix 1: running:false is not read, and says \"monitor not running\"", notRunning?.cage === "not-read" && notRunning.tint.inlet === null && /monitor not running/.test(plateParts(notRunning).map((p) => p.text).join(" | ")), J(notRunning));
	const stale = hostModel(withAt(10 * 60_000), true, NOW - 20_000, NOW);
	check("fix 1: a good fetch whose readings.at is 10 min old: not drawn as current (hatched cage, no tint), the reading's age in words",
		stale?.cage === "not-read" && stale.tint.inlet === null && stale.readAtWords === "last read 10 min ago" && /10 min/.test(plateParts(stale).map((p) => p.text).join(" | ")), J(stale));
	const aged = hostModel(withAt(4 * 60_000), true, NOW - 20_000, NOW);
	check("fix 1: a reading 4 min old (past 3 min, inside the stale limit) is listed and says \"4 min old\" from readings.at",
		aged?.cage === "listed" && aged.readAtWords === "4 min old" && aged.tint.inlet === 22, J(aged));
	const noAt = hw([["1I:1:1", "OK"]]); delete noAt.readings.at;
	const fb = hostModel(noAt, true, NOW - 4 * 60_000, NOW);
	check("fix 1: readings.at missing: the fetch time is the fallback (4 min → \"4 min old\")", fb?.cage === "listed" && fb.readAtWords === "4 min old", J(fb));
	const fresh = hostModel(withAt(30_000), true, NOW - 5_000, NOW);
	check("fix 1: a fresh reading (30 s) stays current with no age words", fresh?.cage === "listed" && fresh.readAtWords === null && fresh.tint.inlet === 22, J(fresh));
	// ---- Task 3 fix round 1 (review Important 2): a zone's level in words and a glyph, never colour alone; no limit is not "normal" -----
	const { zoneLevel } = HOST;
	check("fix 2: zoneLevel: normal under the watch line, attention at it, fault at the alert line", zoneLevel(50, 100) === "normal" && zoneLevel(75, 100) === "attention" && zoneLevel(85, 100) === "fault", J([zoneLevel(50, 100), zoneLevel(75, 100), zoneLevel(85, 100)]));
	check("fix 2: zoneLevel: a reading with no critical limit is \"no-limit\", never \"normal\"", zoneLevel(50, null) === "no-limit" && zoneLevel(50, 0) === "no-limit", J([zoneLevel(50, null), zoneLevel(50, 0)]));
	const lv = hostModel(hw([["1I:1:1", "OK"]], { sensors: [{ name: "01-Inlet Ambient", c: 22, critical: 42 }, { name: "02-CPU 1", c: 54, critical: 70 }, { name: "03-CPU 2", c: 66, critical: 70 }] }), true, NOW - 20_000, NOW);
	const zt = (m) => plateParts(m).filter((p) => p.row === "zones");
	const zz = zt(lv);
	check("fix 2: plate words: a normal zone has no level mark; attention says \"▲ attention\"; fault says \"▲ fault\", each its own kind",
		/^inlet 22 °C$/.test(zz[0]?.text) && zz[0].kind === "zone" && /CPU 1 54 °C ▲ attention/.test(zz[1]?.text) && zz[1].kind === "zone-attention" && /CPU 2 66 °C ▲ fault/.test(zz[2]?.text) && zz[2].kind === "zone-fault", J(zz));
	const nl = hostModel(hw([["1I:1:1", "OK"]], { sensors: [{ name: "01-Inlet Ambient", c: 22 }] }), true, NOW - 20_000, NOW);
	check("fix 2: a zone with no limit says \"no limit\" and is not tinted (level no-limit)", /inlet 22 °C · no limit/.test(zt(nl)[0]?.text) && zt(nl)[0].kind === "zone-nolimit" && nl.zones.inlet?.level === "no-limit" && HOST.towerSig(nl).zones.inlet === null, J([zt(nl)[0], nl.zones.inlet]));
	check("fix 2: the plate sentence (card, summary) carries the level words", /CPU 2 66 °C ▲ fault/.test(HOST.plateSentence(lv)) && /CPU 1 54 °C ▲ attention/.test(HOST.plateSentence(lv)), HOST.plateSentence(lv));
}

// ---- Atlas phase 3 Task 4 (P3-3): presets, the motion easing, the hover tooltip's words, the list's rows and filter ------------------
// The pure parts of the interaction live in scene3d-look.js: the preset cycle of key P (Front -> Angle -> Top), the console's motion
// easing cubic-bezier(.2,0,0,1) that the camera's 620 ms tween and the 750 ms ring follow, the tooltip's parts (name, power, the metric
// with its age, issue) and the list's rows and filter. The pointer's own spot is a hard obstacle for EVERY label (the hovered guest's
// own label included), so no label can appear under the pointer and end the hover that showed it (known flake C-3).
if (LOOK) {
	const { PRESETS, nextPreset, motionEase, tipParts, listEntry, listFilter } = LOOK;
	check("T4: PRESETS are front, angle, top in the buttons' order", J(PRESETS) === J(["front", "angle", "top"]), J(PRESETS));
	check("T4: nextPreset cycles Front -> Angle -> Top -> Front (key P); from no preset (the owner orbited away) it starts at Front",
		fn(nextPreset) && nextPreset("front") === "angle" && nextPreset("angle") === "top" && nextPreset("top") === "front" && nextPreset(null) === "front" && nextPreset("bogus") === "front",
		fn(nextPreset) ? J(["front", "angle", "top", null].map(nextPreset)) : "missing");
	if (fn(motionEase)) {
		const xs = Array.from({ length: 101 }, (_, i) => motionEase(i / 100));
		check("T4: motionEase is cubic-bezier(.2,0,0,1): 0 at 0, 1 at 1, never decreasing, clamped outside 0..1",
			motionEase(0) === 0 && motionEase(1) === 1 && xs.every((v, i) => i === 0 || v >= xs[i - 1] - 1e-9) && motionEase(-1) === 0 && motionEase(2) === 1, J(xs.filter((_, i) => i % 10 === 0).map((v) => v.toFixed(3))));
		// The curve's reference values (solved independently: x(s) = 0.6 s (1-s)^2 + s^3 ... at s where x = t, y(s) = 3 s^2 (1-s) + s^3).
		const ref = (t) => { let lo = 0, hi = 1; for (let i = 0; i < 60; i++) { const s = (lo + hi) / 2, x = 3 * 0.2 * s * (1 - s) ** 2 + s ** 3; if (x < t) lo = s; else hi = s; } const s = (lo + hi) / 2; return 3 * s * s * (1 - s) + s ** 3; };
		check("T4: motionEase matches the curve within 0.001 (a fast start, a long settle: 0.25 -> about 0.61)", [0.1, 0.25, 0.5, 0.75, 0.9].every((t) => Math.abs(motionEase(t) - ref(t)) < 1e-3) && motionEase(0.25) > 0.6,
			J([0.1, 0.25, 0.5, 0.75, 0.9].map((t) => [motionEase(t).toFixed(4), ref(t).toFixed(4)])));
	} else check("T4: motionEase exists", false, "missing");
	if (fn(tipParts)) {
		const r1 = row("cache-01", {}, { units: { watched: [{ unit: "redis.service", active: "failed" }], failed: [] } });
		const s1 = sample({ cpu: 24 }, 40_000), st1 = blockState(r1, s1, NOW, "cpu");
		const t1 = tipParts(r1, st1, s1, NOW, "cpu");
		check("T4: tipParts: name, power word, the metric with its age (under a minute in seconds), the issue's glyph and word",
			t1?.name === "cache-01" && t1.power === "running" && t1.metric === "cpu 12 % · 40 s old" && t1.issue === "▼ service down" && t1.level === "fault", J(t1));
		const s2 = sample({ cpu: 4 }, 250_000), t2 = tipParts(row("web-01"), blockState(row("web-01"), s2, NOW, "cpu"), s2, NOW, "cpu");
		check("T4: tipParts: an age past a minute in whole minutes (4 min old), and no issue says \"no issue\"", t2?.metric === "cpu 2.0 % · 4 min old" && t2.issue === "no issue" && t2.level === null, J(t2));
		const t3 = tipParts(row("dns-01"), blockState(row("dns-01"), null, NOW, "cpu"), null, NOW, "cpu");
		check("T4: tipParts: no sample is \"no sample\" (never 0, never an age it does not have)", t3?.metric === "cpu no sample", J(t3));
		const sOld = sample({ cpu: 4 }, 900_000), t4 = tipParts(row("web-02"), blockState(row("web-02"), sOld, NOW, "cpu", { limitMs: 600_000 }), sOld, NOW, "cpu");
		check("T4: tipParts: a sample past the drawing limit is \"no sample\" with the last sample's age", t4?.metric === "cpu no sample · last sample 15 min old", J(t4));
		const rh = row("legacy-01", { power_state: "Halted" }), t5 = tipParts(rh, blockState(rh, null, NOW, "cpu"), null, NOW, "cpu");
		check("T4: tipParts: a halted guest says halted and no reading", t5?.power === "halted" && t5.metric === "no reading while halted", J(t5));
		const sm = sample({ free: 1024 }, 20_000), rm = row("web-04"), t6 = tipParts(rm, blockState(rm, sm, NOW, "mem"), sm, NOW, "mem");
		check("T4: tipParts: memory carries its share (mem 3072 MiB · 75 % · 20 s old)", t6?.metric === "mem 3072 MiB · 75 % · 20 s old", J(t6));
		const sn = { at: NOW - 30_000, none: true }, t7 = tipParts(row("web-05"), blockState(row("web-05"), sn, NOW, "cpu"), sn, NOW, "cpu");
		check("T4: tipParts: an empty answer is \"no sample\" (no age: it carries no figure)", t7?.metric === "cpu no sample", J(t7));
	} else check("T4: tipParts exists", false, "missing");
	if (fn(listEntry) && fn(listFilter)) {
		const rows = [row("web-01"), row("web-04"), row("cache-01", {}, { units: { watched: [{ unit: "redis.service", active: "failed" }], failed: [] } }), row("legacy-01", { power_state: "Halted" })];
		const ss = [sample({ cpu: 0 }), sample({ cpu: 200 }), sample({ cpu: 24 }), null];
		const es = rows.map((r, i) => listEntry(r, blockState(r, ss[i], NOW, "cpu"), ss[i], NOW, "cpu"));
		check("T4: listEntry: one entry per guest keyed by uuid, with name, power, the reading and its age, the issue",
			es.every((e, i) => e.uuid === rows[i].uuid) && es[0].reading === "cpu 0 % · 30 s old" && es[1].reading === "cpu 100 % · 30 s old" && es[2].issue === "▼ service down" && es[3].power === "halted" && es[3].reading === "no reading while halted",
			J(es));
		check("T4: listFilter: case-insensitive, every word must match a field (name, power, reading or issue); empty query keeps all",
			listFilter(es, "").length === 4 && J(listFilter(es, "WEB").map((e) => e.name)) === J(["web-01", "web-04"]) && J(listFilter(es, "halted").map((e) => e.name)) === J(["legacy-01"])
			&& J(listFilter(es, "service down").map((e) => e.name)) === J(["cache-01"]) && listFilter(es, "web halted").length === 0, J(listFilter(es, "WEB")));
		const twin = [buildRow(vm("web-09", { uuid: "u-a" }), null), buildRow(vm("web-09", { uuid: "u-b" }), null)].map((r) => listEntry(r, blockState(r, null, NOW, "cpu"), null, NOW, "cpu"));
		check("T4: listEntry: two guests with one name are two entries, each with its own uuid (a name is never identity)", twin.length === 2 && twin[0].uuid === "u-a" && twin[1].uuid === "u-b", J(twin));
	} else check("T4: listEntry and listFilter exist", false, "missing");
	// (fix round 1, review M4, ruling T4-M4: no same-name substitution) a list row is marked selected by uuid; a name-only selection marks
	// a row only when exactly one guest has that name; a row with no uuid selects its guest by name only when that name is unique
	const { listSelected, rowSelection } = LOOK;
	if (fn(listSelected) && fn(rowSelection)) {
		const es = [{ uuid: "u-a", name: "web-09" }, { uuid: "u-b", name: "web-09" }, { uuid: null, name: "db-09" }, { uuid: null, name: "dup" }, { uuid: null, name: "dup" }];
		check("T4 fix 1 (M4): listSelected: by uuid; a name-only selection with two guests of one name marks neither row",
			listSelected({ uuid: "u-b", name: "web-09" }, es[1], es) && !listSelected({ uuid: "u-b", name: "web-09" }, es[0], es)
			&& !listSelected({ uuid: null, name: "web-09" }, es[0], es) && !listSelected({ uuid: null, name: "web-09" }, es[1], es)
			&& listSelected({ uuid: null, name: "db-09" }, es[2], es) && !listSelected(null, es[0], es) && !listSelected({ uuid: "u-x", name: "db-09" }, es[2], es),
			J(es.map((e) => listSelected({ uuid: null, name: e.name }, e, es))));
		check("T4 fix 1 (M4): rowSelection: a row's uuid when it has one; with none, its name only when no other guest shares it, else nothing",
			J(rowSelection(es[0], es)) === J({ uuid: "u-a", name: "web-09" }) && J(rowSelection(es[2], es)) === J({ uuid: null, name: "db-09" }) && rowSelection(es[3], es) === null,
			J(es.map((e) => rowSelection(e, es))));
	} else check("T4 fix 1 (M4): listSelected and rowSelection exist", false, "missing");
	// (C-3) the pointer's own spot: a hard obstacle with no owner, so even the hovered guest's own label (whose key matches its block's
	// hard obstacle) never takes a slot over the pointer. Its own place lies over the pointer here, so it must take another slot.
	const it = { key: "vm:a", x0: 100, y0: 90, x1: 180, y1: 110, prio: 0, special: true, fold: true, alts: [{ dx: 0, dy: 30 }, { dx: 0, dy: -30 }] };
	const pr = placeLabels([it], [{ key: "vm:a", x0: 60, y0: 60, x1: 140, y1: 140, hard: true }, { key: "pointer", x0: 116, y0: 94, x1: 128, y1: 106, hard: true }], { x0: 0, y0: 0, x1: 800, y1: 600 });
	check("T4 (C-3): the pointer's spot is hard for every label: the hovered guest's own label moves off the pointer", pr.shown.has("vm:a") && J(pr.offset.get("vm:a")) === J({ dx: 0, dy: 30 }), J({ shown: [...pr.shown], off: pr.offset.get("vm:a") ?? null }));
}

// ---- Atlas phase 3 Task 5 (design §14 P3-3, §15 R9-C): focus modes and the urgent disclosure, web/scene3d-focus.js --------------------
// Three focus modes dim the map: the fleet table's filter, Show connections and (Task 10) a pulled lane. Each is its own dim rule and they
// stack: a guest is in focus only when it passes every active mode. An urgent guest (ruling T2-U: the fault level only, unreachable or
// service down, the same predicate as the label pin) is never drawn dimmed, and every urgent guest outside focus is listed once (by its
// identity, never its name) for the "N urgent outside focus" chip.
let FOCUS = null;
try { FOCUS = await import("../web/scene3d-focus.js"); } catch (e) { check("T5: scene3d-focus.js loads in Node (pure: no THREE, no DOM at import)", false, String(e?.message ?? e).slice(0, 200)); }
if (FOCUS && LOOK) {
	const { focusSet, urgentOutside, isUrgent, dimDrawn, urgentWords } = FOCUS;
	const NET = (k) => ({ name: k, uuid: `n-${k}`, bridge: `xapi-${k}`, pifs: [], private: true });
	const networks = ["lan", "dmz", "backend", "storage"].map(NET).concat([{ name: "Host internal management network", uuid: "n-int", bridge: "xenapi", pifs: [], private: false }]);
	const on = (...ks) => ({ networks: ks.map((k, d) => ({ device: d, network: k, network_uuid: `n-${k}` })) });
	const unreach = { status: "unreachable", units: { watched: [], failed: [] } };
	const rows = [
		row("web-01", on("dmz", "backend")), row("mail-01", on("dmz")), row("vpn-01", on("dmz", "lan")),
		row("cache-01", on("backend"), downInv),                       // a fault (service down) on backend only
		row("mon-01", on("lan")), row("db-01", on("backend", "storage")),
		row("both-01", on("storage"), { status: "unreachable", last_ok: okInv("both-01", downInv) }), // urgent on two counts: unreachable now AND its last good read had a watched unit down
	];
	const states = new Map(rows.map((r) => [r.uuid, blockState(r, null, NOW)]));
	const ids = (s) => [...s].filter((k) => !k.startsWith("net:")).sort();
	const onNet = (k) => new Set(rows.filter((r) => r.networks.some((n) => n.network === k)).map((r) => r.uuid));
	const fn5 = [focusSet, urgentOutside, isUrgent, dimDrawn, urgentWords].every(fn);
	check("T5: focusSet, urgentOutside, isUrgent, dimDrawn and urgentWords exist", fn5);
	if (fn5) {
		// the urgent predicate is the fault level only (ruling T2-U): attention (security, reboot) and muted (stale) are not urgent
		const sec = row("sec-01", on("lan"), { patch: { pending: 3, security: 2, reboot_needed: false } });
		check("T5: isUrgent: a fault (service down, unreachable) is urgent; attention and no issue are not (ruling T2-U)",
			isUrgent(states.get("u-cache-01")) && isUrgent(states.get("u-both-01")) && !isUrgent(blockState(sec, null, NOW)) && !isUrgent(states.get("u-web-01")) && !isUrgent(null),
			J([isUrgent(states.get("u-cache-01")), isUrgent(blockState(sec, null, NOW))]));
		// (brief Step 1, bullet 4) no focus at all: everything in focus, nothing dimmed, nothing listed
		const none = focusSet({ filter: null, connections: null, lane: null, rows, networks });
		check("T5: no focus: dimmed is empty, every guest is in focus, and urgentOutside is empty",
			none.active === false && none.dimmed.size === 0 && rows.every((r) => none.inFocus.has(r.uuid)) && urgentOutside(rows, states, none.inFocus).length === 0,
			J({ active: none.active, dimmed: [...none.dimmed], out: urgentOutside(rows, states, none.inFocus) }));
		// (brief Step 1, bullet 1) filter = the guests on net A (dmz); a fault on net B (backend only) is outside focus and listed
		const fA = focusSet({ filter: onNet("dmz"), connections: null, lane: null, rows, networks });
		const outA = urgentOutside(rows, states, fA.inFocus);
		check("T5: filter = net dmz: a fault on net backend (cache-01) is in urgentOutside, with its name and issue words",
			fA.active && outA.some((u) => u.uuid === "u-cache-01" && u.name === "cache-01" && /service down/.test(u.issue)) && !fA.inFocus.has("u-cache-01") && fA.dimmed.has("u-cache-01"),
			J(outA));
		check("T5: the filter alone dims guests, never a lane (a lane dims only under Show connections or a pulled lane)",
			[...fA.dimmed].every((k) => !k.startsWith("net:")) && ids(fA.inFocus).join() === [...onNet("dmz")].sort().join(), J({ inFocus: [...fA.inFocus], dimmed: [...fA.dimmed] }));
		// (brief Step 1, bullet 2) Show connections on a multi-NIC guest puts BOTH of its networks (and every guest on either) in focus
		const cW = focusSet({ filter: null, connections: "u-web-01", lane: null, rows, networks });
		check("T5: connections on a multi-NIC guest (web-01: dmz and backend) put both of its networks in focus, and the guests on either",
			cW.active && cW.inFocus.has("net:n-dmz") && cW.inFocus.has("net:n-backend") && !cW.inFocus.has("net:n-lan") && cW.dimmed.has("net:n-lan") && cW.dimmed.has("net:n-storage")
			&& ["u-web-01", "u-mail-01", "u-vpn-01", "u-cache-01", "u-db-01"].every((u) => cW.inFocus.has(u)) && cW.dimmed.has("u-mon-01") && cW.dimmed.has("u-both-01"),
			J({ inFocus: [...cW.inFocus].sort(), dimmed: [...cW.dimmed].sort() }));
		// the 009-03 retest in units: filter = dmz, connections on vpn-01 (dmz and lan); the modes stack (in focus = passes every one)
		const st = focusSet({ filter: onNet("dmz"), connections: "u-vpn-01", lane: null, rows, networks });
		check("T5: the modes stack: filter dmz + connections on vpn-01 (dmz, lan): in focus = on the filter AND connected (mon-01 is connected but filtered out)",
			ids(st.inFocus).join() === ["u-mail-01", "u-vpn-01", "u-web-01"].join() && st.dimmed.has("u-mon-01") && st.inFocus.has("net:n-lan") && st.inFocus.has("net:n-dmz") && st.dimmed.has("net:n-backend"),
			J({ inFocus: [...st.inFocus].sort() }));
		// (ruling T5-F) both active and the intersection narrower than either: filter = backend (web-01, cache-01, db-01), connections on
		// mail-01 (dmz: web-01, mail-01, vpn-01): only web-01 passes both
		const nar = focusSet({ filter: onNet("backend"), connections: "u-mail-01", lane: null, rows, networks });
		const fOnly = focusSet({ filter: onNet("backend"), rows, networks }), cOnly = focusSet({ connections: "u-mail-01", rows, networks });
		check("T5 (ruling T5-F): filter backend + connections on mail-01: in focus = web-01 alone, narrower than either mode on its own",
			ids(nar.inFocus).join() === "u-web-01" && ids(fOnly.inFocus).length > 1 && ids(cOnly.inFocus).length > 1 && nar.dimmed.has("u-mail-01") && nar.dimmed.has("u-db-01"),
			J({ both: ids(nar.inFocus), filter: ids(fOnly.inFocus), conn: ids(cOnly.inFocus) }));
		// (brief Step 1, bullet 3) a guest urgent on two counts is listed once, with both of its fault words; a duplicated row too
		const outS = urgentOutside([...rows, rows[6]], states, st.inFocus);
		const both = outS.filter((u) => u.uuid === "u-both-01");
		check("T5: urgentOutside: a guest urgent on two counts (unreachable and service down) is listed once, naming both, and a repeated row counts once",
			both.length === 1 && /unreachable/.test(both[0].issue) && /service down/.test(both[0].issue) && new Set(outS.map((u) => u.id)).size === outS.length
			&& J(outS.map((u) => u.name)) === J(["both-01", "cache-01"]), J(outS));
		check("T5: urgentOutside: attention-level guests are never listed (only the fault level is urgent)", !outS.some((u) => u.name === "sec-01"), J(outS));
		// the applied dim: never an urgent guest (R9-C: urgent markers are exempt from every dimming rule)
		const shown = dimDrawn(st.dimmed, outS);
		check("T5: dimDrawn: the dim actually drawn leaves every urgent guest out, and keeps the rest (lanes included)",
			!shown.has("u-both-01") && !shown.has("u-cache-01") && shown.has("u-mon-01") && shown.has("u-db-01") && shown.has("net:n-backend"), J([...shown].sort()));
		// a guest named for connections that is no longer in the list: that mode does not apply (never a same-name substitute)
		const gone = focusSet({ filter: null, connections: "u-gone", lane: null, rows, networks });
		const twin = [buildRow(vm("web-09", { uuid: "u-a", ...on("dmz") }), null), buildRow(vm("web-09", { uuid: "u-b", ...on("lan") }), null)];
		const tw = focusSet({ filter: null, connections: "u-a", lane: null, rows: twin, networks });
		check("T5: connections on a uuid no longer present is no focus; two guests with one name are matched by uuid only",
			gone.active === false && gone.dimmed.size === 0 && tw.inFocus.has("u-a") && tw.dimmed.has("u-b"), J({ gone: gone.active, tw: [...tw.dimmed] }));
		// a row with no uuid has the console's identity (model.js guestId: name:<name>), never matched by a bare name elsewhere
		const nou = buildRow({ name: "orphan-01", power_state: "Running", vcpus: 1, memory_gib: 1, tags: [], ...on("lan") }, { ...unreach, vm: "orphan-01" });
		const nouOut = urgentOutside([nou], new Map([["name:orphan-01", blockState(nou, null, NOW)]]), focusSet({ filter: new Set(["u-x"]), rows: [nou], networks }).inFocus);
		check("T5: a row with no uuid is keyed name:<name> (uuid null in the list), and still listed when urgent outside focus",
			nouOut.length === 1 && nouOut[0].uuid === null && nouOut[0].id === "name:orphan-01", J(nouOut));
		// (Task 10's pulled lane: accepted and unit-checked now, no UI) lane = backend: only guests with a NIC on it, and only that lane
		const ln = focusSet({ filter: null, connections: null, lane: "net:n-backend", rows, networks });
		check("T5 (Task 10's lane): lane = backend keeps only the guests with a NIC on it, and that lane, in focus",
			ln.active && ids(ln.inFocus).join() === [...onNet("backend")].sort().join() && ln.inFocus.has("net:n-backend") && ln.dimmed.has("net:n-dmz") && ln.dimmed.has("u-mon-01"), J([...ln.inFocus].sort()));
		{ // (final fix wave item 1, Codex 010-01) Layers open on a pair is a focus for the urgent accounting: only the pair is in focus (case
			// aside), lanes are untouched, it stacks with the other modes, and an urgent guest outside the pair is listed once
			const ly = focusSet({ layers: ["U-WEB-01", null], rows, networks });
			const lyOut = urgentOutside(rows, states, ly.inFocus).map((u) => u.id);
			const both = focusSet({ filter: onNet("dmz"), layers: ["u-web-01"], rows, networks });
			const shut = focusSet({ layers: [], rows, networks });
			check("final fix wave item 1: focusSet's layers mode keeps only Layers' pair in focus (case aside), leaves every lane in focus, stacks with the filter, and the urgent guests outside the pair are listed once each",
				ly.active && J(ly.modes) === J(["layers"]) && J(ids(ly.inFocus)) === J(["u-web-01"]) && [...ly.inFocus].filter((k) => k.startsWith("net:")).length === [...none.inFocus].filter((k) => k.startsWith("net:")).length
				&& J(both.modes) === J(["filter", "layers"]) && J(ids(both.inFocus)) === J(["u-web-01"]) && !shut.active
				&& lyOut.length > 0 && !lyOut.includes("u-web-01") && new Set(lyOut).size === lyOut.length && lyOut.every((id) => isUrgent(states.get(id))),
				J({ modes: ly.modes, inF: ids(ly.inFocus), out: lyOut, both: both.modes, shut: shut.active }));
		}
		// (fix round 1, M4) whether a block's centre is in view: inside the stage and under none of the covers (the toolbar, the focus row
		// hanging under the toolbar's right end), tested against their real rectangles, never a full-width band
		const { pointInView } = FOCUS;
		const bar = { x0: 0, x1: 900, y0: 0, y1: 40 }, frow = { x0: 560, x1: 900, y0: 40, y1: 72 }, stage = { W: 900, H: 400 };
		check("T5 fix 1 (M4): pointInView: a centre beside the focus row (left of it, above its bottom) is in view; under the row, under the toolbar or off the stage is not",
			fn(pointInView) && pointInView({ x: 120, y: 60 }, stage, [bar, frow]) && !pointInView({ x: 700, y: 60 }, stage, [bar, frow]) && !pointInView({ x: 120, y: 20 }, stage, [bar, frow])
			&& !pointInView({ x: -5, y: 200 }, stage, [bar, frow]) && !pointInView({ x: 300, y: 401 }, stage, [bar, frow]) && pointInView({ x: 300, y: 200 }, stage, [bar, null]) && !pointInView(null, stage, [bar]),
			fn(pointInView) ? J([pointInView({ x: 120, y: 60 }, stage, [bar, frow]), pointInView({ x: 700, y: 60 }, stage, [bar, frow])]) : "missing");
		check("T5: urgentWords: '1 urgent outside focus', '3 urgent outside focus'", urgentWords(1) === "1 urgent outside focus" && urgentWords(3) === "3 urgent outside focus", J([urgentWords(1), urgentWords(3)]));
	}
}

// ---- Atlas phase 3 Task 6 (design §14 P3-4, §15 R9-A and R9-B data): Layers data, web/scene3d-layers-data.js --------------------------
// The 009-01 and 009-02 retests at data level. R9-A: both guests' series go on ONE time grid (each sample in the slot of its own
// timestamp, never by array position), an empty slot stays a gap (null), coverage is counted per series, a measured 0 stays 0, an
// empty series is "history not collected" and a failed read "not read". R9-B: every request carries its pair and window in a token,
// a reply whose token is no longer the active one is refused, and a comparison ends only on a GOOD fleet read without the uuid (a
// failed fleet read leaves it "unverified"; a rename with the same uuid is "ok"; a same-name replacement is "gone" for the old uuid).
// Ruling P4-A: alignSeries is general (any slot width and count: phase 4 uses 5-minute and hourly grids) and gives per-slot sample
// counts beside the means, with the raw-sample count "unknown" (null) unless the caller says the points are raw samples.
let LD = null;
try { LD = await import("../web/scene3d-layers-data.js"); } catch (e) { check("T6: scene3d-layers-data.js loads in Node (pure: no DOM, no timer at import)", false, String(e?.message ?? e).slice(0, 200)); }
if (LD) {
	const { alignSeries, seriesState, layersRequest, acceptAnswer, pairEnded, readLayers, LAYER_SERIES } = LD;
	const MIN = 60_000, TO = Date.parse("2026-12-19T14:00:00Z"), FROM = TO - 60 * MIN;
	// One sample a minute at `off` ms past each minute, over the hour before TO; `skip(m)` leaves minute m (0 = the oldest) out.
	const perMinute = (off, val = (m) => 10 + m, skip = () => false, mins = 60) => Array.from({ length: mins }, (_, m) => m).filter((m) => !skip(m)).map((m) => [FROM + m * MIN + off, val(m)]);

	// ---- alignSeries (R9-A; P4-A) ---------------------------------------------------------------------------------------------------
	check("T6: alignSeries, LAYER_SERIES, seriesState, layersRequest, acceptAnswer, pairEnded and readLayers are exported",
		[alignSeries, seriesState, layersRequest, acceptAnswer, pairEnded, readLayers].every(fn) && J(LAYER_SERIES) === J(["cpu", "mem_used_mib", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps"]), J(LAYER_SERIES ?? null));
	if ([alignSeries, seriesState, layersRequest, acceptAnswer, pairEnded, readLayers].every(fn)) {
		// Two series sampled at :10 and :40 past each minute, with DIFFERENT lengths (the second starts 5 minutes later), so an
		// implementation that compares array positions puts them 5 slots apart, and one that keys by timestamp lines them up.
		const a = alignSeries(perMinute(10_000, (m) => m), { to: TO });
		const b = alignSeries(perMinute(40_000, (m) => 100 + m, (m) => m < 5), { to: TO });
		check("T6 (009-01): two series sampled at :10 and :40 past each minute align to the same slots (by timestamp, not array position)",
			a.slots.length === 60 && b.slots.length === 60 && a.slots[7] === 7 && b.slots[7] === 107 && a.slots[59] === 59 && b.slots[59] === 159 && b.slots[4] === null && a.slots[4] === 4,
			J({ a7: a.slots?.[7], b7: b.slots?.[7], a59: a.slots?.[59], b59: b.slots?.[59], b4: b.slots?.[4] }));
		check("T6: slot i covers [to - (60 - i) min, to - (59 - i) min): a sample 1 ms before a slot's end is in that slot, one AT its start in the next",
			alignSeries([[FROM + 3 * MIN - 1, 5], [FROM + 3 * MIN, 6]], { to: TO }).slots.slice(2, 4).join() === "5,6", J(alignSeries([[FROM + 3 * MIN - 1, 5], [FROM + 3 * MIN, 6]], { to: TO }).slots.slice(1, 5)));
		const gap = alignSeries([...perMinute(10_000, () => 3, (m) => m >= 30 && m < 40)].concat([[FROM + 29 * MIN + 70_000, null]]), { to: TO });
		check("T6 (009-01): a 10-minute gap gives 10 nulls (the broker's null gap marker is not a sample) and coverage 50 of 60",
			gap.coverage === 50 && gap.slots.slice(30, 40).every((v) => v === null) && gap.slots.filter((v) => v === null).length === 10 && gap.counts.slice(30, 40).every((c) => c === 0) && gap.counts[29] === 1,
			J({ coverage: gap.coverage, nulls: gap.slots.filter((v) => v === null).length, c29: gap.counts[29] }));
		const zero = alignSeries(perMinute(10_000, () => 0), { to: TO });
		check("T6 (009-01): a true 0 gives value 0, not null (and the newest reading is 0, not missing)",
			zero.slots.every((v) => v === 0) && zero.coverage === 60 && zero.newest?.value === 0 && zero.newest.at === FROM + 59 * MIN + 10_000, J({ s0: zero.slots[0], newest: zero.newest }));
		const two = alignSeries([[FROM + 10_000, 4], [FROM + 40_000, 8], [FROM + MIN + 5_000, 1]], { to: TO });
		check("T6 (P4-A): two samples in one slot give their mean and a count of 2; slot counts sit beside the means",
			two.slots[0] === 6 && two.counts[0] === 2 && two.counts[1] === 1 && two.counts[2] === 0 && two.coverage === 2, J({ s: two.slots.slice(0, 3), c: two.counts?.slice(0, 3) }));
		const edge = alignSeries([[TO, 9], [FROM - 1, 99], [TO + 1, 99], [FROM, 2]], { to: TO });
		check("T6: a sample stamped exactly at the read time belongs to the newest slot; samples outside the window are left out",
			edge.slots[59] === 9 && edge.slots[0] === 2 && edge.coverage === 2 && edge.newest?.value === 9 && edge.newest.at === TO, J({ s0: edge.slots[0], s59: edge.slots[59], cov: edge.coverage, newest: edge.newest }));
		const empty = alignSeries([], { to: TO });
		check("T6: no points gives 60 nulls, coverage 0 and newest null (never 0)", empty.slots.length === 60 && empty.slots.every((v) => v === null) && empty.coverage === 0 && empty.newest === null, J({ cov: empty.coverage, newest: empty.newest }));
		const junk = alignSeries([[FROM + 10_000, "7"], [NaN, 3], null, [FROM + 20_000], [FROM + 30_000, Infinity], [FROM + MIN, 5]], { to: TO });
		check("T6: malformed points (a string value, a NaN time, null, a missing value, Infinity) are not samples", junk.coverage === 1 && junk.slots[1] === 5 && junk.slots[0] === null, J({ cov: junk.coverage, s: junk.slots.slice(0, 2) }));
		// P4-A: the counts of RETURNED points are always known; the raw-sample count only when the caller says the points are raw
		// samples (the broker's capped answer still says step "raw", so the answer alone cannot tell).
		check("T6 (P4-A): rawCounts is null (unknown) unless the caller passes raw: true; then it equals the counts",
			two.rawCounts === null && J(alignSeries([[FROM + 10_000, 4], [FROM + 40_000, 8]], { to: TO, raw: true }).rawCounts.slice(0, 2)) === J([2, 0]), J({ unknown: two.rawCounts, raw: alignSeries([[FROM + 10_000, 4], [FROM + 40_000, 8]], { to: TO, raw: true }).rawCounts?.slice(0, 2) }));
		// P4-A grids: 5-minute slots over 6 hours (72 slots) and hourly slots over a week (168), from a given start.
		const H = 60 * MIN, F5 = Date.parse("2026-12-19T08:00:00Z");
		const g5 = alignSeries([[F5 + 2 * MIN, 1], [F5 + 4 * MIN, 3], [F5 + 5 * MIN, 10], [F5 + 6 * H - 1, 7]], { from: F5, slotMs: 5 * MIN, slots: 72 });
		check("T6 (P4-A): a 5-minute grid (72 slots from a start): the first slot holds the mean of the two samples in its five minutes, the next slot the third, the last slot the sample 1 ms before the end",
			g5.slots.length === 72 && g5.slots[0] === 2 && g5.counts[0] === 2 && g5.slots[1] === 10 && g5.slots[71] === 7 && g5.coverage === 3 && g5.from === F5 && g5.to === F5 + 6 * H,
			J({ n: g5.slots.length, s0: g5.slots[0], s1: g5.slots[1], s71: g5.slots[71], cov: g5.coverage, from: g5.from, to: g5.to }));
		const FW = Date.parse("2026-12-12T00:00:00Z");
		const gh = alignSeries([[FW + 30 * MIN, 50], [FW + 167 * H + 59 * MIN, 60], [FW + 24 * H, 70]], { from: FW, slotMs: H, slots: 168 });
		check("T6 (P4-A): an hourly grid (168 slots, a week): samples land in hours 0, 24 and 167; the rest are gaps",
			gh.slots.length === 168 && gh.slots[0] === 50 && gh.slots[24] === 70 && gh.slots[167] === 60 && gh.coverage === 3 && gh.slots.filter((v) => v === null).length === 165,
			J({ n: gh.slots.length, s0: gh.slots[0], s24: gh.slots[24], s167: gh.slots[167], cov: gh.coverage }));
		check("T6 (P4-A): the default grid is 60 one-minute slots ending at `to`", empty.from === FROM && empty.to === TO && empty.slotMs === MIN, J({ from: empty.from, to: empty.to, slotMs: empty.slotMs }));
		let threw = 0;
		for (const bad of [{}, { from: FROM, to: TO + 1 }, { to: TO, slots: 0 }, { to: TO, slotMs: -1 }, { to: "x" }]) try { alignSeries([], bad); } catch { threw++; }
		check("T6: alignSeries refuses a grid it cannot place (no from or to, from and to that disagree, no slots, a negative width, a time that is not a number)", threw === 5, `${threw} of 5 refused`);

		// ---- seriesState (R9-A) ------------------------------------------------------------------------------------------------------
		// (fix round 1, ruling T6-N) points: [] means only "no rows in this window": the broker gives the same answer for a series it never
		// saw and for a known series with no samples in the hour, so the data layer calls it "empty"; whether the collector skips the guest
		// at all is collectorExcludes(row) below (Task 7 words "history not collected" only then, else "no samples in this window").
		check("T6 (009-01; T6-N): points: [] gives \"empty\" (never 0, never not read, never \"not-collected\")", seriesState({ name: "vm.x.cpu", step: "raw", points: [] }, true) === "empty", String(seriesState({ name: "vm.x.cpu", step: "raw", points: [] }, true)));
		check("T6 (009-01): a failed read gives \"not-read\", whatever the answer holds", seriesState({ name: "vm.x.cpu", step: "raw", points: [] }, false) === "not-read" && seriesState({ name: "vm.x.cpu", step: "raw", points: [[TO, 1]] }, false) === "not-read" && seriesState(undefined, false) === "not-read");
		check("T6: a series with samples in a good read is \"ok\"; one with only zeros too", seriesState({ name: "vm.x.cpu", step: "raw", points: [[TO, 0]] }, true) === "ok");
		check("T6: a good read that does not carry the series (or carries it malformed) is \"not-read\": the broker answers every asked name, so its absence is unknown, not empty",
			seriesState(undefined, true) === "not-read" && seriesState({ name: "vm.x.cpu", points: "x" }, true) === "not-read" && seriesState(null, true) === "not-read");

		// ---- layersRequest and acceptAnswer (R9-B) -----------------------------------------------------------------------------------
		const UA = "00001000-0000-4000-8000-000000000200", UB = "00001001-0000-4000-8000-000000000201", UC = "00001002-0000-4000-8000-000000000202";
		const r1 = layersRequest({ a: UA, b: UB }, TO);
		const q = new URLSearchParams(r1.query.slice(1));
		const want = [UA, UB].flatMap((u) => LAYER_SERIES.map((m) => `vm.${u}.${m}`));
		check("T6: layersRequest's query is ?series=<six series per uuid, primary first>&from=<ISO>&to=<ISO>&points=120 over the hour before `to`",
			r1.query.startsWith("?series=vm.") && q.get("series") === want.join(",") && q.get("from") === new Date(FROM).toISOString() && q.get("to") === new Date(TO).toISOString() && q.get("points") === "120" && r1.from === FROM && r1.to === TO,
			r1.query.slice(0, 160));
		const r0 = layersRequest({ a: UA, b: null }, TO);
		check("T6: a pair with no comparison asks for the primary's six series only", new URLSearchParams(r0.query.slice(1)).get("series") === LAYER_SERIES.map((m) => `vm.${UA}.${m}`).join(","), r0.query.slice(0, 120));
		const tokens = [r1, r0, layersRequest({ a: UA, b: UC }, TO), layersRequest({ a: UB, b: UA }, TO), layersRequest({ a: UA, b: UB }, TO + MIN)].map((r) => r.token);
		check("T6 (009-02): the token binds the pair (order included) and the window: every other pair or window gives another token; the same pair and window the same one",
			new Set(tokens).size === 5 && layersRequest({ a: UA, b: UB }, TO).token === r1.token && tokens.every((t) => typeof t === "string" && t.length > 0), J(tokens));
		check("T6 (009-02): a stale token is refused; the active one is accepted; an empty or missing token never is",
			acceptAnswer(tokens[0], tokens[2]) === false && acceptAnswer(tokens[4], tokens[0]) === false && acceptAnswer(tokens[0], tokens[0]) === true && acceptAnswer(null, null) === false && acceptAnswer("", "") === false && acceptAnswer(tokens[0], undefined) === false);
		let refused = 0;
		for (const bad of [{ a: "name:web-01", b: null }, { a: UA, b: "name:db-01" }, { a: UA, b: UA }, { a: null, b: null }, { a: `${UA},vm.x`, b: null }]) try { layersRequest(bad, TO); } catch { refused++; }
		check("T6 (T4-M4): layersRequest refuses a name identity (name:<name>: no series and no name substitution), a pair compared with itself, no primary and anything that is not a uuid",
			refused === 5, `${refused} of 5 refused`);

		// ---- pairEnded (R9-B) --------------------------------------------------------------------------------------------------------
		const fleetAB = new Set([UA, UB]);
		check("T6 (009-02): a rename with the same uuid gives \"ok\" (identity is the uuid; the name is not looked at)", pairEnded({ a: UA, b: UB }, true, fleetAB) === "ok");
		check("T6 (009-02): a failed fleet read gives \"unverified\" (even when the uuid is missing from the last good copy)", pairEnded({ a: UA, b: UB }, false, new Set()) === "unverified" && pairEnded({ a: UA, b: UB }, false, fleetAB) === "unverified");
		check("T6 (009-02): a uuid missing from a GOOD read gives \"gone\" (the comparison or the primary)", pairEnded({ a: UA, b: UC }, true, fleetAB) === "gone" && pairEnded({ a: UC, b: null }, true, fleetAB) === "gone");
		// A same-name replacement: the old guest's uuid left the inventory and a new uuid carries its name. Only uuids are compared.
		check("T6 (009-02): a same-name replacement with a new uuid gives \"gone\" for the old uuid, never a substitution",
			pairEnded({ a: UA, b: UB }, true, new Set([UA, UC])) === "gone" && pairEnded({ a: UA, b: null }, true, new Set([UA, UC])) === "ok");
		check("T6: pairEnded with no fleet set (not a Set) is \"unverified\", never \"gone\"", pairEnded({ a: UA, b: null }, true, null) === "unverified" && pairEnded({ a: UA, b: null }, true, [UA]) === "unverified");

		// ---- readLayers (the one fetch helper; `view` is a parameter) ----------------------------------------------------------------
		const series = (u, m, pts, step = "raw") => ({ name: `vm.${u}.${m}`, step, points: pts });
		const goodAnswer = { series: [...LAYER_SERIES.map((m) => series(UA, m, perMinute(10_000, () => (m === "cpu" ? 0 : 5)))), ...LAYER_SERIES.map((m) => series(UB, m, m === "cpu" ? [] : perMinute(40_000, () => 2, (k) => k >= 20 && k < 30)))], markers: [] };
		const asked = [];
		const fake = (ans) => async (verb, q, o) => { asked.push({ verb, q, o }); if (ans instanceof Error) throw ans; return structuredClone(ans); };
		const got = await readLayers(fake(goodAnswer), { a: UA, b: UB }, TO);
		check("T6: readLayers asks the metrics view once with layersRequest's query and a time limit, and returns its token",
			asked.length === 1 && asked[0].verb === "metrics" && asked[0].q === r1.query && Number(asked[0].o?.timeoutMs) > 0 && got.token === r1.token && got.ok === true && got.from === FROM && got.to === TO, J({ n: asked.length, verb: asked[0]?.verb, tok: got.token === r1.token, ok: got.ok }));
		const ga = got.guests?.[UA], gb = got.guests?.[UB];
		check("T6: readLayers keeps each guest's six series by uuid: a measured 0 is ok with newest 0; an empty series \"empty\" (T6-N); a gap leaves 10 empty slots",
			ga?.cpu?.state === "ok" && ga.cpu.newest?.value === 0 && ga.cpu.coverage === 60 && gb?.cpu?.state === "empty" && gb.cpu.slots === null && gb?.mem_used_mib?.state === "ok" && gb.mem_used_mib.coverage === 50 && gb.mem_used_mib.slots.slice(20, 30).every((v) => v === null),
			J({ a: ga?.cpu && { state: ga.cpu.state, newest: ga.cpu.newest }, b: gb?.cpu?.state, bm: gb?.mem_used_mib?.coverage }));
		check("T6: readLayers aligns both guests on the request's window (the same slots), and passes raw only for a raw step",
			ga?.disk_write_bps?.from === FROM && gb?.disk_write_bps?.from === FROM && Array.isArray(ga.cpu.rawCounts) && ga.cpu.step === "raw", J({ fa: ga?.disk_write_bps?.from, fb: gb?.disk_write_bps?.from, raw: Array.isArray(ga?.cpu?.rawCounts) }));
		const failA = await readLayers(fake({ error: "metrics store unavailable" }), { a: UA, b: null }, TO);
		const failB = await readLayers(fake(Object.assign(new Error("timed out"), { timeout: true })), { a: UA, b: null }, TO);
		const failC = await readLayers(fake({ off: true }), { a: UA, b: null }, TO);
		check("T6 (009-01): a failed read (a 200 with { error }, a thrown error or time-out, metrics off) is ok false with every series \"not-read\", never empty or 0, and still carries its token",
			[failA, failB, failC].every((f) => f.ok === false && f.token === r0.token && LAYER_SERIES.every((m) => f.guests?.[UA]?.[m]?.state === "not-read" && f.guests[UA][m].slots === null)),
			J([failA, failB, failC].map((f) => ({ ok: f.ok, cpu: f.guests?.[UA]?.cpu?.state }))));
		const odd = await readLayers(fake({ series: [series(UA, "cpu", perMinute(0, () => 1)), { name: `vm.${UA}.cpu`, step: "raw", points: [] }, series(UC, "cpu", perMinute(0, () => 50))] }), { a: UA, b: null }, TO);
		check("T6: readLayers takes the FIRST entry of a series named twice, ignores series it did not ask for, and calls a series missing from a good answer not-read",
			odd.ok === true && odd.guests[UA].cpu.state === "ok" && odd.guests[UA].cpu.coverage === 60 && odd.guests[UA].mem_used_mib.state === "not-read" && !(UC in odd.guests), J({ cpu: odd.guests?.[UA]?.cpu?.state, mem: odd.guests?.[UA]?.mem_used_mib?.state, keys: Object.keys(odd.guests ?? {}) }));
		// (fix round 1, T6-N) "ok" with coverage 0: the series has points, but none inside the window (only an older sample): ok, every slot
		// a gap, newest null; never "empty" and never 0.
		const old = await readLayers(fake({ series: LAYER_SERIES.map((m) => series(UA, m, [[FROM - 5 * MIN, 4]])) }), { a: UA, b: null }, TO);
		check("T6 (T6-N): a series whose only sample is older than the window is \"ok\" with coverage 0 and newest null (not empty, not 0)",
			old.guests?.[UA]?.cpu?.state === "ok" && old.guests[UA].cpu.coverage === 0 && old.guests[UA].cpu.newest === null && old.guests[UA].cpu.slots.every((v) => v === null), J(old.guests?.[UA]?.cpu && { state: old.guests[UA].cpu.state, cov: old.guests[UA].cpu.coverage }));
		// (fix round 1, M3) uuids are compared case-insensitively: an upper-case uuid pasted in is the same guest
		// (a uuid with hex letters, so case matters; the other fixtures' uuids are all digits)
		const UH = "0000abcd-00ef-4000-8000-00000000beef", UH2 = "0000abce-00ef-4000-8000-00000000cafe", UP = UH.toUpperCase();
		const rLow = layersRequest({ a: UH, b: null }, TO), rUp = layersRequest({ a: UP, b: null }, TO);
		check("T6 (M3): layersRequest lower-cases the uuids: the query and the token of an upper-case uuid equal the lower-case ones",
			rUp.query === rLow.query && rUp.token === rLow.token && rUp.pair.a === UH, rUp.query.slice(0, 60));
		const fleetH = new Set([UH, UH2]);
		check("T6 (M3): pairEnded on a good fleet read with an upper-case uuid in the pair (or in the fleet) is ok, not gone",
			pairEnded({ a: UP, b: null }, true, fleetH) === "ok" && pairEnded({ a: UH, b: null }, true, new Set([UP])) === "ok" && pairEnded({ a: UP, b: UH2.toUpperCase() }, true, fleetH) === "ok");
		let selfUp = false; try { layersRequest({ a: UH, b: UP }, TO); } catch { selfUp = true; }
		check("T6 (M3): a guest is not compared with itself in another case either", selfUp);

		// ---- collectorExcludes (fix round 1, ruling T6-N) --------------------------------------------------------------------------
		// The broker's collector records per-VM load only for RUNNING non-sandbox guests; a restore-test copy is never a guest. So an empty
		// series means "history not collected" only for such a guest; for a running monitored guest it means "no samples in this window".
		const { collectorExcludes } = LD;
		check("T6 (T6-N): collectorExcludes is exported", fn(collectorExcludes));
		if (fn(collectorExcludes)) {
			const runningRow = row("web-01"), halted = row("web-02", { power_state: "Halted" }), paused = row("web-03", { power_state: "Paused" });
			const sbx = row("sbx-01", { tags: ["sandbox"] });
			const copy = row("[restore test] db-01 (2026-12-16 11:00)", { tags: ["restore-test"] });
			const tagOnly = row("db-01", { tags: ["restore-test"] }), prefixOnly = row("[restore test] db-02", { tags: [] });
			check("T6 (T6-N): a running monitored guest is NOT excluded (its empty series reads \"no samples in this window\")", collectorExcludes(runningRow) === false);
			check("T6 (T6-N): a guest that is not running (halted, paused) is excluded", collectorExcludes(halted) === true && collectorExcludes(paused) === true);
			check("T6 (T6-N): a sandbox (tag sandbox) is excluded, running or not", collectorExcludes(sbx) === true);
			// (fix round 2, ruling T6-N2: the collector's own rule, broker/metrics-wire.ts via vmtags.ts isRestoreCopy, is the tag ALONE)
			check("T6 (T6-N2): a restore copy (tag restore-test) is excluded, with or without the \"[restore test] \" name prefix", collectorExcludes(copy) === true && collectorExcludes(tagOnly) === true);
			check("T6 (T6-N2): the name prefix without the tag is not a restore copy (the collector looks at the tag only)", collectorExcludes(prefixOnly) === false);
			check("T6 (T6-N2): a tag that only starts with restore-test (restore-test-old) is not the tag", collectorExcludes(row("db-03", { tags: ["restore-test-old"] })) === false);
			check("T6 (T6-N): no row (a guest the fleet does not know) is excluded: nothing is claimed about its collection", collectorExcludes(null) === true && collectorExcludes(undefined) === true);
		}
		let rlThrew = false;
		try { await readLayers(fake(goodAnswer), { a: "name:web-01", b: null }, TO); } catch { rlThrew = true; }
		check("T6: readLayers refuses (throws) a pair layersRequest refuses, before asking anything", rlThrew === true);
	}
}

// ---- Atlas phase 3 Task 7 (design §14 P3-4, §15 R9-A, R9-B, R9-F): the Layers plates' words and traces, web/scene3d-layers.js -------
// The 009-01 and 009-06 retests at word level: every reading has its value and unit, "N of 60 min", its own time and age, and
// "plate: HH:MM · map: HH:MM" only when the map's reading is from another minute; a measured 0 is "0"; an empty series is "history not
// collected" ONLY for a guest the collector skips by rule (not running, a sandbox: ruling T6-N), else "no samples in this window"; a
// failed read is "not read · try again" and keeps the last good readings marked with their read time; the endings' words (R9-B); the
// table below 140 px (R9-F); the primary trace solid and the comparison dashed on one domain, broken at every gap.
let LY = null;
try { LY = await import("../web/scene3d-layers.js"); } catch (e) { check("T7: scene3d-layers.js loads in Node (pure parts: no DOM, timer or storage at import)", false, String(e?.message ?? e).slice(0, 200)); }
if (LY && LD) {
	const { PLATES, readingFor, plateModel, plateMode, paintPlateCanvas, emptyWords, domainFrac, hhmm, COMPARE_DASH, MIN_PLATE_PX, ABSTRACTION_NOTE } = LY;
	check("T7: PLATES (CPU, memory, network, disk), readingFor, plateModel, plateMode, paintPlateCanvas, emptyWords and domainFrac are exported",
		J(PLATES?.map((p) => p.key)) === J(["cpu", "mem", "net", "disk"]) && [readingFor, plateModel, plateMode, paintPlateCanvas, emptyWords, domainFrac, hhmm].every(fn) && MIN_PLATE_PX === 140 && ABSTRACTION_NOTE === "an abstraction, not physical placement");
	const MIN = 60_000, TO = Date.parse("2026-12-19T14:00:00Z"), FROM = TO - 60 * MIN;
	const UA = "00000000-0000-4000-8000-0000000000a1", UB = "00000000-0000-4000-8000-0000000000b2";
	const pts = (val, skip = () => false) => Array.from({ length: 60 }, (_, m) => m).filter((m) => !skip(m)).map((m) => [FROM + m * MIN + 10_000, typeof val === "function" ? val(m) : val]);
	const ser = (points) => ({ state: "ok", step: "raw", ...LD.alignSeries(points, { from: FROM, raw: true }) });
	const guest = (o = {}) => Object.fromEntries(LD.LAYER_SERIES.map((m) => [m, o[m] ?? ser(pts({ cpu: 12.5, mem_used_mib: 1024, net_rx_bps: 240_000, net_tx_bps: 120_000, disk_read_bps: 600_000, disk_write_bps: 1_100_000 }[m]))]));
	const read = (guests, ok = true) => ({ token: "t", pair: { a: UA, b: UB }, from: FROM, to: TO, ok, guests });
	const rowRun = row("web-a", { uuid: UA }, { uuid: UA }), rowSbx = row("sbx-a", { uuid: UB, tags: ["sandbox"] }, { uuid: UB }), rowOff = row("off-a", { uuid: UB, power_state: "Halted" }, { uuid: UB });
	const NOW7 = TO; // (the newest sample is 50 s old then)
	const cpu = PLATES[0], mem = PLATES[1], net = PLATES[2];
	{ // an ok reading: value with unit, coverage, its own time and age
		const r = readingFor(cpu, read({ [UA]: guest() }), UA, rowRun, null, NOW7);
		check("T7: an ok CPU reading: the newest value with its unit, '60 of 60 min', and its own time and age ('HH:MM, under 1 min old')",
			r.state === "ok" && r.value === "12.5 %" && r.coverage === "60 of 60 min" && r.age === `${hhmm(TO - 50_000)}, under 1 min old` && r.times === null && r.text.includes("60 of 60 min"), J(r));
		const old = readingFor(cpu, read({ [UA]: guest() }), UA, rowRun, null, TO + 3.5 * MIN);
		check("T7: past three minutes the age is in words ('4 min old')", /4 min old$/.test(old.age ?? ""), old.age);
	}
	{ // plate vs map times
		const same = readingFor(cpu, read({ [UA]: guest() }), UA, rowRun, { at: TO - 20_000, cpu: 1 }, NOW7);
		const diff = readingFor(cpu, read({ [UA]: guest() }), UA, rowRun, { at: TO + 70_000, cpu: 1 }, NOW7 + 60_000);
		check("T7: 'plate: HH:MM · map: HH:MM' only when the map's own reading is from another minute (never one substituted for the other)",
			same.times === null && diff.times === `plate: ${hhmm(TO - 50_000)} · map: ${hhmm(TO + 70_000)}`, J([same.times, diff.times]));
	}
	{ // (final fix wave item 6, Codex 010-03) paired readings keep their own provenance: RX newest a minute ago over 60 of 60 min, TX newest
		// 19 minutes ago over 29 of 60 min; the same for disk write and read. Then the main direction removed entirely (absent from the
		// answer) and empty: the other direction's valid value is kept, with its own time, age and coverage
		const disk = PLATES[3], early = (v) => pts(v, (m) => m < 12 || m > 40); // (29 slots, the newest at minute 40 of 60)
		const g = guest({ net_tx_bps: ser(early(120_000)), disk_read_bps: ser(early(600_000)) });
		const n = readingFor(net, read({ [UA]: g }), UA, rowRun, null, NOW7), d = readingFor(disk, read({ [UA]: g }), UA, rowRun, null, NOW7);
		const txAt = FROM + 40 * MIN + 10_000, own = (w) => `${w} (${hhmm(txAt)}, 19 min old · 29 of 60 min)`;
		const gone = { ...guest({ net_tx_bps: ser(early(120_000)), disk_read_bps: ser(early(600_000)) }) }; delete gone.net_rx_bps; delete gone.disk_write_bps;
		const nG = readingFor(net, read({ [UA]: gone }), UA, rowRun, null, NOW7), dG = readingFor(disk, read({ [UA]: gone }), UA, rowRun, null, NOW7);
		const emp = guest({ net_rx_bps: { state: "empty", step: "raw", slots: null, coverage: null, newest: null } }), nE = readingFor(net, read({ [UA]: emp }), UA, rowRun, null, NOW7);
		const same = readingFor(net, read({ [UA]: guest() }), UA, rowRun, null, NOW7);
		check("final fix wave item 6 (010-03): a paired reading whose second direction is from another time or coverage shows it with its OWN time, age and coverage (tx and disk read), after the main's own; the same time and coverage keep the old words byte for byte",
			n.value === "rx 240 kB/s" && n.coverage === "60 of 60 min" && n.second === own("tx 120 kB/s") && n.text === `rx 240 kB/s · 60 of 60 min · ${n.age} · ${own("tx 120 kB/s")}` /* (each time and coverage beside its own value) */
			&& d.value === "write 1.1 MB/s" && d.second === own("read 600 kB/s") && same.second === "tx 120 kB/s" && same.text === `rx 240 kB/s · tx 120 kB/s · 60 of 60 min · ${same.age}`,
			J({ n: [n.value, n.second, n.coverage], d: [d.value, d.second], same: same.text }));
		check("final fix wave item 6 (010-03): with the main direction absent from the answer (rx, disk write) or empty, the valid other direction is kept with its own time, age and coverage, and the main says what it is",
			nG.state === "ok" && nG.value === "rx not read" && nG.second === own("tx 120 kB/s") && nG.coverage === null && nG.age === null && dG.value === "write not read" && dG.second === own("read 600 kB/s")
			&& nE.state === "ok" && nE.value === "rx no samples in this window" && nE.second === `tx 120 kB/s (${hhmm(TO - 50_000)}, under 1 min old · 60 of 60 min)` && nE.text.includes("tx 120 kB/s"),
			J({ nG: [nG.state, nG.value, nG.second, nG.coverage], dG: [dG.value, dG.second], nE: [nE.state, nE.value, nE.second] }));
	}
	{ // (R13-7, Codex 013 section 7 question 2) the CONVERSE of 010-03's missing case: the main direction present, the SECOND one absent
		// from the answer (tx, disk read) or empty. The main keeps its own value, time, age and coverage; the second says what it is, in
		// the same words the main would use for the same state ("not read" for absent or failed, the empty words for an empty series)
		const disk = PLATES[3];
		const gone = guest(); delete gone.net_tx_bps; delete gone.disk_read_bps;
		const n = readingFor(net, read({ [UA]: gone }), UA, rowRun, null, NOW7), d = readingFor(disk, read({ [UA]: gone }), UA, rowRun, null, NOW7);
		const empT = guest({ net_tx_bps: { state: "empty", step: "raw", slots: null, coverage: null, newest: null } }), nE = readingFor(net, read({ [UA]: empT }), UA, rowRun, null, NOW7);
		const age = `${hhmm(TO - 50_000)}, under 1 min old`;
		check("R13-7 (Codex 013, the converse of 010-03): with the second direction absent (tx, disk read) and the main present, the main keeps its own value, time, age and coverage and the second says 'not read'; an empty second says the empty words",
			n.state === "ok" && n.value === "rx 240 kB/s" && n.coverage === "60 of 60 min" && n.age === age && n.second === "tx not read" && n.frac?.length === 60 && n.frac.every((f) => typeof f === "number")
			&& d.state === "ok" && d.value === "write 1.1 MB/s" && d.coverage === "60 of 60 min" && d.second === "read not read"
			&& nE.state === "ok" && nE.value === "rx 240 kB/s" && nE.second === "tx no samples in this window",
			J({ n: [n.state, n.value, n.coverage, n.age, n.second], d: [d.value, d.second], nE: [nE.value, nE.second] }));
	}
	{ // (R13-7, Codex 013 section 7 question 2) an INTERIOR gap as readingFor gives it to the plates and the table: the coverage counts only
		// the slots with a sample, the trace's fractions are null over the gap (a break, never 0), and the newest value after the gap is
		// the reading
		const g = guest({ cpu: ser(pts(3, (m) => m >= 30 && m < 40)) });
		const r = readingFor(cpu, read({ [UA]: g }), UA, rowRun, null, NOW7);
		check("R13-7 (Codex 013): an interior 10-minute gap reads '50 of 60 min', its fractions are null over the gap (never 0) and numbers on both sides, and the reading is the newest value after it",
			r.state === "ok" && r.value === "3.0 %" && r.coverage === "50 of 60 min" && r.frac?.length === 60 && r.frac.slice(30, 40).every((f) => f === null)
			&& typeof r.frac[29] === "number" && typeof r.frac[40] === "number" && r.frac.filter((f) => f === null).length === 10,
			J({ value: r.value, coverage: r.coverage, nulls: r.frac?.filter((f) => f === null).length, f29: r.frac?.[29], f30: r.frac?.[30], f40: r.frac?.[40] }));
	}
	{ // (final fix wave item 11, Codex 010-05) the compare picker's options: every guest with a uuid but the primary (by uuid, case aside),
		// sorted by name; a name two guests share is told apart by the uuid's first 8 characters; the comparison now is marked; a query
		// matches the name (case aside) or the uuid's start; a guest with no uuid is never offered (it cannot be compared)
		const po = LY.pickOptions;
		const U = (n) => `0000000${n}-0000-4000-8000-00000000000${n}`;
		const rows = [{ uuid: U(1), name: "web-01", running: true }, { uuid: U(2), name: "db-01", running: true }, { uuid: U(3), name: "db-01", running: false },
			{ uuid: null, name: "legacy", running: true }, { uuid: U(4), name: "cache-01", running: true }];
		const all = typeof po === "function" ? po(rows, U(1).toUpperCase(), "", U(4)) : null;
		const q1 = typeof po === "function" ? po(rows, U(1), "DB", null) : null, q2 = typeof po === "function" ? po(rows, U(1), "00000003", null) : null;
		check("final fix wave item 11 (010-05): pickOptions offers every guest with a uuid but the primary (case aside), by name; a shared name is told apart by the uuid's start; the comparison now is marked; a query matches the name or the uuid's start",
			Array.isArray(all) && J(all.map((o) => [o.uuid, o.label, o.sub])) === J([[U(4), "cache-01", "running · comparing now"], [U(2), "db-01 · uuid 00000002", "running"], [U(3), "db-01 · uuid 00000003", "off"]])
			&& J(q1?.map((o) => o.uuid)) === J([U(2), U(3)]) && J(q2?.map((o) => o.uuid)) === J([U(3)]),
			J({ all, q1, q2 }));
	}
	{ // measured 0
		const z = guest({ cpu: ser(pts(0)), net_rx_bps: ser(pts(0)), net_tx_bps: ser(pts(0)) });
		const c = readingFor(cpu, read({ [UA]: z }), UA, rowRun, null, NOW7), n = readingFor(net, read({ [UA]: z }), UA, rowRun, null, NOW7);
		check("T7: a measured 0 reads '0' with its unit ('0 %', 'rx 0 B/s · tx 0 B/s'), and sits at the bottom of the domain (frac 0, not a gap)",
			c.value === "0 %" && n.value === "rx 0 B/s" && n.second === "tx 0 B/s" && c.frac.every((f) => f === 0), J({ c: c.value, n: [n.value, n.second], f: c.frac.slice(0, 3) }));
	}
	{ // empty series: worded by the collector's rule (T6-N)
		const empty = { ...guest(), cpu: { state: "not-collected", step: "raw", slots: null, coverage: null, newest: null } };
		const onRun = readingFor(cpu, read({ [UA]: empty }), UA, rowRun, null, NOW7), onSbx = readingFor(cpu, read({ [UA]: empty }), UA, rowSbx, null, NOW7), onOff = readingFor(cpu, read({ [UA]: empty }), UA, rowOff, null, NOW7);
		const allGaps = readingFor(cpu, read({ [UA]: { ...guest(), cpu: ser([[FROM + 30 * MIN, null]]) } }), UA, rowRun, null, NOW7);
		const renamed = readingFor(cpu, read({ [UA]: { ...guest(), cpu: { state: "empty-window", slots: null, coverage: null, newest: null } } }), UA, rowSbx, null, NOW7);
		check("T7 (ruling T6-N): an empty series on a running non-sandbox guest reads 'no samples in this window', never 'history not collected', 0 or 'not read'",
			onRun.state === "empty" && onRun.value === "no samples in this window" && allGaps.value === "no samples in this window", J([onRun.value, allGaps.value]));
		check("T7 (ruling T6-N): 'history not collected' only for a guest the collector skips by rule (a sandbox, a halted guest); a renamed empty state is still empty",
			onSbx.value === "history not collected" && onOff.value === "history not collected" && renamed.value === "history not collected" && emptyWords(null) === "no samples in this window", J([onSbx.value, onOff.value, renamed.value]));
	}
	{ // ruling T6-N as the lead worded it: the state "empty" (Task 6's fix round renames "not-collected"), an "ok" series with coverage 0,
		// and collectorExcludes (not running, a sandbox, or a restore-test copy: the tag AND the name prefix)
		const { collectorExcludes } = LD; // (integration 1: Task 7's shim is gone; scene3d-layers.js imports Task 6's)
		const emptyNew = { ...guest(), cpu: { state: "empty", step: "raw", slots: null, coverage: null, newest: null } };
		const okNone = { ...guest(), cpu: { state: "ok", step: "raw", slots: Array(LD.LAYERS_SLOTS).fill(null), coverage: 0, newest: null } };
		const rowCopy = row("[restore test] web-a (stamp)", { uuid: UB, tags: ["restore-test"] }, { uuid: UB });
		const rowTagOnly = row("web-b", { uuid: UB, tags: ["restore-test"] }, { uuid: UB }), rowPrefixOnly = row("[restore test] web-c", { uuid: UB }, { uuid: UB });
		const w = (g, r) => readingFor(cpu, read({ [UA]: g }), UA, r, null, NOW7);
		check("T7 (ruling T6-N): 'empty' (the new name) and an 'ok' series with coverage 0 read 'no samples in this window' on a running guest; 'history not collected' on a skipped one",
			w(emptyNew, rowRun).state === "empty" && w(emptyNew, rowRun).value === "no samples in this window" && w(okNone, rowRun).value === "no samples in this window"
			&& w(emptyNew, rowSbx).value === "history not collected" && w(okNone, rowOff).value === "history not collected", J([w(emptyNew, rowRun).value, w(okNone, rowRun).value, w(emptyNew, rowSbx).value]));
		// (integration 1: the shim is gone; scene3d-layers.js uses Task 6's collectorExcludes, which is TRUE for no row, so "no row"
		// is checked where Task 7 words it: emptyWords(null) is "no samples in this window")
		check("T7 (ruling T6-N2): collectorExcludes (Task 6's, used by scene3d-layers.js) is true for a halted guest, a sandbox and a restore copy by its restore-test TAG ALONE (as the broker's collector, metrics-wire.ts isRestoreCopy), false for a running guest or the name prefix alone; with no row the words are 'no samples in this window'",
			typeof collectorExcludes === "function" && collectorExcludes(rowOff) && collectorExcludes(rowSbx) && collectorExcludes(rowCopy) && collectorExcludes(rowTagOnly) && !collectorExcludes(rowRun) && !collectorExcludes(rowPrefixOnly) && LY.emptyWords(null) === "no samples in this window"
			&& w(emptyNew, rowCopy).value === "history not collected", J([rowOff, rowSbx, rowCopy, rowTagOnly, rowRun, rowPrefixOnly].map((r) => collectorExcludes?.(r))));
		check("T7 (ruling T6-N2): an empty series of a guest tagged restore-test WITHOUT the name prefix reads 'history not collected'",
			w(emptyNew, rowTagOnly).value === "history not collected", w(emptyNew, rowTagOnly).value);
	}
	{ // not read, reading, last good kept
		const nr = readingFor(cpu, null, UA, rowRun, null, NOW7), miss = readingFor(cpu, read({ [UA]: { ...guest(), cpu: { state: "not-read", slots: null, coverage: null, newest: null } } }), UA, rowRun, null, NOW7);
		const rd = readingFor(cpu, null, UA, rowRun, null, NOW7, { reading: true });
		check("T7: a failed read is 'not read · try again' (never empty or 0); a pair's first read on its way is 'reading…'", nr.value === "not read · try again" && nr.state === "not-read" && miss.value === "not read · try again" && rd.value === "reading…", J([nr.value, miss.value, rd.value]));
		const kept = readingFor(cpu, read({ [UA]: guest() }), UA, rowRun, null, NOW7, { stale: true });
		check("T7: while the newest read failed, the last good reading stays, marked with its read time ('last read HH:MM')", kept.state === "ok" && kept.age.endsWith(`· last read ${hhmm(TO)}`), kept.age);
	}
	{ // memory: % of the allocation only when known; units of the other plates
		const m1 = readingFor(mem, read({ [UA]: guest() }), UA, rowRun, null, NOW7), m2 = readingFor(mem, read({ [UA]: guest() }), UA, row("nomem", { uuid: UA, memory_gib: null }, { uuid: UA }), null, NOW7);
		check("T7: memory reads MiB used, plus '% of N GiB' only when the fleet model holds the allocation (no trace without it)",
			m1.value === "1,024 MiB · 25 % of 4 GiB" && m2.value === "1,024 MiB" && m2.frac.every((f) => f === null) && Math.abs(m1.frac[0] - 0.25) < 1e-9, J([m1.value, m2.value]));
		check("T7: the domains are the map's fixed ones (metricValue): CPU 50 % at 0.5, net rx 125 MB/s at 1 (log), disk write 500 MB/s at 1 (log)",
			domainFrac("cpu", 50, rowRun) === 0.5 && Math.abs(domainFrac("net", 125e6, rowRun) - 1) < 1e-9 && Math.abs(domainFrac("disk", 500e6, rowRun) - 1) < 1e-9 && domainFrac("net", 0, rowRun) === 0 && domainFrac("cpu", null, rowRun) === null);
	}
	{ // fix round 1, M1: hysteresis around 140 px (plates from 145 px, back to the table under 135 px) so the mode cannot flap per frame
		const { PLATE_ON_PX, PLATE_OFF_PX } = LY;
		const rects = (w) => [0, 1, 2, 3].map((i) => ({ x0: 10 + i * 200, x1: 10 + i * 200 + w, y0: 100, y1: 180 }));
		const free = { x0: 0, y0: 40, x1: 2000, y1: 900 };
		check("T7 (fix round 1, M1): plateMode has hysteresis: from the table it needs 145 px for plates; from plates it keeps them down to 135 px; 140 px holds either mode",
			PLATE_ON_PX === 145 && PLATE_OFF_PX === 135 && plateMode(rects(144), free, undefined, "table") === "table" && plateMode(rects(145), free, undefined, "table") === "plates"
			&& plateMode(rects(136), free, undefined, "plates") === "plates" && plateMode(rects(134), free, undefined, "plates") === "table"
			&& plateMode(rects(140), free, undefined, "plates") === "plates" && plateMode(rects(140), free, undefined, "table") === "table",
			J([144, 145].map((w) => plateMode(rects(w), free, undefined, "table")).concat([136, 134].map((w) => plateMode(rects(w), free, undefined, "plates")))));
	}
	{ // fix round 1, M4: a guest's uuid is compared without regard to case
		const { sameUuid } = LY;
		check("T7 (fix round 1, M4): sameUuid compares uuids without regard to case, and never matches a missing one",
			typeof sameUuid === "function" && sameUuid("0000ABCD-0000-4000-8000-000000000001", "0000abcd-0000-4000-8000-000000000001") && !sameUuid(null, null) && !sameUuid("0000abcd-0000-4000-8000-000000000001", "0000abcd-0000-4000-8000-000000000002"),
			String(typeof sameUuid));
	}
	{ // plateModel: guests by uuid, statuses
		const base = { pair: { a: UA, b: UB }, data: read({ [UA]: guest(), [UB]: guest() }), lastGood: null, rowOf: (u) => (u === UA ? rowRun : rowSbx), nameOf: (u) => (u === UA ? "web-a" : "web-a"), shared: () => true, mapSampleOf: () => null, fleetOk: true, note: null, pick: false, now: NOW7 };
		const m = plateModel(base);
		check("T7: two guests with the same name are shown apart by their uuid, as primary and comparison, on every plate",
			m.guests.length === 2 && m.guests[0].label === `web-a · ${UA.slice(0, 8)}` && m.guests[1].label === `web-a · ${UB.slice(0, 8)}` && m.plates.every((p) => p.readings.map((r) => `${r.uuid}/${r.role}`).join() === `${UA}/primary,${UB}/comparison`), J(m.guests));
		const unv = plateModel({ ...base, fleetOk: false }), gone = plateModel({ ...base, pair: { a: UA, b: null }, note: { name: "web-b" } });
		const fail = plateModel({ ...base, data: { ...base.data, ok: false, guests: {} }, lastGood: base.data }), first = plateModel({ ...base, data: null });
		check("T7 (R9-B): a failed fleet read says 'inventory not read · comparison unverified' and keeps the readings; an ended comparison says 'Guest no longer in current inventory'",
			unv.status.includes("inventory not read · comparison unverified") && unv.plates[0].readings[1].state === "ok" && gone.status.includes("web-b: Guest no longer in current inventory") && gone.guests.length === 1, J([unv.status, gone.status]));
		check("T7 (R9-A): a failed read keeps the last good readings, says 'not read · try again · last read HH:MM'; a first read on its way says 'reading…'",
			fail.failed && fail.status.includes(`not read · try again · last read ${hhmm(TO)}`) && fail.plates[0].readings[0].state === "ok" && first.reading && first.plates[0].readings[0].value === "reading…", J([fail.status, first.status]));
		check("T7: no pair, no plates", plateModel({ ...base, pair: null }).open === false);
	}
	{ // plates or table
		const r = (w) => ({ x0: 10, x1: 10 + w, y0: 60, y1: 120 });
		check("T7 (R9-F): the table when a plate would be narrower than 140 CSS px, off the free stage, or not drawn; the plates at 140 and over",
			plateMode([r(150), r(150), r(150), r(150)]) === "plates" && plateMode([r(150), r(139), r(150), r(150)]) === "table" && plateMode([r(140), r(140), r(140), r(140)]) === "plates"
			&& plateMode(null) === "table" && plateMode([r(150), null, r(150), r(150)]) === "table" && plateMode([r(150), r(150), r(150), r(150)], { x0: 0, y0: 70, x1: 900, y1: 500 }) === "table");
	}
	{ // traces: solid primary, dashed comparison, gaps break the line, a lone sample is a dot
		const ops = [];
		const ctx = new Proxy({}, { get: (_t, k) => (typeof k === "string" && ["fillRect", "strokeRect", "beginPath", "moveTo", "lineTo", "stroke", "fill", "arc", "setLineDash"].includes(k) ? (...a) => ops.push([k, ...a]) : undefined), set: (_t, k, v) => { ops.push(["=" + String(k), v]); return true; } });
		const frac = Array.from({ length: 60 }, (_, i) => (i >= 30 && i < 40 ? null : i === 45 ? 0.5 : i === 44 || i === 46 ? null : 0.2));
		const rec = paintPlateCanvas(ctx, 512, 305, { key: "cpu", readings: [{ role: "primary", frac }, { role: "comparison", frac }] }, { plate: "#000", edge: "#111", grid: "#222", primary: "#eee", compare: "#a8cfff" });
		const [p, c] = rec.traces;
		check("T7 (R9-F): the primary trace is solid and the comparison dashed, in the comparison colour", J(p.dash) === "[]" && J(c.dash) === J(COMPARE_DASH) && c.dash.length > 0 && ops.some((o) => o[0] === "=strokeStyle" && o[1] === "#a8cfff"), J(rec));
		check("T7 (R9-A): a 10-slot gap and a lone sample between gaps break the line: 3 segments and 1 dot per trace, 48 points (lines never join across a gap)",
			p.segments === 3 && p.dots === 1 && p.points === 48 && c.segments === 3 && c.dots === 1, J(rec));
	}
}

// ---- Atlas phase 3 Task 8 (design P3-5): the quality setting (web/scene3d-quality.js) ------------------------------------------
// qualityStep(frames, current) -> { next, reason }: only frames drawn inside an ACTIVE period count (a gap of over 1000 ms since the
// frame before starts a new period, and the frame after the gap is not counted: it carries the wake-up); it steps down ONE level when
// the mean of the last 60 counted frames is over 22 ms, and never steps up by itself. Review focus 4: a long idle gap followed by one
// slow frame must never step quality down.
let QY = null;
try { QY = await import("../web/scene3d-quality.js"); } catch (e) { check("T8: scene3d-quality.js loads in Node (pure: no THREE, DOM, timer or storage at import)", false, String(e?.message ?? e).slice(0, 200)); }
if (QY) {
	const { qualityStep, QUALITIES, QUALITY_LEVELS, parseQuality, QUALITY_REASON } = QY;
	/** n frames of `ms` each, 16.7 ms apart (a 60 Hz run), starting at `at0`. */
	const run = (n, ms, at0 = 0, step = 16.7) => Array.from({ length: n }, (_, i) => ({ ms, at: at0 + i * step }));
	const slow = qualityStep(run(60, 25), "high");
	check("T8: 60 frames at 25 ms step high to balanced with the reason \"quality lowered: slow frames\"",
		slow?.next === "balanced" && slow.reason === "quality lowered: slow frames" && QUALITY_REASON === "quality lowered: slow frames", J(slow));
	const b2 = qualityStep(run(60, 25), "balanced");
	check("T8: 60 slow frames step balanced to low (one level per step)", b2?.next === "low" && b2.reason === "quality lowered: slow frames", J(b2));
	// The brief's case, literally: 16 ms frames, a 30 s idle gap, then one 40 ms frame.
	const lit = [...run(59, 16), { ms: 40, at: 58 * 16.7 + 30_000 }];
	const litR = qualityStep(lit, "high");
	check("T8: one 40 ms frame after a 30 s idle gap among 16 ms frames gives no change", litR?.next === "high" && litR.reason === null, J(litR));
	// The discriminating case (review focus 4): 59 slow-ish frames in one active period, then a 30 s idle, then ONE slow frame that carries
	// the gap. A plain mean of the last 60 frames would be over 22 ms (it steps down); counting active periods only leaves 59 counted
	// frames, too few to judge, so nothing changes.
	const gapLoaded = [...run(59, 23), { ms: 40, at: 58 * 16.7 + 30_000 }];
	const naiveMean = gapLoaded.slice(-60).reduce((a, f) => a + f.ms, 0) / 60;
	const gl = qualityStep(gapLoaded, "high");
	check("T8 (review focus 4): 59 frames at 23 ms, a 30 s idle gap, then one 40 ms frame: no change (a plain mean of 60 would be over 22 ms)",
		naiveMean > 22 && gl?.next === "high" && gl.reason === null, J({ naiveMean, gl }));
	const gapMs = [...run(59, 23), { ms: 30_000, at: 58 * 16.7 + 30_000 }];
	const gm = qualityStep(gapMs, "high");
	check("T8: a frame whose own time carries the 30 s idle gap is not counted", gm?.next === "high" && gm.reason === null, J(gm));
	// Isolated frames (render on demand: one frame every few seconds) never form an active period, however slow each is.
	const isolated = Array.from({ length: 120 }, (_, i) => ({ ms: 80, at: i * 2500 }));
	check("T8: isolated frames (each over 1000 ms after the last) never count, however slow", qualityStep(isolated, "high")?.next === "high");
	// Active periods split by idle gaps still add up: two runs of 31 slow frames each (the first frame after the gap is not counted).
	const two = [...run(31, 30), ...run(31, 30, 31 * 16.7 + 5000)];
	const tw = qualityStep(two, "high");
	check("T8: counted frames from several active periods add up to the 60 (61 counted of 62 drawn: steps down)", tw?.next === "balanced", J(tw));
	check("T8: fewer than 60 counted frames never step down (59 at 40 ms)", qualityStep(run(59, 40), "high")?.next === "high");
	check("T8: the mean must be OVER 22 ms: 60 frames at exactly 22 ms give no change", qualityStep(run(60, 22), "high")?.next === "high");
	// Only the LAST 60 counted frames are judged: 100 slow frames followed by 60 fast ones give no change.
	check("T8: only the last 60 counted frames are judged (100 slow, then 60 fast: no change)", qualityStep([...run(100, 40), ...run(60, 5, 100 * 16.7)], "high")?.next === "high");
	const low = qualityStep(run(120, 60), "low");
	check("T8: Low stays Low", low?.next === "low" && low.reason === null, J(low));
	const up = qualityStep(run(120, 4), "balanced");
	check("T8: never steps up by itself (fast frames at balanced stay balanced)", up?.next === "balanced" && up.reason === null, J(up));
	check("T8: bad input changes nothing (an empty list, non-finite times, an unknown level)",
		qualityStep([], "high")?.next === "high" && qualityStep(run(60, NaN), "high")?.next === "high" && qualityStep(null, "high")?.next === "high"
		&& qualityStep(run(60, 25), "ultra")?.next === "ultra" && qualityStep(run(60, 25), "ultra")?.reason === null);
	check("T8: the levels in order: high, balanced, low; parseQuality accepts only those (case as written)",
		J(QUALITIES) === J(["high", "balanced", "low"]) && parseQuality("low") === "low" && parseQuality("High") === null && parseQuality("") === null && parseQuality(null) === null && parseQuality("ultra") === null);
	// What each level draws (P3-5: shadows (and Task 9's bloom) only at High; Low loads no add-on at all, so a headless run at Low and the
	// served "no add-on by drawing" check stay as they were).
	const Lv = QUALITY_LEVELS ?? {};
	check("T8: High = environment light, ACES tone mapping, contact shadows, physical glass",
		Lv.high?.env === true && Lv.high.toneMap === "aces" && Lv.high.shadows === true && Lv.high.glass === "phys", J(Lv.high));
	check("T8: Balanced = High without shadows", Lv.balanced?.env === true && Lv.balanced.toneMap === "aces" && Lv.balanced.shadows === false && Lv.balanced.glass === "phys", J(Lv.balanced));
	check("T8: Low = no environment (no add-on), no tone mapping, no shadows, the cheaper glass",
		Lv.low?.env === false && Lv.low.toneMap === "none" && Lv.low.shadows === false && Lv.low.glass === "fake", J(Lv.low));
	// (Atlas phase 3 Task 9, P3-5: "shadows and bloom only at High") the selective bloom is a High-only flag; Balanced and Low never build
	// its composer (scene3d-gfx.js reads this flag, the browser check counts the composers)
	check("T9: bloom only at High (QUALITY_LEVELS: high.bloom true, balanced.bloom and low.bloom false)",
		Lv.high?.bloom === true && Lv.balanced?.bloom === false && Lv.low?.bloom === false, J(Lv));
}

console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
