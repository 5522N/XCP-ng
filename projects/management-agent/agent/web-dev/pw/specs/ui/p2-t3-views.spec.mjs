// p2-t3-views.spec.mjs: ui-test.mjs 1553-1710, Atlas phase 1 Task 3: the header's views and More menu, the account menu, the
// stored view, and the Environment view (the band's legend, 1440 x 920, collapse and full height, the selection, the band handle).
// One test per old t3section; each loads its own page (the old sections each began with their own go()).
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120 } from "./p2-helpers.mjs";

test("views and menus", mockChecks(
	"views: every primary view and every More item opens by click and by its key, and body[data-tab] says which",
	"views: the header lists Environment, Fleet, Signals, Host, Watch; More holds Network, Backups, Log, Digest, Audit, Memory with their key hints",
	"views: More items open directly by key without opening the menu",
	"views: Signals is a placeholder that says when it arrives",
	"menus: More and the account menu are disclosure buttons (aria-expanded); Esc closes them, focus returns to the button and the selection stays",
	"account menu: Passkeys, density (compact | default) and Sign out"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait, inspTitle } = con, key = key120(con), { viewNow, blur } = h;
	await con.go("#theme=dark&tab=environment&dock=agent");
	// (the loops below keep the old runner's small waits: each step's reads are intermediate values that feed one check)
	const bad = [];
	for (const [id, k, more] of h.T3_VIEWS) {
		await key(id === "host" ? "f" : "h"); await wait(200); // start from another view
		if (more) { await ev(`document.querySelector("#more-btn").click(), true`); await wait(100); }
		await ev(`document.querySelector('.tabs.views [data-tab="${id}"]').click(), true`); await wait(300);
		const byClick = await viewNow(), menuShut = await ev(`document.querySelector("#more-menu")?.hidden ?? null`);
		await key(id === "host" ? "f" : "h"); await wait(200); await blur();
		await key(k); await wait(300);
		const byKey = await viewNow();
		if (byClick !== id || byKey !== id || menuShut !== true) bad.push(`${id}: click ${byClick}, key ${byKey}, menu shut ${menuShut}`);
	}
	check("views: every primary view and every More item opens by click and by its key, and body[data-tab] says which", bad.length === 0, bad.join(" | ") || "11 views");
	const primary = await ev(`[...document.querySelectorAll(".tabs.views > .nav-item[data-tab]")].map((b) => b.dataset.tab).join()`);
	const inMore = await ev(`[...document.querySelectorAll("#more-menu [data-tab]")].map((b) => b.dataset.tab + ":" + (b.querySelector(".kbd")?.textContent ?? "")).join()`);
	check("views: the header lists Environment, Fleet, Signals, Host, Watch; More holds Network, Backups, Log, Digest, Audit, Memory with their key hints",
		primary === "environment,fleet,signals,host,watch" && inMore === "network:[N],backups:[B],log:[L],digest:[D],audit:[A],memory:[M]", `${primary} · ${inMore}`);
	const badKey = [];
	for (const [id, k] of h.T3_VIEWS.filter((v) => v[2])) {
		await key("h"); await wait(150); await blur(); await key(k); await wait(250);
		const st = { view: await viewNow(), menu: await ev(`document.querySelector("#more-menu")?.hidden ?? null`), exp: await ev(`document.querySelector("#more-btn")?.getAttribute("aria-expanded") ?? null`), on: await ev(`document.querySelector("#more-btn")?.classList.contains("active") ?? null`) };
		if (st.view !== id || st.menu !== true || st.exp !== "false" || st.on !== true) badKey.push(`${id} ${JSON.stringify(st)}`);
	}
	check("views: More items open directly by key without opening the menu", badKey.length === 0, badKey.join(" | ") || "6 items");
	check("views: Signals is a placeholder that says when it arrives", (await ev(`/Signals arrives in a later phase/.test(document.querySelector("#tab-signals")?.textContent ?? "")`)) === true);
	// Menus are disclosure buttons: aria-expanded, Esc closes and gives focus back to the button (and never clears the selection).
	await key("e"); await wait(300);
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(300);
	const menus = [];
	for (const [btn, menu] of [["more-btn", "more-menu"], ["account-btn", "account-menu"]]) {
		await ev(`(document.querySelector("#${btn}").focus(), document.querySelector("#${btn}").click(), true)`); await wait(150);
		const open = { exp: await ev(`document.querySelector("#${btn}").getAttribute("aria-expanded")`), shown: await ev(`!document.querySelector("#${menu}").hidden`), inside: await ev(`!!document.activeElement?.closest("#${menu}")`) };
		await key("Escape"); await wait(150);
		const shut = { exp: await ev(`document.querySelector("#${btn}").getAttribute("aria-expanded")`), hidden: await ev(`document.querySelector("#${menu}").hidden`), focus: await ev(`document.activeElement?.id ?? null`) };
		menus.push({ btn, open, shut });
	}
	check("menus: More and the account menu are disclosure buttons (aria-expanded); Esc closes them, focus returns to the button and the selection stays",
		menus.every((m) => m.open.exp === "true" && m.open.shown && m.open.inside && m.shut.exp === "false" && m.shut.hidden && m.shut.focus === m.btn) && (await inspTitle()) === "db-01", JSON.stringify(menus) + ` · ${await inspTitle()}`);
	await ev(`(document.querySelector("#account-btn").click(), true)`); await wait(100);
	check("account menu: Passkeys, density (compact | default) and Sign out", (await ev(`(() => { const m = document.querySelector("#account-menu"); return !!m.querySelector("a.acct-passkeys") && m.querySelectorAll('.seg-opt[data-density]').length === 2 && !!m.querySelector("#logout"); })()`)) === true);
});

test("stored view", mockChecks("views: a stored vmh-tab of 3d opens Environment; a fresh preference opens Environment"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev } = con;
	// The stored view: an old "3d" opens Environment; no stored view (a fresh preference) opens Environment too. No hash, so the
	// mock-up's scripted view writes nothing and the console reads the stored value itself. (A test's first page is about:blank,
	// where localStorage is refused: the mock-up is loaded once first, as the old runner always had a page loaded.)
	await con.go("", { ready: false });
	await ev(`(localStorage.setItem("vmh-tab", "3d"), true)`); await con.go("", { query: "t3=stored" });
	const from3d = await h.viewNow();
	await ev(`(localStorage.removeItem("vmh-tab"), true)`); await con.go("", { query: "t3=fresh" });
	check("views: a stored vmh-tab of 3d opens Environment; a fresh preference opens Environment", from3d === "environment" && (await h.viewNow()) === "environment", `3d → ${from3d}, fresh → ${await h.viewNow()}`);
});

test("the band's legend", mockChecks("environment: the legend is closed in the band and open at full height"), async ({ con, check }) => {
	const { ev, wait } = con;
	// The band's legend starts closed (open, it covered half the scene and took the clicks meant for the blocks under it); at full
	// height it is open, as the old 3D tab's was, and each size remembers its own choice.
	await con.go("#theme=atlas&tab=environment&dock=agent");
	const inBand = { hidden: await ev(`document.querySelector("#s3-legend").hidden`), pressed: await ev(`document.querySelector("#s3-legend-btn").getAttribute("aria-pressed")`) };
	await ev(`document.querySelector("#s3-full").click(), true`); await wait(500);
	const atFull = { hidden: await ev(`document.querySelector("#s3-legend").hidden`), pressed: await ev(`document.querySelector("#s3-legend-btn").getAttribute("aria-pressed")`) };
	await ev(`document.querySelector("#s3-full").click(), true`); await wait(300);
	check("environment: the legend is closed in the band and open at full height", inBand.hidden === true && inBand.pressed === "false" && atFull.hidden === false && atFull.pressed === "true", JSON.stringify({ inBand, atFull }));
});

test("environment at 1440 x 920", mockChecks("environment: at 1440 x 920 at least eight fleet rows are fully visible below the scene band"), async ({ con, page, context, checkPoll }) => {
	const h = uiHelpers(con, { context }), { ev } = con;
	// Environment at the size the spec names: the scene band above, and at least eight fleet rows wholly visible below it.
	await page.setViewportSize({ width: 1440, height: 920 }); // (the old Emulation.setDeviceMetricsOverride)
	await con.go("#theme=atlas&tab=environment&dock=agent");
	const lay = () => ev(`(() => { const b = document.querySelector("#tab-3d").getBoundingClientRect(), sc = document.querySelector("#fleet-scroll").getBoundingClientRect(), head = document.querySelector("#fleet-scroll thead").getBoundingClientRect();
		const rows = [...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.getBoundingClientRect()).filter((r) => r.top >= Math.max(sc.top, head.bottom) - 0.5 && r.bottom <= sc.bottom + 0.5 && r.height > 0);
		return { band: [Math.round(b.top), Math.round(b.bottom)], scroll: [Math.round(sc.top), Math.round(sc.bottom)], rows: rows.length, below: rows.every((r) => r.top >= b.bottom), canvas: !!document.querySelector("#s3-stage canvas") }; })()`);
	// (the old 4.5 s settle: the canvas arrives by itself, so the check polls)
	await checkPoll("environment: at 1440 x 920 at least eight fleet rows are fully visible below the scene band", async () => ({ ...(await lay()), bandNow: await h.bandNow() }),
		(l) => l.rows >= 8 && l.below && l.band[1] - l.band[0] >= 200 && l.canvas && l.bandNow === "shown", { detail: (l) => JSON.stringify(l) });
});

test("environment band and selection", mockChecks(
	"environment: V collapses the band (the scene stops: no frame drawn for 3 s, stats unchanged) and V shows it again",
	"environment: while the band is collapsed the scene asks for no vm-stats (it polled before V)",
	"environment: the scene's 'full height' button gives it the whole workspace (the fleet steps aside) and gives the fleet back",
	"environment: selecting a row selects the same VM in the scene (its button aria-pressed)"), async ({ con, context, check }) => {
	test.setTimeout(120_000);
	const h = uiHelpers(con, { context }), { ev, wait, paneShown } = con, key = key120(con), { bandNow, t3stats } = h;
	// (Fix round 1: sim=1, so the scene is drawing frames (particles fly) and polling before V; the check then proves both stop.)
	await con.go("#theme=dark&tab=environment&dock=agent&sim=1");
	await h.blur();
	const vmStats = () => ev(`window.__mock.apiCount("/api/view/vm-stats")`);
	// Before: frames are being drawn (the stats line changes) and the scene polls vm-stats (one 10 s tick at least). The waits here all
	// MEASURE time (frames drawn or not drawn over a span, polls counted over a span): kept as the old runner had them.
	const b0 = await t3stats(); const c0 = await vmStats(); await wait(12_000); const b1 = await t3stats(); const c1 = await vmStats();
	await key("v"); await wait(1500);
	const hidden = { band: await bandNow(), shown: await paneShown("tab-3d"), fleet: await paneShown("fleet-scroll") };
	const s1 = await t3stats(); const c2 = await vmStats(); await wait(3000); const s2 = await t3stats(); await wait(9500); const c3 = await vmStats();
	await key("v"); await wait(2500);
	const s3a = await t3stats();
	const got = { hidden, drawingBefore: b0 !== b1, polledBefore: c1 - c0, same: s1 === s2, polledCollapsed: c3 - c2, after: await bandNow(), moved: s3a !== s2 };
	check("environment: V collapses the band (the scene stops: no frame drawn for 3 s, stats unchanged) and V shows it again",
		hidden.band === "collapsed" && hidden.shown === false && hidden.fleet === true && got.drawingBefore && s1 !== null && s1 === s2 && (await bandNow()) === "shown" && (await paneShown("tab-3d")) === true && s3a !== s2,
		JSON.stringify(got));
	check("environment: while the band is collapsed the scene asks for no vm-stats (it polled before V)", got.polledBefore > 0 && got.polledCollapsed === 0, JSON.stringify(got));
	await ev(`document.querySelector("#s3-full").click(), true`); await wait(600);
	const full = { band: await bandNow(), fleet: await paneShown("fleet-scroll"), pressed: await ev(`document.querySelector("#s3-full").getAttribute("aria-pressed")`) };
	await ev(`document.querySelector("#s3-full").click(), true`); await wait(600);
	check("environment: the scene's 'full height' button gives it the whole workspace (the fleet steps aside) and gives the fleet back",
		full.band === "full" && full.fleet === false && full.pressed === "true" && (await bandNow()) === "shown" && (await paneShown("fleet-scroll")) === true, JSON.stringify(full));
	// Selecting a row selects the same guest in the scene: its label button is pressed, no other is.
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(600);
	const pressed = await ev(`[...document.querySelectorAll(".s3-lbl.vm[aria-pressed='true']")].map((b) => b.querySelector(".n")?.textContent).join()`);
	const notPressed = await ev(`[...document.querySelectorAll(".s3-lbl.vm")].filter((b) => b.getAttribute("aria-pressed") === "false").length`);
	check("environment: selecting a row selects the same VM in the scene (its button aria-pressed)", pressed === "db-01" && notPressed >= 28 && (await ev(`document.querySelector("#s3-card").hidden`)) === true, `${pressed} · ${notPressed} not pressed`);
});

test("environment band handle", mockChecks(
	"environment: the band's height can be dragged and is remembered across a reload",
	"environment: ↓ and ↑ on the band handle change the height by 40 px; Home and End go to the limits (160 px; the fleet keeps 240 px)",
	"environment: double-click on the band handle resets it to 36 %"), async ({ con, page, context, check, checkPoll }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con);
	// Fix round 1 (ruling T3-b, spec §4.2: the band is resizable): a separator under the band, dragged or moved by keys, remembered
	// in vmh-env-band-h; a double-click resets the default (36 % of the workspace's height, 200-480 px). The hash resets it (bh=).
	await con.go("#theme=dark&tab=environment&dock=agent");
	const bandH = () => ev(`Math.round(document.querySelector("#tab-3d").getBoundingClientRect().height)`);
	const def = await ev(`Math.round(Math.min(480, Math.max(200, (innerHeight - 56) * 0.36)))`);
	const h0 = await bandH();
	const hp = await ev(`(() => { const r = document.querySelector("#env-handle")?.getBoundingClientRect(); return r && r.width > 0 ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`);
	if (hp) {
		// (the old Input.dispatchMouseEvent pressed / moved in 20 px steps / released)
		await page.mouse.move(hp[0], hp[1]); await page.mouse.down();
		for (let d = 20; d <= 100; d += 20) await page.mouse.move(hp[0], hp[1] + d);
		await page.mouse.up(); await wait(300);
	}
	const h1 = await bandH();
	await con.go("", { query: "t3=bandh" }); // no hash: the stored height is what loads
	const h2 = await bandH(), stored = await ev(`localStorage.getItem("vmh-env-band-h")`);
	const aria = await ev(`document.querySelector("#env-handle")?.getAttribute("aria-valuenow") ?? null`);
	check("environment: the band's height can be dragged and is remembered across a reload",
		!!hp && Math.abs(h0 - def) <= 2 && Math.abs(h1 - h0 - 100) <= 3 && Math.abs(h2 - h1) <= 2 && Number(stored) === h1 && Number(aria) === h1, JSON.stringify({ def, h0, h1, h2, stored, aria }));
	await ev(`document.querySelector("#env-handle").focus(), true`);
	await key("ArrowDown"); const kd = await bandH(); await key("ArrowUp"); const ku = await bandH();
	await key("Home"); const kh = await bandH(); await key("End"); const ke = await bandH();
	const room = await ev(`Math.round(document.querySelector("#workspace").getBoundingClientRect().height)`);
	check("environment: ↓ and ↑ on the band handle change the height by 40 px; Home and End go to the limits (160 px; the fleet keeps 240 px)",
		Math.abs(kd - h2 - 40) <= 2 && Math.abs(ku - h2) <= 2 && Math.abs(kh - 160) <= 2 && Math.abs(ke - (room - 240)) <= 3 && (await h.viewNow()) === "environment", JSON.stringify({ h2, kd, ku, kh, ke, room }));
	await ev(`document.querySelector("#env-handle").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), true`);
	// (the old 300 ms settle: the reset arrives by itself, so the check polls)
	await checkPoll("environment: double-click on the band handle resets it to 36 %", async () => ({ h: await bandH(), stored: await ev(`localStorage.getItem("vmh-env-band-h")`) }),
		(v) => Math.abs(v.h - def) <= 2 && v.stored === "null", { detail: (v) => `${v.h} vs ${def} · stored ${v.stored}` });
});
