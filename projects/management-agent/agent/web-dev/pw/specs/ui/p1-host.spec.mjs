// p1-host.spec.mjs: ui-test.mjs lines 513-713 (as last changed at 142db0a): the host tab's hardware section (phase 12) and its
// history (Wave 1.1: sparklines, the trends chart, ranges, the picker, no cache, error and empty answers, many markers), the
// firmware rows (phase 13), VM history and availability (roadmap 2.5/2.6: the fleet column, the inspector's History, Arc gaps,
// the 5-minute read rule) and the Backups tab's restore proofs (roadmap 2.7).
//
// The runner reached these by clicking tabs on one page; each test here loads `#theme=dark&tab=fleet&dock=agent` (the block's
// start in the old flow) and clicks the same tabs. A variant is shown, as the runner did, by setting it and switching to another
// tab and back; the check that follows polls for the new paint (each variant draws something the previous one did not).
import { test, mockChecks, expect } from "../../lib/fixtures.mjs";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const START = "#theme=dark&tab=fleet&dock=agent";
const tab = (ev, t) => ev(`document.querySelector('.tabs [data-tab="${t}"]').click(), true`);
/** The runner's "set a variant, show another tab, come back" (it waited 400 ms on the other tab; the check after it polls). */
async function swap(con, setExpr, other, back) {
	await con.ev(`(${setExpr}, document.querySelector('.tabs [data-tab="${other}"]').click(), true)`);
	await expect.poll(() => con.ev(`document.body.dataset.tab`)).toBe(other);
	await tab(con.ev, back);
	await expect.poll(() => con.ev(`document.body.dataset.tab`)).toBe(back);
}

test("hardware: the host tab's section and its variants", mockChecks("hardware: the section renders on the host tab",
	"hardware: a missing fan is shown as missing (a dead reading and a known-missing bay)", "hardware: the controller bar is 45 of 80 C (56.25 % wide)",
	"hardware: the five hottest sensors are bars against their limits, hottest first", "hardware: scopes show mode and observed hours; the last action is named",
	"hardware: the last five IML entries are text, clipped, and markup stays text", "hardware: an all-clear fixture has no alert style",
	"hardware: a critical fixture shows the alert style, a hot controller bar and the action",
	"hardware: between dom0 reads the controller shows its last real reading with its age (52 of 80 C, 3 min ago)"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go(START);
	// Phase 12: the hardware section of the host tab (GET /v1/hardware through the "hardware" view verb).
	await tab(ev, "host");
	await checkPoll("hardware: the section renders on the host tab", async () => (await ev(`!!document.querySelector("#tab-host #hw")`)) === true && /hardware/.test(await ev(`document.querySelector("#tab-host").textContent`)), true);
	await checkPoll("hardware: a missing fan is shown as missing (a dead reading and a known-missing bay)", async () => (await ev(`[...document.querySelectorAll("#hw .hw-fan.missing")].map((e) => e.textContent).join("|")`)).split("|").length === 2 && (await ev(`document.querySelectorAll("#hw .hw-fan").length`)) === 7 && /Fan 7.*missing/.test(await ev(`document.querySelector("#hw").textContent`)), true);
	check("hardware: the controller bar is 45 of 80 C (56.25 % wide)", (await ev(`document.querySelector("#hw .hw-ctrl-bar i")?.style.width`)) === "56.25%" && /45 C/.test(await ev(`document.querySelector("#hw .hw-ctrl").textContent`)) && /7\.00/.test(await ev(`document.querySelector("#hw .hw-ctrl").textContent`)));
	check("hardware: the five hottest sensors are bars against their limits, hottest first", (await ev(`document.querySelectorAll("#hw .hw-sensor").length`)) === 5 && (await ev(`document.querySelector("#hw .hw-sensor").textContent`)).includes("02-CPU 1") && !/Offline/.test(await ev(`document.querySelector("#hw").textContent`)));
	check("hardware: scopes show mode and observed hours; the last action is named", /overheat[^|]*observe[^|]*24 h/.test(await ev(`document.querySelector("#hw .hw-scopes").textContent`)) && /hung[^|]*act[^|]*48 h/.test(await ev(`document.querySelector("#hw .hw-scopes").textContent`)) && /no action under way/.test(await ev(`document.querySelector("#hw .hw-last").textContent`)));
	check("hardware: the last five IML entries are text, clipped, and markup stays text", (await ev(`document.querySelectorAll("#hw .hw-iml li").length`)) === 5 && (await ev(`document.querySelectorAll("#hw .hw-iml b, #hw b").length`)) === 0 && (await ev(`Math.max(...[...document.querySelectorAll("#hw .hw-iml li")].map((e) => e.textContent.length))`)) < 260 && /<b>not markup/.test(await ev(`document.querySelector("#hw .hw-iml").textContent`)));
	check("hardware: an all-clear fixture has no alert style", (await ev(`document.querySelector("#hw").classList.contains("hw-alert")`)) === false);
	await swap(con, `window.__mock.hwVariant.v = "critical"`, "backups", "host");
	await checkPoll("hardware: a critical fixture shows the alert style, a hot controller bar and the action", async () => (await ev(`document.querySelector("#hw").classList.contains("hw-alert")`)) === true && (await ev(`document.querySelector("#hw .hw-ctrl-bar").classList.contains("hot")`)) === true && /critical/.test(await ev(`document.querySelector("#hw .hw-findings").textContent`)) && /web-01/.test(await ev(`document.querySelector("#hw .hw-last").textContent`)), true);
	// Between fresh dom0 reads the tick has no controller temperature: the panel shows the last real sample with its age.
	await swap(con, `window.__mock.hwVariant.v = "between"`, "backups", "host");
	await checkPoll("hardware: between dom0 reads the controller shows its last real reading with its age (52 of 80 C, 3 min ago)", async () => (await ev(`document.querySelector("#hw .hw-ctrl-bar i")?.style.width`)) === "65%" && /52 C of 80 C · 3 min ago/.test(await ev(`document.querySelector("#hw .hw-ctrl").textContent`)) && !/no temperature/.test(await ev(`document.querySelector("#hw .hw-ctrl").textContent`)), true);
});

/** Wait until the element `sel` has had no DOM change (child, attribute or text) for `ms` (at most `timeout`). */
async function quiet(ev, sel, ms, timeout = 8000) {
	await ev(`(() => { window.__pwQuiet = Date.now(); new MutationObserver(() => { window.__pwQuiet = Date.now(); }).observe(document.querySelector(${JSON.stringify(sel)}), { childList: true, subtree: true, attributes: true, characterData: true }); return true; })()`);
	await expect.poll(() => ev(`Date.now() - window.__pwQuiet >= ${ms}`), { timeout, intervals: [100] }).toBe(true);
}

const RANGES = [["48h", 48 * 3600_000], ["30d", 30 * 86_400_000], ["400d", 400 * 86_400_000], ["6h", 6 * 3600_000]];

test("metrics: sparklines, the trends chart, ranges, the picker, no cache, error and empty answers, many markers", mockChecks(
	"metrics: every sensor row that maps to a series has an svg sparkline (inlet, CPU 1, controller slot, hottest PCI zone); the others have none",
	"metrics: each fan has a sparkline keyed hw.fan.<n> (the digits of its name), the known-missing bay too",
	"metrics: ONE metrics request fills all the sparklines (6 h, 120 points)",
	"metrics: the sparkline path breaks at the gap (two M commands for the inlet, one for the controller slot)",
	"metrics: the Hardware chart has exactly 4 paths (Inlet, Controller slot, Controller, Fans average) with 4 distinct stroke classes and colours",
	"metrics: the path breaks at a gap (two M commands for hw.inlet) and the fan average is null where no fan is present (two M too); the others have one",
	"metrics: the chart draws two units at most (deg C on the left, % on the right) and lists the legend",
	"metrics: markers render as labelled lines above the plot; labels are clipped text (12 characters), the full label is the <title>; kind as class; markup stays text (a fast rise, kind trend, has its [?] instead of a label)",
	"metrics: no marker label's box overlaps another's (getBBox)",
	"metrics: the legend uses friendly names (no text starting hw. or vm.) and one note gives the step",
	"metrics: axis labels use tabular figures",
	"metrics: charts are built with SVG elements, none through innerHTML (the svg is in the SVG namespace)",
	...RANGES.flatMap(([k]) => [...(k !== "6h" ? [`metrics: range ${k} says its step`] : []), `metrics: range button ${k} queries from = to - ${k} (300 points) and marks itself pressed`]),
	"metrics: the picker lists Hardware and one entry per VM, labelled by the VM's name as plain text",
	"metrics: choosing a VM draws its cpu (%) and memory (MiB) on two axes, labelled with the VM's name",
	"metrics: three units in one chart: two drawn (% and MiB), the third named in the note under the chart",
	"metrics: the same metrics view requested twice reaches the API twice (never cached)",
	"metrics: an error answer shows \"no history\", not an empty section (no chart, no sparkline, the controls stay)",
	"metrics: an answer with no series says so in words too",
	"metrics I2: with many plan markers the BIOS marker keeps its line and label (at most 60 markers drawn)",
	"metrics I2: no marker label's box overlaps another's with many markers (labels placed in priority order)",
	"metrics: the controller slot sensor gets its own sparkline row although it is not among the five hottest"), async ({ con, page, check, checkPoll }) => {
	const { ev } = con;
	await con.go(START);
	// Wave 1.1: history in the hardware section (the "metrics" view): sparklines per sensor and fan, the trends chart.
	const metricsCalls = async () => (await ev(`window.__mock.metricsLog.slice()`));
	// (Roadmap 2.2: the BIOS cards ask for hw.ctrl ALONE for their before-window and 7-day band: those are not trends queries.)
	const trendQ = (q) => /series=/.test(q) && !/series=hw\.ctrl&/.test(q);
	const lastQuery = async () => { const l = (await metricsCalls()).filter(trendQ); return new URLSearchParams(l[l.length - 1] ?? ""); };
	await tab(ev, "backups");
	await expect.poll(() => ev(`document.body.dataset.tab`)).toBe("backups");
	await ev(`window.__mock.metricsLog.length = 0, true`);
	await tab(ev, "host");
	await checkPoll("metrics: every sensor row that maps to a series has an svg sparkline (inlet, CPU 1, controller slot, hottest PCI zone); the others have none", () => ev(`(() => { const rows = [...document.querySelectorAll("#hw .hw-sensor")]; const want = { "01-Inlet Ambient": "hw.inlet", "02-CPU 1": "hw.cpu1", "08-PCI 1": "hw.ctrl.slot", "09-PCI 2 Zone": "hw.pcizone.max" }; return rows.length === 5 && rows.every((r) => { const n = r.firstChild.textContent; const sl = r.querySelector(".hw-spark"); return want[n] ? sl?.dataset.series === want[n] && !!sl.querySelector("svg.spark path.spark-line") : !sl; }); })()`), true);
	await checkPoll("metrics: each fan has a sparkline keyed hw.fan.<n> (the digits of its name), the known-missing bay too", () => ev(`[...document.querySelectorAll("#hw .hw-fan .hw-spark")].map((e) => e.dataset.series).join(",")`), "hw.fan.1,hw.fan.2,hw.fan.3,hw.fan.4,hw.fan.5,hw.fan.6,hw.fan.7");
	// A COUNT of requests: settle first (the runner read it 1.5 s after the switch), then read once, so a late second request is seen.
	await checkPoll("metrics: the Hardware chart has exactly 4 paths (Inlet, Controller slot, Controller, Fans average) with 4 distinct stroke classes and colours", () => ev(`(() => { const ps = [...document.querySelectorAll("#hw-trends path.ch-line")]; const cls = ps.map((p) => [...p.classList].find((c) => /^d\\d$/.test(c))); const col = ps.map((p) => getComputedStyle(p).stroke); return ps.length === 4 && new Set(cls).size === 4 && new Set(col).size === 4 && ps.map((p) => p.dataset.series).join(",") === "hw.inlet,hw.ctrl.slot,hw.ctrl,hw.fan.avg"; })()`), true);
	await con.wait(1000); // measures: no second sparkline request follows (the runner's 1.5 s after the switch, in all)
	check("metrics: ONE metrics request fills all the sparklines (6 h, 120 points)", await (async () => { const q = (await metricsCalls()).filter((c) => /points=120/.test(c)); if (q.length !== 1) return false; const p = new URLSearchParams(q[0]); const span = Date.parse(p.get("to")) - Date.parse(p.get("from")); return span === 6 * 3600_000 && p.get("series").split(",").length === 4 + 7; })());
	check("metrics: the sparkline path breaks at the gap (two M commands for the inlet, one for the controller slot)", (await ev(`(() => { const d = (s) => document.querySelector('#hw .hw-spark[data-series="' + s + '"] path').getAttribute("d"); return d("hw.inlet").split("M").length - 1 === 2 && d("hw.ctrl.slot").split("M").length - 1 === 1; })()`)) === true);
	check("metrics: the path breaks at a gap (two M commands for hw.inlet) and the fan average is null where no fan is present (two M too); the others have one", (await ev(`(() => { const m = (s) => document.querySelector('#hw-trends path[data-series="' + s + '"]').getAttribute("d").split("M").length - 1; return m("hw.inlet") === 2 && m("hw.fan.avg") === 2 && m("hw.ctrl.slot") === 1 && m("hw.ctrl") === 1; })()`)) === true);
	check("metrics: the chart draws two units at most (deg C on the left, % on the right) and lists the legend", (await ev(`[...document.querySelectorAll("#hw-trends .ch-unit")].map((e) => e.textContent).join("|")`)) === "\u00B0C|%" && (await ev(`document.querySelectorAll("#hw-trends .trend-legend li").length`)) === 4 && (await ev(`document.querySelector("#hw-trends .trend-note").textContent`)) === "");
	check("metrics: markers render as labelled lines above the plot; labels are clipped text (12 characters), the full label is the <title>; kind as class; markup stays text (a fast rise, kind trend, has its [?] instead of a label)", (await ev(`(() => { const all = [...document.querySelectorAll("#hw-trends .ch-marker")]; const g = all.filter((e) => !e.classList.contains("mk-trend")); const fw = g.find((e) => e.classList.contains("mk-firmware")); const frame = document.querySelector("#hw-trends .ch-frame").getBBox(); return all.length === 7 && all.filter((e) => e.classList.contains("mk-trend")).length === 1 && g.length === 6 && ["plan", "boot", "firmware", "bios", "broker", "hardware"].every((k) => g.some((e) => e.classList.contains("mk-" + k))) && g.every((e) => e.querySelector("line") && e.querySelector("text.ch-mk-label") && e.querySelector("text").getBBox().y + e.querySelector("text").getBBox().height <= frame.y + 1 && e.querySelector("text").textContent.length <= 13) && fw.querySelector("title").textContent === "iLO 2.99 <b>x</b>" && fw.querySelector("text").textContent === "iLO 2.99 <b>\u2026" && document.querySelectorAll("#hw-trends b, #hw b").length === 0; })()`)) === true);
	check("metrics: no marker label's box overlaps another's (getBBox)", (await ev(`(() => { const b = [...document.querySelectorAll("#hw-trends .ch-mk-label")].map((e) => e.getBBox()); for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) if (b[i].x < b[j].x + b[j].width && b[j].x < b[i].x + b[i].width && b[i].y < b[j].y + b[j].height && b[j].y < b[i].y + b[i].height) return false; return b.length === 6; })()`)) === true);
	check("metrics: the legend uses friendly names (no text starting hw. or vm.) and one note gives the step", (await ev(`[...document.querySelectorAll("#hw-trends .trend-legend li")].map((e) => e.textContent.trim()).join("|")`)) === "Inlet|Controller slot|Controller|Fans (average)" && (await ev(`[...document.querySelectorAll("#hw-trends .trend-legend li")].every((e) => !/^(hw|vm)\\./.test(e.textContent.trim()))`)) === true && (await ev(`document.querySelector("#hw-trends .trend-steps").textContent`)) === "30-second readings");
	check("metrics: axis labels use tabular figures", /tabular-nums/.test(await ev(`getComputedStyle(document.querySelector("#hw-trends .ch-tick")).fontVariantNumeric`)));
	check("metrics: charts are built with SVG elements, none through innerHTML (the svg is in the SVG namespace)", (await ev(`document.querySelector("#hw-trends svg.trend-svg").namespaceURI === "http://www.w3.org/2000/svg" && document.querySelector("#hw .hw-spark svg").namespaceURI === "http://www.w3.org/2000/svg"`)) === true);
	// Range buttons: each one changes the query's from (and keeps 300 points).
	const spanOf = (p) => Date.parse(p.get("to")) - Date.parse(p.get("from"));
	for (const [k, ms] of RANGES) {
		await ev(`document.querySelector('#hw-trends [data-range="${k}"]').click(), true`);
		// The runner's 700 ms stays: 30d and 400d share a step text ("hourly averages"), so a poll could not tell 400d's paint from
		// 30d's; the fixed settle lets the new range's answer and paint land before both checks read once.
		await con.wait(700);
		const p = await lastQuery();
		if (k !== "6h") check(`metrics: range ${k} says its step`, (await ev(`document.querySelector("#hw-trends .trend-steps").textContent`)) === (k === "48h" ? "5-minute averages" : "hourly averages"));
		check(`metrics: range button ${k} queries from = to - ${k} (300 points) and marks itself pressed`, spanOf(p) === ms && p.get("points") === "300" && (await ev(`document.querySelector('#hw-trends [data-range="${k}"]').getAttribute("aria-pressed")`)) === "true" && (await ev(`document.querySelectorAll('#hw-trends [aria-pressed="true"]').length`)) === 1);
	}
	// The picker: Hardware, and one entry per VM labelled by `labels` (names as text); choosing a VM charts its CPU (%) and memory (MiB).
	check("metrics: the picker lists Hardware and one entry per VM, labelled by the VM's name as plain text", (await ev(`[...document.querySelectorAll("#hw-trends .trend-pick option")].map((o) => o.textContent).join("|")`)) === "Hardware|web-01|db-01 <i>x</i>|wide-01");
	await ev(`(() => { const s = document.querySelector("#hw-trends .trend-pick"); s.value = s.options[2].value; s.dispatchEvent(new Event("change")); return true; })()`);
	await checkPoll("metrics: choosing a VM draws its cpu (%) and memory (MiB) on two axes, labelled with the VM's name", async () => (await ev(`[...document.querySelectorAll("#hw-trends path.ch-line")].map((p) => p.dataset.series.replace(/^vm\\.[^.]+\\./, "")).join(",")`)) === "cpu,mem_used_mib" && (await ev(`[...document.querySelectorAll("#hw-trends .ch-unit")].map((e) => e.textContent).join("|")`)) === "%|MiB" && /db-01 <i>x<\/i> · CPU %/.test(await ev(`document.querySelector("#hw-trends .trend-legend").textContent`)) && (await ev(`document.querySelectorAll("#hw-trends i").length`)) === 0, true);
	// A picker entry answered with three units draws two and names the rest in a note.
	await ev(`(() => { const s = document.querySelector("#hw-trends .trend-pick"); s.value = s.options[3].value; s.dispatchEvent(new Event("change")); return true; })()`);
	await checkPoll("metrics: three units in one chart: two drawn (% and MiB), the third named in the note under the chart", async () => (await ev(`document.querySelectorAll("#hw-trends path.ch-line").length`)) === 2 && /not drawn.*wide-01 · Net in/.test(await ev(`document.querySelector("#hw-trends .trend-note").textContent`)), true);
	// No client cache: the same view asked twice reaches the API twice (the server-side bypass is covered in tools-test).
	{
		const n0 = (await metricsCalls()).filter(trendQ).length;
		await ev(`(() => { const b = document.querySelector('#hw-trends [data-range="6h"]'); b.click(); b.click(); return true; })()`);
		await con.wait(700); // measures: a COUNT ("twice", not "at least twice"): the runner's 700 ms for both requests and no third
		check("metrics: the same metrics view requested twice reaches the API twice (never cached)", (await metricsCalls()).filter(trendQ).length - n0 === 2);
	}
	// Save a picture of the section for the task report when UI_SHOT_DIR is set (the VM view is the second shot, hardware the first).
	const shot = async (name, sel) => { const dir = process.env.UI_SHOT_DIR; if (!dir) return; await ev(`(document.querySelector("${sel}").scrollIntoView({ block: "start" }), true)`); mkdirSync(dir, { recursive: true }); await page.locator(sel).screenshot({ path: join(dir, name) }); };
	await ev(`(() => { const s = document.querySelector("#hw-trends .trend-pick"); s.value = "hw"; s.dispatchEvent(new Event("change")); document.querySelector('#hw-trends [data-range="48h"]').click(); return true; })()`);
	if (process.env.UI_SHOT_DIR) { await con.wait(800); await shot("hw.png", "#hw"); await shot("hw-trends.png", "#hw-trends"); } // (a picture only: the paint must have landed)
	await ev(`document.querySelector('#hw-trends [data-range="6h"]').click(), true`);
	await expect.poll(() => ev(`document.querySelector('#hw-trends [data-range="6h"]').getAttribute("aria-pressed")`)).toBe("true");
	// No history: the store's error answer shows "no history" in words, never an empty section (Review Focus 2).
	await swap(con, `window.__mock.metricsVariant.v = "error"`, "backups", "host");
	await checkPoll("metrics: an error answer shows \"no history\", not an empty section (no chart, no sparkline, the controls stay)", async () => (await ev(`document.querySelector("#hw-trends .trend-empty")?.textContent`)) === "no history" && (await ev(`document.querySelectorAll("#hw-trends svg, #hw .hw-spark svg").length`)) === 0 && (await ev(`document.querySelectorAll("#hw-trends .trend-range").length`)) === 4, true);
	await swap(con, `window.__mock.metricsVariant.v = "empty"`, "backups", "host");
	// (The error variant's paint already matches /^no history/, so a poll could pass on the old paint: wait for the new paint first,
	// the empty answer's longer words, panels.js "no history in this range"; then the original check reads once.)
	await expect.poll(() => ev(`document.querySelector("#hw-trends .trend-empty")?.textContent ?? ""`)).not.toBe("no history");
	check("metrics: an answer with no series says so in words too", /^no history/.test(await ev(`document.querySelector("#hw-trends .trend-empty")?.textContent ?? ""`)));
	// Final-review I2: with 120 plan markers and one newer BIOS marker, the chart still draws the BIOS line AND its label, at most 60 markers.
	await swap(con, `window.__mock.metricsVariant.v = "manyplans"`, "backups", "host");
	await checkPoll("metrics I2: with many plan markers the BIOS marker keeps its line and label (at most 60 markers drawn)", () => ev(`(() => { const g = [...document.querySelectorAll("#hw-trends .ch-marker")]; const b = g.find((e) => e.classList.contains("mk-bios")); return g.length === 60 && !!b?.querySelector("line") && b?.querySelector("text.ch-mk-label")?.textContent === "ThermalConfig".slice(0, 12) + "\u2026" && b.querySelector("title").textContent === "ThermalConfig"; })()`), true);
	check("metrics I2: no marker label's box overlaps another's with many markers (labels placed in priority order)", (await ev(`(() => { const b = [...document.querySelectorAll("#hw-trends .ch-mk-label")].map((e) => e.getBBox()); for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) if (b[i].x < b[j].x + b[j].width && b[j].x < b[i].x + b[i].width && b[i].y < b[j].y + b[j].height && b[j].y < b[i].y + b[i].height) return false; return b.length >= 2; })()`)) === true);
	await swap(con, `window.__mock.metricsVariant.v = "ok"`, "backups", "host");
	// The controller's slot sensor keeps a sparkline row even when it is not among the five hottest.
	await swap(con, `window.__mock.hwVariant.v = "slotcold"`, "backups", "host");
	await checkPoll("metrics: the controller slot sensor gets its own sparkline row although it is not among the five hottest", () => ev(`(() => { const rows = [...document.querySelectorAll("#hw .hw-sensor")]; const r = rows.find((e) => e.firstChild.textContent === "08-PCI 1"); return rows.length === 6 && !!r?.querySelector('.hw-spark[data-series="hw.ctrl.slot"] svg.spark path'); })()`), true);
});

test("firmware: rows under the hardware section, and before any check", mockChecks("firmware: three rows (iLO, array controller, system ROM) with running and published versions",
	"firmware: an update-catalogued row shows its target version and a state word", "firmware: a current row and a not-published row each carry their own state word; a null version reads as unknown",
	"firmware: text only (markup in a version stays text, no elements inside rows besides the tag)", "firmware: before any check the section says not checked yet and shows no rows"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go(START);
	await tab(ev, "host");
	// Phase 13: firmware rows under the hardware section (GET /v1/firmware through the "firmware" view verb).
	await checkPoll("firmware: three rows (iLO, array controller, system ROM) with running and published versions", async () => (await ev(`document.querySelectorAll("#hw-firmware .fw-row").length`)) === 3 && /ilo4[^|]*2\.82/.test(await ev(`document.querySelector("#hw-firmware .fw-row").textContent`)), true);
	check("firmware: an update-catalogued row shows its target version and a state word", /update catalogued/.test(await ev(`document.querySelector("#hw-firmware .fw-row").textContent`)) && /2\.99/.test(await ev(`document.querySelector("#hw-firmware .fw-row").textContent`)) && (await ev(`[...document.querySelectorAll("#hw-firmware .fw-row .tag")].every((e) => e.textContent.trim().length > 0)`)) === true);
	check("firmware: a current row and a not-published row each carry their own state word; a null version reads as unknown", /current/.test(await ev(`document.querySelectorAll("#hw-firmware .fw-row")[1].textContent`)) && /not published/.test(await ev(`document.querySelectorAll("#hw-firmware .fw-row")[2].textContent`)) && /unknown|none published/.test(await ev(`document.querySelectorAll("#hw-firmware .fw-row")[2].textContent`)));
	check("firmware: text only (markup in a version stays text, no elements inside rows besides the tag)", (await ev(`document.querySelectorAll("#hw-firmware b, #hw-firmware img").length`)) === 0 && /<b>not markup/.test(await ev(`document.querySelector("#hw-firmware").textContent`)));
	await swap(con, `window.__mock.fwVariant.v = "none"`, "backups", "host");
	await checkPoll("firmware: before any check the section says not checked yet and shows no rows", async () => /not checked yet/.test(await ev(`document.querySelector("#hw-firmware").textContent`)) && (await ev(`document.querySelectorAll("#hw-firmware .fw-row").length`)) === 0, true);
});

test("availability: the fleet column and badge, History, Arc gaps, the 5-minute rule, failures, the cell's colour", mockChecks("fleet shows the 7-day availability and the badge text from the API",
	"inspector History lists outages newest first with class and cause", "record text is rendered as text (a cause ref holding <b> shows the characters)",
	"Arc gaps panel renders rows, still-open and markup-as-text", "Arc gaps: Copy as CSV puts the CSV on the clipboard (the csv field of the route's answer)",
	"availability: switching views within 5 minutes reads the 7-day figures no more (ruling T4-c)", "availability route failing: the fleet table still has its rows and the column shows a dash, no badge",
	"availability cell: planned downtime never paints the figure; unplanned does (same 98.2 %)"), async ({ con, check, checkPoll }) => {
	const { ev, key, rowNames } = con;
	await con.go(START);
	await tab(ev, "host");
	await expect.poll(() => ev(`document.body.dataset.tab`)).toBe("host");
	// VM history and availability (roadmap 2.5 / 2.6): the fleet column and badge, the inspector's History tab, the host tab's Arc gaps.
	await tab(ev, "fleet");
	await checkPoll("fleet shows the 7-day availability and the badge text from the API",
		async () => (await ev(`document.querySelector('tr.vrow[data-vm="web-01"] td[data-col="avail"]')?.textContent`)) === "99.87 %"
			&& /^down \d+ min, unplanned$/.test(await ev(`document.querySelector('tr.vrow[data-vm="web-01"] .avbadge')?.textContent ?? ""`))
			&& /^back since \d\d:\d\d, down 5 min, planned$/.test(await ev(`document.querySelector('tr.vrow[data-vm="db-01"] .avbadge')?.textContent ?? ""`))
			&& (await ev(`document.querySelector('tr.vrow[data-vm="web-02"] td[data-col="avail"]')?.textContent`)) === "100 %"
			&& (await ev(`document.querySelector('tr.vrow[data-vm="web-02"] .avbadge') === null`)) === true
			&& (await ev(`document.querySelector('tr.vrow[data-vm="sbx-alpha-01"] td[data-col="avail"]')?.textContent`)) === "—"
			&& (await ev(`window.__mock.availLog.some((q) => q === "availability?days=7")`)) === true, true);
	await ev(`document.querySelector('tr.vrow[data-vm="web-01"]').click(), true`);
	await expect.poll(con.inspTitle).toBe("web-01");
	await ev(`document.querySelector("#itab-history").click(), true`);
	await checkPoll("inspector History lists outages newest first with class and cause",
		() => ev(`(() => { const rows = [...document.querySelectorAll("#insp-body .history-table tbody tr")]; if (rows.length !== 3) return false; const c = (i, j) => rows[i].children[j].textContent;
		return c(0, 1) === "open" && /unplanned/.test(c(0, 3)) && /autopilot restart web-01/.test(c(0, 4))
		&& /planned/.test(c(1, 3)) && !/unplanned/.test(c(1, 3)) && /re-classed/.test(c(1, 3)) && /re-classed by owner: owner rebooted it/.test(c(1, 5))
		&& /plan p-<b>mock<\\/b>0001/.test(c(2, 4)); })()`), true);
	check("record text is rendered as text (a cause ref holding <b> shows the characters)",
		(await ev(`document.querySelectorAll("#insp-body b, #insp-body i").length`)) === 0 && /p-<b>mock<\/b>0001/.test(await ev(`document.querySelector("#insp-body").textContent`)) && /<i>by hand<\/i>/.test(await ev(`document.querySelector("#insp-body").textContent`)));
	await key("Escape");
	await tab(ev, "host");
	await checkPoll("Arc gaps panel renders rows, still-open and markup-as-text",
		() => ev(`(() => { const rows = [...document.querySelectorAll("#arc-gaps .arc-table tbody tr")]; return rows.length === 3 && rows[2].children[2].textContent === "still open" && /<b>x<\\/b>/.test(rows[1].children[5].textContent) && document.querySelectorAll("#arc-gaps b").length === 0; })()`), true);
	// (the panel is drawn again by the host tab's first refresh, which rewrites its status line: the runner clicked Copy 1.2 s after
	// the switch; here the panel must have had no DOM change for 700 ms first, so the copy's "Copied" is not overwritten by it)
	await expect.poll(() => ev(`document.querySelector("#arc-gaps-out")?.textContent ?? ""`)).toMatch(/rows/);
	await quiet(ev, "#arc-gaps", 700);
	await ev(`(window.__clip = null, Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => { window.__clip = t; } }, configurable: true }), true)`);
	await ev(`document.querySelector("#arc-copy").click(), true`);
	await checkPoll("Arc gaps: Copy as CSV puts the CSV on the clipboard (the csv field of the route's answer)",
		async () => (await ev(`typeof window.__clip === "string" && window.__clip.startsWith("vm,uuid,from,to,minutes,cls,cause,source\\n") && window.__clip.split("\\n").length === 5`)) === true
			&& (await ev(`window.__mock.availLog.some((q) => q.startsWith("arc-gaps?format=csv&from="))`)) === true && /Copied/.test(await ev(`document.querySelector("#arc-gaps-out").textContent`)), true,
		{ detail: async () => JSON.stringify(await ev(`({ clip: String(window.__clip).slice(0, 60), n: String(window.__clip).split("\\n").length, out: document.querySelector("#arc-gaps-out")?.textContent })`)) });
	// Ruling T4-c: the 7-day figures are read at most once every 5 minutes, however often the view switches. Then, to see a new variant,
	// the page's clock is moved on 5 minutes before each switch (window.__mock.shiftClock).
	{
		const reads = () => ev(`window.__mock.availLog.filter((q) => q === "availability?days=7").length`);
		await tab(ev, "fleet");
		await con.wait(600); // part of the measured window: the runner's settle on the fleet tab before the base count
		const r0 = await reads();
		// measures: a NEGATIVE check (no further reads): each view is held for the runner's 400 ms, in which a read would be made
		for (const t of ["backups", "fleet", "host", "fleet", "network", "fleet"]) { await ev(`document.querySelector('.tabs [data-tab="${t}"]')?.click() ?? document.querySelector('#more-menu [data-tab="${t}"]')?.click(), true`); await con.wait(400); }
		check("availability: switching views within 5 minutes reads the 7-day figures no more (ruling T4-c)", (await reads()) === r0, `${r0} → ${await reads()}`);
	}
	const T4C_SHIFT = 5 * 60_000 + 1000;
	await swap(con, `window.__mock.availVariant.v = "error", window.__mock.shiftClock(${T4C_SHIFT})`, "backups", "fleet");
	await checkPoll("availability route failing: the fleet table still has its rows and the column shows a dash, no badge",
		async () => (await rowNames()).length >= 20 && (await ev(`document.querySelector('tr.vrow[data-vm="web-01"] td[data-col="avail"]')?.textContent`)) === "—" && (await ev(`document.querySelectorAll(".avbadge").length`)) === 0, true);
	await ev(`(window.__mock.availVariant.v = "ok", true)`);
	// Final review M3: the fleet cell is coloured by unplanned + unexplained time only: at the same 98.2 %, planned work keeps the
	// figure in ink and unplanned time turns it the error colour.
	await swap(con, `window.__mock.availVariant.v = "low", window.__mock.shiftClock(${T4C_SHIFT})`, "backups", "fleet");
	await checkPoll("availability cell: planned downtime never paints the figure; unplanned does (same 98.2 %)",
		async () => (await ev(`document.querySelector('tr.vrow[data-vm="db-01"] td[data-col="avail"] .num')?.textContent`)) === "98.20 %"
			&& (await ev(`document.querySelector('tr.vrow[data-vm="db-01"] td[data-col="avail"] .num')?.classList.contains("bad-text")`)) === false
			&& (await ev(`document.querySelector('tr.vrow[data-vm="web-01"] td[data-col="avail"] .num')?.classList.contains("bad-text")`)) === true, true);
});

test("restores: the Backups tab's restore proofs and their variants", mockChecks("restores: the section follows the backup runs, with one proof card per long-lived VM (3)",
	"restores: the proven card shows last proof, RPO, RTO (import + boot), its age, and the RTO split as three parts summing to the whole",
	"restores: a 12-run RTO sparkline in the SVG namespace, its failed run a gap (two path moves)",
	"restores: the failed card shows the step it died at and its plan, in the error tone",
	"restores: a never-proven VM reads 'no proof yet', a dash for RPO and RTO, and 'no measured run yet'",
	"restores: names stay text (a <b> in a name is not an element); the proving run's boot screenshot is an image with alt text from the signed-in route, the others have none (ruling M)",
	"restores: a recorded leftover points at restore_cleanup; the values are set in mono",
	"restores: the leftover copy is listed with its state, and the next test with its VM",
	"M4: the next test's time is local 24-hour (the fixture's 11:00Z in the browser's zone)",
	"M5: the trend label does not wrap, the stat figures sit level, the leftover's since stays on one line",
	"restores: a broker with no restore proofs to give: one hint (review M3 wording), the backup jobs still draw",
	"restores: an older broker without the route: one hint, no error callout",
	"L: restore tests switched off: the next-test row says so, no VM or date; the proof cards still show"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go(START);
	// Roadmap 2.7 (restore proofs, Task 4): the Backups tab's | RESTORE PROOFS section (panels.js restoresBlock) from the fixture
	// (fixtures.js MOCK_MISC.restores): one proof card per long-lived VM, the RTO split, a 12-run sparkline, the failed step, the
	// leftover copy, the next test; every value as text; the screenshot named, never shown; an older broker and a broker that could
	// not read its VM list give one hint and the tab still draws.
	await tab(ev, "host");
	await expect.poll(() => ev(`document.body.dataset.tab`)).toBe("host");
	await tab(ev, "backups");
	await checkPoll("restores: the section follows the backup runs, with one proof card per long-lived VM (3)",
		async () => (await ev(`document.querySelectorAll("#tab-backups #restores .rp-card").length`)) === 3 && (await ev(`[...document.querySelectorAll("#tab-backups .section-label")].map((l) => l.textContent).join()`)) === "jobs,recent runs,restore proofs", true);
	check("restores: the proven card shows last proof, RPO, RTO (import + boot), its age, and the RTO split as three parts summing to the whole",
		/proven/.test(await ev(`document.querySelector("#rp-0 .rp-head .status.ok")?.textContent ?? ""`)) && /8\.3 h/.test(await ev(`document.querySelector("#rp-0 .rp-stats").textContent`)) && /12 min/.test(await ev(`document.querySelector("#rp-0 .rp-stats").textContent`)) && /3 d ago\d{4}\.\d\d\.\d\d/.test(await ev(`document.querySelector("#rp-0 .rp-stats").textContent`))
		&& (await ev(`document.querySelectorAll("#rp-0 .rp-split i").length`)) === 3 && Math.abs((await ev(`[...document.querySelectorAll("#rp-0 .rp-split i")].reduce((a, e) => a + parseFloat(e.style.width), 0)`)) - 100) < 0.01
		&& /import 11 min · boot 1 min · shutdown 25 s/.test(await ev(`document.querySelector("#rp-0 .rp-legend").textContent`)));
	check("restores: a 12-run RTO sparkline in the SVG namespace, its failed run a gap (two path moves)",
		(await ev(`document.querySelector("#rp-0 .rp-trend svg.spark")?.namespaceURI`)) === "http://www.w3.org/2000/svg" && /rto · 12 runs/.test(await ev(`document.querySelector("#rp-0 .rp-trend").textContent`))
		&& (await ev(`(document.querySelector("#rp-0 .rp-trend path.spark-line")?.getAttribute("d").match(/M/g) ?? []).length`)) === 2);
	check("restores: the failed card shows the step it died at and its plan, in the error tone",
		(await ev(`document.querySelector("#rp-1")?.classList.contains("rp-tone-fail") ?? false`)) === true && /failed at step boot · \d{4}\.\d\d\.\d\d \d\d:\d\d · p-mockrst002/.test(await ev(`document.querySelector("#rp-1 .rp-failstep")?.textContent ?? ""`)));
	check("restores: a never-proven VM reads 'no proof yet', a dash for RPO and RTO, and 'no measured run yet'",
		/no proof yet/.test(await ev(`document.querySelector("#rp-2 .rp-head").textContent`)) && (await ev(`document.querySelector("#rp-2")?.classList.contains("rp-tone-warn") ?? false`)) === true && /never/.test(await ev(`document.querySelector("#rp-2 .rp-stats").textContent`)) && /no measured run yet/.test(await ev(`document.querySelector("#rp-2 .rp-legend").textContent`)));
	// (the boot screenshot is an <img> that loads from the signed-in route: wait for it to have loaded before the one read)
	await expect.poll(() => ev(`!!document.querySelector("#rp-0 img.rp-shot")?.complete`)).toBe(true);
	check("restores: names stay text (a <b> in a name is not an element); the proving run's boot screenshot is an image with alt text from the signed-in route, the others have none (ruling M)",
		(await ev(`document.querySelectorAll("#restores b").length`)) === 0 && /<b>x<\/b>/.test(await ev(`document.querySelector("#rp-2 .rp-name").textContent`))
		&& (await ev(`document.querySelectorAll("#restores img").length`)) === 1 && (await ev(`document.querySelector("#rp-0 img.rp-shot")?.alt ?? ""`)) === "Boot screenshot of web-01 from its last restore test (taken from the console, never read by the agent)"
		&& (await ev(`window.__mock.shotLog.length > 0 && window.__mock.shotLog.every((u) => u === "00000011-0000-4000-8000-000000000011")`)) === true && (await ev(`document.querySelector("#rp-0 img.rp-shot").complete && document.querySelector("#rp-0 img.rp-shot").naturalWidth > 0`)) === true
		&& /backup chain 7 points, 0 gaps in 7 days/.test(await ev(`document.querySelector("#rp-0 .rp-foot").textContent`)));
	check("restores: a recorded leftover points at restore_cleanup; the values are set in mono",
		/ask the agent for restore_cleanup/.test(await ev(`document.querySelector("#rp-leftovers .hint")?.textContent ?? ""`)) && /Mono/.test(await ev(`getComputedStyle(document.querySelector("#rp-next")).fontFamily`)) && /Mono/.test(await ev(`getComputedStyle(document.querySelector("#rp-0 .rp-legend")).fontFamily`)));
	check("restores: the leftover copy is listed with its state, and the next test with its VM",
		/copy of db-01 · 00000099-0000-4000-8000-000000000099 · halted · since \d{4}\.\d\d\.\d\d \d\d:\d\d/.test(await ev(`document.querySelector("#rp-leftovers")?.textContent ?? ""`)) && /^wide-01 · \d{4}\.\d\d\.\d\d \d\d:\d\d$/.test(await ev(`document.querySelector("#rp-next").textContent`)));
	// Review M4: the console's times are the browser's local time, 24-hour (the next slot is 11:00 local in the fixture's zone).
	check("M4: the next test's time is local 24-hour (the fixture's 11:00Z in the browser's zone)",
		(await ev(`document.querySelector("#rp-next").textContent.slice(-16)`)) === (await ev(`(() => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date("2026-12-16T11:00:00.000Z")).map((x) => [x.type, x.value])); return p.year + "." + p.month + "." + p.day + " " + p.hour + ":" + p.minute; })()`)));
	// Review M5: layout polish: the trend label on one line, the leftover's date and time kept together, the three figures level.
	check("M5: the trend label does not wrap, the stat figures sit level, the leftover's since stays on one line",
		(await ev(`getComputedStyle(document.querySelector("#rp-0 .rp-trend .label")).whiteSpace`)) === "nowrap"
		&& (await ev(`(() => { const t = [...document.querySelectorAll("#rp-0 .rp-stat .value")].map((e) => Math.round(e.getBoundingClientRect().top)); return t.length === 3 && t.every((x) => x === t[0]); })()`)) === true
		&& (await ev(`getComputedStyle(document.querySelector("#rp-leftovers .rp-since")).whiteSpace`)) === "nowrap");
	await swap(con, `window.__mock.restoresVariant.v = "error"`, "host", "backups");
	await checkPoll("restores: a broker with no restore proofs to give: one hint (review M3 wording), the backup jobs still draw",
		async () => /could not give the restore proofs now/.test(await ev(`document.querySelector("#restores .hint.err")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#restores .rp-card").length`)) === 0 && (await ev(`document.querySelectorAll("#tab-backups tbody tr").length`)) >= 3, true);
	await swap(con, `window.__mock.restoresVariant.v = "missing"`, "host", "backups");
	await checkPoll("restores: an older broker without the route: one hint, no error callout", async () => /not available from the broker yet/.test(await ev(`document.querySelector("#restores .hint")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#tab-backups .callout.error").length`)) === 0, true);
	// Ruling L: restore tests switched off in the broker: a fixed next-test row, the cards still drawn (the ledger is still served).
	await swap(con, `window.__mock.restoresVariant.v = "off"`, "host", "backups");
	await checkPoll("L: restore tests switched off: the next-test row says so, no VM or date; the proof cards still show",
		async () => (await ev(`document.querySelector("#rp-next")?.textContent ?? ""`)) === "restore tests switched off (RESTORE_OFF)" && (await ev(`document.querySelectorAll("#restores .rp-card").length`)) === 3, true);
});
