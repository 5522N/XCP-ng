// p1-style.spec.mjs: ui-test.mjs lines 1372-1552 (as last changed at 142db0a): Task 7, the Intersect house style audited on
// computed styles in all three themes (atlas, dark, light) over the views the owner looks at most (STYLE_VIEWS: 18 views, each
// from a fresh navigation with an explicit theme, some opened by an action), the coloured status words, and the file check that
// web/*.js holds no literal colours.
//
// Each style check is ONE verdict over every theme and view (the runner gathered offenders across all 54 loads, then checked
// once), so the audit is one test that walks the loads in order; the file check is a test of its own (no page).
import { test, checks, mockChecks, expect } from "../../lib/fixtures.mjs";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { STYLE_AUDIT, STYLE_RULES } from "./p1-style-audit.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "web");
// Atlas Task 15: four more views, each opened by an action after the navigation (a click; the third element is evaluated in the
// page): the reviews tray open, the Agent dock on the "rich" fixture conversation (every construct, the hostile entry, a long code
// block, a tool card and its result opened, so the highlighted spans are on show), the command palette open, the Agent dock on the
// "charts" conversation (its chart frames drawn, the fallback shown), the More menu open.
const T15_RICH_OPEN = `(() => { for (const d of document.querySelectorAll("#transcript details")) d.open = true; document.querySelector('#transcript [data-id="4"]')?.scrollIntoView({ block: "start" }); return true; })()`;
const STYLE_VIEWS = [["fleet", "tab=fleet"], ["inspector-history", "tab=fleet&vm=web-01&itab=history"], ["inspector-overview", "tab=fleet&vm=db-01&itab=overview"], ["host", "tab=host"], ["watch", "tab=watch"], ["report", "tab=watch&report=r-mio0a1b20"], ["digest", "tab=digest"], ["network", "tab=network"], ["audit", "tab=audit"], ["memory", "tab=memory"],
	["tray-open", "tab=fleet&dock=agent", `(document.querySelector("#reviews-btn").click(), true)`],
	["agent-rich", "tab=fleet&dock=agent&conv=rich", T15_RICH_OPEN],
	["palette-open", "tab=fleet&dock=agent", `(document.querySelector("#palette-btn").click(), true)`],
	// Fix round 1 (ruling T15-c a): the tool card and its result CLOSED (their summary lines), and the compaction card closed.
	["agent-rich-closed", "tab=fleet&dock=agent&conv=rich", `(document.querySelector('#transcript [data-id="4"] details.call')?.scrollIntoView({ block: "center" }), true)`],
	["agent-ops-closed", "tab=fleet&dock=agent&conv=ops", `(document.querySelector("#transcript .msg.compaction")?.scrollIntoView({ block: "center" }), true)`],
	["agent-charts", "tab=fleet&dock=agent&conv=charts", `(async () => { for (const id of [2, 3, 4]) { document.querySelector('#transcript [data-id="' + id + '"]')?.scrollIntoView({ block: "center" }); await new Promise((r) => setTimeout(r, 600)); } return true; })()`],
	["more-open", "tab=fleet&dock=agent&conv=ops", `(document.querySelector("#more-btn").click(), true)`],
	// Final review D3 (A11Y-11): a context chip on show (web-03 ticked, "ask the agent"), so its × is in the contrast audit; the
	// chip is removed again after the audit (below), so later sections start with an empty context.
	["ctx-chip", "tab=fleet&dock=agent&conv=ops", `(document.querySelector('tr.vrow[data-vm="web-03"] input').click(), [...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent)).click(), true)`]];


test("style: the Intersect house style in all three themes over the style views", mockChecks(
	"style: no box-shadow on any element of the console chrome",
	"style: no element with font-weight above 500",
	"style: every th, button and .label computes to JetBrains Mono",
	"style: at most one element per view has the accent background",
	"style: numeric cells use tabular-nums",
	"style: all three themes (atlas, dark, light): every text element meets 4.5:1 against its background",
	"style: dark and light show success, warning and error words in their status text colour, atlas its warning and error words (covered by the contrast audit)",
	"style: status text colours are the tokens in dark and atlas and darker mixes of them in light",
	"style: atlas gives success and info no colour of their own (both are --ink-2) and warning and error differ from it"), async ({ con, page, check }) => {
	test.setTimeout(400_000); // 54 loads in a row (3 themes x 18 views), each audited whole
	const { ev, wait } = con;
	const styleFound = Object.fromEntries(STYLE_RULES.map((r) => [r, []]));
	let atlasInk2 = ""; // atlas: "success = ink-2, info = ink-2, warning differs, error differs" as four booleans
	const colouredSeen = { atlas: {}, dark: {}, light: {} };
	for (const theme of ["atlas", "dark", "light"]) for (const [view, q, act] of STYLE_VIEWS) {
		await con.go(`#theme=${theme}&${q}`);
		// The action's paint (a tray, a palette, a menu, opened details, charts drawn while scrolled to) has no one element to poll:
		// the runner's 700 ms stays, so the audit reads the view as the runner did.
		if (act) { await ev(act); await wait(700); }
		// (Task 15: the new views as screenshots for the review, scratch only: the hook refuses an unreviewed image.)
		if (act && process.env.UI_SHOT_DIR) { mkdirSync(process.env.UI_SHOT_DIR, { recursive: true }); await page.screenshot({ path: join(process.env.UI_SHOT_DIR, `t15-style-${view}-${theme}.png`) }); }
		await ev(STYLE_AUDIT);
		for (const r of STYLE_RULES) {
			const list = await ev(`window.__style.${r}()`);
			// R3: at most ONE accent-filled button per view; every other rule allows none.
			const bad = r === "accent" ? (list.length > 1 ? list : []) : list;
			for (const x of bad) styleFound[r].push(`${view}/${theme}: ${x}`);
		}
		const col = await ev(`window.__style.coloured()`);
		// Atlas: do success and info compute to exactly --ink-2's colour (and warning, error to something else)?
		if (theme === "atlas" && !atlasInk2) atlasInk2 = await ev(`(() => { const c = (v) => { const p = document.createElement("span"); p.style.color = "var(--" + v + ")"; document.body.append(p); const x = getComputedStyle(p).color; p.remove(); return x; }; const i = c("ink-2"); return [c("success") === i, c("info") === i, c("warning") !== i, c("error") !== i].join(); })()`);
		for (const k of Object.keys(col)) { const t = (colouredSeen[theme][k] ??= { n: 0, text: col[k].text, raw: col[k].raw }); t.n += col[k].n; }
		if (view === "fleet") { // focus states: a focused input must not grow a shadow either
			// (150 ms: the focus ring's transition, measured as the runner did, before the shadows are read)
			for (const sel of ["#fleet-q", "#prompt"]) { await ev(`(document.querySelector("${sel}").focus(), true)`); await wait(150); for (const x of await ev(`window.__style.shadows()`)) styleFound.shadows.push(`${view}/${theme} (${sel} focused): ${x}`); }
			await ev(`(document.activeElement.blur(), true)`);
		}
		// (the chip is removed again and the draft store given the runner's 400 ms to save it, so the next load starts empty)
		if (view === "ctx-chip") { await ev(`(async () => { for (const b of [...document.querySelectorAll("#composer-ctx .ctx-x")]) { b.click(); await new Promise((r) => setTimeout(r, 50)); } return true; })()`); await wait(400); }
	}
	const uniq = (a) => [...new Set(a)];
	// UI_STYLE_ALL=1 prints every offender (one line each) instead of the first twelve.
	const styleCheck = (name, r) => { if (process.env.UI_STYLE_ALL) for (const x of uniq(styleFound[r])) console.log(`  ${r}: ${x}`); check(name, styleFound[r].length === 0, uniq(styleFound[r]).slice(0, 12).join(" | ") + (uniq(styleFound[r]).length > 12 ? ` … (${uniq(styleFound[r]).length})` : "")); };
	styleCheck("style: no box-shadow on any element of the console chrome", "shadows");
	styleCheck("style: no element with font-weight above 500", "weights");
	styleCheck("style: every th, button and .label computes to JetBrains Mono", "mono");
	styleCheck("style: at most one element per view has the accent background", "accent");
	styleCheck("style: numeric cells use tabular-nums", "tabular");
	styleCheck("style: all three themes (atlas, dark, light): every text element meets 4.5:1 against its background", "contrast");
	// The coloured status words are really there in every theme (so the contrast audit above covers them), dark and atlas use the
	// status tokens as they are, and light uses a colour of its own (the token mixed toward ink). In atlas success and info have
	// no colour of their own (--ink-2; the lead's ruling on open decision 3): the glyph and the word carry the state, so only the
	// warning (amber) and error (coral) words are required there, and success and info must equal --ink-2.
	check("style: dark and light show success, warning and error words in their status text colour, atlas its warning and error words (covered by the contrast audit)",
		["dark", "light"].every((t) => ["success", "warning", "error"].every((k) => (colouredSeen[t][k]?.n ?? 0) > 0)) && ["warning", "error"].every((k) => (colouredSeen.atlas[k]?.n ?? 0) > 0), JSON.stringify(colouredSeen));
	check("style: status text colours are the tokens in dark and atlas and darker mixes of them in light",
		["success", "warning", "error", "info"].every((k) => colouredSeen.dark[k]?.text === colouredSeen.dark[k]?.raw && colouredSeen.atlas[k]?.text === colouredSeen.atlas[k]?.raw && colouredSeen.light[k]?.text !== colouredSeen.light[k]?.raw), JSON.stringify(colouredSeen));
	check("style: atlas gives success and info no colour of their own (both are --ink-2) and warning and error differ from it",
		atlasInk2 === "true,true,true,true", `success=ink-2, info=ink-2, warning differs, error differs: ${atlasInk2}`);
});

test("style: no hex or rgb literal colours left in web/*.js", checks("style: no hex or rgb literal colours left in web/*.js"), async ({ check }) => {
	// Colours in the console's scripts come from the tokens at run time (getComputedStyle), never from literals. The
	// patterns: a quoted or spaced "#" followed by 3, 4, 6 or 8 hex digits and a word end (so "#fleet-q" and other id
	// selectors pass), rgb()/rgba()/hsl() with a number inside (a regex that PARSES rgba( text passes), and three.js
	// 0xRRGGBB numbers. vendor/ (three.js) is not ours and is not scanned. (A file check: no page is opened.)
	const hits = [];
	for (const f of readdirSync(WEB).filter((n) => n.endsWith(".js"))) {
		readFileSync(join(WEB, f), "utf8").split("\n").forEach((line, i) => {
			if (/["'`\s(,:]#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![\w-])/i.test(line) || /\b(?:rgba?|hsla?)\(\s*[\d.]/i.test(line) || /\b0x[0-9a-f]{6}\b/i.test(line)) hits.push(`${f}:${i + 1}`);
		});
	}
	check("style: no hex or rgb literal colours left in web/*.js", hits.length === 0, hits.join(", "));
});

// Pictures for the task reports when UI_SHOT_DIR is set (no checks: the runner took them between the audit and its verdicts).
// Scratch only: a new image is refused by the pre-commit hook until the owner reviews it.
test("style: pictures for the task reports (UI_SHOT_DIR only)", async ({ con, page }) => {
	test.skip(!process.env.UI_SHOT_DIR, "UI_SHOT_DIR not set");
	test.setTimeout(300_000);
	const { ev, wait } = con, DIR = process.env.UI_SHOT_DIR;
	mkdirSync(DIR, { recursive: true });
	const shot = (name) => page.screenshot({ path: join(DIR, name) });
	const clip = async (sel, name) => { await ev(`(document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: "start" }), true)`); await wait(300); await page.locator(sel).screenshot({ path: join(DIR, name) }); };
	for (const theme of ["dark", "light"]) {
		// Incident reports Task 6: the report view at 1440 x 900 (panel in focus mode).
		await con.go(`#theme=${theme}&tab=watch&focus=1&report=r-mio0a1b20`); await wait(800); await shot(`report-${theme}.png`);
		// Roadmap 2.2: the experiment cards: a running watch, a finished backed-out run and a finished kept run.
		await con.go(`#theme=${theme}&tab=host`); await wait(1800);
		for (const [name, sel] of [["running-watch", "#bx-run"], ["backed-out", "#bx-0"], ["kept", "#bx-1"]]) await clip(sel, `bios-${name}-${theme}.png`);
		// Roadmap 3.3: the Memory tab; roadmap 3.2: the Audit tab and the approval card with its broker-window link.
		await con.go(`#theme=${theme}&tab=memory&focus=1`); await wait(800); await shot(`memory-${theme}.png`);
		await con.go(`#theme=${theme}&tab=audit&focus=1`); await wait(800); await shot(`audit-${theme}.png`);
		await con.go(`#theme=${theme}&tab=fleet`);
		await ev(`(document.querySelector("#reviews-tray").hidden && document.querySelector("#reviews-btn").click(), true)`); await wait(200); // Atlas Task 5: the card lives in the tray
		await clip('#approvals .plan[data-plan="p-7f31aa00bb"]', `approval-card-${theme}.png`);
		// Digest Task 5 and 6b: the live view, the stored daily and weekly, each at its top and at the ambitions' sections.
		await con.go(`#theme=${theme}&tab=digest&focus=1`); await wait(1400); await shot(`digest-${theme}.png`);
		await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="daily"]').click(), true`); await wait(1200); await shot(`digest-daily-${theme}.png`);
		await ev(`document.querySelector('.dg-sec[data-key="unusual"]')?.scrollIntoView({ block: "start" }), true`); await wait(300); await shot(`digest-daily-ambitions-${theme}.png`);
		await ev(`document.querySelector('.dg-bar .seg-opt[data-kind="weekly"]').click(), true`); await wait(1400); await shot(`digest-weekly-${theme}.png`);
		await ev(`document.querySelector('.dg-sec[data-key="handled"]')?.scrollIntoView({ block: "start" }), true`); await wait(300); await shot(`digest-weekly-trends-${theme}.png`);
	}
});
