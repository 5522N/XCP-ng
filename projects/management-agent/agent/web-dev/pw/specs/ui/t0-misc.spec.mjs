// t0-misc.spec.mjs: ui-test.mjs part 1, the trial's second sample (lines ~232-300 and 322-330): sorting and the windows chip,
// a view change keeping the selection, the cold network start, the approval card, the running host-plan cards and the
// compaction summary. Each block starts from its own fresh page (the runner restored its own changes before the next block,
// so a fresh page is the state the next block assumed). Retrofitted to named checks in stage 1.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { expect } from "@playwright/test";

test("sorting and the windows chip", mockChecks("clicking the sorted header reverses it (aria-sort descending)", "another header sorts by it, ascending", "the windows chip leaves the two Windows VMs"), async ({ con, checkPoll }) => {
	const { ev } = con;
	await con.go("#theme=dark&tab=fleet");
	const firstLast = () => ev(`(() => { const r = [...document.querySelectorAll("#fleet-body tr.vrow")]; return [r[0]?.dataset.vm, r.at(-1)?.dataset.vm]; })()`);
	await ev(`document.querySelector('.th-btn[data-sort="name"]').click(), true`);
	await checkPoll("clicking the sorted header reverses it (aria-sort descending)", async () => [await ev(`document.querySelector('.th-btn[data-sort="name"]').closest("th").getAttribute("aria-sort")`), ...(await firstLast())],
		(v) => v[0] === "descending" && v[1] === "win-dc-01", { detail: (v) => v.slice(1).join(" … ") });
	await ev(`document.querySelector('.th-btn[data-sort="patch"]').click(), true`);
	await checkPoll("another header sorts by it, ascending", async () => (await ev(`document.querySelector('.th-btn[data-sort="patch"]').closest("th").getAttribute("aria-sort")`)) === "ascending" && (await ev(`document.querySelector('.th-btn[data-sort="name"]').closest("th").getAttribute("aria-sort")`)) === "none", true);
	await ev(`[...document.querySelectorAll(".fleet-tools .seg-opt")].find((b) => b.textContent === "windows").click(), true`);
	await checkPoll("the windows chip leaves the two Windows VMs", con.rowNames, (n) => n.join(",") === "win-app-01,win-dc-01" || [...n].sort().join(",") === "win-app-01,win-dc-01", { detail: (n) => n.join(",") });
});

test("a view change keeps the selection; a network chip opens the inspector", mockChecks("switching view keeps the inspector in the dock", "a network chip opens the inspector (an explicit open: the dock switches to Inspector)"), async ({ con, check, checkPoll }) => {
	const { ev, inspTitle } = con;
	await con.go("#theme=dark&tab=fleet");
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`);
	await expect.poll(inspTitle).toBe("db-01"); // (the runner's 400 ms settle)
	await ev(`document.querySelector('.tabs [data-tab="network"]').click(), true`);
	// A "keeps" check (PORTING.md rule 5: settle first, then assert once): wait until the network view is on show, then keep the
	// runner's 800 ms so that a late repaint which would drop the selection has had its chance, then read both once.
	await expect.poll(() => ev(`(() => { const r = document.querySelector("#tab-network").getBoundingClientRect(); return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + 60)?.closest("#tab-network")); })()`)).toBe(true);
	await con.wait(800); // measures: the old runner's settle after the view change
	check("switching view keeps the inspector in the dock", (await inspTitle()) === "db-01" && (await ev(`(() => { const r = document.querySelector("#tab-network").getBoundingClientRect(); return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + 60)?.closest("#tab-network")); })()`)) === true);
	await ev(`[...document.querySelectorAll("#tab-network .vm-chip")].find((b) => b.textContent.startsWith("web-02")).click(), true`);
	await checkPoll("a network chip opens the inspector (an explicit open: the dock switches to Inspector)", async () => (await inspTitle()) === "web-02" && /\d+ \/ 29/.test(await ev(`document.querySelector(".insp-nav .label").textContent`)) && (await con.dockMode()) === "inspector" && (await con.paneShown("insp-dock")) === true, true);
});

test("cold start on the network tab: the inspector has its place, ] steps on", mockChecks("inspector from a cold network tab has its place in the fleet order", "and ] steps to the next VM"), async ({ con, checkPoll }) => {
	const { ev, inspTitle } = con;
	await con.go("#theme=dark&tab=network&vm=db-01");
	await checkPoll("inspector from a cold network tab has its place in the fleet order", async () => (await inspTitle()) === "db-01" && /\d+ \/ 29/.test(await ev(`document.querySelector(".insp-nav .label").textContent`)), true,
		{ detail: () => ev(`document.querySelector(".insp-nav .label")?.textContent`) });
	// (final review E3, TST-9: the NEXT guest in the fleet's order, not merely "not db-01": a cleared selection would pass that)
	const order = await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm)`);
	const want = order.length ? order[order.indexOf("db-01") + 1] ?? null : null;
	await con.key("]");
	await checkPoll("and ] steps to the next VM", inspTitle, (got) => got !== null && got !== "db-01" && (want === null || got === want), { detail: (got) => `${got} (want ${want ?? "the next in the inspector's order"})` });
});

test("approval card: digest, broker link, no approve button, deny works", mockChecks("W0.3: the approval card shows 'digest' with the first 8 hex of the plan's content digest",
	"3.2: the approval card links 'Approve in the broker window' to http://localhost:8471/approve/<plan id>, target _blank, rel noopener noreferrer",
	"3.2 stage 2: the console's approval card has NO approve button (deny only), and nothing on the page can start a WebAuthn ceremony",
	"3.2 stage 2: deny from the console still works (no Touch ID) and reports"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go("#theme=dark&tab=network&vm=db-01");
	const cardDigest = () => ev(`(() => { const r = [...document.querySelectorAll("#approvals .plan .meta-row")].find((x) => x.querySelector("dt")?.textContent === "digest"); return r ? r.querySelector("dd").textContent : ""; })()`);
	await checkPoll("W0.3: the approval card shows 'digest' with the first 8 hex of the plan's content digest", cardDigest, "5e0d2c7a", { detail: (v) => v });
	check("3.2: the approval card links 'Approve in the broker window' to http://localhost:8471/approve/<plan id>, target _blank, rel noopener noreferrer",
		(await ev(`(() => { const c = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); const a = c?.querySelector("a.broker-approve"); return !!a && a.getAttribute("href") === "http://localhost:8471/approve/p-7f31aa00bb" && a.target === "_blank" && a.rel === "noopener noreferrer" && a.textContent.startsWith("Approve in the broker window") && /5e0d2c7a/.test(c.querySelector(".broker-link").textContent); })()`)) === true,
		await ev(`document.querySelector("#approvals .plan .broker-link")?.outerHTML ?? "no link"`));
	check("3.2 stage 2: the console's approval card has NO approve button (deny only), and nothing on the page can start a WebAuthn ceremony",
		(await ev(`(() => { const b = [...document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"] button')].map((x) => x.textContent); return !b.some((t) => /approve|touch id/i.test(t)) && b.includes("deny"); })()`)) === true,
		await ev(`[...document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"] button')].map((x) => x.textContent).join("|")`));
	await ev(`[...document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"] button')].find((b) => b.textContent === "deny").click(), true`);
	// The runner's own bounded poll (4 s) is kept as the check's timeout.
	await checkPoll("3.2 stage 2: deny from the console still works (no Touch ID) and reports", () => ev(`[...document.querySelectorAll("#approvals .plan .outcome")].map((o) => o.textContent).join(" | ")`),
		(o) => /Denied \(denied\)\. Nothing was changed\./.test(o), { timeout: 4000, detail: (o) => o });
});

test("running host-plan cards: Stop, no Stop, job lines as text, Stop declined", mockChecks("running host_maintenance card shows Stop even with 10 newer decisions", "a running host_firmware card has no Stop",
	"job lines render as text (an <img> in the fixture output stays text)", "Stop asks confirm first and POSTs nothing when it is declined"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go("#theme=dark&tab=network&vm=db-01");
	const runCard = (id) => `document.querySelector('#approvals article.plan.running[data-plan="${id}"]')`;
	await checkPoll("running host_maintenance card shows Stop even with 10 newer decisions", () => ev(`!!${runCard("p-hm9run0001")} && !!${runCard("p-hm9run0001")}.querySelector("button.btn.stop") && /recent decisions · 1\\d/.test(document.querySelector("#approvals .recent-plans summary")?.textContent ?? "") && /\\| running/.test(${runCard("p-hm9run0001")}.querySelector(".label").textContent)`), true);
	check("a running host_firmware card has no Stop", (await ev(`!!${runCard("p-hm9run0002")} && !${runCard("p-hm9run0002")}.querySelector("button")`)) === true);
	// (the runner waited 800 ms for the card's job lines; here the check polls for them)
	await checkPoll("job lines render as text (an <img> in the fixture output stays text)", () => ev(`(() => { const c = ${runCard("p-hm9run0001")}; const pre = c.querySelector("pre"); return !!pre && /<img src=x/.test(pre.textContent) && !c.querySelector("img") && !window.__xss; })()`), true);
	await ev(`(window.__confirms = [], window.confirm = (m) => { window.__confirms.push(m); return false; }, window.__mock.stopLog.length = 0, true)`);
	await ev(`${runCard("p-hm9run0001")}.querySelector("button.btn.stop").click(), true`);
	await con.wait(300); // measures: a NEGATIVE check ("POSTs nothing"); a poll would pass at once, so the runner's 300 ms stays
	check("Stop asks confirm first and POSTs nothing when it is declined", (await ev(`window.__confirms.length === 1 && window.__mock.stopLog.length === 0`)) === true);
});

test("compaction summary renders as markdown from escaped text", mockChecks("compaction summary: its own block, labelled, not shown as the owner's message", "compaction summary: headings, lists, bold and code rendered",
	"compaction summary: task boxes shown as ticks, no raw markdown or wrapper left", "compaction summary: HTML inside it stays text (no element made)"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go("#theme=dark&tab=fleet");
	const cmp = `document.querySelector("#transcript .msg.compaction")`;
	await expect.poll(() => ev(`!!${cmp}`)).toBe(true);
	await ev(`(${cmp}.open = true, true)`);
	await checkPoll("compaction summary: its own block, labelled, not shown as the owner's message", () => ev(`!!${cmp} && /compacted/.test(${cmp}.querySelector(".label").textContent) && !${cmp}.classList.contains("user")`), true);
	check("compaction summary: headings, lists, bold and code rendered", (await ev(`(() => { const b = ${cmp}.querySelector(".body"); return b.querySelectorAll("h3,h4").length >= 3 && b.querySelectorAll("li").length >= 3 && !!b.querySelector("strong") && !!b.querySelector("code") && !!b.querySelector("blockquote"); })()`)) === true);
	check("compaction summary: task boxes shown as ticks, no raw markdown or wrapper left", (await ev(`(() => { const b = ${cmp}.querySelector(".body"), t = b.textContent; return b.querySelectorAll(".task.done").length === 1 && b.querySelectorAll(".task.open").length === 1 && !/[#][#] |\\[x\\]|<summary>|compacted into the following/.test(t); })()`)) === true);
	check("compaction summary: HTML inside it stays text (no element made)", (await ev(`!${cmp}.querySelector("img") && /<img src=x/.test(${cmp}.textContent)`)) === true);
});
