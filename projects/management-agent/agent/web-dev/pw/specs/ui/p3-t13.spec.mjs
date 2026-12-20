// p3-t13.spec.mjs: ui-test.mjs 4240-4320, Task 13: immutable-id chips and "find <name>" (spec §12, review 001-01: find, not
// identity). An agent entry's p-… and m… ids are chips (the reviews tray on the CURRENT broker record; the Memory tab on that entry);
// a fleet name is followed once per entry by a labelled "find <name>" button that only types the name into the fleet search.
// Entries are injected with the mock's streamRun (a durable assistant entry, as a run would save it).
//
// The runner's sections followed one another on one page; here each test makes its own precondition: "chips: memory chips" and
// "find: a name gone from the fleet" inject the same entry on a fresh page (the runner read the entry the section before had made),
// and "chips: the activity strip stays inert" opens ops itself.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";

const T13_DONE = "p-t13done00001";
const t13body = (id) => `document.querySelector('#transcript [data-id="' + ${id} + '"] .body')`;
const T13_TEXT = `Reboot db-01 under p-7f31aa00bb; the earlier ${T13_DONE} has finished. See m4 for the pattern. db-01 is named twice, web-03 once, and \`p-7f31aa00bb\` in code is not a chip.`;

/** The runner's t13entry: add one assistant entry to ops and return its id (the newest agent entry once it lands). Its 700 ms
 *  settle became a poll on the newest agent entry carrying the text's first words. */
function t13(con, p) {
	const { ev } = con;
	return async (text) => {
		await ev(`window.__mock.streamRun("ops", ${JSON.stringify([{ at: 0, entries: [{ role: "assistant", text }] }])})`);
		const head = text.slice(0, 24);
		await p.until(() => ev(`([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.querySelector(".body")?.textContent ?? "").startsWith(${JSON.stringify(head)})`), (v) => v === true);
		return ev(`Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0)`);
	};
}

test("chips: plan chips", mockChecks(
	"chips: the entry's ids are chip buttons (code spans excluded)",
	"chips: a pending plan chip opens the tray on its card; a finished plan's chip says it is no longer pending with its status"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h), t13entry = t13(con, p);
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await h.t9ops();
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: ${JSON.stringify(T13_DONE)}, verb: "snapshot_create", status: "done", summary: "T13 snapshot web-02", created: new Date().toISOString(), decision: { at: new Date().toISOString() } }), true)`);
	const id = await t13entry(T13_TEXT);
	const chips = await ev(`[...${t13body(id)}.querySelectorAll(".rt-chip")].map((b) => b.tagName + ":" + b.dataset.kind + ":" + b.textContent).join()`);
	check("chips: the entry's ids are chip buttons (code spans excluded)", chips === `BUTTON:plan:p-7f31aa00bb,BUTTON:plan:${T13_DONE},BUTTON:memory:m4`, chips);
	const A = `(() => { const t = ${h.T5_TRAY}; const c = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); return { open: !t.hidden, focused: !!c && document.activeElement === c, note: t.querySelector(".reviews-note")?.textContent ?? "" }; })()`;
	await ev(`${t13body(id)}.querySelector('.rt-chip[data-kind="plan"]').click(), true`);
	const a = await p.read(1500, () => ev(A), (x) => x.open && x.focused); // (the runner's 1500 ms)
	await p.key("Escape"); await con.wait(150);
	await p.until(() => ev(`${h.T5_TRAY}.hidden`), (v) => v === true);
	await ev(`[...${t13body(id)}.querySelectorAll('.rt-chip[data-kind="plan"]')][1].click(), true`);
	const b = await p.read(1500, () => ev(`(() => { const t = ${h.T5_TRAY}; return { open: !t.hidden, note: t.querySelector(".reviews-note")?.textContent ?? "" }; })()`), (x) => x.open && x.note !== ""); // (the runner's 1500 ms)
	check("chips: a pending plan chip opens the tray on its card; a finished plan's chip says it is no longer pending with its status",
		a.open && a.focused && a.note === "" && b.open && b.note === `${T13_DONE} is no longer pending (done)`, JSON.stringify({ a, b }));
	await p.key("Escape"); await con.wait(150);
});

test("chips: memory chips", mockChecks("chips: a memory chip opens the Memory tab on that entry"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h), t13entry = t13(con, p);
	// (precondition, the runner's previous section: ops open with the T13 entry as its newest agent entry)
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await h.t9ops();
	await t13entry(T13_TEXT);
	const id = await ev(`Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0)`);
	await ev(`${t13body(id)}.querySelector('.rt-chip[data-kind="memory"]').click(), true`);
	const m = await p.until(() => ev(`(() => ({ tab: document.body.dataset.tab, focus: document.activeElement?.dataset?.id ?? null, marked: document.querySelector('#memory .mem-entry.is-focus')?.dataset.id ?? null }))()`),
		(x) => x.tab === "memory" && x.focus === "m4" && x.marked === "m4"); // (the runner's 1500 ms)
	check("chips: a memory chip opens the Memory tab on that entry", m.tab === "memory" && m.focus === "m4" && m.marked === "m4", JSON.stringify(m));
});

test("find: the fleet search", mockChecks(
	"find: one labelled button per fleet name per entry ('find db-01', 'find web-03'), none for the second db-01",
	"find: 'find db-01' types db-01 into the fleet search and selects nothing",
	"find: a VM name never becomes a selecting chip"), async ({ con, context, check }) => {
	// From another view, with a guest selected and another ticked, the dock on the Agent: find changes the search and the view only.
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h), t13entry = t13(con, p);
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await h.t9ops();
	await ev(`document.querySelector('tr.vrow[data-vm="web-01"]').click(), true`);
	await p.until(() => ev(`window.__mock.selection()?.name ?? null`), (v) => v === "web-01"); // (the runner's 300 ms)
	await ev(`document.querySelector('tr.vrow[data-vm="web-02"] input[type=checkbox]')?.click(), true`); await wait(200); // (the runner's settle: the tick)
	await ev(`document.querySelector("#dock-agent-btn")?.click(), true`); await wait(200); // (the runner's settle: the Agent pane)
	await ev(`(window.__t13open = window.__mock.selection()?.name ?? null, true)`);
	await ev(`(document.activeElement?.blur(), true)`); await p.key("w");
	await p.until(h.viewNow, (v) => v === "watch"); await wait(300); // (the runner's 600 ms: the Watch view is drawn)
	const id = await t13entry(T13_TEXT);
	const before = await ev(`({ sel: window.__mock.selection()?.name ?? null, dock: document.body.dataset.dockMode, ticks: [...document.querySelectorAll("#fleet-body tr.vrow[aria-selected=true]")].map((r) => r.dataset.vm).join(), open: document.querySelector("#fleet-body tr.vrow.is-open")?.dataset.vm ?? null, tab: document.body.dataset.tab })`);
	const finds = await ev(`[...${t13body(id)}.querySelectorAll(".rt-find")].map((b) => b.textContent + "|" + b.getAttribute("aria-label")).join()`);
	await ev(`${t13body(id)}.querySelector('.rt-find[data-name="db-01"]').click(), true`);
	const AFTER = `({ sel: window.__mock.selection()?.name ?? null, dock: document.body.dataset.dockMode, ticks: [...document.querySelectorAll("#fleet-body tr.vrow[aria-selected=true]")].map((r) => r.dataset.vm).join(), open: document.querySelector("#fleet-body tr.vrow.is-open")?.dataset.vm ?? null, tab: document.body.dataset.tab, q: document.querySelector("#fleet-q")?.value ?? null, rows: [...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm).join() })`;
	const after = await p.read(1200, () => ev(AFTER), (x) => x.q === "db-01" && /^db-01(,|$)/.test(x.rows) && (x.tab === "fleet" || x.tab === "environment")); // (the runner's 1200 ms)
	check("find: one labelled button per fleet name per entry ('find db-01', 'find web-03'), none for the second db-01",
		finds === "find db-01|find db-01 in the fleet search,find web-03|find web-03 in the fleet search", finds);
	// (ticks and the open row are read again once the search is cleared: the filtered table does not show web-01 or web-02)
	await ev(`(() => { const q = document.querySelector("#fleet-q"); q.value = ""; q.dispatchEvent(new Event("input")); return true; })()`);
	await p.until(con.rowNames, (r) => r.includes("web-01") && r.includes("web-02")); // (the runner's 300 ms: the whole table again)
	const cleared = await ev(`({ ticks: [...document.querySelectorAll("#fleet-body tr.vrow[aria-selected=true]")].map((r) => r.dataset.vm).join(), open: document.querySelector("#fleet-body tr.vrow.is-open")?.dataset.vm ?? null })`);
	check("find: 'find db-01' types db-01 into the fleet search and selects nothing",
		before.tab === "watch" && after.q === "db-01" && /^db-01(,|$)/.test(after.rows) && (after.tab === "fleet" || after.tab === "environment")
		&& after.sel === before.sel && after.sel === "web-01" && after.dock === before.dock && cleared.ticks === before.ticks && before.ticks.includes("web-02") && cleared.open === before.open,
		JSON.stringify({ before, after, cleared }));
	// a VM name is never a selecting chip: no chip carries a VM name, the name's own text is no control, every name control says "find"
	const v = await ev(`(() => { const b = ${t13body(id)}; const names = ["db-01", "web-03"];
		const chipNames = [...b.querySelectorAll(".rt-chip")].filter((c) => names.includes(c.textContent)).length;
		const ctl = [...b.querySelectorAll("button, a, [role=button], [tabindex]")].filter((c) => names.some((n) => c.textContent.includes(n)));
		return { chipNames, odd: ctl.filter((c) => !c.classList.contains("rt-find") || !/^find /.test(c.textContent)).map((c) => c.outerHTML.slice(0, 80)) }; })()`);
	check("find: a VM name never becomes a selecting chip", v.chipNames === 0 && v.odd.length === 0, JSON.stringify(v));
});

test("find: a name gone from the fleet", mockChecks("find: a name no longer in the fleet stays plain text after a refresh"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h), t13entry = t13(con, p);
	// (precondition, the runner's previous section: ops open with the T13 entry, naming db-01 and web-03, as its newest agent entry)
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await h.t9ops();
	await t13entry(T13_TEXT);
	const id = await ev(`Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0)`);
	const had = await ev(`!!${t13body(id)}.querySelector('.rt-find[data-name="web-03"]')`);
	await ev(`window.__mock.removeVm("web-03")`); await h.t5wake(2500);
	const gone = await ev(`(() => { const b = ${t13body(id)}; return { btn: !!b.querySelector('.rt-find[data-name="web-03"]'), text: b.textContent.includes("web-03"), db: !!b.querySelector('.rt-find[data-name="db-01"]') }; })()`);
	const id2 = await t13entry("A newer answer still names web-03 and db-01.");
	const fresh = await ev(`[...${t13body(id2)}.querySelectorAll(".rt-find")].map((b) => b.dataset.name).join()`);
	check("find: a name no longer in the fleet stays plain text after a refresh", had && !gone.btn && gone.text && gone.db && fresh === "db-01", JSON.stringify({ had, gone, fresh }));
});

test("chips: the activity strip stays inert", mockChecks("chips: the activity strip's partial has no chips and no find buttons"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await h.t9ops();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working on db-01 under p-7f31aa00bb, see m4" }])`);
	const s = await p.until(() => ev(`(() => { const p = document.querySelector("#act-partial"); return { text: p?.textContent ?? "", controls: p ? p.querySelectorAll("button, a").length : -1 }; })()`),
		(x) => x.text.includes("p-7f31aa00bb")); // (the runner's 600 ms: the partial is drawn)
	check("chips: the activity strip's partial has no chips and no find buttons", s.text.includes("p-7f31aa00bb") && s.text.includes("db-01") && s.controls === 0, JSON.stringify(s));
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`);
});
