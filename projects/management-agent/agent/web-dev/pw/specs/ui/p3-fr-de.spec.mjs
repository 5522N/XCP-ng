// p3-fr-de.spec.mjs: ui-test.mjs 3926-4239, the Atlas final review's groups D (D1-D7: transcript, accessibility, themes) and E
// (E1, E3, E4). One test per old t3section. Viewport changes (Emulation.setDeviceMetricsOverride) are page.setViewportSize; the
// time zone override goes through a CDP session (p.cdp), as the runner sent it. Settle waits before a read whose state arrives by
// itself became p.until polls on that state; kept, each commented: waits that MEASURE (refreshes with nothing changed, pauses in
// typing, a compaction's four paints, header events counted over a window, a stream replay that must restart nothing), and the
// runner's short settles between two actions where no single state marks the end of the first.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";

test("final review D1: the transcript never scrolls sideways (rich and charts fixtures, default 480 px dock at 1440)", mockChecks(
	"final review D1: rich and charts fixtures: the transcript stays inside the dock, its scrollWidth <= clientWidth, and no entry, body, tool card, code or chart block past its right edge"), async ({ con, context, page, check }) => {
	// The default agent dock (480 px) at a 1440-wide window: every entry stays inside the transcript;
	// long code lines scroll inside their own code body, long tool summaries are cut inside their own card.
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const res = [];
	for (const conv of ["rich", "charts"]) {
		await page.setViewportSize({ width: 1440, height: 900 });
		await p.loaded();
		await ev(`(localStorage.removeItem("vmh-dock-w-agent"), localStorage.removeItem("vmh-dock-mode"), true)`);
		await con.go(`#theme=atlas&tab=fleet&dock=agent&conv=${conv}`);
		await p.until(() => ev(`document.querySelectorAll("#transcript [data-id]").length`), (n) => n > 0); // (part of the runner's 3000 ms: the entries are drawn)
		// (the runner's own 400 ms inside the expression: the opened details lay out)
		await ev(`(async () => { for (const d of document.querySelectorAll("#transcript details")) d.open = true; await new Promise((r) => setTimeout(r, 400)); return true; })()`);
		const m = await ev(`(() => { const t = document.querySelector("#transcript"); const d = document.querySelector("#dock").getBoundingClientRect(); const tr = { right: Math.min(d.right, t.getBoundingClientRect().right) }; const tR = Math.round(t.getBoundingClientRect().right - d.right);
			const over = [...t.querySelectorAll(".msg, .msg .body, .calls, details.call, .rt-code, .chartblock")]
				.filter((e) => e.getBoundingClientRect().right > tr.right + 1).map((e) => e.className + ":" + Math.round(e.getBoundingClientRect().right - tr.right));
			return JSON.stringify({ tR, dock: Math.round(document.querySelector("#dock").getBoundingClientRect().width), sw: t.scrollWidth, cw: t.clientWidth, over: over.slice(0, 6), n: over.length }); })()`);
		res.push([conv, JSON.parse(m)]);
	}
	check("final review D1: rich and charts fixtures: the transcript stays inside the dock, its scrollWidth <= clientWidth, and no entry, body, tool card, code or chart block past its right edge",
		res.every(([, m]) => m.tR <= 0 && m.sw <= m.cw + 1 && m.n === 0), JSON.stringify(res));
});

test("final review D2: live regions are written only when their text changes", mockChecks(
	"final review D2: the header row is not a live region and the tray's currency line (a clock time) is not a status",
	"final review D2 (TRI-8): two full refreshes with nothing changed write no text into the header row or the review strip, and focus on the strip's button stays",
	"final review D2: 'draft not saved' across three pauses in typing is never rewritten (the line shown, no text mutation)",
	"final review D2: four paints of one compaction write #act-state once"), async ({ con, context, check }) => {
	// A MutationObserver counts text and child changes (an inserted or rewritten text is what a screen reader announces) in each
	// live region while nothing changes: two full refreshes (a bare visibilitychange re-reads everything), a 'draft not saved'
	// state across several pauses in typing, and four paints of one compaction.
	const { ev, wait } = con, h = uiHelpers(con, { context });
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	// MEASURES "nothing changed": the runner's 3 s after the load is kept on top of the ready rule (measured: without it the header
	// row is still rewritten up to 4 times in the counted window: chips that settle after the first read)
	await wait(3000);
	const attrs = await ev(`JSON.stringify({ tags: document.querySelector("#status-tags").getAttribute("aria-live"), cur: document.querySelector("#reviews-tray .reviews-currency").getAttribute("role") })`);
	check("final review D2: the header row is not a live region and the tray's currency line (a clock time) is not a status", attrs === JSON.stringify({ tags: null, cur: null }), attrs);
	await ev(`(() => { window.__d2 = {}; for (const sel of ["#status-tags", "#review-strip", "#act-state", "#send-line", "#draft-line"]) { const el = document.querySelector(sel); window.__d2[sel] = 0;
		new MutationObserver((ms) => { window.__d2[sel] += ms.filter((m) => m.type !== "attributes").length; }).observe(el, { childList: true, characterData: true, subtree: true }); } return true; })()`);
	await ev(`(document.querySelector("#review-strip .rs-open, #review-strip button")?.focus(), true)`);
	const f0 = await ev(`document.activeElement?.closest("#review-strip") ? document.activeElement.className : "none"`);
	// MEASURES: two full refreshes (3 s each, as the runner) with nothing changed
	for (let i = 0; i < 2; i++) { await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(3000); }
	const f1 = await ev(`document.activeElement?.closest("#review-strip") ? document.activeElement.className : "none"`);
	const polls = JSON.parse(await ev(`JSON.stringify(window.__d2)`));
	check("final review D2 (TRI-8): two full refreshes with nothing changed write no text into the header row or the review strip, and focus on the strip's button stays",
		polls["#status-tags"] === 0 && polls["#review-strip"] === 0 && f0 !== "none" && f1 === f0, JSON.stringify({ polls, f0, f1 }));
	try {
		await ev(`window.__mock.storageFail(true)`);
		for (const w of ["one", " two", " three"]) { await h.t11type(w); await wait(900); } // MEASURES: three pauses in typing (900 ms each)
		const dl = JSON.parse(await ev(`JSON.stringify({ n: window.__d2["#draft-line"], s: window.__d2["#send-line"], shown: !document.querySelector("#draft-line").hidden })`));
		check("final review D2: 'draft not saved' across three pauses in typing is never rewritten (the line shown, no text mutation)", dl.shown && dl.n === 0 && dl.s === 0, JSON.stringify(dl));
	} finally { await ev(`window.__mock.storageFail(false)`); await con.clearComposer(); }
	// MEASURES: all four paints (0-750 ms) have happened before the writes are counted (the runner's 1.5 s)
	await ev(`window.__mock.streamRun("ops", [0, 250, 500, 750].map((at, i) => ({ at, busy: true, compacting: "threshold, blocking", partial: "part " + i })))`); await wait(1500);
	const ac = JSON.parse(await ev(`JSON.stringify({ n: window.__d2["#act-state"], t: document.querySelector("#act-state").textContent })`));
	check("final review D2: four paints of one compaction write #act-state once", ac.n === 1 && /compacting the conversation/.test(ac.t), JSON.stringify(ac));
});

// ---- D3: a visible focus ring in Intersect light (A11Y-3, A11Y-11), verbatim from ui-test.mjs 3975-3986
// Each control is focused from the keyboard (a Tab press first, so :focus-visible applies to a programmatic focus); its computed
// outline colour is compared with the background behind it (the first opaque ancestor background, WCAG 2 relative luminance).
const D3_FN = `const px = (c) => { const p = document.createElement("canvas").getContext("2d"); p.clearRect(0, 0, 1, 1); p.fillStyle = "#000"; p.fillStyle = c; p.fillRect(0, 0, 1, 1); const d = [...p.getImageData(0, 0, 1, 1).data]; return [...d.slice(0, 3), d[3] / 255]; };
	const D3_BG = (e) => { const layers = []; for (; e; e = e.parentElement) { const c = px(getComputedStyle(e).backgroundColor); if (c[3] > 0) layers.push(c); if (c[3] === 1) break; }
		let out = [255, 255, 255]; for (const c of layers.reverse()) out = out.map((v, i) => c[i] * c[3] + v * (1 - c[3])); return out; };
	const L = (c) => { const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
	const ratio = (f, b) => { const x = L(f), y = L(b); return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100; };`;
const D3_RING = `(sel) => { ${D3_FN} const el = document.querySelector(sel); if (!el) return { sel, missing: true }; if (el.tabIndex < 0 && !el.hasAttribute("tabindex")) el.tabIndex = -1; el.focus();
	const cs = getComputedStyle(el);
	const bg = D3_BG(el.parentElement), fg = px(cs.outlineColor);
	return { sel, fv: el.matches(":focus-visible"), style: cs.outlineStyle, ratio: ratio(fg, bg) }; }`;

test("final review D3: focus rings of 3:1 or more in Intersect light, and the context chip's ×", mockChecks(
	"final review D3 (A11Y-3): in Intersect light the field, a header chip pair, the context chip's ×, a tray plan and the palette field each show a solid focus ring of 3:1 or more",
	"final review D3 (A11Y-11): the context chip's × is 4.5:1 or more on its chip in light"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const out = [];
	await con.go("#theme=light&tab=fleet&dock=agent&conv=ops");
	await p.key("Tab"); out.push(await ev(`(${D3_RING})("#prompt")`), await ev(`(${D3_RING})(".chip-pair")`));
	await ev(`(document.querySelector('tr.vrow[data-vm="web-03"] input').click(), [...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent)).click(), true)`);
	await p.until(() => ev(`!!document.querySelector("#composer-ctx .ctx-x")`), (v) => v === true); // (the runner's 300 ms: the chip is drawn)
	await p.key("Tab"); out.push(await ev(`(${D3_RING})("#composer-ctx .ctx-x")`));
	const x = await ev(`(() => { ${D3_FN} const b = document.querySelector("#composer-ctx .ctx-x"); return { color: getComputedStyle(b).color, ratio: ratio(px(getComputedStyle(b).color), D3_BG(b)) }; })()`);
	await ev(`(document.querySelector("#composer-ctx .ctx-x").click(), true)`);
	await p.until(() => ev(`!!document.querySelector("#composer-ctx .ctx-x")`), (v) => v === false); // (the runner's 200 ms)
	await ev(`(document.querySelector("#reviews-btn").click(), true)`);
	await p.until(() => ev(`!!document.querySelector("#reviews-tray .plan") && document.querySelector("#reviews-tray").hidden === false`), (v) => v === true); // (the runner's 500 ms)
	await p.key("Tab"); out.push(await ev(`(${D3_RING})("#reviews-tray .plan")`));
	await p.key("Escape");
	await p.until(() => ev(`document.querySelector("#reviews-tray").hidden`), (v) => v === true); // (the runner's 200 ms)
	await ev(`(document.querySelector("#palette-btn").click(), true)`);
	await p.until(() => ev(`!!document.querySelector(".palette-q") && document.querySelector("#palette")?.hidden === false`), (v) => v === true); // (the runner's 400 ms)
	await p.key("Tab"); out.push(await ev(`(${D3_RING})(".palette-q")`));
	await p.key("Escape");
	check("final review D3 (A11Y-3): in Intersect light the field, a header chip pair, the context chip's ×, a tray plan and the palette field each show a solid focus ring of 3:1 or more",
		out.every((o) => !o.missing && o.style !== "none" && o.ratio >= 3), JSON.stringify(out));
	check("final review D3 (A11Y-11): the context chip's × is 4.5:1 or more on its chip in light", x.ratio >= 4.5, JSON.stringify(x));
});

test("final review D4: bodies drawn before the first fleet read gain their find buttons and the reader keeps their place", mockChecks(
	"final review D4: entries drawn before the first fleet read gain their find buttons once the fleet lands",
	"final review D4: a reader scrolled up keeps the same first visible entry at the same offset across that redraw"), async ({ con, context, check }) => {
	// fleetdelay holds the fleet's first read, so long-run's backlog is drawn with no names known; the reader scrolls up into it;
	// then the fleet lands: the early bodies gain "find <name>" buttons and the same entry stays first on show at the same offset.
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	// (no ready wait: the ready rule would wait for the held fleet read, past the state under test; the runner's 1800 ms became a
	// poll on the early bodies being drawn)
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=long-run&fleetdelay=5000", { ready: false });
	await p.until(() => ev(`document.querySelectorAll("#transcript .body[data-rich-early]").length`), (n) => n > 0);
	const FV = `(() => { const T = document.querySelector("#transcript"); const top = T.scrollTop; const n = [...T.querySelectorAll(":scope > [data-id]")].find((x) => x.offsetTop + x.offsetHeight > top + 1); return n ? { id: n.dataset.id, off: n.offsetTop - top } : null; })()`;
	const early = await ev(`document.querySelectorAll("#transcript .body[data-rich-early]").length`);
	const finds0 = await ev(`document.querySelectorAll("#transcript .rt-find").length`);
	await ev(`(() => { const T = document.querySelector("#transcript"); T.scrollTop = Math.round(T.scrollHeight * 0.4); T.dispatchEvent(new Event("scroll")); return true; })()`); await wait(400); // (the runner's settle after the scroll)
	const before = await ev(FV), h0 = await ev(`document.querySelector("#transcript").scrollHeight`);
	for (let t0 = Date.now(); Date.now() - t0 < 9000;) { if ((await ev(`document.querySelectorAll("#transcript .rt-find").length`)) > 0) break; await wait(200); }
	await wait(600); // MEASURES "keeps": the redraw has finished before the place is read once (the runner's 600 ms)
	const after = await ev(FV), h1 = await ev(`document.querySelector("#transcript").scrollHeight`);
	const finds1 = await ev(`document.querySelectorAll("#transcript .rt-find").length`), left = await ev(`document.querySelectorAll("#transcript .body[data-rich-early]").length`);
	const r = { early, finds0, finds1, left, before, after, grew: h1 - h0 };
	check("final review D4: entries drawn before the first fleet read gain their find buttons once the fleet lands", early > 0 && finds0 === 0 && finds1 > 0 && left === 0, JSON.stringify(r));
	check("final review D4: a reader scrolled up keeps the same first visible entry at the same offset across that redraw", before && after && after.id === before.id && Math.abs(after.off - before.off) <= 2, JSON.stringify(r));
});

// ---- D5: focus hand-offs, head room, bulk inserts, names, the palette key (A11Y-5, 7, 8, 9, 10)
const d5act = (ev) => ev(`(() => { const a = document.activeElement; return a === document.body || !a ? "body" : a.id ? "#" + a.id : a.className; })()`);

test("final review D5 (A11Y-5): focus goes to a sensible control when the focused one or its pane hides", mockChecks(
	"final review D5 (A11Y-5): the pill and the return point give the focus to the transcript, a switcher pick to the field, I to the Inspector, Z to the focus button, an accepted Retry to the field; never the body"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const act = () => d5act(ev);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	const r = {};
	// The pill: scrolled up, new entries, the pill pressed from the keyboard; it hides and the transcript takes the focus.
	await ev(`window.__mock.appendEntries("ops", 40)`); await wait(700); // (the runner's settle: the 40 entries land before the scroll)
	await ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = t.scrollHeight - t.clientHeight - 400; t.dispatchEvent(new Event("scroll")); return true; })()`); await wait(250); // (the runner's settle after the scroll)
	await ev(`window.__mock.appendEntries("ops", 3)`);
	r.pillShown = await p.read(700, () => ev(`!document.querySelector("#new-pill").hidden`), (v) => v === true); // (the runner's 700 ms)
	await ev(`(document.querySelector("#new-pill").focus(), true)`); r.pillFocus = await act();
	await ev(`(document.querySelector("#new-pill").click(), true)`);
	r.pill = await p.read(300, act, (v) => v === "#transcript"); // (the runner's 300 ms)
	await ev(`(document.querySelector("#return-point").focus(), document.querySelector("#return-point").click(), true)`);
	r.ret = await p.read(300, act, (v) => v === "#transcript"); // (the runner's 300 ms)
	// A conversation picked in the switcher: the composer's field.
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(200); // (the runner's settle: the switcher opens)
	await ev(`(() => { const b = document.querySelector('#conv-list button.conv[data-conv="rich"]'); b.focus(); b.click(); return true; })()`);
	r.pick = await p.read(900, act, (v) => v === "#prompt"); // (the runner's 900 ms)
	await p.until(() => ev(`document.querySelector("#conv-title").textContent`), (v) => v === "rich");
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(200);
	await ev(`(() => { const b = document.querySelector('#conv-list button.conv[data-conv="ops"]'); b.focus(); b.click(); return true; })()`); await wait(900); // (the runner's settle: ops is drawn again)
	// The dock switched to the Inspector (I) with the transcript focused: the focus goes into the shown pane, never the body.
	await ev(`(document.querySelector("#transcript").focus(), true)`); await p.key("i");
	r.dockI = await p.read(400, act, (v) => v === "#insp-title" || v === "#dock-insp-btn"); // (the runner's 400 ms)
	await ev(`(document.querySelector("#dock-agent-btn").click(), true)`); await wait(300); // (the runner's settle: the Agent pane shows again)
	await ev(`(document.querySelector("#transcript").focus(), true)`); await p.key("z");
	r.dockZ = await p.read(400, act, (v) => v === "#focus-toggle"); // (the runner's 400 ms)
	await p.key("z"); await wait(300); // (the runner's settle: the dock shows again)
	// Retry pressed from the keyboard and the send accepted: Check and Retry hide; the field takes the focus.
	await ev(`window.__mock.sendMode("lost-reply")`);
	await h.t11type("d5 retry"); await h.t11submit();
	// KEPT as the runner's fixed 800 ms, not a poll: a "lost-reply" send on a fresh page is settled by the stream's own lookup about
	// 300 ms after it turns unknown, so the moment Retry is pressed decides what is tested; polling for "unknown" pressed Retry in
	// the middle of that lookup and the focus fell to the body. The runner pressed it at 800 ms; so does this (reported to the lead).
	await wait(800);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-retry").focus(), document.querySelector("#send-retry").click(), true)`);
	await p.until(h.t11, (x) => x.send === "accepted"); // (the runner's 1200 ms: the Retry is accepted)
	r.retry = await p.read(1200, act, (v) => v === "#prompt"); // (the runner read it 1200 ms after the click)
	check("final review D5 (A11Y-5): the pill and the return point give the focus to the transcript, a switcher pick to the field, I to the Inspector, Z to the focus button, an accepted Retry to the field; never the body",
		r.pill === "#transcript" && r.ret === "#transcript" && r.pick === "#prompt" && (r.dockI === "#insp-title" || r.dockI === "#dock-insp-btn") && r.dockZ === "#focus-toggle" && r.retry === "#prompt", JSON.stringify(r));
	await con.clearComposer();
});

test("final review D5 (A11Y-5, A11Y-8): load earlier keeps its focus; bulk inserts are made under aria-busy", mockChecks(
	"final review D5 (A11Y-5): during an earlier read the button is aria-disabled (not disabled) and keeps the focus",
	"final review D5 (A11Y-8): the backlog, the earlier page and the re-attached view are each inserted while the log is aria-busy, cleared afterwards"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	// Every childList change of the transcript that adds more than one entry is checked for aria-busy="true" at that moment.
	await ev(`(() => { window.__d5 = { bulk: 0, busy: 0, sizes: [] }; const T = document.querySelector("#transcript");
		new MutationObserver((ms) => { for (const m of ms) { const n = [...m.addedNodes].filter((x) => x.nodeType === 1 && x.dataset?.id).length; if (n > 1) { window.__d5.bulk++; window.__d5.sizes.push(n); if (T.getAttribute("aria-busy") === "true") window.__d5.busy++; } } })
			.observe(T, { childList: true }); return true; })()`);
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(200); // (the runner's settle: the switcher opens)
	await ev(`(document.querySelector('#conv-list button.conv[data-conv="long-run"]').click(), true)`);
	// (the runner's 2500 ms: long-run's backlog of 200 is drawn and its load-earlier button offered)
	await p.until(() => ev(`(() => { const b = document.querySelector("#load-earlier"); return document.querySelector("#conv-title").textContent === "long-run" && !!b && !b.hidden && document.querySelectorAll("#transcript [data-id]").length >= 200; })()`), (v) => v === true);
	await ev(`window.__mock.entriesDelay(900)`);
	// MEASURES: read during the 900 ms delayed earlier read (the runner's 300 ms after the click)
	await ev(`(() => { const b = document.querySelector("#load-earlier"); b.scrollIntoView(); b.focus(); b.click(); return true; })()`); await wait(300);
	const during = await ev(`JSON.stringify({ dis: document.querySelector("#load-earlier").disabled, aria: document.querySelector("#load-earlier").getAttribute("aria-disabled"), focus: document.activeElement?.id })`);
	// (the runner's 1500 ms: the delayed page lands)
	await p.until(() => ev(`document.querySelector("#load-earlier").getAttribute("aria-disabled")`), (v) => v !== "true");
	await ev(`window.__mock.entriesDelay(0)`);
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(200);
	await ev(`(document.querySelector('#conv-list button.conv[data-conv="ops"]').click(), true)`);
	// (the runner's 1200 ms: a re-attached kept view, then aria-busy cleared)
	const d5 = await p.read(1200, async () => JSON.parse(await ev(`JSON.stringify(window.__d5)`)), (x) => x.bulk >= 3);
	const after = await p.read(300, () => ev(`document.querySelector("#transcript").getAttribute("aria-busy")`), (v) => v === null);
	check("final review D5 (A11Y-5): during an earlier read the button is aria-disabled (not disabled) and keeps the focus", JSON.parse(during).dis === false && JSON.parse(during).aria === "true" && JSON.parse(during).focus === "load-earlier", during);
	check("final review D5 (A11Y-8): the backlog, the earlier page and the re-attached view are each inserted while the log is aria-busy, cleared afterwards",
		d5.bulk >= 3 && d5.busy === d5.bulk && after === null, JSON.stringify({ ...d5, after }));
});

test("final review D5 (A11Y-7, A11Y-9, A11Y-10): head room, names and the palette key", mockChecks(
	"final review D5 (A11Y-7): a long state word takes at most 45 % of the dock head, is cut with its whole text in the title, and the conversation's name is not cut",
	"final review D5 (A11Y-7): the context chip's name and the Inspector segment carry their whole text as a title",
	"final review D5 (A11Y-9): the theme button names the theme on show and the next, and the focus button has a real name",
	"final review D5 (A11Y-10): Ctrl-K in the composer's field opens the palette only off a Mac (on a Mac it keeps 'delete to end of line'); ⌘K opens it from the field"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false, failure: "max_turns: the run reached its limit of turns for this request" }])`);
	const HEAD = `JSON.stringify((() => { const t = document.querySelector("#conv-switch").getBoundingClientRect(), s = document.querySelector("#run-state"), h = document.querySelector(".agent-dock .chat-head").getBoundingClientRect(); const r = s.getBoundingClientRect();
		const ct = document.querySelector("#conv-title"); return { title: Math.round(t.width), titleCut: ct.scrollWidth > ct.clientWidth, state: Math.round(r.width), head: Math.round(h.width), inside: r.right <= h.right + 1, cut: s.scrollWidth > s.clientWidth, tip: s.title.length > 0 }; })())`;
	const head = await p.read(900, () => ev(HEAD), (s) => { const x = JSON.parse(s); return x.cut && x.tip; }); // (the runner's 900 ms: the failure word is drawn)
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(600); // (the runner's settle: the run state clears)
	const hd = JSON.parse(head);
	check("final review D5 (A11Y-7): a long state word takes at most 45 % of the dock head, is cut with its whole text in the title, and the conversation's name is not cut",
		hd.state <= hd.head * 0.45 + 1 && hd.inside && hd.cut && hd.tip && !hd.titleCut, head);
	await ev(`(document.querySelector('tr.vrow[data-vm="web-03"] input').click(), [...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent)).click(), true)`);
	await p.until(() => ev(`!!document.querySelector("#composer-ctx .ctx-name")`), (v) => v === true); // (the runner's 300 ms)
	const titles = await ev(`JSON.stringify({ ctx: document.querySelector("#composer-ctx .ctx-name")?.title, seg: document.querySelector("#dock-insp-btn").title === document.querySelector("#dock-insp-btn").textContent })`);
	await ev(`(async () => { for (const b of [...document.querySelectorAll("#composer-ctx .ctx-x")]) { b.click(); await new Promise((r) => setTimeout(r, 50)); } return true; })()`);
	await p.until(() => ev(`document.querySelectorAll("#composer-ctx .ctx-x").length`), (n) => n === 0); // (the runner's 300 ms)
	check("final review D5 (A11Y-7): the context chip's name and the Inspector segment carry their whole text as a title", titles === JSON.stringify({ ctx: "web-03", seg: true }), titles);
	const t0 = await ev(`document.querySelector("#theme").getAttribute("aria-label")`);
	await ev(`(document.querySelector("#theme").click(), true)`);
	const t1 = await p.read(200, () => ev(`document.querySelector("#theme").getAttribute("aria-label")`), (v) => v !== t0); // (the runner's 200 ms)
	await ev(`(document.querySelector("#theme").click(), document.querySelector("#theme").click(), true)`); await wait(200); // (the runner's settle: two theme steps)
	const fz = await ev(`document.querySelector("#focus-toggle").getAttribute("aria-label")`);
	check("final review D5 (A11Y-9): the theme button names the theme on show and the next, and the focus button has a real name",
		t0 === "Theme: atlas, next light" && t1 === "Theme: light, next dark" && fz === "Focus mode: hide the dock (Z)", JSON.stringify({ t0, t1, fz }));
	const pk = await ev(`(() => { const mac = /^(mac|iphone|ipad)/i.test(navigator.userAgentData?.platform || navigator.platform || ""); const open = () => !document.querySelector("#palette")?.hidden && Boolean(document.querySelector("#palette")?.getClientRects().length);
		const fire = (el, o) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true, ...o }));
		const p = document.querySelector("#prompt"); p.focus(); fire(p, { ctrlKey: true }); const ctrlField = open(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		return JSON.stringify({ mac, ctrlField }); })()`);
	await wait(300); await p.key("Escape"); await wait(200); // (the runner's settles: whatever opened is shut before the next press)
	const pk2 = await ev(`(() => { const open = () => !document.querySelector("#palette")?.hidden && Boolean(document.querySelector("#palette")?.getClientRects().length);
		const p = document.querySelector("#prompt"); p.focus(); p.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true })); return open(); })()`);
	await wait(300); await p.key("Escape"); await wait(300);
	const P = JSON.parse(pk);
	check("final review D5 (A11Y-10): Ctrl-K in the composer's field opens the palette only off a Mac (on a Mac it keeps 'delete to end of line'); ⌘K opens it from the field",
		P.ctrlField === !P.mac && pk2 === true, JSON.stringify({ ...P, metaField: pk2 }));
});

test("final review D6: the 'not following' cue, the header's host name, the BIOS card names the reviews tray, bidi escaped", mockChecks(
	"final review D6 (PAR-2): following shows no cue; scrolled up with nothing new, 'not following · End to resume'; the pill replaces it; back at the bottom it goes",
	"final review D6 (PAR-3): the header's host name is the broker's host read (as text), not the placeholder",
	"final review D6 (PAR-4): the BIOS running card sends the owner to the reviews tray, never to '(approvals)'",
	"final review D6 (SEC-3): the review strip shows a summary's bidi controls as visible escapes (text and title), never raw"), async ({ con, context, page, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await page.setViewportSize({ width: 1700, height: 900 }); // (the host name shows from 1600 px)
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	const cue = () => ev(`(() => { const c = document.querySelector("#follow-cue"); return c && !c.hidden && c.getClientRects().length ? c.textContent : null; })()`);
	await ev(`window.__mock.appendEntries("ops", 30)`); await wait(700); // MEASURES "following shows no cue": read once after the runner's 700 ms
	const c0 = await cue();
	await ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = t.scrollHeight - t.clientHeight - 400; return true; })()`);
	const c1 = await p.read(400, cue, (v) => v === "not following · End to resume"); // (the runner's 400 ms)
	await ev(`window.__mock.appendEntries("ops", 2)`);
	const c2 = await p.read(700, cue, (v) => v === null); // (the runner's 700 ms)
	const pill = await p.until(() => ev(`!document.querySelector("#new-pill").hidden`), (v) => v === true);
	await ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = t.scrollHeight; return true; })()`); await wait(400); // MEASURES "it goes": read once after the runner's 400 ms
	const c3 = await cue();
	check("final review D6 (PAR-2): following shows no cue; scrolled up with nothing new, 'not following · End to resume'; the pill replaces it; back at the bottom it goes",
		c0 === null && c1 === "not following · End to resume" && c2 === null && pill && c3 === null, JSON.stringify({ c0, c1, c2, pill, c3 }));
	const hn = await ev(`JSON.stringify({ text: document.querySelector("#host-name").textContent, shown: document.querySelector("#host-name").getClientRects().length > 0 })`);
	check("final review D6 (PAR-3): the header's host name is the broker's host read (as text), not the placeholder", hn === JSON.stringify({ text: "lab-host-01", shown: true }), hn);
	await ev(`(window.__mock.biosVariant.v = "cycle", document.querySelector('.tabs [data-tab="host"]').click(), true)`);
	const bx = await p.read(1500, () => ev(`document.querySelector("#bx-run")?.textContent ?? ""`), (t) => t.length > 0); // (the runner's 1500 ms)
	await ev(`(window.__mock.biosVariant.v = "ok", true)`);
	check("final review D6 (PAR-4): the BIOS running card sends the owner to the reviews tray, never to '(approvals)'", /running card in the reviews tray/.test(bx) && !/\(approvals\)/.test(bx), bx.slice(0, 300));
	// SEC-3: a pending plan whose summary carries U+202E and U+2066: the strip shows visible escapes, never the raw controls.
	await ev(`(() => { const p = window.__mock.misc.approvals.pending; window.__d6keep = p.slice(); p.splice(0, p.length, { ...window.__d6keep[0], id: "p-d6bidi000001", summary: "EMERGENCY PAUSE of web-01: \\u202Egnp.exe\\u2066 reason" }); return true; })()`);
	await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`);
	// (the runner's 2500 ms: the refresh draws the new plan in the strip)
	const strip = await p.until(() => ev(`(() => { const s = document.querySelector("#review-strip .rs-summary"); return s ? JSON.stringify({ text: s.textContent, title: s.title }) : "none"; })()`), (s) => /EMERGENCY PAUSE/.test(s));
	await ev(`(() => { const p = window.__mock.misc.approvals.pending; p.splice(0, p.length, ...window.__d6keep); return true; })()`);
	await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`);
	const S = strip === "none" ? {} : JSON.parse(strip), raw = /[‪-‮⁦-⁩]/;
	check("final review D6 (SEC-3): the review strip shows a summary's bidi controls as visible escapes (text and title), never raw",
		typeof S.text === "string" && !raw.test(S.text) && !raw.test(S.title) && /U\+202E/.test(S.text) && /U\+2066/.test(S.text), strip);
});

test("final review D7: header repaints, parked re-reads, discarded chart frames, the chart head and caption", mockChecks(
	"final review D7 (ST-3): ten more live events of one 'working' state leave the header row untouched",
	"final review D7 (ST-4): six live events of one parked tool read the plans at most twice (the change into sleeping, perhaps the 10 s job); none while hidden",
	"final review D7 (ST-6): an evicted view's chart frames are no longer watched (the ResizeObserver keeps none of them alive)",
	"final review D7 (TRI-9): a keydown with no key (autofill) raises no error in the page's key handler",
	"final review D7 (TRI-12): the chart head reads 'BROKER METRICS · requested by the agent' and the caption is the figure's own last-child figcaption"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	// ST-3: 12 live events in ~1.2 s, all "working": the header row is rewritten at most a few times (write on change, 250 ms).
	// (the observer starts once the first event has made the chip "working": what is counted is the same state repeated)
	// MEASURES: the runner's 450 ms (the first events land), then 1.5 s of counted events
	await ev(`window.__mock.streamRun("ops", Array.from({ length: 14 }, (_, i) => ({ at: i * 100, busy: true, partial: "streaming " + i })))`); await wait(450);
	await ev(`(() => { window.__d7 = 0; new MutationObserver((ms) => { window.__d7 += ms.length; }).observe(document.querySelector("#status-tags"), { subtree: true, childList: true, characterData: true, attributes: true }); return true; })()`);
	await wait(1500);
	const hdr = await ev(`window.__d7`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(800); // (the runner's settle: the run ends before the next count)
	check("final review D7 (ST-3): ten more live events of one 'working' state leave the header row untouched", hdr === 0, `${hdr} mutations`);
	// ST-4: a parked tool re-reads the plans once, on the change into sleeping (not at every live event), and not while hidden.
	// MEASURES: the reads are counted over the runner's windows (1.7 s of events, 0.9 s hidden)
	const a0 = await ev(`window.__mock.apiCount("/api/approvals")`);
	await ev(`window.__mock.streamRun("ops", Array.from({ length: 6 }, (_, i) => ({ at: i * 200, busy: true, partial: "p" + i, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] })))`); await wait(1700);
	const a1 = await ev(`window.__mock.apiCount("/api/approvals")`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(600);
	await ev(`window.__mock.setHidden(true)`); await wait(300);
	const a2 = await ev(`window.__mock.apiCount("/api/approvals")`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }, { at: 300, busy: false }])`); await wait(900);
	const a3 = await ev(`window.__mock.apiCount("/api/approvals")`);
	await ev(`window.__mock.setHidden(false)`); await wait(1500); // (the runner's settle: visible again, its refresh done)
	check("final review D7 (ST-4): six live events of one parked tool read the plans at most twice (the change into sleeping, perhaps the 10 s job); none while hidden",
		a1 - a0 >= 1 && a1 - a0 <= 2 && a3 === a2, JSON.stringify({ parked: a1 - a0, hidden: a3 - a2 }));
	// ST-6: the "charts" view's frames are watched while it is kept; evicted (eight newer views), none of its frames stays watched.
	const w0 = await ev(`window.__mock.chatStats().watched`);
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(150); // (the runner's settle: the switcher opens)
	await ev(`(document.querySelector('#conv-list button.conv[data-conv="charts"]').click(), true)`);
	// (the runner's 2500 ms: the charts view is drawn with its frames watched)
	await p.until(() => ev(`!!document.querySelector("#transcript figure.chartblock[data-chart=drawn]") && window.__mock.chatStats().watched > ${w0}`), (v) => v === true);
	const w1 = await ev(`window.__mock.chatStats().watched`);
	const fig = await ev(`(() => { const f = document.querySelector("#transcript figure.chartblock[data-chart=drawn]"); if (!f) return null; const head = f.querySelector(".chartblock-head").textContent; const cap = f.lastElementChild;
		return JSON.stringify({ head, capTag: cap.tagName, capClass: cap.className, inFoot: !!f.querySelector(".chartblock-foot figcaption") }); })()`);
	for (let i = 1; i <= 8; i++) {
		await ev(`(document.querySelector("#conv-switch").click(), document.querySelector("#new-conv-name").value = "d7-evict-${i}", document.querySelector("#new-conv").requestSubmit(), true)`);
		await p.until(() => ev(`document.querySelector("#conv-title").textContent`), (v) => v === `d7-evict-${i}`); // (the runner's 500 ms)
	}
	const w2 = await p.until(() => ev(`window.__mock.chatStats().watched`), (v) => v === w0); // (the eviction's unobserve has run)
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops"); // (the runner went back to ops here; the TRI-9 check below runs on it)
	check("final review D7 (ST-6): an evicted view's chart frames are no longer watched (the ResizeObserver keeps none of them alive)", w1 > w0 && w2 === w0, JSON.stringify({ w0, w1, w2 }));
	// TRI-9: autofill's keydown events carry no key (a plain Event): the page's key handler must not throw on them.
	const e9 = await ev(`(() => { let n = 0; const on = () => { n++; }; window.addEventListener("error", on); for (const sel of ["#fleet-q", "#prompt"]) document.querySelector(sel)?.dispatchEvent(new Event("keydown", { bubbles: true })); window.removeEventListener("error", on); return n; })()`);
	check("final review D7 (TRI-9): a keydown with no key (autofill) raises no error in the page's key handler", e9 === 0, `${e9} errors`);
	const F = fig ? JSON.parse(fig) : {};
	check("final review D7 (TRI-12): the chart head reads 'BROKER METRICS · requested by the agent' and the caption is the figure's own last-child figcaption",
		F.head === "BROKER METRICS · requested by the agent" && F.capTag === "FIGCAPTION" && /chartblock-caption/.test(F.capClass) && F.inFoot === false, fig);
});

test("final review E1: a transient drop on long-run (over 200 entries) replays with a gap and leaves the view as it was", mockChecks(
	"final review E1 (TST-1): after one load-earlier, a transient drop's replay (with its gap) restarts nothing: the same entries, no duplicate, the same load-earlier label, scrollTop and pill; at least 200 replayed entries dropped as duplicates"), async ({ con, context, check }) => {
	// The server answers a reconnect with the ORIGINAL ?after= (0) with the newest 200 AND a gap event; onGap must take its
	// "replay" branch (before <= lastId + 1): no restart, no duplicate, the load-earlier history, the place and the pill kept.
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=long-run");
	const ids = () => ev(`[...document.querySelectorAll("#transcript [data-id]")].map((n) => Number(n.dataset.id))`);
	const lbl = () => ev(`(() => { const b = document.querySelector("#load-earlier"); return b && !b.hidden ? b.textContent : null; })()`);
	await p.until(lbl, (v) => v !== null); // (part of the runner's 3000 ms: the backlog and its load-earlier button)
	const n0 = (await ids()).length;
	await ev(`(document.querySelector("#load-earlier").click(), true)`);
	await p.until(async () => (await ids()).length, (n) => n > n0); // (the runner's 1500 ms: the earlier page lands)
	await wait(300); // (a settle kept short: the earlier page's scroll anchoring before the reader's scroll)
	await ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = Math.round(t.scrollHeight * 0.5); t.dispatchEvent(new Event("scroll")); return true; })()`); await wait(400); // (the runner's settle after the scroll)
	await ev(`window.__mock.appendEntries("long-run", 3)`);
	const pill = () => ev(`(() => { const p = document.querySelector("#new-pill"); return p && !p.hidden ? p.textContent : null; })()`);
	await p.until(pill, (v) => v !== null); // (the runner's 800 ms)
	const b = { ids: await ids(), lbl: await lbl(), top: await ev(`document.querySelector("#transcript").scrollTop`), pill: await pill(), dups: (await ev(`window.__mock.chatStats()`)).dups };
	// MEASURES "restarts nothing": the 800 ms drop, the reconnect and its replay, read once after the runner's 2.5 s
	await ev(`window.__mock.dropStream("long-run", "transient", 800)`); await wait(2500);
	const a = { ids: await ids(), lbl: await lbl(), top: await ev(`document.querySelector("#transcript").scrollTop`), pill: await pill(), dups: (await ev(`window.__mock.chatStats()`)).dups };
	const r = { n: [b.ids.length, a.ids.length], first: [b.ids[0], a.ids[0]], lbl: [b.lbl, a.lbl], top: [b.top, a.top], pill: [b.pill, a.pill], dups: a.dups - b.dups };
	check("final review E1 (TST-1): after one load-earlier, a transient drop's replay (with its gap) restarts nothing: the same entries, no duplicate, the same load-earlier label, scrollTop and pill; at least 200 replayed entries dropped as duplicates",
		b.ids.length > 300 && JSON.stringify(a.ids) === JSON.stringify(b.ids) && new Set(a.ids).size === a.ids.length && a.lbl === b.lbl && /before #\d+/.test(a.lbl ?? "") && Math.abs(a.top - b.top) <= 2 && a.pill === b.pill && b.pill !== null && a.dups - b.dups >= 200, JSON.stringify(r));
});

test("final review E4 (TRI-14): in a browser whose zone is not UTC, the host tab's Trends axis is local time, the chat's charts UTC", mockChecks(
	"final review E4 (TRI-14): the host tab's first time tick is the range start in browser-local time (Asia/Kolkata), not UTC"), async ({ con, context, check }) => {
	// The chat blocks pass a UTC formatter to metrics.js chart(); the host tab passes none. Its first x tick is the range's start, so
	// it must read as that instant's LOCAL HH:MM (Asia/Kolkata is UTC+05:30: never equal to the UTC reading).
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await p.cdp("Emulation.setTimezoneOverride", { timezoneId: "Asia/Kolkata" });
	try {
		await p.loaded();
		await ev(`(window.__mock.metricsLog.length = 0, true)`);
		await con.go("#theme=atlas&tab=host");
		// (the runner's 3500 ms: the host tab's Trends chart is drawn from its points=300 read)
		const r = await p.until(() => ev(`JSON.stringify((() => { const q = window.__mock.metricsLog.map((s) => new URLSearchParams(s)).filter((p) => /points=300/.test(p.toString()) || p.get("points") === "300");
			const p = q.at(-1); const from = p ? Date.parse(p.get("from")) : NaN; const pad = (n) => String(n).padStart(2, "0"); const d = new Date(from);
			return { tick0: document.querySelector("#hw-trends .ch-tick.ch-x")?.textContent ?? null, local: pad(d.getHours()) + ":" + pad(d.getMinutes()), utc: pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes()), tz: d.getTimezoneOffset(), reqs: q.length }; })())`),
			(s) => { const x = JSON.parse(s); return x.reqs > 0 && x.tick0 !== null; });
		const R = JSON.parse(r);
		check("final review E4 (TRI-14): the host tab's first time tick is the range start in browser-local time (Asia/Kolkata), not UTC", R.tz === -330 && R.tick0 === R.local && R.tick0 !== R.utc, r);
	} finally { await p.cdp("Emulation.setTimezoneOverride", { timezoneId: "" }); }
});

test("final review E3 (TST-3): a stored dock width the window cannot hold is clamped when drawn, never stored, and drawn again when room returns", mockChecks(
	"final review E3 (TST-3): stored 1100 is drawn 1100 at 1900 px, clamped (about 860) at 1500 px, 1100 again at 1900 px; storage says 1100 throughout"), async ({ con, page, check }) => {
	// The Inspector stored at 1100 px; at 1900 px it fits (max 1900 - 640 = 1260); at 1500 px it is clamped to 860 when drawn; at
	// 1900 again it must be 1100 again, and the stored value must stay 1100 throughout.
	const { ev } = con, p = p3(con, null);
	await page.setViewportSize({ width: 1900, height: 900 });
	await con.go("#theme=atlas&tab=fleet&dock=inspector&dw=1100&vm=db-01");
	const w = () => ev(`Math.round(document.querySelector("#dock").getBoundingClientRect().width)`);
	const stored = () => ev(`localStorage.getItem("vmh-dock-w-insp")`);
	const a = { w: await w(), s: await stored() };
	await page.setViewportSize({ width: 1500, height: 900 });
	const b = { w: await p.read(500, w, (v) => v < 1100), s: await stored() }; // (the runner's 500 ms)
	await page.setViewportSize({ width: 1900, height: 900 });
	const c = { w: await p.read(500, w, (v) => Math.abs(v - 1100) <= 2), s: await stored() }; // (the runner's 500 ms)
	check("final review E3 (TST-3): stored 1100 is drawn 1100 at 1900 px, clamped (about 860) at 1500 px, 1100 again at 1900 px; storage says 1100 throughout",
		Math.abs(a.w - 1100) <= 2 && b.w < 1100 && Math.abs(b.w - 860) <= 2 && Math.abs(c.w - 1100) <= 2 && [a.s, b.s, c.s].every((x) => x === "1100"), JSON.stringify({ a, b, c }));
});
