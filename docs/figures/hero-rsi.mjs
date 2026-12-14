// hero-rsi.mjs: builds the hero figure (Fig. 0) of docs/rsi-proposal.html, "the improvement ratchet".
//
// The idea, as a physical object: a bench test rig built around a ratchet and pawl. The big toothed wheel is the
// agent's capability. It can only turn forward, one tooth at a time, and only while the pawl is lifted; the pawl is
// held down by a solenoid wired to a Touch ID pad, so the owner's finger is the only thing that frees it. Around it:
//   - the coach (a motor box with a crank and a lead screw) drives a candidate gear (the proposed change, lit) up to
//     the wheel's rim; it is fed by a tray of failures and ratings;
//   - the yardstick (a dial gauge) reads the candidate against the sealed, padlocked box of held-out cases, through a
//     cable; its needle must pass the lime "previous best" mark before anything else happens;
//   - the critic (an inspection lamp on the gauge) lights when the second check passes;
//   - the frozen core (broker, approvals, audit, guard, scorer) stands at the back, behind a guard plate that the
//     coach's carriage and lead screw physically cannot reach past;
//   - a rollback lever at the front twitches during the live canary; the wheel holds.
// The cycle, its phases and the readout are all driven from PHASES below, so the motion and the words say the same.
//
// Drawn with the anatomy skill's iso kit (~/.claude/skills/anatomy, kit/iso-kit.mjs and kit/lathe.mjs).
// Modelled on docs/figures/hero-interlock.mjs (Fig. 0 of docs/management-agent.html): same splice markers, same
// CSS mapping (.hero-iso, --anatomy-lit → lime), same live-script pattern.
//
// Run from the repository root:  RSI_PAGE=<page.html> node docs/figures/hero-rsi.mjs
// (the default page is docs/rsi-proposal.html). It splices two regions of the page, between marker comments:
//   /* HERO-ISO-CSS:BEGIN */ … /* HERO-ISO-CSS:END */      the kit's CSS, rescoped to the page's theme switch
//   <!-- HERO-FIGURE:BEGIN --> … <!-- HERO-FIGURE:END -->  the SVG and its small live script
// The readout line ([data-readout-target]) sits OUTSIDE the spliced region, below the figure; its static text in the
// page should equal PHASES[0].text, which the script also writes at start.
// No address, host name beyond "vmh000" or secret appears in the drawing.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const k = await import(join(homedir(), ".claude/skills/anatomy/kit/iso-kit.mjs"));
const G = await import(join(homedir(), ".claude/skills/anatomy/kit/lathe.mjs"));
// resolve(), not join(cwd, …): RSI_PAGE may be an absolute path (a scratch copy for testing).
const PAGE = resolve(process.env.RSI_PAGE || "docs/rsi-proposal.html");

const WIDTH = 760;
const HEIGHT = 430;
const AZIMUTH = 56; // shows the long front side (+y), where the wheel's face, the dial and the labels are
const SELF = "docs/figures/hero-rsi.mjs";

// ---------- world layout (units ≈ px of the real bench; x left to right, y towards the viewer, z up) ----------
// Back row (−y): the frozen-core cabinet behind its guard plate (left), the gauge (right).
// Middle row (y ≈ 0): the coach and its carriage rail (left), the ratchet wheel on its upright (centre).
// Front row (+y): the rollback lever, the Touch ID pad and the sealed box of cases.
const PLATE = { x: -216, y: -94, w: 392, d: 160, r: 8 };
const PLATE_H = 10;
const FOOT_H = 5;

const CORE = { x: -196, y: -86, w: 140, d: 44, r: 2 }; // frozen core cabinet, front face at y = -42
const CORE_H = 104;
const GUARD = { x: -206, y: -33, w: 166, d: 3, r: 0.5 }; // guard plate between the coach's reach and the core
const GUARD_H = 50;

const WHEEL_C = [10, 62]; // the wheel's axle (x, z); the wheel's faces at y = ±WHEEL_T
const WHEEL_T = 5;
const TEETH = 20;
const R_TIP = 46;
const R_ROOT = 38.5;
const PITCH = (Math.PI * 2) / TEETH;
const BASE = { x: -8, y: -32, w: 36, d: 26, r: 2 }; // plinth under the upright
const BASE_H = 8;
const UPRIGHT = { x: 2, y: -25, w: 16, d: 12, r: 1 }; // the post that carries the axle and the pawl arm
const UPRIGHT_TOP = 142;
const ARM = { x: 2, y: -25, w: 16, d: 31, r: 1 }; // reaches forward over the wheel to the solenoid
const ARM_H = 6;
const SOL = [7, 0]; // solenoid can centre (x, y)
const SOL_Z = [126, UPRIGHT_TOP]; // can from z 126 to the arm: the lifted pawl stops just under its collar
// The pawl: a sliding bar whose wedge tip sits in the tooth gap at the top of the wheel, against a radial face.
const PAWL_LIFT = 8; // lifted clear of the tooth tips (tips reach z 108; the pawl's tip rests at 101)

// The candidate gear rides a carriage on a short rail; it meshes with the wheel's left side at GEAR_MESH.
const GEAR_TEETH = 12;
const GEAR_TIP = 13;
const GEAR_ROOT = 10.2;
const GEAR_MESH = WHEEL_C[0] - (R_ROOT + GEAR_TIP + 0.9); // gear centre x when meshed: its tips reach into the wheel's gap
const GEAR_REST = GEAR_MESH - 66; // gear centre x at rest, by the coach
const RAIL_Y = [-9, 4]; // two rails, 5 wide
const RAIL_FROM = -158;
const RAIL_TO = GEAR_MESH + 16;
const COACH = { x: -204, y: -17, w: 40, d: 34, r: 2 }; // the coach's motor box
const COACH_H = 34;

const GAUGE = { x: 100, y: -48, w: 60, d: 32, r: 2 }; // yardstick housing, dial on the front face (y = -16)
const GAUGE_H = 86;
const DIAL = [130, 50]; // dial centre (x, z)
const BEST = 62; // the previous best, on a 0-100 scale
const VAL_LOW = 16; // the needle at rest
const VAL_NEW = 76; // the candidate's held-out score
const BOX = { x: 102, y: 26, w: 54, d: 30, r: 2 }; // sealed cases
const BOX_H = 22;
const PAD = [64, 48]; // Touch ID pedestal centre
const LEVER_BLOCK = { x: -24, y: 30, w: 18, d: 14, r: 1.5 };
const LEVER_PIVOT = [-15, 37, 13];
const LEVER_LEN = 24;

// ---------- the cycle: one source for motion and readout ----------
// t in seconds within a 12.6 s loop. Each phase names: the carriage's gear x (gx), the needle value (v), the critic
// lamp (critic), the pad (pad), the pawl lift (lift 0..1), the wheel's advance (adv: 0 = this tooth, 1 = the next),
// the coach's crank turning (crank), data flowing in the cases cable (flow), the lever's canary twitch (canary),
// the coach's collecting lamp (collect), and the readout text.
const PHASES = [
  { at: 0.0, gx: GEAR_REST, v: VAL_LOW, critic: 0, pad: 0, lift: 0, adv: 0, crank: 0, flow: 0, canary: 0, collect: 1, text: "01 · failures and ratings collected" },
  { at: 1.8, gx: GEAR_MESH, v: VAL_LOW, critic: 0, pad: 0, lift: 0, adv: 0, crank: 1, flow: 0, canary: 0, collect: 0, text: "02 · the coach proposes a change" },
  { at: 3.6, gx: GEAR_MESH, v: VAL_NEW, critic: 0, pad: 0, lift: 0, adv: 0, crank: 0, flow: 1, canary: 0, collect: 0, text: "03 · measured on sealed cases" },
  { at: 5.4, gx: GEAR_MESH, v: VAL_NEW, critic: 1, pad: 0, lift: 0, adv: 0, crank: 0, flow: 0, canary: 0, collect: 0, text: "04 · the critic checks it" },
  { at: 6.9, gx: GEAR_MESH, v: VAL_NEW, critic: 1, pad: 1, lift: 1, adv: 0, crank: 0, flow: 0, canary: 0, collect: 0, text: "05 · the owner signs with touch id" },
  { at: 8.3, gx: GEAR_MESH, v: VAL_NEW, critic: 0, pad: 1, lift: 1, adv: 1, crank: 0, flow: 0, canary: 0, collect: 0, text: "06 · the ratchet clicks forward one tooth" },
  { at: 9.9, gx: GEAR_REST, v: VAL_NEW, critic: 0, pad: 0, lift: 0, adv: 1, crank: 0, flow: 0, canary: 1, collect: 0, text: "07 · live canary; rollback if it slips" },
];
const LOOP = 12.6;

// ---------- camera ----------
const P = k.fitProjection(
  [
    ...k.boxCorners(PLATE, -PLATE_H - FOOT_H, 0),
    ...k.boxCorners(CORE, 0, CORE_H + 2),
    ...k.boxCorners(UPRIGHT, 0, UPRIGHT_TOP + ARM_H + 2),
    ...k.boxCorners(ARM, UPRIGHT_TOP, UPRIGHT_TOP + ARM_H + 2),
    ...k.boxCorners(GAUGE, 0, GAUGE_H + 12),
  ],
  WIDTH,
  HEIGHT,
  { pad: 18, azimuth: AZIMUTH },
);
const at = (p) => k.iso(p, P);
const S = (paths, style) => k.solidSvg(paths, style);
const L = (d, style) => k.lineSvg(d, style);
const D = (points, style) => k.dotsSvg(points, style);
const T = (transform, text, style) => k.faceTextSvg(transform, text.toLowerCase(), style); // labels are lower-case mono
const byDepth = (pts) => [...pts].sort((a, b) => k.depthOf([a[0], a[1], 0], P) - k.depthOf([b[0], b[1], 0], P));
const front = (plan) => plan.y + plan.d; // the +y face
const end = (plan) => plan.x + plan.w; // the +x face
const box = (pts) => k.pathOf(pts.map(at), true); // a closed outline through world points
const V = G.viewOf(P);
const LIGHT = G.lightOf(P);
const ALONG_Y = (x, y, z) => G.frameOf([x, y, z], [0, 1, 0], [1, 0, 0], [0, 0, 1]); // angle 0 → +x, 90° → +z
const ALONG_X = (x, y, z) => G.frameOf([x, y, z], [1, 0, 0], [0, 1, 0], [0, 0, 1]);

// A prism of any (also concave) outline in the x-z plane, extruded along y from y0 to y1, shaded by the kit's light.
// The kit's own prisms are convex only, and a toothed wheel is not: so the visible side quads are painted one by one
// in depth order (far first), each with its own edges, and the front cap (y1, which faces the viewer) goes on top.
// A nearer side quad's fill covers the edges of a farther one, so the teeth's own painter's order comes out right.
function prismY(ring, y0, y1, { tone = "mid", lit = false, inner = "" } = {}) {
  const area = ring.reduce((s, [x0, z0], i) => { const [x1, z1] = ring[(i + 1) % ring.length]; return s + (x0 * z1 - x1 * z0); }, 0);
  const pts = area > 0 ? ring : [...ring].reverse(); // counter-clockwise in (x right, z up)
  const n = pts.length;
  const backP = pts.map(([x, z]) => at([x, y0, z]));
  const frontP = pts.map(([x, z]) => at([x, y1, z]));
  const sides = [];
  for (let j = 0; j < n; j++) {
    const [x0, z0] = pts[j], [x1, z1] = pts[(j + 1) % n];
    const normal = G.unit3([z1 - z0, 0, -(x1 - x0)]); // outward, for a counter-clockwise ring
    sides.push({ j, normal, visible: G.dot3(normal, V) > 1e-6, depth: k.depthOf([(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], P) });
  }
  const cls = (normal) => { const b = G.bandOf(G.dot3(normal, LIGHT)); return b >= 4 ? 'class="iso-top"' : `class="iso-shade" data-shade="${b}"`; };
  const out = [];
  for (const s of sides.filter((q) => q.visible).sort((a, b) => a.depth - b.depth)) {
    const j = s.j, m = (j + 1) % n;
    out.push(`<path ${cls(s.normal)} d="${k.pathOf([frontP[j], frontP[m], backP[m], backP[j]], true)}"/>`);
    // the far edge is silhouette; an axial edge is a crease when the neighbouring side is visible too, else silhouette
    const edges = [k.pathOf([backP[j], backP[m]])], creases = [];
    (sides[(j + n - 1) % n].visible ? creases : edges).push(k.pathOf([frontP[j], backP[j]]));
    (sides[m].visible ? creases : edges).push(k.pathOf([frontP[m], backP[m]]));
    if (creases.length) out.push(`<path class="iso-line iso-crease" data-tone="faint" d="${creases.join("")}"/>`);
    out.push(`<path class="iso-line iso-edge" data-tone="${tone}" d="${edges.join("")}"/>`);
  }
  out.push(`<path ${cls([0, 1, 0])} d="${k.pathOf(frontP, true)}"/>`);
  out.push(inner);
  const capEdge = [], capCrease = [];
  for (let j = 0; j < n; j++) (sides[j].visible ? capCrease : capEdge).push(k.pathOf([frontP[j], frontP[(j + 1) % n]]));
  out.push(`<path class="iso-line iso-crease" data-tone="faint" d="${capCrease.join("")}"/>`);
  out.push(`<path class="iso-line iso-edge" data-tone="${tone}" d="${capEdge.join("")}"/>`);
  return `<g class="iso-solid"${lit ? " data-lit" : ""}>${out.join("")}</g>`;
}

// ---------- parts ----------
function bench() {
  const out = [`<path class="iso-halo" d="${k.haloOf(PLATE, -PLATE_H - FOOT_H, PLATE_H, P)}"/>`];
  for (const [x, y] of byDepth(k.corners(PLATE, 22))) {
    out.push(S(k.cylinder(x, y, 7, -PLATE_H - FOOT_H, 1.6, P, 28), { tone: "lo" }));
    out.push(S(k.cylinder(x, y, 5.4, -PLATE_H - FOOT_H + 1.6, FOOT_H - 1.6, P, 28), { tone: "mid" }));
  }
  out.push(S(k.slabOf(PLATE, -PLATE_H, PLATE_H, P, 8, 1.6), { tone: "mid" }));
  out.push(L(k.planOutline(k.insetPlan(PLATE, 5), 0, P), { tone: "lo" }));
  const screws = k.corners(PLATE, 10);
  out.push(L(screws.map(([x, y]) => k.ring(x, y, 2.2, 0, P, 16)).join(""), { tone: "lo" }));
  out.push(D(screws.map(([x, y]) => at([x, y, 0])), { size: 0.5 }));
  // ruler strip along the front edge, between the label plate and the pad
  const strip = { x: -128, y: front(PLATE) - 13, w: 166, d: 7, r: 1 };
  out.push(S(k.slabOf(strip, 0, 0.6, P, 3), { tone: "lo", crease: "none" }));
  const ticks = k.topTicks(strip.x + 4, strip.x + strip.w - 4, 5, 5, strip.y + 0.8, 0.6, [2, 3.8], P);
  out.push(L(ticks.minor, { tone: "lo" }), L(ticks.major, { tone: "mid" }));
  out.push(D([at([strip.x + 2, strip.y + 3.5, 0.6]), at([strip.x + strip.w - 2, strip.y + 3.5, 0.6])], { size: 0.45 }));
  // label plate, front left: engraved name and two rule lines
  const label = { x: -202, y: front(PLATE) - 22, w: 66, d: 15, r: 1 };
  out.push(S(k.slabOf(label, 0, 0.8, P, 3, 0.3), { tone: "mid", crease: "none" }));
  out.push(T(k.topMatrix([label.x + 4, label.y + 6], 0.8, P, "x"), "improvement ratchet", { size: 3.1, tone: "hi" }));
  for (const [i, w] of [[0, 46], [1, 36]]) out.push(L(k.lineOnTop([label.x + 4, label.y + 9 + i * 2.6], [label.x + 4 + w, label.y + 9 + i * 2.6], 0.8, P), { tone: "faint", free: true }));
  out.push(D(k.corners(label, 2).map(([x, y]) => at([x, y, 0.8])), { size: 0.4 }));
  return out.join("");
}

// The frozen core: a tall cabinet of five drawers (broker, approvals, audit, guard, scorer), locked and banded.
function core() {
  const out = [`<path class="iso-halo" d="${k.haloOf(CORE, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(CORE, 0, CORE_H, P, 3, 1), { tone: "mid", inner: L(k.sideSeam(CORE, 8, P, 3), { tone: "lo" }) }));
  const fy = front(CORE);
  const names = ["broker", "approvals", "audit", "guard", "scorer"];
  const w = (CORE.w - 12) / names.length;
  names.forEach((name, i) => {
    const x0 = CORE.x + 6 + i * w + 1, x1 = x0 + w - 2, z0 = 56, z1 = 88;
    out.push(L(box([[x0, fy, z0], [x1, fy, z0], [x1, fy, z1], [x0, fy, z1]]), { tone: "mid" }));
    // label frame and pull on each drawer
    const lx = (x0 + x1) / 2;
    out.push(L(box([[lx - 9, fy, 79], [lx + 9, fy, 79], [lx + 9, fy, 85], [lx - 9, fy, 85]]), { tone: "lo" }));
    out.push(T(k.sideMatrix([lx, fy], 83.2, P, "left"), name, { size: 2.6, tone: "hi", anchor: "middle" }));
    out.push(S(k.slabOf({ x: lx - 5, y: fy, w: 10, d: 2.2, r: 0.8 }, 66, 3, P, 2), { tone: "mid", crease: "none" }));
    out.push(D([at([lx - 3.5, fy + 2.2, 67.5]), at([lx + 3.5, fy + 2.2, 67.5])], { size: 0.35 }));
  });
  // title band across the top of the front, with screws
  out.push(L(k.sideSeam(CORE, 92, P, 3), { tone: "lo" }));
  out.push(T(k.sideMatrix([CORE.x + 8, fy], 99, P, "left"), "frozen core", { size: 4.4, tone: "hi" }));
  out.push(T(k.sideMatrix([end(CORE) - 8, fy], 99, P, "left"), "no write path", { size: 2.6, tone: "mid", anchor: "end" }));
  out.push(D([[CORE.x + 4, 96], [end(CORE) - 4, 96], [CORE.x + 4, 52], [end(CORE) - 4, 52]].map(([x, z]) => at([x, fy, z])), { size: 0.45 }));
  out.push(L(k.sideSeam(CORE, 52, P, 3), { tone: "lo" }));
  // locking bar down the +x end, with a hasp and padlock
  const ex = end(CORE);
  out.push(S(k.slabOf({ x: ex, y: CORE.y + 18, w: 2, d: 6, r: 0.5 }, 10, CORE_H - 20, P, 2), { tone: "mid", crease: "none" }));
  out.push(S(k.slabOf({ x: ex, y: CORE.y + 14, w: 3.2, d: 14, r: 1 }, 52, 12, P, 2, 0.3), { tone: "hi", crease: "lo" }));
  out.push(L(k.sideRing([ex + 3.2, CORE.y + 21, 58], 1.4, "x", P, 12), { tone: "lo" }));
  out.push(D([at([ex + 2, CORE.y + 18, 12]), at([ex + 2, CORE.y + 18, CORE_H - 12])], { size: 0.45 }));
  // vents on the end: closed slots
  for (let z = 22; z <= 40; z += 6) out.push(L(k.pathOf([at([ex, CORE.y + 30, z]), at([ex, CORE.y + 40, z]), at([ex, CORE.y + 40, z + 2]), at([ex, CORE.y + 30, z + 2])], true), { tone: "lo" }));
  // top: frost-proof lid seam and hatch screws
  const hatch = k.insetPlan(CORE, 8);
  out.push(L(k.planOutline(hatch, CORE_H, P, 2), { tone: "lo" }));
  out.push(D(k.corners(hatch, 3).map(([x, y]) => at([x, y, CORE_H])), { size: 0.45 }));
  return out.join("");
}

// The guard plate: a perforated sheet on posts between the coach's carriage and the core. Nothing that moves on
// the bench reaches past it.
function guard() {
  const out = [];
  const fy = front(GUARD);
  for (const x of [GUARD.x + 4, end(GUARD) - 10]) {
    out.push(S(k.slabOf({ x, y: GUARD.y - 6, w: 6, d: 6, r: 0.6 }, 0, GUARD_H + 2, P, 2, 0.3), { tone: "mid" }));
  }
  out.push(S(k.slabOf(GUARD, 0, GUARD_H, P, 2, 0.3), { tone: "mid" }));
  // perforation field on the front face, a frame around it, and a hazard band along the top
  const holes = [];
  // the field leaves a blank panel for the engraved name (below the gear's path, clear of the coach)
  const blank = (x, z) => x > GUARD.x + 46 && x < GUARD.x + 72 && z > 16 && z < 28;
  for (let x = GUARD.x + 16; x <= end(GUARD) - 18; x += 5) for (let z = 8; z <= GUARD_H - 16; z += 5) if (!blank(x, z)) holes.push(at([x, fy, z]));
  out.push(D(holes, { size: 0.55, tone: "lo" }));
  out.push(L(box([[GUARD.x + 12, fy, 4], [end(GUARD) - 14, fy, 4], [end(GUARD) - 14, fy, GUARD_H - 3], [GUARD.x + 12, fy, GUARD_H - 3]]), { tone: "lo" }));
  const marks = [];
  for (let x = GUARD.x + 13; x < end(GUARD) - 19; x += 6) marks.push(k.segment([x, fy, GUARD_H - 9], [x + 4, fy, GUARD_H - 3], P));
  out.push(L(marks.join(""), { tone: "lo" }));
  out.push(L(k.segment([GUARD.x + 12, fy, GUARD_H - 9], [end(GUARD) - 14, fy, GUARD_H - 9], P), { tone: "mid" }));
  out.push(L(box([[GUARD.x + 48, fy, 17], [GUARD.x + 72, fy, 17], [GUARD.x + 72, fy, 26], [GUARD.x + 48, fy, 26]]), { tone: "lo" }));
  out.push(T(k.sideMatrix([GUARD.x + 60, fy], 20.4, P, "left"), "guard plate", { size: 2.8, tone: "hi", anchor: "middle" }));
  return out.join("");
}

// The yardstick: a dial gauge on a housing. The face, scale, previous-best mark and hub are static; the needle is
// drawn live (its two ends computed in the page). The critic's lamp sits on top.
function gauge() {
  const out = [`<path class="iso-halo" d="${k.haloOf(GAUGE, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(GAUGE, 0, GAUGE_H, P, 4, 1), { tone: "mid", inner: L(k.sideSeam(GAUGE, 10, P, 4), { tone: "lo" }) }));
  const fy = front(GAUGE);
  const F = ALONG_Y(DIAL[0], fy, DIAL[1]);
  out.push(S(G.disc(0, 2.4, 26, F, P), { tone: "mid" })); // bezel
  out.push(L(k.sideRing([DIAL[0], fy + 2.4, DIAL[1]], 24, "y", P, 64), { tone: "lo" }));
  out.push(S(G.disc(2.4, 2.9, 21.5, F, P), { tone: "hi" })); // dial plate
  const face = fy + 2.9;
  const ang = (v) => ((225 - 2.7 * v) * Math.PI) / 180;
  const pt = (v, r) => [DIAL[0] + r * Math.cos(ang(v)), face, DIAL[1] + r * Math.sin(ang(v))];
  const minor = [], major = [];
  for (let v = 0; v <= 100; v += 2) (v % 10 === 0 ? major : minor).push(k.segment(pt(v, v % 10 === 0 ? 15.5 : 17.2), pt(v, 19.2), P));
  out.push(L(minor.join(""), { tone: "lo" }), L(major.join(""), { tone: "mid" }));
  // scale arc the ticks hang from
  const arc = [];
  for (let v = 0; v <= 100; v += 2) arc.push(at(pt(v, 19.2)));
  out.push(L(k.pathOf(arc), { tone: "mid" }));
  // the previous best: a lime wedge on the scale, and its band from there to full scale
  const best = [];
  for (let v = BEST; v <= 100; v += 2) best.push(at(pt(v, 19.2)));
  out.push(`<path class="iso-line" data-tone="lit" style="stroke-width:1.4" d="${k.pathOf(best)}"/>`);
  out.push(`<path class="iso-line" data-tone="lit" style="stroke-width:1.6" d="${k.segment(pt(BEST, 13.5), pt(BEST, 19.2), P)}"/>`);
  out.push(T(k.sideMatrix([DIAL[0], face], DIAL[1] - 7, P, "left"), "held-out", { size: 2.3, tone: "mid", anchor: "middle" }));
  out.push(`<path data-part="needle" class="iso-line" data-tone="hi" data-free="start" style="stroke-width:1.3" d="${k.segment(pt(VAL_LOW, -4), pt(VAL_LOW, 17), P)}"/>`);
  out.push(S(G.disc(2.9, 4.2, 2.4, F, P), { tone: "hi" })); // needle hub
  out.push(D([at([DIAL[0], face + 1.3, DIAL[1]])], { size: 0.6, tone: "lo" }));
  // name plate above the dial, screws at the face corners
  out.push(T(k.sideMatrix([DIAL[0], fy], GAUGE_H - 7, P, "left"), "yardstick", { size: 4, tone: "hi", anchor: "middle" }));
  out.push(D([[GAUGE.x + 5, 18], [end(GAUGE) - 5, 18], [GAUGE.x + 5, GAUGE_H - 4], [end(GAUGE) - 5, GAUGE_H - 4]].map(([x, z]) => at([x, fy, z])), { size: 0.45 }));
  // range switch and a cable gland at the bottom of the face
  out.push(S(G.disc(0, 2, 3.2, ALONG_Y(GAUGE.x + 12, fy, 12), P), { tone: "mid" }));
  out.push(L(G.ribsOf(ALONG_Y(GAUGE.x + 12, fy, 12), 0, 2, 3.2, 14, P), { tone: "lo" }));
  out.push(S(G.disc(0, 2.4, 2.6, ALONG_Y(DIAL[0], fy, 6), P), { tone: "mid" }));
  // vents on the +x end, and the critic's label there
  const ex = end(GAUGE);
  for (let z = 26; z <= 50; z += 6) out.push(L(k.pathOf([at([ex, GAUGE.y + 6, z]), at([ex, GAUGE.y + 18, z]), at([ex, GAUGE.y + 18, z + 2]), at([ex, GAUGE.y + 6, z + 2])], true), { tone: "lo" }));
  out.push(T(k.sideMatrix([ex, GAUGE.y + 26], GAUGE_H - 8, P, "right"), "critic", { size: 3, tone: "hi" }));
  // the critic's lamp on the top: base, guard ring, lens and its light
  const [lx, ly] = [end(GAUGE) - 16, GAUGE.y + 16]; // inside the top's inset line
  out.push(S(k.cylinder(lx, ly, 7, GAUGE_H, 3, P, 32, 0.5), { tone: "mid" }));
  out.push(S(k.cylinder(lx, ly, 4.6, GAUGE_H + 3, 5, P, 32), { tone: "hi", crease: "lo" }));
  out.push(`<path data-part="lens" class="iso-line" data-tone="lo" d="${k.ring(lx, ly, 3, GAUGE_H + 8, P, 24)}"/>`);
  out.push(`<g data-part="lamp">${D([at([lx, ly, GAUGE_H + 8])], { size: 1.6, tone: "lo" })}</g>`);
  out.push(L(k.planOutline(k.insetPlan(GAUGE, 7), GAUGE_H, P, 3), { tone: "lo" }));
  return out.join("");
}

// The sealed box of held-out cases: banded corners, a lid seam, a padlock on the front and a seal on the lid.
function sealedBox() {
  const out = [`<path class="iso-halo" d="${k.haloOf(BOX, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(BOX, 0, BOX_H, P, 3, 0.8), { tone: "mid", inner: L(k.sideSeam(BOX, 16, P, 3), { tone: "lo" }) }));
  const fy = front(BOX), ex = end(BOX);
  // corner bands on the two visible vertical edges
  for (const [x, y] of [[ex, fy]]) out.push(L(k.rise([x - 4, y], 0.6, BOX_H - 0.6, P) + k.rise([x, y - 4], 0.6, BOX_H - 0.6, P), { tone: "lo" }));
  out.push(L(k.rise([BOX.x + 4, fy], 0.6, BOX_H - 0.6, P), { tone: "lo" }));
  // hasp plate, lock body and shackle on the front
  const cx = BOX.x + BOX.w / 2;
  out.push(S(k.slabOf({ x: cx - 4, y: fy, w: 8, d: 0.8, r: 0.3 }, 11, 5.5, P, 2), { tone: "mid", crease: "none" }));
  const shackle = [];
  for (let i = 0; i <= 12; i++) { const a = (Math.PI * i) / 12; shackle.push(at([cx + 2.6 * Math.cos(a), fy + 2.2, 10 + 3.2 * Math.sin(a)])); }
  out.push(`<path class="iso-line" data-tone="hi" style="stroke-width:1.2" d="${k.pathOf(shackle)}"/>`);
  out.push(S(k.slabOf({ x: cx - 4.4, y: fy + 0.8, w: 8.8, d: 3, r: 1 }, 3, 8, P, 2, 0.3), { tone: "hi", crease: "lo" }));
  out.push(L(k.segment([cx, fy + 3.8, 6.4], [cx, fy + 3.8, 4.6], P), { tone: "lo" }));
  out.push(D([at([cx, fy + 3.8, 6.8])], { size: 0.5, tone: "lo" }));
  out.push(T(k.sideMatrix([BOX.x + 4, fy], 20, P, "left"), "sealed cases", { size: 2.5, tone: "hi" }));
  out.push(D([[BOX.x + 2.4, 2], [ex - 2.4, 2]].map(([x, z]) => at([x, fy, z])), { size: 0.4 }));
  // the seal on the lid: a pressed disc with a ring
  const [sx, sy] = [ex - 13, BOX.y + 12];
  out.push(S(k.cylinder(sx, sy, 5, BOX_H, 1, P, 32, 0.4), { tone: "hi", crease: "lo" }));
  out.push(L(k.ring(sx, sy, 3.4, BOX_H + 1, P, 28), { tone: "mid" }));
  out.push(D([at([sx, sy, BOX_H + 1])], { size: 0.6, tone: "mid" }));
  out.push(L(k.planOutline(k.insetPlan(BOX, 4), BOX_H, P, 3), { tone: "faint" }));
  return out.join("");
}

// The cable from the sealed box to the gauge, along the bench; a lit overlay flows while the cases are read.
function casesCable() {
  const a = at([BOX.x + 14, BOX.y, 3]), b = at([GAUGE.x + 30, front(GAUGE), 3.6]);
  const via = [at([BOX.x + 14, BOX.y - 8, 0.6]), at([GAUGE.x + 30, front(GAUGE) + 6, 0.6])];
  return k.wireSvg(a, b, { via, tone: "mid" }) + `<path data-part="flow" class="iso-line" data-tone="lit" data-flow style="opacity:0" d="${k.pathOf([a, ...via, b])}"/>`;
}

// The upright: plinth, post, a terminal block and the wire from the Touch ID pad that climbs to the solenoid.
function upright() {
  const out = [`<path class="iso-halo" d="${k.haloOf(BASE, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(BASE, 0, BASE_H, P, 3, 0.6), { tone: "mid" }));
  out.push(D(k.corners(BASE, 3).map(([x, y]) => at([x, y, BASE_H])), { size: 0.45 }));
  out.push(S(k.slabOf(UPRIGHT, BASE_H, UPRIGHT_TOP - BASE_H, P, 2, 0.5), { tone: "mid" }));
  // a slot down the +x face, a gusset at its foot
  out.push(L(k.rise([end(UPRIGHT), UPRIGHT.y + 3], BASE_H + 6, UPRIGHT_TOP - 6, P), { tone: "lo" }));
  out.push(D([at([end(UPRIGHT), UPRIGHT.y + 3, BASE_H + 6]), at([end(UPRIGHT), UPRIGHT.y + 3, UPRIGHT_TOP - 6])], { size: 0.45 }));
  return out.join("");
}

// The pad's wire: from the pad's back, along the bench right of the wheel, up the plinth and the post's +x face, to
// the arm (its last stretch, on the arm, is drawn after the arm). It is drawn before the wheel, which hides it.
const WIRE_Y = UPRIGHT.y + 8;
function padWireLow() {
  const pts = [[PAD[0], PAD[1] - 11, 2], [PAD[0], PAD[1] - 16, 0.6], [62, WIRE_Y, 0.6], [end(BASE), WIRE_Y, 0.6], [end(BASE), WIRE_Y, BASE_H], [end(UPRIGHT), WIRE_Y, BASE_H], [end(UPRIGHT), WIRE_Y, UPRIGHT_TOP]].map(at);
  const d = k.pathOf(pts);
  return `<g class="iso-wire" data-tone="mid">${L(d, { tone: "mid" })}<circle class="iso-wire-end" cx="${pts[0][0].toFixed(1)}" cy="${pts[0][1].toFixed(1)}" r="1.2"/></g>` +
    `<path data-part="padflow" class="iso-line" data-tone="lit" data-flow style="opacity:0" d="${d}"/>`;
}
function padWireHigh() {
  const pts = [[end(ARM), WIRE_Y, UPRIGHT_TOP], [end(ARM), WIRE_Y, UPRIGHT_TOP + 3], [end(ARM), SOL[1] - 2, UPRIGHT_TOP + 3]].map(at);
  return `<g class="iso-wire" data-tone="mid">${L(k.pathOf(pts), { tone: "mid" })}<circle class="iso-wire-end" cx="${pts[2][0].toFixed(1)}" cy="${pts[2][1].toFixed(1)}" r="1.2"/></g>`;
}

// The coach: a motor box with a crank on its face, a tray of failure and rating cards on top, and a lamp that blinks
// while it collects. Its lead screw runs along the rail to the carriage.
function coach() {
  const out = [`<path class="iso-halo" d="${k.haloOf(COACH, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(COACH, 0, COACH_H, P, 3, 0.8), { tone: "mid", inner: L(k.sideSeam(COACH, 6, P, 3), { tone: "lo" }) }));
  const fy = front(COACH), ex = end(COACH);
  out.push(T(k.sideMatrix([COACH.x + 5, fy], 15, P, "left"), "coach", { size: 4, tone: "hi" }));
  out.push(T(k.sideMatrix([COACH.x + 5, fy], 10, P, "left"), "reads failures, ratings", { size: 2.2, tone: "mid" }));
  // crank: a boss on the face, the arm and its handle drawn live
  const F = ALONG_Y(COACH.x + 28, fy, 22);
  out.push(S(G.disc(0, 2, 6, F, P), { tone: "mid" }));
  out.push(L(G.ribsOf(F, 0, 2, 6, 24, P), { tone: "lo" }));
  out.push(S(G.disc(2, 3, 2.4, F, P), { tone: "hi" }));
  out.push(`<path data-part="crank" class="iso-line" data-tone="hi" style="stroke-width:1.6" d="${k.segment([COACH.x + 28, fy + 3, 22], [COACH.x + 28 + 8, fy + 3, 22], P)}"/>`);
  out.push(D([at([COACH.x + 28, fy + 3, 22])], { size: 0.9, tone: "hi" }));
  out.push(`<g data-part="crank-knob">${D([at([COACH.x + 36, fy + 3, 22])], { size: 1.5, tone: "hi" })}</g>`);
  // the collecting lamp
  out.push(S(G.disc(0, 1, 2.2, ALONG_Y(COACH.x + 8, fy, 26), P), { tone: "mid" }));
  out.push(`<g data-part="collect">${D([at([COACH.x + 8, fy + 1, 26])], { size: 1.1, tone: "lo" })}</g>`);
  // vents on the +x end: closed slots, above where the lead screw leaves
  for (let z = 14; z <= 28; z += 5) out.push(L(k.pathOf([at([ex, COACH.y + 6, z]), at([ex, COACH.y + 16, z]), at([ex, COACH.y + 16, z + 1.6]), at([ex, COACH.y + 6, z + 1.6])], true), { tone: "lo" }));
  // tray of failures and ratings on top: a shallow tray, cards standing in it
  const tray = { x: COACH.x + 6, y: COACH.y + 5, w: 28, d: 24, r: 1 };
  out.push(S(k.slabOf(tray, COACH_H, 3, P, 2, 0.4), { tone: "lo" }));
  for (let i = 0; i < 5; i++) {
    const cx = tray.x + 4 + i * 4.6;
    out.push(S(k.slabOf({ x: cx, y: tray.y + 3, w: 1.2, d: 18, r: 0.3 }, COACH_H + 3, 7 + (i % 2) * 2, P, 2), { tone: "hi", crease: "lo" }));
  }
  return out.join("");
}

function rails() {
  const out = [];
  for (const y of RAIL_Y) {
    out.push(S(k.slabOf({ x: RAIL_FROM, y, w: RAIL_TO - RAIL_FROM, d: 5, r: 1 }, 0, 3, P, 3, 0.4), { tone: "mid" }));
    const bolts = [];
    for (let x = RAIL_FROM + 8; x < RAIL_TO - 4; x += 24) bolts.push(at([x, y + 2.5, 3]));
    out.push(D(bolts, { size: 0.4 }));
  }
  // the lead screw from the coach to the end stop, between the rails, with its thread as rings
  const F = ALONG_X(end(COACH), (RAIL_Y[0] + RAIL_Y[1] + 5) / 2, 6);
  const len = RAIL_TO - end(COACH);
  out.push(S(G.disc(0, len, 1.6, F, P), { tone: "mid" }));
  const threads = [];
  for (let s = 3; s < len - 2; s += 2.2) threads.push(G.arcOf(F, s, 1.6, P));
  out.push(L(threads.join(""), { tone: "lo" }));
  return out.join("");
}

// The rail's end stop: nearer the viewer than the carriage that docks against it, so it is painted after it.
function endStop() {
  return S(k.slabOf({ x: RAIL_TO, y: RAIL_Y[0] - 3, w: 5, d: RAIL_Y[1] - RAIL_Y[0] + 11, r: 1.2 }, 0, 11, P, 3, 0.5), { tone: "mid" }) +
    D([at([RAIL_TO + 2.5, RAIL_Y[0], 11]), at([RAIL_TO + 2.5, RAIL_Y[1] + 5, 11])], { size: 0.45 });
}

// A toothed outline in the x-z plane. ratchet: sawtooth (a slope then a radial drop); otherwise symmetric spur teeth.
function teethRing(cx, cz, n, rTip, rRoot, phase, ratchet) {
  const ring = [];
  const p = (Math.PI * 2) / n;
  for (let i = 0; i < n; i++) {
    const a = phase + i * p;
    if (ratchet) {
      // root at a, slope rising (counter-clockwise) to the tip just before the next root, then a radial drop
      for (let s = 0; s <= 3; s++) { const t = s / 3; const a1 = a + t * p * 0.92; const r = rRoot + (rTip - rRoot) * Math.pow(t, 0.8); ring.push([cx + r * Math.cos(a1), cz + r * Math.sin(a1)]); }
      const a2 = a + p * 0.97;
      ring.push([cx + rTip * Math.cos(a2), cz + rTip * Math.sin(a2)]);
    } else {
      for (const [f, r] of [[0, rRoot], [0.18, rRoot], [0.32, rTip], [0.68, rTip], [0.82, rRoot]]) ring.push([cx + r * Math.cos(a + f * p), cz + r * Math.sin(a + f * p)]);
    }
  }
  return ring;
}

// One picture of the ratchet wheel at a rotation (in teeth; positive = forward = clockwise seen from the front).
// The wheel has 20-fold symmetry, so after one whole tooth the picture is the same as at 0: the page cycles a few
// pre-built frames and never rewinds.
const WHEEL_FRAMES = [-0.07, 0, 0.25, 0.5, 0.75]; // a click is quick: four steps per tooth read as one snap
function wheelAt(turn) {
  const [cx, cz] = WHEEL_C;
  const phase = Math.PI / 2 - turn * PITCH; // a root sits at the top (90°) at rest: the pawl's gap
  const F = ALONG_Y(cx, WHEEL_T, cz);
  const inner = [];
  // a ring groove, one tick per tooth, a ring of 20 lightening holes, and the boss ring
  inner.push(L(G.circleOf(F, 0, 34, P), { tone: "lo" }));
  const ticks = [];
  for (let i = 0; i < TEETH; i++) {
    const a = phase + (i + 0.5) * PITCH;
    ticks.push(k.segment([cx + 31 * Math.cos(a), WHEEL_T, cz + 31 * Math.sin(a)], [cx + 34 * Math.cos(a), WHEEL_T, cz + 34 * Math.sin(a)], P));
  }
  inner.push(L(ticks.join(""), { tone: "lo" }));
  const holes = [];
  for (let i = 0; i < TEETH; i++) {
    const a = phase + i * PITCH;
    holes.push(k.sideRing([cx + 24 * Math.cos(a), WHEEL_T, cz + 24 * Math.sin(a)], 2.2, "y", P, 14));
  }
  inner.push(L(holes.join(""), { tone: "mid" }));
  inner.push(L(G.circleOf(F, 0, 17, P), { tone: "mid" }), L(G.circleOf(F, 0, 15.6, P), { tone: "faint" }));
  return prismY(teethRing(cx, cz, TEETH, R_TIP, R_ROOT, phase, true), -WHEEL_T, WHEEL_T, { tone: "hi", inner: inner.join("") });
}

function axle() {
  const F = ALONG_Y(WHEEL_C[0], front(UPRIGHT), WHEEL_C[1]);
  return S(G.disc(0, front(UPRIGHT) * -1 - WHEEL_T + 0.1, 4.2, F, P), { tone: "mid" });
}

// The fixed hub on the front of the wheel: a bearing cap with six screws and the axle nut. It does not turn.
function hub() {
  const F = ALONG_Y(WHEEL_C[0], WHEEL_T, WHEEL_C[1]);
  const out = [S(G.disc(0, 2.4, 11, F, P), { tone: "mid" })];
  out.push(D(G.dotsOf(G.frameOf([WHEEL_C[0], WHEEL_T + 2.4, WHEEL_C[1]], [0, 1, 0], [1, 0, 0], [0, 0, 1]), 0, 8.2, 6, P, { all: true }), { size: 0.5, tone: "mid" }));
  const hex = Array.from({ length: 6 }, (_, i) => [WHEEL_C[0] + 5 * Math.cos(i * Math.PI / 3 + Math.PI / 6), WHEEL_C[1] + 5 * Math.sin(i * Math.PI / 3 + Math.PI / 6)]);
  out.push(prismY(hex, WHEEL_T + 2.4, WHEEL_T + 5.4, { tone: "hi" }));
  out.push(L(k.sideRing([WHEEL_C[0], WHEEL_T + 5.4, WHEEL_C[1]], 2, "y", P, 16), { tone: "lo" }));
  return out.join("");
}

// The pawl: a bar with a wedge tip, sliding in z under the solenoid; its rod enters the can. Built at rest.
function pawl() {
  const tipX = WHEEL_C[0] - 0.4; // just left of the radial face at the top
  const zRoot = WHEEL_C[1] + R_ROOT;
  const top = zRoot + 16;
  const ring = [[tipX - 8.5, zRoot + 5], [tipX, zRoot + 0.6], [tipX, top], [tipX - 8.5, top]];
  const inner = L(k.segment([tipX - 8.5, WHEEL_T, top - 4], [tipX, WHEEL_T, top - 4], P), { tone: "lo" });
  const out = [prismY(ring, -WHEEL_T, WHEEL_T, { tone: "hi", inner })];
  out.push(S(k.cylinder(SOL[0], SOL[1], 1.8, top, SOL_Z[0] - top + 1, P, 16), { tone: "mid" }));
  out.push(D([at([tipX - 4.2, WHEEL_T, top - 8])], { size: 0.6, tone: "mid" }));
  return out.join("");
}

function solenoid() {
  const out = [S(k.cylinder(SOL[0], SOL[1], 6.4, SOL_Z[0], SOL_Z[1] - SOL_Z[0], P, 40, 0.4), { tone: "mid" })];
  // winding bands around the can, and its collar
  for (const z of [SOL_Z[0] + 3, SOL_Z[0] + 6, SOL_Z[0] + 9]) out.push(L(k.sideArc(SOL[0], SOL[1], 6.4, z, P, 28), { tone: "lo" }));
  out.push(S(k.cylinder(SOL[0], SOL[1], 4, SOL_Z[0] - 1.4, 1.4, P, 28), { tone: "mid" }));
  return out.join("");
}

function arm() {
  const out = [S(k.slabOf(ARM, UPRIGHT_TOP, ARM_H, P, 2, 0.5), { tone: "mid" })];
  out.push(D([at([ARM.x + 3, ARM.y + 3, UPRIGHT_TOP + ARM_H]), at([end(ARM) - 3, ARM.y + 3, UPRIGHT_TOP + ARM_H]), at([SOL[0], SOL[1], UPRIGHT_TOP + ARM_H])], { size: 0.45 }));
  out.push(L(k.ring(SOL[0], SOL[1], 3, UPRIGHT_TOP + ARM_H, P, 16), { tone: "lo" }));
  out.push(T(k.sideMatrix([ARM.x + 1, front(ARM)], UPRIGHT_TOP + 4.3, P, "left"), "pawl lock", { size: 2.8, tone: "hi" }));
  return out.join("");
}

// The candidate: a lit spur gear on a yoke post, on a carriage that the lead screw drives. Built at x = 0, moved.
function carriage() {
  const out = [`<path class="iso-halo" d="${k.haloOf({ x: -12, y: RAIL_Y[0] - 2, w: 24, d: RAIL_Y[1] - RAIL_Y[0] + 9, r: 2 }, 3, 0.1, P)}" style="filter:blur(4px)"/>`];
  const car = { x: -12, y: RAIL_Y[0] - 2, w: 24, d: RAIL_Y[1] - RAIL_Y[0] + 9, r: 2 };
  out.push(S(k.slabOf(car, 3, 6, P, 3, 0.5), { tone: "mid" }));
  out.push(D(k.corners(car, 2.5).map(([x, y]) => at([x, y, 9])), { size: 0.4, tone: "lo" }));
  // the yoke post behind the gear, and the axle stub
  out.push(S(k.slabOf({ x: -3, y: -12, w: 6, d: 6, r: 0.6 }, 9, WHEEL_C[1] + 4 - 9, P, 2, 0.3), { tone: "mid" }));
  out.push(S(G.disc(0, 6.4, 2.2, ALONG_Y(0, -6, WHEEL_C[1]), P), { tone: "mid" }));
  const ring = teethRing(0, WHEEL_C[1], GEAR_TEETH, GEAR_TIP, GEAR_ROOT, 0.12, false);
  const F = ALONG_Y(0, 4, WHEEL_C[1]);
  const inner = L(G.circleOf(F, 0, 7, P), { tone: "lo" }) + D(G.dotsOf(F, 0, 5, 4, P, { all: true }), { size: 0.45, tone: "lo" });
  out.push(prismY(ring, -4, 4, { tone: "hi", lit: true, inner }));
  out.push(S(G.disc(4, 5.4, 2.4, ALONG_Y(0, 0, WHEEL_C[1]), P), { tone: "mid" }));
  return out.join("");
}

// The rollback lever: a block with a quadrant slot and a lever whose rod is drawn live; the knob moves with it.
function leverBlock() {
  const out = [`<path class="iso-halo" d="${k.haloOf(LEVER_BLOCK, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(LEVER_BLOCK, 0, 12, P, 3, 0.5), { tone: "mid" }));
  const fy = front(LEVER_BLOCK);
  out.push(T(k.sideMatrix([LEVER_BLOCK.x + 2, fy], 8, P, "left"), "rollback", { size: 2.6, tone: "hi" }));
  out.push(D([at([LEVER_BLOCK.x + 2, fy, 2]), at([end(LEVER_BLOCK) - 2, fy, 2])], { size: 0.4 }));
  // the slot the lever runs in, along y on the top
  const [px, py] = LEVER_PIVOT;
  out.push(L(k.onTop([[px - 1.2, py - 5], [px + 1.2, py - 5], [px + 1.2, py + 4], [px - 1.2, py + 4]], 12, P, true), { tone: "lo" }));
  out.push(S(G.disc(0, 2, 2.4, ALONG_X(end(LEVER_BLOCK), py, 8), P), { tone: "mid" })); // pivot pin end
  return out.join("");
}
const LEVER_REST = -0.32; // radians from vertical, leaning back (towards -y)
const LEVER_TWITCH = 0.14;
const leverTip = (phi) => [LEVER_PIVOT[0], LEVER_PIVOT[1] + LEVER_LEN * Math.sin(phi), LEVER_PIVOT[2] + LEVER_LEN * Math.cos(phi)];
function leverLive() {
  const tip = leverTip(LEVER_REST);
  const knob = S(G.sphereOf(tip, 2.8, P), { tone: "hi" });
  return `<path data-part="lever" class="iso-line" data-tone="hi" style="stroke-width:1.8" d="${k.segment([LEVER_PIVOT[0], LEVER_PIVOT[1], 12], tip, P)}"/><g data-part="lever-knob">${knob}</g>${D([at([LEVER_PIVOT[0], LEVER_PIVOT[1], 12])], { size: 1, tone: "hi" })}`;
}
// The rollback line: from the lever block back to the plinth, along the bench, under the wheel's front.
function leverWire() {
  return k.wireSvg(at([LEVER_BLOCK.x + 8, LEVER_BLOCK.y, 3]), at([BASE.x + 6, front(BASE), 3]), { via: [at([LEVER_BLOCK.x + 8, LEVER_BLOCK.y - 4, 0.6]), at([BASE.x + 6, front(BASE) + 4, 0.6])], tone: "lo" });
}

function pad() {
  const [x, y] = PAD;
  const out = [`<path class="iso-halo" d="${k.haloOf({ x: x - 11, y: y - 11, w: 22, d: 22, r: 3 }, 0, 2, P)}"/>`];
  out.push(S(k.slabOf({ x: x - 11, y: y - 11, w: 22, d: 22, r: 3 }, 0, 4, P, 4, 0.5), { tone: "mid" }));
  out.push(S(k.slabOf({ x: x - 7, y: y - 7, w: 14, d: 14, r: 2 }, 4, 14, P, 4, 0.5), { tone: "mid" }));
  out.push(S(k.cylinder(x, y, 9, 18, 3, P, 48, 0.6), { tone: "hi" }));
  out.push(L(k.ring(x, y, 7.6, 21, P, 48), { tone: "lo" }));
  const whorls = [1.6, 3, 4.4, 5.8].map((r) => k.ring(x, y, r, 21, P, 40)).join("");
  out.push(`<path data-part="whorls" class="iso-line" data-tone="lo" d="${whorls}"/>`);
  out.push(T(k.sideMatrix([x - 6, y + 7], 10.5, P, "left"), "touch id", { size: 2.4, tone: "hi" }));
  out.push(D([at([x - 9, y + 11, 2]), at([x + 9, y + 11, 2])], { size: 0.4 }));
  return out.join("");
}

// ---------- painter's order (back to front) ----------
const svg = k.figureSvg({
  width: WIDTH,
  height: HEIGHT,
  label:
    "The improvement ratchet, drawn as a bench rig: a coach drives a lit candidate gear up to a large ratchet wheel; a yardstick gauge reads it against a padlocked box of sealed cases and must pass the previous best; a critic lamp lights; the owner's Touch ID lifts the pawl and the wheel clicks forward one tooth; a rollback lever stands ready during the live canary. The frozen core stands behind a guard plate the coach cannot reach.",
  body: [
    bench(),
    core(),
    gauge(),
    guard(),
    casesCable(),
    upright(),
    padWireLow(),
    coach(),
    rails(),
    `<g data-part="carriage" transform="${k.translateAlong(P, [GEAR_REST, 0, 0])}">${carriage()}</g>`,
    endStop(),
    leverWire(),
    axle(),
    `<g data-part="wheel">${WHEEL_FRAMES.map((t, i) => `<g data-frame="${i}"${t === 0 ? "" : ' style="display:none"'}>${wheelAt(t)}</g>`).join("")}</g>`,
    hub(),
    `<g data-part="pawl">${pawl()}</g>`,
    solenoid(),
    arm(),
    padWireHigh(),
    leverBlock(),
    leverLive(),
    pad(),
    sealedBox(),
  ],
});

// ---------- live script: plain JS, no kit runtime (moves are screen vectors, rotations use the camera below) ----------
const cam = k.cameraOf(P);
const ISO = { ox: P.origin[0], oy: P.origin[1], sa: cam.sinA, ca: cam.cosA, se: cam.sinE, ce: cam.cosE, k: cam.k };
const ax = k.axisVector(P, [1, 0, 0]);
const az = k.axisVector(P, [0, 0, 1]);
const live = `
// runs after the whole page is parsed: the readout line sits below the figure
document.addEventListener("DOMContentLoaded", () => {
  const fig = document.getElementById("hero-fig");
  if (!fig) return;
  const PH = ${JSON.stringify(PHASES)}, LOOP = ${LOOP}, AX = ${JSON.stringify(ax)}, AZ = ${JSON.stringify(az)}, C = ${JSON.stringify(ISO)};
  const FR = ${JSON.stringify(WHEEL_FRAMES)}, LIFT = ${PAWL_LIFT}, GREST = ${GEAR_REST};
  const DIAL = ${JSON.stringify([DIAL[0], front(GAUGE) + 3.4, DIAL[1]])}, CRANK = ${JSON.stringify([COACH.x + 28, front(COACH) + 3, 22])};
  const PIV = ${JSON.stringify(LEVER_PIVOT)}, LLEN = ${LEVER_LEN}, LREST = ${LEVER_REST}, LTW = ${LEVER_TWITCH};
  // the kit's projection, so a needle, crank or lever can turn in its own plane
  const iso = (x, y, z) => [C.ox + (x * C.sa - y * C.ca) * C.k, C.oy + ((x * C.ca + y * C.sa) * C.se - z * C.ce) * C.k];
  const seg = (a, b) => { const p = iso(...a), q = iso(...b); return "M" + p[0].toFixed(1) + " " + p[1].toFixed(1) + "L" + q[0].toFixed(1) + " " + q[1].toFixed(1); };
  const q = (s) => fig.querySelector('[data-part="' + s + '"]');
  const carriage = q("carriage"), pawl = q("pawl"), needle = q("needle"), crank = q("crank"), knob = q("crank-knob");
  const lever = q("lever"), lknob = q("lever-knob"), whorls = q("whorls"), lens = q("lens"), lamp = q("lamp"), collect = q("collect");
  const flow = q("flow"), padflow = q("padflow"), frames = [...q("wheel").children];
  const out = document.querySelector("[data-readout-target]");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  // eased state: gear x, needle value, pawl lift, wheel turn (in teeth), crank angle, lever angle
  const s = { gx: GREST, v: PH[0].v, lift: 0, turn: 0, crank: 0, lever: LREST };
  let t = 0, last = 0, frame = 0, visible = false, paused = false, shown = -1;
  const phaseAt = (time) => { let p = PH[0]; for (const ph of PH) if (time >= ph.at) p = ph; return p; };
  const ease = (cur, goal, dt, tau) => { const n = cur + (goal - cur) * (1 - Math.exp(-dt / tau)); return Math.abs(goal - n) < 1e-3 ? goal : n; };
  // a value 0..100 on the dial, as an angle in the dial's plane (x-z): 225° at 0, -45° at 100
  const dialAt = (v, r) => { const a = (225 - 2.7 * v) * Math.PI / 180; return [DIAL[0] + r * Math.cos(a), DIAL[1], DIAL[2] + r * Math.sin(a)]; };
  function draw(p, time) {
    carriage.setAttribute("transform", "translate(" + (AX[0] * s.gx).toFixed(2) + " " + (AX[1] * s.gx).toFixed(2) + ")");
    pawl.setAttribute("transform", "translate(" + (AZ[0] * s.lift * LIFT).toFixed(2) + " " + (AZ[1] * s.lift * LIFT).toFixed(2) + ")");
    needle.setAttribute("d", seg(dialAt(s.v, -4), dialAt(s.v, 17)));
    // crank arm and handle in the coach's face plane
    const c = [CRANK[0] + 8 * Math.cos(s.crank), CRANK[1], CRANK[2] + 8 * Math.sin(s.crank)];
    crank.setAttribute("d", seg(CRANK, c));
    const k0 = iso(CRANK[0] + 8, CRANK[1], CRANK[2]), k1 = iso(...c);
    knob.setAttribute("transform", "translate(" + (k1[0] - k0[0]).toFixed(2) + " " + (k1[1] - k0[1]).toFixed(2) + ")");
    // rollback lever in the y-z plane
    const tip = (phi) => [PIV[0], PIV[1] + LLEN * Math.sin(phi), PIV[2] + LLEN * Math.cos(phi)];
    lever.setAttribute("d", seg([PIV[0], PIV[1], 12], tip(s.lever)));
    const l0 = iso(...tip(LREST)), l1 = iso(...tip(s.lever));
    lknob.setAttribute("transform", "translate(" + (l1[0] - l0[0]).toFixed(2) + " " + (l1[1] - l0[1]).toFixed(2) + ")");
    // the wheel: the nearest pre-built frame; one whole tooth looks the same as none
    // frames are periodic in one tooth, so compare the fractional turn with each frame and its copy one tooth on
    const turn = s.turn - Math.floor(s.turn);
    let best = 0, gap = 9; FR.forEach((f, i) => { for (const g of [f, f + 1]) if (Math.abs(g - turn) < gap) { gap = Math.abs(g - turn); best = i; } });
    if (best !== shown) { frames.forEach((g, i) => { g.style.display = i === best ? "" : "none"; }); shown = best; }
    whorls.setAttribute("data-tone", p.pad ? "lit" : "lo");
    lens.setAttribute("data-tone", p.critic ? "lit" : "lo");
    lamp.classList.toggle("rsi-on", !!p.critic);
    collect.classList.toggle("rsi-on", !!p.collect && Math.floor(time * 2.5) % 2 === 0);
    flow.style.opacity = p.flow ? "1" : "0";
    padflow.style.opacity = p.pad && s.lift < 0.95 ? "1" : "0";
    if (out && out.textContent !== p.text) out.textContent = p.text;
  }
  // the state a phase settles to, for reduced motion and for arrow-key stepping
  function snap(p) {
    s.gx = p.gx; s.v = p.v; s.lift = p.lift; s.turn = p.adv; s.crank = 0; s.lever = LREST;
  }
  let advanced = 0; // the wheel's turn in whole teeth, so it keeps ratcheting loop after loop
  function tick(now) {
    const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60; last = now;
    const before = t;
    if (!paused) t = (t + dt) % LOOP;
    if (t < before && !paused) { advanced += 1; } // a new loop: the last tooth is kept
    const p = phaseAt(t);
    s.gx = ease(s.gx, p.gx, dt, 0.45);
    s.v = ease(s.v, p.v, dt, p.v > s.v ? 0.5 : 0.8);
    // the pawl drops back once the click is done (late in phase 06)
    const liftGoal = p.lift && !(p.adv && t > ${PHASES[5].at} + 0.9) ? 1 : 0;
    s.lift = ease(s.lift, liftGoal, dt, 0.12);
    // interlock: the wheel moves forward only while the pawl is clear of the teeth
    const goal = advanced + p.adv - (p.canary && Math.sin((t - ${PHASES[6].at}) * 9) > 0.6 && t - ${PHASES[6].at} < 1.4 ? 0.07 : 0);
    if (goal > s.turn) { if (s.lift > 0.9 || goal - s.turn < 0.2) s.turn = ease(s.turn, goal, dt, 0.16); }
    else s.turn = ease(s.turn, goal, dt, 0.06);
    if (p.crank) s.crank -= dt * 7;
    // the canary: the rollback lever twitches twice, then rests; the wheel holds
    const ct = t - ${PHASES[6].at};
    s.lever = p.canary && ct < 1.6 ? LREST + LTW * Math.max(0, Math.sin(ct * 8)) : ease(s.lever, LREST, dt, 0.1);
    draw(p, t);
    frame = visible ? requestAnimationFrame(tick) : 0;
  }
  const run = () => { if (!frame && visible && !still.matches) { last = 0; frame = requestAnimationFrame(tick); } };
  if (still.matches) { snap(PH[4]); draw(PH[4], 0); }
  else { snap(PH[0]); draw(PH[0], 0); }
  new IntersectionObserver((e) => { visible = e[e.length - 1].isIntersecting; run(); }).observe(fig);
  // pointer or focus pauses the cycle so a phase can be read; leaving resumes it
  fig.addEventListener("pointerenter", () => { paused = true; });
  fig.addEventListener("pointerleave", () => { paused = false; });
  fig.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault(); e.stopPropagation(); paused = true;
    const i = PH.indexOf(phaseAt(t)), j = (i + (e.key === "ArrowRight" ? 1 : PH.length - 1)) % PH.length;
    t = PH[j].at + 0.001; const p = PH[j]; snap(p); s.turn += advanced; draw(p, t); run();
  });
});
`;

// ---------- splice into the page ----------
// The kit's CSS, rescoped to the page's theme switch, plus the one rule this figure adds: a lamp dot that is "on"
// takes the lit colour (the kit's dots have no lit tone).
const css = k.ISO_CSS.replaceAll('.iso[data-theme="light"]', '[data-theme="light"] .iso') +
  "\n.hero-iso .rsi-on circle{fill:var(--anatomy-lit);opacity:1}";
const figureHtml = `<!-- HERO-FIGURE:BEGIN (generated by ${SELF}; edit that, not this) -->
<div class="iso hero-iso" id="hero-fig" tabindex="0" role="img" aria-label="Animated figure: the improvement ratchet. Hover to pause; arrow keys step through the phases.">${svg}</div>
<script>${live}</script>
<!-- HERO-FIGURE:END -->`;
let page = readFileSync(PAGE, "utf8");
const swap = (text, begin, endMark, inner) => {
  const i = text.indexOf(begin), j = text.indexOf(endMark);
  if (i < 0 || j < 0) throw new Error("marker missing: " + begin);
  return text.slice(0, i) + inner + text.slice(j + endMark.length);
};
page = swap(page, "/* HERO-ISO-CSS:BEGIN", "/* HERO-ISO-CSS:END */", `/* HERO-ISO-CSS:BEGIN (anatomy kit CSS, generated by ${SELF}) */\n${css}\n/* HERO-ISO-CSS:END */`);
page = swap(page, "<!-- HERO-FIGURE:BEGIN", "<!-- HERO-FIGURE:END -->", figureHtml);
writeFileSync(PAGE, page);
console.log("hero figure written into", PAGE, `(${svg.length} bytes of SVG)`);
