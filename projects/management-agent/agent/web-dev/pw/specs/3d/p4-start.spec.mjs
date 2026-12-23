// p4-start.spec.mjs: scene3d-test.mjs part 1, lines 117-335 (less the trial's t0 checks at 118-125 and 148-155): the bounded stats
// poll, the label census, the canvas pick, keyboard and pointer, a failed engine load, focus mode and themes, the battery checks (the
// loop stops on another view), name clashes, duplicates and a failing source, the live simulation (a sandbox at 40 s, real timers),
// the pause off the 3D view, and Task 17's traffic from evidence. The old runner ran these as one chain on one page; each test here
// starts from its own load, which is where each old block started too (or, for the card and pointer block, replays the steps the old
// chain took before it).
//
// Waits: loads wait for the first drawn frame (s3.go) instead of the runner's 3.5-4.5 s, except where the time since the load is what
// is measured (the simulation's 40 s sandbox: the runner's own 3 s settle, then 43 s). A fixed wait before a check whose state arrives
// by itself became checkPoll; waits that measure time stay with a comment (12 s of drawing and polling, 2.5 s and 9.5 s off the 3D
// view, the simulation's 43 s, 60 s and 25 s, a camera tween back home). The runner's own 150 ms after a key and 250 ms after a click
// stay inside p4s3's key and click.
import { test, mockChecks } from "../../lib/s3.mjs";
import { waitReady } from "../../lib/con.mjs";
import { L, p4s3 } from "./p4-helpers.mjs";

const hostT = (ev) => ev(`document.querySelector('.s3-lbl[data-key="c:host"]').style.transform`);

test("[data-stats] is read through the bounded poll after a navigation", mockChecks(
	"[data-stats] is read after the first rendered frame (bounded poll), not straight after navigation"), async ({ s3, check }) => {
	// Task 17 item 7: straight after a navigation the stats are read through the bounded poll, never a single early read.
	await s3.go("#theme=dark&tab=environment", 0, { frame: false }); // (a bare load: the single early read must come before any frame wait)
	const early = await s3.statsOnce(), polled = await s3.stats();
	console.log(`     [data-stats] straight after navigation: ${JSON.stringify(early)} (a single read; the old helper's)`);
	check("[data-stats] is read after the first rendered frame (bounded poll), not straight after navigation", polled !== null, JSON.stringify({ early, polled }));
});

test("the label census at the default Angle view", mockChecks(
	"P3 T2 fix 1: at the default Angle view most guests' labels show in the label column (more than half of 29)",
	"P3 T2 fix 1 (R9-C): no fault guest's label is folded or hidden at the default view"), async ({ s3, check }) => {
	const p = p4s3(s3);
	await s3.go("#theme=dark&tab=environment&sim=1");
	// (the runner's "dark-normal" screenshot of this load is the trial's: specs/3d/t0-scene3d.spec.mjs takes it)
	// Settle, then read once: the label column is laid out on the drawn frames after the first; the census is read when two reads
	// 300 ms apart agree (the runner read it 4.5 s after the load), so a layout still in progress is never the one judged.
	let c = null;
	for (let prev = "", t0 = Date.now(); Date.now() - t0 < 10_000; await s3.wait(300)) { c = await p.labelCensus(); const j = JSON.stringify(c); if (c.total > 0 && j === prev) break; prev = j; }
	console.log(`     label census at the default Angle view: ${JSON.stringify(c)}`);
	check("P3 T2 fix 1: at the default Angle view most guests' labels show in the label column (more than half of 29)", c.total === 29 && c.shown > 14, JSON.stringify(c));
	check("P3 T2 fix 1 (R9-C): no fault guest's label is folded or hidden at the default view", c.faults > 0 && c.faultsFolded.length === 0 && c.faultsHidden.length === 0, JSON.stringify(c));
});

test("a click on the canvas picks; Tab, Enter and Esc; a drag orbits, a shift-drag pans, the wheel zooms; hover shows the tooltip", mockChecks(
	"a click on the canvas picks the VM under the pointer", "Esc closes the card", "Tab reaches the first component (host)", "Enter unfurls the focused component",
	"Esc gives focus back to the component's button", "arrow keys orbit the camera", "a mouse drag orbits", "a shift-drag pans", "the wheel zooms", "the wheel zooms over a label too",
	"hovering a block shows its tooltip"), async ({ s3, check, checkPoll }) => {
	test.setTimeout(120_000);
	const p = p4s3(s3), { ev, wait } = s3;
	await s3.go("#theme=dark&tab=environment&sim=1");
	// (the camera at rest before its position is read: two reads 300 ms apart agree)
	for (let prev = null, t0 = Date.now(); Date.now() - t0 < 8000; await wait(300)) { const t = await hostT(ev); if (t && t === prev) break; prev = t; }
	const camBefore = await hostT(ev);
	// The old chain came here from the card and the inspector (t0 checks those): replay those steps, with the runner's screenshots.
	await ev(`[...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "db-01").click(), true`);
	await p.until21(async () => (await s3.cardTitle()) === "db-01", 5000, 150);
	await s3.shot("dark-card");
	await ev(`[...document.querySelectorAll("#s3-card button")].find((b) => /open in inspector/.test(b.textContent)).click(), true`);
	await p.until21(() => ev(`document.querySelector("#inspector:not([hidden]) #insp-title")?.textContent === "db-01"`), 5000, 150);
	await s3.shot("dark-inspector");
	await p.key("Escape"); await wait(300);

	// Pick on the canvas: click just below a VM's label (on its block).
	await ev(`document.activeElement?.blur(), true`);
	const pos = (await s3.blockAt("web-02")) ?? { x: -1, y: -1 };
	await p.click(pos.x, pos.y);
	await checkPoll("a click on the canvas picks the VM under the pointer", s3.cardTitle, "web-02", { detail: (t) => `clicked ${Math.round(pos.x)},${Math.round(pos.y)} → ${t}` });
	await p.key("Escape");
	await checkPoll("Esc closes the card", s3.cardTitle, null);

	// Keyboard: Tab from the stage reaches the host's button, Enter unfurls, Esc closes and gives focus back.
	await ev(`document.querySelector("#s3-stage").focus(), true`);
	await p.key("Tab");
	await checkPoll("Tab reaches the first component (host)", () => ev(`document.activeElement?.dataset?.key`), "c:host");
	await p.key("Enter");
	await checkPoll("Enter unfurls the focused component", s3.cardTitle, "lab-host-01");
	await p.key("Escape");
	await checkPoll("Esc gives focus back to the component's button", async () => (await ev(`document.activeElement?.dataset?.key`)) === "c:host" && (await s3.cardTitle()) === null, true);
	await ev(`document.querySelector("#s3-stage").focus(), true`);
	await p.key("ArrowLeft"); await p.key("ArrowLeft");
	await checkPoll("arrow keys orbit the camera", async () => (await hostT(ev)) !== camBefore, true);
	await p.key("0"); await wait(1500); // (the camera's tween back home: the drags below start from rest)

	// Pointer: a drag orbits, a shift-drag pans, the wheel zooms (over the canvas and over a label), hovering a block shows its tooltip.
	// Every check compares the host label's screen position (it moves only when the camera does).
	const R = JSON.parse(await ev(`JSON.stringify(document.querySelector("#s3-stage").getBoundingClientRect())`));
	// (fix round 1: the empty floor point is read again before each drag: the previous drag moved the labels)
	let [ex, ey] = await p.canvasPt(R);
	let before = await hostT(ev); await p.drag(ex, ey, ex + 120, ey + 30);
	await checkPoll("a mouse drag orbits", async () => (await hostT(ev)) !== before, true);
	[ex, ey] = await p.canvasPt(R); before = await hostT(ev); await p.drag(ex, ey, ex - 80, ey + 10, 8);
	await checkPoll("a shift-drag pans", async () => (await hostT(ev)) !== before, true);
	before = await hostT(ev); await p.mouse({ type: "mouseWheel", x: ex, y: ey, deltaX: 0, deltaY: 240 });
	await checkPoll("the wheel zooms", async () => (await hostT(ev)) !== before, true);
	await ev(`document.querySelector("#s3-stage").focus(), true`); await p.key("0"); await wait(1500); // back home (a tween), so the label is on the stage
	const lb = JSON.parse(await ev(`JSON.stringify(document.querySelector('.s3-lbl[data-key="c:host"]').getBoundingClientRect())`));
	before = await hostT(ev); await p.mouse({ type: "mouseWheel", x: lb.left + 4, y: lb.top + 4, deltaX: 0, deltaY: -240 });
	await checkPoll("the wheel zooms over a label too", async () => (await hostT(ev)) !== before, true, { detail: `label at ${Math.round(lb.left)},${Math.round(lb.top)}` });
	await p.key("0"); await wait(1500); // (the tween back home)
	const hv = (await s3.blockAt("web-02")) ?? { x: -1, y: -1 };
	await p.mouse({ type: "mouseMoved", x: hv.x, y: hv.y });
	await checkPoll("hovering a block shows its tooltip", () => ev(`document.querySelector("#s3-tip").hidden ? "" : document.querySelector("#s3-tip").textContent`), (t) => /web-02/.test(t), { detail: async () => ev(`document.querySelector("#s3-tip").textContent`) });
	await p.mouse({ type: "mouseMoved", x: ex, y: ey });
});

test("a failing engine load says what failed and offers a retry that really retries", mockChecks(
	"a failed three.js load names the engine, not WebGL, and offers a retry", "try again starts the scene"), async ({ s3, page, checkPoll }) => {
	const p = p4s3(s3), { ev } = s3;
	await s3.go("#theme=dark&tab=fleet", 0, { frame: false }); await waitReady(page); // (Fleet: no scene, so the ready rule, not a frame)
	await ev(`(() => { globalThis.__realLoad = globalThis.__vmhLoadThree; globalThis.__vmhLoadThree = () => Promise.reject(new Error("blocked for the test")); return true; })()`);
	await ev(`document.activeElement?.blur(), true`); await p.key("e");
	const failText = () => ev(`document.querySelector("#s3-msg").hidden ? "" : document.querySelector("#s3-msg").textContent`);
	await checkPoll("a failed three.js load names the engine, not WebGL, and offers a retry", failText, (t) => /engine \(three\.js/.test(t) && /blocked for the test/.test(t) && /try again/.test(t), { detail: (t) => String(t).slice(0, 160) });
	await ev(`(() => { globalThis.__vmhLoadThree = globalThis.__realLoad; return true; })()`);
	await ev(`[...document.querySelectorAll("#s3-msg button")].find((b) => /try again/.test(b.textContent)).click(), true`);
	await checkPoll("try again starts the scene", p.sceneUp, true, { timeout: 10_000 });
});

test("focus mode and themes; a theme switch keeps the scene; on another view the loop stops and polls nothing, then draws again", mockChecks(
	"theme switch keeps the scene", "on show: the 3D loop draws and the scene polls vm-stats (the checks below can fail)", "another tab on show: the 3D loop is stopped",
	"another tab on show: the scene asks for no vm-stats", "back on the 3D tab: it draws again"), async ({ s3, check, checkPoll }) => {
	test.setTimeout(120_000);
	const p = p4s3(s3), { ev, wait } = s3;
	await s3.go("#theme=dark&tab=environment&focus=1"); await s3.shot("dark-focus");
	await s3.go("#theme=light&tab=environment&focus=1"); await s3.shot("light-focus");
	// (sim=1: frames are drawn while particles fly, so the battery checks below can see the loop stop; fix round 1.)
	await s3.go("#theme=light&tab=environment&sim=1"); await s3.shot("light-normal");
	// A theme switch recolours in place (no reload): the scene keeps running. ("keeps": the runner's 800 ms settle, then one read)
	await ev(`document.querySelector("#theme").click(), true`); await wait(800);
	await s3.shot("theme-switched");
	check("theme switch keeps the scene", (await p.sceneUp()) === true);
	// Battery: on another tab the loop stops (the stats, refreshed once a second while drawing, stay the same), and resumes.
	// Fix round 1: before leaving, the loop is drawing (the stats change) and the scene polls vm-stats; away, neither happens.
	await ev(`document.activeElement?.blur(), true`);
	const vmStats = () => ev(`window.__mock.apiCount("/api/view/vm-stats")`);
	const on0 = await ev(`document.querySelector("#s3-stage").dataset.stats`), p0 = await vmStats(); await wait(12_000); // (measures: 12 s of drawing and polling)
	const on1 = await ev(`document.querySelector("#s3-stage").dataset.stats`), p1 = await vmStats();
	check("on show: the 3D loop draws and the scene polls vm-stats (the checks below can fail)", on0 !== on1 && p1 > p0, JSON.stringify({ drawing: on0 !== on1, polled: p1 - p0 }));
	await p.key("f"); await wait(1500); // (the switch away settles: the last frame drawn before the loop stops)
	const hid1 = await ev(`document.querySelector("#s3-stage").dataset.stats`), q0 = await vmStats(); await wait(2500); // (measures: no frame in 2.5 s)
	check("another tab on show: the 3D loop is stopped", (await ev(`document.querySelector("#s3-stage").dataset.stats`)) === hid1);
	await wait(9500); // (measures: no vm-stats request in 12 s off the view, about one 10 s tick)
	check("another tab on show: the scene asks for no vm-stats", (await vmStats()) === q0, String((await vmStats()) - q0));
	await p.key("e");
	await checkPoll("back on the 3D tab: it draws again", () => ev(`document.querySelector("#s3-stage").dataset.stats`), (v) => v !== hid1);
});

test("name clash: guests called host and broker are VMs of their own; the components keep their own buttons and cards", mockChecks(
	"a VM named like a component gets its own button", "…and its own VM card", "…while the broker component keeps its card"), async ({ s3, checkPoll }) => {
	const { ev } = s3;
	await s3.go("#theme=dark&tab=environment&extra=host,broker");
	await checkPoll("a VM named like a component gets its own button", () => ev(`!![...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "host") && !![...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "broker") && !!document.querySelector('.s3-lbl[data-key="c:host"]') && !!document.querySelector('.s3-lbl[data-key="c:broker"]')`), true);
	await ev(`[...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "host").click(), true`);
	await checkPoll("…and its own VM card", async () => (await s3.cardTitle()) === "host" && /open in inspector/.test(await ev(`document.querySelector("#s3-card").textContent`)), true);
	await ev(`document.querySelector('.s3-lbl[data-key="c:broker"]').click(), true`);
	await checkPoll("…while the broker component keeps its card", async () => (await s3.cardTitle()) === "broker" && /credentials/.test(await ev(`document.querySelector("#s3-card").textContent`)), true);
});

test("duplicate names, a failing source, a removed VM with its card open, and a VM that comes back mid-removal", mockChecks(
	"two VMs with the same name are two blocks (keyed by uuid)", "a shared-name guest's card says why it has no figures (2 guests named web-01: vm-stats is read by name)",
	"a failing VM list: the scene stays, the caption says how old the data is", "…and recovers when the VM list answers again", "card open on web-03",
	"a removed VM's open card says it is no longer present", "a VM back mid-removal has its button again", "…and is pickable on the canvas again"), async ({ s3, check, checkPoll }) => {
	const p = p4s3(s3), { ev, wait } = s3;
	await s3.go("#theme=dark&tab=environment&dup=web-01");
	await checkPoll("two VMs with the same name are two blocks (keyed by uuid)", () => ev(`(() => { const t = ${L("web-01")}; return t.length === 2 && t[0].dataset.key !== t[1].dataset.key; })()`), true);
	// Task 17 item 6: a shared name says WHY there are no figures (vm-stats is read by name), never "no stats yet".
	{
		await ev(`${L("web-01")}[0].click(), true`);
		await p.until21(() => ev(`!!document.querySelector("#s3-card:not([hidden])")`), 5000, 150); // (the runner's 500 ms: the card unfurls)
		const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""`); await p.key("Escape");
		check("a shared-name guest's card says why it has no figures (2 guests named web-01: vm-stats is read by name)", /2 guests named web-01: vm-stats is read by name/.test(t) && !/no stats yet/.test(t), t.slice(0, 300));
	}
	await ev(`window.__mock.failView("vms", true)`);
	const capFail = () => ev(`document.querySelector("#s3-caption").textContent`);
	// "the scene stays": settle on the caption (an unnamed poll), then keep the runner's 2.5 s since the failure began (a scene that would
	// fall over must have had the time to), then read the original expression once.
	const failAt = Date.now();
	await p.until21(async () => /could not refresh/.test(await capFail()), 8000, 150);
	await wait(Math.max(0, 2500 - (Date.now() - failAt)));
	const capF = await capFail();
	check("a failing VM list: the scene stays, the caption says how old the data is", /data from \d\d:\d\d \(could not refresh\)/.test(capF) && (await ev(`document.querySelectorAll(".s3-lbl.vm").length`)) === 30 && (await ev(`document.querySelector("#s3-msg").hidden`)) === true, capF);
	// (fw2 I1: the recovery is the console's own fleet job, as in production, not the "vmh:refresh" only the mock-up sends)
	await ev(`(window.__mock.failView("vms", false, false), window.__mock.runJob("fleet"))`);
	await checkPoll("…and recovers when the VM list answers again", async () => !/could not refresh/.test(await capFail()), true, { detail: capFail });
	await ev(`${L("web-03")}[0].click(), true`);
	await checkPoll("card open on web-03", s3.cardTitle, "web-03");
	await ev(`window.__mock.remove("web-03")`);
	await checkPoll("a removed VM's open card says it is no longer present", async () => (await s3.cardTitle()) === "no longer present" && (await ev(`${L("web-03")}.length`)) === 0, true);
	await p.key("Escape");
	// "back": settle, then one read: the flicker removes web-02 and brings it back 400 ms later; a poll could pass on the label from
	// before the removal took effect, so the runner's 3 s stay.
	await ev(`window.__mock.flicker("web-02", 400)`); await wait(3000);
	check("a VM back mid-removal has its button again", (await ev(`${L("web-02")}.length`)) === 1);
	await ev(`document.activeElement?.blur(), true`);
	const fp = (await s3.blockAt("web-02")) ?? { x: -1, y: -1 };
	await p.click(fp.x, fp.y);
	await checkPoll("…and is pickable on the canvas again", s3.cardTitle, "web-02", { detail: (t) => `clicked ${Math.round(fp.x)},${Math.round(fp.y)} → ${t}` });
	await p.key("Escape");
});

test("live updates from the simulation: a sandbox at 40 s, a VM halts, the camera stays; the simulation pauses off the 3D view", mockChecks(
	"a new sandbox appears in the scene", "a VM's state change reaches the scene", "updates keep the camera where it was",
	"activity flows run (the simulated backup run is going; the lock window has closed by now: final review E5)",
	"Task 17: the backup run is ONE job-level flow (host to backups) naming no guest, and nothing is drawn as egress",
	"mock: the simulation is paused while the 3D tab is not shown", "the sandbox is destroyed later"), async ({ s3, check }) => {
	test.setTimeout(240_000); // (the simulation's real timers: 3 s + 43 s + 60 s + 25 s and the settles)
	const p = p4s3(s3), { ev, wait } = s3;
	// Live updates from the simulation (it starts when the 3D tab opens): a sandbox appears at 40 s, ci-runner-03 halts at 20 s.
	// (Atlas Task 3: the simulation starts only with #sim=1.) The waits below MEASURE the simulation's clock from the load, so the load
	// keeps the runner's own 3 s settle (no first-frame wait in between), then 43 s.
	await s3.go("#theme=dark&tab=environment&focus=1&sim=1", 3000, { frame: false });
	await s3.shot("before-change");
	const t0 = await hostT(ev);
	await wait(43_000);
	check("a new sandbox appears in the scene", (await ev(`!![...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "sbx-alpha-04")`)) === true);
	check("a VM's state change reaches the scene", /ci-runner-03/.test(await ev(`document.querySelector("#s3-changes").textContent`)), await ev(`document.querySelector("#s3-changes").textContent`));
	check("updates keep the camera where it was", (await hostT(ev)) === t0);
	const st = await s3.stats();
	// (Atlas Task 4: the scene reads one guest's vm-stats per 10 s tick; the check names the activity itself, from the scene's text
	// summary: at 43 s the simulated backup run is going, the lock window 10-40 s has just closed.)
	const active = await ev(`document.querySelector("#s3-summary")?.textContent.match(/Active now: [^.]*/)?.[0] ?? ""`);
	// (Task 17: the backup run is ONE flow and egress is gone, so about 22 flows remain; the floor is 15)
	const FLOWS_AT_43 = 15;
	check("activity flows run (the simulated backup run is going; the lock window has closed by now: final review E5)", st && st.flows > FLOWS_AT_43 && /backup run/.test(active), `${active} · ${JSON.stringify(st)}`);
	{ const fl = await s3.sceneFlows() ?? [], bk = fl.filter((f) => f.kind === "backup");
		check("Task 17: the backup run is ONE job-level flow (host to backups) naming no guest, and nothing is drawn as egress",
			bk.length === 1 && bk[0].vm === null && !bk[0].route.some((x) => /^(vm|bus|spine|sbxbus):/.test(x)) && !fl.some((f) => f.kind === "egress" || f.route.includes("out")), JSON.stringify(bk)); }
	await s3.shot("after-change");
	await wait(60_000); // (measures: the simulation's later events; the sandbox is destroyed within this minute)
	// The simulation pauses off the 3D tab: on the fleet tab the row count stays put for 25 s.
	await ev(`document.activeElement?.blur(), true`); await p.key("f"); await wait(1500);
	const rows0 = await ev(`document.querySelectorAll("#fleet-body tr.vrow").length`); await wait(25_000); // (measures: nothing changes for 25 s)
	check("mock: the simulation is paused while the 3D tab is not shown", (await ev(`document.querySelectorAll("#fleet-body tr.vrow").length`)) === rows0 && rows0 > 0, String(rows0));
	await p.key("e"); await wait(1500);
	check("the sandbox is destroyed later", (await ev(`!![...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "sbx-alpha-04")`)) === false);
});

test("Task 17: traffic from evidence (a shared-name sandbox; send only, receive only, zero)", mockChecks(
	"Task 17: a shared-name sandbox's traffic row says why it has no figures",
	"Task 17: send only (receive measured 0): each guest has a send flow and no receive; the sandbox's is its own send, not egress",
	"Task 17: receive only: only receive flows", "Task 17: zero rates: no traffic flow, data-net-flows 0 and no particles"), async ({ s3, check }) => {
	test.setTimeout(180_000); // (three bounded 30 s waits on the 10 s vm-stats round, as the runner)
	const p = p4s3(s3), { ev, wait } = s3;
	// Two guests only (a sandbox and an ordinary one), so both are sampled within a few 10 s ticks; every vm-stats answer carries send
	// only, then receive only, then zero (window.__mock.statsVariant, mock-api.js).
	await s3.go("#theme=dark&tab=environment&focus=1&dup=sbx-alpha-02");
	// item 6 for a sandbox: its traffic row says why it has no figures when its name is shared.
	await ev(`${L("sbx-alpha-02")}[0].click(), true`);
	await p.until21(() => ev(`!!document.querySelector("#s3-card:not([hidden])")`), 5000, 150); // (the runner's 500 ms: the card unfurls)
	const sc = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""`); await p.key("Escape");
	check("Task 17: a shared-name sandbox's traffic row says why it has no figures", /traffic2 guests named sbx-alpha-02: vm-stats is read by name/.test(sc), sc.slice(0, 400));
	await s3.go("#theme=dark&tab=environment&focus=1");
	await ev(`(window.__mock.statsVariant.v = "txonly", window.__mock.inventory.vms.map((e) => e.vm).filter((n) => n !== "sbx-alpha-01" && n !== "web-02").forEach((n) => window.__mock.remove(n)), true)`);
	const net = async () => (await s3.sceneFlows() ?? []).filter((f) => f.kind === "net");
	const both = async (pred) => { let fl = []; for (const t0 = Date.now(); Date.now() - t0 < 30_000; await wait(1000)) { fl = await net(); if (pred(fl)) break; } return fl; };
	const sampled = (fl) => ["sbx-alpha-01", "web-02"].every((n) => fl.some((f) => f.vm === n));
	let fl = await both(sampled);
	check("Task 17: send only (receive measured 0): each guest has a send flow and no receive; the sandbox's is its own send, not egress",
		sampled(fl) && fl.every((f) => f.dir === "send" && f.active) && fl.find((f) => f.vm === "sbx-alpha-01")?.route.join() === fl.find((f) => f.vm === "sbx-alpha-01")?.route.filter((x) => /^(vm|bus):/.test(x)).join() && !(await s3.sceneFlows()).some((f) => f.kind === "egress"), JSON.stringify(fl));
	await ev(`(window.__mock.statsVariant.v = "rxonly", true)`);
	fl = await both((x) => sampled(x) && x.every((f) => f.dir === "receive"));
	check("Task 17: receive only: only receive flows", sampled(fl) && fl.every((f) => f.dir === "receive"), JSON.stringify(fl));
	await ev(`(window.__mock.statsVariant.v = "zero", true)`);
	fl = await both((x) => x.length === 0);
	// (no particles at all: nothing else moves here, the lock is free and no run is going; bounded wait for any in flight to land)
	let parts = null; for (const t0 = Date.now(); Date.now() - t0 < 6000; await wait(500)) { parts = (await s3.stats())?.particles ?? null; if (parts === 0) break; }
	check("Task 17: zero rates: no traffic flow, data-net-flows 0 and no particles", fl.length === 0 && (await ev(`document.querySelector("#s3-stage").dataset.netFlows`)) === "0" && parts === 0, JSON.stringify({ fl, parts }));
	await ev(`(window.__mock.statsVariant.v = "ok", true)`);
});
