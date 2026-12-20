// p1-memory-reports.spec.mjs: ui-test.mjs lines 844-982 (as last changed at 142db0a): roadmap 3.3, the Memory tab (key M) in
// both themes, its history disclosure and a link to an entry that is not current, its variants, key N; then roadmap 2.3, the
// Watch tab's incident reports and the report view with its swimlane timeline, citations, propose, repaint and back.
//
// The runner looped over the two themes with a fresh load each and then went on, on the LAST page of the loop (light), with the
// variants (memory) and the report view (reports). Here each theme's checks are one test on its own load (names carry the
// theme), and the checks that followed the loop are tests on that same light load.
import { test, mockChecks, expect } from "../../lib/fixtures.mjs";

async function swap(con, setExpr, other, back) {
	await con.ev(`(${setExpr}, document.querySelector('.tabs [data-tab="${other}"]').click(), true)`);
	await expect.poll(() => con.ev(`document.body.dataset.tab`)).toBe(other);
	await con.ev(`document.querySelector('.tabs [data-tab="${back}"]').click(), true`);
	await expect.poll(() => con.ev(`document.body.dataset.tab`)).toBe(back);
}
/** The runner's opening of each theme's pass: a fresh load on the fleet tab, the "ok" fixture, key M. */
async function openMemory(con, theme) {
	await con.go(`#theme=${theme}&tab=fleet`);
	await con.ev(`(window.__mock.memoryVariant.v = "ok", document.activeElement?.blur(), true)`);
	await con.key("m");
}

for (const theme of ["dark", "light"]) {
	test(`memory (${theme}): the Memory tab's entries, computed figures, text only, trials${theme === "dark" ? ", history (I4)" : ""}`, mockChecks(
		`memory (${theme}): key M opens the Memory tab with three entries newest first, the drafts' count and where to confirm them`,
		`memory (${theme}): an entry shows author, date, title, cause, fix, plans, refs and match; a supersede names the entry it replaces`,
		`memory (${theme}): computed figures: "fix may not hold" and "contradicted in 1 report" flags, the fix-check words, labelled computed`,
		`memory (${theme}): everything is text (a <b> in a cause stays text), and the tab has no button or form (read only)`,
		`memory (${theme}) R1 T5: an entry shows its trial verdict and night ("trial: helps · 2026.12.16"); the suspended entry m7 is in its own group, marked suspended, with "trial: floor · 2026.12.16 · origin unknown", outside the current list`,
		...(theme === "dark" ? ["memory (I4): an entry's history is read only when its disclosure opens (?history=m4) and lists the chain oldest first, as text: m1 entry by the owner, then m4 superseding m1 with its reason",
			"memory (I4): a link to an entry that is not current (retracted m5/m6) shows its history above the list: m5 entry, m6 retracting it with the reason, markup as text"] : [])), async ({ con, check, checkPoll }) => {
		const { ev } = con;
		// ---- Roadmap 3.3 (Task 4): the MEMORY tab (web/memory.js, key M) from the fixture (fixtures.js mockMemory): the confirmed
		// entries newest first (id, author, date, title, cause, fix, plans, refs, match), the drafts' count with the broker page
		// (new tab, no opener, no referrer); everything as text (m2's cause carries a planted <b>); read only (the one link leaves).
		await openMemory(con, theme);
		await checkPoll(`memory (${theme}): key M opens the Memory tab with three entries newest first, the drafts' count and where to confirm them`,
			async () => (await ev(`document.body.dataset.tab`)) === "memory" && (await ev(`[...document.querySelectorAll("#memory .mem-entry")].map((e) => e.dataset.id).join()`)) === "m4,m3,m2"
				&& (await ev(`document.querySelector("#mem-count").textContent`)) === "3" && (await ev(`document.querySelector("#mem-drafts").textContent`)) === "2"
				&& (await ev(`(() => { const a = document.querySelector("#mem-approve"); return a.href === "http://localhost:8471/approve/memory" && a.target === "_blank" && a.rel === "noopener noreferrer"; })()`)) === true, true,
			{ detail: () => ev(`document.querySelector("#memory")?.textContent.slice(0, 240) ?? "no #memory"`) });
		check(`memory (${theme}): an entry shows author, date, title, cause, fix, plans, refs and match; a supersede names the entry it replaces`,
			/^m4/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-head').textContent`)) && /owner · Touch ID/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"]').textContent`))
			&& /replaces m1/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-head').textContent`)) && /Claude Code/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m3"]').textContent`))
			&& (await ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m4"] dt')].map((e) => e.textContent).join()`)) === "cause,fix,plans,refs,match"
			&& /fingerprints 0123456789abcdef · duty hardware · pattern "controller \* C" · subject host/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"]').textContent`)));
		// Roadmap 3.3 Task 5: the computed figures: flags in the head, the fix check and the contradiction as rows, the computed note.
		check(`memory (${theme}): computed figures: "fix may not hold" and "contradicted in 1 report" flags, the fix-check words, labelled computed`,
			(await ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m2"] .mem-flag')].map((e) => e.textContent).join("|")`)) === "fix may not hold|contradicted in 1 report"
			&& (await ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m2"] dt')].map((e) => e.textContent).join()`)) === "cause,fix,plans,refs,match,fix check,contradicted"
			&& /fired 3 times since the fix/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m2"]').textContent`))
			&& /a supersede draft waits on the broker page/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m2"]').textContent`))
			&& (await ev(`document.querySelectorAll('#memory .mem-entry[data-id="m3"] .mem-flag').length`)) === 0
			&& /computed by the agent from its kept incident reports/.test(await ev(`document.querySelector("#mem-computed")?.textContent ?? ""`)));
		check(`memory (${theme}): everything is text (a <b> in a cause stays text), and the tab has no button or form (read only)`,
			(await ev(`document.querySelectorAll("#memory b, #memory script, #memory img, #memory button, #memory form, #memory input").length`)) === 0 && /<b>not markup<\/b>/.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m2"]').textContent`)));
		// RSI R1 Task 5: the trial word per entry and the suspended group (text only, marked for hurts and floor).
		check(`memory (${theme}) R1 T5: an entry shows its trial verdict and night ("trial: helps · 2026.12.16"); the suspended entry m7 is in its own group, marked suspended, with "trial: floor · 2026.12.16 · origin unknown", outside the current list`,
			(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-trial')?.textContent ?? ""`)) === "trial: helps · 2026.12.16"
			&& !(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-trial').classList.contains("mem-trial-bad")`))
			&& (await ev(`[...document.querySelectorAll("#mem-suspended .mem-entry-suspended")].map((e) => e.dataset.id).join()`)) === "m7"
			&& (await ev(`document.querySelector('#mem-suspended [data-id="m7"] .mem-trial')?.textContent ?? ""`)) === "trial: floor · 2026.12.16 · origin unknown"
			&& (await ev(`document.querySelector('#mem-suspended [data-id="m7"] .mem-trial').classList.contains("mem-trial-bad")`))
			&& (await ev(`document.querySelector('#mem-suspended [data-id="m7"] .mem-suspended-tag')?.textContent ?? ""`)) === "suspended"
			&& /suspended by the trial rule · 1/.test(await ev(`document.querySelector("#memory").textContent`))
			&& (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 3 && /<b>not markup<\/b>/.test(await ev(`document.querySelector('#mem-suspended [data-id="m7"]').textContent`)),
			await ev(`document.querySelector("#mem-suspended")?.textContent?.slice(0, 200) ?? "no #mem-suspended"`));
		// Final review I4: each card carries a "history" disclosure (native <details>, no button) that reads ?history=<id> only
		// when opened, and draws the chain oldest first as text (the entry, then its supersede with the reason).
		if (theme === "dark") {
			await ev(`(window.__mock.memoryLog.length = 0, true)`);
			const before = await ev(`window.__mock.memoryLog.length`);
			await ev(`(() => { const d = document.querySelector('#memory .mem-entry[data-id="m4"] details.mem-hist'); d.open = true; return true; })()`);
			// (the history rows are drawn from the answer: once they are there the read has been made; the log is then read once)
			await expect.poll(() => ev(`document.querySelectorAll('#memory .mem-entry[data-id="m4"] .mem-hist-row').length`)).toBeGreaterThan(0);
			await con.wait(700); // measures: an EXACT request log ("?history=m4", once): the runner's 700 ms in which a second read would land
			check("memory (I4): an entry's history is read only when its disclosure opens (?history=m4) and lists the chain oldest first, as text: m1 entry by the owner, then m4 superseding m1 with its reason",
				before === 0 && (await ev(`window.__mock.memoryLog.join()`)) === "?history=m4"
				&& (await ev(`[...document.querySelectorAll('#memory .mem-entry[data-id="m4"] .mem-hist-row')].map((r) => r.dataset.id).join()`)) === "m1,m4"
				&& /^m4 · supersedes m1 · owner · Touch ID · /.test(await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-hist-row[data-id="m4"] .mem-hist-head').textContent`))
				&& (await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] .mem-hist-row[data-id="m4"] .mem-hist-reason').textContent`)) === "reason: the slot sensor is the one to trust"
				&& (await ev(`document.querySelectorAll('#memory .mem-entry[data-id="m3"] .mem-hist-row').length`)) === 0,
				await ev(`document.querySelector('#memory .mem-entry[data-id="m4"] details.mem-hist')?.textContent ?? "none"`));
			// A citation of an entry that is no longer current (m6 retracted m5): its history at the top, the retract's reason as text.
			await ev(`(window.__mock.openMemory("m6"), true)`);
			await checkPoll("memory (I4): a link to an entry that is not current (retracted m5/m6) shows its history above the list: m5 entry, m6 retracting it with the reason, markup as text",
				async () => (await ev(`document.querySelector("#mem-gone .section-label")?.textContent ?? ""`)) === "m6 is not current · its history"
					&& (await ev(`[...document.querySelectorAll("#mem-gone .mem-hist-row")].map((r) => r.dataset.id).join()`)) === "m5,m6"
					&& /^m6 · retracts m5 · Claude Code · /.test(await ev(`document.querySelector('#mem-gone .mem-hist-row[data-id="m6"] .mem-hist-head').textContent`))
					&& (await ev(`document.querySelector('#mem-gone .mem-hist-row[data-id="m6"] .mem-hist-reason').textContent`)) === "reason: proved wrong <b>not markup</b>: the scrub was not running"
					&& (await ev(`document.querySelectorAll("#memory b, #memory button, #memory form, #memory input").length`)) === 0 && (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 3, true,
				{ detail: () => ev(`document.querySelector("#mem-gone")?.textContent ?? "no #mem-gone"`) });
		}
		// Contrast, shadows, weights, mono labels and tabular figures of this tab are audited with the other views (STYLE_VIEWS).
	});
}

test("memory: variants (empty, error, missing) and key N", mockChecks("memory: no entries: says so, drafts 0, the broker link still there",
	"memory: the broker with no memory to give: one error hint, no entries", "memory: an older agent without the view: one hint",
	"memory: key N still opens the network tab (M is the Memory tab's since roadmap 3.3)"), async ({ con, checkPoll }) => {
	const { ev } = con;
	await openMemory(con, "light"); // (the runner went on from the loop's last page: light)
	await expect.poll(() => ev(`document.querySelectorAll("#memory .mem-entry").length`)).toBe(3);
	await swap(con, `window.__mock.memoryVariant.v = "empty"`, "host", "memory");
	await checkPoll("memory: no entries: says so, drafts 0, the broker link still there", async () => (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 0 && /No confirmed entries yet/.test(await ev(`document.querySelector("#memory").textContent`)) && (await ev(`document.querySelector("#mem-drafts").textContent`)) === "0" && (await ev(`!!document.querySelector("#mem-approve")`)) === true, true);
	await swap(con, `window.__mock.memoryVariant.v = "error"`, "host", "memory");
	await checkPoll("memory: the broker with no memory to give: one error hint, no entries", async () => /could not give it/.test(await ev(`document.querySelector("#memory .hint.err")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#memory .mem-entry").length`)) === 0, true);
	await swap(con, `window.__mock.memoryVariant.v = "missing"`, "host", "memory");
	await checkPoll("memory: an older agent without the view: one hint", async () => /not available from the agent yet/.test(await ev(`document.querySelector("#memory .hint")?.textContent ?? ""`)), true);
	await ev(`(window.__mock.memoryVariant.v = "ok", document.querySelector('.tabs [data-tab="fleet"]').click(), true)`);
	await expect.poll(() => ev(`document.body.dataset.tab`)).toBe("fleet");
	await ev(`(document.activeElement?.blur(), true)`); await con.key("n");
	await checkPoll("memory: key N still opens the network tab (M is the Memory tab's since roadmap 3.3)", async () => (await ev(`document.body.dataset.tab`)) === "network", true);
});

// ---- Incident reports (roadmap 2.3, Task 6): the Watch tab's | REPORTS list and the report view with its swimlane timeline.
// Fixtures (web-dev/fixtures.js MOCK_REPORTS): A closed on lab-a and lab-b with every kind of mark and a next-step verb;
// B open on the host with no facts yet; C a closed known pattern with no verb. Guest text carries markup on purpose.
const REP_A = "r-mio0a1b20", REP_C = "r-mio000010";
for (const theme of ["dark", "light"]) {
	test(`reports (${theme}): the Watch tab lists the fixture reports`, mockChecks(`reports (${theme}): the Watch tab lists the fixture reports under | REPORTS with the mode`), async ({ con, checkPoll }) => {
		const { ev } = con;
		await con.go(`#theme=${theme}&tab=watch`);
		await checkPoll(`reports (${theme}): the Watch tab lists the fixture reports under | REPORTS with the mode`,
			async () => (await ev(`document.querySelector("#reports-label")?.textContent ?? null`)) === "reports · observe · 3" && (await ev(`document.querySelectorAll("#reports tr.rep-row").length`)) === 3, true,
			{ detail: () => ev(`document.querySelector("#reports")?.textContent.slice(0, 160) ?? "no #reports"`) });
	});
}

test("reports: the list's rows and the report view (timeline, cause, citations, propose, repaint, back)", mockChecks(
	"reports: a row shows state, kind, scope, opened (2026.12.12 19:18 style), minutes, alerts and guests down; open first",
	"reports: a known pattern is marked on its row, and guests down reads unknown without complete facts",
	"report view: a click on a row opens the report (header, spoken line, figure, facts, cause, memory, next step)",
	"report view: the timeline has one row for the host plus one per VM in scope, in a [ FIG. 1 ] window card",
	"report view: marks for alerts, the recovery, the plan, actions, the outage and the temperature trace (one highlighted)",
	"report view: the timeline's colours come from classes (the alert in the warning text colour, the planned outage hatched), no style attribute",
	"report view: a cause line with markup is shown as text, labelled CAUSE (PROBABLY), apart from the facts",
	"report view: dropped cause lines are counted with their reason, never shown",
	"report view: alert texts and fact lines with markup stay text (no element, no script ran)",
	"report view: the spoken line and the memory are shown",
	"report view: the memory citations are listed (how and id) under the memory section",
	"report view: a citation opens the Memory tab on that entry (marked)",
	"report view: 'propose' pre-fills the composer with the verb and the report id, and sends nothing",
	"report view: the open report survives a repaint of the Watch tab",
	"report view: 'back' returns to the Watch tab with the list",
	"report view: no 'propose' button when the next step names no verb; incomplete facts are said, guests down unknown"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go("#theme=light&tab=watch"); // (the runner went on from the loop's last page: light)
	await checkPoll("reports: a row shows state, kind, scope, opened (2026.12.12 19:18 style), minutes, alerts and guests down; open first",
		async () => (await ev(`[...document.querySelectorAll("#reports thead th")].map((t) => t.textContent).join()`)) === "state,kind,scope,opened,min,alerts,guests down"
			&& (await ev(`document.querySelector("#reports tr.rep-row .status")?.textContent`)) === "open"
			&& /^\d{4}\.\d\d\.\d\d \d\d:\d\d$/.test(await ev(`document.querySelectorAll("#reports tr.rep-row")[1].children[3].textContent`)), true);
	check("reports: a known pattern is marked on its row, and guests down reads unknown without complete facts",
		(await ev(`document.querySelectorAll("#reports tr.rep-row .rep-known").length`)) === 1 && (await ev(`document.querySelectorAll("#reports tr.rep-row")[2].children[6].textContent`)) === "unknown");
	await ev(`document.querySelector('#reports tr.rep-row[data-id="${REP_A}"]').click(), true`);
	await checkPoll("report view: a click on a row opens the report (header, spoken line, figure, facts, cause, memory, next step)",
		async () => (await ev(`!!document.querySelector("#report-view") && !document.querySelector("#reports")`)) === true
			&& (await ev(`[...document.querySelectorAll("#report-view .section-label")].map((l) => l.textContent.split(" ·")[0]).join()`)) === "report,timeline,facts,cause (probably),memory,next step", true,
		{ detail: () => ev(`[...document.querySelectorAll("#report-view .section-label")].map((l) => l.textContent).join() || "no view"`) });
	await checkPoll("report view: the timeline has one row for the host plus one per VM in scope, in a [ FIG. 1 ] window card",
		async () => (await ev(`[...document.querySelectorAll("#report-view svg.rep-tl .tl-row .tl-label")].map((t) => t.textContent).join()`)) === "host,lab-a,lab-b"
			&& (await ev(`[...document.querySelectorAll("#report-view figure.window .window-bar span")].map((s) => s.textContent).join("|")`)) === "[>_] timeline|[ FIG. 1 ]|30 min", true);
	check("report view: marks for alerts, the recovery, the plan, actions, the outage and the temperature trace (one highlighted)",
		(await ev(`["tl-alert","tl-recovery","tl-plan","tl-action","tl-outage","tl-temp"].map((c) => document.querySelectorAll("#report-view svg.rep-tl ." + c).length).join()`)) === "2,1,1,2,2,2"
		&& (await ev(`document.querySelectorAll("#report-view svg.rep-tl .tl-temp.hot").length`)) === 1 && (await ev(`document.querySelectorAll("#report-view svg.rep-tl .tl-outage.planned").length`)) === 1,
		await ev(`["tl-alert","tl-recovery","tl-plan","tl-action","tl-outage","tl-temp"].map((c) => document.querySelectorAll("#report-view svg.rep-tl ." + c).length).join()`));
	check("report view: the timeline's colours come from classes (the alert in the warning text colour, the planned outage hatched), no style attribute",
		(await ev(`getComputedStyle(document.querySelector("#report-view .tl-alert")).stroke === (() => { const p = document.createElement("span"); p.style.color = "var(--warning-text)"; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; })()`)) === true
		&& /^url\(/.test(await ev(`document.querySelector("#report-view .tl-outage.planned").getAttribute("fill") ?? ""`)) && (await ev(`document.querySelectorAll("#report-view [style]").length`)) === 0);
	check("report view: a cause line with markup is shown as text, labelled CAUSE (PROBABLY), apart from the facts",
		(await ev(`(() => { const c = document.querySelector("#report-cause .rep-cause-line"); return !!c && c.textContent.includes("<b>x</b>") && !c.querySelector("b"); })()`)) === true
		&& (await ev(`getComputedStyle([...document.querySelectorAll("#report-view .section-label")].find((l) => l.textContent.startsWith("cause"))).textTransform`)) === "uppercase");
	check("report view: dropped cause lines are counted with their reason, never shown",
		(await ev(`document.querySelector("#report-cause-dropped")?.textContent ?? null`)) === "1 cause line dropped: named a VM outside this incident" && (await ev(`document.querySelector("#report-view").textContent.includes("DROPPEDLINE")`)) === false);
	check("report view: alert texts and fact lines with markup stay text (no element, no script ran)",
		(await ev(`document.querySelectorAll("#report-view img, #report-view b").length`)) === 0 && (await ev(`window.__xss === undefined`)) === true && (await ev(`document.querySelector("#report-view").textContent.includes("<img")`)) === true);
	check("report view: the spoken line and the memory are shown", /^VM incident closed after 22 minutes/.test(await ev(`document.querySelector("#report-spoken")?.textContent ?? ""`)) && /seen before 2 times/.test(await ev(`document.querySelector("#report-memory")?.textContent ?? ""`)));
	// Roadmap 3.3: the confirmed memory entries the report's triage answer cited, as buttons that open the Memory tab on that entry.
	await checkPoll("report view: the memory citations are listed (how and id) under the memory section",
		() => ev(`[...document.querySelectorAll("#report-cited .mem-cite")].map((b) => b.textContent).join("|")`), "matches m4|contradicts m2");
	await ev(`document.querySelector('#report-cited .mem-cite[data-id="m2"]').click(), true`);
	await checkPoll("report view: a citation opens the Memory tab on that entry (marked)", async () => (await ev(`document.body.dataset.tab`)) === "memory" && (await ev(`document.querySelector("#memory .mem-entry.is-focus")?.dataset.id ?? ""`)) === "m2", true);
	// Back to the Watch tab: the report stays open there (reportState.open), so the next checks continue on it.
	await ev(`document.querySelector('.tabs [data-tab="watch"]').click(), true`);
	await expect.poll(() => ev(`document.querySelector("#report-view")?.dataset.id ?? null`)).toBe(REP_A);
	await expect.poll(() => ev(`!!document.querySelector("#report-propose")`)).toBe(true);
	const prompt0 = await ev(`document.querySelector("#prompt").value`), sent0 = await ev(`document.querySelectorAll("#transcript .msg").length`);
	await ev(`document.querySelector("#report-propose").click(), true`);
	await expect.poll(() => ev(`document.querySelector("#prompt").value`)).toMatch(/^Propose vm_clean_reboot/);
	await con.wait(300); // measures: "sends nothing": the runner's 300 ms in which a send would have added a message
	check("report view: 'propose' pre-fills the composer with the verb and the report id, and sends nothing",
		/^Propose vm_clean_reboot/.test(await ev(`document.querySelector("#prompt").value`)) && (await ev(`document.querySelector("#prompt").value`)).includes(REP_A) && (await ev(`document.querySelectorAll("#transcript .msg").length`)) === sent0,
		`${prompt0} -> ${await ev(`document.querySelector("#prompt").value`)}`);
	await con.clearComposer(); // (Atlas Task 11: the field, the chips and the stored drafts)
	await swap(con, "0", "backups", "watch");
	await con.wait(900); // a "survives" check: the runner's 900 ms for the Watch tab's repaint to land, then one read
	check("report view: the open report survives a repaint of the Watch tab", (await ev(`document.querySelector("#report-view")?.dataset.id ?? null`)) === REP_A);
	await ev(`document.querySelector("#report-back").click(), true`);
	await checkPoll("report view: 'back' returns to the Watch tab with the list", () => ev(`!!document.querySelector("#reports") && !document.querySelector("#report-view")`), true);
	await ev(`document.querySelector('#reports tr.rep-row[data-id="${REP_C}"]').click(), true`);
	await checkPoll("report view: no 'propose' button when the next step names no verb; incomplete facts are said, guests down unknown",
		async () => (await ev(`document.querySelectorAll("#report-propose").length`)) === 0 && /facts incomplete: availability/.test(await ev(`document.querySelector("#report-view").textContent`)), true,
		{ detail: () => ev(`document.querySelector("#report-view")?.textContent.slice(0, 300) ?? ""`) });
});
