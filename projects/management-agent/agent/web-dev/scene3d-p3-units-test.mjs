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
		check("T5: urgentWords: '1 urgent outside focus', '3 urgent outside focus'", urgentWords(1) === "1 urgent outside focus" && urgentWords(3) === "3 urgent outside focus", J([urgentWords(1), urgentWords(3)]));
	}
}

console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
