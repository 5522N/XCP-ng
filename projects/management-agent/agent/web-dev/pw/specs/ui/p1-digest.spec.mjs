// p1-digest.spec.mjs: ui-test.mjs lines 1137-1243 (as last changed at 142db0a): the Digest tab (roadmap 2.4 + 2.8, Task 5 and
// 6b; web/digest.js): key D, the live view since the last look, "start here", the unusual departures, the capacity block and its
// sparkline series, a repaint that keeps the window's start without a placeholder, no fetch while hidden, the stored daily and
// weekly digests (markers, their own capacity figures, no refetch, an older daily, the weekly trends), capacity off, digest off.
//
// The runner checked the opening line once per theme (a fresh load each) and then went on, on the loop's last page (light), with
// one long chain whose checks count the mock's request logs (digestLog, capacityLog, metricsLog) from step to step. That chain is
// ONE test here: each step needs the logs and the window start the steps before it left.
import { test, mockChecks, expect } from "../../lib/fixtures.mjs";

for (const theme of ["dark", "light"]) {
	test(`digest (${theme}): the live view since the last look`, mockChecks(`digest (${theme}): the tab opens on the live view since the last look, with the label and the spoken line`), async ({ con, checkPoll }) => {
		const { ev } = con;
		await con.go(`#theme=${theme}&tab=digest`);
		await checkPoll(`digest (${theme}): the tab opens on the live view since the last look, with the label and the spoken line`,
			async () => (await ev(`document.querySelector("#dg-label")?.textContent ?? null`)) === "digest · since 2026.12.11 09:00" && /^Since you last looked: two incidents/.test(await ev(`document.querySelector("#dg-spoken")?.textContent ?? ""`)), true,
			{ detail: () => ev(`document.querySelector("#tab-digest")?.textContent.slice(0, 200) ?? "no tab"`) });
	});
}

test("digest: the live view, repaints, hidden, stored daily and weekly, capacity off, digest off", mockChecks(
	"digest: the D key's view button is there, in More after log (then audit and memory)",
	"digest: five headline tiles; a count the agent could not read is 'unknown', never 0",
	"digest: one | SECTION block per section, in the agent's order, labels set as text",
	"digest: a line with markup stays text (no element made, no script ran); a section note is shown",
	"6b digest: the live view shows 'start here' (three, in the agent's order) before the sections",
	"6b digest: the unusual block lists each departure (direction, z, 'at least' when the look-back cut it) with a drawn sparkline of its series",
	"6b digest: the live view's lines carry no marker (nothing to compare a live view with)",
	"digest: the live view's capacity block has the window's temperatures with sparklines and the storage forecast table (a name with markup as text)",
	"digest: the sparklines ask for hw.inlet, hw.cpu1, hw.cpu2 and hw.ctrl.slot (the controller row's own series), each drawn with points",
	"digest: the live view lists the latest stored daily and weekly digests below it",
	"digest: a repaint keeps the window's start (since=<the start it opened with>), so the recorded look never shrinks the view",
	"digest: the live view repaints without a placeholder in between (no content jump), tables still there",
	"digest: no live view (and so no recorded look) while the page is hidden",
	"digest: leaving the tab and opening it again starts from the last look again (no since=)",
	"digest: 'daily' shows the latest stored daily with its model summary (as text) and the dropped count; the picker offers older ones",
	"6b digest: markers on a stored digest's standing items only (none on runway, handled, changes, capacity): new tags in the accent text colour, a resolved line struck through",
	"6b digest: runway and decisions are sections of their own lines; a daily has no trends",
	"digest: a stored daily draws the capacity figures stored with it, even though the live capacity answer differs, and never reads /v1/capacity",
	"digest: a stored digest is not fetched again on a repaint (its window never changes)",
	"digest: picking an older daily loads it; one stored without figures says so instead of a table",
	"digest: 'weekly' is labelled 'week to Monday <date>' and has its stored storage table",
	"6b digest: weekly trends draw as small multiples (one per series, 12 bars or gap ticks each, the newest week in the accent)",
	"digest: with the live capacity view failing (metrics off) the block says so and the digest still shows",
	"digest: AGENT_DIGEST=off: the tab reads 'digest off'"), async ({ con, check, checkPoll }) => {
	const { ev, key, wait } = con;
	await con.go("#theme=light&tab=digest"); // (the runner went on from the loop's last page: light)
	await expect.poll(() => ev(`document.querySelector("#dg-label")?.textContent ?? null`)).toBe("digest · since 2026.12.11 09:00");
	// Roadmap 3.2: the Audit tab (key A) comes after the digest.
	// (Atlas Task 3: the header's five views, then More's six; the digest sits in More after log.)
	check("digest: the D key's view button is there, in More after log (then audit and memory)", (await ev(`[...document.querySelectorAll(".tabs .nav-item[data-tab]")].map((b) => b.dataset.tab).join()`)) === "environment,fleet,signals,host,watch,network,backups,log,digest,audit,memory");
	await checkPoll("digest: five headline tiles; a count the agent could not read is 'unknown', never 0",
		async () => (await ev(`[...document.querySelectorAll("#dg-tiles .stat .label")].map((l) => l.textContent).join()`)) === "incidents opened,incidents closed,serious,approvals waiting,due soon"
			&& (await ev(`[...document.querySelectorAll("#dg-tiles .stat .value")].map((v) => v.textContent).join()`)) === "2,1,unknown,1,2", true);
	check("digest: one | SECTION block per section, in the agent's order, labels set as text",
		(await ev(`[...document.querySelectorAll("#dg-view > .dg-sec[data-key] > .section-label")].map((l) => l.textContent).join()`)) === "incidents,changes,waiting for you,guests,backups,capacity,coming up,unusual,runway,handled without you,decisions due"
		&& (await ev(`getComputedStyle(document.querySelector("#dg-view .dg-sec .section-label"), "::before").content`)) === '"|"');
	check("digest: a line with markup stays text (no element made, no script ran); a section note is shown",
		(await ev(`document.querySelectorAll("#tab-digest img, #tab-digest b").length`)) === 0 && (await ev(`window.__xss === undefined`)) === true
		&& (await ev(`(document.querySelector("#tab-digest")?.textContent ?? "").includes("<img src=x")`)) === true && (await ev(`document.querySelector('.dg-sec[data-key="changes"] .dg-note')?.textContent ?? null`)) === "plans before 11 Dec 10:00 not kept");
	// Task 6b (spec "Ambitions" 1, 7): the session's "start here" list on the live view, and the unusual departures with sparklines.
	check("6b digest: the live view shows 'start here' (three, in the agent's order) before the sections",
		(await ev(`[...document.querySelectorAll("#dg-start li")].map((l) => l.textContent).join("|")`)) === "Plan p-mock000001 (vm_snapshot) waits for your Touch ID|Overdue (was due Thu 10 Dec): Choose the NAS model [d-mock0001]|Unusual: web-01 CPU: high, z 4.6, since 12 Dec 03:00 (6 h)"
		&& (await ev(`(() => { const a = document.querySelector("#dg-start"), b = document.querySelector('.dg-sec[data-key="incidents"]'); return !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING); })()`)) === true);
	await checkPoll("6b digest: the unusual block lists each departure (direction, z, 'at least' when the look-back cut it) with a drawn sparkline of its series",
		async () => (await ev(`document.querySelectorAll("#dg-unusual tbody tr").length`)) === 2 && (await ev(`document.querySelectorAll("#dg-unusual tbody tr")[1].children[3].textContent`)) === "at least 10 Dec 09:00"
			&& (await ev(`document.querySelectorAll("#dg-unusual tbody tr")[1].children[1].textContent`)) === "↓ low" && (await ev(`document.querySelectorAll("#dg-unusual svg.spark path.spark-line").length`)) === 2
			&& (await ev(`window.__mock.metricsLog.some((q) => decodeURIComponent(q).includes("series=vm.00000011-0000-4000-8000-000000000011.cpu,hw.inlet"))`)) === true, true,
		{ detail: () => ev(`document.querySelector("#dg-unusual")?.textContent ?? "none"`) });
	check("6b digest: the live view's lines carry no marker (nothing to compare a live view with)", (await ev(`document.querySelectorAll("#dg-view .dg-mark").length`)) === 0);
	await checkPoll("digest: the live view's capacity block has the window's temperatures with sparklines and the storage forecast table (a name with markup as text)",
		async () => (await ev(`[...document.querySelectorAll("#dg-storage thead th")].map((t) => t.textContent).join()`)) === "repository,used,size,used %,allocated,growth a day,full in"
			&& (await ev(`document.querySelectorAll("#dg-storage tbody tr").length`)) === 2 && (await ev(`document.querySelectorAll("#dg-storage b").length`)) === 0
			&& (await ev(`[...document.querySelectorAll("#dg-storage tbody tr")[1].children].map((c) => c.textContent).slice(5).join("|")`)) === "unknown|not enough history"
			&& (await ev(`document.querySelectorAll("#dg-temps tbody tr").length`)) === 4 && (await ev(`document.querySelectorAll("#dg-temps svg.spark").length`)) === 4
			&& (await ev(`[...document.querySelectorAll("#dg-temps tbody tr")[1].children].map((c) => c.textContent).slice(4, 5).join()`)) === "no earlier data"
			&& (await ev(`document.querySelector("#dg-storage tbody tr").children[1].textContent`)) === "1,210.5 GiB", true,
		{ detail: () => ev(`document.querySelector("#dg-cap")?.textContent.slice(0, 300) ?? "no #dg-cap"`) });
	// Review Important 2: the sparklines ask for exactly the series /v1/capacity's temperatures come from (broker metrics-wire.ts TEMP:
	// the controller is the iLO slot sensor hw.ctrl.slot); the mock answers only names it knows, and every one must come back drawn.
	check("digest: the sparklines ask for hw.inlet, hw.cpu1, hw.cpu2 and hw.ctrl.slot (the controller row's own series), each drawn with points",
		// Review M7: the capacity block and the unusual block ask for metrics in parallel and BOTH name hw.inlet, so the check waits
		// for both and picks the capacity one by its own series (hw.cpu2), whichever lands last.
		(await (async () => { for (let i = 0; i < 40; i++) { if (await ev(`window.__mock.metricsLog.some((q) => q.includes("hw.cpu2")) && window.__mock.metricsLog.some((q) => /series=vm\./.test(q))`)) break; await wait(100); } return true; })())
		&& decodeURIComponent((await ev(`[...window.__mock.metricsLog].reverse().find((q) => q.includes("hw.cpu2")) ?? ""`)).match(/series=([^&]*)/)?.[1] ?? "") === "hw.inlet,hw.cpu1,hw.cpu2,hw.ctrl.slot"
		&& (await ev(`document.querySelectorAll("#dg-temps svg.spark path.spark-line").length`)) === 4, await ev(`[...window.__mock.metricsLog].slice(-3).join(" | ")`));
	await checkPoll("digest: the live view lists the latest stored daily and weekly digests below it",
		() => ev(`[...document.querySelectorAll("#dg-latest .dg-latest-row")].map((r) => r.querySelector(".hint").textContent).join("|")`), "day to 2026.12.12 09:00|week to Monday 2026.12.14");
	const firstQ = await ev(`window.__mock.digestLog.at(-3) ?? ""`);
	// Review minor 1/2: a repaint of the live view swaps the whole view once, built off-screen: no "reading capacity" placeholder.
	await ev(`(() => { window.__dgSeen = []; window.__dgObs = new MutationObserver(() => { const t = document.querySelector("#tab-digest")?.textContent ?? ""; if (/reading capacity|loading/.test(t)) window.__dgSeen.push(t.slice(0, 40)); }); window.__dgObs.observe(document.querySelector("#tab-digest"), { childList: true, subtree: true, characterData: true }); return true; })()`);
	await key("d");
	await wait(1200); // measures: the observer must watch the WHOLE repaint (a placeholder at any moment of it fails the next check)
	const repaintQ = await ev(`[...window.__mock.digestLog].reverse().find((q) => q.includes("kind=since")) ?? ""`);
	check("digest: a repaint keeps the window's start (since=<the start it opened with>), so the recorded look never shrinks the view",
		!/since=/.test(firstQ) && repaintQ.includes(`since=${encodeURIComponent("2026-12-11T09:00:00.000Z")}`) && (await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · since 2026.12.11 09:00", JSON.stringify([firstQ, repaintQ]));
	check("digest: the live view repaints without a placeholder in between (no content jump), tables still there",
		(await ev(`(window.__dgObs.disconnect(), window.__dgSeen.length)`)) === 0 && (await ev(`document.querySelectorAll("#dg-storage tbody tr").length`)) === 2, await ev(`JSON.stringify(window.__dgSeen.slice(0, 3))`));
	// Review minor 3: while the page is hidden the live view is not fetched, so no console look is recorded.
	const nHidden = await ev(`window.__mock.digestLog.length`);
	await ev(`(Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }), true)`); await key("d");
	await wait(900); // measures: a NEGATIVE check (no fetch): the runner's 900 ms in which a fetch would have been made
	check("digest: no live view (and so no recorded look) while the page is hidden", (await ev(`window.__mock.digestLog.length`)) === nHidden, await ev(`window.__mock.digestLog.slice(-2).join(" | ")`));
	await ev(`(delete document.visibilityState, true)`);
	await key("w");
	await expect.poll(() => ev(`document.body.dataset.tab`)).toBe("watch");
	await key("d");
	await checkPoll("digest: leaving the tab and opening it again starts from the last look again (no since=)", async () => !/since=/.test(await ev(`[...window.__mock.digestLog].reverse().find((q) => q.includes("kind=since")) ?? "since="`)), true);
	await expect.poll(() => ev(`document.querySelectorAll("#dg-storage tbody tr").length`)).toBe(2); // (the live view drawn again before the count is taken)
	await wait(300); // the live view's capacity read has landed (the runner's 900 ms after the key, in all) before the base count
	const nCap = await ev(`window.__mock.capacityLog.length`);
	await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="daily"]').click(), true`);
	await checkPoll("digest: 'daily' shows the latest stored daily with its model summary (as text) and the dropped count; the picker offers older ones",
		async () => (await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · day to 2026.12.12 09:00" && (await ev(`document.querySelectorAll("#dg-summary li").length`)) === 2
			&& (await ev(`document.querySelector("#dg-dropped")?.textContent`)) === "1 summary line dropped: named a number the facts do not hold"
			&& (await ev(`[...document.querySelectorAll("#dg-pick option")].map((o) => o.textContent).join("|")`)) === "day to 2026.12.12 09:00|day to 2026.12.11 09:00"
			&& (await ev(`document.querySelector('.dg-sec[data-key="unusual"] .dg-mark')?.textContent ?? null`)) === "new", true,
		{ detail: () => ev(`document.querySelector("#dg-view")?.textContent.slice(0, 200) ?? "none"`) });
	await wait(900); // measures: "never reads /v1/capacity": the runner's 900 ms after the click, in which a capacity read would be made
	// Task 6b (ambition 6): a stored digest's markers: new in the accent text colour, resolved struck through, shown once.
	check("6b digest: markers on a stored digest's standing items only (none on runway, handled, changes, capacity): new tags in the accent text colour, a resolved line struck through",
		(await ev(`document.querySelectorAll("#dg-view .dg-mark-new").length`)) >= 3 && (await ev(`document.querySelectorAll('.dg-sec[data-key="runway"] .dg-mark, .dg-sec[data-key="handled"] .dg-mark, .dg-sec[data-key="changes"] .dg-mark, .dg-sec[data-key="capacity"] .dg-mark').length`)) === 0 && (await ev(`[...document.querySelectorAll('.dg-sec[data-key="waiting"] li.dg-line-resolved')].map((l) => l.textContent).join()`)) === "resolved Plan p-mock000000 (vm_start) waits for your Touch ID"
		&& (await ev(`getComputedStyle(document.querySelector("li.dg-line-resolved .dg-text")).textDecorationLine`)) === "line-through"
		&& (await ev(`getComputedStyle(document.querySelector(".dg-mark-new")).color`)) !== (await ev(`getComputedStyle(document.querySelector(".dg-mark:not(.dg-mark-new)")).color`)));
	check("6b digest: runway and decisions are sections of their own lines; a daily has no trends", /full around Wed 3 Feb 2027/.test(await ev(`document.querySelector('.dg-sec[data-key="runway"]')?.textContent ?? ""`))
		&& /Hardware act-mode review/.test(await ev(`document.querySelector('.dg-sec[data-key="decisions"]')?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#dg-trends").length`)) === 0);
	// Review Important 1: a stored digest draws ITS OWN capacity figures (1,100 GiB used then), never the live answer (1,210.5 GiB now).
	check("digest: a stored daily draws the capacity figures stored with it, even though the live capacity answer differs, and never reads /v1/capacity",
		(await ev(`document.querySelector("#dg-storage tbody tr")?.children[1].textContent ?? null`)) === "1,100 GiB" && (await ev(`window.__mock.capacityLog.length`)) === nCap
		&& (await ev(`document.querySelectorAll("#dg-temps svg.spark").length`)) === 4, `${await ev(`document.querySelector("#dg-cap")?.textContent.slice(0, 200) ?? "none"`)} capacity reads ${await ev(`window.__mock.capacityLog.length`)} vs ${nCap}`);
	const nStored = await ev(`window.__mock.digestLog.length`);
	await key("d");
	await wait(900); // measures: a NEGATIVE check (no refetch): the runner's 900 ms in which a fetch would have been made
	check("digest: a stored digest is not fetched again on a repaint (its window never changes)", (await ev(`window.__mock.digestLog.length`)) === nStored && (await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · day to 2026.12.12 09:00");
	await ev(`(() => { const s = document.querySelector("#dg-pick"); s.value = "2026-12-11"; s.dispatchEvent(new Event("change")); return true; })()`);
	await checkPoll("digest: picking an older daily loads it; one stored without figures says so instead of a table", async () => (await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · day to 2026.12.11 09:00" && (await ev(`[...document.querySelectorAll("#dg-tiles .value")].map((v) => v.textContent).join()`)) === "0,0,0,0,1"
		&& /^capacity figures not stored with this digest/.test(await ev(`document.querySelector("#dg-cap")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#dg-storage").length`)) === 0, true);
	await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="weekly"]').click(), true`);
	await checkPoll("digest: 'weekly' is labelled 'week to Monday <date>' and has its stored storage table", async () => (await ev(`document.querySelector("#dg-label")?.textContent`)) === "digest · week to Monday 2026.12.14" && (await ev(`document.querySelectorAll("#dg-storage tbody tr").length`)) === 2
		&& (await ev(`document.querySelector("#dg-storage tbody tr").children[1].textContent`)) === "1,100 GiB", true);
	// Task 6b (ambition 4): the weekly's trends as small multiples: incidents, time to close, known-pattern share, then each VM.
	await checkPoll("6b digest: weekly trends draw as small multiples (one per series, 12 bars or gap ticks each, the newest week in the accent)",
		async () => (await ev(`[...document.querySelectorAll("#dg-trends .dg-mult > .label")].map((l) => l.textContent).join("|")`)) === "incidents a week|mean time to close|known-pattern share|web-02 unplanned|db-01 unplanned"
			&& (await ev(`[...document.querySelectorAll("#dg-trends svg.dg-wks")].every((s) => s.querySelectorAll("rect.dg-wk, line.dg-wk-none").length === 12)`)) === true
			&& (await ev(`document.querySelectorAll("#dg-trends line.dg-wk-none").length`)) === 8 + 9 + 9 + 8 + 8 && (await ev(`document.querySelectorAll("#dg-trends rect.dg-wk-now").length`)) === 5
			&& (await ev(`getComputedStyle(document.querySelector("#dg-trends rect.dg-wk-now")).fill`)) !== (await ev(`getComputedStyle(document.querySelector("#dg-trends rect.dg-wk:not(.dg-wk-now)")).fill`)), true,
		{ detail: () => ev(`document.querySelector("#dg-trends")?.textContent ?? "none"`) });
	await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="since"]').click(), true`);
	await expect.poll(() => ev(`document.querySelector("#dg-label")?.textContent`)).toBe("digest · since 2026.12.11 09:00");
	await ev(`(window.__mock.digestVariant.v = "capoff", true)`); await key("d");
	await checkPoll("digest: with the live capacity view failing (metrics off) the block says so and the digest still shows", async () => /^capacity tables unavailable: broker: metrics off/.test(await ev(`document.querySelector("#dg-cap")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#dg-view .dg-sec[data-key]").length`)) === 11, true);
	await ev(`(window.__mock.digestVariant.v = "off", true)`); await key("d");
	await checkPoll("digest: AGENT_DIGEST=off: the tab reads 'digest off'", async () => /^digest off: AGENT_DIGEST=off/.test(await ev(`document.querySelector("#digest-off")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#dg-tiles").length`)) === 0, true);
	await ev(`(window.__mock.digestVariant.v = "on", true)`);
});
