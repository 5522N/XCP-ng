// p2-t6-palette.spec.mjs: ui-test.mjs 2340-2485, Atlas phase 1 Task 6: the command palette (web/palette.js; spec §4.1, §9).
// ⌘K / Ctrl-K (or the header's ⌘K button) opens a modal dialog #palette: a combobox field #palette-q over a listbox #palette-list
// whose options carry data-kind (view | action | guest | conversation). It lists views, actions, guests and conversations, never
// reviews or approvals, and links nowhere. Esc closes it and the focus goes back.
// One test per old t3section. Three old sections ran on the page the section before left ("views" after "open and close",
// "actions" after "conversations", "60 guests" after "never reviews"): each loads that page here (the palette closed, as the
// section before left it), which is all those sections read.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120, t6 } from "./p2-helpers.mjs";

const ATLAS = "#theme=atlas&tab=environment&dock=agent";
const setup = (con, context) => { const h = uiHelpers(con, { context }); return { h, ...t6(con, h), key: key120(con) }; };

test("palette: open and close", mockChecks(
	"palette: Cmd-K (and Ctrl-K, except in a Mac text field) open it with focus in the field; Esc closes and focus returns",
	"palette: the header's ⌘K button opens it (enabled, aria-haspopup dialog) and Esc gives the focus back to it"), async ({ con, context, check }) => {
	const { t6state, t6openKey, key } = setup(con, context), { ev, wait, inspTitle } = con;
	await con.go(ATLAS);
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(300); // a selection Esc must not clear
	await ev(`(document.querySelector("#focus-toggle").focus(), true)`);
	await t6openKey(4);
	const cmd = await t6state();
	await key("Tab"); await wait(100);
	const tabbed = await ev(`document.activeElement?.id ?? null`);
	await t6openKey(4); // ⌘K again while open: still open, the focus target is not re-recorded
	const again = await t6state();
	await key("Escape"); await wait(150);
	const shut = { ...(await t6state()), insp: await inspTitle() };
	await ev(`(document.querySelector("#prompt").focus(), true)`);
	const v0 = await ev(`document.querySelector("#prompt").value`);
	await t6openKey(2);
	const ctrl = await t6state();
	// (final review D5, A11Y-10: on a Mac, Ctrl-K in the composer's field is "delete to the end of the line" and opens nothing)
	const mac6 = await ev(`/^(mac|iphone|ipad)/i.test(navigator.userAgentData?.platform || navigator.platform || "")`);
	if (ctrl.shown) { await key("Escape"); await wait(150); }
	const shut2 = { ...(await t6state()), value: await ev(`document.querySelector("#prompt").value`) };
	check("palette: Cmd-K (and Ctrl-K, except in a Mac text field) open it with focus in the field; Esc closes and focus returns",
		cmd.shown && cmd.modal === "true" && cmd.label === "Command palette" && cmd.focus === "palette-q" && cmd.combo === "combobox" && cmd.ctl === "palette-list" && cmd.listbox === "listbox"
		&& tabbed === "palette-q" && again.shown && again.focus === "palette-q"
		&& !shut.shown && shut.focus === "focus-toggle" && shut.insp === "db-01"
		&& (mac6 ? !ctrl.shown && ctrl.focus === "prompt" : ctrl.shown && ctrl.focus === "palette-q") && !shut2.shown && shut2.focus === "prompt" && shut2.value === v0,
		JSON.stringify({ cmd, tabbed, again, shut, ctrl, shut2 }));
	// The header's ⌘K button opens it too (enabled, says what it opens).
	const btn = await ev(`(() => { const b = document.querySelector("#palette-btn"); return { disabled: b.disabled, label: b.getAttribute("aria-label"), pop: b.getAttribute("aria-haspopup"), text: b.textContent }; })()`);
	await ev(`(document.querySelector("#palette-btn").focus(), document.querySelector("#palette-btn").click(), true)`); await wait(150);
	const byBtn = await t6state();
	await key("Escape"); await wait(150);
	check("palette: the header's ⌘K button opens it (enabled, aria-haspopup dialog) and Esc gives the focus back to it",
		!btn.disabled && /command palette/i.test(btn.label ?? "") && btn.pop === "dialog" && btn.text === "⌘K" && byBtn.shown && byBtn.focus === "palette-q" && (await ev(`document.activeElement?.id ?? null`)) === "palette-btn",
		JSON.stringify({ btn, byBtn }));
});

test("palette: views", mockChecks("palette: 'host' lists the Host view; Enter opens it"), async ({ con, context, check }) => {
	const { h, t6state, t6opts, t6openKey, key } = setup(con, context), { wait } = con;
	await con.go(ATLAS); // (the page "open and close" left: Atlas, Environment, palette closed)
	await h.blur(); await t6openKey(4);
	await con.insertText("host"); await wait(150); // (the real typing path: Input.insertText in the old runner)
	const o = await t6opts(), st = await t6state();
	await key("Enter"); await wait(400);
	check("palette: 'host' lists the Host view; Enter opens it",
		o[0]?.kind === "view" && o[0]?.label === "Host" && o[0]?.sel === "true" && st.active === o[0]?.id && (await h.viewNow()) === "host" && !(await t6state()).shown,
		JSON.stringify({ first: o[0], active: st.active, view: await h.viewNow() }));
});

test("palette: guests", mockChecks("palette: a guest name selects that VM and opens the Inspector"), async ({ con, context, check }) => {
	const { h, t6state, t6opts, t6type, t6openKey, key } = setup(con, context), { ev, wait, dockMode, inspTitle } = con;
	await con.go(ATLAS);
	await h.blur(); await t6openKey(4); await t6type("db-02");
	const o = await t6opts();
	await key("Enter"); await wait(500);
	const after = { sel: await ev(`window.__mock.selection()?.name ?? null`), mode: await dockMode(), title: await inspTitle(), shown: (await t6state()).shown };
	// ↓ moves the active option (aria-activedescendant, aria-selected); Enter runs the one it points at.
	await t6openKey(4); await t6type("web-0");
	const o2 = await t6opts();
	await key("ArrowDown"); await wait(100);
	const st2 = await t6state(), o2b = await t6opts();
	await key("Enter"); await wait(500);
	check("palette: a guest name selects that VM and opens the Inspector",
		o[0]?.kind === "guest" && o[0]?.label === "db-02" && after.sel === "db-02" && after.mode === "inspector" && after.title === "db-02" && !after.shown
		&& o2.length >= 2 && st2.active === o2[1].id && o2b[1].sel === "true" && o2b[0].sel === "false" && (await ev(`window.__mock.selection()?.name ?? null`)) === o2[1].label,
		JSON.stringify({ first: o[0], after, o2: o2.map((x) => x.label), active: st2.active, picked: await ev(`window.__mock.selection()?.name ?? null`) }));
});

test("palette: conversations", mockChecks("palette: a conversation name opens it in the Agent dock"), async ({ con, context, check, checkPoll }) => {
	const { h, t6opts, t6type, t6openKey, key } = setup(con, context), { ev, dockMode } = con;
	await con.go("#theme=atlas&tab=environment&dock=inspector");
	await h.blur(); await t6openKey(4); await t6type("triage");
	const o = await t6opts();
	const before = await dockMode();
	await key("Enter");
	// (the old 800 ms settle: the conversation opens by itself, so the check polls)
	await checkPoll("palette: a conversation name opens it in the Agent dock", async () => ({ mode: await dockMode(), title: await ev(`document.querySelector("#conv-title")?.textContent ?? null`) }),
		(v) => before === "inspector" && o[0]?.kind === "conversation" && o[0]?.label === "triage" && v.mode === "agent" && v.title === "triage",
		{ detail: (v) => JSON.stringify({ first: o[0], before, ...v }) });
});

test("palette: actions", mockChecks("palette: actions (dock agent, dock inspector, focus mode, theme, motion) run"), async ({ con, context, check }) => {
	const { h, t6opts, t6type, t6openKey, key } = setup(con, context), { ev, wait, dockMode } = con;
	await con.go(ATLAS); // (the old page: Atlas theme, motion on, the palette closed)
	// Each action: open, type a query, the first option is the action, Enter runs it.
	const runAction = async (q) => { await h.blur(); await t6openKey(4); await t6type(q); const o = await t6opts(); await key("Enter"); await wait(300); return o[0] ?? null; };
	const got = {};
	got.insp = { o: await runAction("show the inspector"), mode: await dockMode() };
	got.agent = { o: await runAction("show the agent"), mode: await dockMode() };
	got.focusOn = { o: await runAction("focus mode"), hidden: await ev(`document.body.classList.contains("focus-workspace")`) };
	got.focusOff = { o: await runAction("focus mode"), hidden: await ev(`document.body.classList.contains("focus-workspace")`) };
	const th0 = await ev(`document.documentElement.dataset.theme`);
	got.theme = { o: await runAction("theme"), from: th0, to: await ev(`document.documentElement.dataset.theme`) };
	got.motionOff = { o: await runAction("motion"), m: await ev(`document.documentElement.dataset.motion`) };
	got.motionOn = { o: await runAction("motion"), m: await ev(`document.documentElement.dataset.motion`) };
	const kinds = Object.values(got).every((g) => g.o?.kind === "action");
	check("palette: actions (dock agent, dock inspector, focus mode, theme, motion) run",
		kinds && got.insp.mode === "inspector" && got.agent.mode === "agent" && got.focusOn.hidden === true && got.focusOff.hidden === false
		&& got.theme.from === "atlas" && got.theme.to === "light" && got.motionOff.m === "off" && got.motionOn.m === "on",
		JSON.stringify(got));
});

test("palette: never reviews", mockChecks("palette: never lists reviews or approvals: 'p-', 'approve', 'review' and a pending plan's id give no review item and no link to the broker origin"), async ({ con, context, check }) => {
	const { h, T6_PAL, t6type, t6openKey, key } = setup(con, context), { ev, wait } = con;
	await con.go(`${ATLAS}&vms=60`);
	const planId = await ev(`window.__mock.misc.approvals.pending[0]?.id ?? null`);
	await h.blur(); await t6openKey(4);
	const res = {};
	for (const q of ["p-", "approve", "approval", "review", "reviews", "deny", planId]) {
		await t6type(q);
		res[q] = await ev(`(() => { const p = ${T6_PAL}; const opts = [...p.querySelectorAll('[role="option"]')];
			return { n: opts.length, kinds: [...new Set(opts.map((o) => o.dataset.kind))], planLike: opts.filter((o) => /^p-[a-z0-9]{10,40}$/.test(o.querySelector(".pal-label")?.textContent ?? "")).length,
				links: p.querySelectorAll("a, [href]").length, broker: /8471|localhost/.test(p.innerHTML) }; })()`);
	}
	await key("Escape"); await wait(150);
	const okKinds = (r) => r.kinds.every((k) => ["view", "action", "guest", "conversation"].includes(k));
	check("palette: never lists reviews or approvals: 'p-', 'approve', 'review' and a pending plan's id give no review item and no link to the broker origin",
		!!planId && Object.values(res).every((r) => okKinds(r) && r.planLike === 0 && r.links === 0 && !r.broker) && res[planId].n === 0
		&& !res["approve"].kinds.includes("review") && res["p-"].kinds.every((k) => k === "guest" || k === "conversation" || k === "view" || k === "action"),
		JSON.stringify({ planId, res }));
});

test("palette: 60 guests", mockChecks("palette: with #vms=60 all 60 guests are reachable"), async ({ con, context, check }) => {
	const { h, t6openKey, key } = setup(con, context), { ev, wait } = con;
	await con.go(`${ATLAS}&vms=60`); // (the old section ran on the #vms=60 page "never reviews" left, palette closed)
	// Every guest is reachable by typing its name: its option is listed (the cap is 50 options).
	const names = await con.rowNames();
	await h.blur(); await t6openKey(4);
	const miss = await ev(`(() => { const names = ${JSON.stringify(names)}, i = document.querySelector("#palette-q"), miss = [];
		for (const n of names) { i.value = n; i.dispatchEvent(new Event("input", { bubbles: true }));
			const hit = [...document.querySelectorAll('#palette-list [role="option"][data-kind="guest"]')].some((o) => o.querySelector(".pal-label")?.textContent === n);
			if (!hit) miss.push(n); }
		i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true }));
		return miss; })()`);
	const capped = await ev(`document.querySelectorAll('#palette-list [role="option"]').length`);
	await key("Escape"); await wait(150);
	check("palette: with #vms=60 all 60 guests are reachable", names.length === 60 && miss.length === 0 && capped <= 50, `${names.length} names · missing: ${miss.join(",") || "none"} · empty query lists ${capped}`);
});

test("palette: guests before the fleet was shown", mockChecks("palette: guests are listed even when the console started on another view (the palette reads the fleet model itself)"), async ({ con, context, check }) => {
	const { h, t6opts, t6type, t6openKey, key } = setup(con, context), { ev, wait } = con;
	// Started on Host, the fleet model may not be loaded yet: the palette loads it and lists the guests.
	await con.go("#theme=atlas&tab=host&dock=agent");
	const vms0 = await ev(`window.__mock.apiCount("/api/view/vms")`); // 0 here: nothing on Host reads the VM list at start
	await h.blur(); await t6openKey(4); await t6type("db-01"); await wait(1500); await t6type("db-01"); // (1.5 s: the palette's own fleet read)
	const o = await t6opts(), vms1 = await ev(`window.__mock.apiCount("/api/view/vms")`);
	await key("Escape"); await wait(150);
	check("palette: guests are listed even when the console started on another view (the palette reads the fleet model itself)",
		vms0 === 0 && vms1 >= 1 && o.some((x) => x.kind === "guest" && x.label === "db-01"), JSON.stringify({ vms0, vms1, o: o.slice(0, 4) }));
});
