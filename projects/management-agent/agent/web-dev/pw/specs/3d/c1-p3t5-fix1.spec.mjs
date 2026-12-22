// c1-p3t5-fix1.spec.mjs: CATCH-UP 1 (the phase 3 branch feat/atlas-p3 at 3d14cd2): the five checks scene3d-test.mjs gained in Atlas
// P3 Task 5's fix round 1 (061bc26, ea0d537; review I1, M1-M5, ruling T5-M1) after the port's base dfd9347. Four of them sit INSIDE
// chains that work package P4 already ported (p4-p3t5.spec.mjs). They are not added to P4's tests (that would change tests whose
// checks are pinned to the base console); each test here reaches the new check's precondition by the same steps the old chain took
// before it, with the same waits, and declares only the new names:
//   M3      the cold path (band collapsed from the start, a stored search), one chip choice: each scene source read at most once
//   M5/M2/M1 the main chain up to the injected db-01 fault (focus line and chip showing): the chip's ARIA, no live region, an ink rule
//   M4      a fresh load with q=dmz and db-01 unreachable, the camera panned until db-01 sits beside the focus row: choosing it
//   I1 x2   the chip is reachable while the map cannot draw (a forced WebGL failure; three.js held loading): one test per mode
//
// NEEDS THE PHASE 3 CONSOLE at ea0d537 or later (the fix round's code): against an older agent/web these checks fail (the old suite's
// own red run at dfd9347 is recorded in 061bc26's message). Not skipped and not test.fail, on purpose.
//
// Waits: the old chain's waits are kept where they measure or where a later read depends on the state they leave (the M3 count after
// the runner's 5 s, the M4 drags' 900 ms and the 1.5 s "the camera stays", the I1 settles that also bound when the forced failure has
// reported). The prefix steps copy p4-p3t5.spec.mjs (itself verbatim from scene3d-test.mjs).
import { test, expect, mockChecks } from "../../lib/s3.mjs";
import { waitReady } from "../../lib/con.mjs";
import { L, p4s3 } from "./p4-helpers.mjs";

const J5 = (x) => JSON.stringify(x);
/** The urgent disclosure's state as the page shows it (verbatim, scene3d-test.mjs head 890). */
const T5 = async (ev) => JSON.parse(await ev(`JSON.stringify((() => { const s = window.__mock.sceneStats?.() ?? {};
	const chip = document.querySelector("#env-urgent"), list = document.querySelector("#env-urgent-list");
	const st = document.querySelector("#s3-stage"), W = st?.clientWidth ?? 0, H = st?.clientHeight ?? 0;
	const blocks = Object.fromEntries((s.blocks ?? []).map((b) => [b.name, { key: b.key, dim: b.look?.dim ?? null, shell: b.look?.shellRole ?? null, inView: Boolean(b.at && b.at.x > 0 && b.at.x < W && b.at.y > 0 && b.at.y < H) }]));
	const labels = Object.fromEntries([...document.querySelectorAll("#s3-labels .s3-lbl.vm")].map((b) => [b.querySelector(".n")?.textContent ?? "", { dim: b.classList.contains("dim"), hid: b.classList.contains("hid"), key: b.dataset.key }]));
	const folded = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((g) => !g.hidden).flatMap((g) => (g.dataset.keys ?? "").split(" ").filter(Boolean));
	return { focus: s.focus ?? null, locate: s.locate ?? null, ring: s.ring ?? null, camera: s.camera?.matrix ?? null, preset: s.preset?.current ?? null, sel: window.__mock.selection?.() ?? null,
		band: document.body.dataset.band, q: document.querySelector("#fleet-q")?.value ?? null, canvas: !!document.querySelector("#s3-stage canvas"),
		chip: chip ? { tag: chip.tagName, type: chip.getAttribute("type"), text: chip.textContent, hidden: chip.hidden || !chip.offsetParent, inStrip: !!chip.closest("#env-strip"), inBar: !!chip.closest("#tab-3d"), expanded: chip.getAttribute("aria-expanded") } : null,
		list: list && !list.hidden ? [...list.querySelectorAll("button[data-id]")].map((b) => ({ id: b.dataset.id, text: b.textContent })) : null,
		blocks, labels, folded }; })())`));
const inv = (n) => `window.__mock.inventory.vms.find((e) => e.vm === ${JSON.stringify(n)})`;
/** The storage the old chain had set before these steps (p4-p3t5.spec.mjs's opening): labels "auto", no stored search or band. */
const freshStorage = async (s3) => {
	await s3.go("#theme=dark&tab=environment", 0, { frame: false });
	await s3.ev(`(localStorage.removeItem("vmh-fleet"), localStorage.removeItem("vmh-env-band"), localStorage.setItem("vmh-3d-labels", JSON.stringify("auto")), true)`);
};

test("P3 T5 fix 1 (M3): one chip choice from the collapsed band draws the scene once", mockChecks(
	"P3 T5 fix 1 (M3): a chip choice with the band collapsed reads each of the scene's sources at most once (one render, not two)"), async ({ s3, page, check }) => {
	const { ev, wait } = s3;
	// The cold path's opening, as p4-p3t5.spec.mjs: a fresh load with the band collapsed and a stored fleet search; the chip counted.
	await s3.go("#theme=dark&tab=environment&band=collapsed&q=dmz", 0, { frame: false }); await waitReady(page);
	await expect.poll(async () => (await T5(ev)).chip?.text ?? null, { timeout: 10_000 }).toBe("2 urgent outside focus").catch(() => {});
	await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400); // (the runner's 400 ms: the list opens)
	const callsC0 = await ev(`window.__mock.calls.length`);
	await ev(`([...document.querySelectorAll("#env-urgent-list button[data-id]")].find((b) => /cache-01/.test(b.textContent))?.click(), true)`);
	await wait(5000); // (measures: the runner's 5 s after the choice; "at most once" is counted over it, so a second render had the time to read)
	{ // (fix round 1, M3) one chip choice from the collapsed band draws the scene ONCE: each of the scene's reads is asked for at most once
		const paths = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.slice(${callsC0}).map((c) => c.path.split("?")[0]))`));
		const SRC = ["/api/view/vms", "/api/view/inventory", "/api/view/networks", "/api/view/hardware", "/api/view/backups", "/api/view/patch-status"];
		const twice = SRC.filter((p) => paths.filter((x) => x === p).length > 1);
		check("P3 T5 fix 1 (M3): a chip choice with the band collapsed reads each of the scene's sources at most once (one render, not two)",
			twice.length === 0 && paths.includes("/api/view/hardware"), J5({ twice, counts: Object.fromEntries(SRC.map((p) => [p, paths.filter((x) => x === p).length])) }));
	}
});

test("P3 T5 fix 1 (M5, M2, M1): the chip's ARIA, the focus line's role and rule, with a fault outside focus", mockChecks(
	"P3 T5 fix 1 (M5, M2, M1): the chip is a plain disclosure (no aria-haspopup), the focus line is no live region, and its rule is ink (--ink-2), not mint"), async ({ s3, check }) => {
	test.setTimeout(120_000);
	const p = p4s3(s3), { ev, wait } = s3, key = p.key;
	const reread = async (ms = 2500) => { await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(ms); };
	// The main chain's steps up to its injected fault (p4-p3t5.spec.mjs, the old lines 921-951), without their checks.
	await freshStorage(s3);
	await s3.go("#theme=dark&tab=environment");
	await ev(`(${inv("log-01")}.status = "ok", ${inv("cache-01")}.units.watched.forEach((u) => (u.active = "active", u.sub = "running")), true)`);
	await reread();
	await ev(`(() => { const f = document.querySelector("#fleet-q"); f.value = "dmz"; f.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await wait(800);
	await ev(`(${L("vpn-01")}[0]?.click(), true)`); await wait(600);
	await ev(`([...document.querySelectorAll("#s3-card:not([hidden]) button")].find((x) => /connections/i.test(x.textContent))?.click(), true)`); await wait(800);
	await key("Escape"); await wait(500);
	await ev(`(${inv("db-01")}.status = "unreachable", ${inv("db-01")}.detail = "ssh: connect timed out after 8 s", true)`);
	await reread(3000);
	{ // (fix round 1) M5: a disclosure (aria-expanded + aria-controls, no aria-haspopup); M2: the focus line is not a live region (setConnections
		// announces through #s3-live); M1 (ruling T5-M1): the focus line's rule is ink (--ink-2), never mint (mint is selection and keyboard focus)
		const a = JSON.parse(await ev(`JSON.stringify((() => { const c = document.querySelector("#env-urgent"), f = document.querySelector("#s3-focus");
			const probe = document.body.appendChild(document.createElement("span")); probe.style.color = "var(--ink-2)"; const ink2 = getComputedStyle(probe).color; probe.remove();
			return { popup: c?.getAttribute("aria-haspopup") ?? null, controls: c?.getAttribute("aria-controls") ?? null, expanded: c?.getAttribute("aria-expanded") ?? null, role: f?.getAttribute("role") ?? null, live: f?.getAttribute("aria-live") ?? null,
				rule: f ? getComputedStyle(f).borderLeftColor : null, ink2 }; })())`));
		check("P3 T5 fix 1 (M5, M2, M1): the chip is a plain disclosure (no aria-haspopup), the focus line is no live region, and its rule is ink (--ink-2), not mint",
			a.popup === null && a.controls === "env-urgent-list" && a.expanded === "false" && a.role === null && a.live === null && a.rule === a.ink2, J5(a));
	}
});

test("P3 T5 fix 1 (M4): a guest fully visible beside the focus row is located without moving the camera", mockChecks(
	"P3 T5 fix 1 (M4): db-01 fully visible at the top left, beside the focus row: choosing it plays the ring and leaves the camera matrix as it was"), async ({ s3, check }) => {
	test.setTimeout(120_000);
	const p = p4s3(s3), { ev, wait } = s3, send = p.send;
	await freshStorage(s3);
	// -- (fix round 1, M4) a guest fully visible at the top LEFT, under the toolbar but beside the focus row (which hangs only under the
	// toolbar's right end): choosing it leaves the camera exactly where it is. The camera is dragged (right button: pan) until db-01's
	// block lies wholly below the toolbar, left of the focus row, with its centre above the row's bottom edge.
	await s3.go("#theme=dark&tab=environment&q=dmz", 4000); // (the runner's 4 s after the load: the scene settles before the drags)
	await ev(`(${inv("db-01")}.status = "unreachable", document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(3000); // (the runner's re-read settle)
	const geo = async () => JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect();
		const rel = (e) => { if (!e || e.hidden) return null; const r = e.getBoundingClientRect(); return { x0: r.left - st.left, x1: r.right - st.left, y0: r.top - st.top, y1: r.bottom - st.top }; };
		const b = (window.__mock.sceneStats?.()?.blocks ?? []).find((x) => x.name === "db-01");
		const c = document.querySelector("#s3-stage canvas"); let free = null;
		for (let y = st.height - 12; y > st.height * 0.5 && !free; y -= 10) for (let x = st.width * 0.5; x < st.width - 10 && !free; x += 12) if (document.elementFromPoint(st.left + x, st.top + y) === c) free = { x: st.left + x, y: st.top + y };
		return { rect: b?.rect ?? null, bar: rel(document.querySelector("#tab-3d .s3-bar")), row: rel(document.querySelector("#s3-focusrow")), fresh: rel(document.querySelector("#s3-fresh")), free }; })())`));
	// (final fix wave item 10, changed ON PURPOSE: the freshness line hanging under the bar's left end now carries the sampling round on a
	// second line, so it reaches further right and lower; a block under it is not fully visible. The target place moves to the gap
	// between that line and the focus row, and "fits" also asks the block to be clear of the line. The check's meaning is unchanged: a
	// guest fully visible at the top left, beside the focus row, keeps the camera where it is.)
	const left = (g) => (g.fresh ? g.fresh.x1 + 4 : 2);
	const fits = (g) => g.rect && g.bar && g.row && g.rect.y0 > g.bar.y1 + 1 && g.rect.x1 < g.row.x0 - 2 && g.rect.x0 > left(g) && (g.rect.y0 + g.rect.y1) / 2 < g.row.y1;
	let g = await geo();
	for (let i = 0; i < 12 && g.rect && !fits(g); i++) {
		const h2 = (g.rect.y1 - g.rect.y0) / 2, tx = Math.min((left(g) + g.row.x0) / 2, g.row.x0 - 8 - (g.rect.x1 - g.rect.x0) / 2), ty = g.bar.y1 + h2 + Math.max(2, (g.row.y1 - g.bar.y1 - h2) / 2);
		const dx = tx - (g.rect.x0 + g.rect.x1) / 2, dy = ty - (g.rect.y0 + g.rect.y1) / 2, pt = g.free;
		if (!pt) break;
		// (the runner's raw CDP mouse events, right button: a pan)
		await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "right", clickCount: 1 });
		for (const f of [0.5, 1]) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x + dx * f, y: pt.y + dy * f, button: "right" });
		await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x + dx, y: pt.y + dy, button: "right", clickCount: 1 });
		await wait(900); g = await geo(); // (the runner's 900 ms: the pan settles before the next measure)
	}
	const m0 = (await T5(ev)).camera;
	await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400);
	await ev(`([...document.querySelectorAll("#env-urgent-list button[data-id]")].find((b) => /db-01/.test(b.textContent))?.click(), true)`);
	await wait(1500); // (measures: "leaves the camera as it was" is read after the runner's 1.5 s, long enough for any ease to have moved it)
	const m1 = await T5(ev);
	check("P3 T5 fix 1 (M4): db-01 fully visible at the top left, beside the focus row: choosing it plays the ring and leaves the camera matrix as it was",
		fits(g) && Array.isArray(m0) && J5(m1.camera) === J5(m0) && m1.locate?.key === `vm:${m1.blocks["db-01"]?.key}` && m1.locate?.plays >= 1, J5({ fits: fits(g), g, same: J5(m1.camera) === J5(m0), locate: m1.locate }));
	await ev(`(${inv("db-01")}.status = "ok", true)`);
});

// -- (fix round 1, I1) the chip is reachable while the map cannot draw: a forced WebGL failure, then three.js still loading; both with a
// fleet search (q=dmz) whose filter leaves the fixture's urgent guests (log-01, cache-01) outside focus. The old loop ran both modes on
// one page in turn; here each mode is its own test on a fresh page (the loop's only carried state was the restored getContext).
for (const mode of ["webgl-failed", "loading"]) {
	const NAME = `P3 T5 fix 1 (I1, ${mode}): with the map not drawn and a fleet search on, the chip is visible in the band header and its list reaches the urgent guests`;
	test(`P3 T5 fix 1 (I1, ${mode}): the chip while the map cannot draw`, mockChecks(NAME), async ({ s3, problems, check }) => {
		const { ev, wait } = s3;
		await freshStorage(s3);
		await s3.go("#theme=dark&tab=fleet&q=dmz", 2500, { frame: false }); // (the runner's 2.5 s after the load: the fleet tab, no scene)
		if (mode === "webgl-failed") await ev(`(() => { const real = HTMLCanvasElement.prototype.getContext; globalThis.__realGetContext = real; HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return /webgl/i.test(String(kind)) ? null : real.call(this, kind, ...rest); }; return true; })()`);
		else await ev(`(globalThis.__vmhLoadThree = () => new Promise(() => {}), true)`); // (never resolves: the loading window, held open)
		const pB = problems.length;
		await ev(`(document.activeElement?.blur(), true)`); await s3.key("e");
		await wait(3000); // (the runner's 3 s after E: the band shows; it also bounds when the forced failure has reported, spliced below)
		const before = await T5(ev);
		await ev(`(document.querySelector("#env-urgent")?.click(), true)`); await wait(400); // (the runner's 400 ms: the list opens)
		const after = await T5(ev);
		// (the live problems array, as the runner spliced it: the forced failure's own report; the per-test mock-up check judges the rest)
		for (let i = problems.length - 1; i >= pB; i--) if (/WebGL/i.test(problems[i])) problems.splice(i, 1);
		check(NAME,
			before.band === "shown" && before.chip?.hidden === false && before.chip.text === "2 urgent outside focus" && after.list?.length === 2 && after.list.some((e) => /cache-01/.test(e.text) && /service down/.test(e.text)) && after.list.some((e) => /log-01/.test(e.text)),
			J5({ band: before.band, chip: before.chip, list: after.list, canvas: before.canvas }));
		if (mode === "webgl-failed") await ev(`(HTMLCanvasElement.prototype.getContext = globalThis.__realGetContext, true)`);
	});
}
