// hero-interlock.mjs: builds Fig. 0 of docs/management-agent.html, "the approval interlock".
//
// The idea, as a physical object: a bench with a shuttle on rails. A plan card leaves the agent's container (the
// Docker container), runs up to the broker's gate and stops. The gate is a guillotine plate between two pillars,
// wired to a Touch ID pad; the broker's strongbox (the Keychain) stands behind it. Only when the pad reads the
// owner's finger does the gate lift; the card then runs through to the vmh000 rack, one VM blade lights (the job
// ran) and the shuttle returns. The cycle, its phases and the readout are all driven from PHASES below, so the
// motion and the words say the same thing.
//
// Drawn with the anatomy skill's iso kit (~/.claude/skills/anatomy, kit/iso-kit.mjs: an isometric SVG renderer).
// Run from the repository root:  node docs/figures/hero-interlock.mjs
// It splices three regions of docs/management-agent.html, between marker comments:
//   /* HERO-ISO-CSS:BEGIN */ … /* HERO-ISO-CSS:END */      the kit's CSS, rescoped to the page's theme switch
//   <!-- HERO-FIGURE:BEGIN --> … <!-- HERO-FIGURE:END -->  the SVG and its small live script
// No address, host name beyond "vmh000" or secret appears in the drawing.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const k = await import(join(homedir(), ".claude/skills/anatomy/kit/iso-kit.mjs"));
const PAGE = join(process.cwd(), "docs/management-agent.html");

const WIDTH = 760;
const HEIGHT = 430;
const AZIMUTH = 58; // shows the long front side (+y) and the near ends (+x); the run goes left to right

// ---------- world layout (units ≈ px of the real bench; x along the run, y towards the viewer, z up) ----------
const PLATE = { x: -214, y: -72, w: 428, d: 142, r: 8 };
const PLATE_H = 10;
const FOOT_H = 5;
const RAIL_Y = [-13, 8]; // two rails, 5 wide
const RAIL_FROM = -138; // starts at the container's door
const RAIL_TO = 112; // ends at the rack's dock
const CONT = { x: -204, y: -40, w: 64, d: 80, r: 2 }; // the agent's container
const CONT_H = 54;
const CAB = { x: -14, y: -68, w: 80, d: 40, r: 2 }; // the broker's cabinet (front face at y = -28)
const CAB_H = 80;
const GATE_X = 0; // the gate's plane
const PILLAR_BACK = { x: -6, y: -28, w: 12, d: 8, r: 1 };
const PILLAR_FRONT = { x: -6, y: 20, w: 12, d: 8, r: 1 };
const PILLAR_H = 62;
const GATE = { x: -1.6, y: -20, w: 3.2, d: 40, r: 0.6 }; // guillotine plate between the pillars
const GATE_Z = 4;
const GATE_H = 30;
const GATE_LIFT = 27; // open: its bottom clears the card (card top 31)
const PAD = [-36, 44]; // Touch ID pedestal centre
const RACK = { x: 118, y: -50, w: 72, d: 84, r: 2 }; // vmh000, front face at y = 34
const RACK_H = 100;
const BLADES = 6;
const LIT_BLADE = 2; // the VM the plan changes (0 = lowest): RHEL-9
const VMS = ["XO", "WIN-2019", "RHEL-9", "AGENT-GW", "SBX-GATE", "SBX-ISO"];

// The shuttle, built at x = 0 and moved along x.
const SHUTTLE = { x: -15, y: -19, w: 30, d: 32, r: 2 };
const SHUTTLE_Z = 3;
const SHUTTLE_TOP = 8;
const CARD = { x: -1.3, y: -13, w: 2.6, d: 20, r: 0.5 };
const CARD_H = 23; // top at 31
const STOP_START = -112; // just outside the container door
const STOP_GATE = -26; // waits at the gate
const STOP_RACK = 92; // docks at the rack

// ---------- the cycle: one source for motion and readout ----------
// t in seconds within an 12 s loop; each phase names the shuttle's target, the gate (0 shut, 1 open),
// the pad (0 dark, 1 read) and the blade (0 idle, 1 lit), and the readout text.
const PHASES = [
  { at: 0.0, x: STOP_START, gate: 0, pad: 0, blade: 0, text: "01 · the model proposes a change" },
  { at: 0.6, x: STOP_GATE, gate: 0, pad: 0, blade: 0, text: "02 · the plan reaches the broker: pending" },
  { at: 3.2, x: STOP_GATE, gate: 0, pad: 1, blade: 0, text: "03 · the owner signs with touch id" },
  { at: 4.4, x: STOP_GATE, gate: 1, pad: 1, blade: 0, text: "04 · approved: the gate lifts" },
  { at: 5.4, x: STOP_RACK, gate: 1, pad: 1, blade: 0, text: "05 · the broker runs the job under the lock" },
  { at: 7.6, x: STOP_RACK, gate: 1, pad: 0, blade: 1, text: "06 · vmh000 changed, the result logged" },
  { at: 9.4, x: STOP_START, gate: 1, pad: 0, blade: 0, text: "07 · the shuttle returns" },
  { at: 11.2, x: STOP_START, gate: 0, pad: 0, blade: 0, text: "07 · the gate shuts behind it" },
];
const LOOP = 12.4;

// ---------- camera ----------
const P = k.fitProjection(
  [
    ...k.boxCorners(PLATE, -PLATE_H - FOOT_H, 0),
    ...k.boxCorners(RACK, 0, RACK_H + 2),
    ...k.boxCorners(CAB, 0, CAB_H + 6),
    ...k.boxCorners(CONT, 0, CONT_H + 2),
  ],
  WIDTH,
  HEIGHT,
  { pad: 22, azimuth: AZIMUTH },
);
const at = (p) => k.iso(p, P);
const S = (paths, style) => k.solidSvg(paths, style);
const L = (d, style) => k.lineSvg(d, style);
const D = (points, style) => k.dotsSvg(points, style);
const T = (transform, text, style) => k.faceTextSvg(transform, text, style);
const byDepth = (pts) => [...pts].sort((a, b) => k.depthOf([a[0], a[1], 0], P) - k.depthOf([b[0], b[1], 0], P));
const front = (plan) => plan.y + plan.d; // the +y face
const end = (plan) => plan.x + plan.w; // the +x face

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
  // ruler strip along the front edge: the run, in ticks
  const strip = { x: -190, y: front(PLATE) - 14, w: 300, d: 7, r: 1 };
  out.push(S(k.slabOf(strip, 0, 0.6, P, 3), { tone: "lo", crease: "none" }));
  const ticks = k.topTicks(strip.x + 4, strip.x + strip.w - 4, 5, 5, strip.y + 0.8, 0.6, [2, 3.8], P);
  out.push(L(ticks.minor, { tone: "lo" }), L(ticks.major, { tone: "mid" }));
  out.push(D([at([strip.x + 2, strip.y + 3.5, 0.6]), at([strip.x + strip.w - 2, strip.y + 3.5, 0.6])], { size: 0.45 }));
  // label plate, front right: engraved name and three rule lines
  const label = { x: 128, y: front(PLATE) - 22, w: 64, d: 15, r: 1 };
  out.push(S(k.slabOf(label, 0, 0.8, P, 3, 0.3), { tone: "mid", crease: "none" }));
  out.push(T(k.topMatrix([label.x + 4, label.y + 6], 0.8, P, "x"), "APPROVAL INTERLOCK", { size: 3.1, tone: "hi" }));
  for (const [i, w] of [[0, 46], [1, 38]]) out.push(L(k.lineOnTop([label.x + 4, label.y + 9 + i * 2.6], [label.x + 4 + w, label.y + 9 + i * 2.6], 0.8, P), { tone: "faint", free: true }));
  out.push(D([[label.x + 2, label.y + 2], [label.x + label.w - 2, label.y + 2], [label.x + 2, label.y + label.d - 2], [label.x + label.w - 2, label.y + label.d - 2]].map(([x, y]) => at([x, y, 0.8])), { size: 0.4 }));
  return out.join("");
}

function container() {
  const out = [`<path class="iso-halo" d="${k.haloOf(CONT, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(CONT, 0, CONT_H, P, 3, 0.8), { tone: "mid" }));
  // corrugated long side (+y face): vertical ribs, each running from the bottom rail to the top rail
  const fy = front(CONT);
  const ribs = [];
  for (let x = CONT.x + 6; x <= end(CONT) - 6; x += 4) ribs.push(k.rise([x, fy], 4, CONT_H - 4, P));
  out.push(L(ribs.join(""), { tone: "lo" }));
  out.push(L(k.segment([CONT.x + 2, fy, 4], [end(CONT) - 2, fy, 4], P) + k.segment([CONT.x + 2, fy, CONT_H - 4], [end(CONT) - 2, fy, CONT_H - 4], P), { tone: "mid" }));
  // doors on the +x end: two leaves, four locking bars with handles, a centre seam
  const ex = end(CONT);
  const leaves = [[CONT.y + 4, -1], [1, front(CONT) - 4]];
  for (const [y0, y1] of leaves) out.push(L(k.pathOf([at([ex, y0, 4]), at([ex, y1, 4]), at([ex, y1, CONT_H - 4]), at([ex, y0, CONT_H - 4])], true), { tone: "mid" }));
  for (const y of [CONT.y + 12, -9, 9, front(CONT) - 12]) {
    out.push(L(k.rise([ex, y], 6, CONT_H - 6, P), { tone: "hi" }));
    out.push(D([at([ex, y, 6]), at([ex, y, CONT_H - 6])], { size: 0.5, tone: "hi" }));
    out.push(L(k.segment([ex, y, 24], [ex, y + 4, 24], P), { tone: "hi" }));
  }
  // corner castings on top
  for (const [cx, cy] of [[CONT.x, CONT.y], [end(CONT) - 7, CONT.y], [CONT.x, front(CONT) - 7], [end(CONT) - 7, front(CONT) - 7]]) {
    const c = { x: cx, y: cy, w: 7, d: 7, r: 0.6 };
    out.push(S(k.slabOf(c, CONT_H, 1.6, P, 2), { tone: "mid", crease: "none" }));
    out.push(L(k.ring(c.x + 3.5, c.y + 3.5, 1.4, CONT_H + 1.6, P, 12), { tone: "lo" }));
  }
  // top: roof panel seams across the width
  const seams = [];
  for (let x = CONT.x + 12; x < end(CONT) - 8; x += 10) seams.push(k.lineOnTop([x, CONT.y + 0.8], [x, front(CONT) - 0.8], CONT_H, P));
  out.push(L(seams.join(""), { tone: "faint" }));
  // stencil on the long side, and a status lamp on the door
  out.push(S(k.slabOf({ x: CONT.x + 5, y: fy, w: 50, d: 0.8, r: 0.3 }, 9, 17, P, 2), { tone: "mid", crease: "none" }));
  out.push(D([[CONT.x + 7, 11], [CONT.x + 53, 11], [CONT.x + 7, 24], [CONT.x + 53, 24]].map(([x, z]) => at([x, fy + 0.8, z])), { size: 0.4 }));
  out.push(T(k.sideMatrix([CONT.x + 8, fy + 0.8], 15, P, "left"), "AGENT · DOCKER", { size: 4.2, tone: "hi" }));
  out.push(T(k.sideMatrix([CONT.x + 8, fy + 0.8], 21, P, "left"), "NO HOST CREDENTIALS", { size: 2.6, tone: "mid" }));
  out.push(L(k.sideRing([ex, 0, CONT_H - 10], 2.2, "x", P, 16), { tone: "mid" }));
  return out.join("");
}

function rails() {
  const out = [];
  for (const y of RAIL_Y) {
    out.push(S(k.slabOf({ x: RAIL_FROM, y, w: RAIL_TO - RAIL_FROM, d: 5, r: 1 }, 0, 3, P, 3, 0.4), { tone: "mid" }));
    const bolts = [];
    for (let x = RAIL_FROM + 10; x < RAIL_TO - 4; x += 40) bolts.push(at([x, y + 2.5, 3]));
    out.push(D(bolts, { size: 0.4 }));
  }
  // sleepers under the rails between stations
  for (let x = RAIL_FROM + 6; x < RAIL_TO; x += 20) {
    if (Math.abs(x - GATE_X) < 10) continue;
    out.push(S(k.slabOf({ x: x - 2, y: RAIL_Y[0] - 3, w: 4, d: RAIL_Y[1] - RAIL_Y[0] + 11, r: 0.6 }, 0, 0.8, P, 2), { tone: "lo", crease: "none" }));
  }
  // end stop at the rack
  out.push(S(k.slabOf({ x: RAIL_TO, y: RAIL_Y[0] - 4, w: 5, d: RAIL_Y[1] - RAIL_Y[0] + 13, r: 1.2 }, 0, 8, P, 3, 0.5), { tone: "mid" }));
  out.push(D([at([RAIL_TO + 2.5, RAIL_Y[0] - 1, 8]), at([RAIL_TO + 2.5, RAIL_Y[1] + 6, 8])], { size: 0.45 }));
  return out.join("");
}

function cabinet() {
  const out = [`<path class="iso-halo" d="${k.haloOf(CAB, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(CAB, 0, CAB_H, P, 3, 1), { tone: "mid" }));
  const fy = front(CAB);
  // strongbox door on the front face: frame, hinges, dial with ticks, handle, key cylinder
  const door = [CAB.x + 8, end(CAB) - 8, 10, CAB_H - 10];
  out.push(L(k.pathOf([at([door[0], fy, door[2]]), at([door[1], fy, door[2]]), at([door[1], fy, door[3]]), at([door[0], fy, door[3]])], true), { tone: "mid" }));
  out.push(L(k.pathOf([at([door[0] + 3, fy, door[2] + 3]), at([door[1] - 3, fy, door[2] + 3]), at([door[1] - 3, fy, door[3] - 3]), at([door[0] + 3, fy, door[3] - 3])], true), { tone: "faint" }));
  for (const z of [18, CAB_H - 18]) out.push(S(k.slabOf({ x: door[0] - 2, y: fy, w: 4, d: 2, r: 0.6 }, z - 4, 8, P, 2), { tone: "mid", crease: "none" }));
  const dial = [CAB.x + 42, fy, 44];
  out.push(L(k.sideRing(dial, 11, "y", P, 48), { tone: "mid" }), L(k.sideRing(dial, 8.6, "y", P, 40), { tone: "hi" }), L(k.sideRing(dial, 2, "y", P, 16), { tone: "mid" }));
  const ticks = [];
  for (let i = 0; i < 40; i++) {
    const a = (i / 40) * Math.PI * 2, r0 = i % 5 === 0 ? 8.6 : 9.6;
    ticks.push(k.segment([dial[0] + r0 * Math.cos(a), fy, dial[2] + r0 * Math.sin(a)], [dial[0] + 11 * Math.cos(a), fy, dial[2] + 11 * Math.sin(a)], P));
  }
  out.push(L(ticks.join(""), { tone: "lo" }));
  out.push(L(k.segment([dial[0], fy, dial[2] + 2], [dial[0], fy, dial[2] + 8], P), { tone: "hi" }));
  // handle: three spokes
  const hub = [CAB.x + 64, fy, 44];
  out.push(L(k.sideRing(hub, 2.4, "y", P, 16), { tone: "hi" }));
  for (const a of [Math.PI / 2, Math.PI / 2 + 2.094, Math.PI / 2 + 4.189]) {
    const tip = [hub[0] + 8 * Math.cos(a), fy, hub[2] + 8 * Math.sin(a)];
    out.push(L(k.segment([hub[0] + 2.4 * Math.cos(a), fy, hub[2] + 2.4 * Math.sin(a)], tip, P), { tone: "hi" }));
    out.push(D([at(tip)], { size: 0.9, tone: "hi" }));
  }
  // key cylinder and keyhole
  const key = [CAB.x + 42, fy, 24];
  out.push(L(k.sideRing(key, 3, "y", P, 20), { tone: "mid" }), L(k.segment([key[0], fy, key[2] + 1], [key[0], fy, key[2] - 1.6], P), { tone: "hi" }));
  // engraved plate above the door, and the stencil
  out.push(T(k.sideMatrix([door[0] + 22, fy], CAB_H - 13.5, P, "left"), "BROKER · KEYCHAIN", { size: 3.4, tone: "hi" }));
  out.push(T(k.sideMatrix([door[0] + 22, fy], 16, P, "left"), "THE ONLY KEY HOLDER", { size: 2.4, tone: "mid" }));
  // side vents on the +x end: closed slots
  const ex = end(CAB);
  for (let z = 22; z <= 58; z += 6) out.push(L(k.pathOf([at([ex, CAB.y + 8, z]), at([ex, CAB.y + 24, z]), at([ex, CAB.y + 24, z + 2]), at([ex, CAB.y + 8, z + 2])], true), { tone: "lo" }));
  // top: inspection hatch with four screws
  const hatch = k.insetPlan(CAB, 10);
  out.push(L(k.planOutline(hatch, CAB_H, P, 2), { tone: "lo" }));
  out.push(D(k.corners(hatch, 3).map(([x, y]) => at([x, y, CAB_H])), { size: 0.45 }));
  return out.join("");
}

function pillar(plan) {
  const out = [];
  out.push(S(k.slabOf(plan, 0, PILLAR_H, P, 2, 0.5), { tone: "mid" }));
  // the guide slot the gate runs in, on the +x face
  out.push(L(k.rise([end(plan), plan.y + plan.d / 2], 4, PILLAR_H - 4, P), { tone: "lo" }));
  out.push(S(k.slabOf(k.insetPlan(plan, -1.2), 0, 3, P, 2), { tone: "mid" })); // foot collar
  out.push(D([at([plan.x + 2, plan.y + 2, 3]), at([end(plan) - 2, front(plan) - 2, 3])], { size: 0.4 }));
  return out.join("");
}

function lintel() {
  const plan = { x: -7, y: PILLAR_BACK.y, w: 14, d: front(PILLAR_FRONT) - PILLAR_BACK.y, r: 1 };
  const out = [S(k.slabOf(plan, PILLAR_H, 7, P, 2, 0.5), { tone: "mid" })];
  // the lift motor: a drum on top, with its cable dropping to the gate
  out.push(S(k.cylinder(0, 0, 5, PILLAR_H + 7, 6, P, 28), { tone: "mid" }));
  out.push(L(k.knurl(0, 0, 5, PILLAR_H + 8, PILLAR_H + 12, 24, P), { tone: "lo" }));
  out.push(L(k.ring(0, 0, 2, PILLAR_H + 13, P, 16), { tone: "mid" }));
  out.push(D([at([plan.x + 3, plan.y + 3, PILLAR_H + 7]), at([plan.x + 3, front(plan) - 3, PILLAR_H + 7])], { size: 0.45 }));
  return out.join("");
}

function gate() {
  const out = [S(k.slabOf(GATE, GATE_Z, GATE_H, P, 2, 0.3), { tone: "mid" })];
  // stiffening ribs across the +x face, and a hazard band of diagonal marks between them
  const ex = end(GATE);
  for (const z of [GATE_Z + 4, GATE_Z + GATE_H - 4]) out.push(L(k.segment([ex, GATE.y + 1, z], [ex, front(GATE) - 1, z], P), { tone: "mid" }));
  const marks = [];
  for (let y = GATE.y + 4; y < front(GATE) - 6; y += 6) marks.push(k.segment([ex, y, GATE_Z + 6], [ex, y + 5, GATE_Z + GATE_H - 6], P));
  out.push(L(marks.join(""), { tone: "lo" }));
  return out.join("");
}

function pad() {
  const [x, y] = PAD;
  const out = [`<path class="iso-halo" d="${k.haloOf({ x: x - 11, y: y - 11, w: 22, d: 22, r: 3 }, 0, 2, P)}"/>`];
  out.push(S(k.slabOf({ x: x - 11, y: y - 11, w: 22, d: 22, r: 3 }, 0, 4, P, 4, 0.5), { tone: "mid" }));
  out.push(S(k.slabOf({ x: x - 7, y: y - 7, w: 14, d: 14, r: 2 }, 4, 16, P, 4, 0.5), { tone: "mid" }));
  out.push(S(k.cylinder(x, y, 9, 20, 3, P, 48, 0.6), { tone: "hi" }));
  out.push(L(k.ring(x, y, 7.6, 23, P, 48), { tone: "lo" }));
  // the sensor: concentric whorls that light when a finger is read
  const whorls = [1.6, 3, 4.4, 5.8].map((r) => k.ring(x, y, r, 23, P, 40)).join("");
  out.push(`<path data-part="whorls" class="iso-line" data-tone="lo" d="${whorls}"/>`);
  out.push(T(k.sideMatrix([x - 6, y + 7], 13, P, "left"), "TOUCH ID", { size: 2.6, tone: "hi" }));
  return out.join("");
}

function padWire() {
  // from the pad's back face to the front pillar's foot, along the bench top
  return k.wireSvg(at([PAD[0] + 11, PAD[1], 2]), at([0, front(PILLAR_FRONT), 3]), { via: [at([0, PAD[1], 0.8])], tone: "mid" });
}

function shuttle() {
  const out = [`<path class="iso-halo" d="${k.haloOf(k.insetPlan(SHUTTLE, 3), SHUTTLE_Z, 0.1, P)}" style="filter:blur(4px)"/>`];
  out.push(S(k.slabOf(SHUTTLE, SHUTTLE_Z, SHUTTLE_TOP - SHUTTLE_Z, P, 4, 0.6), { tone: "mid" }));
  for (const y of RAIL_Y) out.push(L(k.lineOnTop([SHUTTLE.x, y + 2.5], [end(SHUTTLE), y + 2.5], SHUTTLE_TOP, P), { tone: "faint" }));
  out.push(D([[-11, -15], [11, -15], [-11, 9], [11, 9]].map(([x, y]) => at([x, y, SHUTTLE_TOP])), { size: 0.4, tone: "lo" }));
  // the card holder and the plan card (the subject, lit)
  out.push(S(k.slabOf({ x: -4, y: -15, w: 8, d: 28, r: 1 }, SHUTTLE_TOP, 2.4, P, 2), { tone: "mid" }));
  out.push(S(k.slabOf(CARD, SHUTTLE_TOP + 2.4, CARD_H - 2.4, P, 2, 0.3), { tone: "hi", crease: "lo", lit: true }));
  const fx = end(CARD), top = SHUTTLE_TOP + CARD_H;
  out.push(T(k.sideMatrix([fx, front(CARD) - 2], top - 3.2, P, "right"), "PLAN", { size: 2.8, tone: "hi" }));
  const rules = [];
  for (let i = 0; i < 4; i++) rules.push(k.segment([fx, front(CARD) - 2, top - 7 - i * 3], [fx, CARD.y + 2 + (i % 2) * 4, top - 7 - i * 3], P));
  out.push(L(rules.join(""), { tone: "mid", free: true }));
  return out.join("");
}

function rack() {
  const out = [`<path class="iso-halo" d="${k.haloOf(RACK, 0, 2, P)}"/>`];
  // castors
  for (const [x, y] of byDepth(k.corners(RACK, 8))) {
    out.push(S(k.cylinder(x, y, 3.6, 0, 2.2, P, 20), { tone: "lo" }));
  }
  out.push(S(k.slabOf(RACK, 2.2, RACK_H - 2.2, P, 3, 1), { tone: "mid" }));
  const fy = front(RACK);
  // front frame with mounting rails and screws
  const fx0 = RACK.x + 6, fx1 = end(RACK) - 6;
  out.push(L(k.pathOf([at([fx0, fy, 8]), at([fx1, fy, 8]), at([fx1, fy, RACK_H - 8]), at([fx0, fy, RACK_H - 8])], true), { tone: "mid" }));
  const blades = [];
  for (let i = 0; i < BLADES; i++) {
    const z = 12 + i * 13;
    const plan = { x: fx0 + 3, y: fy, w: fx1 - fx0 - 6, d: 2.6, r: 0.5 };
    blades.push({ i, z, plan });
  }
  for (const { i, z, plan } of blades) {
    out.push(S(k.slabOf(plan, z, 10, P, 2, 0.3), { tone: "mid" }));
    const by = front(plan);
    // drive bays and a vent strip on each blade face
    for (let b = 0; b < 4; b++) {
      const x0 = plan.x + 4 + b * 9;
      out.push(L(k.pathOf([at([x0, by, z + 2.5]), at([x0 + 7, by, z + 2.5]), at([x0 + 7, by, z + 7.5]), at([x0, by, z + 7.5])], true), { tone: "lo" }));
    }
    out.push(T(k.sideMatrix([plan.x + 41, by], z + 6.2, P, "left"), VMS[i], { size: 2.5, tone: i === LIT_BLADE ? "hi" : "mid" }));
    out.push(`<g data-part="led-${i}">${D([at([end(plan) - 5, by, z + 5])], { size: 0.9, tone: "mid" })}</g>`);
    out.push(D([at([plan.x - 1.6, fy, z + 5]), at([end(plan) + 1.6, fy, z + 5])], { size: 0.4 }));
  }
  out.push(T(k.sideMatrix([fx0, fy], RACK_H - 2, P, "left"), "VMH000 · XCP-NG", { size: 3.4, tone: "hi" }));
  // side panel (+x end): vents as closed slots, a seam, a cable gland
  const ex = end(RACK);
  for (let z = 20; z <= 80; z += 6) out.push(L(k.pathOf([at([ex, RACK.y + 14, z]), at([ex, RACK.y + 34, z]), at([ex, RACK.y + 34, z + 2]), at([ex, RACK.y + 14, z + 2])], true), { tone: "lo" }));
  out.push(L(k.rise([ex, RACK.y + 44], 4, RACK_H - 4, P), { tone: "faint" }));
  // top: perforated roof
  const grid = [];
  for (let gx = RACK.x + 10; gx < end(RACK) - 8; gx += 6) for (let gy = RACK.y + 10; gy < fy - 8; gy += 6) grid.push(at([gx, gy, RACK_H]));
  out.push(D(grid, { size: 0.35, tone: "lo" }));
  return out.join("");
}

// ---------- painter's order (back to front) ----------
// The shuttle passes through the gate plane, so it has two slots: behind the gate while x < 0 and in front of it after.
const ax = k.axisVector(P, [1, 0, 0]);
const ay = k.axisVector(P, [0, 0, 1]);
const svg = k.figureSvg({
  width: WIDTH,
  height: HEIGHT,
  label:
    "The approval interlock, drawn as a bench: a plan card on a shuttle leaves the agent's Docker container, waits at the broker's gate in front of its strongbox, passes only after the Touch ID pad reads the owner's finger, and reaches the vmh000 rack, where one VM blade lights.",
  body: [
    bench(),
    container(),
    cabinet(),
    pillar(PILLAR_BACK),
    rails(),
    `<g data-slot="behind"><g data-part="shuttle" transform="${k.translateAlong(P, [STOP_START, 0, 0])}">${shuttle()}</g></g>`,
    `<g data-part="gate">${gate()}</g>`,
    `<g data-slot="ahead"></g>`,
    pillar(PILLAR_FRONT),
    lintel(),
    padWire(),
    pad(),
    rack(),
  ],
});

// ---------- live script: plain JS, no kit runtime needed (moves are precomputed screen vectors) ----------
const live = `
// runs after the whole page is parsed: the readout line sits below the figure
document.addEventListener("DOMContentLoaded", () => {
  const fig = document.getElementById("hero-fig");
  if (!fig) return;
  const PH = ${JSON.stringify(PHASES)}, LOOP = ${LOOP}, AX = ${JSON.stringify(ax)}, AZ = ${JSON.stringify(ay)};
  const LIFT = ${GATE_LIFT}, LIT = ${LIT_BLADE};
  const svg = fig.querySelector("svg"), sh = svg.querySelector('[data-part="shuttle"]'), gate = svg.querySelector('[data-part="gate"]');
  const behind = svg.querySelector('[data-slot="behind"]'), ahead = svg.querySelector('[data-slot="ahead"]');
  const whorls = svg.querySelector('[data-part="whorls"]'), led = svg.querySelector('[data-part="led-' + LIT + '"] .iso-dots');
  const out = document.querySelector("[data-readout-target]");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let x = PH[0].x, g = 0, t = 0, last = 0, frame = 0, visible = false, paused = false;
  const phaseAt = (time) => { let p = PH[0]; for (const q of PH) if (time >= q.at) p = q; return p; };
  function draw(p) {
    sh.setAttribute("transform", "translate(" + (AX[0] * x).toFixed(2) + " " + (AX[1] * x).toFixed(2) + ")");
    const slot = x > 0 ? ahead : behind; if (sh.parentNode !== slot) slot.appendChild(sh);
    gate.setAttribute("transform", "translate(" + (AZ[0] * g * LIFT).toFixed(2) + " " + (AZ[1] * g * LIFT).toFixed(2) + ")");
    whorls.setAttribute("data-tone", p.pad ? "lit" : "lo");
    led.setAttribute("data-tone", p.blade ? "hi" : "mid"); led.classList.toggle("hero-led-on", !!p.blade);
    if (out.textContent !== p.text) out.textContent = p.text;
  }
  function tick(now) {
    const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60; last = now;
    if (!paused) t = (t + dt) % LOOP;
    const p = phaseAt(t);
    x += (p.x - x) * (1 - Math.exp(-dt / 0.32)); if (Math.abs(p.x - x) < 0.05) x = p.x;
    g += (p.gate - g) * (1 - Math.exp(-dt / 0.22)); if (Math.abs(p.gate - g) < 0.002) g = p.gate;
    // the gate never drops onto the card: hold it open while the shuttle is under it
    if (Math.abs(x) < 20) g = Math.max(g, 1);
    draw(p);
    frame = visible ? requestAnimationFrame(tick) : 0;
  }
  const run = () => { if (!frame && visible && !still.matches) { last = 0; frame = requestAnimationFrame(tick); } };
  if (still.matches) { x = PH[5].x; g = 1; draw(PH[5]); }
  else draw(PH[0]);
  new IntersectionObserver((e) => { visible = e[e.length - 1].isIntersecting; run(); }).observe(fig);
  // pointer or focus pauses the cycle so a phase can be read; leaving resumes it
  fig.addEventListener("pointerenter", () => { paused = true; });
  fig.addEventListener("pointerleave", () => { paused = false; });
  fig.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault(); e.stopPropagation(); paused = true;
    const i = PH.indexOf(phaseAt(t)), j = (i + (e.key === "ArrowRight" ? 1 : PH.length - 1)) % PH.length;
    t = PH[j].at + 0.001; if (still.matches) { const p = PH[j]; x = p.x; g = p.gate; draw(p); } else run();
  });
});
`;

// ---------- splice into the page ----------
const css = k.ISO_CSS.replaceAll('.iso[data-theme="light"]', '[data-theme="light"] .iso');
const figureHtml = `<!-- HERO-FIGURE:BEGIN (generated by docs/figures/hero-interlock.mjs; edit that, not this) -->
<div class="iso hero-iso" id="hero-fig" tabindex="0" role="img" aria-label="Animated figure: the approval interlock. Hover to pause; arrow keys step through the phases.">${svg}</div>
<script>${live}</script>
<!-- HERO-FIGURE:END -->`;
let page = readFileSync(PAGE, "utf8");
const swap = (text, begin, endMark, inner) => {
  const i = text.indexOf(begin), j = text.indexOf(endMark);
  if (i < 0 || j < 0) throw new Error("marker missing: " + begin);
  return text.slice(0, i) + inner + text.slice(j + endMark.length);
};
page = swap(page, "/* HERO-ISO-CSS:BEGIN", "/* HERO-ISO-CSS:END */", `/* HERO-ISO-CSS:BEGIN (anatomy kit CSS, generated) */\n${css}\n/* HERO-ISO-CSS:END */`);
page = swap(page, "<!-- HERO-FIGURE:BEGIN", "<!-- HERO-FIGURE:END -->", figureHtml);
writeFileSync(PAGE, page);
console.log("hero figure written into", PAGE, `(${svg.length} bytes of SVG)`);
