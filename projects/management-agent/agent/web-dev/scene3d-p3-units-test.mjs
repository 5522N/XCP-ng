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

import { buildRow } from "../web/model.js";

let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };
const J = (x) => JSON.stringify(x);

let LOOK = null;
try { LOOK = await import("../web/scene3d-look.js"); } catch (e) { check("scene3d-look.js loads in Node (pure: no THREE, no DOM)", false, String(e?.message ?? e).slice(0, 200)); }
const { blockState, labelLines, METRICS, metricValue, ageWords, blockSummary, placeLabels } = LOOK ?? {};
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

	// ---- placeLabels: the label column's collisions fold into counted groups ---------------------------------------------------------
	if (fn(placeLabels)) {
		// three VM labels in a row 20 px apart (each 80 px wide): the first wins, the other two fold into its group
		const lab = (key, x, y, prio = 4) => ({ key, x0: x, y0: y - 8, x1: x + 80, y1: y + 8, prio, fold: true });
		const r1 = placeLabels([lab("vm:a", 0, 0), lab("vm:b", 20, 0), lab("vm:c", 40, 0), lab("vm:d", 300, 0)], []);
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

console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
