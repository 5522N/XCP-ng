// p4-t21.spec.mjs: scene3d-test.mjs lines 336-470, Atlas Task 21 (Codex 004-04, Q4, hypothesis 3; Task 19 review item 8) and its
// Task 22 follow-ups: aged traffic and its words, the inventory as one flow, the broker padlock's unknown look, and an empty, CPU-only,
// RX-only or zero vm-stats answer. The old first block ran on one load; it is cut here where a part needs only that load (the
// inventory flow and the padlock each start from a fresh load of the same view, with the clock as the old chain had restored it).
// The bounded polls (until21) are the runner's own; the in-chain waits stay as the runner had them (a clock shift that must be drawn,
// the motion switch's settle).
import { test, mockChecks } from "../../lib/s3.mjs";
import { L, p4s3 } from "./p4-helpers.mjs";

const LOAD = "#theme=dark&tab=environment&focus=1";

test("Task 21: aged traffic past 3 min: slower, dimmed, its age in words (card, label, tooltip); motion off says no 'dimmed'; past the adaptive limit it stops", mockChecks(
	"Task 21: past 3 min (within the adaptive limit) a guest's traffic is drawn aged: still moving, slower (a lower particle rate) and its flow states the age",
	"Task 21: the renderer draws the aged guest's particles dimmed (its frame statistics count aged particles)",
	"Task 21: the legend says what dim motion means",
	"Task 21: the aged guest's card states the age and that its motion is dimmed",
	"Task 22: with motion off the aged guest's card and accessible name give the sample's age without 'dimmed and slowed'; with motion on they say it",
	"Task 22: an aged CPU-only sample (no traffic drawn) gives its age without 'dimmed and slowed'",
	"Task 21: with labels off, hovering the aged guest's block shows a tooltip with its name and the sample's age",
	"Task 21: past the adaptive limit the aged guest's motion stops"), async ({ s3, check }) => {
	test.setTimeout(150_000);
	const p = p4s3(s3), { ev, wait } = s3, { until21, card21 } = p;
	// The whole fleet (29 guests on screen): the vm-stats round is about 290 s, so a sample can be older than 3 min and still within the
	// adaptive limit (max(3 min, 2 x the round)): the aged window exists only here, never with two guests.
	await s3.go(LOAD);
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, window.__mock.misc.lock = { held: false }, true)`);
	const net = async () => ((await s3.sceneFlows()) ?? []).filter((f) => f.kind === "net");
	const first = await until21(async () => (await net()).find((f) => f.mib > 0.05) ?? null, 20_000);
	const vm = first?.vm ?? null, mine = async () => (await net()).filter((f) => f.vm === vm);
	const fresh = await mine();
	await ev(`window.__mock.shiftClock(200_000)`);
	const aged = await until21(async () => { const x = await mine(); return x.length && x.every((f) => f.aged) ? x : null; }, 6000, 300) ?? await mine();
	const same = (a) => fresh.find((f) => f.key === a.key);
	check("Task 21: past 3 min (within the adaptive limit) a guest's traffic is drawn aged: still moving, slower (a lower particle rate) and its flow states the age",
		Boolean(vm) && fresh.length > 0 && fresh.every((f) => !f.aged) && aged.length === fresh.length && aged.every((f) => f.aged && f.active && same(f) && f.rate < same(f).rate && /3 min old/.test(f.title)),
		JSON.stringify({ vm, fresh, aged }));
	const agedParts = await until21(async () => (await s3.stats())?.aged ?? 0, 6000, 300);
	check("Task 21: the renderer draws the aged guest's particles dimmed (its frame statistics count aged particles)", agedParts > 0, JSON.stringify(await s3.stats()));
	check("Task 21: the legend says what dim motion means", /dim.*over 3 min/i.test(await ev(`document.querySelector("#s3-legend")?.textContent ?? ""`)), await ev(`document.querySelector(".s3-leg-note")?.textContent ?? ""`));
	const vcard = await card21(vm);
	check("Task 21: the aged guest's card states the age and that its motion is dimmed", /sample 3 min old/.test(vcard) && /dimmed/.test(vcard), vcard.slice(0, 500));
	// Task 22 (Task 21 review item 9): with motion off (the console's switch, key .) nothing moves, so nothing says "dimmed and slowed":
	// the card and the label's accessible name keep the age only. Motion back on: the words come back.
	const ariaOf = (n) => ev(`${L(n)}[0]?.getAttribute("aria-label") ?? ""`);
	await ev(`(document.activeElement?.blur(), true)`); await p.key("."); await wait(600);
	const offMotion = await ev(`document.documentElement.dataset.motion ?? ""`), offCard = await card21(vm), offAria = await ariaOf(vm);
	await ev(`(document.activeElement?.blur(), true)`); await p.key("."); await wait(1500);
	const onMotion = await ev(`document.documentElement.dataset.motion ?? ""`), onAria = await ariaOf(vm);
	check("Task 22: with motion off the aged guest's card and accessible name give the sample's age without 'dimmed and slowed'; with motion on they say it",
		offMotion === "off" && /sample 3 min old/.test(offCard) && !/dimmed/.test(offCard) && /3 min old/.test(offAria) && !/dimmed/.test(offAria) && /dimmed and slowed/.test(onAria),
		JSON.stringify({ offMotion, onMotion, offCard: offCard.slice(0, 400), offAria, onAria }));
	// A CPU-only sample draws no traffic, so past 3 min it says its age without "dimmed": the next guest the round robin reads after the
	// switch to CPU-only answers (its vm-stats call is seen in the mock's log), then the clock moves 200 s on.
	const calls0 = await ev(`window.__mock.calls.length`);
	await ev(`(window.__mock.statsVariant.v = "cpuonly", true)`);
	const cpuVm = await until21(async () => { const x = await ev(`window.__mock.calls.slice(${calls0}).map((c) => c.path).find((x) => x.startsWith("/api/view/vm-stats?name=")) ?? null`); return x ? decodeURIComponent(x.split("name=")[1]) : null; }, 25_000, 500);
	await wait(1500); // (the answer is drawn and its label rewritten)
	await ev(`window.__mock.shiftClock(200_000)`); await wait(1500); // (the 1 s clock rewrites the label's age)
	const cpuAria = cpuVm ? await ariaOf(cpuVm) : "";
	await ev(`(window.__mock.shiftClock(-200_000), window.__mock.statsVariant.v = "ok", true)`);
	check("Task 22: an aged CPU-only sample (no traffic drawn) gives its age without 'dimmed and slowed'",
		Boolean(cpuVm) && /3 min old/.test(cpuAria) && !/dimmed/.test(cpuAria), JSON.stringify({ cpuVm, cpuAria }));
	// Labels off: no label carries the age, so the block's hover tooltip must.
	for (let i = 0; i < 3 && !/off/.test(await ev(`document.querySelector("#s3-labels-btn").textContent`)); i++) await ev(`(document.querySelector("#s3-labels-btn").click(), true)`);
	// (closing the card gave the label focus, and a focused label always shows, over its block: blur it so labels are really off)
	await ev(`(document.activeElement?.blur(), true)`); await wait(600);
	// (Atlas P3 Task 2: the block's own centre, since the label sits beside it)
	const at = await (async () => { const x = await s3.blockAt(vm); return x ? { ...x, hid: await ev(`${L(vm)}[0]?.classList.contains("hid") ?? null`) } : null; })();
	if (at) { await p.mouse({ type: "mouseMoved", x: at.x, y: at.y }); await wait(800); }
	const tip = await ev(`document.querySelector("#s3-tip").hidden ? "" : document.querySelector("#s3-tip").textContent`);
	check("Task 21: with labels off, hovering the aged guest's block shows a tooltip with its name and the sample's age",
		Boolean(at) && at.hid === true && tip.includes(vm) && /3 min old/.test(tip) && /dimmed/.test(tip), JSON.stringify({ at, tip }));
	await p.mouse({ type: "mouseMoved", x: 5, y: 5 }); await wait(200);
	await ev(`(document.querySelector("#s3-labels-btn").click(), true)`); // (off → auto)
	// Past the adaptive limit (about 580 s for 29 guests) the motion stops.
	await ev(`window.__mock.shiftClock(420_000)`);
	const gone = await until21(async () => ((await mine()).length === 0 ? [] : null), 6000, 300);
	check("Task 21: past the adaptive limit the aged guest's motion stops", Array.isArray(gone) && gone.length === 0, JSON.stringify(await mine()));
	await ev(`window.__mock.shiftClock(-620_000)`);
});

test("Task 21 (hypothesis 3): an inventory collection is ONE aggregate flow; it goes when the job ends and when the inventory read fails", mockChecks(
	"Task 21: inventory running → exactly one inventory flow, from the broker, naming no guest",
	"Task 22: the inventory flow disappears when the collection ends and when the inventory read fails"), async ({ s3, check }) => {
	const p = p4s3(s3), { ev } = s3, { until21 } = p;
	await s3.go(LOAD);
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, window.__mock.misc.lock = { held: false }, true)`);
	// Hypothesis 3: an inventory collection is ONE aggregate flow (broker → the guests as a whole), never a flow per guest.
	const invOf = async () => ((await s3.sceneFlows()) ?? []).filter((f) => f.kind === "inventory");
	const before = await invOf();
	await ev(`(window.__mock.collect(30_000), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const inv = await until21(async () => { const x = await invOf(); return x.length ? x : null; }, 10_000, 500) ?? [];
	check("Task 21: inventory running → exactly one inventory flow, from the broker, naming no guest",
		before.length === 0 && inv.length === 1 && inv[0].vm === null && inv[0].active && inv[0].route[0] === "broker" && !inv[0].route.some((s) => /^(vm|vmtop|bus|spine|sbxbus):/.test(s)) && /one flow for the whole job/.test(JSON.stringify(inv[0].rows)),
		JSON.stringify({ before, inv }));
	// Task 22 (Task 21 review item 10): the flow goes when the job ends, and when the inventory read fails (no answer is no evidence that
	// a collection is going).
	await ev(`(window.__mock.collectEnd(), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const ended = await until21(async () => ((await invOf()).length === 0 ? "gone" : null), 10_000, 500);
	await ev(`(window.__mock.collect(30_000), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const again = await until21(async () => ((await invOf()).length === 1 ? "back" : null), 10_000, 500);
	await ev(`(window.__mock.failGet("/api/view/inventory", 502), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const failed = await until21(async () => ((await invOf()).length === 0 ? "gone" : null), 10_000, 500);
	await ev(`(window.__mock.failGet("/api/view/inventory", 0), window.__mock.collectEnd(), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	check("Task 22: the inventory flow disappears when the collection ends and when the inventory read fails",
		ended === "gone" && again === "back" && failed === "gone", JSON.stringify({ ended, again, failed, now: await invOf() }));
});

test("Task 21 (Task 19 item 8): the broker's padlock never looks free while the lock is unknown", mockChecks(
	"Task 21 (Task 19 item 8): the broker padlock has its own look for an unknown lock (warning shackle, ambiguous open glyph), distinct from free AND from held"), async ({ s3, check }) => {
	const p = p4s3(s3), { ev, wait } = s3, { until21 } = p;
	await s3.go(LOAD);
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, window.__mock.misc.lock = { held: false }, true)`);
	const look = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.brokerLock ?? null)`));
	const reread = async () => { await ev(`window.__mock.readShared().then(() => true)`); await wait(700); };
	await reread();
	const lfree = await until21(look, 5000, 300);
	await ev(`window.__mock.failGet("/api/view/lock", 502)`); await reread();
	const lunk = await until21(async () => { const l = await look(); return l?.state === "unknown" ? l : null; }, 5000, 300) ?? await look();
	await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.misc.lock = { held: true, info: { holder: "t21 test" } }, true)`); await reread();
	const lheld = await until21(async () => { const l = await look(); return l?.state === "held" ? l : null; }, 5000, 300) ?? await look();
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await reread();
	const sig = (l) => JSON.stringify([l?.shackle, l?.body, l?.open]);
	check("Task 21 (Task 19 item 8): the broker padlock has its own look for an unknown lock (warning shackle, ambiguous open glyph), distinct from free AND from held",
		lfree?.state === "free" && lunk?.state === "unknown" && lheld?.state === "held" && lunk.shackle === "warning" && lunk.open === "ajar"
		&& sig(lunk) !== sig(lfree) && sig(lunk) !== sig(lheld) && sig(lfree) !== sig(lheld), JSON.stringify({ lfree, lunk, lheld }));
});

test("Codex 004-04: an empty, CPU-only, RX-only or zero vm-stats answer for one of two guests", mockChecks(
	"Task 21: after positive send and receive, an empty successful answer → no flow for that guest, its card says 'no sample HH:MM' with no figures; the other guest still moves",
	"Task 22: a 'no sample' guest draws no memory strip; the other guest keeps its strip; the card's memory row is labelled 'memory from the inventory, <age>'",
	"Task 21: a CPU-only answer shows the CPU figure, 'no sample' for send and receive, and draws no traffic",
	"Task 21: an RX-only answer draws a receive flow alone; CPU and send say 'no sample'",
	"Task 21: zero vs no sample: a measured zero shows 0.00 (not 'no sample') and draws nothing"), async ({ s3, check }) => {
	test.setTimeout(240_000); // (five bounded 30 s waits on the 20 s round per guest, as the runner)
	const p = p4s3(s3), { ev } = s3, { until21, card21 } = p;
	// Codex 004-04: two guests (each sampled every 20 s). An empty successful answer (the broker's "not running: no stats") clears the
	// old figures and stops that guest's motion at once; the other guest keeps moving.
	await s3.go(LOAD);
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.statsVariant.by = {}, window.__mock.misc.lock = { held: false }, window.__mock.inventory.vms.map((e) => e.vm).filter((n) => n !== "sbx-alpha-01" && n !== "web-02").forEach((n) => window.__mock.remove(n)), true)`);
	const net = async () => ((await s3.sceneFlows()) ?? []).filter((f) => f.kind === "net");
	const dirsOf = (fl, n) => fl.filter((f) => f.vm === n).map((f) => f.dir).sort().join(",");
	const seeded = await until21(async () => { const fl = await net(); return dirsOf(fl, "web-02") === "receive,send" && dirsOf(fl, "sbx-alpha-01") === "receive,send" ? fl : null; });
	await ev(`(window.__mock.statsVariant.by = { "web-02": "empty" }, true)`);
	const HM = /no sample \d\d:\d\d/;
	const emptyCard = await until21(async () => { const t = await card21("web-02"); return HM.test(t) ? t : null; }) ?? await card21("web-02");
	const fl = await net();
	check("Task 21: after positive send and receive, an empty successful answer → no flow for that guest, its card says 'no sample HH:MM' with no figures; the other guest still moves",
		Boolean(seeded) && HM.test(emptyCard) && !/↑\d/.test(emptyCard) && dirsOf(fl, "web-02") === "" && dirsOf(fl, "sbx-alpha-01") !== "", JSON.stringify({ fl, card: emptyCard.slice(0, 400) }));
	// Task 22 (Task 21 review item 9): a "no sample" guest draws NO memory strip from the inventory's figure (as if it were current); its
	// card's memory row says it is the inventory's, with its age. The other guest keeps its strip.
	const memOf = async (n) => (JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.mem ?? [])`)).find((x) => x.vm === n) ?? {}).mem;
	const memNone = await memOf("web-02"), memOther = await memOf("sbx-alpha-01");
	check("Task 22: a 'no sample' guest draws no memory strip; the other guest keeps its strip; the card's memory row is labelled 'memory from the inventory, <age>'",
		memNone === null && typeof memOther === "number" && /memory from the inventory, .+ ago/.test(emptyCard), JSON.stringify({ memNone, memOther, card: emptyCard.slice(0, 600) }));
	await ev(`(window.__mock.statsVariant.by = { "web-02": "cpuonly" }, true)`);
	const cpuCard = await until21(async () => { const t = await card21("web-02"); return /cpu \(1 min\)\d+\.\d %/.test(t) && /net ↑no sample ↓no sample/.test(t) ? t : null; }) ?? await card21("web-02");
	check("Task 21: a CPU-only answer shows the CPU figure, 'no sample' for send and receive, and draws no traffic",
		/net ↑no sample ↓no sample/.test(cpuCard) && !HM.test(cpuCard) && dirsOf(await net(), "web-02") === "", cpuCard.slice(0, 400));
	await ev(`(window.__mock.statsVariant.by = { "web-02": "rxfig" }, true)`);
	const rxFl = await until21(async () => { const x = await net(); return dirsOf(x, "web-02") === "receive" ? x : null; }) ?? await net();
	const rxCard = await card21("web-02");
	check("Task 21: an RX-only answer draws a receive flow alone; CPU and send say 'no sample'",
		dirsOf(rxFl, "web-02") === "receive" && /cpu \(1 min\)no sample/.test(rxCard) && /net ↑no sample ↓\d/.test(rxCard), JSON.stringify({ rx: rxFl.filter((f) => f.vm === "web-02"), card: rxCard.slice(0, 400) }));
	await ev(`(window.__mock.statsVariant.by = { "web-02": "zero" }, true)`);
	const zCard = await until21(async () => { const t = await card21("web-02"); return /↑0\.00 ↓0\.00/.test(t) ? t : null; }) ?? "";
	check("Task 21: zero vs no sample: a measured zero shows 0.00 (not 'no sample') and draws nothing",
		/↑0\.00 ↓0\.00/.test(zCard) && !/no sample/.test(zCard) && dirsOf(await net(), "web-02") === "", zCard.slice(0, 400));
	await ev(`(window.__mock.statsVariant.by = {}, window.__mock.statsVariant.v = "ok", true)`);
});
