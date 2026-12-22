// r13-01-urgent-overlays.spec.mjs: Atlas phase 3 fix round after Codex 013, item R13-1 (Codex 013-01; FW-8 M1 and M2; R9-C): the
// urgent disclosure stays readable and operable in every overlay state. PORT-ONLY checks (tools/port-only.json), written before the fix
// and seen failing first.
//
// At 1440 full width, 1440 with the dock open, 1120 x 768 and 720 x 450 @2 (200 %), each of four surfaces is opened in turn on a fresh
// load, with a focus mode on so the urgent chip shows:
//   lane card   a lane's card (a real click on its label) and its "Pull forward" (the pull is the focus mode); the card is left open
//   guest card  Show connections on web-01 (selected, then O on its label), then the card of the guest label nearest the chip (a real click on it)
//   fold list   Show connections on web-01, then the fold group nearest the chip opened by a real click (advisor: connections, not
//               Layers, so a fold group stays reachable at 200 %)
//   list        Show connections on web-01, then T on the map
// With the surface open, a NEW unrelated fault is injected (a guest outside the focus turns unreachable: the first of a few candidates
// that raises the count). Then, without dismissing the surface:
//   readable   the changed number is on top at its centre (elementFromPoint), on the chip or on a count the surface repeats
//   keyboard   from inside the surface (its × or, for the fold list, its first entry) Shift+Tab reaches an urgent control that is on top
//              (the chip or the repeated count); Enter opens the list, the arrows reach the new fault's entry (its uuid), Enter shows that
//              guest: the keyboard's place is its label (vm:<uuid>)
//   pointer    a real click on whichever urgent control is on top opens the list ABOVE the surface (the fault's entry on top at its
//              centre) and a real click on the entry shows that guest
//   tab walk   no step of a Tab walk (Shift+Tab and Tab, 25 steps each way, from the surface's anchor) lands on an element outside the
//              surface whose centre the surface covers
// The surface must be open at the start of each path; a path that closes it at the end (the guest shown) is the owner's choice.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, uuidOf, inv, VIEWS, fresh, onTop, urgent, keyOnLabel, vmKey } from "./fw-helpers.mjs";
import { MOCK_NETWORKS } from "../../../fixtures.js";

const SURF = { lane: "the lane card left open by a pull", card: "a guest card", fold: "the fold list", list: "the list panel" };
const NAME = (s, v) => `R13-1 (Codex 013-01, FW-8 M1/M2): ${v}, ${SURF[s]} open: a new unrelated fault's changed count is readable on top (the chip or the surface's repeated count), its uuid is reached by keyboard and by the real pointer without dismissing the surface (the list opening above it), and no Tab step lands on an element the surface covers`;
const PANEL = { lane: "#s3-card", card: "#s3-card", fold: "#s3-fold-list", list: "#s3-list" };
const CANDIDATES = ["dns-01", "mon-01", "media-01", "ci-runner-02", "build-arch-02", "orch-01"];
const laneKey = (name) => `net:${MOCK_NETWORKS.find((n) => n.name === name).uuid}`;
const isOpen = (ev, s) => ev(`(() => { const p = document.querySelector(${J(PANEL[s])}); return Boolean(p && !p.hidden && p.getClientRects().length); })()`);

/** The urgent controls on show: the chip and the surface's repeated count (any element in the panel carrying the count), each with its
 *  number, whether the number is on top at its centre, and where to click. */
const CONTROLS = (panel) => `JSON.stringify((() => { const P = document.querySelector(${J(panel)});
	{ const r0 = P && !P.hidden ? [...P.querySelectorAll(".s3-urgent-rep, #s3-list-urgent")].find((e) => !e.hidden && e.getClientRects().length) ?? P : null; r0?.scrollIntoView({ block: "nearest", inline: "nearest" }); }
	const at = (el, num) => { if (!el || el.hidden || !el.getClientRects().length) return null; const n = num ?? el;
		const r = n.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, hit = document.elementFromPoint(x, y);
		const top = Boolean(hit && (hit === el || el.contains(hit)));
		return { n: Number(n.textContent.trim()), top, x, y, tag: el.tagName, tabbable: el.tabIndex >= 0, hit: hit ? (hit.id || String(hit.className)).slice(0, 40) : null }; };
	const chip = document.getElementById("env-urgent");
	const rep = P ? [...P.querySelectorAll(".s3-urgent-rep, #s3-list-urgent")].find((e) => !e.hidden && e.getClientRects().length) ?? null : null;
	return { chip: at(chip, chip?.querySelector(".env-urgent-n")), rep: rep ? { ...at(rep, rep.querySelector(".n")), id: rep.id || null, cls: String(rep.className) } : null }; })())`;
/** For the Tab walk: is the focused element outside the panel and covered by it at its centre? */
const COVERED = (panel) => `JSON.stringify((() => { const P = document.querySelector(${J(panel)}), a = document.activeElement;
	if (!a || a === document.body || !P || P.hidden) return { id: a?.id ?? null, covered: false };
	const r = a.getBoundingClientRect(), x = Math.min(Math.max((r.left + r.right) / 2, 0), innerWidth - 1), y = Math.min(Math.max((r.top + r.bottom) / 2, 0), innerHeight - 1);
	const hit = document.elementFromPoint(x, y);
	return { id: a.id || a.dataset?.key || String(a.className).slice(0, 30), inPanel: P.contains(a), covered: !P.contains(a) && Boolean(hit && P.contains(hit)) }; })())`;

/** Open the surface (and its focus mode) on a fresh load. → a short record of what was done */
async function openSurface(s3, s) {
	const { ev, wait, page } = s3;
	const chipAt = async () => JSON.parse(await ev(`JSON.stringify((() => { const c = document.getElementById("env-urgent"); if (!c || c.hidden || !c.getClientRects().length) return null; const r = c.getBoundingClientRect(); return [(r.left + r.right) / 2, (r.top + r.bottom) / 2]; })())`));
	const clickEl = async (sel) => { const t = await onTop(ev, sel); if (t.shown && t.top) { await page.mouse.click(t.x, t.y); return "pointer"; } await ev(`(document.querySelector(${J(sel)})?.click(), true)`); return t.shown ? `script (covered: ${t.hit})` : "not shown"; };
	if (s === "lane") {
		const how = await clickEl(`.s3-lbl[data-key="${laneKey("backend")}"]`); await wait(400);
		const pull = await clickEl("#s3-pull-btn"); await wait(900);
		return { how, pull };
	}
	// (O acts on the SELECTED guest: web-01 is selected first, as fw-01 does, then O on its label)
	if (s !== "fold-again") await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`); await wait(300);
	const wk = await vmKey(ev, "web-01"); // (a block's key is its uuid; its label's data-key is "vm:<uuid>")
	// (fold-again: the focus mode is already on; only a fold group is opened again)
	if (s === "fold-again") s = "fold"; else await keyOnLabel(s3, String(wk).startsWith("vm:") ? wk : `vm:${wk}`, "o");
	await wait(600);
	const c = await chipAt();
	if (s === "list") { await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); await wait(600); return { chip: c }; }
	// the label (guest) or the fold group nearest the chip
	const sel = s === "card" ? "#s3-labels .s3-lbl.vm" : "#s3-stage .s3-fold";
	const near = JSON.parse(await ev(`JSON.stringify((() => { const c = ${J(c)}; const els = [...document.querySelectorAll(${J(sel)})].filter((e) => !e.hidden && !e.classList.contains("hid") && e.getClientRects().length);
		const d = (e) => { const r = e.getBoundingClientRect(); return c ? Math.hypot((r.left + r.right) / 2 - c[0], (r.top + r.bottom) / 2 - c[1]) : r.top; };
		els.sort((a, b) => d(a) - d(b)); const e = els[0]; if (!e) return null; e.dataset.r13 = "1"; return { key: e.dataset.key ?? null, text: e.textContent.slice(0, 30), n: els.length }; })())`));
	let how = near ? await clickEl(`${sel}[data-r13="1"]`) : "none";
	await wait(600);
	// (a fold group whose list did not open, or closed again as the labels settled: the next nearest, up to three)
	for (let i = 1; s === "fold" && i < 3 && !(await isOpen(ev, s)); i++) {
		await ev(`(() => { const c = ${J(c)}; const els = [...document.querySelectorAll(${J(sel)})].filter((e) => !e.hidden && e.getClientRects().length); const d = (e) => { const r = e.getBoundingClientRect(); return c ? Math.hypot((r.left + r.right) / 2 - c[0], (r.top + r.bottom) / 2 - c[1]) : r.top; }; els.sort((a, b) => d(a) - d(b)); for (const e of els) delete e.dataset.r13; if (els[${i}]) els[${i}].dataset.r13 = "1"; return true; })()`);
		how = `${how}; then group ${i + 1}: ${await clickEl(`${sel}[data-r13="1"]`)}`; await wait(600);
	}
	return { chip: c, near, how };
}

/** Inject a new fault on the first candidate outside the focus (the count rises by one). → { name, uuid, n0, n1 } or null */
async function newFault(s3, s) {
	const { ev, wait } = s3;
	const n0 = (await urgent(ev)).n;
	// (with the fold list open, a guest whose label is folded into a group is tried last: a fault label is never folded, so its fault
	// dissolves that group, and the map then closes the open fold list: the group it listed is gone)
	const folded = s !== "fold" ? [] : JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#s3-stage .s3-fold")].flatMap((g) => (g.dataset.keys ?? "").split(" ")).filter(Boolean))`));
	const order = [...CANDIDATES.filter((n) => !folded.includes(`vm:${uuidOf(n)}`)), ...CANDIDATES.filter((n) => folded.includes(`vm:${uuidOf(n)}`))];
	for (const name of order) {
		const was = await ev(`(${inv(name)}?.status ?? null)`);
		if (was === null || was !== "ok") continue;
		await ev(`(${inv(name)}.status = "unreachable", ${inv(name)}.detail = "ssh: connect timed out after 8 s", document.dispatchEvent(new Event("vmh:refresh")), true)`);
		const u = await until(wait, async () => { const x = await urgent(ev); return x.n === n0 + 1 ? x : null; }, 5000, 250);
		if (u) return { name, uuid: uuidOf(name), n0, n1: u.n };
		await ev(`(${inv(name)}.status = ${J(was)}, document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(800);
	}
	return null;
}

/** The keyboard path, with the Tab walk's readings. */
async function byKeyboard(s3, s, f) {
	const { ev, wait } = s3;
	const anchor = s === "fold" ? "#s3-fold-list .s3-fold-item" : `${PANEL[s]} .s3-close`;
	const open0 = await isOpen(ev, s);
	await ev(`(document.querySelector(${J(anchor)})?.focus({ preventScroll: true }), true)`);
	const walk = [];
	let opener = null, via = null;
	const ON = `JSON.stringify((() => { const a = document.activeElement; const u = a && (a.id === "env-urgent" || a.classList?.contains("s3-urgent-rep") || a.id === "s3-list-urgent"); if (!u) return null; const r = a.getBoundingClientRect(), hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2); return { id: a.id || String(a.className), top: Boolean(hit && (hit === a || a.contains(hit))) }; })())`;
	// Shift+Tab from the anchor first (a count the surface repeats sits before it), then Tab forward from it (the chip comes after the
	// stage in the document): the first urgent control on top that the keyboard lands on
	for (const [dir, n] of [["Shift+Tab", 25], ["Tab", 40]]) {
		await ev(`(document.querySelector(${J(anchor)})?.focus({ preventScroll: true }), true)`);
		for (let i = 0; i < n; i++) {
			await s3.key(dir); await wait(30);
			walk.push(JSON.parse(await ev(COVERED(PANEL[s]))));
			const on = JSON.parse(await ev(ON));
			if (on?.top) { opener = on; via = dir; break; }
		}
		if (opener) break;
	}
	let reached = null, menuOpen = false;
	if (opener) {
		await s3.key("Enter"); await wait(300);
		menuOpen = (await urgent(ev)).open;
		// into the list (the chip's own disclosure leaves the focus on the chip: Tab steps into its list, which follows it)
		if (!(await ev(`Boolean(document.activeElement?.closest?.("#env-urgent-list"))`))) { await s3.key("Tab"); await wait(60); }
		for (let i = 0; i < 12; i++) { if ((await ev(`document.activeElement?.dataset?.id ?? ""`)) === f.uuid) break; await s3.key("ArrowDown"); await wait(40); }
		if ((await ev(`document.activeElement?.dataset?.id ?? ""`)) === f.uuid) { await s3.key("Enter"); reached = await until(wait, async () => { const a = (await urgent(ev)).active; return a === `vm:${f.uuid}` ? a : null; }, 4000); }
	}
	// the forward half of the Tab walk, from the anchor again (the surface still open, or opened again by the caller)
	const fwd = [];
	if (await isOpen(ev, s)) {
		await ev(`(document.querySelector(${J(anchor)})?.focus({ preventScroll: true }), true)`);
		for (let i = 0; i < 25; i++) { await s3.key("Tab"); await wait(30); fwd.push(JSON.parse(await ev(COVERED(PANEL[s])))); }
	}
	const covered = [...walk, ...fwd].filter((x) => x.covered).map((x) => x.id);
	return { open0, opener, via, menuOpen, reached, covered: [...new Set(covered)], steps: walk.length + fwd.length };
}

/** The pointer path. */
async function byPointer(s3, s, f) {
	const { ev, wait, page } = s3;
	const open0 = await isOpen(ev, s);
	const ctl = JSON.parse(await ev(CONTROLS(PANEL[s])));
	const pick = ctl.chip?.top ? ctl.chip : ctl.rep?.top ? ctl.rep : null;
	if (pick) await page.mouse.click(pick.x, pick.y);
	await until(wait, async () => (await urgent(ev)).open || null, 2000);
	const openWithSurface = (await urgent(ev)).open && (await isOpen(ev, s));
	const lifted = await ev(`JSON.stringify({ attr: document.body.dataset.urgentOpen ?? null, z: getComputedStyle(document.getElementById("s3-focusrow")).zIndex })`);
	const item = await onTop(ev, `#env-urgent-list button[data-id="${f.uuid}"]`);
	if (item.shown && item.top) await page.mouse.click(item.x, item.y);
	const reached = await until(wait, async () => { const a = (await urgent(ev)).active; return a === `vm:${f.uuid}` ? a : null; }, 4000);
	return { open0, via: pick === ctl.chip ? "chip" : pick ? "repeat" : null, ctl, lifted, openWithSurface, item: { top: item.top, hit: item.hit }, reached };
}

for (const view of [VIEWS.full1440, VIEWS.dock1440, VIEWS.w1120, VIEWS.z200]) {
	test.describe(view.name, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		for (const s of ["lane", "card", "fold", "list"]) {
			test(`R13-1: the urgent disclosure with ${SURF[s]} (${view.name})`, mockChecks(NAME(s, view.name)), async ({ s3, check }) => {
				test.setTimeout(120_000);
				const { ev, wait } = s3;
				await fresh(s3, view);
				await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`); await wait(900);
				const setup = await openSurface(s3, s);
				const opened = await isOpen(ev, s);
				const f = opened ? await newFault(s3, s) : null;
				// (the fold list only: the fault's relayout may dissolve the group the list showed, and the map then closes the list itself;
				// the owner opens a fold group again. Said in the detail as refolded; every other surface must still be open.)
				let refolded = false;
				if (f && s === "fold" && !(await isOpen(ev, s))) { refolded = true; await openSurface(s3, "fold-again"); }
				const ctl = f ? JSON.parse(await ev(CONTROLS(PANEL[s]))) : null;
				const readable = Boolean(f && ((ctl.chip?.top && ctl.chip.n === f.n1) || (ctl.rep?.top && ctl.rep.n === f.n1)));
				const surfaceAfterFault = await isOpen(ev, s);
				const k = f ? await byKeyboard(s3, s, f) : null;
				// the pointer path from the surface again: reopened if the keyboard path's choice closed it (the owner's choice)
				let reopened = false;
				if (f && !(await isOpen(ev, s))) { reopened = true; if (s === "list") { await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); } else if (s === "fold") await ev(`(document.querySelector("#s3-stage .s3-fold")?.click(), true)`); await wait(600); }
				const p = f ? await byPointer(s3, s, f) : null;
				const ok = opened && Boolean(f) && readable && surfaceAfterFault
					&& k.open0 && Boolean(k.opener) && k.menuOpen && k.reached === `vm:${f.uuid}` && k.covered.length === 0
					&& p.open0 && Boolean(p.via) && p.openWithSurface && p.item.top && p.reached === `vm:${f.uuid}`;
				// (the detail kept short: the reporter cuts long lines)
				const brief = { opened, fault: f ? `${f.name} ${f.n0}->${f.n1}` : null, readable, chip: ctl?.chip ? [ctl.chip.n, ctl.chip.top, ctl.chip.hit] : null, rep: ctl?.rep ? [ctl.rep.n, ctl.rep.top, ctl.rep.tag] : null, after: surfaceAfterFault,
					refolded, k: k ? { open0: k.open0, opener: k.opener?.id ?? null, via: k.via, menu: k.menuOpen, reached: Boolean(k.reached), covered: k.covered } : null, reopened,
					p: p ? { open0: p.open0, via: p.via, ctl: p.via ? undefined : [p.ctl.chip?.hit, p.ctl.rep?.hit], lifted: p.via ? undefined : p.lifted, menuWithSurface: p.openWithSurface, item: p.item.top ? true : p.item.hit, reached: Boolean(p.reached) } : null, setup: setup.how };
				check(NAME(s, view.name), ok, J(brief));
			});
		}
	});
}
