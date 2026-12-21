// ui-helpers.mjs: DEV ONLY. ui-test.mjs's TOP-LEVEL helpers that more than one work package uses (PORTING.md "Shared
// helpers"), ported once here so that no package edits a common file. Each family keeps its original names and expressions
// (the check strings depend on them) and, inside the helpers, the original fixed settles (wait(150) after a click and so on):
// they are part of what the old checks saw; a package may poll in its own code instead, never by editing this file.
//
//   const h = uiHelpers(con, { context });       con from the `con` fixture, context from Playwright's `context` fixture
//   h.viewNow(), h.blur(), h.keyMod("k", 4) …
//
// Families and their lines in ui-test.mjs (as last changed at 142db0a; this branch's base is dfd9347): dockW (351), t3 (1556-1573), t5 (2169-2171),
// t9 (2495-2508), t23 (3038-3063), t16 (3358-3362), t11 (3489-3498), t20 (4872-4887), t22 (5029-5031), t24 (5676-5697),
// t25 (5857-5904). Not here: helpers used inside one package only (port them in that package's spec files), and
// t3section(name, fn), which becomes a test of its own (its "<name>: aborted" line only ever reported a failure: in the port
// an exception fails that test with its own error line).
export function uiHelpers(con, { context } = {}) {
	const { ev, key, wait, page } = con;
	const h = {};

	// ---- dockW (351)
	h.dockW = () => ev(`document.querySelector("#dock")?.getBoundingClientRect().width ?? -1`);

	// ---- t3: views, the band, modified keys (1556-1573)
	h.T3_VIEWS = [["environment", "e", false], ["fleet", "f", false], ["signals", "s", false], ["host", "h", false], ["watch", "w", false],
		["network", "n", true], ["backups", "b", true], ["log", "l", true], ["digest", "d", true], ["audit", "a", true], ["memory", "m", true]];
	h.T3_KEYS = ["e", "f", "s", "h", "w", "n", "b", "l", "d", "a", "m", "z", "c", "i", "v", ".", "/", "j", "k", "ArrowDown", "ArrowUp", "Home", "End", "Enter", "x", " ",
		"[", "]", "1", "2", "3", "4", "5", "6", "7", "8", "Escape"];
	h.viewNow = () => ev(`document.body.dataset.tab ?? null`);
	h.bandNow = () => ev(`document.body.dataset.band ?? null`);
	h.t3stats = () => ev(`document.querySelector("#s3-stage")?.dataset.stats ?? null`);
	/** A key with modifiers (the CDP bit field: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift). `text` is accepted for the old signature; Playwright
	 *  types a printable key's text itself unless Ctrl or Meta is held, as Chrome did with the runner's `text`. Then the runner's 150 ms. */
	h.keyMod = async (k, modifiers = 0, _text) => {
		const m = [modifiers & 1 && "Alt", modifiers & 2 && "Control", modifiers & 4 && "Meta", modifiers & 8 && "Shift"].filter(Boolean);
		await page.keyboard.press([...m, k === " " ? "Space" : k].join("+"));
		await wait(150);
	};
	h.blur = () => ev(`(document.activeElement?.blur(), true)`);

	// ---- t5: the reviews tray (2169-2171)
	h.T5_TRAY = `document.querySelector("#reviews-tray")`;
	h.t5open = async () => { if (await ev(`${h.T5_TRAY}?.hidden !== false`)) { await ev(`document.querySelector("#reviews-btn").click(), true`); await wait(200); } };
	h.t5wake = async (ms = 2000) => { await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(ms); };

	// ---- t9: the transcript and the switcher (2495-2508)
	h.T9 = `document.querySelector("#transcript")`;
	h.t9m = () => ev(`(() => { const t = ${h.T9}; return { top: t.scrollTop, ch: t.clientHeight, sh: t.scrollHeight }; })()`);
	h.t9atBottom = async () => { const m = await h.t9m(); return m.sh - m.ch - m.top <= 2; };
	/** The first entry whose bottom is below the box's top edge, with its offset from that edge (px). */
	h.t9first = () => ev(`(() => { const t = ${h.T9}, top = t.getBoundingClientRect().top;
	for (const n of t.querySelectorAll("[data-id]")) { const r = n.getBoundingClientRect(); if (r.bottom > top + 1) return { id: Number(n.dataset.id), off: Math.round((r.top - top) * 10) / 10 }; }
	return null; })()`);
	h.t9pill = () => ev(`(() => { const p = document.querySelector("#new-pill"); return p && !p.hidden && p.getClientRects().length ? p.textContent : null; })()`);
	h.t9ret = () => ev(`(() => { const p = document.querySelector("#return-point"); return p && !p.hidden && p.getClientRects().length ? p.textContent : null; })()`);
	h.t9ids = () => ev(`[...document.querySelectorAll("#transcript [data-id]")].map((n) => Number(n.dataset.id))`);
	h.t9open = async (name, ms = 900) => { await ev(`(() => { const b = document.querySelector('#conv-list button.conv[data-conv="${name}"], #conv-archived-list button.conv[data-conv="${name}"]'); b.click(); return true; })()`); await wait(ms); };
	h.t9stats = () => ev(`window.__mock.chatStats()`);
	/** A fresh page opens the conversation the last page left open (vmh-conv): put ops on show first. */
	h.t9ops = async () => { if ((await ev(`document.querySelector("#conv-title").textContent`)) !== "ops") { await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("ops", 1200); } };

	// ---- t23: authority answers (3038-3063)
	h.t23 = {
		until: async (expr, ms = 8000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(150)) if (await ev(expr)) return true; return false; },
		lockSay: async () => {
			await ev(`(document.querySelector("#evidence").hidden && document.querySelector("#runtime-btn").click(), true)`); await wait(150);
			const evid = await ev(`document.querySelector('#evidence [data-ev="lock"] .ev-val')?.textContent ?? null`);
			await ev(`(document.querySelector("#evidence").hidden || document.querySelector("#runtime-btn").click(), true)`);
			const flows = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.flows ?? null)`)) ?? [];
			return { chip: await ev(`document.querySelector("#chip-lock")?.textContent ?? null`), title: await ev(`document.querySelector("#chip-lock")?.title ?? null`), evid,
				label: await ev(`document.querySelector('.s3-lbl[data-key="c:broker"]')?.getAttribute("aria-label") ?? null`),
				flow: flows.find((f) => f.key === "flow:control")?.active ?? null, pad: await ev(`window.__mock.sceneStats?.()?.brokerLock?.state ?? null`) };
		},
		brokerCard: async () => {
			await ev(`(document.querySelector('.s3-lbl[data-key="c:broker"]')?.click(), true)`); await wait(450);
			const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? null`);
			await key("Escape"); await wait(150);
			return t;
		},
		trayText: () => ev(`document.querySelector("#reviews-tray")?.textContent ?? ""`),
		revSay: async () => ({ btn: await ev(`document.querySelector("#reviews-btn")?.textContent ?? null`), unread: await ev(`document.querySelector("#approvals > .reviews-unread")?.textContent ?? null`),
			empty: await ev(`!!document.querySelector("#approvals .reviews-empty")`), cards: await ev(`[...document.querySelectorAll("#approvals > article.plan:not(.running):not(.window)")].map((c) => c.dataset.plan + "|" + (c.querySelector(".label")?.textContent ?? ""))`),
			strip: await ev(`document.querySelector("#review-strip")?.textContent ?? null`) }),
		winSay: async () => ({ chip: await ev(`document.querySelector("#chip-window")?.textContent ?? null`), hidden: await ev(`document.querySelector("#chip-window")?.hidden ?? null`), title: await ev(`document.querySelector("#chip-window")?.title ?? null`),
			card: await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`), unread: await ev(`document.querySelector("#approvals > .reviews-unread")?.textContent ?? null`), empty: await ev(`!!document.querySelector("#approvals .reviews-empty")`) }),
	};

	// ---- t16: guests by uuid (3358-3362)
	h.t16rows = async () => JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => ({ name: r.dataset.vm, uuid: r.dataset.uuid ?? null, ticked: r.getAttribute("aria-selected") === "true", cursor: r.classList.contains("is-cursor"), open: r.classList.contains("is-open"), box: r.querySelector("input")?.checked ?? null })))`));
	h.t16row = (u) => `document.querySelector('#fleet-body tr.vrow[data-uuid="${u}"]')`;
	h.t16sel = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.selection())`));
	h.t16insp = () => ev(`document.querySelector("#insp-dock #inspector")?.dataset.uuid ?? null`);
	h.t16wake = async (until, ms = 6000) => { await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); for (let t0 = Date.now(); Date.now() - t0 < ms; await wait(150)) if (await until()) return true; return false; };

	// ---- t11: the composer's send states (3489-3498)
	h.t11 = () => ev(`(() => { const q = (s) => document.querySelector(s), shown = (s) => { const e = q(s); return !!e && !e.hidden && e.getClientRects().length > 0; };
	return { value: q("#prompt").value, send: q("#composer").dataset.send ?? null, line: shown("#send-line") ? q("#send-line").textContent : null, check: shown("#send-check"), retry: shown("#send-retry"),
		draft: shown("#draft-line") ? q("#draft-line").textContent : null, conv: q("#conv-title").textContent, errors: document.querySelectorAll("#transcript .callout.error").length,
		// (Task 22: the submitted message, read-only above the field: its text and state word; null when not shown)
		sent: shown("#sent-box") ? q("#sent-text").value : null, sentState: shown("#sent-box") ? q("#sent-state").textContent : null, again: shown("#send-again") }; })()`);
	h.t11type = async (text) => { await ev(`(document.querySelector("#prompt").focus(), true)`); await page.keyboard.insertText(text); };
	h.t11submit = () => ev(`(document.querySelector("#composer").requestSubmit(), true)`);
	h.t11users = (text) => ev(`[...document.querySelectorAll("#transcript .msg.user .body")].filter((b) => b.textContent === ${JSON.stringify(text)}).length`);
	h.t11sends = (text) => ev(`window.__mock.sendLog.filter((x) => x.text === ${JSON.stringify(text)}).map((x) => ({ conv: x.conv, request_id: x.request_id, mode: x.mode }))`);
	/** The old t11page: drafts cleared, a fresh Atlas page (the ready rule in place of the runner's 2500 ms), ops on show, composer empty. */
	h.t11page = async () => {
		// (a test's fresh page is about:blank, where localStorage is refused: load the mock-up once first; the old runner always had one)
		if (!page.url().startsWith("file:")) await con.go("#theme=atlas&tab=fleet&dock=agent", { ready: false });
		await ev(`(localStorage.removeItem("vmh-drafts"), true)`); await con.go("#theme=atlas&tab=fleet&dock=agent"); await h.t9ops(); await con.clearComposer(); };

	// ---- t20: asking about ticked guests (4872-4887)
	h.t20log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] t20: ${m}`);
	h.t20chips = async () => JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#composer-ctx .ctx-chip")].map((c) => ({ name: c.querySelector(".ctx-name")?.textContent ?? null, uuid: c.dataset.uuid ?? null, vis: c.textContent.replace("×", "") })))`));
	h.t20line = () => ev(`(() => { const l = document.querySelector("#send-line"); return l && !l.hidden ? l.textContent : null; })()`);
	h.t20more = () => ev(`document.querySelector("#composer-ctx .ctx-more")?.textContent ?? null`);
	/** The omission line's words for the left-out guests `names` (ruling P5-D, as drafts.js omittedWords: three names, then "and N more"). */
	h.t20omit = (names) => `Not included: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;
	h.t20ask = `[...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent))`;
	h.t20tick = (u) => ev(`(document.querySelector('#fleet-body tr.vrow[data-uuid="${u}"] input').click(), true)`);
	h.t20untickAll = () => ev(`([...document.querySelectorAll("#fleet-selbar button")].find((b) => b.textContent === "clear")?.click(), true)`);
	/** Type `text` and submit; → the new send-log entry's text, or null when nothing was sent within `ms` (bounded: never hangs). */
	h.t20send = async (text, ms = 4000) => {
		const n0 = await ev(`window.__mock.sendLog.length`);
		await ev(`(() => { const p = document.querySelector("#prompt"); p.value = ${JSON.stringify(text)}; p.dispatchEvent(new Event("input")); document.querySelector("#composer").requestSubmit(); return true; })()`);
		for (let t0 = Date.now(); Date.now() - t0 < ms; await wait(150)) if ((await ev(`window.__mock.sendLog.length`)) > n0) { await wait(500); return ev(`window.__mock.sendLog.at(-1).text`); }
		return null;
	};

	// ---- t22 (5029-5031)
	h.t22log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] t22: ${m}`);
	/** Poll `fn` (async → a value or null/false) every 150 ms for at most `ms`; → its first truthy value, or null (never hangs). */
	h.t22until = async (fn, ms = 5000) => { for (let t0 = Date.now(); Date.now() - t0 < ms; await wait(150)) { const v = await fn(); if (v) return v; } return null; };

	// ---- t24: guest context in the composer (5676-5697)
	h.t24log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] t24: ${m}`);
	h.t24state = () => ev(`(() => { const q = (s) => document.querySelector(s), desc = (b) => (b?.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean).map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim();
	const btn = (s) => { const b = q(s); return { shown: !!b && b.getClientRects().length > 0, off: b?.getAttribute("aria-disabled") === "true" || b?.disabled === true, desc: desc(b), title: b?.title ?? "", text: b?.textContent ?? "" }; };
	const chips = [...document.querySelectorAll("#composer-ctx .ctx-chip")].map((c) => ({ name: c.querySelector(".ctx-name")?.textContent ?? null, uuid: c.dataset.uuid ?? null, mark: c.dataset.mark ?? null, vis: c.textContent.replace("×", ""), x: c.querySelector(".ctx-x")?.getAttribute("aria-label") ?? "" }));
	return { value: q("#prompt").value, chips, more: q("#composer-ctx .ctx-more")?.textContent ?? null, sendOff: q("#send").disabled, sendWhy: desc(q("#send")), line: q("#send-line").hidden ? null : q("#send-line").textContent,
		sent: q("#sent-box").hidden ? null : q("#sent-text").value, edit: btn("#sent-edit"), again: btn("#send-again") }; })()`);
	h.t24sends = () => ev(`window.__mock.sendLog.length`);
	h.t24last = () => ev(`window.__mock.sendLog.at(-1)?.text ?? null`);
	h.t24up = async () => { await ev(`(document.querySelector("#prompt").focus(), true)`); await key("ArrowUp"); await wait(300); };
	h.t24enter = async () => { await ev(`(document.querySelector("#prompt").focus(), true)`); await key("Enter"); await wait(700); };
	/** Ask about these guests from the fleet's ticks (no typing), then untick. */
	h.t24ask = async (uuids) => { await h.t20untickAll(); for (const u of uuids) await h.t20tick(u); await wait(200); await ev(`${h.t20ask}.click(), true`); await wait(400); await h.t20untickAll(); };
	/** Empty the draft by hand (each chip's ×, the field), leaving storage to the composer (a kept message stays kept). */
	h.t24empty = async () => { await ev(`(() => { for (const b of [...document.querySelectorAll("#composer-ctx .ctx-x")]) b.click(); const p = document.querySelector("#prompt"); p.value = ""; p.dispatchEvent(new Event("input")); return true; })()`); await wait(400); };
	// (final review 2, A3: the reason names the two real ways out; "the field" for text alone, "the draft" once chips occupy it)
	h.T24_WHY = (what) => `Edit and Restore to draft are off while the draft holds ${what}: clear the ${what === "text" ? "field" : "draft"}, or discard the kept message`;
	h.T24_WHAT = "Put the kept message back into the field; press Send to send it as a new request";

	// ---- t25: two tabs of one profile (5857-5904). Tab B is a second page of the test's context (same storage, as one Chrome
	// profile); the problems collector labels its exceptions and console errors "tab B" by itself.
	h.t25log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] t25: ${m}`);
	h.T25_STATE = `(() => { const q = (s) => document.querySelector(s), shown = (s) => { const e = q(s); return !!e && !e.hidden && e.getClientRects().length > 0; };
	return { value: q("#prompt").value, send: q("#composer").dataset.send ?? null, line: shown("#send-line") ? q("#send-line").textContent : null, check: shown("#send-check"), retry: shown("#send-retry"),
		sent: shown("#sent-box") ? q("#sent-text").value : null, sentState: shown("#sent-box") ? q("#sent-state").textContent : null, again: shown("#send-again"), edit: shown("#sent-edit"),
		sendOff: q("#send").disabled, sendWhy: q("#send-why")?.textContent ?? "", conv: q("#conv-title").textContent }; })()`;
	h.T25_KEPT = `(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}"); const k = all.ops?.kept; return Array.isArray(k) ? k.map((x) => x.text) : k ? [k.text] : []; })()`;
	h.T25_WHY = "Send is off: Edit or discard the kept message first";
	h.T25_WHY_TEXT = "Send is off: clear the field, or discard the kept message";
	h.t25why = (x) => (x.value ? h.T25_WHY_TEXT : h.T25_WHY);
	/** A second tab: { page, ev, go(url-or-hash, settle), close }. `go` keeps the old runner's settle (2500 ms) unless given. */
	h.t25tab = async () => {
		if (!context) throw new Error("uiHelpers: pass { context } for t25tab");
		const p = await context.newPage();
		let n = 0;
		return {
			page: p, ev: (e) => p.evaluate(e),
			async go(url, settle = 2500) { const u = new URL(url); u.searchParams.set("nav", `b${++n}`); if (!u.searchParams.has("quality")) u.searchParams.set("quality", "low"); /* (Task 8: Low) */ await p.goto(u.href); await p.waitForTimeout(settle); },
			close: async () => { try { await p.close(); } catch {} },
		};
	};
	/** Bring a tab to the front (its timers run at full rate: the 300 ms draft save). `x` null = the main tab. */
	h.t25front = async (x) => { await (x ? x.page : page).bringToFront(); await wait(150); };
	/** Type into a tab's field (the browser's own input events). */
	h.t25type = async (x, text) => { await h.t25front(x); await (x ? x.ev : ev)(`(document.querySelector("#prompt").focus(), true)`); await (x ? x.page : page).keyboard.insertText(text); };
	/** Open ops in a tab (as t9ops does). */
	h.t25ops = async (x) => { const e = x ? x.ev : ev; if ((await e(`document.querySelector("#conv-title").textContent`)) !== "ops") { await e(`document.querySelector("#conv-switch").click(), true`); await wait(150); await e(`document.querySelector('#conv-list button.conv[data-conv="ops"]').click(), true`); await wait(1200); } };
	h.T25_URL = `file://${con.MOCK}#theme=atlas&tab=fleet&dock=agent`;
	/** Reload both tabs (A first) and open ops in each. */
	h.t25reload = async (b) => { await h.t25front(null); await con.go("#theme=atlas&tab=fleet&dock=agent"); await h.t25ops(null); await h.t25front(b); await b.go(h.T25_URL); await h.t25ops(b); };
	/** End a case: discard what A still keeps, then empty storage and both pages' memory (a fresh load). B is closed by the caller. */
	h.t25end = async (b) => {
		try { if (b) await b.close(); } catch {}
		await h.t25front(null);
		for (let i = 0; i < 3 && (await ev(`!!document.querySelector("#sent-discard") && !document.querySelector("#sent-discard").hidden`)); i++) { await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(300); }
		await ev(`window.__mock.sendMode("ok")`); await h.t11page();
	};
	return h;
}
