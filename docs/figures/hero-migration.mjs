// hero-migration.mjs: builds Fig. 0 of docs/xcpng-migration.html, "the host swap".
//
// The migration as one machine. A gantry crane spans a bench. On the left, the HOST: a plinth whose front carries the
// four 1 TB drives, under a deck (the datastore) loaded with eleven VM crates. On the right, the HOLDING BAY (the Mac):
// two cradles and three hash dials. At the front, the LINK pedestal (the network): a speed dial in MB/s and a
// governor lever (the vSwitch's traffic shaping); and the iLO console with its lamp.
//
// The crane does what the day did (SCRIPT below, one source for motion and readout):
//   copy the two keepers to the bay (the first trip crawls at 12 MB/s until the shaping governor is thrown, then
//   105 MB/s), each checked by three hashes; wake the iLO; slide the SD card key in; wipe (the nine expendable
//   crates and the ESXi deck sink away, the drives pair up as RAID 1+0); drop in the XCP-ng deck; carry the keepers
//   back; light the bonded links.
// Crate sizes follow the real disks (53.7 GB and 128.8 GB). Nothing in the drawing names an address or a serial.
//
// Drawn with the anatomy skill's iso kit (~/.claude/skills/anatomy, kit/iso-kit.mjs).
// Run from the repository root:  node docs/figures/hero-migration.mjs
// It splices docs/xcpng-migration.html between the HERO-ISO-CSS and HERO-FIGURE marker comments.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const k = await import(join(homedir(), ".claude/skills/anatomy/kit/iso-kit.mjs"));
const PAGE = join(process.cwd(), "docs/xcpng-migration.html");

const WIDTH = 820;
const HEIGHT = 520;
const AZIMUTH = 52;

// ---------- world (x along the bench, y towards the viewer, z up) ----------
const PLATE = { x: -236, y: -104, w: 470, d: 210, r: 10 };
const PLATE_H = 10, FOOT_H = 5;
const HOST = { x: -200, y: -56, w: 168, d: 108, r: 2 }; // the plinth: the server's chassis and array
const HOST_H = 40;
const DECK_Z = HOST_H, DECK_H = 5; // the datastore / SR deck on top
const DECK_TOP = DECK_Z + DECK_H;
const BAY = { x: 54, y: -56, w: 150, d: 108, r: 3 }; // the holding bay (the Mac)
const BAY_H = 16;
const CRADLE_TOP = BAY_H + 4;
const LEGX = [-222, 222], WALL_Y = -88; // the jib's two posts stand at the back
const LOW_Z = 70; // the lower guide rail
const RAIL_Z = 124; // underside of the upper rail
const PARK_Z = 96; // hook height for travel
const COLS = [-176, -140, -104, -68], ROWS = [-34, 0, 34]; // crate grid on the deck
const KEEP = {
  A: { name: "WIN-2019", size: "53.7 GB", w: 24, d: 26, h: 18, home: [COLS[2], 0], bay: [96, 0] },
  B: { name: "RHEL-9", size: "128.8 GB", w: 30, d: 30, h: 28, home: [COLS[3], 0], bay: [160, 0] },
};
const EXP = [[COLS[0], -34], [COLS[1], -34], [COLS[2], -34], [COLS[3], -34], [COLS[0], 0], [COLS[0], 34], [COLS[1], 34], [COLS[2], 34], [COLS[3], 34]];
const EXP_SIZE = [[22, 22, 16], [20, 24, 20], [26, 22, 14], [22, 20, 22], [24, 24, 24], [20, 20, 12], [26, 24, 18], [22, 22, 26], [20, 26, 16]];
const LINK = [6, 74]; // the LINK pedestal (network): centre
const ILO = [-150, 86]; // the iLO console
const DRIVES = 4;
const SLED = (i) => ({ x0: HOST.x + 14 + i * 37, x1: HOST.x + 14 + i * 37 + 31 }); // drive sleds on the plinth front

// ---------- camera ----------
const P = k.fitProjection(
  [...k.boxCorners(PLATE, -PLATE_H - FOOT_H, 0), [LEGX[0], WALL_Y, RAIL_Z + 30], [LEGX[1], WALL_Y, RAIL_Z + 30], [LEGX[0], 30, RAIL_Z + 20], [LEGX[1], 30, RAIL_Z + 20]],
  WIDTH, HEIGHT, { pad: 14, azimuth: AZIMUTH },
);
const at = (p) => k.iso(p, P);
const S = (paths, style) => k.solidSvg(paths, style);
const L = (d, style) => k.lineSvg(d, style);
const D = (points, style) => k.dotsSvg(points, style);
const TX = (m, text, style) => k.faceTextSvg(m, text, style);
const front = (p) => p.y + p.d, end = (p) => p.x + p.w;
const quadY = (y, x0, x1, z0, z1) => k.pathOf([at([x0, y, z0]), at([x1, y, z0]), at([x1, y, z1]), at([x0, y, z1])], true);
const centred = (cx, cy, w, d, r = 0.8) => ({ x: cx - w / 2, y: cy - d / 2, w, d, r });

// ---------- parts ----------
function bench() {
  const out = [`<path class="iso-halo" d="${k.haloOf(PLATE, -PLATE_H - FOOT_H, PLATE_H, P)}"/>`];
  for (const [x, y] of k.corners(PLATE, 24)) {
    out.push(S(k.cylinder(x, y, 8, -PLATE_H - FOOT_H, 1.6, P, 28), { tone: "lo" }));
    out.push(S(k.cylinder(x, y, 6.2, -PLATE_H - FOOT_H + 1.6, FOOT_H - 1.6, P, 28), { tone: "mid" }));
  }
  out.push(S(k.slabOf(PLATE, -PLATE_H, PLATE_H, P, 8, 1.6), { tone: "mid" }));
  out.push(L(k.planOutline(k.insetPlan(PLATE, 6), 0, P), { tone: "lo" }));
  const screws = k.corners(PLATE, 11);
  out.push(L(screws.map(([x, y]) => k.ring(x, y, 2.4, 0, P, 16)).join(""), { tone: "lo" }));
  out.push(D(screws.map(([x, y]) => at([x, y, 0])), { size: 0.5 }));
  // floor rails for the gantry's legs, with ticks along the front one
  const strip = { x: PLATE.x + 30, y: front(PLATE) - 16, w: 300, d: 7, r: 1 };
  out.push(S(k.slabOf(strip, 0, 0.6, P, 3), { tone: "lo", crease: "none" }));
  const t = k.topTicks(strip.x + 4, strip.x + strip.w - 4, 5, 5, strip.y + 0.8, 0.6, [2, 3.8], P);
  out.push(L(t.minor, { tone: "lo" }), L(t.major, { tone: "mid" }));
  // name plate, front right
  const lp = { x: 150, y: front(PLATE) - 22, w: 92, d: 14, r: 1 };
  out.push(S(k.slabOf(lp, 0, 0.8, P, 3, 0.3), { tone: "mid", crease: "none" }));
  out.push(TX(k.topMatrix([lp.x + 4, lp.y + 6], 0.8, P, "x"), "VMH000 · ESXI 6.7 → XCP-NG 8.3", { size: 3.2, tone: "hi" }));
  out.push(L(k.lineOnTop([lp.x + 4, lp.y + 9.4], [lp.x + 62, lp.y + 9.4], 0.8, P), { tone: "faint", free: true }));
  out.push(D(k.corners(lp, 2).map(([x, y]) => at([x, y, 0.8])), { size: 0.4 }));
  return out.join("");
}

// The jib's back wall: two posts with base plates and gussets, an upper and a lower rail between them.
function post(x) {
  const out = [S(k.slabOf(centred(x, WALL_Y, 22, 22, 1.5), 0, 3, P, 3, 0.4), { tone: "mid" })];
  out.push(D(k.corners(centred(x, WALL_Y, 22, 22), 3).map(([a, b]) => at([a, b, 3])), { size: 0.5 }));
  out.push(S(k.slabOf(centred(x, WALL_Y, 10, 10, 0.8), 3, RAIL_Z + 24 - 3, P, 2, 0.4), { tone: "mid" }));
  const r = [];
  for (let z = 16; z < RAIL_Z + 18; z += 12) r.push(k.segment([x - 5, WALL_Y + 5, z], [x + 5, WALL_Y + 5, z], P));
  out.push(L(r.join(""), { tone: "faint" }));
  return out.join("");
}
function wallRails() {
  const out = [];
  for (const [z, h] of [[LOW_Z, 6], [RAIL_Z, 9]]) {
    out.push(S(k.slabOf({ x: LEGX[0], y: WALL_Y + 5, w: LEGX[1] - LEGX[0], d: 6, r: 1 }, z, h, P, 2, 0.5), { tone: "mid" }));
    const bolts = [];
    for (let x = LEGX[0] + 20; x < LEGX[1]; x += 40) bolts.push(at([x, WALL_Y + 11, z + h / 2]));
    out.push(D(bolts, { size: 0.45 }));
  }
  out.push(TX(k.sideMatrix([LEGX[0] + 30, WALL_Y + 11], RAIL_Z + 6.4, P, "left"), "JIB · RUN BY CLAUDE CODE · EVERY STEP LOGGED", { size: 3, tone: "mid" }));
  return out.join("");
}

function host() {
  const out = [`<path class="iso-halo" d="${k.haloOf(HOST, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(HOST, 0, HOST_H, P, 3, 0.8), { tone: "mid" }));
  const fy = front(HOST);
  // four drive sleds on the front face, each with a lamp and a handle
  for (let i = 0; i < DRIVES; i++) {
    const { x0, x1 } = SLED(i);
    out.push(S(k.slabOf({ x: x0, y: fy, w: x1 - x0, d: 2, r: 0.4 }, 8, 26, P, 2, 0.3), { tone: "mid" }));
    out.push(L(k.segment([x0 + 4, fy + 2, 13], [x1 - 4, fy + 2, 13], P) + k.segment([x0 + 4, fy + 2, 29], [x1 - 9, fy + 2, 29], P), { tone: "lo" }));
    out.push(`<g data-part="sled-${i}">${D([at([x1 - 5, fy + 2, 29])], { size: 1, tone: "mid" })}</g>`);
    out.push(TX(k.sideMatrix([x0 + 4, fy + 2], 22, P, "left"), "1 TB SAS", { size: 2.6, tone: "mid" }));
  }
  // RAID 1+0 marks, shown after the rebuild: a bracket under each mirror pair and a stripe bar over all four
  const pair = (a, b) => k.pathOf([at([SLED(a).x0 + 2, fy + 2, 6.4]), at([SLED(a).x0 + 2, fy + 2, 4]), at([SLED(b).x1 - 2, fy + 2, 4]), at([SLED(b).x1 - 2, fy + 2, 6.4])]);
  out.push(`<g data-part="pairs" style="opacity:0">${L(pair(0, 1) + pair(2, 3) + k.segment([SLED(0).x0, fy, 36.4], [SLED(3).x1, fy, 36.4], P), { tone: "lit" })}${TX(k.sideMatrix([SLED(1).x1 - 8, fy + 2], 3.2, P, "left"), "RAID 1+0", { size: 2.4, tone: "hi" })}</g>`);
  // the H240 badge and the SD slot on the +x end
  const ex = end(HOST);
  out.push(L(k.pathOf([at([ex, HOST.y + 14, 10]), at([ex, HOST.y + 40, 10]), at([ex, HOST.y + 40, 30]), at([ex, HOST.y + 14, 30])], true), { tone: "lo" }));
  out.push(TX(k.sideMatrix([ex, HOST.y + 38], 18, P, "right"), "H240", { size: 3, tone: "mid" }));
  out.push(TX(k.sideMatrix([ex, HOST.y + 38], 24, P, "right"), "RAID MODE", { size: 2.2, tone: "lo" }));
  out.push(L(k.pathOf([at([ex, HOST.y + 64, 18]), at([ex, HOST.y + 80, 18]), at([ex, HOST.y + 80, 20.4]), at([ex, HOST.y + 64, 20.4])], true), { tone: "hi" })); // SD slot
  out.push(`<g data-part="sd-lamp">${D([at([ex, HOST.y + 86, 19.2])], { size: 1.1, tone: "lo" })}</g>`);
  out.push(TX(k.sideMatrix([ex, HOST.y + 80], 26, P, "right"), "SD", { size: 2.4, tone: "mid" }));
  return out.join("");
}

// The SD card: a key that slides into the slot on the host's +x end (moves along -x when inserted).
function sdKey() {
  const ex = end(HOST);
  const card = { x: ex - 11, y: HOST.y + 65, w: 12, d: 14, r: 0.6 }; // inserted position: 1 unit proud of the face
  const out = [S(k.slabOf(card, 18.4, 1.4, P, 2, 0.2), { tone: "hi", crease: "lo", lit: true })];
  out.push(L(k.lineOnTop([card.x + 8, card.y + 2], [card.x + 8, front(card) - 2], 19.8, P), { tone: "lo" }));
  out.push(TX(k.topMatrix([card.x + 2.4, card.y + 10], 19.8, P, "x"), "SD", { size: 2.4, tone: "hi" }));
  return out.join("");
}

function deck(label, tone, cls) {
  const plan = k.insetPlan(HOST, -2);
  const out = [S(k.slabOf(plan, DECK_Z, DECK_H, P, 3, 0.6), { tone, crease: "lo" })];
  out.push(L(k.planOutline(k.insetPlan(plan, 4), DECK_TOP, P, 2), { tone: "faint" }));
  out.push(TX(k.sideMatrix([plan.x + 6, front(plan)], DECK_Z + 3.6, P, "left"), label, { size: 2.8, tone: cls }));
  return out.join("");
}

function crate(cx, cy, w, d, h, z, { keeper = false, name = "", size = "" } = {}) {
  const plan = centred(cx, cy, w, d, 0.6);
  const out = [`<path class="iso-halo" d="${k.haloOf(k.insetPlan(plan, 2), z, 0.1, P)}" style="filter:blur(3px)"/>`];
  out.push(S(k.slabOf(plan, z, h, P, 2, 0.4), keeper ? { tone: "hi", crease: "lo", lit: true } : { tone: "mid" }));
  // planks on the +y face and the +x end, corner posts, a lid seam
  const fy = front(plan), ex = end(plan);
  const planks = [];
  for (let zz = z + 5; zz < z + h - 2; zz += 5) planks.push(k.segment([plan.x + 1, fy, zz], [ex - 1, fy, zz], P), k.segment([ex, plan.y + 1, zz], [ex, fy - 1, zz], P));
  out.push(L(planks.join(""), { tone: keeper ? "mid" : "lo" }));
  out.push(L(k.rise([plan.x + 2.4, fy], z + 1, z + h - 1, P) + k.rise([ex - 2.4, fy], z + 1, z + h - 1, P) + k.rise([ex, fy - 2.4], z + 1, z + h - 1, P), { tone: keeper ? "hi" : "mid" }));
  out.push(L(k.planOutline(k.insetPlan(plan, 2.2), z + h, P, 2), { tone: keeper ? "mid" : "faint" }));
  if (keeper) {
    out.push(TX(k.topMatrix([plan.x + 3, plan.y + d / 2 + 1.6], z + h, P, "x"), name, { size: 3, tone: "hi" }));
    out.push(TX(k.topMatrix([plan.x + 3, plan.y + d / 2 + 6.2], z + h, P, "x"), size, { size: 2.4, tone: "mid" }));
    out.push(D([[plan.x + 3, plan.y + 3], [ex - 3, plan.y + 3], [plan.x + 3, fy - 3], [ex - 3, fy - 3]].map(([x, y]) => at([x, y, z + h])), { size: 0.6, tone: "hi" })); // lifting eyes
  }
  return out.join("");
}

function bay() {
  const out = [`<path class="iso-halo" d="${k.haloOf(BAY, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(BAY, 0, BAY_H, P, 4, 0.8), { tone: "mid" }));
  out.push(L(k.planOutline(k.insetPlan(BAY, 5), BAY_H, P, 3), { tone: "lo" }));
  out.push(TX(k.sideMatrix([BAY.x + 8, front(BAY)], 7, P, "left"), "HOLDING BAY · THE MAC · THE ONLY COPY", { size: 3, tone: "hi" }));
  // cradles: four corner blocks for each keeper
  for (const key of ["A", "B"]) {
    const c = KEEP[key];
    const [cx, cy] = c.bay;
    for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      out.push(S(k.slabOf(centred(cx + sx * (c.w / 2 + 1.5), cy + sy * (c.d / 2 + 1.5), 5, 5, 0.6), BAY_H, 4, P, 2, 0.3), { tone: "mid" }));
    }
    out.push(L(k.planOutline(centred(cx, cy, c.w + 2, c.d + 2, 0.6), BAY_H, P, 2), { tone: "faint" }));
  }
  return out.join("");
}

// Three hash dials on the bay's rear strip: stream, file, source. Needles are drawn live.
const GAUGES = [[86, -42], [129, -42], [172, -42]];
const G_R = 11, G_Z = BAY_H + 5;
function gauges() {
  const out = [];
  GAUGES.forEach(([x, y], i) => {
    out.push(S(k.cylinder(x, y, G_R + 1.6, BAY_H, 2, P, 40), { tone: "mid" }));
    out.push(S(k.cylinder(x, y, G_R, BAY_H + 2, 3, P, 48, 0.5), { tone: "hi", crease: "lo" }));
    const t = k.radialTicks(x, y, G_R - 1.5, 8, 4, G_Z, [1.2, 2.6], P, -Math.PI / 3, (2 * Math.PI) / 3);
    out.push(L(t.minor, { tone: "lo" }), L(t.major, { tone: "mid" }));
    out.push(`<g data-part="gmark-${i}">${L(k.lineOnTop([x + Math.sin(Math.PI / 3) * (G_R - 1.5), y - Math.cos(Math.PI / 3) * (G_R - 1.5)], [x + Math.sin(Math.PI / 3) * (G_R - 5), y - Math.cos(Math.PI / 3) * (G_R - 5)], G_Z, P), { tone: "lo" })}</g>`);
    out.push(TX(k.topMatrix([x - 6, y + 7], G_Z, P, "x"), ["STREAM", "FILE", "SOURCE"][i], { size: 2.2, tone: "mid" }));
    out.push(`<path data-part="gneedle-${i}" class="iso-line" data-tone="hi" data-free="end" d="" style="stroke-width:1.1"/>`);
    out.push(D([at([x, y, G_Z])], { size: 0.8, tone: "hi" }));
  });
  return out.join("");
}

// The LINK pedestal: the network. A speed dial (MB/s, 0–120) and the governor lever (the vSwitch's shaping).
const SPD = { c: [LINK[0] - 10, LINK[1]], r: 14, z: 22 };
const GOV = { pivot: [LINK[0] + 16, LINK[1], 22], len: 16 };
function link() {
  const plan = centred(LINK[0], LINK[1], 56, 30, 2);
  const out = [`<path class="iso-halo" d="${k.haloOf(plan, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(plan, 0, 4, P, 3, 0.4), { tone: "mid" }));
  out.push(S(k.slabOf(k.insetPlan(plan, 4), 4, 16, P, 3, 0.5), { tone: "mid" }));
  out.push(TX(k.sideMatrix([plan.x + 6, front(plan) - 4], 9, P, "left"), "LINK · VSWITCH0", { size: 2.8, tone: "hi" }));
  const [cx, cy] = SPD.c;
  out.push(S(k.cylinder(cx, cy, SPD.r, 20, 2, P, 48, 0.4), { tone: "hi", crease: "lo" }));
  const t = k.radialTicks(cx, cy, SPD.r - 1.4, 24, 4, SPD.z, [1.2, 2.8], P, -0.75 * Math.PI, 1.5 * Math.PI);
  out.push(L(t.minor, { tone: "lo" }), L(t.major, { tone: "mid" }));
  out.push(TX(k.topMatrix([cx - 5, cy + 8], SPD.z, P, "x"), "MB/S", { size: 2.4, tone: "mid" }));
  out.push(`<path data-part="spd-needle" class="iso-line" data-tone="lit" data-free="end" d="" style="stroke-width:1.2"/>`);
  out.push(D([at([cx, cy, SPD.z])], { size: 0.9, tone: "hi" }));
  // governor: a slotted quadrant with the lever in it
  const [gx, gy, gz] = GOV.pivot;
  out.push(S(k.slabOf(centred(gx, gy, 16, 6, 1), 20, 2.4, P, 2, 0.3), { tone: "mid" }));
  out.push(L(k.lineOnTop([gx - 6, gy], [gx + 6, gy], 22.4, P), { tone: "lo" }));
  out.push(TX(k.topMatrix([gx - 7, gy + 7], 22.4, P, "x"), "SHAPING", { size: 2.2, tone: "mid" }));
  out.push(`<path data-part="gov-lever" class="iso-line" data-tone="hi" d="" style="stroke-width:1.6"/>`);
  out.push(`<g data-part="gov-knob">${D([at([gx, gy, gz + GOV.len])], { size: 1.6, tone: "hi" })}</g>`);
  return out.join("");
}

// The iLO console: a small box with a lamp and a serial plate; its cable goes to the host's front.
function ilo() {
  const [x, y] = ILO;
  const plan = centred(x, y, 30, 18, 2);
  const out = [`<path class="iso-halo" d="${k.haloOf(plan, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(plan, 0, 12, P, 3, 0.5), { tone: "mid" }));
  out.push(TX(k.sideMatrix([plan.x + 4, front(plan)], 7.4, P, "left"), "ILO · COM2", { size: 2.6, tone: "hi" }));
  out.push(S(k.cylinder(x + 8, y - 2, 3.2, 12, 2.4, P, 20), { tone: "mid" }));
  out.push(`<g data-part="ilo-lamp">${D([at([x + 8, y - 2, 14.4])], { size: 1.6, tone: "lo" })}</g>`);
  const lines = [];
  for (let i = 0; i < 3; i++) lines.push(k.lineOnTop([x - 12, y - 5 + i * 3], [x + 1, y - 5 + i * 3], 12, P));
  out.push(L(lines.join(""), { tone: "lo", free: true }));
  // cable to the host's front, NIC 1 gland (the iLO shares NIC 1)
  out.push(k.wireSvg(at([plan.x + 8, plan.y, 3]), at([HOST.x + 158, front(HOST), 6]), { via: [at([plan.x + 8, front(HOST) + 17, 0.6]), at([HOST.x + 152, front(HOST) + 17, 0.6]), at([HOST.x + 152, front(HOST) + 3, 0.6])], tone: "mid" }));
  return out.join("");
}

// network cables: host NIC 1 and NIC 2 → LINK; LINK → bay. Flow overlays are toggled live.
const route = {
  nic1: () => [at([HOST.x + 158, front(HOST), 6]), at([HOST.x + 158, front(HOST) + 12, 0.6]), at([LINK[0] - 28, front(HOST) + 12, 0.6]), at([LINK[0] - 28, LINK[1] - 8, 0.6]), at([LINK[0] - 24, LINK[1] - 8, 3])],
  nic2: () => [at([HOST.x + 164, front(HOST), 6]), at([HOST.x + 164, front(HOST) + 7, 0.6]), at([LINK[0] - 22, front(HOST) + 7, 0.6]), at([LINK[0] - 22, LINK[1] - 15, 0.6]), at([LINK[0] - 18, LINK[1] - 15, 3])],
  bay: () => [at([LINK[0] + 28, LINK[1] - 6, 3]), at([BAY.x + 20, LINK[1] - 6, 0.6]), at([BAY.x + 20, front(BAY) + 4, 0.6]), at([BAY.x + 20, front(BAY), 5])],
};
function cables() {
  const out = [];
  for (const [name, fn] of Object.entries(route)) {
    const r = fn();
    out.push(k.wireSvg(r[0], r[r.length - 1], { via: r.slice(1, -1), tone: "mid" }));
    out.push(`<g data-flow-part="${name}" style="display:none">${L(k.pathOf(r), { tone: "lit", flow: true })}</g>`);
  }
  // glands on the host front for the two NICs
  out.push(D([at([HOST.x + 158, front(HOST), 6]), at([HOST.x + 164, front(HOST), 6])], { size: 0.9, tone: "hi" }));
  return out.join("");
}

// ---------- the crane: bridge (moves along x), trolley + hoist + spreader (moves along x and z) ----------
const BX0 = 0; // build position of the bridge
const HZ0 = PARK_Z; // build height of the spreader's underside
// The carriage rides both wall rails; the arm reaches forward from it to just past y = 0, tied back by a rod.
const ARM_Z = RAIL_Z + 12; // underside of the arm
function carriage() {
  const plan = { x: BX0 - 13, y: WALL_Y + 11, w: 26, d: 5, r: 0.8 };
  const out = [S(k.slabOf(plan, LOW_Z - 6, ARM_Z + 14 - (LOW_Z - 6), P, 2, 0.4), { tone: "mid" })];
  // rollers on both rails, as rings on the plate's face
  const fy = front(plan);
  for (const z of [LOW_Z + 3, RAIL_Z + 4.5]) out.push(L(k.sideRing([BX0 - 7, fy, z], 3, "y", P, 16) + k.sideRing([BX0 + 7, fy, z], 3, "y", P, 16), { tone: "mid" }));
  out.push(D([at([BX0 - 10, fy, LOW_Z - 3]), at([BX0 + 10, fy, LOW_Z - 3]), at([BX0 - 10, fy, ARM_Z + 11]), at([BX0 + 10, fy, ARM_Z + 11])], { size: 0.45 }));
  return out.join("");
}
function arm() {
  const plan = { x: BX0 - 6, y: WALL_Y + 16, w: 12, d: 24 - (WALL_Y + 16), r: 1 };
  const out = [S(k.slabOf(plan, ARM_Z, 9, P, 2, 0.6), { tone: "mid" })];
  // girder web on the +x face
  const web = [];
  for (let y = plan.y + 2; y < front(plan) - 14; y += 14) web.push(k.segment([BX0 + 6, y, ARM_Z + 1], [BX0 + 6, y + 14, ARM_Z + 8], P), k.segment([BX0 + 6, y + 14, ARM_Z + 1], [BX0 + 6, y + 14, ARM_Z + 8], P));
  out.push(L(web.join(""), { tone: "lo" }));
  // tie rod from the carriage top to the arm's tip, with a mast on the carriage
  out.push(S(k.slabOf(centred(BX0, WALL_Y + 18, 6, 6, 0.6), ARM_Z + 9, 22, P, 2, 0.3), { tone: "mid" }));
  out.push(L(k.segment([BX0, WALL_Y + 18, ARM_Z + 30], [BX0, front(plan) - 4, ARM_Z + 9], P), { tone: "hi" }));
  out.push(D([at([BX0, WALL_Y + 18, ARM_Z + 30]), at([BX0, front(plan) - 4, ARM_Z + 9])], { size: 0.8, tone: "hi" }));
  // trolley at y = 0 under the arm, with its drum on top
  out.push(S(k.slabOf(centred(BX0, 0, 16, 20, 1.5), ARM_Z - 6, 6, P, 3, 0.4), { tone: "mid" }));
  out.push(S(k.cylinder(BX0, -12, 4, ARM_Z + 9, 5, P, 24), { tone: "mid" }));
  out.push(L(k.knurl(BX0, -12, 4, ARM_Z + 9.5, ARM_Z + 13.5, 20, P), { tone: "lo" }));
  return out.join("");
}
function spreader() {
  const out = [S(k.slabOf(centred(BX0, 0, 34, 34, 1.5), HZ0, 3, P, 3, 0.4), { tone: "mid" })];
  out.push(S(k.slabOf(centred(BX0, 0, 8, 8, 1), HZ0 + 3, 4, P, 2, 0.3), { tone: "mid" }));
  // four hooks hanging at the corners
  out.push(D([[-14, -14], [14, -14], [-14, 14], [14, 14]].map(([dx, dy]) => at([BX0 + dx, dy, HZ0])), { size: 0.9, tone: "hi" }));
  return out.join("");
}

// ---------- the script: one list of steps drives motion and readout ----------
// State: bx bridge x; hz spreader underside z; A/B crate positions [x, z of the crate base]; carry which crate rides
// the hook; gov governor 0 shaped → 1 lifted; spd MB/s; g hash dial progress; ilo, key (SD inserted), wipe,
// pairs (RAID 1+0 marks), deck (new deck dropped in), bond, flow (which cables run).
const lift = (key, atz) => atz - KEEP[key].h; // crate base z when hanging from a spreader at atz
const hostZ = (key) => DECK_TOP + KEEP[key].h; // spreader height when the crate sits on the deck
const bayZ = (key) => BAY_H + KEEP[key].h; // spreader height when the crate sits in its cradle
const INIT = { bx: -40, hz: PARK_Z, A: [KEEP.A.home[0], DECK_TOP], B: [KEEP.B.home[0], DECK_TOP], carry: "", gov: 0, spd: 0, g0: 0, g1: 0, g2: 0, ilo: 0, key: 0, wipe: 0, pairs: 0, deck: 0, bond: 0, flowCopy: 0 };
const SCRIPT = [
  { d: 2.6, text: "01 · as found: esxi 6.7, four single-disk raid 0 drives, eleven vms on one datastore", to: {} },
  { d: 1.0, text: "02 · copy the two keepers to the mac first", to: { bx: KEEP.A.home[0] } },
  { d: 0.8, to: { hz: hostZ("A") } },
  { d: 0.8, carry: "A", to: { hz: PARK_Z, spd: 12, flowCopy: 1 } },
  { d: 3.2, text: "02 · the first trip crawls: 12 mb/s on a gigabit link", to: { bx: -40 } },
  { d: 1.0, text: "03 · found: a 100 mbit/s shaping cap on the vswitch; lifted", to: { gov: 1 } },
  { d: 0.6, to: { spd: 105 } },
  { d: 1.0, text: "03 · 105 mb/s", to: { bx: KEEP.A.bay[0] } },
  { d: 0.8, to: { hz: bayZ("A") } },
  { d: 1.6, carry: "", text: "04 · three hashes: the stream, the file, the source on esxi", to: { g0: 1, g1: 1, g2: 1 }, stagger: ["g0", "g1", "g2"] },
  { d: 0.7, to: { hz: PARK_Z } },
  { d: 1.0, to: { bx: KEEP.B.home[0], g0: 0, g1: 0, g2: 0 } },
  { d: 0.7, to: { hz: hostZ("B") } },
  { d: 0.7, carry: "B", to: { hz: PARK_Z } },
  { d: 1.2, to: { bx: KEEP.B.bay[0] } },
  { d: 0.7, to: { hz: bayZ("B") } },
  { d: 1.4, carry: "", text: "04 · the second keeper, all three hashes match", to: { g0: 1, g1: 1, g2: 1 }, stagger: ["g0", "g1", "g2"] },
  { d: 0.8, to: { hz: PARK_Z, bx: -40, flowCopy: 0, spd: 0 } },
  { d: 2.0, text: "05 · the ilo wakes on the shared nic 1 port: a console with no os", to: { ilo: 1 } },
  { d: 2.0, text: "06 · the sd card goes in: installer, dry run on the serial console", to: { key: 1 } },
  { d: 1.6, text: "07 · wipe: the nine other vms and the esxi datastore go", to: { wipe: 1 } },
  { d: 1.6, text: "07 · the four drives rebuilt as one raid 1+0 volume, 1.82 tb", to: { pairs: 1 } },
  { d: 1.6, text: "08 · xcp-ng 8.3 installs unattended in 12 minutes", to: { deck: 1 } },
  { d: 0.9, text: "09 · both vms streamed back in, hashes compared", to: { bx: KEEP.A.bay[0], g0: 0, g1: 0, g2: 0 } },
  { d: 0.6, to: { hz: bayZ("A") } },
  { d: 0.6, carry: "A", to: { hz: PARK_Z } },
  { d: 1.3, to: { bx: KEEP.A.home[0] } },
  { d: 0.6, to: { hz: hostZ("A") } },
  { d: 0.5, carry: "", to: { hz: PARK_Z } },
  { d: 1.0, to: { bx: KEEP.B.bay[0] } },
  { d: 0.6, to: { hz: bayZ("B") } },
  { d: 0.6, carry: "B", to: { hz: PARK_Z } },
  { d: 1.3, to: { bx: KEEP.B.home[0] } },
  { d: 0.6, to: { hz: hostZ("B") } },
  { d: 0.5, carry: "", to: { hz: PARK_Z } },
  { d: 3.2, text: "10 · nic 1 + nic 2 bonded: vmh000 runs on xcp-ng, under management", to: { bond: 1, bx: -40 } },
  { d: 1.2, text: "10 · nic 1 + nic 2 bonded: vmh000 runs on xcp-ng, under management", reset: true, to: {} },
];
// chapter starts for the arrow keys: every step that carries new text
const CHAPTERS = SCRIPT.map((s, i) => (s.text && (i === 0 || s.text.slice(0, 2) !== (SCRIPT.slice(0, i).reverse().find((q) => q.text) || {}).text?.slice(0, 2)) ? i : -1)).filter((i) => i >= 0);

// ---------- build positions of moving parts (the live script moves them by offsets from these) ----------
const AX = k.axisVector(P, [1, 0, 0]), AY = k.axisVector(P, [0, 1, 0]), AZ = k.axisVector(P, [0, 0, 1]);
const O = at([0, 0, 0]);
const keeperSvg = (key) => crate(0, 0, KEEP[key].w, KEEP[key].d, KEEP[key].h, 0, { keeper: true, name: KEEP[key].name, size: KEEP[key].size });
const expSvg = (rowFilter) => EXP.map(([x, y], i) => ({ x, y, i })).filter(({ y }) => rowFilter(y)).map(({ x, y, i }) => crate(x, y, ...EXP_SIZE[i], DECK_TOP)).join("");

const svg = k.figureSvg({
  width: WIDTH,
  height: HEIGHT,
  label:
    "The host swap: a gantry crane over a bench. The host on the left holds eleven VM crates on an ESXi deck over four drives. The crane copies the two keepers to a holding bay (the Mac), where three hash dials check each one; the first trip crawls until a shaping governor is lifted. The iLO lamp wakes, the SD card goes in, the other crates and the old deck sink away, the drives are paired as RAID 1+0, a new XCP-ng deck drops in, and the keepers are carried back.",
  body: [
    bench(),
    post(LEGX[0]), post(LEGX[1]), wallRails(),
    `<g data-part="carriage">${carriage()}</g>`,
    host(),
    `<g data-part="key" transform="${k.translateAlong(P, [24, 0, 0])}">${sdKey()}</g>`,
    `<g data-part="old">${deck("DATASTORE1 · VMFS · ESXI 6.7 · NO REDUNDANCY", "mid", "mid")}${expSvg((y) => y < 0)}${expSvg((y) => y === 0)}</g>`,
    `<g data-part="new" style="opacity:0" transform="${k.translateAlong(P, [0, 0, 60])}">${deck("LOCAL STORAGE · EXT THIN · XCP-NG 8.3", "hi", "hi")}</g>`,
    `<g data-slot="host-A"></g><g data-slot="host-B"></g>`,
    `<g data-part="old-front">${expSvg((y) => y > 0)}</g>`,
    cables(),
    ilo(),
    link(),
    bay(),
    gauges(),
    `<g data-slot="bay-A"></g><g data-slot="bay-B"></g>`,
    `<g data-part="crate-A">${keeperSvg("A")}</g>`,
    `<g data-part="crate-B">${keeperSvg("B")}</g>`,
    `<path data-part="hoist" class="iso-line" data-tone="mid" d="" style="stroke-width:.9"/>`,
    `<g data-part="spreader">${spreader()}</g>`,
    `<g data-part="bridge">${arm()}</g>`,
  ],
});

// ---------- live script ----------
const live = `
// The figure's state is a pure function of time t (0..LOOP): stepping, pausing and reduced motion all use it.
document.addEventListener("DOMContentLoaded", () => {
  const fig = document.getElementById("hero-fig");
  if (!fig) return;
  const S = ${JSON.stringify(SCRIPT)}, INIT = ${JSON.stringify(INIT)}, CH = ${JSON.stringify(CHAPTERS)};
  const AX = ${JSON.stringify(AX)}, AY = ${JSON.stringify(AY)}, AZ = ${JSON.stringify(AZ)}, O = ${JSON.stringify(O)};
  const KEEP = ${JSON.stringify(KEEP)}, BX0 = ${BX0}, HZ0 = ${HZ0}, ARM_Z = ${ARM_Z};
  const GAUGES = ${JSON.stringify(GAUGES)}, G_R = ${G_R}, G_Z = ${G_Z}, SPD = ${JSON.stringify(SPD)}, GOV = ${JSON.stringify(GOV)};
  const LOOP = S.reduce((a, s) => a + s.d, 0);
  const svg = fig.querySelector("svg"), q = (s) => svg.querySelector(s);
  const pt = (x, y, z) => [O[0] + x * AX[0] + y * AY[0] + z * AZ[0], O[1] + x * AX[1] + y * AY[1] + z * AZ[1]];
  const mv = (dx, dy, dz) => { const a = pt(dx, dy, dz), b = pt(0, 0, 0); return "translate(" + (a[0] - b[0]).toFixed(2) + " " + (a[1] - b[1]).toFixed(2) + ")"; };
  const line = (a, b) => { const p = pt(...a), r = pt(...b); return "M" + p[0].toFixed(2) + " " + p[1].toFixed(2) + "L" + r[0].toFixed(2) + " " + r[1].toFixed(2); };
  const ease = (u) => u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
  const el = { carriage: q('[data-part="carriage"]'), bridge: q('[data-part="bridge"]'), spreader: q('[data-part="spreader"]'), hoist: q('[data-part="hoist"]'), key: q('[data-part="key"]'), old: q('[data-part="old"]'), oldFront: q('[data-part="old-front"]'), nw: q('[data-part="new"]'), pairs: q('[data-part="pairs"]'),
    A: q('[data-part="crate-A"]'), B: q('[data-part="crate-B"]'), spd: q('[data-part="spd-needle"]'), lever: q('[data-part="gov-lever"]'), knob: q('[data-part="gov-knob"]'), ilo: q('[data-part="ilo-lamp"] .iso-dots'), sd: q('[data-part="sd-lamp"] .iso-dots'),
    slots: { "host-A": q('[data-slot="host-A"]'), "host-B": q('[data-slot="host-B"]'), "bay-A": q('[data-slot="bay-A"]'), "bay-B": q('[data-slot="bay-B"]') },
    flows: Object.fromEntries([...svg.querySelectorAll("[data-flow-part]")].map((g) => [g.dataset.flowPart, g])),
    sleds: [0, 1, 2, 3].map((i) => q('[data-part="sled-' + i + '"] .iso-dots')),
    needles: [0, 1, 2].map((i) => q('[data-part="gneedle-' + i + '"]')), marks: [0, 1, 2].map((i) => q('[data-part="gmark-' + i + '"] .iso-line')) };
  const out = document.querySelector("[data-readout-target]");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  // state at time t: replay the script from INIT, interpolating inside the current step
  function stateAt(t) {
    const s = JSON.parse(JSON.stringify(INIT)); let text = S[0].text, acc = 0, idx = 0;
    for (let i = 0; i < S.length; i++) {
      const st = S[i];
      if (st.text) text = st.text;
      if ("carry" in st) { if (s.carry && st.carry === "") s[s.carry] = [s.bx, s.hz - KEEP[s.carry].h]; s.carry = st.carry; }
      const u = Math.min(1, Math.max(0, (t - acc) / st.d)); idx = i;
      for (const [k, v] of Object.entries(st.to)) {
        const from = s[k];
        let w = ease(u);
        if (st.stagger && st.stagger.includes(k)) { const j = st.stagger.indexOf(k), n = st.stagger.length; w = ease(Math.min(1, Math.max(0, u * n - j))); }
        s[k] = from + (v - from) * w;
      }
      if (st.reset) { const w = ease(u); for (const k of ["wipe", "pairs", "deck", "bond", "ilo", "key", "gov", "g0", "g1", "g2"]) s[k] = s[k] * (1 - w); s.fade = w; }
      if (s.carry) s[s.carry] = [s.bx, s.hz - KEEP[s.carry].h];
      if (t < acc + st.d) break;
      acc += st.d;
    }
    return { s, text, idx };
  }
  let shownText = "";
  function draw(t) {
    const { s, text } = stateAt(t);
    el.bridge.setAttribute("transform", mv(s.bx - BX0, 0, 0)); el.carriage.setAttribute("transform", mv(s.bx - BX0, 0, 0));
    el.spreader.setAttribute("transform", mv(s.bx - BX0, 0, s.hz - HZ0));
    el.hoist.setAttribute("d", line([s.bx + 2, 0, s.hz + 7], [s.bx + 2, 0, ARM_Z - 6]) + line([s.bx - 2, 0, s.hz + 7], [s.bx - 2, 0, ARM_Z - 6]));
    for (const key of ["A", "B"]) {
      const [x, z] = s[key];
      const home = KEEP[key].home;
      // the reset fades the keepers back to their starting places
      const fx = s.fade ? x + (home[0] - x) * s.fade : x, fz = s.fade ? z + (${DECK_TOP} - z) * s.fade : z;
      el[key].setAttribute("transform", mv(fx, 0, fz));
      const slot = el.slots[(fx > 0 ? "bay-" : "host-") + key]; if (el[key].parentNode !== slot) slot.appendChild(el[key]);
    }
    el.key.setAttribute("transform", mv(24 * (1 - s.key), 0, 0)); el.key.style.opacity = (s.key < 0.8 ? 1 : Math.max(0, (1 - s.key) / 0.2)).toFixed(3); // seated: only the lamp shows
    el.old.style.opacity = el.oldFront.style.opacity = (1 - s.wipe).toFixed(3);
    el.old.setAttribute("transform", mv(0, 0, -26 * s.wipe)); el.oldFront.setAttribute("transform", mv(0, 0, -26 * s.wipe));
    el.nw.style.opacity = s.deck.toFixed(3); el.nw.setAttribute("transform", mv(0, 0, 60 * (1 - s.deck)));
    el.pairs.style.opacity = s.pairs.toFixed(3);
    // speed needle: 0..120 MB/s over a 270-degree arc; governor lever from -35 (shaped) to +35 degrees (lifted)
    const a = -0.75 * Math.PI + (Math.min(120, s.spd) / 120) * 1.5 * Math.PI;
    el.spd.setAttribute("d", line([SPD.c[0], SPD.c[1], SPD.z + 0.2], [SPD.c[0] + Math.sin(a) * (SPD.r - 3), SPD.c[1] - Math.cos(a) * (SPD.r - 3), SPD.z + 0.2]));
    const th = (-35 + 70 * s.gov) * Math.PI / 180, [gx, gy, gz] = GOV.pivot, tip = [gx + Math.sin(th) * GOV.len, gy, gz + Math.cos(th) * GOV.len];
    el.lever.setAttribute("d", line([gx, gy, gz], tip)); el.knob.setAttribute("transform", mv(tip[0] - gx, 0, tip[2] - (gz + GOV.len)));
    ["g0", "g1", "g2"].forEach((k, i) => {
      const [x, y] = GAUGES[i], b = (-60 + 120 * s[k]) * Math.PI / 180;
      el.needles[i].setAttribute("d", line([x, y, G_Z + 0.2], [x + Math.sin(b) * (G_R - 2.5), y - Math.cos(b) * (G_R - 2.5), G_Z + 0.2]));
      el.marks[i].setAttribute("data-tone", s[k] > 0.97 ? "lit" : "lo");
    });
    el.ilo.setAttribute("data-tone", s.ilo > 0.5 ? "hi" : "lo"); el.ilo.classList.toggle("hero-led-on", s.ilo > 0.5);
    el.sd.setAttribute("data-tone", s.key > 0.9 ? "hi" : "lo"); el.sd.classList.toggle("hero-led-on", s.key > 0.9);
    el.sleds.forEach((d) => { d.classList.toggle("hero-led-on", s.pairs > 0.5); d.setAttribute("data-tone", s.pairs > 0.5 ? "hi" : "mid"); });
    const flow = (n, on) => { const g = el.flows[n]; if (g) g.style.display = on ? "" : "none"; };
    flow("nic1", s.flowCopy > 0.5 || s.bond > 0.5); flow("bay", s.flowCopy > 0.5); flow("nic2", s.bond > 0.5);
    if (text !== shownText) { shownText = text; out.textContent = text; }
  }
  let t = 0, last = 0, frame = 0, visible = false, paused = false;
  const chapterStart = (i) => S.slice(0, CH[i]).reduce((a, s) => a + s.d, 0);
  function tick(now) {
    const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60; last = now;
    if (!paused) t = (t + dt) % LOOP;
    draw(t);
    frame = visible ? requestAnimationFrame(tick) : 0;
  }
  const run = () => { if (!frame && visible && !still.matches) { last = 0; frame = requestAnimationFrame(tick); } };
  // reduced motion: the finished state, just before the reset
  if (still.matches) t = LOOP - S[S.length - 1].d - 0.001;
  draw(t);
  new IntersectionObserver((e) => { visible = e[e.length - 1].isIntersecting; run(); }).observe(fig);
  fig.addEventListener("pointerenter", () => { paused = true; });
  fig.addEventListener("pointerleave", () => { paused = false; });
  fig.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault(); e.stopPropagation(); paused = true;
    let i = 0; CH.forEach((c, j) => { if (chapterStart(j) <= t) i = j; });
    const j = (i + (e.key === "ArrowRight" ? 1 : CH.length - 1)) % CH.length;
    // land at the END of the chapter (just before the next one starts), so its outcome is visible
    const endAt = j + 1 < CH.length ? chapterStart(j + 1) : LOOP - S[S.length - 1].d;
    t = endAt - 0.001; draw(t);
  });
});
`;

// ---------- splice into the page ----------
const css = k.ISO_CSS.replaceAll('.iso[data-theme="light"]', '[data-theme="light"] .iso');
const figureHtml = `<!-- HERO-FIGURE:BEGIN (generated by docs/figures/hero-migration.mjs; edit that, not this) -->
<div class="iso hero-iso" id="hero-fig" tabindex="0" role="img" aria-label="Animated figure: the host swap. Hover to pause; arrow keys step through the chapters.">${svg}</div>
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
console.log("hero figure written into", PAGE, `(${svg.length} bytes of SVG, loop ${SCRIPT.reduce((a, s) => a + s.d, 0).toFixed(1)} s, ${CHAPTERS.length} chapters)`);
