// p3-t20.spec.mjs: ui-test.mjs 4866-5024, Task 20: Ask keeps guest identity (Codex 004-03). The context chips are keyed by uuid
// end to end: the About line names each guest with its full uuid, two guests of one name are both kept (each chip says the name is
// shared), a chip whose guest was replaced says "removed" and blocks Send with the reason as text (never re-pointed to the new guest
// of that name), and past the cap of 20 the chips' omission line names the guests left out (pre-005 ruling P5-D: "Not included: a,
// b, c and N more") and Send's line counts them.
//
// One test per old t3section; the cap section is one test because its later asks build on the chips the 23-guest case left. Its loop
// names carry the left-out guests' names as the runner printed them: each is declared as the baseline has it and built at run time
// with the runner's own expression (h.t20omit over the fleet's rows), so a different fleet order fails as "undeclared"/"not reached".
// Waits: an Ask whose chips are then read polls for the chip count it must reach; kept as the runner's settles, commented: the 200 ms
// after each tick (the selection bar follows the ticks), and the 400 ms after an Ask whose check is "keeps the same" (a repeat Ask).
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";

/** Click the selection bar's "ask the agent" and wait until the composer shows `n` chips (the runner's 300-400 ms settle). */
const askUntil = async (con, h, p, n) => { await con.ev(`${h.t20ask}.click(), true`); return p.until(h.t20chips, (c) => c.length === n); };

test("Task 20: two guests of one name are two chips, each marked shared, both named by uuid in the About line", mockChecks(
	"Task 20: ticking each web-01 separately and asking gives two chips, each 'web-01 · name shared by 2 guests', with distinct uuids",
	"Task 20: the outgoing request's text names both guests by uuid: 'About: \"web-01\" (uuid u0), \"web-01\" (uuid u1)'",
	"Task 20: ticking both together and asking once gives both chips and both uuids in the request (tick order)",
	"Task 20: Ask from the Inspector of the second web-01 carries its uuid",
	"Task 20: Ask from the scene card of the second web-01 carries its uuid"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t20log("duplicates");
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops&dup=web-01");
	await con.clearComposer(); await wait(200); // (the runner's settle: the cleared draft is saved)
	const [u0, u1] = (await h.t16rows()).filter((r) => r.name === "web-01").map((r) => r.uuid);
	// Separately: tick u0, Ask; untick it, tick u1, Ask: two chips (no dedupe by name).
	await h.t20tick(u0); await wait(200); await askUntil(con, h, p, 1);
	await h.t20tick(u0); await wait(200); await h.t20tick(u1); await wait(200); await askUntil(con, h, p, 2);
	const sep = await h.t20chips();
	const sentSep = await h.t20send("which one is slower?");
	check("Task 20: ticking each web-01 separately and asking gives two chips, each 'web-01 · name shared by 2 guests', with distinct uuids",
		sep.length === 2 && sep[0].uuid === u0 && sep[1].uuid === u1 && u0 !== u1 && sep.every((c) => c.name === "web-01" && c.vis === "web-01 · name shared by 2 guests"), JSON.stringify({ sep, u0, u1 }));
	check("Task 20: the outgoing request's text names both guests by uuid: 'About: \"web-01\" (uuid u0), \"web-01\" (uuid u1)'",
		sentSep === `About: "web-01" (uuid ${u0}), "web-01" (uuid ${u1})\nwhich one is slower?`, JSON.stringify({ sentSep }));
	// Together: u1 is still ticked; tick u0 too and Ask once.
	await h.t20tick(u0); await wait(200); await askUntil(con, h, p, 2);
	const tog = await h.t20chips();
	const sentTog = await h.t20send("compare them");
	check("Task 20: ticking both together and asking once gives both chips and both uuids in the request (tick order)",
		tog.length === 2 && tog.map((c) => c.uuid).join() === `${u1},${u0}` && sentTog === `About: "web-01" (uuid ${u1}), "web-01" (uuid ${u0})\ncompare them`, JSON.stringify({ tog, sentTog }));
	await h.t20untickAll(); await con.clearComposer();
	// Inspector Ask: select u1 (a click on its row; the Inspector follows the selection), "ask the agent" there: the chip carries u1.
	h.t20log("inspector ask");
	await ev(`${h.t16row(u1)}.click(), true`);
	const inspOn = await p.read(600, h.t16insp, (v) => v === u1); // (the runner's 600 ms)
	await ev(`([...document.querySelectorAll("#insp-dock #inspector .insp-actions button")].find((b) => b.textContent === "ask the agent")?.click(), true)`);
	const insp = await p.read(400, h.t20chips, (c) => c.length === 1); // (the runner's 400 ms)
	await con.clearComposer();
	check("Task 20: Ask from the Inspector of the second web-01 carries its uuid", inspOn === u1 && insp.length === 1 && insp[0].uuid === u1 && insp[0].name === "web-01", JSON.stringify({ inspOn, insp, u1 }));
	// Scene card Ask: the second web-01's label opens its card; "ask the agent" there carries its uuid.
	h.t20log("scene card ask");
	await con.go("#theme=atlas&tab=environment&dock=agent&conv=ops&dup=web-01");
	await con.clearComposer(); await wait(200);
	await p.until(() => ev(`!!document.querySelector('.s3-lbl[data-key="vm:${u1}"]')`), (v) => v === true); // (part of the runner's 3000 ms: the scene's labels)
	await ev(`(document.querySelector('.s3-lbl[data-key="vm:${u1}"]')?.click(), true)`);
	const cardOpen = await p.read(400, () => ev(`!document.querySelector("#s3-card").hidden`), (v) => v === true); // (the runner's 400 ms)
	await ev(`([...document.querySelectorAll("#s3-card .s3-acts button")].find((b) => b.textContent === "ask the agent")?.click(), true)`);
	const scene = await p.read(400, h.t20chips, (c) => c.length === 1); // (the runner's 400 ms)
	await con.clearComposer();
	check("Task 20: Ask from the scene card of the second web-01 carries its uuid", cardOpen && scene.length === 1 && scene[0].uuid === u1, JSON.stringify({ cardOpen, scene, u1 }));
});

test("Task 20: a chip whose guest was replaced says 'removed', is never re-pointed, and blocks Send with the reason as text", mockChecks(
	"Task 20: replacing the target while the draft is open marks its chip 'removed' (the old uuid; no chip for the new guest of that name)",
	"Task 20: Send is off and its line says why, in visible uncut text ('remove the chip marked removed to send')",
	"Task 20: Enter in the field sends nothing while the removed chip is there",
	"Task 20: once the removed chip is removed, Send is on again and no chip took its place"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t20log("replace");
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops&dup=web-01");
	await con.clearComposer(); await wait(200);
	const [u0, u1] = (await h.t16rows()).filter((r) => r.name === "web-01").map((r) => r.uuid);
	await h.t20tick(u1); await wait(200); await askUntil(con, h, p, 1);
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "is it patched?"; p.dispatchEvent(new Event("input")); return true; })()`); await wait(400); // (the runner's settle: the draft is saved)
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`);
	const replaced = await h.t16wake(async () => (await h.t16rows()).some((r) => r.uuid === u2) && !(await h.t16rows()).some((r) => r.uuid === u1));
	const chips = await p.read(500, h.t20chips, (c) => c.length === 1 && c[0].vis === "web-01 · removed"); // (the runner's 500 ms)
	const st = JSON.parse(await ev(`JSON.stringify((() => { const l = document.querySelector("#send-line"); return { disabled: document.querySelector("#send").disabled, line: l.hidden ? null : l.textContent, cut: l.scrollWidth > l.clientWidth + 1, shown: l.getClientRects().length > 0 }; })())`));
	check("Task 20: replacing the target while the draft is open marks its chip 'removed' (the old uuid; no chip for the new guest of that name)",
		replaced && typeof u2 === "string" && chips.length === 1 && chips[0].uuid === u1 && chips[0].vis === "web-01 · removed" && !chips.some((c) => c.uuid === u2 || c.uuid === u0), JSON.stringify({ replaced, chips, u1, u2 }));
	check("Task 20: Send is off and its line says why, in visible uncut text ('remove the chip marked removed to send')",
		st.disabled === true && st.line === "remove the chip marked removed to send" && st.shown && !st.cut, JSON.stringify(st));
	const n0 = await ev(`window.__mock.sendLog.length`);
	// MEASURES "sends nothing": the runner's 900 ms after Enter
	await ev(`(document.querySelector("#prompt").focus(), true)`); await p.key("Enter"); await wait(900);
	const n1 = await ev(`window.__mock.sendLog.length`);
	check("Task 20: Enter in the field sends nothing while the removed chip is there", n1 === n0, JSON.stringify({ n0, n1 }));
	await ev(`(document.querySelector('#composer-ctx .ctx-chip[data-uuid="${u1}"] .ctx-x').click(), true)`);
	await p.until(h.t20chips, (c) => c.length === 0); await wait(150); // (the runner's 300 ms: the chip gone, Send's state redrawn)
	const after = { chips: await h.t20chips(), disabled: await ev(`document.querySelector("#send").disabled`), line: await h.t20line() };
	check("Task 20: once the removed chip is removed, Send is on again and no chip took its place", after.chips.length === 0 && after.disabled === false && after.line === null, JSON.stringify(after));
	await con.clearComposer(); await h.t20untickAll();
});

test("Task 20: a draft stored before Task 20 (chips by name) loads as name-only chips marked 'identity unknown'", mockChecks(
	"Task 20: an old name-only chip shows 'web-01 · identity unknown' (no uuid) and is sent by its name alone"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t20log("old draft");
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "an old question", ctx: ["web-01"], at: Date.now() } })), true)`);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	const chips = await p.until(h.t20chips, (c) => c.length === 1);
	const sent = await h.t20send("an old question");
	check("Task 20: an old name-only chip shows 'web-01 · identity unknown' (no uuid) and is sent by its name alone",
		chips.length === 1 && chips[0].uuid === null && chips[0].vis === "web-01 · identity unknown" && sent === 'About: "web-01"\nan old question', JSON.stringify({ chips, sent }));
	await con.clearComposer();
});

test("Task 20: past the cap of 20, the chips' omission line names the guests left out and Send's line counts them", mockChecks(
	"Task 20: 21 ticked guests → 20 chips, the omission line naming the 1 left out ('Not included: sbx-alpha-03') and the line '20 of 21 guests included'",
	"Task 20: asking again about the same 21 keeps the same omission line and '20 of 21 guests included' (never counted twice)",
	"Task 20: once there is room, asking again brings the left-out guest in and the '+N' note and the omission line go",
	"Task 20: a fleet read keeps the keyboard focus on a chip's ×",
	"Task 20: the request sent with 21 ticked names the 20 included guests by uuid",
	"Task 20: 23 ticked guests → 20 chips, the omission line naming the 3 left out ('Not included: sbx-alpha-03, test-arch-01, vpn-01') and the line '20 of 23 guests included'",
	"Task 20: asking again about the same 23 keeps the same omission line and '20 of 23 guests included' (never counted twice)",
	"Task 20 fix round 1: an Ask about one more guest after 23 keeps all left out counted (the omission line: three names 'and 1 more'; '20 of 24 guests included')",
	"Task 20 fix round 1: remove a chip then Ask about one guest: it fits and the note still names the four left out",
	"Task 20 fix round 1: with a removed chip and an omission the send line reads both, wrapped within two lines, unclipped"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	for (const n of [21, 23]) {
		h.t20log(`cap ${n}`);
		await con.clearComposer(); await h.t20untickAll(); await wait(200);
		const rows = (await h.t16rows()).slice(0, n), us = rows.map((r) => r.uuid), leftNames = rows.slice(20).map((r) => r.name);
		for (const u of us) await h.t20tick(u);
		await wait(200); await askUntil(con, h, p, 20);
		const chips = await h.t20chips(), more = await h.t20more(), line = await h.t20line();
		check(`Task 20: ${n} ticked guests → 20 chips, the omission line naming the ${n - 20} left out ('${h.t20omit(leftNames)}') and the line '20 of ${n} guests included'`,
			chips.length === 20 && chips.every((c, i) => c.uuid === us[i]) && more === h.t20omit(leftNames) && line === `20 of ${n} guests included`, JSON.stringify({ n: chips.length, more, line }));
		// (Task 20 fix) Ask again with the same ticks: the same guests are left out, counted once.
		// MEASURES "keeps the same": read once after the runner's 400 ms (nothing visible changes to poll for)
		await ev(`${h.t20ask}.click(), true`); await wait(400);
		const again = { n: (await h.t20chips()).length, more: await h.t20more(), line: await h.t20line() };
		check(`Task 20: asking again about the same ${n} keeps the same omission line and '20 of ${n} guests included' (never counted twice)`,
			again.n === 20 && again.more === h.t20omit(leftNames) && again.line === `20 of ${n} guests included`, JSON.stringify(again));
		if (n === 21) {
			// (Task 20 fix) Remove the first chip and untick its guest, Ask again: the guest left out now fits, and the note goes.
			await ev(`(document.querySelector('#composer-ctx .ctx-chip[data-uuid="${us[0]}"] .ctx-x').click(), true)`);
			await p.until(h.t20chips, (c) => c.length === 19); // (the runner's 200 ms)
			await h.t20tick(us[0]); await wait(200); await ev(`${h.t20ask}.click(), true`);
			await p.until(h.t20chips, (c) => c.length === 20 && c.some((x) => x.uuid === us[20])); // (the runner's 400 ms)
			const fit = { chips: (await h.t20chips()).map((c) => c.uuid), more: await h.t20more(), line: await h.t20line() };
			check("Task 20: once there is room, asking again brings the left-out guest in and the '+N' note and the omission line go",
				fit.chips.length === 20 && fit.chips.includes(us[20]) && !fit.chips.includes(us[0]) && fit.more === null && fit.line === null, JSON.stringify({ ...fit, chips: fit.chips.length }));
			await con.clearComposer(); await h.t20untickAll(); await wait(200);
			for (const u of us) await h.t20tick(u);
			await wait(200); await askUntil(con, h, p, 20);
			// A fleet read that changes nothing on show keeps a keyboard focus on a chip's × (the chips are not rebuilt under it).
			await ev(`(window.__t20f = 0, document.addEventListener("vmh:fleet", () => { window.__t20f++; }), document.querySelector("#composer-ctx .ctx-chip .ctx-x").focus(), true)`);
			let reads = 0;
			for (let t0 = Date.now(); Date.now() - t0 < 6000 && !reads; await wait(150)) { await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); reads = await ev(`window.__t20f`); }
			await wait(300); // "keeps the focus": read once 300 ms after the read, as the runner
			const foc = await ev(`document.activeElement?.closest?.(".ctx-chip")?.dataset.uuid ?? document.activeElement?.id ?? null`);
			check("Task 20: a fleet read keeps the keyboard focus on a chip's ×", reads > 0 && foc === us[0], JSON.stringify({ reads, foc }));
			const sent = await h.t20send("what do these share?");
			const about = (sent ?? "").split("\n")[0];
			check("Task 20: the request sent with 21 ticked names the 20 included guests by uuid", (about.match(/\(uuid [^)]+\)/g) ?? []).length === 20 && us.slice(0, 20).every((u) => about.includes(`(uuid ${u})`)) && !about.includes(us[20]), about.slice(0, 120));
		}
	}
	// Fix round 1: a later Ask about other guests keeps the earlier left-out guests counted (23 asked: 3 left out; one more: 4).
	h.t20log("cap: later asks");
	const allRows = await h.t16rows(), all = allRows.map((r) => r.uuid), left4 = allRows.slice(20, 24).map((r) => r.name);
	await h.t20untickAll(); await wait(200); await h.t20tick(all[23]); await wait(200); await ev(`${h.t20ask}.click(), true`);
	// (the runner's 400 ms: the line counts the guest left out)
	await p.until(() => h.t20line(), (l) => l === "20 of 24 guests included");
	const more1 = { n: (await h.t20chips()).length, more: await h.t20more(), line: await h.t20line() };
	check("Task 20 fix round 1: an Ask about one more guest after 23 keeps all left out counted (the omission line: three names 'and 1 more'; '20 of 24 guests included')",
		more1.n === 20 && more1.more === h.t20omit(left4) && more1.line === "20 of 24 guests included", JSON.stringify(more1));
	// Remove a chip, then Ask about one other guest: it fits, and the note still names the four left out.
	await ev(`(document.querySelector('#composer-ctx .ctx-chip[data-uuid="${all[0]}"] .ctx-x').click(), true)`);
	await p.until(h.t20chips, (c) => c.length === 19); // (the runner's 200 ms)
	await h.t20untickAll(); await wait(200); await h.t20tick(all[24]); await wait(200); await ev(`${h.t20ask}.click(), true`);
	await p.until(h.t20chips, (c) => c.length === 20 && c.some((x) => x.uuid === all[24])); // (the runner's 400 ms)
	const more2 = { chips: (await h.t20chips()).map((c) => c.uuid), more: await h.t20more(), line: await h.t20line() };
	check("Task 20 fix round 1: remove a chip then Ask about one guest: it fits and the note still names the four left out",
		more2.chips.length === 20 && more2.chips.includes(all[24]) && more2.more === h.t20omit(left4) && more2.line === "20 of 24 guests included", JSON.stringify({ ...more2, chips: more2.chips.length }));
	// A removed chip and an omission at once: the send line wraps (two lines at most) and nothing of it is clipped.
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(all[1])})`);
	await h.t16wake(async () => (await h.t20chips()).some((c) => c.uuid === all[1] && /removed/.test(c.vis)));
	const W = `JSON.stringify((() => { const l = document.querySelector("#send-line"); const lh = parseFloat(getComputedStyle(l).lineHeight) || 18; return { text: l.hidden ? null : l.textContent, clipX: l.scrollWidth > l.clientWidth + 1, clipY: l.scrollHeight > l.clientHeight + 1, lines: Math.round(l.getBoundingClientRect().height / lh) }; })())`;
	await p.until(async () => JSON.parse(await ev(W)).text, (t) => t === "remove the chip marked removed to send · 20 of 24 guests included"); // (the runner's 300 ms)
	const wrap = JSON.parse(await ev(W));
	check("Task 20 fix round 1: with a removed chip and an omission the send line reads both, wrapped within two lines, unclipped",
		typeof u2 === "string" && wrap.text === "remove the chip marked removed to send · 20 of 24 guests included" && !wrap.clipX && !wrap.clipY && wrap.lines <= 2, JSON.stringify(wrap));
	await con.clearComposer(); await h.t20untickAll();
});
