// p2-parity.spec.mjs: ui-test.mjs 1711-1891, keyboard parity (spec §9 and §12 001-06): one check per row of the brief's table, each
// asserting the effect. The old sections ran one after another on ONE page loaded at 1713 (dark, Environment, the Agent dock); each
// began by putting that page back where it needed it (a view key, a blur). Here each section is its own test on a fresh load of the
// same page, which is the state each section assumed (no earlier section left anything it reads: the dock, band, motion, search,
// selection and composer were all put back by the section before).
import { test, expect, checks, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120 } from "./p2-helpers.mjs";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DEV = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ENV = "#theme=dark&tab=environment&dock=agent";
/** The old page at 1713: loaded, then blurred. */
async function envPage(con, context) {
	const h = uiHelpers(con, { context });
	await con.go(ENV); await h.blur();
	return { h, key: key120(con) };
}

test("parity: view keys", mockChecks("parity: F N E H B L W D A M S open fleet, network, environment, host, backups, log, watch, digest, audit, memory, signals"), async ({ con, context, check }) => {
	const { h, key } = await envPage(con, context);
	const seen = [];
	for (const [k, id] of [["f", "fleet"], ["n", "network"], ["e", "environment"], ["h", "host"], ["b", "backups"], ["l", "log"], ["w", "watch"], ["d", "digest"], ["a", "audit"], ["m", "memory"], ["s", "signals"]]) { await h.blur(); await key(k); await con.wait(250); seen.push(`${k}=${await h.viewNow()}${await h.viewNow() === id ? "" : "!"}`); }
	check("parity: F N E H B L W D A M S open fleet, network, environment, host, backups, log, watch, digest, audit, memory, signals", !seen.some((s) => s.endsWith("!")), seen.join(" "));
});

test("parity: Z", mockChecks("parity: Z hides the dock, then shows it"), async ({ con, context, check }) => {
	const { h, key } = await envPage(con, context);
	await key("e"); await con.wait(400); await h.blur();
	await key("z"); const zHidden = await con.paneShown("dock"); await key("z");
	check("parity: Z hides the dock, then shows it", zHidden === false && (await con.paneShown("dock")) === true);
});

test("parity: C/I", mockChecks("parity: I shows the Inspector in the dock, C the Agent"), async ({ con, context, check }) => {
	const { key } = await envPage(con, context);
	await key("i"); const iMode = await con.dockMode(); await key("c");
	check("parity: I shows the Inspector in the dock, C the Agent", iMode === "inspector" && (await con.dockMode()) === "agent" && (await con.paneShown("agent-dock")) === true, `${iMode} → ${await con.dockMode()}`);
});

test("parity: V", mockChecks("parity: V collapses the scene band, then shows it"), async ({ con, context, check }) => {
	const { h, key } = await envPage(con, context);
	await key("v"); const vBand = await h.bandNow(); await key("v");
	check("parity: V collapses the scene band, then shows it", vBand === "collapsed" && (await h.bandNow()) === "shown");
});

test("parity: .", mockChecks("parity: . turns motion off, then on"), async ({ con, context, check }) => {
	const { key } = await envPage(con, context);
	await key("."); const dotM = await con.ev(`document.documentElement.dataset.motion`); await key(".");
	check("parity: . turns motion off, then on", dotM === "off" && (await con.ev(`document.documentElement.dataset.motion`)) === "on");
});

test("parity: /", mockChecks("parity: / focuses #fleet-q, keeps Environment on show, and from Host shows the Fleet"), async ({ con, context, check }) => {
	const { h, key } = await envPage(con, context), { ev, wait } = con;
	await key("/"); await wait(200);
	const slashEnv = { focus: await ev(`document.activeElement?.id ?? null`), view: await h.viewNow() };
	await key("Escape"); await h.blur(); await key("h"); await wait(300); await key("/"); await wait(400);
	check("parity: / focuses #fleet-q, keeps Environment on show, and from Host shows the Fleet", slashEnv.focus === "fleet-q" && slashEnv.view === "environment" && (await h.viewNow()) === "fleet" && (await ev(`document.activeElement?.id ?? null`)) === "fleet-q", `${JSON.stringify(slashEnv)} · host → ${await h.viewNow()}`);
});

test("parity: fleet and inspector keys", mockChecks(
	"parity: j k move the fleet cursor; ↓ ↑ Home End move it only with focus in the table",
	"parity: Enter opens the Inspector on the cursor row (the dock switches)",
	"parity: x ticks the cursor row; Space ticks it only in the table",
	"parity: Esc in the search clears it, a second Esc leaves it; ↓ or Enter in the search puts the cursor onto the table",
	"parity: ] and [ step to the next and previous VM, 1-8 pick the inspector section",
	"parity: ← → on the inspector's tab bar move to the previous / next section",
	"parity: Esc with a guest selected (Environment) clears the selection and puts the focus on its row"), async ({ con, context, check }) => {
	const { h, key } = await envPage(con, context), { ev, wait, inspTitle, dockMode } = con, blur = h.blur;
	// (a chain: each step reads the cursor, ticks, selection and focus the step before left)
	await key("Escape"); await blur(); await key("e"); await wait(400); await blur();
	const cur = () => ev(`document.querySelector("tr.vrow.is-cursor")?.dataset.vm ?? null`);
	const order = await con.rowNames();
	await key("j"); await key("j"); const afterJ = await cur(); await key("k"); const afterK = await cur();
	await blur(); await key("ArrowDown"); const bodyDown = await cur();
	await ev(`document.querySelector("tr.vrow.is-cursor").focus(), true`);
	await key("ArrowDown"); const down = await cur(); await key("ArrowUp"); const up = await cur(); await key("End"); const end = await cur(); await key("Home"); const home = await cur();
	check("parity: j k move the fleet cursor; ↓ ↑ Home End move it only with focus in the table",
		afterJ === order[1] && afterK === order[0] && bodyDown === order[0] && down === order[1] && up === order[0] && end === order.at(-1) && home === order[0], JSON.stringify({ afterJ, afterK, bodyDown, down, up, end, home }));
	await key("j"); await blur(); await key("Enter"); await wait(400);
	check("parity: Enter opens the Inspector on the cursor row (the dock switches)", (await inspTitle()) === order[1] && (await dockMode()) === "inspector", `${await inspTitle()} · ${await dockMode()}`);
	await key("c"); await blur();
	const ticked = () => ev(`[...document.querySelectorAll("#fleet-body tr.vrow input:checked")].map((i) => i.closest("tr").dataset.vm).join()`);
	await key("x"); const tx = await ticked();
	await blur(); await key(" "); const tBody = await ticked();
	await ev(`document.querySelector("tr.vrow.is-cursor").focus(), true`); await key(" "); const tRow = await ticked();
	check("parity: x ticks the cursor row; Space ticks it only in the table", tx === order[1] && tBody === order[1] && tRow === "", JSON.stringify({ tx, tBody, tRow }));
	await key("/"); await con.insertText("web"); await wait(200);
	await key("Escape"); await wait(150); const cleared = { q: await ev(`document.querySelector("#fleet-q").value`), focus: await ev(`document.activeElement?.id ?? null`) };
	await key("Escape"); await wait(150); const blurred = await ev(`document.activeElement?.id ?? null`);
	await key("/"); await key("ArrowDown"); await wait(150); const downTo = await ev(`document.activeElement?.dataset?.vm ?? null`);
	await key("/"); await key("Enter"); await wait(150); const enterTo = await ev(`document.activeElement?.dataset?.vm ?? null`);
	check("parity: Esc in the search clears it, a second Esc leaves it; ↓ or Enter in the search puts the cursor onto the table",
		cleared.q === "" && cleared.focus === "fleet-q" && blurred !== "fleet-q" && !!downTo && !!enterTo && (await h.viewNow()) === "environment", JSON.stringify({ cleared, blurred, downTo, enterTo }));
	await blur(); await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(400); await blur();
	await key("]"); const next = await inspTitle(); await key("["); const prev = await inspTitle(); await key("2"); await wait(300);
	check("parity: ] and [ step to the next and previous VM, 1-8 pick the inspector section", next !== "db-01" && !!next && prev === "db-01" && (await ev(`document.querySelector("#itab-patch")?.getAttribute("aria-selected")`)) === "true", `${next} / ${prev}`);
	await blur(); await key("i"); await wait(200); // the Inspector on show (the dock went back to the Agent above), so its tab bar can take focus
	await ev(`document.querySelector("#itab-patch").focus(), true`); await key("ArrowRight"); await wait(250);
	const right = await ev(`document.activeElement?.id ?? null`); await key("ArrowLeft"); await wait(250);
	check("parity: ← → on the inspector's tab bar move to the previous / next section", right === "itab-processes" && (await ev(`document.activeElement?.id ?? null`)) === "itab-patch" && (await ev(`document.querySelector("#itab-patch").getAttribute("aria-selected")`)) === "true", `${right} → ${await ev(`document.activeElement?.id ?? null`)}`);
	await blur(); await key("Escape"); await wait(250);
	check("parity: Esc with a guest selected (Environment) clears the selection and puts the focus on its row", (await inspTitle()) === null && (await ev(`window.__mock.selection?.() ?? null`)) === null && (await ev(`document.activeElement?.dataset?.vm ?? null`)) === "db-01", `${await inspTitle()} · ${await ev(`document.activeElement?.dataset?.vm ?? document.activeElement?.id ?? null`)}`);
});

test("parity: composer", mockChecks("parity: Shift+Enter in the composer is a new line; Enter sends"), async ({ con, context, check }) => {
	const { h, key } = await envPage(con, context), { ev, wait } = con;
	// The composer: Enter sends, Shift+Enter is a new line.
	const n0 = await ev(`window.__mock.sendLog.length`);
	await h.blur(); await key("c"); await wait(200); // the Agent on show, so the composer can take focus
	await ev(`(document.querySelector("#prompt").focus(), true)`); await con.insertText("line one");
	await h.keyMod("Enter", 8, "\r"); const typed = await ev(`document.querySelector("#prompt").value`);
	await key("Enter"); await wait(600);
	check("parity: Shift+Enter in the composer is a new line; Enter sends", typed === "line one\n" && (await ev(`window.__mock.sendLog.length`)) === n0 + 1 && (await ev(`document.querySelector("#prompt").value`)) === "", `${JSON.stringify(typed)} · sends ${await ev(`window.__mock.sendLog.length`)} (was ${n0})`);
});

test("parity: 3D stage", mockChecks(
	"parity: on the 3D stage arrows orbit, Shift+arrows pan, + and − zoom, 0 resets (the camera moves each time)",
	"parity: Tab from the 3D stage walks its overlay buttons",
	"parity: Esc on the 3D stage closes the card"), async ({ con, context, check }) => {
	const { h, key } = await envPage(con, context), { ev, wait } = con;
	// The 3D stage (Environment's band): arrows orbit, Shift+arrows pan, + − zoom, 0 resets; Tab walks the overlay buttons; Esc closes a card.
	const hostT = () => ev(`document.querySelector('.s3-lbl[data-key="c:host"]')?.style.transform ?? ""`);
	// (the old page had been up for 4.5 s and through the sections before: here, wait until the scene has placed its host label)
	await expect.poll(hostT, { timeout: 15_000 }).not.toBe("");
	await ev(`document.querySelector("#s3-stage").focus(), true`);
	const t0 = await hostT(); await key("ArrowLeft"); await wait(300); const t1 = await hostT();
	await h.keyMod("ArrowUp", 8); await wait(300); const t2 = await hostT();
	await key("+"); await wait(300); const t3 = await hostT(); await key("-"); await wait(300); const t4 = await hostT(); await key("0"); await wait(900); const t5 = await hostT();
	check("parity: on the 3D stage arrows orbit, Shift+arrows pan, + and − zoom, 0 resets (the camera moves each time)", t0 && t1 !== t0 && t2 !== t1 && t3 !== t2 && t4 !== t3 && t5 !== t4, JSON.stringify([t0, t1, t2, t3, t4, t5].map((t) => t.slice(0, 40))));
	await ev(`document.querySelector("#s3-stage").focus(), true`); await key("Tab"); const tab1 = await ev(`document.activeElement?.dataset?.key ?? null`); await key("Tab"); const tab2 = await ev(`document.activeElement?.dataset?.key ?? null`);
	check("parity: Tab from the 3D stage walks its overlay buttons", tab1 === "c:host" && !!tab2 && tab2 !== tab1 && (await ev(`!!document.activeElement?.closest("#s3-labels")`)) === true, `${tab1} → ${tab2}`);
	await ev(`[...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "web-02").click(), true`); await wait(400);
	const open = await ev(`!document.querySelector("#s3-card").hidden`); await key("Escape"); await wait(250);
	check("parity: Esc on the 3D stage closes the card", open === true && (await ev(`document.querySelector("#s3-card").hidden`)) === true);
});

test("parity: dock handle", mockChecks("parity: on the dock's handle ← → change the width by 40 px; Home and End go to the limits"), async ({ con, context, check }) => {
	const { h, key } = await envPage(con, context), { ev } = con;
	// The dock's handle: ← widens by 40 px, → narrows by 40 px, Home and End go to the limits (360 px to the window less 640 px).
	await ev(`document.querySelector("#dock-handle").focus(), true`);
	const w0 = await h.dockW(); await key("ArrowLeft"); const wl = await h.dockW(); await key("ArrowRight"); const wr = await h.dockW();
	await key("Home"); const wh = await h.dockW(); await key("End"); const we = await h.dockW(); const iw = await ev(`innerWidth`);
	check("parity: on the dock's handle ← → change the width by 40 px; Home and End go to the limits", Math.abs(wl - w0 - 40) <= 2 && Math.abs(wr - w0) <= 2 && Math.abs(wh - (iw - 640)) <= 2 && Math.abs(we - 360) <= 2, JSON.stringify([w0, wl, wr, wh, we].map(Math.round)));
});

test("parity: modifiers and fields", mockChecks("parity: a letter with ⌘, Ctrl or Alt, or typed in a field, does nothing"), async ({ con, context, check }) => {
	const { h, key } = await envPage(con, context), { ev, wait } = con;
	// Modifiers and fields: nothing happens.
	await key("e"); await wait(300); await h.blur();
	await h.keyMod("h", 4); await h.keyMod("n", 2); await h.keyMod("w", 1);
	const afterMods = await h.viewNow();
	await ev(`(document.querySelector("#fleet-q").focus(), true)`); await key("h"); await key("z"); await key("v");
	check("parity: a letter with ⌘, Ctrl or Alt, or typed in a field, does nothing", afterMods === "environment" && (await h.viewNow()) === "environment" && (await ev(`document.querySelector("#fleet-q").value`)) === "hzv"
		&& (await con.paneShown("dock")) === true && (await h.bandNow()) === "shown", `${afterMods} · ${await ev(`document.querySelector("#fleet-q").value`)}`);
});

// X on Host, Enter in the Explain follow-up box and Enter on a report row (from their own views).
test("parity: X on Host", mockChecks("parity: X on Host opens the explanation panel for the selected band"), async ({ con, context, checkPoll }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con);
	await con.go("#theme=dark&tab=host");
	// (the old 2.6 s settle covered the Trends chart's bands: wait for the band to exist before clicking it)
	await expect.poll(() => ev(`!!document.querySelector("#hw-trends rect.ch-band.down")`), { timeout: 15_000 }).toBe(true);
	await ev(`document.querySelector("#hw-trends rect.ch-band.down").dispatchEvent(new MouseEvent("click", { bubbles: true })), true`); await wait(200); await h.blur();
	await key("x");
	// (the old 900 ms settle: the panel arrives by itself, so the check polls)
	await checkPoll("parity: X on Host opens the explanation panel for the selected band", () => ev(`document.querySelector("#ex-panel")?.dataset.key ?? ""`), (k) => /^unusual:hw\.inlet:down:\d+$/.test(k), { detail: (k) => k || "none" });
});

test("parity: explain follow-up and report row", mockChecks("parity: Enter in the Explain follow-up box sends the follow-up", "parity: Enter on a report row opens the report"), async ({ con, checkPoll }) => {
	const { ev, wait } = con, key = key120(con);
	await con.go("#theme=dark&tab=watch");
	const row = `[...document.querySelectorAll("#tab-watch .log-entry")].find((r) => r.querySelector(".feed-text")?.textContent.startsWith("sbx-alpha-03 probed"))`;
	await expect.poll(() => ev(`!!${row}?.querySelector(".ex-tag")`), { timeout: 15_000 }).toBe(true);
	await ev(`${row}.querySelector(".ex-tag").click(), true`);
	await expect.poll(() => ev(`!!document.querySelector("#ex-ask-text")`), { timeout: 15_000 }).toBe(true); // (the old 900 ms: the panel opens)
	await wait(900); // (kept: the panel's answer settles before the follow-up box takes typing, as in the old run)
	await ev(`(document.querySelector("#ex-ask-text").focus(), true)`); await con.insertText("parity follow-up"); await key("Enter");
	await checkPoll("parity: Enter in the Explain follow-up box sends the follow-up", () => ev(`window.__mock.explainLog.some((x) => x.path.endsWith("/ask") && x.body?.text === "parity follow-up")`), true);
	await ev(`document.querySelector("#ex-close")?.click(), true`); await wait(200);
	await ev(`document.querySelector("#reports tr.rep-row").focus(), true`); await key("Enter");
	await checkPoll("parity: Enter on a report row opens the report", () => ev(`!!document.querySelector("#report-view")`), true);
});

// ⌘K / Ctrl-K (Atlas Task 6): handled by shell.js before the modifier guard, so it opens the palette from anywhere, a field included.
test("parity: ⌘K / Ctrl-K", mockChecks(
	"parity: ⌘K and Ctrl-K open the command palette (Ctrl-K from the fleet search only off a Mac), nothing else moves; Esc closes it",
	"parity: ⌘K and Ctrl-K open the palette from a focused fleet row (the cursor does not move); Esc returns the focus to the row"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con);
	await con.go(ENV);
	await h.blur(); await h.keyMod("k", 4); await wait(150);
	const cmd = { shown: await ev(`!document.querySelector("#palette")?.hidden`), focus: await ev(`document.activeElement?.id ?? null`), view: await h.viewNow() };
	await key("Escape"); await wait(150);
	await ev(`(document.querySelector("#fleet-q").focus(), true)`); await h.keyMod("k", 2); await wait(150);
	const ctrl = { shown: await ev(`!document.querySelector("#palette")?.hidden`), focus: await ev(`document.activeElement?.id ?? null`), q: await ev(`document.querySelector("#fleet-q").value`) };
	// (final review D5, A11Y-10: on a Mac, Ctrl-K inside a text field keeps its own meaning, delete to the end of the line, and
	// does not open the palette; off a Mac it does. ⌘K opens it from anywhere.)
	const mac = await ev(`/^(mac|iphone|ipad)/i.test(navigator.userAgentData?.platform || navigator.platform || "")`);
	if (ctrl.shown) { await key("Escape"); await wait(150); }
	check("parity: ⌘K and Ctrl-K open the command palette (Ctrl-K from the fleet search only off a Mac), nothing else moves; Esc closes it",
		cmd.shown === true && cmd.focus === "palette-q" && cmd.view === "environment" && ctrl.shown === !mac && (mac || ctrl.focus === "palette-q") && ctrl.q === ""
		&& (await ev(`document.querySelector("#palette").hidden`)) === true && (await ev(`document.activeElement?.id ?? null`)) === "fleet-q", JSON.stringify({ cmd, ctrl }));
	// Fix round 1 (review I1): the fleet table's own key handler (fleet.js tableKeys on #fleet-body) must let ⌘K / Ctrl-K through: with
	// the focus on a row, "k" with a modifier opens the palette and the cursor stays where it was (no cursor-up, no stopped event).
	await ev(`(document.querySelector("#fleet-q").blur(), true)`);
	const fromRow = [];
	for (const mod of [4, 2]) {
		await ev(`(() => { const r = document.querySelectorAll("#fleet-body tr.vrow")[2]; r.click(); r.focus(); return true; })()`); await wait(200);
		const before = await ev(`document.activeElement?.dataset?.vm ?? null`);
		await h.keyMod("k", mod); await wait(150);
		const st = { mod, before, shown: await ev(`!document.querySelector("#palette").hidden`), focus: await ev(`document.activeElement?.id ?? null`) };
		await key("Escape"); await wait(150);
		st.back = await ev(`document.activeElement?.dataset?.vm ?? null`);
		st.cursor = await ev(`document.querySelector("#fleet-body tr.vrow.is-cursor")?.dataset.vm ?? null`);
		fromRow.push(st);
	}
	check("parity: ⌘K and Ctrl-K open the palette from a focused fleet row (the cursor does not move); Esc returns the focus to the row",
		fromRow.every((s) => !!s.before && s.shown === true && s.focus === "palette-q" && s.back === s.before && s.cursor === s.before), JSON.stringify(fromRow));
});

// The source check: every key shell.js's VIEWS and KEYMAP handle is in this test's literal (lib/ui-helpers.mjs T3_KEYS, the same
// literal the old runner kept). No page: it reads the source file.
test("parity: source check", checks("parity: every key in shell.js's VIEWS and KEYMAP is in this test's parity literal"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context });
	const src = existsSync(join(DEV, "../web/shell.js")) ? readFileSync(join(DEV, "../web/shell.js"), "utf8") : "";
	const block = (name) => { const i = src.indexOf(`export const ${name}`); if (i < 0) return ""; const j = src.indexOf("\n];", i); return j < 0 ? "" : src.slice(i, j); };
	const keysIn = [...`${block("VIEWS")}\n${block("KEYMAP")}`.matchAll(/\bkey:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`));
	const missing = [...new Set(keysIn)].filter((k) => !h.T3_KEYS.includes(k));
	check("parity: every key in shell.js's VIEWS and KEYMAP is in this test's parity literal", keysIn.length >= 30 && missing.length === 0, `${keysIn.length} keys${missing.length ? `, missing: ${missing.map((k) => JSON.stringify(k)).join(" ")}` : ""}`);
});
