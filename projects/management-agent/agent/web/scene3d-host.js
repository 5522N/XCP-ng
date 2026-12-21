// scene3d-host.js: the map's HOST, drawn as a schematic tower (Atlas phase 3 Task 3; design section 14 P3-2, section 15 R9-E).
// Two parts:
//   - hostModel and plateParts are PURE (no THREE, no DOM, no timer, no storage at import), so web-dev/scene3d-p3-units-test.mjs
//     checks them in Node. hostModel turns the hardware view (GET /api/view/hardware: the broker's hardware.ts status()) into what the
//     tower may show; plateParts turns that model into the words of the "schematic" plate (scene3d.js renders them, text only).
//   - buildTower(THREE, model, kit) builds the tower's geometry; scene3d-gfx.js calls it with THREE and its shared materials (kit), so
//     this module never imports three.js and stays importable in Node.
//
// Honesty rules (R9-E, binding):
//   - The cage tells a failed read from an empty one. "not-read": the read failed, the answer had no readings, or the controller was
//     not read (the broker sends readings.ctrl null while dom0's read is stale or pending): a HATCHED cage, "disks not read", no slab.
//     "empty": a good read whose controller lists no disks: a clear cage, "no disks reported". Never an invented count.
//   - Reported disks are listed members: one slab per disk in the controller's order, carrying its bay id and status. No slot geometry
//     and no position claimed (a bay id such as 2I:1:3 is a name, not a place), so the cage implies no chassis capacity.
//   - After a failure the last-read disks are kept ONLY as words on the plate ("last read 12 min ago"), never drawn as current.
//   - Fans are listed by name on the plate, never placed on the body (the iLO names them; it does not say where they are).
//   - The inlet, CPU 1 and CPU 2 zones are tinted only from a reading of their own sensor; a missing sensor (or one reading nothing)
//     gives no tint and no normal state, and a failed read tints nothing (its readings are not current). A zone's level is never colour
//     alone: attention and fault carry "▲ attention" / "▲ fault" in their own tone; a sensor with no limit says "no limit", untinted.
//   - "Current" is the READING's, not the fetch's (Task 3 fix round 1): the broker keeps its last reading across restarts and still
//     serves it while the monitor is switched off or its tick has stalled. So the age comes from readings.at; a monitor switched off or
//     not running, and a reading past STALE_MS, are not read: hatched cage, no tint, no fans, the reason or the age in words.

/** Past this age (ms) a good read's age is said in words (the console's three-minute rule, as scene3d-look.js AGE_WORDS_MS). */
const AGE_WORDS_MS = 180_000;
/** Past this age (ms) a reading is STALE: not drawn as current (no tint, no current disks or fans). The broker's monitor reads every
 *  30 s and the scene fetches every 60 s, so a live reading is at most about 90 s old; 5 minutes is ten monitor periods (Task 3 fix
 *  round 1: the broker keeps serving its last reading while the monitor is off or its tick has stalled). */
export const STALE_MS = 300_000;
/** The three tinted zones: their key, their words on the plate, and the iLO sensor name each reads ("01-Inlet Ambient", "02-CPU 1",
 *  "03-CPU 2": the broker's metrics.ts takes the same three for hw.inlet, hw.cpu1, hw.cpu2; the number prefix may differ). */
export const ZONES = [["inlet", "inlet", /^(\d+-)?Inlet Ambient$/i], ["cpu1", "CPU 1", /^(\d+-)?CPU 1$/i], ["cpu2", "CPU 2", /^(\d+-)?CPU 2$/i]];
/** The broker's default percentage lines (hardware.ts DEFAULT_HW_CONFIG pct), used when the answer carries no config. */
const PCT = { watch: 75, alert: 85 };
/** A status the controller reports as healthy (the host tab's hwOk rule, panels.js). */
const diskOk = (s) => /^(ok|good)$/i.test(String(s ?? ""));
/** A string cut to n characters (guest-independent, but still bounded: broker text drawn in a fixed plate). */
const clip = (s, n) => { const t = String(s ?? ""); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
/** A temperature reading: a finite number, else null ("no reading", never 0). */
const temp = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
/** An age in words: "under a minute", "12 min", "3 h". */
function ageText(ms) {
	if (!(ms >= 60_000)) return "under a minute";
	const min = Math.floor(ms / 60_000);
	return min < 120 ? `${min} min` : `${Math.floor(min / 60)} h`;
}
/** A disk list as the controller gave it, cleaned: [{ bay, status, ok }] in its own order (entries without a bay are dropped). */
const cleanDisks = (list) => (Array.isArray(list) ? list : []).filter((d) => d && typeof d === "object" && String(d.bay ?? "") !== "")
	.map((d) => ({ bay: clip(d.bay, 20), status: clip(d.status ?? "unknown", 30), ok: diskOk(d.status) }));

/**
 * The level of a zone's reading against its own critical limit, on the broker's percentage lines: "fault" at or past the alert line,
 * "attention" at or past the watch line, else "normal". With no critical limit there is nothing to judge the reading against: "no-limit"
 * (Task 3 fix round 1: never "normal"; the plate says "no limit" and the zone is outlined only, never tinted).
 */
export function zoneLevel(c, critical, pct = PCT) {
	if (temp(c) === null) return null;
	if (!(typeof critical === "number" && critical > 0)) return "no-limit";
	const p = (c / critical) * 100;
	return p >= (pct?.alert ?? PCT.alert) ? "fault" : p >= (pct?.watch ?? PCT.watch) ? "attention" : "normal";
}

/**
 * What the tower shows, from the hardware view.
 * @param hardware  the scene's latest good hardware answer (or null: never read)
 * @param readOk    whether the latest attempt to read it succeeded (false after a failed read: `hardware` is then the last good one)
 * @param readAt    when `hardware` was FETCHED (ms), or null. The reading's own time is `hardware.readings.at` (the broker's tick); the
 *                  reading is taken to be as old as the older of the two (the fetch time alone only when readings.at is missing)
 * @param now       the time to age against (ms; the caller's clock, so the mock-up's shifted clock works)
 * @param last      optional { disks, at }: the last answer whose controller WAS read (the scene keeps it), used for the last-read
 *                  list when the current state is not-read; without it a failed read takes `hardware`'s own list and `readAt`
 * @returns { cage, disks, fans, tint, readAtWords, zones, fanReadings, why }
 *   cage        "listed" | "empty" | "not-read"
 *   why         why it is not read now: null (read), "never", "failed" (the fetch failed), "off" (monitor switched off: enabled false),
 *               "not-running" (running false: the monitor's loop is not running, so nothing it serves is fresh), "stale" (the reading is
 *               past STALE_MS), "no-ctrl" (the controller was not read on this tick)
 *   disks       [{ bay, status, ok }] in reported order: the current list (listed), or the LAST-READ list (not-read; words only)
 *   fans        the iLO's fan names in its order ([] when not read)
 *   tint        { inlet, cpu1, cpu2 }: degrees C, or null (no reading, or a failed read)
 *   readAtWords a current reading past 3 minutes: "N min old"; not-read with a last-read list: "last read N min ago"; else null
 *   zones       { inlet, cpu1, cpu2 }: { c, critical, level } or null (what the tint's colour is decided from)
 *   fanReadings [{ name, pct }] (pct null = the fan reads nothing)
 */
export function hostModel(hardware, readOk, readAt, now, last = null) {
	const r = hardware && typeof hardware === "object" && hardware.readings && typeof hardware.readings === "object" ? hardware.readings : null;
	const ctrl = r?.ctrl && typeof r.ctrl === "object" && Array.isArray(r.ctrl.disks) ? r.ctrl : null;
	// The reading's time (Task 3 fix round 1): the broker's readings.at, no later than the fetch that carried it; the fetch time alone
	// only when readings.at is missing or unreadable.
	const parsed = Date.parse(r?.at ?? ""), fetched = typeof readAt === "number" ? readAt : null;
	const rAt = Number.isFinite(parsed) ? (fetched !== null ? Math.min(parsed, fetched) : parsed) : fetched;
	const why = !hardware ? "never" : !readOk ? "failed" : hardware.enabled === false ? "off" : hardware.running === false ? "not-running" : !r ? "never"
		: rAt !== null && now - rAt > STALE_MS ? "stale" : null;
	const current = why === null;
	const nullZones = { inlet: null, cpu1: null, cpu2: null };
	let cage, disks, readAtWords = null;
	if (current && ctrl) {
		disks = cleanDisks(ctrl.disks);
		cage = disks.length ? "listed" : "empty";
		if (rAt !== null && now - rAt > AGE_WORDS_MS) readAtWords = `${ageText(now - rAt)} old`;
	} else {
		// Not read now: the last list that WAS read is kept for the plate's words only (never drawn), with its own time: this answer's own
		// list when it carries one (a failed fetch's last good answer, a monitor switched off, a stale reading), else the scene's last one.
		const kept = ctrl ? { disks: ctrl.disks, at: rAt } : last && Array.isArray(last.disks) ? { disks: last.disks, at: last.at } : null;
		cage = "not-read";
		disks = kept ? cleanDisks(kept.disks) : [];
		if (kept && typeof kept.at === "number") readAtWords = `last read ${ageText(now - kept.at)} ago`;
	}
	const zones = { ...nullZones };
	if (current && Array.isArray(r.sensors)) {
		for (const [k, , re] of ZONES) {
			const s = r.sensors.find((x) => x && re.test(String(x.name ?? "")));
			const c = temp(s?.c);
			if (c !== null) zones[k] = { c, critical: typeof s.critical === "number" ? s.critical : null, level: zoneLevel(c, s.critical, hardware.config?.pct) };
		}
	}
	const fanReadings = current && Array.isArray(r.fans) ? r.fans.filter((f) => f && String(f.name ?? "") !== "").map((f) => ({ name: clip(f.name, 40), pct: typeof f.pct === "number" && Number.isFinite(f.pct) && f.pct > 0 ? f.pct : null })) : [];
	return {
		cage, disks, fans: fanReadings.map((f) => f.name),
		tint: { inlet: zones.inlet?.c ?? null, cpu1: zones.cpu1?.c ?? null, cpu2: zones.cpu2?.c ?? null },
		readAtWords, zones, fanReadings, why: why ?? (ctrl ? null : "no-ctrl"),
	};
}

/**
 * (Atlas phase 3 final fix wave item 2; Task 3 review M2, R9-C) The host's urgency for the map's label rules: `fault` when a disk the
 * controller lists NOW is not OK (a failed disk: the host's label is lvl-fault, pinned and kept under "labels off", as an urgent guest's
 * is), `notRead` when the disks were not read (the plate's "disks not read" stays on the map under "labels off" too). A stale or
 * last-read list is never a current fault: its words stay on the plate, marked as last read.
 * @param m  hostModel's result
 * @returns {{ fault: boolean, notRead: boolean, failed: string[] }}  failed: the failed disks' bay ids, in reported order
 */
export function hostUrgency(m) {
	const failed = m?.cage === "listed" ? (m.disks ?? []).filter((d) => d && !d.ok).map((d) => String(d.bay)) : [];
	return { fault: failed.length > 0, notRead: m?.cage === "not-read", failed };
}

/**
 * The plate's words, in rows: [{ row, kind, text }]. Rows: "head" (the word "schematic"), "disks", "zones", "fans". Kinds pick the
 * style only (the words carry every state): tag, title, age, disk, disk-bad, cage, cage-bad, last, zone, zone-attention, zone-fault,
 * zone-nolimit, zone-none, fan, fan-none, none.
 */
export function plateParts(m) {
	const out = [{ row: "head", kind: "tag", text: "schematic" }, { row: "head", kind: "title", text: "tower, not to scale" }];
	if (m?.cage === "listed" || m?.cage === "empty") {
		if (m.readAtWords) out.push({ row: "head", kind: "age", text: m.readAtWords });
		if (m.cage === "empty") out.push({ row: "disks", kind: "cage", text: "no disks reported" });
		else for (const d of m.disks) out.push({ row: "disks", kind: d.ok ? "disk" : "disk-bad", text: d.ok ? `${d.bay} ${d.status}` : `${d.bay} ✕ ${d.status}` });
	} else {
		out.push({ row: "disks", kind: "cage-bad", text: "disks not read" });
		// (Task 3 fix round 1: the monitor's own state, in the host tab's words)
		if (m?.why === "off") out.push({ row: "disks", kind: "cage-bad", text: "monitor switched off" });
		else if (m?.why === "not-running") out.push({ row: "disks", kind: "cage-bad", text: "monitor not running" });
		if (m?.readAtWords) out.push({ row: "disks", kind: "age", text: m.readAtWords });
		if (m?.disks?.length) out.push({ row: "disks", kind: "last", text: `then: ${m.disks.map((d) => `${d.bay} ${d.status}`).join(", ")}` });
	}
	for (const [k, words] of ZONES) {
		const z = m?.zones?.[k];
		// (Task 3 fix round 1: a level is never colour alone: attention and fault carry a glyph and a word, and their own text tone; a
		// reading with no limit says so and is not tinted)
		const mark = z ? ZONE_MARK[z.level] ?? null : null;
		out.push(!z ? { row: "zones", kind: "zone-none", text: `${words} no reading` }
			: { row: "zones", kind: mark ? mark.kind : "zone", text: `${words} ${Math.round(z.c)} °C${mark ? mark.text : ""}` });
	}
	if (m?.fanReadings?.length) for (const f of m.fanReadings) out.push(f.pct === null ? { row: "fans", kind: "fan-none", text: `${f.name} no reading` } : { row: "fans", kind: "fan", text: `${f.name} ${Math.round(f.pct)} %` });
	else out.push({ row: "fans", kind: "none", text: "fans not read" });
	return out;
}

/** A zone level's mark on the plate (glyph and word, and the kind that picks its text tone); "normal" has none. */
const ZONE_MARK = { attention: { kind: "zone-attention", text: " ▲ attention" }, fault: { kind: "zone-fault", text: " ▲ fault" }, "no-limit": { kind: "zone-nolimit", text: " · no limit" } };

/** The plate as one sentence (the text alternative and the plate's accessible name). */
export function plateSentence(m) {
	const by = (row) => plateParts(m).filter((p) => p.row === row).map((p) => p.text).join(", ");
	return `Host schematic (a tower, not to scale): disks ${by("disks")}; zones ${by("zones")}; fans ${by("fans")}.`;
}

/** The part of the model the geometry depends on (scene3d-gfx.js rebuilds the tower only when it changes; no ticking words). */
export const towerSig = (m) => ({ cage: m.cage, slabs: m.cage === "listed" ? m.disks.map((d) => [d.bay, d.ok]) : [], zones: Object.fromEntries(ZONES.map(([k]) => [k, m.zones[k] && m.zones[k].level !== "no-limit" ? m.zones[k].level : null])) });

// ---- geometry ---------------------------------------------------------------------------------------------------------------
/** The tower's size in scene units (scene3d-layout.js DIM.HOST takes it from here): narrow, tall and deep, as a tower server. */
export const TOWER = { w: 1.3, h: 2.6, d: 3.4, foot: 0.08 }; // (about the proportions of a 4U-class tower: width : height : depth ≈ 1 : 2 : 2.6)

/**
 * Build the tower: feet, a body with a recessed side panel and a top grille, a front bezel (an upper perforated grille, a health light,
 * a power button) and the drive cage, plus the three zone patches on the side panel. Group origin = the host's floor centre; the front
 * faces +z (towards the lanes).
 * @param THREE  the three.js namespace (handed in: this module never imports it)
 * @param tower  towerSig(model): { cage, slabs: [[bay, ok]], zones: { inlet|cpu1|cpu2: level|null } }
 * @param kit    { M (gfx's shared materials), box, edges, hatchMat, zoneMat(level), health: "ok"|"fail"|"unknown" }
 * @returns { group, pick: [the body], labelY, look } where look is what was built (the dev test reads it through gfx's look())
 */
export function buildTower(THREE, tower, kit) {
	const { M, box, edges } = kit, { w, h, d, foot } = TOWER, g = new THREE.Group();
	const y0 = foot, fz = d / 2;
	// Feet: four low pads, so the body reads as standing on the floor rather than as a plinth.
	for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.add(box(0.26, foot, 0.5, M.bezel, sx * (w / 2 - 0.2), 0, sz * (d / 2 - 0.35)));
	const body = box(w, h, d, M.chassis, 0, y0, 0); g.add(body, edges(w, h, d, M.chassisLine, 0, y0, 0));
	// The side panel the default view sees (-x): a recessed panel outline, and the top's rear grille (vent slots as hairlines).
	const sideX = -w / 2 - 0.004;
	g.add(edges(0.002, h - 0.5, d - 0.7, M.plateLine, sideX, y0 + 0.25, -0.1));
	const vents = [];
	for (let i = 0; i < 9; i++) { const z = -d / 2 + 0.35 + i * 0.16; vents.push(-w / 2 + 0.3, y0 + h + 0.003, z, w / 2 - 0.3, y0 + h + 0.003, z); }
	const vg = new THREE.BufferGeometry(); vg.setAttribute("position", new THREE.Float32BufferAttribute(vents, 3)); g.add(new THREE.LineSegments(vg, M.plateLine));
	// Front bezel: one panel over the whole front, slightly proud of the body.
	// bz: the bezel's FRONT face (it is 0.07 deep from the body's front); everything on the bezel sits on or just proud of it.
	const bz = fz + 0.07, bw = w - 0.1, bh = h - 0.14;
	g.add(box(bw, bh, 0.07, M.bezel, 0, y0 + 0.07, fz + 0.035), edges(bw, bh, 0.07, M.plateLine, 0, y0 + 0.07, fz + 0.035));
	// Upper bezel: a perforated grille (rows of hairlines), the health light and a round power button.
	const gTop = y0 + h - 0.32, gBot = y0 + h * 0.58, grille = [];
	for (let y = gBot; y <= gTop; y += 0.075) grille.push(-bw / 2 + 0.18, y, bz + 0.003, bw / 2 - 0.18, y, bz + 0.003);
	const gg = new THREE.BufferGeometry(); gg.setAttribute("position", new THREE.Float32BufferAttribute(grille, 3)); g.add(new THREE.LineSegments(gg, M.chassisLine));
	const led = kit.health === "fail" ? M.ledBad : kit.health === "ok" ? M.ledOk : M.ledInfo;
	g.add(box(0.1, 0.1, 0.03, led, bw / 2 - 0.26, y0 + h - 0.24, bz + 0.015));
	const btn = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.04, 20).rotateX(Math.PI / 2), M.chassis); btn.position.set(bw / 2 - 0.5, y0 + h - 0.19, bz + 0.02); g.add(btn);
	// The drive cage: a frame that holds exactly the reported disks, one slab each in reported order (bottom first), sized to them
	// (no empty slot implied). Empty or not read: a small frame of a fixed size, clear (empty) or hatched (not read), no slab.
	const cw = bw - 0.34, cy0 = y0 + 0.42, n = tower.slabs.length, avail = gBot - 0.2 - cy0, gap = 0.035;
	const sh = n ? Math.min(0.17, (avail - gap * (n + 1)) / n) : 0;
	const ch = n ? n * sh + (n + 1) * gap : 0.36;
	const cz = bz + 0.006; // (the cage's well sits on the bezel's face; its frame, hatch and slabs stand proud of it)
	// The frame: four bars (so the hatch or the slabs read as held inside it) and a dark well behind.
	const bar = 0.035;
	const fzc = cz + 0.025; // the frame bars' centre depth (0.05 deep: from the well's face forward)
	g.add(box(cw + 2 * bar, bar, 0.05, M.chassis, 0, cy0 - bar, fzc), box(cw + 2 * bar, bar, 0.05, M.chassis, 0, cy0 + ch, fzc),
		box(bar, ch, 0.05, M.chassis, -cw / 2 - bar / 2, cy0, fzc), box(bar, ch, 0.05, M.chassis, cw / 2 + bar / 2, cy0, fzc));
	g.add(box(cw, ch, 0.01, M.bay, 0, cy0, cz));
	g.add(edges(cw + 2 * bar, ch + 2 * bar, 0.05, M.chassisLine, 0, cy0 - bar, fzc));
	let hatched = false;
	if (tower.cage === "not-read") {
		const p = new THREE.Mesh(new THREE.PlaneGeometry(cw, ch), kit.hatchMat); p.position.set(0, cy0 + ch / 2, cz + 0.03); g.add(p); hatched = true;
	}
	const slabs = [];
	tower.slabs.forEach(([bay, ok], i) => {
		const sy = cy0 + gap + i * (sh + gap);
		g.add(box(cw - 0.06, sh, 0.06, ok ? M.bezel : M.markErr, 0, sy, cz + 0.035), edges(cw - 0.06, sh, 0.06, M.chassisLine, 0, sy, cz + 0.035));
		// The disk's own light (its status), and a hairline handle across its face.
		const ls = Math.min(0.07, sh * 0.6);
		g.add(box(ls, ls, 0.02, ok ? M.ledOk : M.ledBad, cw / 2 - 0.14, sy + (sh - ls) / 2, cz + 0.07));
		g.add(edges(cw * 0.5, 0.001, 0.001, M.chassisLine, -cw * 0.12, sy + sh / 2, cz + 0.067));
		slabs.push({ bay, ok });
	});
	// The zones on the side panel: inlet low at the front (where air comes in), CPU 1 and CPU 2 high at the rear. Every zone has a
	// hairline outline (where it is, schematic); only a zone with a reading gets a tint, in its level's colour role.
	const zoneRect = { inlet: [d / 2 - 0.95, y0 + 0.55, 1.2, 0.9], cpu1: [-d / 2 + 0.75, y0 + h - 1.15, 0.9, 0.75], cpu2: [-d / 2 + 1.8, y0 + h - 1.15, 0.9, 0.75] };
	const zonesBuilt = {};
	for (const [k, [zc, zy, zw, zh]] of Object.entries(zoneRect)) {
		const lvl = tower.zones?.[k] ?? null;
		g.add(edges(0.002, zh, zw, M.plateLine, sideX - 0.002, zy, zc));
		if (lvl) { const p = new THREE.Mesh(new THREE.PlaneGeometry(zw, zh).rotateY(-Math.PI / 2), kit.zoneMat(lvl)); p.position.set(sideX - 0.004, zy + zh / 2, zc); g.add(p); }
		zonesBuilt[k] = lvl;
	}
	return { group: g, pick: [body], labelY: y0 + h + 0.45, look: { kind: "tower", cage: tower.cage, hatched, slabs, slots: 0, fans: 0, zones: zonesBuilt } };
}
