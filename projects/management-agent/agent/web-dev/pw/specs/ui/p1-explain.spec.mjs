// p1-explain.spec.mjs: ui-test.mjs lines 983-1136 (as last changed at 142db0a): "Explain this" (roadmap 3.6, web/explain.js):
// the Watch feed's [?] controls and verdict tags, the inline panel (verdict, cause, evidence, memory, last time, follow-up,
// ratings, lesson, propose), text-only rendering of the model's words (a fixture carries onerror=alert(1): the dialogs are
// recorded and must stay none), the waiting states, stale and pre-explained answers; on the Trends chart the unusual bands, the
// fast-rise marker, their [?], "not enough history", evidence highlights and the X key. Fixtures: web-dev/fixtures.js MOCK_EXPLAIN.
//
// The runner walked the Watch block on one page (`#theme=dark&tab=watch`) and the chart block on another (`#theme=dark&tab=host`).
// Here the Watch block is cut where a check needs nothing from the one before (the feed rows; the sbx-alpha-03 panel through its
// close; the fast-rise and stale answers; the queued alert), and the chart block is one chain.
import { test, mockChecks, expect } from "../../lib/fixtures.mjs";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const exRows = (ev) => ev(`[...document.querySelectorAll("#tab-watch .log-entry")].map((r) => ({ level: r.dataset.level, duty: r.dataset.duty, text: r.querySelector(".feed-text")?.textContent ?? "", key: r.dataset.exId ?? null, q: !!r.querySelector(".ex-q"), tag: r.querySelector(".ex-tag")?.textContent ?? null }))`);
const exRow = (start) => `[...document.querySelectorAll("#tab-watch .log-entry")].find((r) => r.querySelector(".feed-text")?.textContent.startsWith(${JSON.stringify(start)}))`;
const exPanelOf = (ev) => (sel) => ev(`document.querySelector("#ex-panel ${sel}")?.textContent ?? null`);
/** The Watch tab with the feed drawn and its verdict tags in place (the runner's 2.6 s settle after the load). */
async function watch(con, theme = "dark") {
	await con.go(`#theme=${theme}&tab=watch`);
	await expect.poll(() => con.ev(`!!${exRow("sbx-alpha-03 probed")}?.querySelector(".ex-tag")`)).toBe(true);
	await expect.poll(() => con.ev(`!!${exRow("hardware watch trend:ctrl")}?.querySelector(".ex-tag")`)).toBe(true);
}

test("explain: the feed's controls, verdict tags and keys", mockChecks("explain: alert rows and hardware watch rows have a control; recovered, other info and triage rows have none",
	"explain: a row with a kept answer shows its verdict tag (ACT, WATCH; the fast-rise line's NOTHING from its rise: key); the unanswered alert keeps [?]",
	"explain: the console's feed keys equal the agent's explain.ts feedKey for the same items"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await watch(con);
	const want = (r) => (r.level === "alert" && r.duty !== "triage") || (r.level === "info" && r.duty === "hardware" && r.text.startsWith("hardware watch "));
	let rows = [];
	await checkPoll("explain: alert rows and hardware watch rows have a control; recovered, other info and triage rows have none", async () => {
		rows = await exRows(ev);
		return rows.length > 8 && rows.every((r) => (r.q || r.tag !== null) === want(r)) && rows.filter((r) => r.q || r.tag !== null).length === 4 && rows.some((r) => r.level === "recovered") && rows.some((r) => r.duty === "triage");
	}, true, { detail: () => JSON.stringify(rows.map((r) => [r.level, r.duty, r.q, r.tag])) });
	const tagOf = (start) => rows.find((r) => r.text.startsWith(start))?.tag ?? null;
	check("explain: a row with a kept answer shows its verdict tag (ACT, WATCH; the fast-rise line's NOTHING from its rise: key); the unanswered alert keeps [?]",
		tagOf("sbx-alpha-03 probed") === "ACT" && tagOf("hardware watch ctrl.slot") === "WATCH" && tagOf("hardware watch trend:ctrl") === "NOTHING" && rows.find((r) => r.text.startsWith("backup job nightly-vms"))?.q === true
		&& (await ev(`(() => { const c = (s) => getComputedStyle(document.querySelector(s)).color; const p = (v) => { const e = document.createElement("span"); e.style.color = v; document.body.append(e); const x = getComputedStyle(e).color; e.remove(); return x; }; return c(".ex-tag.ex-act") === p("var(--error-text)") && c(".ex-tag.ex-watch") === p("var(--warning-text)") && c(".ex-tag.ex-nothing") === p("var(--muted)"); })()`)) === true,
		JSON.stringify(rows.filter((r) => r.tag || r.q).map((r) => [r.text.slice(0, 24), r.tag, r.q])));
	// The console computes feed keys itself (crypto.subtle); they must equal the agent's explain.ts feedKey for the same items.
	const { feedKey } = await import("../../../../src/explain.ts");
	const items = await ev(`window.__mock.watchItems.map((i) => ({ at: i.at, duty: i.duty, level: i.level, text: i.text }))`);
	const ours = rows.filter((r) => r.key).map((r) => r.key).sort().join();
	const theirs = items.filter((i) => (i.level === "alert" && i.duty !== "triage") || (i.level === "info" && i.duty === "hardware" && i.text.startsWith("hardware watch "))).map((i) => feedKey(i)).sort().join();
	check("explain: the console's feed keys equal the agent's explain.ts feedKey for the same items", ours === theirs && ours.split(",").length === 4, `${ours} vs ${theirs}`);
});

test("explain: the sbx-alpha-03 panel from open to close (text only, lesson, propose, rating, repaint, follow-up, its conversation, I4)", mockChecks(
	"explain: the panel opens under its row (the row's next sibling) with verdict, cause, evidence, memory, last time, follow-up box, rating buttons, lesson and propose",
	"explain: markup and a markdown link in the cause and the evidence render as literal text (no element made, no script ran)",
	"explain: a memory ref the model was not given is struck through and counted",
	"explain: a pre-explained answer says so with its time (24-hour)",
	"explain: last time lists the earlier answers (date, verdict, cause, rating and the owner's note as text)",
	"explain: the earlier follow-up and its answer are shown as text",
	"explain: 'make it a lesson' shows the broker's 409 reason in fixed words",
	"explain: 'propose next step' pre-fills the composer (through hooks.askAbout) with the key and conversation only (never the model's words) and sends nothing",
	"explain: rating 'wrong' with a note is sent (rate {rating, note}) and the button shows pressed",
	"explain: the open panel, its answer and the follow-up draft survive a repaint of the Watch tab",
	"explain: a follow-up question is sent to the item's route (ask {text}) and shows as waiting",
	"explain: the follow-up's answer arrives by polling (every 3 s while one waits)",
	"explain: the panel links to the item's own explain-… conversation (opened in the chat column)",
	"I4: an explain-… conversation opens with the composer disabled and the read-only line as its placeholder",
	"I4: 'propose next step' while a read-only conversation is open moves to ops and pre-fills an enabled composer (its scope as one context chip, Atlas Task 11)",
	"explain: close removes the panel"), async ({ con, check, checkPoll }) => {
	const { ev, ctxChips } = con;
	const exPanel = exPanelOf(ev);
	await watch(con);
	await ev(`${exRow("sbx-alpha-03 probed")}.querySelector(".ex-tag").click(), true`);
	await checkPoll("explain: the panel opens under its row (the row's next sibling) with verdict, cause, evidence, memory, last time, follow-up box, rating buttons, lesson and propose",
		async () => (await ev(`${exRow("sbx-alpha-03 probed")}.nextElementSibling?.id`)) === "ex-panel" && (await exPanel(".ex-verdict")) === "ACT" && /^probably a port scanner/.test(await exPanel(".ex-cause-text") ?? "")
			&& (await ev(`document.querySelectorAll("#ex-panel .ex-evidence li.ex-ev").length`)) === 4 && (await ev(`[...document.querySelectorAll("#ex-panel .ex-memory .mem-cite")].map((b) => b.textContent).join()`)) === "m3"
			&& (await ev(`document.querySelectorAll("#ex-panel .ex-last li").length`)) === 2 && !!(await ev(`document.querySelector("#ex-panel input#ex-ask-text") ? "y" : null`))
			&& (await ev(`[...document.querySelectorAll("#ex-panel .ex-rate button")].map((b) => b.dataset.rating).join()`)) === "right,wrong" && (await ev(`!!document.querySelector("#ex-lesson") && !!document.querySelector("#ex-propose")`)) === true, true,
		{ detail: () => ev(`document.querySelector("#ex-panel")?.textContent.slice(0, 400) ?? "no panel"`) });
	check("explain: markup and a markdown link in the cause and the evidence render as literal text (no element made, no script ran)",
		(await ev(`document.querySelectorAll("#ex-panel img, #ex-panel a, #ex-panel b, #ex-panel i").length`)) === 0 && (await exPanel(".ex-cause-text")).includes("<img src=x onerror=alert(1)> see [the guide](http://example.invalid/x)")
		&& (await ev(`document.querySelector("#ex-panel .ex-evidence").textContent.includes('[click](http://example.invalid/y)')`)) === true && (await ev(`window.__xss === undefined`)) === true && con.dialogs.length === 0);
	check("explain: a memory ref the model was not given is struck through and counted",
		(await ev(`(() => { const li = [...document.querySelectorAll("#ex-panel li.ex-ev")].find((l) => l.querySelector(".ex-ref")?.textContent === "memory m9"); return !!li && li.classList.contains("ex-struck") && /line-through/.test(getComputedStyle(li.querySelector(".ex-claim")).textDecorationLine); })()`)) === true
		&& (await exPanel(".ex-struck-count")) === "1 memory citation struck: the model was not given it");
	check("explain: a pre-explained answer says so with its time (24-hour)", /^explained before you asked, \d\d:\d\d$/.test(await exPanel(".ex-pre") ?? ""), await exPanel(".ex-pre"));
	check("explain: last time lists the earlier answers (date, verdict, cause, rating and the owner's note as text)",
		/^\d{4}\.\d\d\.\d\d \d\d:\d\d · ACT · probably the same scanner test · rated right$/.test(await ev(`document.querySelector("#ex-panel .ex-last li").textContent`))
		&& (await ev(`document.querySelectorAll("#ex-panel .ex-last li")[1].textContent`)).endsWith("rated wrong: it was not planned <i>at all</i>"), await ev(`document.querySelector("#ex-panel .ex-last")?.textContent`));
	check("explain: the earlier follow-up and its answer are shown as text", /was anything on the backend reached\?/.test(await exPanel(".ex-asks")) && (await exPanel(".ex-asks")).includes("<b>then</b>"));
	await ev(`document.querySelector("#ex-lesson").click(), true`);
	await checkPoll("explain: 'make it a lesson' shows the broker's 409 reason in fixed words", () => exPanel(".ex-out"), "a draft for this alert is already open (fingerprint_open)", { detail: () => exPanel(".ex-out") });
	const sentBefore = await ev(`document.querySelectorAll("#transcript .msg").length`);
	await ev(`document.querySelector("#ex-propose").click(), true`);
	await expect.poll(() => ev(`document.querySelector("#prompt").value`)).toMatch(/^Propose the next step/);
	await con.wait(300); // measures: "sends nothing": the runner's 300 ms in which a send would have added a message
	check("explain: 'propose next step' pre-fills the composer (through hooks.askAbout) with the key and conversation only (never the model's words) and sends nothing",
		/^Propose the next step that the explanation feed:[0-9a-f]{12} \(conversation explain-0a1b2c3d4e\) suggests\./.test(await ev(`document.querySelector("#prompt").value`)) && !(await ev(`document.querySelector("#prompt").value`)).includes("Release sbx-alpha-03") && (await ev(`document.querySelectorAll("#transcript .msg").length`)) === sentBefore,
		await ev(`document.querySelector("#prompt").value`));
	await con.clearComposer(); // (Atlas Task 11: the field, the chips and the stored drafts)
	await ev(`(() => { const n = document.querySelector("#ex-panel .ex-note"); n.value = "it was a drill"; return true; })()`);
	await ev(`document.querySelector('#ex-panel .ex-rate button[data-rating="wrong"]').click(), true`);
	// An EXACT request list (one rate, no second): settle (the button pressed), then the runner's 600 ms in which a second rate would be sent; one read.
	await expect.poll(() => ev(`document.querySelector('#ex-panel .ex-rate button[data-rating="wrong"]').getAttribute("aria-pressed")`)).toBe("true");
	await con.wait(600);
	check("explain: rating 'wrong' with a note is sent (rate {rating, note}) and the button shows pressed",
		(await ev(`JSON.stringify(window.__mock.explainLog.filter((x) => x.path.endsWith("/rate")).map((x) => x.body))`)) === JSON.stringify([{ rating: "wrong", note: "it was a drill" }])
		&& (await ev(`document.querySelector('#ex-panel .ex-rate button[data-rating="wrong"]').getAttribute("aria-pressed")`)) === "true");
	await ev(`(document.querySelector("#ex-ask-text").focus(), true)`); await con.insertText("draft kept over a repaint");
	await ev(`document.querySelector('.tabs [data-tab="backups"]').click(), true`);
	await expect.poll(() => ev(`document.body.dataset.tab`)).toBe("backups");
	await ev(`document.querySelector('.tabs [data-tab="watch"]').click(), true`);
	await expect.poll(() => ev(`document.body.dataset.tab`)).toBe("watch");
	await con.wait(1200); // a "survive" check: the runner's 1.2 s for the Watch tab's repaint to land, then one read
	check("explain: the open panel, its answer and the follow-up draft survive a repaint of the Watch tab",
		(await ev(`${exRow("sbx-alpha-03 probed")}.nextElementSibling?.id`)) === "ex-panel" && (await ev(`document.querySelector("#ex-ask-text")?.value`)) === "draft kept over a repaint" && (await exPanel(".ex-verdict")) === "ACT");
	await ev(`document.querySelector("#ex-ask").click(), true`);
	await con.wait(400); // measures: an EXACT request list (one ask): the runner's 400 ms, inside the 3 s before the answer replaces "waiting"
	check("explain: a follow-up question is sent to the item's route (ask {text}) and shows as waiting", (await ev(`JSON.stringify(window.__mock.explainLog.filter((x) => x.path.endsWith("/ask")).map((x) => x.body))`)) === JSON.stringify([{ text: "draft kept over a repaint" }])
		&& /waiting for an answer/.test(await exPanel(".ex-asks")) && (await ev(`document.querySelector("#ex-ask-text").value`)) === "");
	// (the runner's own bounded loop, 5 s, is the poll's timeout)
	await checkPoll("explain: the follow-up's answer arrives by polling (every 3 s while one waits)", async () => /the agent would answer here/.test(await exPanel(".ex-asks") ?? ""), true,
		{ timeout: 5000, detail: async () => `${await exPanel(".ex-asks")} | connected ${await ev(`!!document.querySelector("#ex-panel")?.isConnected`)}` });
	await ev(`document.querySelector("#ex-conv").click(), true`);
	await checkPoll("explain: the panel links to the item's own explain-… conversation (opened in the chat column)", async () => (await ev(`document.querySelector("#conv-title")?.textContent`)) === "explain-0a1b2c3d4e" && (await ev(`document.querySelectorAll("#ex-panel").length`)) === 1, true);
	// I4 (final fix wave): explain-* conversations are read-only like incident-*: the composer is disabled with its own line.
	await checkPoll("I4: an explain-… conversation opens with the composer disabled and the read-only line as its placeholder",
		async () => (await ev(`document.querySelector("#prompt").disabled && document.querySelector("#send").disabled`)) === true && /explain-\* conversations are read-only/.test(await ev(`document.querySelector("#prompt").placeholder`)), true);
	const hadPropose = await ev(`!!document.querySelector("#ex-propose")`);
	if (hadPropose) await ev(`document.querySelector("#prompt").value = "", document.querySelector("#ex-propose").click(), true`);
	await checkPoll("I4: 'propose next step' while a read-only conversation is open moves to ops and pre-fills an enabled composer (its scope as one context chip, Atlas Task 11)",
		async () => hadPropose === true && (await ev(`document.querySelector("#conv-title")?.textContent`)) === "ops" && (await ev(`document.querySelector("#prompt").disabled`)) === false && /^Propose the next step/.test(await ev(`document.querySelector("#prompt").value`)) && (await ctxChips()).length === 1, true,
		{ detail: async () => JSON.stringify({ hadPropose, title: await ev(`document.querySelector("#conv-title")?.textContent`), dis: await ev(`document.querySelector("#prompt").disabled`), val: await ev(`document.querySelector("#prompt").value`), chips: await ctxChips() }) });
	await con.clearComposer(); // (Atlas Task 11: the field, the chips and the stored drafts)
	await ev(`document.querySelector('#conversations [data-conv="ops"], .conv[data-conv="ops"]')?.click(), true`);
	await expect.poll(() => ev(`document.querySelector("#conv-title")?.textContent`)).toBe("ops");
	await ev(`document.querySelector("#ex-close").click(), true`);
	await checkPoll("explain: close removes the panel", () => ev(`document.querySelectorAll("#ex-panel").length`), 0);
});

test("explain: the fast-rise line, a stale answer and 'explain again'", mockChecks("explain: the fast-rise feed line opens the answer kept under its rise: key (the key Status returned)",
	"explain: a stale answer says 'may be out of date' with its reason and offers 'explain again'; no lesson (not an alert) and no propose (not act)",
	"explain: 'explain again' sends again: true and shows the working state", "explain: the re-run's answer replaces the stale one by polling"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	const exPanel = exPanelOf(ev);
	await watch(con);
	// The fast-rise line opens the answer kept under the rise: key (Status.key), and the stale hardware watch line says why.
	await ev(`${exRow("hardware watch trend:ctrl")}.querySelector(".ex-tag").click(), true`);
	await checkPoll("explain: the fast-rise feed line opens the answer kept under its rise: key (the key Status returned)", async () => /^rise:\d+:trend:ctrl$/.test(await ev(`document.querySelector("#ex-panel")?.dataset.key ?? ""`)) && (await exPanel(".ex-verdict")) === "NOTHING", true);
	await ev(`${exRow("hardware watch ctrl.slot")}.querySelector(".ex-tag").click(), true`);
	await checkPoll("explain: a stale answer says 'may be out of date' with its reason and offers 'explain again'; no lesson (not an alert) and no propose (not act)",
		async () => (await exPanel(".ex-stale-text")) === "may be out of date: a memory entry it cited (m2) has since been superseded" && (await ev(`!!document.querySelector("#ex-again")`)) === true
			&& (await ev(`document.querySelectorAll("#ex-lesson, #ex-propose").length`)) === 0 && (await ev(`document.querySelectorAll("#ex-panel").length`)) === 1, true);
	await ev(`document.querySelector("#ex-again").click(), true`);
	await checkPoll("explain: 'explain again' sends again: true and shows the working state", async () => (await ev(`window.__mock.explainLog.some((x) => x.path === "/api/explain" && x.body.again === true)`)) === true && /^working \(\d+ min\)$/.test(await exPanel(".ex-state") ?? ""), true,
		{ intervals: [50], detail: () => exPanel(".ex-state") });
	// (the runner's own bounded loop, 6 s, is the poll's timeout)
	await checkPoll("explain: the re-run's answer replaces the stale one by polling", async () => (await ev(`!document.querySelector("#ex-panel .ex-stale-text") && !document.querySelector("#ex-panel .ex-state")`)) === true && (await exPanel(".ex-verdict")) === "WATCH", true, { timeout: 6000 });
});

test("explain: an unanswered alert is queued, then answered", mockChecks("explain: a click on [?] queues it and the panel shows 'queued (2 ahead)'", "explain: the panel shows the answer once the route answers it (polled every 3 s)"), async ({ con, checkPoll }) => {
	const { ev } = con;
	const exPanel = exPanelOf(ev);
	await watch(con);
	// The waiting states: an alert with no answer is queued (2 ahead), then answered once the fixture route changes.
	await ev(`${exRow("backup job nightly-vms")}.querySelector(".ex-q").click(), true`);
	await checkPoll("explain: a click on [?] queues it and the panel shows 'queued (2 ahead)'", () => exPanel(".ex-state"), "queued (2 ahead)", { detail: () => exPanel(".ex-state") });
	const nightlyKey = await ev(`document.querySelector("#ex-panel").dataset.key`);
	await ev(`window.__mock.explainReady(${JSON.stringify(nightlyKey)})`);
	// (the runner's own bounded loop, 6 s, is the poll's timeout)
	await checkPoll("explain: the panel shows the answer once the route answers it (polled every 3 s)", async () => (await exPanel(".ex-verdict")) === "WATCH" && /^probably the backup target/.test(await exPanel(".ex-cause-text") ?? "") && (await ev(`!document.querySelector("#ex-panel .ex-state")`)) === true, true, { timeout: 6000 });
	await ev(`document.querySelector("#ex-close").click(), true`);
});

test("explain chart: bands, the rise marker, their [?], highlights, the X key, a VM's chart", mockChecks(
	"explain chart: one band per unusual run (up and down told apart by class and colour) and a trend marker; each band and rise has its [?]",
	"explain chart: the [?] keys are unusual:<series>:<direction>:<since> and rise:<at>:trend:ctrl",
	"explain chart: a judged series the detector could not score says 'not enough history'",
	"explain chart: the hardware sparklines draw the bands too (no controls there)",
	"explain chart: the band's [?] opens its panel under the chart, with the stretch's stale reason and 'explain again'",
	"explain chart: the answer's evidence is highlighted on the chart (its series bold, the others dimmed, the cited marker, a dot per reading)",
	"explain chart: hovering an evidence line adds the highlight class to its ref (the line's ref, and on the chart only that series)",
	"explain chart: closing the panel clears the highlights",
	"explain chart: clicking a band selects it and shows the [X] EXPLAIN hint",
	"explain chart: key X opens the selected band's explanation",
	"explain chart: the rise's [?] opens the same answer as its feed line (NOTHING)",
	"explain chart: a VM's chart has no bands, no [?] and no stale panel"), async ({ con, check, checkPoll }) => {
	const { ev, key } = con;
	const exPanel = exPanelOf(ev);
	const hlDetail = () => ev(`JSON.stringify({ lines: [...document.querySelectorAll('#hw-trends path.ch-line')].map((p) => p.dataset.series + ":" + p.getAttribute("class")), mk: [...document.querySelectorAll("#hw-trends .ch-marker.mk-trend")].map((m) => m.getAttribute("class")), dots: document.querySelectorAll("#hw-trends .ch-hl-dot").length, refs: [...document.querySelectorAll("#ex-panel .ex-ref")].map((r) => r.className + "=" + r.textContent), key: document.querySelector("#ex-panel")?.dataset.key ?? null, now: new Date().toTimeString().slice(0, 8), range: document.querySelector("#hw-trends .window-bar")?.textContent ?? null })`);
	// The Trends chart: bands, the rise marker, their [?], "not enough history", highlights and the X key.
	await con.go("#theme=dark&tab=host");
	await checkPoll("explain chart: one band per unusual run (up and down told apart by class and colour) and a trend marker; each band and rise has its [?]",
		async () => (await ev(`document.querySelectorAll("#hw-trends rect.ch-band").length`)) === 2 && (await ev(`document.querySelectorAll("#hw-trends rect.ch-band.up").length`)) === 1 && (await ev(`document.querySelectorAll("#hw-trends rect.ch-band.down").length`)) === 1
			&& (await ev(`getComputedStyle(document.querySelector("#hw-trends rect.ch-band.up")).fill !== getComputedStyle(document.querySelector("#hw-trends rect.ch-band.down")).fill`)) === true
			&& (await ev(`document.querySelectorAll("#hw-trends .ch-marker.mk-trend").length`)) === 1 && (await ev(`document.querySelectorAll("#hw-trends .ch-ex").length`)) === 3
			&& (await ev(`[...document.querySelectorAll("#hw-trends .ch-ex")].every((e) => e.querySelector(".ch-ex-text")?.textContent === "[?]" && e.getAttribute("role") === "button" && e.getAttribute("tabindex") === "0")`)) === true, true,
		{ detail: () => ev(`[...document.querySelectorAll("#hw-trends .ch-ex")].map((e) => e.dataset.key).join()`) });
	check("explain chart: the [?] keys are unusual:<series>:<direction>:<since> and rise:<at>:trend:ctrl", (await ev(`[...document.querySelectorAll("#hw-trends .ch-ex")].map((e) => e.dataset.key)`)).map((k) => k.replace(/\d{6,}/g, "N")).sort().join() === "rise:N:trend:ctrl,unusual:hw.ctrl.slot:up:N,unusual:hw.inlet:down:N");
	await checkPoll("explain chart: a judged series the detector could not score says 'not enough history'", () => ev(`document.querySelector("#hw-trends .trend-unusual")?.textContent ?? ""`), "Controller: not enough history to judge unusual stretches");
	await checkPoll("explain chart: the hardware sparklines draw the bands too (no controls there)", async () => (await ev(`document.querySelectorAll("#hw .hw-spark rect.spark-band").length`)) >= 2 && (await ev(`document.querySelectorAll("#hw .hw-spark .ch-ex").length`)) === 0, true);
	await ev(`document.querySelector('#hw-trends .ch-ex[data-key^="unusual:hw.ctrl.slot"]').dispatchEvent(new MouseEvent("click", { bubbles: true })), true`);
	await checkPoll("explain chart: the band's [?] opens its panel under the chart, with the stretch's stale reason and 'explain again'",
		async () => (await ev(`document.querySelector("#hw-trends .trend-card").nextElementSibling?.id`)) === "ex-panel" && (await exPanel(".ex-stale-text")) === "the stretch has grown since: explain again" && (await ev(`!!document.querySelector("#ex-again")`)) === true, true);
	await checkPoll("explain chart: the answer's evidence is highlighted on the chart (its series bold, the others dimmed, the cited marker, a dot per reading)",
		() => ev(`(() => { const p = (s) => document.querySelector('#hw-trends path.ch-line[data-series="' + s + '"]').classList; return p("hw.ctrl.slot").contains("is-hl") && p("hw.inlet").contains("is-hl") && p("hw.ctrl").contains("is-dim") && document.querySelector("#hw-trends .ch-marker.mk-trend").classList.contains("is-hl") && document.querySelectorAll("#hw-trends .ch-hl-dot").length === 2; })()`), true, { detail: hlDetail });
	await ev(`(() => { const li = [...document.querySelectorAll("#ex-panel li.ex-ev")].find((l) => /^hw\.inlet@/.test(l.querySelector(".ex-ref").textContent)); li.dispatchEvent(new MouseEvent("mouseenter")); return true; })()`);
	await checkPoll("explain chart: hovering an evidence line adds the highlight class to its ref (the line's ref, and on the chart only that series)",
		() => ev(`(() => { const li = [...document.querySelectorAll("#ex-panel li.ex-ev")].find((l) => /^hw\.inlet@/.test(l.querySelector(".ex-ref").textContent)); const p = (s) => document.querySelector('#hw-trends path.ch-line[data-series="' + s + '"]').classList; return li.querySelector(".ex-ref").classList.contains("is-hl") && p("hw.inlet").contains("is-hl") && !p("hw.ctrl.slot").contains("is-hl") && document.querySelectorAll("#hw-trends .ch-hl-dot").length === 1; })()`), true, { detail: hlDetail });
	await ev(`[...document.querySelectorAll("#ex-panel li.ex-ev")].forEach((l) => l.dispatchEvent(new MouseEvent("mouseleave"))), true`);
	await ev(`document.querySelector("#ex-close").click(), true`);
	await checkPoll("explain chart: closing the panel clears the highlights", () => ev(`document.querySelectorAll("#hw-trends .is-hl, #hw-trends .is-dim, #hw-trends .ch-hl-dot").length`), 0);
	await ev(`document.querySelector("#hw-trends rect.ch-band.down").dispatchEvent(new MouseEvent("click", { bubbles: true })), true`);
	await checkPoll("explain chart: clicking a band selects it and shows the [X] EXPLAIN hint", async () => (await ev(`document.querySelector("#hw-trends rect.ch-band.down").classList.contains("is-sel")`)) === true && /^\[X\] EXPLAIN/.test(await ev(`document.querySelector("#hw-trends .ex-xhint")?.textContent ?? ""`)), true);
	await ev(`document.activeElement?.blur(), true`);
	await key("x");
	await checkPoll("explain chart: key X opens the selected band's explanation", async () => /^unusual:hw\.inlet:down:\d+$/.test(await ev(`document.querySelector("#ex-panel")?.dataset.key ?? ""`)) && (await exPanel(".ex-state")) === "queued (2 ahead)", true,
		{ detail: () => ev(`document.querySelector("#ex-panel")?.dataset.key ?? "none"`) });
	await ev(`document.querySelector("#ex-close").click(), true`);
	await expect.poll(() => ev(`document.querySelectorAll("#ex-panel").length`)).toBe(0);
	await ev(`document.querySelector('#hw-trends .ch-ex[data-key^="rise:"]').dispatchEvent(new MouseEvent("click", { bubbles: true })), true`);
	await checkPoll("explain chart: the rise's [?] opens the same answer as its feed line (NOTHING)", async () => /^rise:/.test(await ev(`document.querySelector("#ex-panel")?.dataset.key ?? ""`)) && (await exPanel(".ex-verdict")) === "NOTHING", true);
	await ev(`(() => { const s = document.querySelector("#hw-trends .trend-pick"); s.value = s.options[1].value; s.dispatchEvent(new Event("change")); return true; })()`);
	// A "has none" check: settle (the VM's lines drawn), then the runner's 900 ms in which a late band, [?] or panel would come back; one read.
	await expect.poll(() => ev(`[...document.querySelectorAll("#hw-trends path.ch-line")].every((p) => /^vm\./.test(p.dataset.series)) && document.querySelectorAll("#hw-trends path.ch-line").length > 0`)).toBe(true);
	await con.wait(900);
	check("explain chart: a VM's chart has no bands, no [?] and no stale panel", (await ev(`document.querySelectorAll("#hw-trends rect.ch-band, #hw-trends .ch-ex, #ex-panel").length`)) === 0);
});

// Pictures for a task report when UI_SHOT_DIR is set (no checks: the runner took them after the chart block).
test("explain: pictures for the task report (UI_SHOT_DIR only)", async ({ con, page }) => {
	test.skip(!process.env.UI_SHOT_DIR, "UI_SHOT_DIR not set");
	const { ev } = con;
	mkdirSync(process.env.UI_SHOT_DIR, { recursive: true });
	for (const theme of ["dark", "light"]) {
		await con.go(`#theme=${theme}&tab=host`);
		await expect.poll(() => ev(`!!document.querySelector('#hw-trends .ch-ex[data-key^="unusual:hw.ctrl.slot"]')`)).toBe(true);
		await ev(`document.querySelector('#hw-trends .ch-ex[data-key^="unusual:hw.ctrl.slot"]').dispatchEvent(new MouseEvent("click", { bubbles: true })), true`);
		await con.wait(900); // (a picture: the panel and highlights must have landed)
		await ev(`(document.querySelector("#hw-trends").scrollIntoView({ block: "start" }), true)`);
		await page.locator("#hw-trends").screenshot({ path: join(process.env.UI_SHOT_DIR, `explain-trends-${theme}.png`) });
		await watch(con, theme);
		await ev(`${exRow("sbx-alpha-03 probed")}.querySelector(".ex-tag").click(), true`);
		await con.wait(900);
		await ev(`(document.querySelector("#ex-panel").scrollIntoView({ block: "start" }), true)`);
		await page.screenshot({ path: join(process.env.UI_SHOT_DIR, `explain-panel-${theme}.png`) });
	}
});
