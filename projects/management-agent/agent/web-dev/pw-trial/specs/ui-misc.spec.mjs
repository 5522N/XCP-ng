// ui-misc.spec.mjs: TRIAL ONLY. Sample (a), second part: sorting, view change, cold network start, approval cards, running
// host-plan cards and the compaction summary from ui-test.mjs, ported. Each block starts from its own fresh page (the runner
// restored its own changes before the next block, so a fresh page is the state the next block assumed).
import { test, expect } from "./fixtures.mjs";

test("sorting and the windows chip", async ({ con }) => {
	const { ev } = con;
	await con.go("#theme=dark&tab=fleet");
	const firstLast = () => ev(`(() => { const r = [...document.querySelectorAll("#fleet-body tr.vrow")]; return [r[0]?.dataset.vm, r.at(-1)?.dataset.vm]; })()`);
	await ev(`document.querySelector('.th-btn[data-sort="name"]').click(), true`);
	await expect.poll(async () => (await ev(`document.querySelector('.th-btn[data-sort="name"]').closest("th").getAttribute("aria-sort")`)) === "descending" && (await firstLast())[0] === "win-dc-01",
		{ message: "clicking the sorted header reverses it (aria-sort descending)" }).toBe(true);
	await ev(`document.querySelector('.th-btn[data-sort="patch"]').click(), true`);
	await expect.poll(async () => (await ev(`document.querySelector('.th-btn[data-sort="patch"]').closest("th").getAttribute("aria-sort")`)) === "ascending" && (await ev(`document.querySelector('.th-btn[data-sort="name"]').closest("th").getAttribute("aria-sort")`)) === "none",
		{ message: "another header sorts by it, ascending" }).toBe(true);
	await ev(`[...document.querySelectorAll(".fleet-tools .seg-opt")].find((b) => b.textContent === "windows").click(), true`);
	await expect.poll(async () => (await con.rowNames()).sort().join(","), { message: "the windows chip leaves the two Windows VMs" }).toBe("win-app-01,win-dc-01");
});

test("a view change keeps the selection; a network chip opens the inspector", async ({ con }) => {
	const { ev, inspTitle } = con;
	await con.go("#theme=dark&tab=fleet");
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`);
	await expect.poll(inspTitle).toBe("db-01"); // (the runner's 400 ms settle)
	await ev(`document.querySelector('.tabs [data-tab="network"]').click(), true`);
	await expect.poll(async () => (await inspTitle()) === "db-01" && (await ev(`(() => { const r = document.querySelector("#tab-network").getBoundingClientRect(); return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + 60)?.closest("#tab-network")); })()`)) === true,
		{ message: "switching view keeps the inspector in the dock" }).toBe(true);
	await ev(`[...document.querySelectorAll("#tab-network .vm-chip")].find((b) => b.textContent.startsWith("web-02")).click(), true`);
	await expect.poll(async () => (await inspTitle()) === "web-02" && /\d+ \/ 29/.test(await ev(`document.querySelector(".insp-nav .label").textContent`)) && (await con.dockMode()) === "inspector" && (await con.paneShown("insp-dock")) === true,
		{ message: "a network chip opens the inspector (an explicit open: the dock switches to Inspector)" }).toBe(true);
});

test("cold start on the network tab: the inspector has its place, ] steps on", async ({ con }) => {
	const { ev, inspTitle } = con;
	await con.go("#theme=dark&tab=network&vm=db-01");
	await expect.poll(async () => (await inspTitle()) === "db-01" && /\d+ \/ 29/.test(await ev(`document.querySelector(".insp-nav .label").textContent`)),
		{ message: "inspector from a cold network tab has its place in the fleet order" }).toBe(true);
	const order = await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm)`);
	const want = order.length ? order[order.indexOf("db-01") + 1] ?? null : null;
	await con.key("]");
	await expect.poll(async () => { const got = await inspTitle(); return got !== null && got !== "db-01" && (want === null || got === want); }, { message: "and ] steps to the next VM" }).toBe(true);
});

test("approval card: digest, broker link, no approve button, deny works", async ({ con }) => {
	const { ev } = con;
	await con.go("#theme=dark&tab=network&vm=db-01");
	const cardDigest = () => ev(`(() => { const r = [...document.querySelectorAll("#approvals .plan .meta-row")].find((x) => x.querySelector("dt")?.textContent === "digest"); return r ? r.querySelector("dd").textContent : ""; })()`);
	await expect.poll(cardDigest, { message: "W0.3: the approval card shows 'digest' with the first 8 hex of the plan's content digest" }).toBe("5e0d2c7a");
	expect.soft(await ev(`(() => { const c = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); const a = c?.querySelector("a.broker-approve"); return !!a && a.getAttribute("href") === "http://localhost:8471/approve/p-7f31aa00bb" && a.target === "_blank" && a.rel === "noopener noreferrer" && a.textContent.startsWith("Approve in the broker window") && /5e0d2c7a/.test(c.querySelector(".broker-link").textContent); })()`),
		"3.2: the approval card links 'Approve in the broker window' to the broker page, target _blank, rel noopener noreferrer").toBe(true);
	expect.soft(await ev(`(() => { const b = [...document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"] button')].map((x) => x.textContent); return !b.some((t) => /approve|touch id/i.test(t)) && b.includes("deny"); })()`),
		"3.2 stage 2: the console's approval card has NO approve button (deny only)").toBe(true);
	await ev(`[...document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"] button')].find((b) => b.textContent === "deny").click(), true`);
	await expect.poll(() => ev(`[...document.querySelectorAll("#approvals .plan .outcome")].map((o) => o.textContent).join(" | ")`), { timeout: 4000, message: "3.2 stage 2: deny from the console still works (no Touch ID) and reports" })
		.toMatch(/Denied \(denied\)\. Nothing was changed\./);
});

test("running host-plan cards: Stop, no Stop, job lines as text, Stop declined", async ({ con }) => {
	const { ev } = con;
	await con.go("#theme=dark&tab=network&vm=db-01");
	const runCard = (id) => `document.querySelector('#approvals article.plan.running[data-plan="${id}"]')`;
	await expect.poll(() => ev(`!!${runCard("p-hm9run0001")} && !!${runCard("p-hm9run0001")}.querySelector("button.btn.stop") && /recent decisions · 1\\d/.test(document.querySelector("#approvals .recent-plans summary")?.textContent ?? "") && /\\| running/.test(${runCard("p-hm9run0001")}.querySelector(".label").textContent)`),
		{ message: "running host_maintenance card shows Stop even with 10 newer decisions" }).toBe(true);
	expect.soft(await ev(`!!${runCard("p-hm9run0002")} && !${runCard("p-hm9run0002")}.querySelector("button")`), "a running host_firmware card has no Stop").toBe(true);
	// (the runner waited 800 ms for the card's job lines; here the check polls for them)
	await expect.poll(() => ev(`(() => { const c = ${runCard("p-hm9run0001")}; const pre = c.querySelector("pre"); return !!pre && /<img src=x/.test(pre.textContent) && !c.querySelector("img") && !window.__xss; })()`),
		{ message: "job lines render as text (an <img> in the fixture output stays text)" }).toBe(true);
	await ev(`(window.__confirms = [], window.confirm = (m) => { window.__confirms.push(m); return false; }, window.__mock.stopLog.length = 0, true)`);
	await ev(`${runCard("p-hm9run0001")}.querySelector("button.btn.stop").click(), true`);
	// A NEGATIVE check ("POSTs nothing"): a poll would pass at once, so it keeps the runner's 300 ms of waiting first.
	await con.page.waitForTimeout(300);
	expect.soft(await ev(`window.__confirms.length === 1 && window.__mock.stopLog.length === 0`), "Stop asks confirm first and POSTs nothing when it is declined").toBe(true);
});

test("compaction summary renders as markdown from escaped text", async ({ con }) => {
	const { ev } = con;
	await con.go("#theme=dark&tab=fleet");
	const cmp = `document.querySelector("#transcript .msg.compaction")`;
	await expect.poll(() => ev(`!!${cmp}`)).toBe(true);
	await ev(`(${cmp}.open = true, true)`);
	await expect.poll(() => ev(`!!${cmp} && /compacted/.test(${cmp}.querySelector(".label").textContent) && !${cmp}.classList.contains("user")`), { message: "compaction summary: its own block, labelled, not shown as the owner's message" }).toBe(true);
	expect.soft(await ev(`(() => { const b = ${cmp}.querySelector(".body"); return b.querySelectorAll("h3,h4").length >= 3 && b.querySelectorAll("li").length >= 3 && !!b.querySelector("strong") && !!b.querySelector("code") && !!b.querySelector("blockquote"); })()`), "compaction summary: headings, lists, bold and code rendered").toBe(true);
	expect.soft(await ev(`(() => { const b = ${cmp}.querySelector(".body"), t = b.textContent; return b.querySelectorAll(".task.done").length === 1 && b.querySelectorAll(".task.open").length === 1 && !/[#][#] |\\[x\\]|<summary>|compacted into the following/.test(t); })()`), "compaction summary: task boxes shown as ticks, no raw markdown or wrapper left").toBe(true);
	expect.soft(await ev(`!${cmp}.querySelector("img") && /<img src=x/.test(${cmp}.textContent)`), "compaction summary: HTML inside it stays text (no element made)").toBe(true);
});
