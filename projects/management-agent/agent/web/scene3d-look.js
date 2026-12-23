// scene3d-look.js: the map's LOOK RULES (Atlas phase 3 Task 2), pure: no THREE, no DOM, no timer, no storage at import, so
// web-dev/scene3d-p3-units-test.mjs checks them in Node. scene3d.js composes each guest's block from them and scene3d-gfx.js draws
// what they decide; later phase 3 tasks (focus modes, Layers) consume blockState, labelLines, METRICS and metricValue.
//
// What it decides (design section 14 P3-1 and section 15 R9-D, binding):
//   - Every property of a block is its OWN channel, and the channels combine:
//       measured zero  an empty inner fill, plus "0" with its unit
//       missing        a hatched full-height column (patterned interior), plus "no sample"
//       halted now     a dashed wire ghost, plus "halted"
//       fault          its own glyph, plus the issue word (coral shell and edges for a fault, amber words for attention)
//       selection      a separate mint ring (scene3d-gfx.js; not decided here)
//     so missing + fault and halted + fault keep both flags.
//   - The fill is the chosen metric on a FIXED domain (global constraints): CPU 0-100 % of the guest's own vCPUs; memory 0-100 % of
//     its allocation (MiB and no fill when the allocation is unknown); net rx 0-125 MB/s and disk write 0-500 MB/s on log scales.
//     A figure the sample does not carry is "no sample", never 0; a measured 0 is 0.
//   - Ages: a sample older than 3 minutes says so in words ("4 min old", whole minutes rounded down), on line 2 of its label.
//   - A label never drops its state word or its age (R9-D "label space"): colliding labels fold into a counted group (placeLabels).
//
// Units: vm-stats reports MiB/s (scene3d-layout.js statsSample keeps them as is); the domains are in MB/s (decimal), so rates are
// converted once here (1 MiB = 1.048576 MB).

/** The metrics the toolbar's chooser offers, in its order. */
export const METRICS = ["cpu", "mem", "netrx", "diskw"];
/** (final fix wave item 13, Codex 010 §4) A measured network rate is the guest's vm-stats figure over ALL its interfaces: wherever one is
 *  shown it says so (never one NIC's or one network's traffic, on a pulled multi-NIC lane above all). */
export const RATE_SCOPE = "guest total across all NICs";
/** Each metric's words: `name` for the chooser and the summary, `short` for line 2 of a label, `domain` for the summary and the
 *  chooser's title (the fixed domain, never auto-scaled). */
export const METRIC_WORDS = {
	cpu: { name: "CPU", short: "cpu", domain: "0-100 % of each guest's own vCPUs" },
	mem: { name: "memory", short: "mem", domain: "0-100 % of each guest's allocation (MiB only, no fill, when the allocation is unknown)" },
	netrx: { name: "net rx", short: "rx", domain: "0-125 MB/s, log scale" },
	diskw: { name: "disk write", short: "disk w", domain: "0-500 MB/s, log scale" },
};
/** Past this age (ms) a sample's age is said in words (the console's ruling T-fresh; the same 3 minutes as the flows'). */
export const AGE_WORDS_MS = 180_000;
const MIB_TO_MB = 1.048576;
/** The log domains: top of the scale in MB/s, and the knee of log1p (rates well under it read nearly linear, well over it log). */
const LOG = { netrx: { max: 125, knee: 0.1 }, diskw: { max: 500, knee: 0.1 } };

/**
 * The issue markers, highest priority first: [issue key, glyph, word, level, why]. A block shows one (its row's first match), its
 * label line 2 says the glyph and word, and the level picks the colour role: "fault" coral (shell and edges), "attention" amber
 * (words only), "muted" for a stale inventory. "service down" is the word for a watched unit that is not active (design §14 P3-1).
 */
export const MARKS = [
	["unreachable", "✕", "unreachable", "fault", "the last inventory could not reach or read the VM"],
	["watched", "▼", "service down", "fault", "a watched unit (remediation.json) is not active"],
	["security", "◆", "security", "attention", "security updates are waiting"],
	["reboot", "○", "reboot", "attention", "a reboot is needed (update or kernel behind)"],
	["failed", "■", "failed", "attention", "the monthly patch run failed, or a unit has failed"],
	["stale", "◦", "stale", "muted", "the inventory is older than 7 h"],
];
const MARK = Object.fromEntries(MARKS.map(([k, glyph, word, level, why]) => [k, { key: k, glyph, word, level, why }]));

/** The one issue a guest's block shows (model.js row), or null. Same order as MARKS. */
export function issueOf(r) {
	const i = r?.issues ?? [];
	if (i.includes("unreachable")) return "unreachable";
	if (i.includes("watched")) return "watched";
	if (i.includes("security")) return "security";
	if (i.includes("reboot") || i.includes("kernel")) return "reboot";
	if (r?.monthly?.result === "failed" || r?.failedUnits?.length) return "failed";
	if (i.includes("stale")) return "stale";
	return null;
}

/** (015-01) A broker's skip reason, cut to its short form: the detail after a colon or in brackets goes. */
const shortWhy = (why) => String(why ?? "skipped").split(/:| \(/)[0];
/**
 * (015-01) Why nothing current is known of a guest's faults, or null when its own inventory entry is a real answer (a read that worked, or one
 * that failed on this guest, which is itself a fault): the whole inventory was not read, it holds no entry for the guest, or the broker
 * skipped the guest (halted, being patched, not collected yet; a sandbox by design). No issue then does not mean no fault.
 * @returns {{ short: string, words: string, design: boolean } | null}  short: for a figure's place ("skipped"); words: the whole statement
 */
export function unchecked(r) {
	if (r?.unread) return { short: r.unread, words: "faults unknown", design: false };
	if (r?.sandbox && (!r.inv || r.inv.status === "skipped")) return { short: "not inventoried", words: "not inventoried (sandbox)", design: true };
	if (!r?.inv) return { short: "not collected", words: "faults unknown (not collected)", design: false };
	return r.inv.status === "skipped" ? { short: "skipped", words: `faults unknown (${shortWhy(r.inv.skipped_why)})`, design: false } : null;
}
/** (015-01) A read that worked can still lack a part (the broker's null; a read cut short): the parts not read, by name. A part the guest's
 *  system never gives is not one of them: pacman and Windows Update carry no security count, Windows no kernel answer. */
export function unreadParts(r) {
	const e = r?.inv, m = e?.patch?.manager;
	if (!e || unchecked(r) || (e.status !== "ok" && e.status !== "incomplete")) return [];
	return [e.patch?.security === null && m !== "pacman" && m !== "windows-update" ? "security" : "", e.patch?.reboot_needed === null ? "reboot" : "",
		e.os?.kernel_current === null && e.kind !== "windows" ? "kernel" : "", r.watchedUnread?.length ? "watched units" : "", e.status === "incomplete" && !e.units?.failed?.length ? "failed units" : ""].filter(Boolean);
}
/** What is not known of a guest's faults, in words ("faults unknown (not running)", "security, reboot not read"), or null: all is known. */
export function lackWords(r) {
	const parts = unreadParts(r);
	return unchecked(r)?.words ?? (parts.length ? `${parts.join(", ")} not read` : null);
}
/** Every fault part a row holds, not only the shown issue's; the parts that can change apart carry their unit or month. A stale mark counts
 *  only for the guest's own entry (the last good copy under a failed read is always old). */
function issueParts(r) {
	const i = r.issues ?? [], e = r.inv;
	return [...["unreachable", "security", "reboot", "kernel"].filter((k) => i.includes(k)), ...(r.watchedDown ?? []).map((u) => `watched:${u.unit}`),
		...(r.monthly?.result === "failed" ? [`monthly:${r.monthly.month ?? ""}`] : []), ...(r.failedUnits ?? []).map((u) => `unit:${u}`),
		...(i.includes("stale") && (e?.status === "ok" || e?.status === "incomplete") ? ["stale"] : [])];
}
const partIssue = (p) => { const k = p.split(":")[0]; return k === "kernel" ? "reboot" : k === "monthly" || k === "unit" ? "failed" : k; };
/** Does the guest's own NEW entry show that this part is well? Only a current read that worked, holding that part: a null, a missing unit or
 *  the last good figures (last_ok) show nothing. */
function partWell(p, r) {
	const e = r.inv, at = p.indexOf(":"), what = p.slice(at + 1);
	if (!e || e.stale || (e.status !== "ok" && e.status !== "incomplete")) return false;
	switch (at < 0 ? p : p.slice(0, at)) {
		case "watched": return e.units?.watched?.some((u) => u.unit === what && u.active === "active") ?? false;
		case "security": return e.patch?.security === 0;
		case "reboot": return e.patch?.reboot_needed === false && e.windows?.reboot_pending !== true;
		case "kernel": return e.os?.kernel_current === true;
		case "monthly": { const m = e.patch?.monthly; return ["ok", "retried_ok"].includes(m?.result) && String(m.month ?? "") >= what; } // (that month's run, or a later one)
		case "unit": return e.status === "ok" && Array.isArray(e.units?.failed) && !e.units.failed.includes(what); // (a read cut short may not have got to it)
		default: return true; // unreachable, stale: the read itself is the evidence
	}
}
/** Has the owner taken this unit off the watch list? The list is the broker's own, so a read that lacks the unit says so. */
const unwatched = (p, r) => p.startsWith("watched:") && (r.inv.status === "ok" || r.inv.status === "incomplete") && Array.isArray(r.inv.units?.watched) && !r.inv.units.watched.some((u) => `watched:${u.unit}` === p);
/**
 * (015-01) One guest's step in the change feed, decided by fault PARTS: what is known after its new row, and what to announce.
 *   - no answer about this guest (unchecked): everything known is kept, silently
 *   - a part that was not known is a new fault: its issue is announced. Never silent; a repeated line is the lesser error
 *   - a known part leaves only on its own evidence (partWell), or with its unit's place on the watch list (unwatched: silently)
 *   - "cleared" when evidence took the last known part
 *   - the issue last shown is over but a lesser known one is still there: that one is named, which says that the graver is over
 * @param known  { shown, parts } from the last step; undefined: nothing known yet (the first row is a baseline and announces nothing)
 * @returns {{ known: object|undefined, say: string[] }}  say: issue keys, gravest first, or ["cleared"], or none
 */
export function issueStep(known, r) {
	const now = issueParts(r), shown = issueOf(r);
	if (!known) return { known: r.unread ? undefined : { shown, parts: now }, say: [] };
	if (unchecked(r)) return { known, say: [] };
	const gone = known.parts.filter((p) => !now.includes(p)), well = gone.filter((p) => partWell(p, r)), left = gone.filter((p) => !well.includes(p) && !unwatched(p, r));
	const parts = [...now, ...left], fresh = new Set(now.filter((p) => !known.parts.includes(p)).map(partIssue));
	if (shown !== "stale") fresh.delete("stale"); // (old figures are said only when nothing worse is: that is no fault of the guest)
	if (known.shown && shown && well.some((p) => partIssue(p) === known.shown) && !parts.some((p) => partIssue(p) === known.shown)) fresh.add(shown);
	const say = MARKS.map(([k]) => k).filter((k) => fresh.has(k));
	return { known: { shown, parts }, say: say.length ? say : well.length && !parts.length ? ["cleared"] : [] };
}

/** A finite, non-negative number, else null ("no sample"). */
const fig = (x) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
const clamp01 = (x) => Math.max(0, Math.min(1, x));
/** A rate (MB/s) on its log domain: 0 → 0, max → 1, monotonic. */
const logFrac = (v, { max, knee }) => clamp01(Math.log1p(v / knee) / Math.log1p(max / knee));

/**
 * A metric's reading for one guest on its fixed domain.
 * @param metric  one of METRICS
 * @param row     the fleet row (model.js): vcpus, memGib
 * @param sample  the scene's sample (scene3d-layout.js statsSample: cpu = the sum over vCPUs in %, rx / diskw in MiB/s, free MiB;
 *                optionally memUsed MiB), or null
 * @returns { value, unit, frac }: value in the unit (null = no sample), frac 0..1 on the domain or null (no sample, or memory with
 *          no allocation: a number with no scale)
 */
export function metricValue(metric, row, sample) {
	const s = sample && !sample.none ? sample : null;
	if (metric === "mem") {
		const alloc = typeof row?.memGib === "number" && row.memGib > 0 ? row.memGib * 1024 : null;
		// Used MiB: a sample's own used figure, else the allocation less the free figure. vm-stats carries free MiB only, so with no
		// allocation the used figure is unknown (never free MiB presented as used).
		const used = fig(s?.memUsed) ?? (alloc !== null && fig(s?.free) !== null ? Math.max(0, alloc - s.free) : null);
		return { value: used, unit: "MiB", frac: used !== null && alloc !== null ? clamp01(used / alloc) : null };
	}
	if (metric === "netrx" || metric === "diskw") {
		const mib = fig(metric === "netrx" ? s?.rx : s?.diskw);
		const v = mib === null ? null : mib * MIB_TO_MB;
		return { value: v, unit: "MB/s", frac: v === null ? null : logFrac(v, LOG[metric]) };
	}
	// CPU (the default): the broker's figure is summed over the guest's vCPUs; the domain is each guest's own vCPUs, so the reading
	// is that sum over the vCPU count. With no vCPU count it cannot be placed on the domain: no value.
	const c = fig(s?.cpu), n = typeof row?.vcpus === "number" && row.vcpus > 0 ? row.vcpus : null;
	const v = c !== null && n !== null ? c / n : null;
	return { value: v, unit: "%", frac: v === null ? null : clamp01(v / 100) };
}

/** A sample's age in words once it is past 3 minutes ("4 min old"), else null; none for no sample or an empty answer. */
export function ageWords(sample, now) {
	if (!sample || sample.none || typeof sample.at !== "number") return null;
	const age = now - sample.at;
	return age > AGE_WORDS_MS ? `${Math.floor(age / 60_000)} min old` : null;
}

/**
 * A guest's block state, every channel apart (R9-D).
 * @param row     the fleet row (model.js): power, issues, vcpus, memGib …
 * @param sample  its cached vm-stats sample (statsSample) or null
 * @param now     the time to age the sample against (ms; the caller's clock, so the mock's shifted clock works)
 * @param metric  the chosen metric (optional, CPU by default: Tasks 5 and 7 call it with three arguments)
 * @param opts    { limitMs, notRead }: past limitMs the sample is no longer drawn (missing), though its age is still said; notRead:
 *                the guest's vm-stats read is failing now (final fix wave item 3, final review I3)
 * @returns { fill, missing, notRead, halted, fault, ageWords, value, unit, unscaled, metric }
 *   fill      0..1 on the metric's domain, or null (no fill: missing, halted, or a value with no scale)
 *   missing   no figure for the metric (the hatch and "no sample"); never set for a halted guest (halted wins the fill)
 *   notRead   missing BECAUSE the read is failing (opts.notRead): the same hatch, the words "not read" instead of "no sample" (a failed
 *             read shows as "not read", never as empty: the global honesty constraint). A guest whose sample is still in force keeps
 *             its figure while reads fail (missing false, so notRead false)
 *   halted    powered off now (the dashed ghost and "halted")
 *   fault     { key, glyph, word, level } of its one issue, or null
 *   ageWords  "N min old" past 3 minutes (kept for a halted guest whose last sample exists), else null
 *   unscaled  a value with no domain (memory with no allocation): no fill, not missing
 */
export function blockState(row, sample, now, metric = "cpu", opts = {}) {
	const m = METRICS.includes(metric) ? metric : "cpu";
	const halted = row?.power === "Halted";
	const issue = issueOf(row);
	// (R14-5, 015-01) its faults are not, or not all, known: said in words wherever the guest is read or announced; muted (one guest is not in
	// trouble for it: the stage's own statement carries the attention), and never at the fault level, so it is not counted as urgent
	const lack = issue || !row ? null : lackWords(row);
	const fault = issue ? { key: issue, glyph: MARK[issue].glyph, word: MARK[issue].word, level: MARK[issue].level } : lack ? { key: "unread", glyph: "?", word: lack, level: "muted" } : null;
	const age = ageWords(sample, now);
	const base = { fill: null, missing: false, notRead: false, halted, fault, ageWords: age, value: null, unit: metricValue(m, row, null).unit, unscaled: false, metric: m };
	if (halted) return base;
	const tooOld = sample && typeof opts.limitMs === "number" && now - sample.at > opts.limitMs;
	const mv = metricValue(m, row, tooOld ? null : sample);
	return { ...base, fill: mv.frac, missing: mv.value === null, notRead: mv.value === null && opts.notRead === true, value: mv.value, unit: mv.unit, unscaled: mv.value !== null && mv.frac === null };
}

/** A metric value in words with its unit: "0 %", "4.2 %", "61 %", "3072 MiB", "0 MB/s", "0.42 MB/s", "12 MB/s". */
export function fmtValue(metric, value) {
	if (typeof value !== "number") return "no sample";
	if (metric === "mem") return `${Math.round(value)} MiB`;
	const n = value === 0 ? "0" : value < 1 && metric !== "cpu" ? value.toFixed(2) : value < 10 ? value.toFixed(1) : String(Math.round(value));
	return `${n} ${metric === "cpu" ? "%" : "MB/s"}`;
}

/**
 * Line 2 of a guest's label as its parts, in order: the metric reading (or "halted"), the age, the fault. Each part is
 * { kind: "metric" | "halted" | "age" | "fault", text } (scene3d.js renders each part in its own span, text only). `quiet`: said in the
 * label's accessible name and in an open fold list, not drawn on the map (015-02: the same words on every label during a failed read made
 * them longer, which folded other guests away and closed an open list).
 */
export function labelParts(row, state, metric = state?.metric ?? "cpu") {
	const w = METRIC_WORDS[metric] ?? METRIC_WORDS.cpu, out = [];
	if (state?.halted) out.push({ kind: "halted", text: "◌ halted" });
	else if (state?.missing) out.push({ kind: "metric", text: `${w.short} ${state.notRead ? "not read" : "no sample"}` }); // (final fix wave item 3)
	else {
		let t = `${w.short} ${fmtValue(metric, state?.value)}`;
		// Memory with its allocation known: the share too ("mem 3072 MiB · 75 %").
		if (metric === "mem" && typeof state?.fill === "number") t += ` · ${Math.round(state.fill * 100)} %`;
		out.push({ kind: "metric", text: t });
	}
	if (state?.ageWords) out.push({ kind: "age", text: state.ageWords });
	if (state?.fault) out.push({ kind: "fault", text: `${state.fault.glyph} ${state.fault.word}`, ...(state.fault.key === "unread" ? { quiet: true } : {}) });
	return out;
}
/** A guest's two label lines: [its name, the metric reading or "halted", the age and the fault, joined by " · "]. */
export function labelLines(row, state, metric = state?.metric ?? "cpu") {
	return [String(row?.name ?? ""), labelParts(row, state, metric).filter((p) => !p.quiet).map((p) => p.text).join(" · ")];
}

// ---- Atlas phase 3 Task 4 (design §14 P3-3): presets, the motion easing, the tooltip's and the list's words --------------------------

/** The camera presets in the toolbar's order (scene3d-gfx.js setPreset poses): Front, Angle (the framed default, home) and Top. */
export const PRESETS = ["front", "angle", "top"];
/** Key P's next preset: Front -> Angle -> Top -> Front. With no preset in force (the owner orbited, panned or zoomed away) it starts at
 *  Front. */
export function nextPreset(name) {
	const i = PRESETS.indexOf(name);
	return i < 0 ? PRESETS[0] : PRESETS[(i + 1) % PRESETS.length];
}
/**
 * The console's motion easing, cubic-bezier(.2, 0, 0, 1) (atlas.css --motion-ease), as a function of time 0..1 (clamped): the x of the
 * curve is solved for t by bisection (monotonic in s, so it always converges), then its y is the eased value. The camera's 620 ms preset
 * tween and the 750 ms selection ring follow it, so the scene moves as the rest of the console does: a quick start and a long settle.
 */
export function motionEase(t) {
	if (!(t > 0)) return 0;
	if (t >= 1) return 1;
	const X1 = 0.2, Y1 = 0, X2 = 0, Y2 = 1;
	const bez = (s, a, b) => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
	let lo = 0, hi = 1;
	for (let i = 0; i < 40; i++) { const s = (lo + hi) / 2; if (bez(s, X1, X2) < t) lo = s; else hi = s; }
	return bez((lo + hi) / 2, Y1, Y2);
}
/** Any sample's age in words: "40 s old" under a minute, then whole minutes ("4 min old"); null with no sample or an empty answer (it
 *  carries no figure to date). The labels say an age only past 3 minutes (ageWords); the tooltip and the list always date a reading. */
export function sampleAge(sample, now) {
	if (!sample || sample.none || typeof sample.at !== "number") return null;
	const s = Math.max(0, Math.floor((now - sample.at) / 1000));
	return s < 60 ? `${s} s old` : `${Math.floor(s / 60)} min old`;
}
/**
 * The hover tooltip's words for a guest (design §14 P3-3: name, power, the metric with its age, issue), each a plain string that
 * scene3d.js renders with textContent in its own span.
 *   name    the guest's name
 *   power   its power word in lower case ("running", "halted", "paused", "suspended")
 *   metric  the chosen metric's reading and the sample's age ("cpu 12 % · 40 s old"); "cpu no sample" (an empty answer, or no read
 *           yet); "cpu no sample · last sample 15 min old" past the drawing limit; "no reading while halted"
 *   issue   the block's issue glyph and word ("▼ service down"), or "no issue"
 *   level   the issue's level (fault, attention, muted) or null: its text tone
 * @param row the fleet row; state its blockState; sample its cached vm-stats sample or null; now the clock (ms); metric one of METRICS
 */
export function tipParts(row, state, sample, now, metric = state?.metric ?? "cpu") {
	const w = METRIC_WORDS[metric] ?? METRIC_WORDS.cpu;
	const power = String(row?.power ?? "unknown").toLowerCase();
	const age = sampleAge(sample, now);
	let reading;
	if (state?.halted) reading = "no reading while halted";
	else if (state?.missing) reading = `${w.short} ${state.notRead ? "not read" : "no sample"}${age ? ` · last sample ${age}` : ""}`; // (final fix wave item 3)
	else {
		reading = `${w.short} ${fmtValue(metric, state?.value)}`;
		if (metric === "netrx") reading += ` (${RATE_SCOPE})`; // (final fix wave item 13: the tooltip and the list's reading)
		if (metric === "mem" && typeof state?.fill === "number") reading += ` · ${Math.round(state.fill * 100)} %`;
		if (age) reading += ` · ${age}`;
	}
	const f = state?.fault ?? null;
	return { name: String(row?.name ?? ""), power, metric: reading, issue: f ? `${f.glyph} ${f.word}` : "no issue", level: f?.level ?? null };
}
/** The list's entry for a guest (the map's text equivalent): its uuid (the row's identity: a name is never identity) and the tooltip's
 *  words as the columns name, power, reading (the metric and its age) and issue. */
export function listEntry(row, state, sample, now, metric = state?.metric ?? "cpu") {
	const t = tipParts(row, state, sample, now, metric);
	return { uuid: typeof row?.uuid === "string" ? row.uuid : null, name: t.name, power: t.power, reading: t.metric, issue: t.issue, level: t.level };
}
/**
 * Is a list entry the selected guest? (Task 4 fix round 1, review M4: a name is never identity.) By uuid when the selection has one; a
 * name-only selection marks an entry only when exactly ONE entry carries that name (as scene3d.js selKey and model.js resolveName do), so
 * two guests of one name are never both, nor either, marked by a name.
 * @param sel the workspace selection ({ uuid, name } or null); entry one list entry; entries all of them
 */
export function listSelected(sel, entry, entries) {
	if (!sel || !entry) return false;
	if (sel.uuid) return entry.uuid === sel.uuid;
	return Boolean(sel.name) && entry.name === sel.name && entries.filter((e) => e.name === sel.name).length === 1;
}
/** What choosing a list row selects: its guest by uuid; a row with no uuid by its name only when no other entry shares that name; else
 *  null (nothing: choosing it must never select another guest of the same name). */
export function rowSelection(entry, entries) {
	if (!entry?.name) return null;
	if (entry.uuid) return { uuid: entry.uuid, name: entry.name };
	return entries.filter((e) => e.name === entry.name).length === 1 ? { uuid: null, name: entry.name } : null;
}
/** The list's filter: case-insensitive; every word of the query must appear in one of the entry's columns (name, power, reading,
 *  issue), so "web halted" finds a halted web guest and "service down" a guest whose service is down. An empty query keeps all. */
export function listFilter(entries, query) {
	const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return entries.slice();
	return entries.filter((e) => { const hay = [e.name, e.power, e.reading, e.issue].join("\u0001").toLowerCase(); return words.every((w) => hay.includes(w)); });
}

/**
 * The text alternative's sentence about the blocks: the metric and its domain, the lowest and highest readings, then every state by
 * name (no sample, halted, faults with glyph and word, samples past 3 minutes). Long lists are cut at 12 names with "and N more".
 * @param entries [{ name, row, state }]
 */
export function blockSummary(entries, metric) {
	const w = METRIC_WORDS[metric] ?? METRIC_WORDS.cpu;
	const list = (xs) => (xs.length > 12 ? `${xs.slice(0, 12).join(", ")} and ${xs.length - 12} more` : xs.join(", "));
	const measured = entries.filter((e) => !e.state.halted && !e.state.missing && typeof e.state.value === "number");
	const parts = [];
	if (measured.length) {
		const lo = measured.reduce((a, b) => (b.state.value < a.state.value ? b : a)), hi = measured.reduce((a, b) => (b.state.value > a.state.value ? b : a));
		parts.push(`${measured.length} measured (lowest ${lo.name} ${fmtValue(metric, lo.state.value)}, highest ${hi.name} ${fmtValue(metric, hi.state.value)})`);
	} else parts.push("none measured");
	// (final fix wave item 3) a failed read is named apart: "not read", never "no sample"
	const notRead = entries.filter((e) => e.state.missing && e.state.notRead).map((e) => e.name);
	const missing = entries.filter((e) => e.state.missing && !e.state.notRead).map((e) => e.name);
	if (notRead.length) parts.push(`not read: ${list(notRead)}`);
	if (missing.length) parts.push(`no sample: ${list(missing)}`);
	const halted = entries.filter((e) => e.state.halted).map((e) => e.name);
	if (halted.length) parts.push(`halted: ${list(halted)}`);
	const faults = entries.filter((e) => e.state.fault && e.state.fault.level !== "muted").map((e) => `${e.name} ${e.state.fault.glyph} ${e.state.fault.word}`);
	if (faults.length) parts.push(`issues: ${list(faults)}`);
	const aged = entries.filter((e) => e.state.ageWords).map((e) => `${e.name} ${e.state.ageWords}`);
	if (aged.length) parts.push(`samples over 3 min old: ${list(aged)}`);
	return `Blocks show ${w.name} (${w.domain}${metric === "netrx" ? `; ${RATE_SCOPE}` : ""}): ${parts.join("; ")}.`; // (item 13)
}

/**
 * The label column's collision rule (R9-D: a label never drops its state words; collisions fold into a counted, keyboard-reachable
 * group). Labels are placed in priority order (lower prio first; then input order). Each tries its own place, then its `alts` (offsets
 * { dx, dy }: a guest's label a little above or below its block's middle, still to its right): the first slot clear of placed labels
 * AND of other guests' blocks (`obstacles`, keyed by the owning label's key) wins, else the first slot clear of labels (a label may lie
 * over a neighbour's block or tray: Task 2 fix round 1, review Important 1). Only a label that collides with a placed LABEL in every
 * slot is not shown; a folding label (a guest's) then joins the group of the placed guest label it hit first, else of the nearest
 * placed guest label within 160 px, else a group of its own (keyed by its own key, shown at its place).
 * Always shown, whatever they overlap: a special label (hovered, focused, the open card's) and a pinned one (`pin`: an urgent guest's,
 * a fault; R9-C: urgent markers and their labels are exempt from label collisions). They still take their best free slot.
 * @param items     [{ key, x0, y0, x1, y1, prio, fold, special, pin, alts? }] screen rectangles (only the labels that want to show)
 * @param obstacles [{ key, x0, y0, x1, y1, hard? }] the blocks' screen rectangles (avoided where a slot allows, never a reason to fold),
 *                  except a `hard` one (Atlas phase 3 Task 3: the block under the pointer), which no other label may cover: a label
 *                  that can only lie over it folds for as long as the pointer stays (a label moving under the pointer would end the
 *                  hover that moved it)
 * @param bounds    { x0, y0, x1, y1 } or null: an alternative slot must lie wholly inside it (the stage under its toolbar); a label's
 *                  own place is always a candidate
 * @returns { shown: Set<key>, groups: Map<host key, key[]>, offset: Map<key, { dx, dy }>, placed: rect[] } (a group keyed by a hidden
 *          label's own key is a standalone group; `placed` are the shown labels' final rectangles)
 */
export function placeLabels(items, obstacles = [], bounds = null) {
	const hit = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
	const order = items.map((it, i) => [it, i]).sort((a, b) => (a[0].special ? -1 : 0) - (b[0].special ? -1 : 0) || (a[0].prio ?? 9) - (b[0].prio ?? 9) || a[1] - b[1]).map(([it]) => it);
	const placed = [], shown = new Set(), groups = new Map(), folded = [], offset = new Map();
	const noLabel = (r) => !placed.some((q) => hit(r, q));
	const noBlock = (r) => !obstacles.some((o) => o.key !== r.key && hit(r, o));
	// (Atlas phase 3 Task 3) a HARD obstacle (the block under the pointer) is never covered by another label, not even as a fallback
	const noHard = (r) => !obstacles.some((o) => o.hard && o.key !== r.key && hit(r, o));
	for (const it of order) {
		const inside = (r) => !bounds || (r.x0 >= bounds.x0 && r.x1 <= bounds.x1 && r.y0 >= bounds.y0 && r.y1 <= bounds.y1);
		const slots = [it, ...(it.alts ?? []).map((a) => ({ ...it, x0: it.x0 + a.dx, x1: it.x1 + a.dx, y0: it.y0 + a.dy, y1: it.y1 + a.dy, a })).filter(inside)];
		let slot = slots.find((r) => noLabel(r) && noBlock(r)) ?? slots.find((r) => noLabel(r) && noHard(r)) ?? null;
		// (Atlas phase 3 Task 7 fix round 1, I4; R9-C) an URGENT (pinned) label with no free slot is never left under a hard obstacle
		// (a panel such as the Layers box): it escapes to the nearest side of each hard obstacle it would sit under (left, above,
		// below, right; inside the bounds), clear of other labels if it can be, with the offset (so a leader joins it to its block)
		if (!slot && it.pin) {
			const esc = [];
			for (const o of obstacles) {
				if (!o.hard || o.key === it.key || !hit(it, o)) continue;
				// (final fix wave item 1) and beside the obstacle a label height or two up or down: another hard obstacle (the focus row,
				// which now shows while Layers is open) can sit level with the label right beside the panel
				const hh = it.y1 - it.y0 + 4, sides = [o.x0 - 4 - it.x1, o.x1 + 4 - it.x0];
				for (const [dx, dy] of [[sides[0], 0], [0, o.y0 - 4 - it.y1], [0, o.y1 + 4 - it.y0], [sides[1], 0], ...[1, -1, 2, -2].flatMap((k) => sides.map((x) => [x, k * hh]))]) {
					const r = { ...it, x0: it.x0 + dx, x1: it.x1 + dx, y0: it.y0 + dy, y1: it.y1 + dy, a: { dx, dy } };
					if (inside(r)) esc.push(r);
				}
			}
			esc.sort((p, q) => Math.hypot(p.a.dx, p.a.dy) - Math.hypot(q.a.dx, q.a.dy));
			slot = esc.find((r) => noLabel(r) && noHard(r)) ?? esc.find((r) => noHard(r)) ?? null;
		}
		slot ??= it.special || it.pin ? it : null;
		if (slot) { placed.push(slot); shown.add(it.key); if (slot.a) offset.set(it.key, slot.a); continue; }
		const byLabel = placed.find((q) => hit(it, q));
		if (it.fold) folded.push({ it, host: byLabel && byLabel.fold ? byLabel.key : null });
	}
	const centre = (r) => [(r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2];
	for (const { it, host } of folded) {
		let h = host;
		if (!h) {
			let best = null, bestD = 160;
			const [cx, cy] = centre(it);
			for (const q of placed) { if (!q.fold) continue; const [qx, qy] = centre(q), d = Math.hypot(qx - cx, qy - cy); if (d < bestD) { bestD = d; best = q.key; } }
			// No guest label near: join a standalone group already made within 60 px, else start one here.
			if (!best) for (const [k] of groups) { const o = items.find((x) => x.key === k); if (o && !shown.has(k)) { const [ox, oy] = centre(o); if (Math.hypot(ox - cx, oy - cy) < 60) { best = k; break; } } }
			h = best ?? it.key;
		}
		if (!groups.has(h)) groups.set(h, []);
		groups.get(h).push(it.key);
	}
	return { shown, groups, offset, placed };
}

/**
 * (R14-2, Codex 014-02) Where the label that holds the KEYBOARD FOCUS goes, once every other label has its place. Focus takes no part in
 * placeLabels: a focused label used to be placed first of all, at its own place, whatever lay there (an open card or list), and every
 * label after it was laid out anew, so a label clear of the card slid under it the moment it took the focus, and the group an open fold
 * list showed could dissolve. Now the labels lie as they would without the focus, and the focused one alone is seated here:
 *   1. where it already is, when that place is inside the bounds and clear of the open panels (it does not move at all);
 *   2. else its own place or one of its slots (`alts`), else a place beside whatever is in the way (each panel's, hard obstacle's and
 *      bound's edges), the nearest one: clear of the other labels too if one is at most FAR px farther than the nearest place of all, else
 *      over them (the focused label is drawn on top, and it must stay near its guest);
 *   3. else (no room anywhere beside the panels) its own place.
 * @param it         the label's item as for placeLabels ({ key, x0, y0, x1, y1, alts? })
 * @param at         its rectangle as placed without the focus, or null (it was folded away, or not wanted at this zoom)
 * @param labels     the placed labels' rectangles (keyed; its own is ignored)
 * @param obstacles  placeLabels' obstacles: only the `hard` ones count here, its own key's excepted
 * @param panels     the open panels' rectangles (the card, a fold list, the list): never under one
 * @param bounds     { x0, y0, x1, y1 }: wholly inside it
 * @returns {{ dx: number, dy: number, clear: boolean }} the offset from the item's own place; clear false only in case 3
 */
export function seatFocused(it, at, labels, obstacles, panels, bounds) {
	const GAP = 4, FAR = 160, w = it.x1 - it.x0, hh = it.y1 - it.y0;
	const hit = (r, q, g = 0) => r.x0 < q.x1 + g && r.x1 > q.x0 - g && r.y0 < q.y1 + g && r.y1 > q.y0 - g;
	const inside = (r) => r.x0 >= bounds.x0 && r.x1 <= bounds.x1 && r.y0 >= bounds.y0 && r.y1 <= bounds.y1;
	const seat = (x, y) => ({ x0: x, y0: y, x1: x + w, y1: y + hh, dx: x - it.x0, dy: y - it.y0 });
	// (2 px round a panel: the focus ring is drawn outside the label)
	const offPanels = (r) => !panels.some((q) => hit(r, q, 2));
	if (at && inside(at) && offPanels(at)) return { dx: at.x0 - it.x0, dy: at.y0 - it.y0, clear: true };
	const hard = obstacles.filter((o) => o.hard && o.key !== it.key), others = labels.filter((q) => q.key !== it.key);
	const free = (r) => inside(r) && offPanels(r) && !hard.some((q) => hit(r, q)), alone = (r) => !others.some((q) => hit(r, q));
	const near = [seat(it.x0, it.y0), ...(it.alts ?? []).map((a) => seat(it.x0 + a.dx, it.y0 + a.dy))].filter(free);
	const own = near.find(alone);
	if (own) return { dx: own.dx, dy: own.dy, clear: true };
	// beside what is in the way: every pair of edges a clear place nearest to the label can rest against
	const clampX = Math.max(bounds.x0, Math.min(bounds.x1 - w, it.x0)), clampY = Math.max(bounds.y0, Math.min(bounds.y1 - hh, it.y0));
	const xs = [clampX, bounds.x0, bounds.x1 - w], ys = [clampY, bounds.y0, bounds.y1 - hh];
	for (const q of [...panels, ...hard]) { xs.push(q.x0 - GAP - w, q.x1 + GAP); ys.push(q.y0 - GAP - hh, q.y1 + GAP); }
	const beside = xs.flatMap((x) => ys.map((y) => seat(x, y))).filter(free).sort((p, q) => Math.hypot(p.dx, p.dy) - Math.hypot(q.dx, q.dy));
	const dist = (r) => Math.hypot(r.dx, r.dy), over = near[0] ?? beside[0], lone = beside.find(alone);
	const best = lone && dist(lone) <= dist(over) + FAR ? lone : over;
	return best ? { dx: best.dx, dy: best.dy, clear: true } : { dx: at ? at.x0 - it.x0 : 0, dy: at ? at.y0 - it.y0 : 0, clear: false };
}
