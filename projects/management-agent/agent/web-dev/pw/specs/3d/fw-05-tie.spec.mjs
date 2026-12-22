// fw-05-tie.spec.mjs: Atlas phase 3 final fix wave, item 5 (Codex 010 section 4, "Bloom near faults": guest attribution). PORT-ONLY
// checks (tools/port-only.json), written before the fix and seen failing first.
//
// The G7 scene (#states=1, the six guests of mock-sim.js): web-04 selected (its ring, glowing at High) right beside web-03, a fault
// ("service down"); then the two EXCHANGED (web-03 healthy and selected, web-04 the fault). In both, the fault's label must read as
// attached to its own block: a tie (the leaders' "tie" path, coral) runs from the label's own end into the fault block, ending on that
// block's own projected centre, nearer it than any other guest's. Checked as geometry; the crops (High dark and light, and Low: no
// bloom) are written to FW_CROPS (scratch) for the lead to look at.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, inv } from "./fw-helpers.mjs";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const NAME = (what) => `FW 5 (Codex 010 §4): ${what}: the fault guest's label is tied to its own block (a tie from the label's end, ending on the fault block's own centre, nearer it than any other guest's)`;
const AS_IS = NAME("web-04 selected beside web-03's fault");
const SWAPPED = NAME("the two exchanged (web-03 selected beside web-04's fault)");

/** Every shown fault label, its own block's centre, every other block's centre, and the tie path's segments, in stage pixels. */
const READ = `JSON.stringify((() => {
	const st = document.querySelector("#s3-stage").getBoundingClientRect(), blocks = window.__mock.sceneStats()?.blocks ?? [];
	const segs = [...(document.querySelector("#s3-leaders path.tie")?.getAttribute("d") ?? "").matchAll(/M(-?[0-9.]+) (-?[0-9.]+)L(-?[0-9.]+) (-?[0-9.]+)/g)].map((m) => m.slice(1, 5).map(Number));
	const faults = [...document.querySelectorAll("#s3-labels .s3-lbl.vm.lvl-fault")].filter((b) => !b.classList.contains("hid")).map((b) => {
		const r = b.getBoundingClientRect(), k = b.dataset.key, own = blocks.find((x) => "vm:" + x.key === k);
		return { key: k, name: own?.name ?? null, label: [r.left - st.left, r.top - st.top, r.right - st.left, r.bottom - st.top], own: own?.at ?? null, ownRect: own?.rect ?? null,
			others: blocks.filter((x) => x !== own && x.at).map((x) => [x.name, x.at.x, x.at.y]) };
	});
	return { faults, segs };
})())`;

/** Is the fault label tied to its own block: a segment with one end at the label (its rectangle, 6 px of slack) and the other on its
 *  block (inside its rectangle, within 3 px of its centre, and nearer that centre than any other guest's)? */
function tied(f, segs) {
	if (!f.own || !f.ownRect) return false;
	const nearLabel = (x, y) => x >= f.label[0] - 6 && x <= f.label[2] + 6 && y >= f.label[1] - 6 && y <= f.label[3] + 6;
	const onOwn = (x, y) => Math.hypot(x - f.own.x, y - f.own.y) <= 3 && f.others.every(([, ox, oy]) => Math.hypot(x - ox, y - oy) > Math.hypot(x - f.own.x, y - f.own.y));
	return segs.some(([x0, y0, x1, y1]) => (nearLabel(x1, y1) && onOwn(x0, y0)) || (nearLabel(x0, y0) && onOwn(x1, y1)));
}
const select = (ev, n) => ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === ${J(n)}); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
/** A crop round the two guests (scratch only). */
async function crop(s3, file) {
	const dir = process.env.FW_CROPS; if (!dir) return;
	mkdirSync(dir, { recursive: true });
	const r = JSON.parse(await s3.ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect(), b = (window.__mock.sceneStats()?.blocks ?? []).filter((x) => ["web-03", "web-04"].includes(x.name) && x.rect);
		if (b.length < 2) return null; const x0 = Math.min(...b.map((x) => x.rect.x0)), y0 = Math.min(...b.map((x) => x.rect.y0)), x1 = Math.max(...b.map((x) => x.rect.x1)), y1 = Math.max(...b.map((x) => x.rect.y1));
		return { x: Math.max(0, st.left + x0 - 120), y: Math.max(0, st.top + y0 - 80), width: Math.min(innerWidth, x1 - x0 + 420), height: Math.min(innerHeight, y1 - y0 + 160) }; })())`));
	if (r) await s3.page.screenshot({ path: join(dir, file), clip: r });
}

test("FW 5: a fault's label tied to its own block", mockChecks(AS_IS, SWAPPED), async ({ s3, check }) => {
	test.setTimeout(150_000);
	const { ev, wait } = s3;
	const seen = {};
	for (const [theme, quality] of [["dark", "high"], ["light", "high"], ["dark", "low"]]) {
		await s3.go(`#theme=${theme}&tab=environment&states=1`, 0, { quality });
		await until(wait, async () => (await ev(`(window.__mock.sceneQuality.look()?.gfx?.drawnSince ?? 0) >= 1 && (window.__mock.sceneQuality.look()?.env === "ready" || ${J(quality)} === "low")`)) || null, 15_000);
		await select(ev, "web-04"); await wait(1500);
		const a = JSON.parse(await ev(READ)), fa = a.faults.find((f) => f.name === "web-03");
		seen[`${theme}-${quality}`] = { asIs: { fault: Boolean(fa), tied: fa ? tied(fa, a.segs) : false, segs: a.segs.length } };
		await crop(s3, `g7x-${theme}-${quality}-web04-selected.png`);
		// exchanged: web-03 healthy and selected, web-04 the fault
		await ev(`(${inv("web-03")}.units.watched.forEach((u) => (u.active = "active", u.sub = "running")), ${inv("web-03")}.units.failed = [], ${inv("web-04")}.status = "unreachable", ${inv("web-04")}.detail = "ssh: connect timed out after 8 s", document.dispatchEvent(new Event("vmh:refresh")), true)`);
		await until(wait, async () => JSON.parse(await ev(READ)).faults.some((f) => f.name === "web-04") || null, 8000);
		await select(ev, "web-03"); await wait(1500);
		const b = JSON.parse(await ev(READ)), fb = b.faults.find((f) => f.name === "web-04");
		seen[`${theme}-${quality}`].swapped = { fault: Boolean(fb), tied: fb ? tied(fb, b.segs) : false, segs: b.segs.length, web03Fault: b.faults.some((f) => f.name === "web-03") };
		await crop(s3, `g7x-${theme}-${quality}-web03-selected-web04-fault.png`);
	}
	const all = Object.values(seen);
	check(AS_IS, all.length === 3 && all.every((x) => x.asIs.fault && x.asIs.tied), J(seen));
	check(SWAPPED, all.length === 3 && all.every((x) => x.swapped.fault && x.swapped.tied && !x.swapped.web03Fault), J(seen));
});
