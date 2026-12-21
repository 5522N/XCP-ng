// scene3d-quality.js: the Environment map's QUALITY setting (Atlas phase 3 Task 8, design P3-5). Pure: no THREE, no DOM, no timer and no
// storage at import (web-dev/scene3d-p3-units-test.mjs imports it in Node).
//
// Three levels, chosen by the owner in the toolbar ("quality · high / balanced / low", remembered in localStorage atlas.scene.quality)
// and stepped DOWN by the map itself when frames stay slow:
//   high      the environment light (three's RoomEnvironment through PMREMGenerator, intensity 0.55), ACES tone mapping, soft contact
//             shadows under the blocks, the physical (transmission) glass, and (Task 9) the selective bloom on the selection ring and the
//             flow particles (never on a fault; off under reduced motion).
//   balanced  the same without shadows or bloom (P3-5: "shadows and bloom only at High").
//   low       nothing from the add-ons (no environment light, so no add-on is ever requested), no tone mapping, no shadows, and the
//             cheaper transparent glass. Its lighting is the scene's before this task, but its glass is the lighter shell (before this
//             task every level drew the physical glass). Headless test runs use it (?quality=low): the design's headless suite runs at
//             Low with software GL, so the older 3D checks now see the lighter glass, and the physical glass is covered by Task 8's
//             own High and Balanced checks.
//
// The automatic step-down (qualityStep) judges only frames drawn inside an ACTIVE period: the map draws on demand, so a frame that
// follows a long idle gap carries the wake-up (and its measured time can carry the gap itself), and isolated frames (one every few
// seconds as data arrives) say nothing about sustained speed. Review focus 4: a long idle gap followed by one slow frame must never
// lower the quality. It never steps up by itself: the owner raises it again with the toolbar's button.

/** The levels, best first. */
export const QUALITIES = Object.freeze(["high", "balanced", "low"]);

/** What each level draws. `toneMap` "aces" = THREE.ACESFilmicToneMapping, "none" = NoToneMapping; `glass` is scene3d-gfx.js setGlass's
 *  kind. `env` true loads the add-ons (scene3d-addons.js) the first time the level is drawn. `bloom` (Atlas phase 3 Task 9) builds the
 *  selective bloom's EffectComposer (scene3d-gfx.js); a level without it never builds one, and leaving High disposes it. */
export const QUALITY_LEVELS = Object.freeze({
	high: Object.freeze({ env: true, toneMap: "aces", shadows: true, glass: "phys", bloom: true }),
	balanced: Object.freeze({ env: true, toneMap: "aces", shadows: false, glass: "phys", bloom: false }),
	low: Object.freeze({ env: false, toneMap: "none", shadows: false, glass: "fake", bloom: false }),
});

/** The environment light's strength (P3-5: "intensity about 0.55"; scene.environmentIntensity). */
export const ENV_INTENSITY = 0.55;

/** The words the toolbar shows after an automatic step-down (P3-5). */
export const QUALITY_REASON = "quality lowered: slow frames";

/** A gap over this (ms) between two drawn frames ends an active period; the frame after it is not counted. */
export const PERIOD_GAP_MS = 1000;
/** How many counted frames are judged, and the mean frame time (ms) over which quality steps down. */
export const WINDOW = 60;
export const SLOW_MS = 22;

/** A stored or URL value as a level, or null when it is not exactly one of QUALITIES. */
export const parseQuality = (v) => (typeof v === "string" && QUALITIES.includes(v) ? v : null);

/**
 * Should the quality step down after these frames?
 * @param {{ ms: number, at: number }[]} frames  the drawn frames, oldest first: `ms` the frame's time, `at` when it was drawn (ms, any
 *   monotonic clock). A frame drawn over PERIOD_GAP_MS after the one before it starts a new active period and is NOT counted; the
 *   first frame of the list is counted (its predecessor is simply no longer in the list). Entries with a non-finite or negative `ms` or
 *   `at` are ignored.
 * @param {"high"|"balanced"|"low"} current  the level in force
 * @returns {{ next: string, reason: string | null }}  one level down with QUALITY_REASON when at least WINDOW frames were counted and
 *   the mean of the last WINDOW of them is OVER SLOW_MS; otherwise `current` unchanged and reason null. Low stays Low; an unknown level
 *   is returned as it came. It never steps up.
 */
export function qualityStep(frames, current) {
	const same = { next: current, reason: null };
	const i = QUALITIES.indexOf(current);
	if (i < 0 || i === QUALITIES.length - 1 || !Array.isArray(frames)) return same;
	const counted = [];
	let prevAt = null;
	for (const f of frames) {
		const ms = f?.ms, at = f?.at;
		if (!Number.isFinite(ms) || !Number.isFinite(at) || ms < 0 || at < 0) continue;
		// the first frame after an idle gap carries the wake-up: it starts a period and is not judged
		if (prevAt === null || at - prevAt <= PERIOD_GAP_MS) counted.push(ms);
		prevAt = at;
	}
	if (counted.length < WINDOW) return same;
	let sum = 0;
	for (let k = counted.length - WINDOW; k < counted.length; k++) sum += counted[k];
	return sum / WINDOW > SLOW_MS ? { next: QUALITIES[i + 1], reason: QUALITY_REASON } : same;
}
