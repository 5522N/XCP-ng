// p1-dock.spec.mjs: ui-test.mjs lines 364-512 (as last changed at 142db0a): Atlas phase 1 Task 2, the workspace and the right
// dock (widths per mode, a row click, Enter, Esc, split across the 1800 px threshold, a renamed and a removed guest), then the
// second round of review fixes (the stop reason's Esc, a deleted VM, recent decisions), the conversation rail (archive, select,
// restore, new conversations, read-only incident conversations) and the mock's long-run fixture and repeated request id.
//
// The old runner went through these on one page, reloading between blocks (`#theme=dark&tab=fleet&dock=agent`, `?reload=t2a`,
// `?reload=t2b`). Each test here loads the block's own start (the hash resets the four dock preferences, as the runner relied
// on), replays only the steps its checks build on, and polls where the runner waited for a settle.
import { test, mockChecks, expect } from "../../lib/fixtures.mjs";

const START = "#theme=dark&tab=fleet&dock=agent";
const dockW = (ev) => ev(`document.querySelector("#dock")?.getBoundingClientRect().width ?? -1`);
const prefs = (ev) => ev(`JSON.stringify(["vmh-dock-mode", "vmh-dock-split", "vmh-dock-w-agent", "vmh-dock-w-insp"].map((k) => localStorage.getItem(k)))`);
const paneW = (ev, id) => ev(`document.querySelector("#${id}")?.getBoundingClientRect().width ?? -1`);
/** Wait until fn() returns the same value on two reads `ms` apart (a layout that has stopped moving); at most `timeout`. */
async function settled(fn, ms = 150, timeout = 5000) {
	let a = await fn();
	for (const t0 = Date.now(); Date.now() - t0 < timeout;) { await new Promise((r) => setTimeout(r, ms)); const b = await fn(); if (JSON.stringify(b) === JSON.stringify(a)) return b; a = b; }
	return a;
}

test("dock: Agent and Inspector widths are remembered separately", mockChecks("dock: Agent and Inspector widths are remembered separately"), async ({ con, page, check }) => {
	const { ev } = con;
	await con.go(START);
	// Widths per mode: resize the Agent's by dragging, the Inspector's by the keyboard, switch back and forth, reload.
	const hxy = await ev(`(() => { const r = document.querySelector("#dock-handle")?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + 200] : [0, 0]; })()`);
	await page.mouse.move(hxy[0], hxy[1]);
	await page.mouse.down();
	for (let d = 20; d <= 120; d += 20) await page.mouse.move(hxy[0] - d, hxy[1]);
	await page.mouse.up();
	const wA = await settled(() => dockW(ev)); // (the runner's 200 ms settle after each layout change: wait until the width holds)
	await ev(`document.querySelector("#dock-insp-btn")?.click(), true`);
	await expect.poll(con.dockShown).toBe("inspector");
	await settled(() => dockW(ev));
	await ev(`document.querySelector("#dock-handle")?.focus(), true`); await con.key("ArrowLeft"); await con.key("ArrowLeft");
	const wI = await settled(() => dockW(ev));
	await ev(`document.querySelector("#dock-agent-btn")?.click(), true`);
	await expect.poll(con.dockShown).toBe("agent");
	const wA2 = await settled(() => dockW(ev));
	await con.go("", { query: "reload=t2a" });
	const wA3 = await settled(() => dockW(ev));
	await ev(`document.querySelector("#dock-insp-btn")?.click(), true`);
	await expect.poll(con.dockShown).toBe("inspector");
	const wI3 = await settled(() => dockW(ev));
	check("dock: Agent and Inspector widths are remembered separately", wA > 0 && wI > 0 && Math.abs(wA - wI) > 20 && Math.abs(wA2 - wA) <= 2 && Math.abs(wA3 - wA) <= 2 && Math.abs(wI3 - wI) <= 2,
		`agent ${Math.round(wA)} / ${Math.round(wA2)} / ${Math.round(wA3)} · inspector ${Math.round(wI)} / ${Math.round(wI3)}`);
});

/** The runner's row click, Enter and Esc (lines 389-399): the precondition of the split block (the Inspector selected, nothing open). */
async function rowEnterEsc(con, checkPoll, check) {
	const { ev, key, inspTitle, dockMode, paneShown } = con;
	const cp = checkPoll ?? (async (_n, fn, want) => expect.poll(fn).toEqual(want));
	const rec = check ? async (n, fn, want, { detail } = {}) => check(n, (await fn()) === want, detail ? await detail() : "") : async () => {};
	await ev(`document.querySelector('tr.vrow[data-vm="web-04"]')?.click(), true`);
	// A "stays on Agent" check: settle (the selection landed), then the runner's 500 ms in which a wrong switch to the Inspector
	// would happen, then one read.
	await expect.poll(inspTitle).toBe("web-04");
	await con.wait(500);
	await rec("dock: a row click while Agent is shown selects, updates the Inspector in the background and the toggle reads 'Inspector · <name>'; the dock stays on Agent",
		async () => (await inspTitle()) === "web-04" && (await ev(`document.querySelector("#dock-insp-btn")?.textContent ?? null`)) === "Inspector · web-04" && (await dockMode()) === "agent"
			&& (await paneShown("agent-dock")) === true && (await paneShown("insp-dock")) === false && (await ev(`document.activeElement?.id`)) !== "insp-title", true,
		{ detail: async () => `title ${await inspTitle()} · toggle ${await ev(`document.querySelector("#dock-insp-btn")?.textContent ?? null`)} · mode ${await dockMode()}` });
	await ev(`document.querySelector('tr.vrow[data-vm="web-04"]')?.focus(), true`); await key("Enter");
	await cp("dock: Enter on a row switches to Inspector", async () => (await dockMode()) === "inspector" && (await paneShown("insp-dock")) === true && (await paneShown("agent-dock")) === false && (await inspTitle()) === "web-04", true,
		{ detail: async () => `mode ${await dockMode()} · title ${await inspTitle()}` });
	await key("Escape");
	await cp("dock: Esc clears the selection and returns focus to the table row",
		async () => (await inspTitle()) === null && /Select a guest/.test(await ev(`document.querySelector("#insp-dock #inspector")?.textContent ?? ""`)) && (await ev(`document.activeElement?.dataset?.vm ?? null`)) === "web-04"
			&& (await ev(`document.querySelector("#dock-insp-btn")?.textContent ?? null`)) === "Inspector", true,
		{ detail: async () => `title ${await inspTitle()} · focus ${await ev(`document.activeElement?.dataset?.vm ?? document.activeElement?.id ?? null`)}` });
}

test("dock: a row click, Enter on a row, Esc", mockChecks("dock: a row click while Agent is shown selects, updates the Inspector in the background and the toggle reads 'Inspector · <name>'; the dock stays on Agent",
	"dock: Enter on a row switches to Inspector", "dock: Esc clears the selection and returns focus to the table row"), async ({ con, check, checkPoll }) => {
	await con.go(START);
	await rowEnterEsc(con, checkPoll, check);
});

test("dock: split at 1800 px and wider, and across the threshold", mockChecks("dock: split is offered at 1800 px and wider and shows both side by side",
	"dock: split across the 1800 px threshold falls back to the selected mode, keeps both widths and every stored preference, and returns to split (Review Focus 2)"), async ({ con, page, check, checkPoll }) => {
	const { ev, dockShown, dockMode } = con;
	await con.go(START);
	await rowEnterEsc(con); // setup: the Inspector is the selected mode (Enter), nothing selected (Esc), as the runner left it
	// Split: offered at 1800 px and wider, Inspector and Agent side by side; Review Focus 2: across the threshold the dock falls
	// back to the selected mode and returns to split, and neither remembered width (nor any stored preference) changes.
	await page.setViewportSize({ width: 1900, height: 900 });
	await expect.poll(() => ev(`(() => { const b = document.querySelector("#dock-split"); return !!b && !b.disabled; })()`)).toBe(true);
	const offered = await ev(`(() => { const b = document.querySelector("#dock-split"); return !!b && !b.disabled; })()`);
	await ev(`document.querySelector("#dock-split")?.click(), true`);
	const sideExpr = `(() => { const i = document.querySelector("#insp-dock")?.getBoundingClientRect(), a = document.querySelector("#agent-dock")?.getBoundingClientRect(); return !!i && !!a && i.width > 0 && a.width > 0 && i.right <= a.left + 1 && Math.abs(i.top - a.top) <= 1; })()`;
	let sideBySide = null;
	await checkPoll("dock: split is offered at 1800 px and wider and shows both side by side", async () => { sideBySide = await ev(sideExpr); return offered === true && (await dockShown()) === "split" && sideBySide === true && (await ev(`document.querySelector("#dock-split")?.getAttribute("aria-pressed")`)) === "true"; }, true,
		{ detail: async () => `offered ${offered} · shown ${await dockShown()} · side by side ${sideBySide}` });
	const paneWs = async () => [await paneW(ev, "insp-dock"), await paneW(ev, "agent-dock")];
	await settled(paneWs);
	const before = { p: await prefs(ev), i: await paneW(ev, "insp-dock"), a: await paneW(ev, "agent-dock") };
	await page.setViewportSize({ width: 1500, height: 900 });
	await expect.poll(() => ev(`document.querySelector("#dock-split")?.disabled ?? null`)).toBe(true);
	await expect.poll(dockShown).not.toBe("split");
	const narrow = { shown: await dockShown(), mode: await dockMode(), disabled: await ev(`document.querySelector("#dock-split")?.disabled ?? null`), why: await ev(`document.querySelector("#dock-split")?.title ?? ""`), p: await prefs(ev) };
	await page.setViewportSize({ width: 1900, height: 900 });
	await expect.poll(dockShown).toBe("split");
	await settled(paneWs);
	const after = { shown: await dockShown(), p: await prefs(ev), i: await paneW(ev, "insp-dock"), a: await paneW(ev, "agent-dock") };
	check("dock: split across the 1800 px threshold falls back to the selected mode, keeps both widths and every stored preference, and returns to split (Review Focus 2)",
		narrow.shown === narrow.mode && narrow.mode === "inspector" && narrow.disabled === true && /1800/.test(narrow.why) && narrow.p === before.p
		&& after.shown === "split" && after.p === before.p && Math.abs(after.i - before.i) <= 2 && Math.abs(after.a - before.a) <= 2,
		JSON.stringify({ before, narrow, after }));
});

test("dock: a renamed guest keeps the selection; a removed one clears it with the note", mockChecks("dock: a guest renamed while selected keeps the selection and the inspector follows the new name",
	"dock: a guest whose uuid is gone clears the selection with the note"), async ({ con, check, checkPoll }) => {
	const { ev, inspTitle } = con;
	// Fix round 1 (review 001-03): the selection is keyed by uuid. A guest renamed while selected stays selected (same uuid), the
	// inspector's heading and the dock's label follow the new name, and no "no longer in Xen Orchestra" note appears; a guest whose
	// uuid is really gone still clears the selection with that note.
	await con.go(START);
	await ev(`document.querySelector('tr.vrow[data-vm="cache-01"]')?.click(), true`);
	await expect.poll(inspTitle).toBe("cache-01");
	await con.wait(400); // the runner's 400 ms: the click's own reads land before the rename (see the dev-01 case below)
	const u0 = await ev(`window.__mock.selection?.()?.uuid ?? null`);
	await ev(`window.__mock.renameVm("cache-01", "cache-01b")`);
	await ev(`document.dispatchEvent(new Event("visibilitychange")), true`);
	// A "keeps" check: wait for the renamed row (the runner's bounded 5 s), then the runner's 400 ms in which a lost selection or a
	// "no longer" note would show, then one read.
	await expect.poll(() => ev(`!!document.querySelector('tr.vrow[data-vm="cache-01b"]')`), { timeout: 5000 }).toBe(true).catch(() => {});
	await con.wait(400);
	const s1 = { title: await inspTitle(), label: await ev(`document.querySelector("#dock-insp-btn")?.textContent ?? null`), uuid: await ev(`window.__mock.selection?.()?.uuid ?? null`), name: await ev(`window.__mock.selection?.()?.name ?? null`), note: await ev(`document.querySelector("#panel-notice")?.textContent ?? null`) };
	check("dock: a guest renamed while selected keeps the selection and the inspector follows the new name",
		!!u0 && s1.uuid === u0 && s1.name === "cache-01b" && s1.title === "cache-01b" && s1.label === "Inspector · cache-01b" && !/no longer/.test(s1.note ?? ""), JSON.stringify({ u0, ...s1 }));
	await ev(`window.__mock.removeVm("cache-01b")`);
	await ev(`document.dispatchEvent(new Event("visibilitychange")), true`);
	await checkPoll("dock: a guest whose uuid is gone clears the selection with the note", async () => (await inspTitle()) === null && (await ev(`window.__mock.selection?.() ?? null`)) === null
		&& /cache-01b is no longer in Xen Orchestra/.test(await ev(`document.querySelector("#panel-notice")?.textContent ?? ""`)), true, { detail: () => ev(`document.querySelector("#panel-notice")?.textContent ?? ""`) });
});

test("review fixes: the stop reason's Esc, a deleted VM, recent decisions", mockChecks("Esc in the stop reason leaves the drawer open and keeps the text", "a VM deleted while open closes the drawer with a note",
	"the denied plan is listed under recent decisions"), async ({ con, check, checkPoll }) => {
	const { ev, key, inspTitle } = con;
	await con.go(START); // (the runner's `?reload=t2b` reloaded this same stored state)
	// (back in the old flow: the stop reason below is typed into the Inspector, so the dock shows it)
	await ev(`document.querySelector("#dock-insp-btn")?.click(), true`);
	await expect.poll(con.dockShown).toBe("inspector");
	await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`);
	await ev(`document.querySelector('tr.vrow[data-vm="dns-01"]').click(), true`);
	await expect.poll(inspTitle).toBe("dns-01");
	await key("7");
	await expect.poll(() => ev(`!!document.querySelector("#insp-body .stop-panel input")`)).toBe(true);
	await ev(`(() => { const i = document.querySelector("#insp-body .stop-panel input"); i.focus(); return true; })()`);
	await con.insertText("half typed"); await key("Escape");
	await con.wait(120); // a "keeps" check: the runner's 120 ms after the key, then one read
	check("Esc in the stop reason leaves the drawer open and keeps the text", (await inspTitle()) === "dns-01" && (await ev(`document.querySelector("#insp-body .stop-panel input").value`)) === "half typed");
	await key("Escape");
	await ev(`document.querySelector('tr.vrow[data-vm="dev-01"]').click(), true`);
	await expect.poll(inspTitle).toBe("dev-01");
	// The runner's 400 ms stays: the click starts reads of its own (the inspector's), and the wake below joins a read still in
	// flight, which answers with dev-01 still there (measured: 6 of 16 runs without it kept the row). Nothing on the page shows that
	// read landing, so the runner's settle is kept as it was.
	await con.wait(400);
	await ev(`window.__mock.removeVm("dev-01")`);
	await ev(`document.dispatchEvent(new Event("visibilitychange")), true`);
	await checkPoll("a VM deleted while open closes the drawer with a note", async () => (await inspTitle()) === null && /dev-01 is no longer/.test(await ev(`document.querySelector("#panel-notice").textContent`)) && !(await con.rowNames()).includes("dev-01"), true,
		{ detail: async () => JSON.stringify({ title: await inspTitle(), note: await ev(`document.querySelector("#panel-notice")?.textContent ?? null`), row: (await con.rowNames()).includes("dev-01"), runs: await ev(`window.__mock.pollRuns()`), vis: await ev(`document.visibilityState + "/" + document.hidden`) }) });
	// (Roadmap 3.2 stage 2: the console's only decision is deny; approving happens on the broker's page.)
	await ev(`[...document.querySelectorAll("#approvals .plan button")].find((b) => b.textContent === "deny").click(), true`);
	await checkPoll("the denied plan is listed under recent decisions", async () => {
		// (the runner's expressions, unchanged: before the decision lands they throw, and the poll tries again)
		await ev(`(() => { const d = document.querySelector("#approvals .recent-plans"); d.open = true; return true; })()`);
		return /Reboot db-01/.test(await ev(`document.querySelector("#approvals .recent-plans").textContent`));
	}, true, { timeout: 8000 });
});

const railNames = (ev, sel) => ev(`[...document.querySelectorAll("${sel} button.conv")].map((b) => b.dataset.conv)`);

test("archive: auto-archived, select mode, archive two, restore, done, a message restores", mockChecks("archive: an auto-archived conversation sits in the archived list, not the main one",
	"archive: rows say when each conversation was last used", "archive: select mode shows a tick box on every row except ops", "archive: the archive button counts the ticked rows",
	"archive: both moved to the archived list at once", "archive: restore brings a ticked one back", "archive: done leaves select mode (no tick boxes)",
	"archive: a message to an archived conversation restores it"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go(START);
	// Archiving conversations: an auto-archived one is listed under "archived", not in the main list; select mode ticks
	// several and archives them at once; restore brings one back; ops can never be ticked; a message restores one.
	await checkPoll("archive: an auto-archived conversation sits in the archived list, not the main one", async () => !(await railNames(ev, "#conv-list")).includes("old-drill") && (await railNames(ev, "#conv-archived-list")).includes("old-drill") && /archived · 1/.test(await ev(`document.querySelector("#conv-archived summary").textContent`)), true);
	check("archive: rows say when each conversation was last used", /last used/.test(await ev(`document.querySelector('#conv-list button.conv[data-conv="triage"]').title`)));
	await ev(`document.querySelector("#conv-select").click(), true`);
	await checkPoll("archive: select mode shows a tick box on every row except ops", async () => (await ev(`document.querySelectorAll("#conv-list .conv-row input[type=checkbox]").length`)) === (await railNames(ev, "#conv-list")).length - 1 && (await ev(`!document.querySelector('#conv-list .conv-row[data-conv="ops"] input')`)) === true, true);
	await ev(`["triage", "lab-03-setup"].forEach((n) => document.querySelector('#conv-list .conv-row[data-conv="' + n + '"] input').click()), true`);
	check("archive: the archive button counts the ticked rows", /archive 2/i.test(await ev(`document.querySelector("#conv-archive").textContent`)));
	await ev(`document.querySelector("#conv-archive").click(), true`);
	await checkPoll("archive: both moved to the archived list at once", async () => (await railNames(ev, "#conv-archived-list")).join() === "lab-03-setup,old-drill,triage" && !(await railNames(ev, "#conv-list")).includes("triage") && /archived 2/.test(await ev(`document.querySelector("#conv-out").textContent`)), true);
	await ev(`document.querySelector("#conv-archived").open = true, true`);
	await ev(`document.querySelector('#conv-archived-list .conv-row[data-conv="triage"] input').click(), true`);
	await ev(`document.querySelector("#conv-restore").click(), true`);
	await checkPoll("archive: restore brings a ticked one back", async () => (await railNames(ev, "#conv-list")).includes("triage") && !(await railNames(ev, "#conv-archived-list")).includes("triage"), true);
	await ev(`document.querySelector("#conv-done").click(), true`);
	await checkPoll("archive: done leaves select mode (no tick boxes)", () => ev(`document.querySelectorAll("#conv-list input[type=checkbox]").length`), 0);
	await ev(`document.querySelector('#conv-archived-list button.conv[data-conv="lab-03-setup"]').click(), true`);
	await expect.poll(() => ev(`document.querySelector("#conv-title").textContent`)).toBe("lab-03-setup");
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "back to work"; document.querySelector("#composer").requestSubmit(); return true; })()`);
	await checkPoll("archive: a message to an archived conversation restores it", async () => (await railNames(ev, "#conv-list")).includes("lab-03-setup") && !(await railNames(ev, "#conv-archived-list")).includes("lab-03-setup"), true);
});

test("conversations: their own transcripts, a new one, read-only incident conversations", mockChecks("another conversation shows its own transcript", "a new conversation appears in the rail after its first message",
	"3b: an incident conversation opens with the composer disabled and the read-only line as its placeholder", "3b: back in ops the composer is enabled with its usual placeholder",
	"3b: a new conversation named incident-* is refused (the rail stays on ops)"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go(START);
	const title = () => ev(`document.querySelector("#conv-title").textContent`);
	await expect.poll(() => ev(`!![...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("triage"))`)).toBe(true);
	await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("triage")).click(), true`);
	await checkPoll("another conversation shows its own transcript", async () => /Lead:/.test(await ev(`document.querySelector("#transcript").textContent`)) && !/Which VMs still need/.test(await ev(`document.querySelector("#transcript").textContent`)), true);
	await ev(`(() => { const i = document.querySelector("#new-conv-name"); i.value = "mock-new"; document.querySelector("#new-conv").requestSubmit(); return true; })()`);
	await expect.poll(title).toBe("mock-new");
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "first message"; document.querySelector("#composer").requestSubmit(); return true; })()`);
	await checkPoll("a new conversation appears in the rail after its first message", () => ev(`[...document.querySelectorAll("#conv-list button")].some((b) => b.textContent.startsWith("mock-new"))`), true);
	await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("ops")).click(), true`);
	await expect.poll(title).toBe("ops");
	// Task 3b fix round 1 (I3): incident-* conversations are read-only in the console.
	await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("incident-guard-web-01-1")).click(), true`);
	await checkPoll("3b: an incident conversation opens with the composer disabled and the read-only line as its placeholder",
		async () => (await ev(`document.querySelector("#prompt").disabled && document.querySelector("#send").disabled`)) === true && /read-only: they belong to the automatic investigation/.test(await ev(`document.querySelector("#prompt").placeholder`)), true);
	await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("ops")).click(), true`);
	await checkPoll("3b: back in ops the composer is enabled with its usual placeholder", async () => (await ev(`!document.querySelector("#prompt").disabled && !document.querySelector("#send").disabled`)) === true && /Ask about vmh000/.test(await ev(`document.querySelector("#prompt").placeholder`)), true);
	await ev(`(() => { const i = document.querySelector("#new-conv-name"); i.value = "incident-mine-1"; document.querySelector("#new-conv").requestSubmit(); return true; })()`);
	await con.wait(300); // measures: a refusal ("stays on ops"): the runner's 300 ms for a switch that must not happen, then one read
	check("3b: a new conversation named incident-* is refused (the rail stays on ops)", /read-only/.test(await ev(`document.querySelector("#new-conv-name").validationMessage`)) && (await ev(`document.querySelector("#conv-title").textContent`)) === "ops");
	await ev(`(document.querySelector("#new-conv-name").value = "", document.querySelector("#new-conv-name").setCustomValidity(""), true)`);
});

test("mock: the long-run fixture and a repeated request id", mockChecks("mock: a long conversation opens on its newest 200 entries with a gap event", "mock: a repeated request id adds no entry"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	// Atlas phase 2 Task 8 (mock-api/mock-sim): the long-run fixture opens on its newest 200 entries behind a gap row, and a
	// request id posted twice (window.__mock.post repeats one; the composer makes a new id per send) records one exchange only.
	await con.go(START);
	await expect.poll(() => ev(`!![...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("long-run"))`)).toBe(true);
	await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("long-run")).click(), true`);
	await checkPoll("mock: a long conversation opens on its newest 200 entries with a gap event", async () => /before #251/.test(await ev(`document.querySelector("#transcript .gap")?.textContent ?? ""`)), true,
		{ detail: () => ev(`document.querySelector("#transcript .gap")?.textContent ?? "no gap row"`) });
	await ev(`[...document.querySelectorAll("#conv-list button")].find((b) => b.textContent.startsWith("ops")).click(), true`);
	await expect.poll(() => ev(`document.querySelector("#conv-title").textContent`)).toBe("ops");
	await con.wait(800); // the runner's settle for ops's transcript to be drawn whole before the count is taken
	const rid0 = await ev(`document.querySelectorAll("#transcript .msg").length`);
	const ridA = await ev(`window.__mock.post("ops", "Same id twice", "ui-rid-1")`);
	await expect.poll(() => ev(`document.querySelectorAll("#transcript .msg").length`), { timeout: 8000 }).toBe(rid0 + 2);
	await con.wait(1000); // the exchange has settled (no third entry follows) before the base for the repeat is read
	const rid1 = await ev(`document.querySelectorAll("#transcript .msg").length`);
	const ridB = await ev(`window.__mock.post("ops", "Same id twice", "ui-rid-1")`);
	await con.wait(2500); // measures: a NEGATIVE check ("adds no entry"): the runner's 2.5 s in which a second exchange would have landed
	const rid2 = await ev(`document.querySelectorAll("#transcript .msg").length`);
	check("mock: a repeated request id adds no entry", ridA === 200 && ridB === 200 && rid1 === rid0 + 2 && rid2 === rid1, `${ridA}/${ridB} ${rid0} → ${rid1} → ${rid2}`);
});
