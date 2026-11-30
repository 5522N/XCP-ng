// hero-host.mjs: builds Fig. 0 of docs/xcpng-migration.html, "the migration day".
//
// The object: vmh000 itself, an HPE ProLiant ML150 Gen9 tower with its side panel off, on a bench beside the
// switch and the Mac that did the work. Inside: the four 1 TB SAS drives in the front cage, the H240 controller,
// two Xeon E5-2620 v4 under their heatsinks, twelve DIMMs (200 GiB), the internal SD card reader, the PSU and the
// rear fan. Two cables (NIC 1, NIC 2) run from the rear to the unmanaged switch; one more to the Mac.
// The figure steps through the day as it happened (PHASES): the copy off ESXi, the iLO on the shared NIC 1 port,
// the SD installer, the RAID 1+0 rebuild, the unattended install, the VM imports and the bond. What lights and
// what flows in each phase matches GUIDE.md; the readout says the same thing.
//
// Drawn with the anatomy skill's iso kit (~/.claude/skills/anatomy, kit/iso-kit.mjs).
// Run from the repository root:  node docs/figures/hero-host.mjs
// It splices docs/xcpng-migration.html between the marker comments HERO-ISO-CSS and HERO-FIGURE (see the end).
// No address, serial number or MAC appears in the drawing.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const k = await import(join(homedir(), ".claude/skills/anatomy/kit/iso-kit.mjs"));
const PAGE = join(process.cwd(), "docs/xcpng-migration.html");

const WIDTH = 760;
const HEIGHT = 470;
const AZIMUTH = 58;

// ---------- world layout: x runs rear (-) to front (+) of the tower, y towards the viewer (the open side), z up ----------
const PLATE = { x: -164, y: -84, w: 298, d: 146, r: 8 };
const PLATE_H = 10;
const FOOT_H = 5;
const T = { x: -20, y: -46, w: 110, d: 50, r: 1.5 }; // tower footprint; front face at x = 90, open side at y = 4
const Z0 = 3; // tower feet height
const TH = 120; // tower height above its feet
const BEZEL_X = 87;
const SW = { x: -134, y: -76, w: 64, d: 26, r: 2 }; // the unmanaged gigabit switch
const SW_H = 9;
const MAC = { x: -150, y: 10, w: 46, d: 32, r: 2.5 }; // the Mac (a laptop), screen hinge on its rear (-x) edge
const DRIVES = 4;
const DRIVE_Z = (i) => Z0 + 8 + i * 11; // sled bottoms, lowest first

const PHASES = [
  { at: 0.0, text: "01 · esxi 6.7: four single-disk raid 0 drives, one spanned datastore", st: { esxi: 1, d: 1 } },
  { at: 2.6, text: "02 · the two keepers copied to the mac, three hashes each", st: { esxi: 1, d: 1, nic1: "out", mac: "in" } },
  { at: 5.2, text: "03 · the ilo wakes on the shared nic 1 port", st: { esxi: 1, d: 1, ilo: 1 } },
  { at: 7.4, text: "04 · the sd card boots the installer: dry run on the serial console", st: { esxi: 1, d: 1, ilo: 1, sd: 1 } },
  { at: 9.8, text: "05 · the array rebuilt as raid 1+0: 1.82 tb in mirrored pairs", st: { pairs: 1, d: 2, ilo: 1 } },
  { at: 12.2, text: "06 · xcp-ng 8.3 installs unattended, packages served from the mac", st: { xcp: 1, pairs: 1, d: 2, ilo: 1, sd: 1, nic1: "in", mac: "out" } },
  { at: 14.8, text: "07 · both vms streamed back in, hashes compared", st: { xcp: 1, pairs: 1, d: 2, ilo: 1, nic1: "in", mac: "out" } },
  { at: 17.4, text: "08 · nic 1 + nic 2 bonded: management and every vm on both links", st: { xcp: 1, pairs: 1, d: 2, ilo: 1, nic1: "both", nic2: "both" } },
];
const LOOP = 20.2;

// ---------- camera ----------
const P = k.fitProjection(
  [...k.boxCorners(PLATE, -PLATE_H - FOOT_H, 0), ...k.boxCorners(T, 0, Z0 + TH + 2), [MAC.x, MAC.y, 34]],
  WIDTH,
  HEIGHT,
  { pad: 20, azimuth: AZIMUTH },
);
const at = (p) => k.iso(p, P);
const S = (paths, style) => k.solidSvg(paths, style);
const L = (d, style) => k.lineSvg(d, style);
const D = (points, style) => k.dotsSvg(points, style);
const TX = (transform, text, style) => k.faceTextSvg(transform, text, style);
const front = (plan) => plan.y + plan.d;
const end = (plan) => plan.x + plan.w;
const box = (x0, x1, y0, y1) => ({ x: x0, y: y0, w: x1 - x0, d: y1 - y0, r: 0.5 });
const quadX = (x, y0, y1, z0, z1) => k.pathOf([at([x, y0, z0]), at([x, y1, z0]), at([x, y1, z1]), at([x, y0, z1])], true); // rectangle on an x-facing plane
const quadY = (y, x0, x1, z0, z1) => k.pathOf([at([x0, y, z0]), at([x1, y, z0]), at([x1, y, z1]), at([x0, y, z1])], true); // rectangle on a y-facing plane
const show = (name, inner, on = false) => `<g data-show="${name}"${on ? "" : ' style="display:none"'}>${inner}</g>`;

// ---------- bench ----------
function bench() {
  const out = [`<path class="iso-halo" d="${k.haloOf(PLATE, -PLATE_H - FOOT_H, PLATE_H, P)}"/>`];
  for (const [x, y] of k.corners(PLATE, 22)) {
    out.push(S(k.cylinder(x, y, 7, -PLATE_H - FOOT_H, 1.6, P, 28), { tone: "lo" }));
    out.push(S(k.cylinder(x, y, 5.4, -PLATE_H - FOOT_H + 1.6, FOOT_H - 1.6, P, 28), { tone: "mid" }));
  }
  out.push(S(k.slabOf(PLATE, -PLATE_H, PLATE_H, P, 8, 1.6), { tone: "mid" }));
  out.push(L(k.planOutline(k.insetPlan(PLATE, 5), 0, P), { tone: "lo" }));
  const screws = k.corners(PLATE, 10);
  out.push(L(screws.map(([x, y]) => k.ring(x, y, 2.2, 0, P, 16)).join(""), { tone: "lo" }));
  out.push(D(screws.map(([x, y]) => at([x, y, 0])), { size: 0.5 }));
  const strip = { x: -140, y: front(PLATE) - 13, w: 196, d: 7, r: 1 };
  out.push(S(k.slabOf(strip, 0, 0.6, P, 3), { tone: "lo", crease: "none" }));
  const ticks = k.topTicks(strip.x + 4, strip.x + strip.w - 4, 4, 5, strip.y + 0.8, 0.6, [2, 3.8], P);
  out.push(L(ticks.minor, { tone: "lo" }), L(ticks.major, { tone: "mid" }));
  const label = { x: 66, y: front(PLATE) - 34, w: 56, d: 15, r: 1 };
  out.push(S(k.slabOf(label, 0, 0.8, P, 3, 0.3), { tone: "mid", crease: "none" }));
  out.push(TX(k.topMatrix([label.x + 4, label.y + 6], 0.8, P, "x"), "VMH000 · 2026.11.29", { size: 3, tone: "hi" }));
  for (const [i, w] of [[0, 40], [1, 30]]) out.push(L(k.lineOnTop([label.x + 4, label.y + 9 + i * 2.6], [label.x + 4 + w, label.y + 9 + i * 2.6], 0.8, P), { tone: "faint", free: true }));
  out.push(D(k.corners(label, 2).map(([x, y]) => at([x, y, 0.8])), { size: 0.4 }));
  return out.join("");
}

// ---------- the switch (GS316: sixteen ports on its +y face) ----------
function switchBox() {
  const out = [`<path class="iso-halo" d="${k.haloOf(SW, 0, 2, P)}"/>`];
  for (const [x, y] of k.corners(SW, 4)) out.push(S(k.cylinder(x, y, 2, 0, 1.4, P, 14), { tone: "lo" }));
  out.push(S(k.slabOf(SW, 1.4, SW_H, P, 3, 0.6), { tone: "mid" }));
  const fy = front(SW);
  const ports = [];
  for (let i = 0; i < 16; i++) {
    const x0 = SW.x + 5 + i * 3.4;
    ports.push(quadY(fy, x0, x0 + 2.6, 3.4, 6.6));
  }
  out.push(L(ports.join(""), { tone: "lo" }));
  out.push(D(Array.from({ length: 16 }, (_, i) => at([SW.x + 6.3 + i * 3.4, fy, 8.4])), { size: 0.35, tone: "lo" }));
  out.push(TX(k.topMatrix([SW.x + 5, SW.y + 8], SW_H + 1.4, P, "x"), "GS316 · UNMANAGED", { size: 2.8, tone: "mid" }));
  out.push(L(k.planOutline(k.insetPlan(SW, 3), SW_H + 1.4, P, 2), { tone: "faint" }));
  return out.join("");
}
const PORT = (i) => [SW.x + 6.3 + i * 3.4, front(SW), 5]; // a port mouth on the switch face

// ---------- the Mac ----------
function mac() {
  const out = [`<path class="iso-halo" d="${k.haloOf(MAC, 0, 2, P)}"/>`];
  out.push(S(k.slabOf(MAC, 0, 2.2, P, 4, 0.5), { tone: "mid" }));
  // keyboard well and trackpad on the deck
  out.push(L(k.planOutline(box(MAC.x + 8, end(MAC) - 14, MAC.y + 4, front(MAC) - 4), 2.2, P, 2), { tone: "lo" }));
  const keys = [];
  for (let r = 0; r < 5; r++) keys.push(k.lineOnTop([MAC.x + 10 + r * 4.2, MAC.y + 6], [MAC.x + 10 + r * 4.2, front(MAC) - 6], 2.2, P));
  out.push(L(keys.join(""), { tone: "faint" }));
  out.push(L(k.planOutline(box(end(MAC) - 11, end(MAC) - 3, MAC.y + 9, front(MAC) - 9), 2.2, P, 2), { tone: "lo" }));
  // the screen: a thin panel standing on the rear edge, facing +x
  const scr = { x: MAC.x, y: MAC.y + 0.5, w: 1.6, d: MAC.d - 1, r: 0.6 };
  out.push(S(k.slabOf(scr, 2.2, 28, P, 2, 0.3), { tone: "mid" }));
  const sx = end(scr);
  out.push(L(quadX(sx, MAC.y + 3, front(MAC) - 3, 5, 27.4), { tone: "lo" }));
  // a terminal on the screen: rule lines stand for text
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push(k.segment([sx, front(MAC) - 5, 24.5 - i * 3], [sx, front(MAC) - 5 - [18, 12, 21, 9, 16, 6][i], 24.5 - i * 3], P));
  out.push(L(rows.join(""), { tone: "mid", free: true }));
  return out.join("");
}

// ---------- the tower: shell behind, interior, then the front and the lid ----------
function towerBack() {
  const out = [`<path class="iso-halo" d="${k.haloOf(T, 0, 2, P)}"/>`];
  for (const [x, y] of [[T.x + 6, T.y + 6], [end(T) - 6, T.y + 6], [T.x + 6, front(T) - 6], [end(T) - 6, front(T) - 6]]) out.push(S(k.cylinder(x, y, 3.4, 0, Z0, P, 18), { tone: "lo" }));
  out.push(S(k.slabOf(T, Z0, 3, P, 2, 0.4), { tone: "mid" })); // bottom pan
  out.push(S(k.slabOf({ x: T.x, y: T.y, w: T.w, d: 3, r: 0.5 }, Z0 + 3, TH - 6, P, 2), { tone: "mid" })); // far side wall
  out.push(S(k.slabOf({ x: T.x, y: T.y + 3, w: 3, d: T.d - 3, r: 0.5 }, Z0 + 3, TH - 6, P, 2), { tone: "mid" })); // rear wall
  return out.join("");
}

function board() {
  const out = [];
  const by = T.y + 3; // the board lies on the far wall's inner face
  const plan = { x: T.x + 6, y: by, w: 78, d: 1.4, r: 0.3 };
  out.push(S(k.slabOf(plan, Z0 + 26, 84, P, 2), { tone: "mid", crease: "lo" }));
  const fy = front(plan);
  // screw standoffs and a few traces on the board face
  out.push(D([[plan.x + 3, Z0 + 29], [end(plan) - 3, Z0 + 29], [plan.x + 3, Z0 + 107], [end(plan) - 3, Z0 + 107]].map(([x, z]) => at([x, fy, z])), { size: 0.45 }));
  out.push(L(quadY(fy, plan.x + 4, plan.x + 30, Z0 + 31, Z0 + 37) + quadY(fy, plan.x + 40, plan.x + 74, Z0 + 31, Z0 + 37), { tone: "faint" }));
  return out.join("");
}

function sdReader() {
  // the internal SD card reader on the board, low down: the card sticks out towards the open side
  const by = T.y + 4.4;
  const out = [S(k.slabOf({ x: T.x + 46, y: by, w: 12, d: 5, r: 0.5 }, Z0 + 40, 3, P, 2), { tone: "mid" })];
  out.push(S(k.slabOf({ x: T.x + 48, y: by + 5, w: 8, d: 6, r: 0.4 }, Z0 + 41.2, 0.8, P, 2), { tone: "hi", crease: "lo" }));
  out.push(show("sd", D([at([T.x + 47.5, by + 5, Z0 + 43])], { size: 1.1, tone: "hi" })));
  out.push(TX(k.topMatrix([T.x + 48.6, by + 9.6], Z0 + 42, P, "x"), "SD", { size: 2.2, tone: "hi" }));
  return out.join("");
}

function h240() {
  // the controller: a card in a slot, horizontal, its bracket on the rear wall
  const by = T.y + 4.4;
  const card = { x: T.x + 3, y: by, w: 40, d: 28, r: 0.5 };
  const out = [S(k.slabOf({ x: T.x + 3, y: by, w: 2, d: 30, r: 0.3 }, Z0 + 44, 14, P, 2), { tone: "mid" })]; // bracket
  out.push(S(k.slabOf(card, Z0 + 52, 1.4, P, 2, 0.3), { tone: "mid" }));
  out.push(S(k.slabOf({ x: T.x + 16, y: by + 8, w: 10, d: 10, r: 0.6 }, Z0 + 53.4, 3, P, 2, 0.3), { tone: "mid" })); // controller chip heatsink
  const fins = [];
  for (let i = 1; i < 5; i++) fins.push(k.lineOnTop([T.x + 16 + i * 2, by + 8.6], [T.x + 16 + i * 2, by + 17.4], Z0 + 56.4, P));
  out.push(L(fins.join(""), { tone: "lo" }));
  out.push(S(k.slabOf({ x: end(card) - 5, y: by + 6, w: 4, d: 16, r: 0.4 }, Z0 + 53.4, 2.2, P, 2), { tone: "mid" })); // SAS connector
  out.push(TX(k.topMatrix([T.x + 6, by + 24], Z0 + 53.4, P, "x"), "H240 · RAID", { size: 2.6, tone: "hi" }));
  return out.join("");
}

function cpus() {
  const out = [];
  const by = T.y + 4.4;
  const sinks = [T.x + 34, T.x + 60];
  for (const x of sinks) {
    // DIMMs either side: thin sticks standing out of the board
    for (const dx of [-11, -8.5, -6, 19, 21.5, 24]) {
      out.push(S(k.slabOf({ x: x + dx, y: by, w: 1.3, d: 15, r: 0.2 }, Z0 + 78, 22, P, 2), { tone: "mid", crease: "none" }));
    }
    out.push(S(k.slabOf({ x, y: by, w: 16, d: 19, r: 1 }, Z0 + 80, 18, P, 3, 0.4), { tone: "mid" }));
    const fins = [];
    for (let i = 1; i < 8; i++) fins.push(k.lineOnTop([x + i * 2, by + 0.8], [x + i * 2, by + 18.2], Z0 + 98, P));
    out.push(L(fins.join(""), { tone: "lo" }));
    // fins also show on the +y face as vertical slots
    const slots = [];
    for (let i = 1; i < 8; i++) slots.push(k.rise([x + i * 2, by + 19], Z0 + 82, Z0 + 96, P));
    out.push(L(slots.join(""), { tone: "faint" }));
  }
  out.push(TX(k.sideMatrix([T.x + 34, by + 19], Z0 + 76, P, "left"), "2 × E5-2620 V4 · 200 GIB", { size: 2.4, tone: "mid" }));
  return out.join("");
}

function psuFan() {
  const out = [];
  const by = T.y + 4.4;
  // PSU at the rear top
  out.push(S(k.slabOf({ x: T.x + 3, y: by, w: 26, d: 34, r: 0.8 }, Z0 + 92, 22, P, 2, 0.4), { tone: "mid" }));
  const vents = [];
  for (let z = Z0 + 96; z < Z0 + 112; z += 3) vents.push(k.segment([T.x + 6, by + 34, z], [T.x + 26, by + 34, z], P));
  out.push(L(vents.join(""), { tone: "lo" }));
  out.push(TX(k.sideMatrix([T.x + 6, by + 34], Z0 + 94.5, P, "left"), "PSU", { size: 2.4, tone: "mid" }));
  // rear fan: housing on the rear wall, the rotor seen on its +x face
  const fx = T.x + 9;
  out.push(S(k.slabOf({ x: T.x + 3, y: T.y + 8, w: 6, d: 30, r: 0.6 }, Z0 + 60, 28, P, 2), { tone: "mid" }));
  const c = [fx, T.y + 23, Z0 + 74];
  out.push(L(k.sideRing(c, 12, "x", P, 40) + k.sideRing(c, 3, "x", P, 16), { tone: "mid" }));
  const blades = [];
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2;
    blades.push(k.segment([fx, c[1] + 3 * Math.cos(a), c[2] + 3 * Math.sin(a)], [fx, c[1] + 11.4 * Math.cos(a + 0.5), c[2] + 11.4 * Math.sin(a + 0.5)], P));
  }
  out.push(L(blades.join(""), { tone: "lo" }));
  return out.join("");
}

function driveCage() {
  // the cage behind the bezel: its open +y side shows the four drives' bodies and the backplane
  const cage = { x: BEZEL_X - 30, y: T.y + 6, w: 30, d: 40, r: 0.6 };
  const out = [S(k.slabOf(cage, Z0 + 4, 48, P, 2, 0.3), { tone: "mid" })];
  const fy = front(cage);
  for (let i = 0; i < DRIVES; i++) out.push(L(quadY(fy, cage.x + 2, BEZEL_X - 1, DRIVE_Z(i) + 0.6, DRIVE_Z(i) + 9.4), { tone: "lo" }));
  out.push(L(k.rise([cage.x + 1.2, fy], Z0 + 6, Z0 + 50, P), { tone: "faint" })); // backplane edge
  return { svg: out.join(""), cage };
}

function sasCable(cage) {
  // controller → drive backplane: a ribbon in screen space with terminal dots on both connectors
  const by = T.y + 4.4;
  return k.wireSvg(at([T.x + 43, by + 14, Z0 + 55]), at([cage.x + 1.2, front(cage), Z0 + 44]), { via: [at([T.x + 47, by + 22, Z0 + 55]), at([cage.x - 4, front(cage) - 2, Z0 + 47])], tone: "mid" });
}

function towerFront() {
  const out = [];
  // bezel: the front panel, standing on the pan
  const bez = { x: BEZEL_X, y: T.y, w: end(T) - BEZEL_X, d: T.d, r: 0.6 };
  out.push(S(k.slabOf(bez, Z0 + 3, TH - 6, P, 2, 0.4), { tone: "mid" }));
  const fx = end(T);
  // drive sleds on the face, each with two LEDs and a handle; brackets show the RAID 1+0 mirror pairs
  for (let i = 0; i < DRIVES; i++) {
    const z = DRIVE_Z(i);
    out.push(S(k.slabOf({ x: fx, y: T.y + 6, w: 2.2, d: 38, r: 0.4 }, z, 9, P, 2, 0.3), { tone: "mid" }));
    out.push(L(k.segment([fx + 2.2, T.y + 12, z + 2.2], [fx + 2.2, T.y + 34, z + 2.2], P), { tone: "lo" }));
    out.push(L(k.segment([fx + 2.2, T.y + 12, z + 6.8], [fx + 2.2, T.y + 34, z + 6.8], P), { tone: "faint" }));
    out.push(`<g data-part="drive-led-${i}">${D([at([fx + 2.2, T.y + 39, z + 6]), at([fx + 2.2, T.y + 41.6, z + 6])], { size: 0.8, tone: "mid" })}</g>`);
  }
  const pair = (a, b) => k.pathOf([at([fx + 2.2, T.y + 4.6, DRIVE_Z(a) + 2]), at([fx + 2.2, T.y + 3.2, DRIVE_Z(a) + 2]), at([fx + 2.2, T.y + 3.2, DRIVE_Z(b) + 7]), at([fx + 2.2, T.y + 4.6, DRIVE_Z(b) + 7])]);
  out.push(show("pairs", L(pair(0, 1) + pair(2, 3), { tone: "lit" })));
  // optical drive, USB, power and UID buttons
  out.push(S(k.slabOf({ x: fx, y: T.y + 8, w: 1, d: 34, r: 0.3 }, Z0 + 82, 7, P, 2), { tone: "mid", crease: "none" }));
  out.push(L(k.segment([fx + 1, T.y + 12, Z0 + 85.5], [fx + 1, T.y + 30, Z0 + 85.5], P), { tone: "lo" }));
  out.push(L(k.sideRing([fx, T.y + 40, Z0 + 104], 2.4, "x", P, 20) + k.sideRing([fx, T.y + 33, Z0 + 104], 1.4, "x", P, 14), { tone: "mid" }));
  out.push(L(quadX(fx, T.y + 8, T.y + 12, Z0 + 101, Z0 + 103), { tone: "lo" }));
  // the hypervisor label plate changes with the day
  out.push(S(k.slabOf({ x: fx, y: T.y + 6, w: 0.8, d: 38, r: 0.3 }, Z0 + 62, 10, P, 2), { tone: "mid", crease: "none" }));
  out.push(show("esxi", TX(k.sideMatrix([fx + 0.8, T.y + 42], Z0 + 69.4, P, "right"), "ESXI 6.7 · VSPHERE", { size: 3.3, tone: "mid" }), true));
  out.push(show("xcp", TX(k.sideMatrix([fx + 0.8, T.y + 42], Z0 + 69.4, P, "right"), "XCP-NG 8.3 · XEN", { size: 3.3, tone: "hi" })));
  out.push(TX(k.sideMatrix([fx, T.y + 42], Z0 + 114, P, "right"), "PROLIANT ML150 GEN9", { size: 2.6, tone: "mid" }));
  // the open side's frame: the edges of the walls the panel slid over
  out.push(S(k.slabOf({ x: T.x, y: front(T) - 2, w: BEZEL_X - T.x, d: 2, r: 0.3 }, Z0 + 3, 3, P, 2), { tone: "mid", crease: "none" }));
  // lid
  out.push(S(k.slabOf(T, Z0 + TH - 3, 3, P, 2, 0.6), { tone: "mid" }));
  out.push(L(k.planOutline(k.insetPlan(T, 6), Z0 + TH, P, 2), { tone: "faint" }));
  out.push(D(k.corners(T, 3).map(([x, y]) => at([x, y, Z0 + TH])), { size: 0.45 }));
  return out.join("");
}

// ---------- cables: rear ports → switch, Mac → switch; flows overlay them by phase ----------
const NIC = [[-26, 26], [-22, 22]]; // [y at the rear, z at the rear] for NIC 1 and NIC 2
function cableRoute(n) {
  const [y, z] = NIC[n];
  const port = PORT(9 + n);
  return [at([T.x, y, z]), at([T.x - 24, y, z]), at([T.x - 24, y, 0.6]), at([port[0], y, 0.6]), at([port[0], front(SW) + 2, 0.6]), at(port)];
}
function macRoute() {
  const port = PORT(2);
  return [at([MAC.x + 20, MAC.y, 1]), at([MAC.x + 20, MAC.y - 8, 0.6]), at([port[0], MAC.y - 8, 0.6]), at([port[0], front(SW) + 2, 0.6]), at(port)];
}
const poly = (pts) => k.pathOf(pts);
function cables() {
  const out = [];
  for (const n of [0, 1]) {
    const r = cableRoute(n);
    out.push(k.wireSvg(r[0], r[r.length - 1], { via: r.slice(1, -1), tone: "mid" }));
    out.push(`<g data-flow-part="nic${n + 1}" style="display:none">${L(poly(r), { tone: "lit", flow: true })}</g>`);
  }
  const m = macRoute();
  out.push(k.wireSvg(m[0], m[m.length - 1], { via: m.slice(1, -1), tone: "mid" }));
  out.push(`<g data-flow-part="mac" style="display:none">${L(poly(m), { tone: "lit", flow: true })}</g>`);
  // the iLO shares NIC 1: its link light at the rear port
  out.push(show("ilo", D([at([T.x - 24, NIC[0][0], NIC[0][1]])], { size: 1.2, tone: "hi" })));
  return out.join("");
}

// ---------- assemble, back to front ----------
const cage = driveCage();
const svg = k.figureSvg({
  width: WIDTH,
  height: HEIGHT,
  label:
    "vmh000, an HPE ProLiant ML150 Gen9 tower, with its side panel off on a bench beside an unmanaged switch and the Mac. The animation steps through the migration day: VMs copied off ESXi, the iLO brought onto NIC 1, the SD card booting the installer, the four drives rebuilt as RAID 1+0, XCP-ng installed, the VMs streamed back and the two NICs bonded.",
  body: [bench(), switchBox(), cables(), mac(), towerBack(), board(), psuFan(), h240(), sdReader(), cpus(), cage.svg, sasCable(cage.cage), towerFront()],
});

// ---------- live script ----------
const live = `
// runs after the page is parsed: the readout line sits below the figure
document.addEventListener("DOMContentLoaded", () => {
  const fig = document.getElementById("hero-fig");
  if (!fig) return;
  const PH = ${JSON.stringify(PHASES)}, LOOP = ${LOOP}, DRIVES = ${DRIVES};
  const svg = fig.querySelector("svg");
  const shows = [...svg.querySelectorAll("[data-show]")];
  const flows = Object.fromEntries([...svg.querySelectorAll("[data-flow-part]")].map((g) => [g.dataset.flowPart, g]));
  const leds = Array.from({ length: DRIVES }, (_, i) => svg.querySelector('[data-part="drive-led-' + i + '"] .iso-dots'));
  const out = document.querySelector("[data-readout-target]");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let t = 0, last = 0, frame = 0, visible = false, paused = false, shown = -1;
  const indexAt = (time) => { let j = 0; PH.forEach((q, i) => { if (time >= q.at) j = i; }); return j; };
  // flow direction: "out" runs from the first point of the path, "in" against it, "both" alternates
  function setFlow(name, mode) {
    const g = flows[name]; if (!g) return;
    g.style.display = mode ? "" : "none";
    const line = g.querySelector("path"); if (line) line.style.animationDirection = mode === "in" ? "reverse" : mode === "both" ? "alternate" : "normal";
  }
  function draw(i) {
    if (i === shown) return; shown = i;
    const st = PH[i].st;
    for (const g of shows) g.style.display = st[g.dataset.show] ? "" : "none";
    setFlow("nic1", st.nic1); setFlow("nic2", st.nic2); setFlow("mac", st.mac);
    // drive lights: one each while they are separate RAID 0 volumes, all lit (accent) as one RAID 1+0 array
    leds.forEach((d) => { d.setAttribute("data-tone", st.d === 2 ? "hi" : "mid"); d.classList.toggle("hero-led-on", st.d === 2); });
    out.textContent = PH[i].text;
  }
  function tick(now) {
    const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60; last = now;
    if (!paused) t = (t + dt) % LOOP;
    draw(indexAt(t));
    frame = visible ? requestAnimationFrame(tick) : 0;
  }
  const run = () => { if (!frame && visible && !still.matches) { last = 0; frame = requestAnimationFrame(tick); } };
  draw(still.matches ? PH.length - 1 : 0);
  if (still.matches) t = PH[PH.length - 1].at;
  new IntersectionObserver((e) => { visible = e[e.length - 1].isIntersecting; run(); }).observe(fig);
  fig.addEventListener("pointerenter", () => { paused = true; });
  fig.addEventListener("pointerleave", () => { paused = false; });
  fig.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault(); e.stopPropagation(); paused = true;
    const j = (indexAt(t) + (e.key === "ArrowRight" ? 1 : PH.length - 1)) % PH.length;
    t = PH[j].at + 0.001; draw(j);
  });
});
`;

// ---------- splice into the page ----------
const css = k.ISO_CSS.replaceAll('.iso[data-theme="light"]', '[data-theme="light"] .iso');
const figureHtml = `<!-- HERO-FIGURE:BEGIN (generated by docs/figures/hero-host.mjs; edit that, not this) -->
<div class="iso hero-iso" id="hero-fig" tabindex="0" role="img" aria-label="Animated figure: the migration day on vmh000. Hover to pause; arrow keys step through the phases.">${svg}</div>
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
