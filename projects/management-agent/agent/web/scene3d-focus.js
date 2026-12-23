// scene3d-focus.js: the map's FOCUS MODES and the urgent disclosure (Atlas phase 3 Task 5; design section 14 P3-3, section 15 R9-C).
// Pure: no THREE, no DOM, no timer, no storage at import, so web-dev/scene3d-p3-units-test.mjs checks it in Node. scene3d.js applies
// what it decides (the dim on blocks, trays and labels) and shell.js shows the chip.
//
// The three focus modes (each its own dim rule; they STACK, the lead's default for Task 5: a guest is in focus only when it passes
// every active mode, and dimmed when it fails any):
//   filter       the fleet table's current filter (fleet.js currentFilterUuids: the identities of the rows it shows; null = no filter)
//   connections  Show connections on one guest (its identity): that guest, its networks' trays, and every guest with a NIC on one of them
//   lane         a pulled lane (Task 10: key U or the lane card's toggle, scene3d.js setLane): the guests with a NIC on that lane
//   layers       (final fix wave item 1, Codex 010-01) Layers open on a guest (and its comparison guest): only those two are in focus.
//                Layers DIMS NOTHING (R9-F: opening it changes nothing on the map), so scene3d.js draws the dim of the other modes
//                alone; this mode only decides which urgent guests the chip counts as outside focus, so a fault anywhere else on the
//                map is disclosed while the analytical view holds the owner's attention (the Layers box and its plates cover part of
//                the stage). It is a mode of the MODEL (the open pair's uuids), so it holds with the band collapsed too.
// A lane (tray) is dimmed only by the modes that are about lanes (connections, lane): the fleet filter is about guests and leaves every
// tray as it was.
//
// Urgent (ruling T2-U, binding): the FAULT level only (scene3d-look.js MARKS: unreachable, service down), never attention (security,
// reboot, a failed patch) or a stale inventory. It is the same predicate as the label pin in scene3d.js (lvl-fault). An urgent guest is
// never drawn dimmed whatever the modes say (R9-C: urgent markers and their labels are exempt from every dimming rule), and every urgent
// guest outside focus is listed ONCE, by its identity (never its name), for the chip "N urgent outside focus".
//
// Identity: a guest is its console identity (model.js guestId: its uuid, or "name:<name>" for a row Xen Orchestra gave no uuid). A
// lane is "net:<network uuid>" (scene3d-layout.js), or "net:none" for the guests with no network the map knows. No same-name
// substitution anywhere: a connections target that no row carries any more is no focus at all (ruling T4-M4).

import { guestId } from "./model.js";
import { MARKS, blockState, issueStep, unchecked } from "./scene3d-look.js";

/** Is a guest's composed block state (scene3d-look.js blockState) urgent? The fault level only (ruling T2-U). */
export const isUrgent = (state) => state?.fault?.level === "fault";

/** The fault-level marks ([key, glyph, word]) in MARKS order: what the chip's list says for an urgent guest. */
const FAULT_MARKS = MARKS.filter((m) => m[3] === "fault").map(([k, glyph, word]) => ({ key: k, glyph, word }));

/** The lane keys a guest is on: each of its networks that the map draws as a lane (bridge not "xenapi"), else "net:none". */
function lanesOf(row, known) {
	const out = [...new Set((row?.networks ?? []).map((n) => n.network_uuid).filter((u) => known.has(u)).map((u) => `net:${u}`))];
	return out.length ? out : ["net:none"];
}

/**
 * The focus now.
 * @param {object} p
 *   filter       Set of guest identities the fleet table shows, or null (no filter)
 *   connections  the identity of the guest whose connections are shown, or null
 *   lane         a lane key ("net:<uuid>") pulled forward (Task 10), or null
 *   layers       the uuids Layers is open on (its primary and comparison guest), or null (closed); a guest is in this mode's focus when
 *                its identity is one of them, case aside (XO's uuids are lowercase; Layers keeps them lowercased). Lanes are untouched.
 *   rows         the fleet rows (model.js buildRow): uuid, name, networks [{ network_uuid }]
 *   networks     /api/view/networks entries (uuid, bridge): which networks are lanes
 * @returns {{ active: boolean, modes: string[], conn: string|null, inFocus: Set<string>, dimmed: Set<string> }}
 *   active    some mode is in force (a connections target no row carries any more does not count)
 *   modes     the modes in force, in the order filter, connections, lane, layers
 *   inFocus   guest identities and lane keys in focus (with no mode: every guest and every lane)
 *   dimmed    guest identities and lane keys out of focus (the complement; an urgent guest is still in it: see dimDrawn)
 */
export function focusSet({ filter = null, connections = null, lane = null, layers = null, rows = [], networks = [] } = {}) {
	const known = new Set((networks ?? []).filter((n) => n?.bridge !== "xenapi" && n?.uuid).map((n) => n.uuid));
	const ids = [...new Set(rows.map(guestId))];
	const laneMap = new Map(rows.map((r) => [guestId(r), lanesOf(r, known)]));
	const allLanes = new Set([...known].map((u) => `net:${u}`).concat([...laneMap.values()].flat()));
	const modes = [];
	// Each active mode narrows: guestOk and laneOk are the intersection of what every active mode keeps.
	let guestOk = (id) => true, laneOk = (k) => true;
	if (filter instanceof Set) {
		modes.push("filter");
		const g0 = guestOk; guestOk = (id) => g0(id) && filter.has(id);
	}
	const target = connections ? rows.find((r) => guestId(r) === connections) : null;
	if (target) {
		modes.push("connections");
		const tl = new Set(lanesOf(target, known).filter((k) => k !== "net:none")); // "no network" connects nothing
		const g0 = guestOk, l0 = laneOk, tid = guestId(target);
		guestOk = (id) => g0(id) && (id === tid || (laneMap.get(id) ?? []).some((k) => tl.has(k)));
		laneOk = (k) => l0(k) && tl.has(k);
	}
	if (typeof lane === "string" && lane) {
		modes.push("lane");
		const g0 = guestOk, l0 = laneOk;
		guestOk = (id) => g0(id) && (laneMap.get(id) ?? []).includes(lane);
		laneOk = (k) => l0(k) && k === lane;
	}
	const pair = Array.isArray(layers) ? new Set(layers.filter((u) => typeof u === "string" && u).map((u) => u.toLowerCase())) : null;
	if (pair?.size) {
		modes.push("layers");
		const g0 = guestOk;
		guestOk = (id) => g0(id) && pair.has(String(id).toLowerCase());
	}
	const inFocus = new Set(), dimmed = new Set();
	for (const id of ids) (guestOk(id) ? inFocus : dimmed).add(id);
	for (const k of allLanes) (laneOk(k) ? inFocus : dimmed).add(k);
	return { active: modes.length > 0, modes, conn: target ? guestId(target) : null, inFocus, dimmed };
}

/**
 * The urgent guests outside focus: one entry per guest identity (a row repeated, or a guest urgent on two counts, is listed once).
 * @param rows     the fleet rows
 * @param states   Map identity -> blockState (a row with no state is composed here with no sample: the fault needs none)
 * @param inFocus  focusSet().inFocus
 * @returns [{ uuid: string|null, id, name, issue }] sorted by name, then identity. `issue` names every fault-level mark the guest has
 *          ("✕ unreachable · ▼ service down"); uuid is null for a row with no uuid (its id is "name:<name>").
 */
export function urgentOutside(rows, states, inFocus) {
	const seen = new Set(), out = [];
	for (const r of rows ?? []) {
		const id = guestId(r);
		if (seen.has(id) || inFocus?.has(id)) continue;
		const st = states?.get?.(id) ?? blockState(r, null, 0);
		if (!isUrgent(st)) continue;
		seen.add(id);
		const issues = r?.issues ?? [];
		const words = FAULT_MARKS.filter((m) => issues.includes(m.key)).map((m) => `${m.glyph} ${m.word}`);
		if (!words.length) words.push(`${st.fault.glyph} ${st.fault.word}`); // (the block's own fault, if issues say nothing more)
		out.push({ uuid: typeof r.uuid === "string" && r.uuid ? r.uuid : null, id, name: String(r?.name ?? ""), issue: words.join(" · ") });
	}
	return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** How far ahead of this clock a time may lie and still be believed (two clocks a little apart). */
const AHEAD_MS = 5 * 60_000;
/** An ISO time as ms, or null: none, not a text, not a date, or a time still to come (nobody can have seen anything then). */
const seenAt = (iso, now) => { const t = typeof iso === "string" && /^\d{4}-\d\d-\d\dT/.test(iso) ? Date.parse(iso) : NaN; return Number.isFinite(t) && !(t > now + AHEAD_MS) ? t : null; };
/** A time as HH:MM (local), with the day when it is not today's ("22 Dec 23:17") and the year when it is not this one; else "time unknown". */
function clockWords(iso, now) {
	const t = seenAt(iso, now); if (t === null) return "time unknown";
	const d = new Date(t), n = new Date(now), two = (x) => String(x).padStart(2, "0"), hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
	return d.toDateString() === n.toDateString() ? hm : `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear() === n.getFullYear() ? "" : `${d.getFullYear()} `}${hm}`;
}
const partKey = (p) => p.split(":")[0]; // "watched:nginx.service" → "watched"
/** The fault parts (scene3d-look.js issueStep's names) a row itself shows, each with the time its evidence was collected: a failed read's own time;
 *  a watched unit's from the figures it stands in (the entry, or the last good one under it). A unit whose state was not read shows nothing. */
function shownFaults(r) {
	const out = new Map();
	if (r.issues.includes("unreachable")) out.set("unreachable", r.inv?.collected_at ?? null);
	if (r.issues.includes("watched")) for (const u of r.eff?.units?.watched ?? []) if (u.active !== "active" && u.active !== "unknown") out.set(`watched:${u.unit}`, r.eff.collected_at ?? null);
	return out;
}
/**
 * (R16 fix round 1, the lead's ruling) What is known of each guest's faults after one more good read, so that the list and the change feed cannot
 * contradict each other: issueStep, the feed's own rule, says which parts are still known (a guest skipped, without an entry, or a unit whose
 * state was not read keeps them), and each keeps the time of the read that showed it. Kept by model.js (fleet.lastGood), so it needs no map open.
 * @param rows  the rows of a read whose inventory was good
 * @param prev  the answer for the read before, or undefined
 * @returns {Map<string, { known: object, at: Map<string, string|null> }>}  by uuid (a row without one can be matched with nothing: left out);
 *          `at`: the fault-level parts, each with its time
 */
export function knownFaults(rows, prev) {
	const out = new Map();
	for (const r of rows) {
		if (!r.uuid) continue;
		const p = prev?.get(r.uuid), known = issueStep(p?.known, r).known, shown = shownFaults(r), at = new Map(), t = (x) => Date.parse(x ?? "") || 0;
		for (const part of new Set([...shown.keys(), ...(known?.parts ?? [])])) {
			const old = p?.at.get(part);
			if (shown.has(part)) at.set(part, r.eff !== r.inv && part !== "unreachable" && t(old) > t(shown.get(part)) ? old : shown.get(part)); // (older figures under a failed read do not make a later sighting older)
			else if (old !== undefined) at.set(part, old);
		}
		out.set(r.uuid, { known, at });
	}
	return out;
}
/** Did this read not answer for the guest's faults: no answer about it at all (a sandbox apart: by design), an entry of its own that is stale
 *  (fw2 N1: issueStep takes no evidence from one either), or a watched unit's state not read? */
const notAnswered = (r) => { const u = unchecked(r); return u ? !u.design : Boolean(r.inv?.stale) || (r.inv?.units?.watched ?? []).some((w) => w.active === "unknown"); };
/**
 * (R16, the owner's decision after Codex 015) While the inventory is not read: the guests known to be urgent (unreachable, service down) at the
 * last good read this page saw, as history. Never a current state: the words name each fault without its marker, with the time the EVIDENCE was
 * collected, not when the browser received it.
 * By uuid only: a renamed guest is listed under its name now, one rebuilt under the same name is another guest, one gone from XO's list is
 * left out (as is a row with no uuid, which nothing can match with certainty).
 * @param last  model.js fleet.lastGood: { rows, generated_at, faults (knownFaults') }, or null (no good read since the page loaded)
 * @param rows  the fleet rows now (XO's answer: name and power are current)
 * @returns {{ items: { uuid, id, name, faults: { word, seen }[], now }[], words: string }}  sorted by name; faults gravest first, seen: "seen 08:05" or
 *          "time unknown"; `now`: "now halted" and the like, or ""; words: the whole of it as one phrase, for a title, the network view and
 *          the spoken summary
 */
export function lastKnownUrgent(last, rows, now) {
	if (!last) return { items: [], words: "no earlier read is known" };
	const cur = new Map((rows ?? []).filter((r) => r.uuid).map((r) => [r.uuid, r])), items = []; let held = 0;
	for (const [uuid, { at }] of last.faults ?? knownFaults(last.rows)) {
		// one line per kind of fault: several units down are one "service down", seen when the latest of them was
		const faults = FAULT_MARKS.flatMap((m) => {
			const times = [...at].filter(([p]) => partKey(p) === m.key).map(([, iso]) => iso); if (!times.length) return [];
			const w = clockWords(times.sort((a, b) => (seenAt(b, now) ?? 0) - (seenAt(a, now) ?? 0))[0], now);
			return [{ word: m.word, seen: w === "time unknown" ? w : `seen ${w}` }];
		});
		if (!faults.length) continue;
		held++;
		const c = cur.get(uuid);
		if (c) items.push({ uuid, id: guestId(c), name: String(c.name ?? ""), faults, now: c.power && c.power !== "Running" ? `now ${String(c.power).toLowerCase()}` : "" });
	}
	if (!held) {
		const n = last.rows.filter(notAnswered).length, at = clockWords(last.generated_at, now);
		return { items, words: n ? `none known urgent at the last read, ${at}; ${n} guest${n === 1 ? "" : "s"} not read then` : `none urgent at the last read, ${at}` };
	}
	items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
	return { items, words: items.length ? `last known urgent, not current: ${items.map((i) => `${i.name} ${i.faults.map((f) => `${f.word}, ${f.seen}`).join(" and ")}${i.now ? `, ${i.now}` : ""}`).join("; ")}` : "the last known urgent guests are no longer in the list" };
}

/** The dim actually drawn: focusSet().dimmed less every urgent guest (urgentOutside's ids). R9-C: no mode dims an urgent marker. */
export function dimDrawn(dimmed, outside) {
	const keep = new Set((outside ?? []).map((u) => u.id));
	return new Set([...(dimmed ?? [])].filter((k) => !keep.has(k)));
}

/**
 * Is a point (a block's centre, stage pixels) in view: inside the stage and under none of the covers (the toolbar, the focus row), each a
 * rectangle { x0, x1, y0, y1 } in stage pixels or null (not shown)? (Task 5 fix round 1, M4: the covers' REAL rectangles, never a
 * full-width band: the focus row hangs only under the toolbar's right end.)
 */
export function pointInView(p, stage, covers = []) {
	if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !(p.x > 0 && p.x < stage.W && p.y > 0 && p.y < stage.H)) return false;
	return !covers.some((c) => c && p.x >= c.x0 && p.x <= c.x1 && p.y >= c.y0 && p.y <= c.y1);
}

/** The chip's words (R9-C: one disclosure covers every focus mode). */
export const urgentWords = (n) => `${n} urgent outside focus`;
