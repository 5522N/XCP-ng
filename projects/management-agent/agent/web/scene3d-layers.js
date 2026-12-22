// scene3d-layers.js: the map's LAYERS plates and the paired comparison (Atlas phase 3 Task 7; design section 14 P3-4, section 15 R9-A,
// R9-B and R9-F). Task 6 (scene3d-layers-data.js and scene3d.js's Layers controller) reads the data; this module turns one read into
// WORDS and TRACES, and builds the DOM that carries the words:
//   - plateModel: every reading of the four plates (CPU, memory, network, disk) for the primary guest and the comparison guest, each
//     with its value and unit, its coverage ("52 of 60 min"), its own time and age ("14:02, 1 min old"), "plate: HH:MM · map: HH:MM"
//     when the map's own vm-stats reading is from another minute, and the states worded apart (R9-A): a measured 0 is "0" with its
//     unit; an empty series is "history not collected" ONLY for a guest the collector skips by rule (collectorExcludes: not
//     running, a sandbox, a restore-test copy; ruling T6-N), any other empty series is "no samples in this window"; a failed read is "not read · try again", keeping the last good
//     readings marked with their read time.
//   - paintPlateCanvas: one plate's sparklines on a canvas (scene3d-gfx.js puts it on the plate's face as a texture): the primary
//     trace SOLID, the comparison trace DASHED (they differ without colour, R9-F), both on the metric's one fixed domain; a gap slot
//     breaks the line (lines never join across it). Only traces are drawn here: every word stays in the DOM (textContent).
//   - plateMode: the plates, or the compact paired text table when a plate would be narrower than 140 CSS px (R9-F narrow fallback;
//     the WebGL-failure path always gets the table).
//   - ensurePanel / fillPanel: the DOM: #s3-layers (the header, the status lines, the buttons and the four plate readings, each a
//     keyboard target) and #s3-layers-table (the fallback: the same readings as a table whose rows are keyboard targets).
// The pure functions touch no DOM, timer or storage (web-dev/scene3d-p3-units-test.mjs imports this module in Node); the DOM
// helpers use `document` only when they are called. Guest text (names) is set with textContent only.
//
// Units (read from broker/metrics-wire.ts): vm.<uuid>.cpu is the VM's CPU in % of its OWN vCPUs (the mean of XO's per-vCPU usage);
// mem_used_mib is MiB; the *_bps series are bytes a second. The domains are the map's fixed ones (scene3d-look.js metricValue, Task 2):
// CPU 0-100 % of its own vCPUs, memory 0-100 % of its allocation (no trace when the fleet model does not hold the allocation: a MiB
// figure with no scale), net rx 0-125 MB/s and disk write 0-500 MB/s on log scales. A common scale applies between the two guests
// of one plate only because both sit on that plate's one domain.

import { metricValue } from "./scene3d-look.js";
// collectorExcludes (rulings T6-N, T6-N2: not running, a sandbox, or a restore copy by its restore-test tag alone) is Task 6's, in
// scene3d-layers-data.js (integration 1 removed Task 7's local shim of it).
import { LAYERS_SLOTS, collectorExcludes } from "./scene3d-layers-data.js";

/** The four plates, in order: their key, title, the series the trace and the main reading come from (scene3d-layers-data.js
 *  LAYER_SERIES suffixes), the second series read in words only (network transmit, disk read), and the domain in words. */
export const PLATES = [
	{ key: "cpu", title: "CPU", series: "cpu", domain: "0-100 % of its own vCPUs" },
	{ key: "mem", title: "memory", series: "mem_used_mib", domain: "0-100 % of its allocation (MiB only when the allocation is unknown)" },
	// (final fix wave item 13, Codex 010 §4: the guest's vm-stats over all its interfaces, never one NIC's or one network's)
	{ key: "net", title: "network", series: "net_rx_bps", second: "net_tx_bps", domain: "rx 0-125 MB/s, log scale · guest total across all NICs" },
	{ key: "disk", title: "disk", series: "disk_write_bps", second: "disk_read_bps", domain: "write 0-500 MB/s, log scale" },
];
/** Below this projected width (CSS px) a plate gives way to the text table (R9-F). */
export const MIN_PLATE_PX = 140;
/** The comparison trace's dash (canvas px); the primary's is solid ([]). */
export const COMPARE_DASH = [14, 8];
/** The plates' fixed note (design P3-4). */
export const ABSTRACTION_NOTE = "an abstraction, not physical placement";

const MIB = 1024 * 1024;
const fin = (x) => typeof x === "number" && Number.isFinite(x);

/** A time as 24-hour HH:MM (the console's clock). */
export const hhmm = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
/** A sample's age in words: "under 1 min old", "1 min old", "4 min old" (always words, so past three minutes too). */
export function ageText(at, now) {
	const d = Math.max(0, now - at);
	return d < 60_000 ? "under 1 min old" : `${Math.floor(d / 60_000)} min old`;
}
/** A CPU figure: one decimal under 100 %, whole from there; a measured 0 is "0 %". */
export const fmtPct = (v) => `${v === 0 ? "0" : v < 100 ? v.toFixed(1) : Math.round(v).toString()} %`;
/** A memory figure in MiB (whole, with thousands separators). */
export const fmtMiB = (v) => `${Math.round(v).toLocaleString("en-GB")} MiB`;
/** A rate in bytes a second, decimal units: "0 B/s", "512 B/s", "240 kB/s", "1.1 MB/s". */
export function fmtRate(bps) {
	if (bps === 0) return "0 B/s";
	const u = [[1e9, "GB/s"], [1e6, "MB/s"], [1e3, "kB/s"]].find(([k]) => bps >= k);
	if (!u) return `${Math.round(bps)} B/s`;
	const x = bps / u[0];
	return `${x < 10 ? x.toFixed(1) : Math.round(x).toString()} ${u[1]}`;
}


/**
 * What an EMPTY series is called (ruling T6-N: an empty answer is not evidence of "never collected"): "history not collected" only
 * when the collector skips the guest by rule (collectorExcludes); any other empty series, and an "ok" series with no sample in the
 * window (coverage 0), is "no samples in this window".
 * @param row  the guest's fleet row (model.js), or null when the fleet model does not hold it
 */
export function emptyWords(row) {
	// (integration 1: Task 6's collectorExcludes is true for no row (it claims nothing about collection); a guest the fleet model does
	// not hold is not known to be skipped by rule, so its empty series keeps Task 7's words, "no samples in this window")
	return row && collectorExcludes(row) ? "history not collected" : "no samples in this window";
}

/** One value of a plate's main or second series, as words with its unit. */
function valueWords(plateKey, v, row, which = "main") {
	if (plateKey === "cpu") return fmtPct(v);
	if (plateKey === "mem") {
		const alloc = fin(row?.memGib) && row.memGib > 0 ? row.memGib : null;
		return alloc === null ? fmtMiB(v) : `${fmtMiB(v)} · ${Math.round((100 * v) / (alloc * 1024))} % of ${alloc} GiB`;
	}
	const name = plateKey === "net" ? (which === "main" ? "rx" : "tx") : which === "main" ? "write" : "read";
	return `${name} ${fmtRate(v)}`;
}

/**
 * A slot value's place on the plate's fixed domain (0..1), or null (a gap, or memory with no allocation: no scale). Through Task 2's
 * metricValue, so the plates and the blocks share their domains: the CPU series is already per own vCPU (vcpus 1 keeps it as is),
 * memory is used MiB over the allocation, rates go in as MiB/s (metricValue's vm-stats unit) from bytes a second.
 */
export function domainFrac(plateKey, v, row) {
	if (!fin(v)) return null;
	if (plateKey === "cpu") return metricValue("cpu", { vcpus: 1 }, { cpu: v }).frac;
	if (plateKey === "mem") return metricValue("mem", row ?? null, { memUsed: v }).frac;
	if (plateKey === "net") return metricValue("netrx", row ?? null, { rx: v / MIB }).frac;
	return metricValue("diskw", row ?? null, { diskw: v / MIB }).frac;
}

/**
 * One guest's reading on one plate.
 * @param {object} plate  an entry of PLATES
 * @param {object|null} source  the read whose values are shown (scene3d-layers-data.js readLayers' shape: the newest good read, or
 *   while the newest read failed the last good one), or null when there is none
 * @param {string} uuid
 * @param {object|null} row  the guest's fleet row (allocation, running, sandbox), or null
 * @param {{ at: number } | null} mapSample  the map's own vm-stats sample of this guest (scene3d.js S.stats), or null
 * @param {number} now
 * @param {{ reading?: boolean, stale?: boolean }} ctx  reading: no answer has come for this pair yet; stale: `source` is the last good
 *   read kept while the newest read failed
 * @returns {{ uuid, state: "ok"|"empty"|"not-read"|"reading", value: string, second: string|null, coverage: string|null,
 *   age: string|null, times: string|null, at: number|null, mapAt: number|null, frac: (number|null)[]|null, text: string }}
 *   `text` is every word of the reading in order (the DOM, the table and the accessible names show exactly this)
 */
export function readingFor(plate, source, uuid, row, mapSample, now, ctx = {}) {
	const base = { uuid, second: null, coverage: null, age: null, times: null, at: null, mapAt: null, frac: null };
	// (final fix wave item 6) a second value with its own provenance goes LAST, after the main's coverage and age, so each time and
	// coverage stands next to its own value ("rx 317 kB/s · 60 of 60 min · 00:17, … · tx 92 kB/s (23:58, 19 min old · 28 of 60 min)")
	const done = (r) => ({ ...r, secondLast: Boolean(r.secondLast), text: (r.secondLast ? [r.value, r.coverage, r.age, r.times, r.second] : [r.value, r.second, r.coverage, r.age, r.times]).filter(Boolean).join(" · ") });
	if (ctx.reading && !source) return done({ ...base, state: "reading", value: "reading…" });
	const s = source?.guests?.[uuid]?.[plate.series];
	const st = s?.state;
	// (final fix wave item 6, Codex 010-03) the second direction (tx, disk read) is sampled on its own: its value carries its OWN
	// provenance whenever its time (to the minute) or its coverage differs from the main direction's, and a valid second value is kept
	// when the main one is absent or empty
	const t = plate.second && source ? source.guests?.[uuid]?.[plate.second] : null, tOk = Boolean(t && t.state === "ok" && t.newest);
	const tName = plate.key === "net" ? "tx" : "read", mName = plate.key === "net" ? "rx" : "write";
	const slotsOf = (x) => x?.slots?.length ?? LAYERS_SLOTS;
	/** The second value with its own time, age and coverage: "tx 120 kB/s (13:41, 19 min old · 29 of 60 min)". */
	const ownWords = () => `${valueWords(plate.key, t.newest.value, row, "second")} (${hhmm(t.newest.at)}, ${ageText(t.newest.at, now)} · ${t.coverage} of ${slotsOf(t)} min)`;
	const mainOk = Boolean(source && s && st === "ok" && s.newest);
	if (!mainOk && tOk) {
		// the main direction absent (not read) or empty, the second valid: kept, with its own provenance; no main trace to draw
		const why = !s || st === "not-read" ? "not read" : emptyWords(row);
		return done({ ...base, state: "ok", value: `${mName} ${why}`, second: ownWords(), secondLast: true, at: t.newest.at, frac: (s?.slots ?? []).map((v) => domainFrac(plate.key, v, row)) });
	}
	if (!source || !s || st === "not-read") return done({ ...base, state: "not-read", value: "not read · try again" });
	// ("empty", or an "ok" series with no sample in the window (coverage 0); keyed on "not ok and not not-read", so any other name of an
	// empty state reads as empty too)
	if (st !== "ok" || !s.newest) return done({ ...base, state: "empty", value: emptyWords(row) });
	const at = s.newest.at, mapAt = mapSample && fin(mapSample.at) && !mapSample.none ? mapSample.at : null;
	let second = null, secondLast = false;
	if (plate.second) {
		// the same minute and the same coverage: the old words, byte for byte (the main's time and coverage then hold for both)
		const same = tOk && hhmm(t.newest.at) === hhmm(at) && t.coverage === s.coverage && slotsOf(t) === slotsOf(s);
		// (R13-7, the converse of 010-03) a second direction with no value is named as the main would be in the same state: absent from the
		// answer or a failed read is "not read", an empty series the empty words (before: "no sample" for both, which hid a failed read)
		second = tOk ? (same ? valueWords(plate.key, t.newest.value, row, "second") : ownWords()) : `${tName} ${!t || t.state === "not-read" ? "not read" : emptyWords(row)}`;
		secondLast = tOk && !same;
	}
	return done({
		...base, state: "ok", value: valueWords(plate.key, s.newest.value, row), second, secondLast,
		coverage: `${s.coverage} of ${slotsOf(s)} min`,
		age: `${hhmm(at)}, ${ageText(at, now)}${ctx.stale ? ` · last read ${hhmm(source.to)}` : ""}`,
		times: mapAt !== null && hhmm(mapAt) !== hhmm(at) ? `plate: ${hhmm(at)} · map: ${hhmm(mapAt)}` : null,
		at, mapAt, frac: (s.slots ?? []).map((v) => domainFrac(plate.key, v, row)),
	});
}

/**
 * The whole Layers view as words and traces.
 * @param {object} o
 * @param {{ a: string, b: string|null } | null} o.pair
 * @param {object|null} o.data  the newest accepted read (ok or failed), or null while the pair's first read is on its way
 * @param {object|null} o.lastGood  the newest good read of this pair
 * @param {(uuid: string) => object|null} o.rowOf  the fleet row of a uuid (null when the fleet model does not hold it)
 * @param {(uuid: string) => string} o.nameOf  the name to show (the row's, else the last name known)
 * @param {(uuid: string) => boolean} o.shared  whether another guest of the fleet carries the same name (then the uuid's start is shown)
 * @param {(uuid: string) => object|null} o.mapSampleOf  the map's vm-stats sample of a uuid
 * @param {boolean} o.fleetOk  the newest fleet read succeeded
 * @param {{ name: string } | null} o.note  a comparison that ended (its guest left the inventory on a good fleet read)
 * @param {boolean} o.pick  a "Compare with…" pick is pending
 * @param {number} o.now
 */
export function plateModel(o) {
	const pair = o.pair ?? null;
	if (!pair) return { open: false, guests: [], plates: [], status: [], failed: false, reading: false };
	const failed = Boolean(o.data && o.data.ok === false), reading = !o.data;
	const source = o.data?.ok ? o.data : o.lastGood ?? null;
	const stale = failed && Boolean(o.lastGood);
	const guests = [[pair.a, "primary"], [pair.b, "comparison"]].filter(([u]) => u).map(([uuid, role]) => {
		const name = o.nameOf(uuid);
		return { uuid, role, name, label: o.shared(uuid) ? `${name} · ${uuid.slice(0, 8)}` : name };
	});
	const plates = PLATES.map((p) => ({ key: p.key, title: p.title, domain: p.domain,
		readings: guests.map((g) => ({ ...readingFor(p, source, g.uuid, o.rowOf(g.uuid), o.mapSampleOf(g.uuid), o.now, { reading, stale }), role: g.role, label: g.label })) }));
	const status = [];
	// (final fix wave item 11: the picker below first; the map, the fleet table and the scene's list still take a pick)
	if (o.pick) status.push("pick a guest to compare with: in the list below, on the map or in the fleet table · Esc cancels");
	if (o.note) status.push(`${o.note.name}: Guest no longer in current inventory`);
	if (!o.fleetOk) status.push(pair.b ? "inventory not read · comparison unverified" : "inventory not read · guest unverified");
	if (failed) status.push(stale ? `not read · try again · last read ${hhmm(o.lastGood.to)}` : "not read · try again");
	else if (reading) status.push("reading…");
	return { open: true, guests, plates, status, failed, reading, lastRead: o.lastGood ? hhmm(o.lastGood.to) : null };
}

/** (fix round 1, M1) The hysteresis band around MIN_PLATE_PX: plates from PLATE_ON_PX, back to the table under PLATE_OFF_PX. */
export const PLATE_ON_PX = 145, PLATE_OFF_PX = 135;
/** (fix round 1, M4) Two guests' uuids are the same guest when they match without regard to case (XO's uuids are lowercase; a value
 *  read from the DOM or typed may not be); a missing uuid never matches. */
export const sameUuid = (a, b) => typeof a === "string" && typeof b === "string" && a !== "" && a.toLowerCase() === b.toLowerCase();

/**
 * Plates or the table (R9-F): the table when the map is not drawn (no rectangles: three.js loading, WebGL failed), when any plate is
 * off the free stage, or when any plate would be narrower than `minPx` CSS px.
 * @param {({ x0: number, x1: number, y0: number, y1: number } | null)[] | null} rects  each plate's projected rectangle (stage px)
 * @param {{ x0: number, y0: number, x1: number, y1: number } | null} free  the stage's free area (under the toolbar)
 * @param {number} minPx  the narrowest face allowed when there is no previous mode (MIN_PLATE_PX)
 * @param {"plates"|"table"|null} prev  the mode on show now: with it, the hysteresis band (PLATE_ON_PX / PLATE_OFF_PX) replaces minPx
 */
export function plateMode(rects, free = null, minPx = MIN_PLATE_PX, prev = null) {
	if (!Array.isArray(rects) || rects.length !== PLATES.length || rects.some((r) => !r)) return "table";
	// (fix round 1, M1) hysteresis around the 140 px rule: coming from the table the plates need PLATE_ON_PX, and once shown they stay
	// down to PLATE_OFF_PX, so a face hovering at 140 px (a zoom, the dock's width) cannot flip the mode every frame
	if (prev === "table") minPx = PLATE_ON_PX; else if (prev === "plates") minPx = PLATE_OFF_PX;
	if (rects.some((r) => r.x1 - r.x0 < minPx)) return "table";
	if (free && rects.some((r) => r.x0 < free.x0 || r.x1 > free.x1 || r.y0 < free.y0 || r.y1 > free.y1)) return "table";
	return "plates";
}

/**
 * Draw one plate's face: a hairline frame, the domain's quarter lines, and one trace per guest (primary solid, comparison dashed),
 * broken at every gap slot; a sample with gaps on both sides is a dot (filled for the primary, hollow for the comparison).
 * @param ctx  a CanvasRenderingContext2D (or any object with its methods: the unit test passes a recorder)
 * @param {number} W  @param {number} H
 * @param {{ key: string, readings: { role: string, frac: (number|null)[]|null }[] }} plate  a plateModel plate
 * @param {{ plate: string, edge: string, grid: string, primary: string, compare: string }} col  CSS colours
 * @returns {{ plate: string, traces: { role: string, dash: number[], segments: number, dots: number, points: number }[] }}
 */
export function paintPlateCanvas(ctx, W, H, plate, col) {
	const pad = Math.round(H * 0.08), x = (i, n) => pad + (i * (W - 2 * pad)) / Math.max(1, n - 1), y = (f) => H - pad - f * (H - 2 * pad);
	ctx.setLineDash([]);
	ctx.fillStyle = col.plate; ctx.fillRect(0, 0, W, H);
	ctx.strokeStyle = col.edge; ctx.lineWidth = 2; ctx.strokeRect(1, 1, W - 2, H - 2);
	ctx.strokeStyle = col.grid; ctx.lineWidth = 1;
	for (const f of [0, 0.25, 0.5, 0.75, 1]) { ctx.beginPath(); ctx.moveTo(pad, y(f)); ctx.lineTo(W - pad, y(f)); ctx.stroke(); }
	const traces = [];
	for (const r of plate.readings) {
		const comp = r.role === "comparison", dash = comp ? COMPARE_DASH : [];
		const rec = { role: r.role, dash: [...dash], segments: 0, dots: 0, points: 0 };
		traces.push(rec);
		const f = Array.isArray(r.frac) ? r.frac : [];
		ctx.strokeStyle = comp ? col.compare : col.primary; ctx.fillStyle = comp ? col.compare : col.primary;
		ctx.lineWidth = comp ? 3 : 3.5; ctx.lineJoin = "round"; ctx.lineCap = "round";
		ctx.setLineDash(dash);
		for (let i = 0; i < f.length; i++) {
			if (f[i] === null || f[i] === undefined) continue;
			let j = i; while (j + 1 < f.length && f[j + 1] !== null && f[j + 1] !== undefined) j++;
			rec.points += j - i + 1;
			if (j === i) { // a lone sample between gaps: a dot, never a line to a neighbour it does not have
				ctx.setLineDash([]); ctx.beginPath(); ctx.arc(x(i, f.length), y(f[i]), 4, 0, Math.PI * 2);
				if (comp) ctx.stroke(); else ctx.fill();
				ctx.setLineDash(dash); rec.dots++;
			} else {
				ctx.beginPath(); ctx.moveTo(x(i, f.length), y(f[i]));
				for (let k = i + 1; k <= j; k++) ctx.lineTo(x(k, f.length), y(f[k]));
				ctx.stroke(); rec.segments++;
			}
			i = j;
		}
		ctx.setLineDash([]);
	}
	return { plate: plate.key, traces };
}

// ---- the compare picker (final fix wave item 11, Codex 010-05) ---------------------------------------------------------------------
/** A uuid's first 8 characters: what tells two guests of the same name apart in the picker. */
const shortUuid = (u) => String(u).slice(0, 8).toLowerCase();
/**
 * The compare picker's options (pure): every guest with a uuid except the primary (by uuid, case aside), sorted by name and then uuid.
 * A guest is offered by its uuid ALONE (the option's key; never matched by name): a name two or more guests share carries
 * "· uuid <first 8>" so the owner can tell them apart, and the guest compared now is marked "comparing now". A guest with no uuid is
 * never offered (Layers reads history by uuid only). The query (case aside, trimmed) matches the name anywhere or the uuid's start.
 * @param {Array<{ uuid: string|null, name: string, running?: boolean }>} rows  the fleet's rows
 * @param {string} primary  the primary guest's uuid
 * @param {string} q  the search field's text
 * @param {string|null} current  the comparison guest's uuid, if any
 * @returns {Array<{ uuid: string, name: string, label: string, sub: string }>}
 */
export function pickOptions(rows, primary, q = "", current = null) {
	const ok = (rows ?? []).filter((r) => r && typeof r.uuid === "string" && /^[0-9a-f-]{36}$/i.test(r.uuid) && !sameUuid(r.uuid, primary));
	const count = new Map();
	for (const r of ok) count.set(r.name, (count.get(r.name) ?? 0) + 1);
	const want = String(q ?? "").trim().toLowerCase();
	return ok.filter((r) => !want || String(r.name ?? "").toLowerCase().includes(want) || r.uuid.toLowerCase().startsWith(want))
		.sort((a, b) => String(a.name).localeCompare(String(b.name), "en-GB") || a.uuid.toLowerCase().localeCompare(b.uuid.toLowerCase()))
		.map((r) => ({ uuid: r.uuid, name: r.name, label: (count.get(r.name) ?? 0) > 1 || !r.name ? `${r.name || "(no name)"} · uuid ${shortUuid(r.uuid)}` : r.name,
			sub: `${r.running === false ? "off" : "running"}${sameUuid(r.uuid, current) ? " · comparing now" : ""}` }));
}

// ---- the DOM ------------------------------------------------------------------------------------------------------------------------
const el = (tag, attrs = {}, ...kids) => {
	const e = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) { if (v === null || v === undefined || v === false) continue; if (k === "text") e.textContent = v; else if (k === "class") e.className = v; else e.setAttribute(k, v === true ? "" : String(v)); }
	for (const c of kids) if (c) e.append(c);
	return e;
};
/** Set an element's text only when it changed (no layout churn every second). */
const setText = (e, t) => { if (e && e.textContent !== t) e.textContent = t; };

/**
 * Build the Layers panel inside the stage once (absolutely placed, so the stage never changes size and the camera never refits):
 * #s3-layers holds the header (title, the abstraction note, the status lines and the buttons), the four plate readings (placed under
 * their plates by scene3d.js each drawn frame) and #s3-layers-table (the fallback). The handlers are the scene's.
 * @param {HTMLElement} stage
 * @param {{ compare: () => void, uncompare: () => void, retry: () => void, close: () => void, pickInput: (q: string) => void,
 *   pickKey: (ev: KeyboardEvent) => void, pickChoose: (uuid: string) => void }} on
 * @returns {HTMLElement} the panel
 */
export function ensurePanel(stage, on) {
	let p = stage.querySelector("#s3-layers");
	if (p) return p;
	const btn = (id, text, title, fn) => { const b = el("button", { type: "button", class: "btn ghost s3-lbtn", id, title, text }); b.addEventListener("click", fn); return b; };
	// The section covers the stage and takes no pointer events itself; its box (docked in the stage's bottom-right corner: the header
	// and the table) and each plate reading take them (scene3d.css).
	p = el("section", { class: "s3-layers", id: "s3-layers", hidden: true, role: "region", "aria-labelledby": "s3-layers-title" },
		el("div", { class: "s3-lbox" }, el("header", { class: "s3-lhead" },
			el("div", { class: "s3-ltop" },
				el("span", { class: "label muted", text: "layers" }),
				el("h3", { class: "s3-ltitle", id: "s3-layers-title", tabindex: "-1" }),
				btn("s3-layers-close", "×", "Close Layers (Y; Esc)", on.close)),
			el("p", { class: "s3-lnote", text: ABSTRACTION_NOTE }),
			el("ul", { class: "s3-lstatus", id: "s3-layers-status" }),
			el("div", { class: "row tight s3-lacts" },
				btn("s3-layers-compare", "Compare with…", "Pick a second guest on the map, in the fleet table or in the list (the selection stays as it is; Esc cancels)", on.compare),
				btn("s3-layers-uncompare", "stop comparing", "Show the primary guest alone", on.uncompare),
				btn("s3-layers-retry", "try again", "Read the plates again now", on.retry)),
			// (final fix wave item 11, Codex 010-05) while a "Compare with…" pick is armed: the guest picker, a search field and the list of
			// guests keyed by uuid (fillPick), so the owner can compare a guest that is covered or far away on the map; the map, the fleet
			// table and the scene's list still take a pick too
			el("div", { class: "s3-lpick", id: "s3-layers-pick", hidden: true },
				el("input", { type: "search", class: "s3-lpick-q", id: "s3-layers-pick-q", role: "combobox", "aria-expanded": "false", "aria-autocomplete": "list",
					"aria-controls": "s3-layers-pick-list", "aria-label": "Find a guest to compare with (name or uuid; arrows choose, Enter compares, Esc cancels)",
					placeholder: "find a guest: name or uuid", autocomplete: "off", spellcheck: "false" }),
				el("ul", { class: "s3-lpick-list", id: "s3-layers-pick-list", role: "listbox", "aria-label": "Guests to compare with" }))),
			el("div", { class: "s3-ltable-wrap" }, el("table", { class: "s3-ltable", id: "s3-layers-table", hidden: true },
				el("caption", { class: "sr-only", text: "Layers as a table: each metric's reading for the primary guest and the comparison guest, with its coverage, time and age." }),
				el("thead", {}, el("tr", {}, el("th", { scope: "col", text: "metric" }), el("th", { scope: "col", class: "g0" }), el("th", { scope: "col", class: "g1" }))),
				el("tbody", {}, ...PLATES.map((pl) => el("tr", { "data-plate": pl.key, tabindex: "0" }, el("th", { scope: "row", text: pl.title }), el("td", { class: "g0" }), el("td", { class: "g1" }))))))),
		el("div", { class: "s3-lplates", id: "s3-layers-plates" }, ...PLATES.map((pl) => el("div", { class: "s3-lp", "data-plate": pl.key, tabindex: "0", role: "group" },
			el("div", { class: "s3-lp-h" }, el("span", { class: "s3-lp-t", text: pl.title }), el("span", { class: "s3-lp-d", text: pl.domain }))))));
	const q = p.querySelector("#s3-layers-pick-q");
	if (on.pickInput) q.addEventListener("input", () => on.pickInput(q.value));
	if (on.pickKey) q.addEventListener("keydown", (ev) => on.pickKey(ev));
	if (on.pickChoose) p.querySelector("#s3-layers-pick-list").addEventListener("click", (ev) => { const o = ev.target?.closest?.("[role=option]"); if (o?.dataset.uuid) on.pickChoose(o.dataset.uuid); });
	stage.append(p);
	return p;
}

/**
 * Fill the compare picker (final fix wave item 11): shown while `opts` is an array (a pick is armed), hidden with null. Each option is
 * one <li role=option> keyed by its uuid (data-uuid), its words set with textContent only; the active one is aria-selected and the
 * search field's aria-activedescendant. The list is rebuilt only when its options or the active one changed (the 1 s clock repaints).
 * @param {HTMLElement} p  the panel
 * @param {Array<{ uuid: string, label: string, sub: string }>|null} opts  pickOptions' result, or null (no pick)
 * @param {number} active  the active option's index
 */
export function fillPick(p, opts, active) {
	const box = p.querySelector("#s3-layers-pick"); if (!box) return;
	const on = Array.isArray(opts);
	if (box.hidden === on) box.hidden = !on;
	p.toggleAttribute("data-pick", on);
	const q = box.querySelector("#s3-layers-pick-q"), ul = box.querySelector("#s3-layers-pick-list");
	// (re-review N7) the combobox says whether its list is on show: expanded exactly while the picker shows (a pick is armed)
	if (q.getAttribute("aria-expanded") !== String(on)) q.setAttribute("aria-expanded", String(on));
	if (!on) { if (q.value) q.value = ""; return; }
	const sig = JSON.stringify([opts.map((o) => [o.uuid, o.label, o.sub]), active]);
	if (ul.dataset.sig !== sig) {
		ul.dataset.sig = sig;
		ul.replaceChildren(...(opts.length ? opts.map((o, i) => el("li", { role: "option", id: `s3-lpick-o${i}`, class: "s3-lpick-o", "data-uuid": o.uuid, "aria-selected": String(i === active), title: `${o.label} (uuid ${o.uuid})` },
			el("span", { class: "n", text: o.label }), el("span", { class: "s", text: o.sub })))
			: [el("li", { class: "s3-lpick-none", role: "presentation", text: "no guest matches" })]));
		ul.querySelector(`#s3-lpick-o${active}`)?.scrollIntoView?.({ block: "nearest" });
	}
	const ad = opts.length ? `s3-lpick-o${active}` : "";
	if ((q.getAttribute("aria-activedescendant") ?? "") !== ad) { if (ad) q.setAttribute("aria-activedescendant", ad); else q.removeAttribute("aria-activedescendant"); }
}

/** One reading's DOM: its parts as spans (textContent only), with the data the dev test reads (uuid, role, state, times). */
function fillReading(box, r) {
	box.dataset.uuid = r.uuid; box.dataset.role = r.role; box.dataset.state = r.state;
	box.dataset.at = r.at === null ? "" : String(r.at); box.dataset.mapAt = r.mapAt === null ? "" : String(r.mapAt);
	box.dataset.reading = r.text;
	// (final fix wave item 6) the spans in the text's order: a second value with its own provenance after the main's coverage and age
	const parts = r.secondLast ? [["who", r.label], ["v", r.value], ["cov", r.coverage], ["age", r.age], ["times", r.times], ["v2", r.second]]
		: [["who", r.label], ["v", r.value], ["v2", r.second], ["cov", r.coverage], ["age", r.age], ["times", r.times]];
	if (box.childElementCount !== parts.length || [...box.children].some((c, i) => c.className !== parts[i][0])) box.replaceChildren(...parts.map(([c]) => el("span", { class: c })));
	parts.forEach(([, t], i) => { const s = box.children[i]; setText(s, t ?? ""); s.hidden = !t; });
	box.classList.toggle("cmp", r.role === "comparison");
}

/**
 * Fill the panel from a plateModel and show the plates' readings or the table (`mode`).
 * @param {HTMLElement} p  the panel (ensurePanel)
 * @param {object} m  plateModel's result
 * @param {"plates"|"table"} mode
 */
export function fillPanel(p, m, mode) {
	p.hidden = !m.open;
	if (!m.open) return;
	p.dataset.mode = mode;
	const who = m.guests.map((g) => g.label);
	setText(p.querySelector("#s3-layers-title"), who.length > 1 ? `${who[0]} compared with ${who[1]}` : who[0] ?? "");
	const ul = p.querySelector("#s3-layers-status");
	const sig = JSON.stringify(m.status);
	if (ul.dataset.sig !== sig) { ul.dataset.sig = sig; ul.replaceChildren(...m.status.map((t) => el("li", { text: t, class: /unverified|not read|no longer/.test(t) ? "warn" : null }))); }
	const pick = m.status.some((t) => t.startsWith("pick a guest"));
	const cb = p.querySelector("#s3-layers-compare");
	setText(cb, pick ? "cancel pick" : "Compare with…"); cb.setAttribute("aria-pressed", String(pick));
	p.querySelector("#s3-layers-uncompare").hidden = m.guests.length < 2;
	p.querySelector("#s3-layers-retry").hidden = !m.failed;
	// The plates' readings (each plate a keyboard target whose accessible name holds every word) and the table (the same readings).
	const plates = p.querySelector("#s3-layers-plates"), table = p.querySelector("#s3-layers-table");
	plates.hidden = mode !== "plates"; table.hidden = mode !== "table";
	for (const pl of m.plates) {
		const box = plates.querySelector(`.s3-lp[data-plate="${pl.key}"]`);
		const rows = [...box.querySelectorAll(".s3-lr")];
		while (rows.length > pl.readings.length) rows.pop().remove();
		while (rows.length < pl.readings.length) { const r = el("div", { class: "s3-lr" }); box.append(r); rows.push(r); }
		pl.readings.forEach((r, i) => fillReading(rows[i], r));
		const aria = `${pl.title}, ${pl.domain}: ${pl.readings.map((r) => `${r.label} (${r.role}) ${r.text}`).join("; ")}`;
		if (box.getAttribute("aria-label") !== aria) box.setAttribute("aria-label", aria);
		const tr = table.querySelector(`tr[data-plate="${pl.key}"]`);
		const tds = [tr.querySelector("td.g0"), tr.querySelector("td.g1")];
		tds.forEach((td, i) => {
			const r = pl.readings[i];
			td.hidden = false;
			if (!r) { td.replaceChildren(); td.textContent = m.guests.length > 1 ? "" : "—"; return; }
			let box2 = td.querySelector(".s3-lr");
			if (!box2) { td.replaceChildren(); box2 = el("div", { class: "s3-lr" }); td.append(box2); }
			fillReading(box2, r);
		});
		if (tr.getAttribute("aria-label") !== aria) tr.setAttribute("aria-label", aria);
	}
	const ths = [table.querySelector("th.g0"), table.querySelector("th.g1")];
	ths.forEach((th, i) => setText(th, m.guests[i] ? `${m.guests[i].label} (${m.guests[i].role})` : "no comparison"));
}
