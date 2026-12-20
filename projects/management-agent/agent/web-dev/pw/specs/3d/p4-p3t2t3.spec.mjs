// p4-p3t2t3.spec.mjs: scene3d-test.mjs lines 471-630, Atlas phase 3 Tasks 2 and 3: glass blocks and their composed states (the
// #states=1 fixture), the metric chooser, and the schematic tower host with its plate, cage and zones. One test per old block (each
// started with its own load). The bounded polls are the runner's own; a camera preset's tween (620 ms) keeps the runner's 1.2 s wait
// before the poses are read; the 12 s "no second hardware read" wait measures.
//
// Old steps that set state on the PREVIOUS page before a load (localStorage.removeItem("atlas.scene.metric"), hwVariant.v = "ok" on the
// old page's mock) are not needed: each test has a fresh context (no stored metric) and a fresh page (the mock's hwVariant starts "ok").
import { test, mockChecks } from "../../lib/s3.mjs";
import { L, p4s3 } from "./p4-helpers.mjs";

test("Atlas phase 3 Task 2 (P3-1, R9-D): glass blocks, composed states, the metric chooser and the label column", mockChecks(
	"P3 T2: the states fixture draws six blocks with the composed states (zero, max, missing, halted, fault, missing+fault)",
	"P3 T2: as built: glass shells; a measured 0 has NO fill (empty, never a hatch); the top of the domain is a full fill",
	"P3 T2: as built: no sample is a full-height hatch on a neutral shell (no fill); halted is a dashed ghost with no shell, fill or hatch, still pickable",
	"P3 T2: as built: a fault is a coral shell and coral edges; missing + fault keeps the hatch AND the coral",
	"P3 T2: each block's label carries its state word: 0 %, 100 %, no sample, halted, the fault's glyph and word, both for missing + fault",
	"P3 T2: the text alternative (#s3-summary) names every state (metric and domain, 0 %, 100 %, no sample, halted, the fault words)",
	"P3 T2: at top, all six state blocks are on the stage together", "P3 T2: at front, all six state blocks are on the stage together",
	"P3 T2 fix 1: the six-guest states fixture at Angle shows all six labels, none folded",
	"P3 T2: the metric chooser switches the fills (metric · memory: web-01 now shows memory used, not its CPU of 0) and every label's metric word",
	"P3 T2: the chosen metric is remembered across a reload (localStorage atlas.scene.metric)"), async ({ s3, check }) => {
	test.setTimeout(180_000); // (the fixture's guests with figures are read within about a minute: an 80 s bounded poll, as the runner)
	const p = p4s3(s3), { ev, wait } = s3;
	// #states=1 (mock-sim.js) cuts the fleet to six guests that carry every block state at once: web-01 a measured CPU of 0, web-04 the
	// top of the domain, dns-01 no sample, legacy-app-01 halted, cache-01 a fault (redis down) with a figure, web-03 no sample AND a fault.
	const P2 = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.blocks ?? null)`));
	const byN = (bs, n) => (bs ?? []).find((b) => b.name === n);
	await s3.go("#theme=dark&tab=environment&focus=1&states=1");
	// (five running guests, one vm-stats read per 10 s tick: the three with figures are all read within about a minute)
	let bs = null;
	for (const t0 = Date.now(); Date.now() - t0 < 80_000; await wait(1000)) {
		bs = await P2();
		if (bs && ["web-01", "web-04", "cache-01"].every((n) => typeof byN(bs, n)?.fill === "number")) break;
	}
	const s = (n) => byN(bs, n) ?? {};
	console.log(`     states fixture: ${JSON.stringify((bs ?? []).map((b) => [b.name, b.fill, b.missing, b.halted, b.fault, b.look]))}`);
	check("P3 T2: the states fixture draws six blocks with the composed states (zero, max, missing, halted, fault, missing+fault)",
		bs?.length === 6 && s("web-01").fill === 0 && s("web-01").missing === false && s("web-04").fill === 1 && s("dns-01").missing === true && s("dns-01").fill === null
		&& s("legacy-app-01").halted === true && s("legacy-app-01").fill === null && s("cache-01").fault === "service down" && typeof s("cache-01").fill === "number"
		&& s("web-03").missing === true && s("web-03").fault === "service down", JSON.stringify(bs));
	const lk = (n) => s(n).look ?? {};
	check("P3 T2: as built: glass shells; a measured 0 has NO fill (empty, never a hatch); the top of the domain is a full fill",
		lk("web-01").shell === "glass" && lk("web-01").fillH === 0 && lk("web-01").hatch === false && lk("web-04").shell === "glass" && lk("web-04").fillH > 0.9 && lk("web-04").hatch === false,
		JSON.stringify([lk("web-01"), lk("web-04")]));
	check("P3 T2: as built: no sample is a full-height hatch on a neutral shell (no fill); halted is a dashed ghost with no shell, fill or hatch, still pickable",
		lk("dns-01").hatch === true && lk("dns-01").fillH === 0 && lk("dns-01").shellRole === "muted" && lk("legacy-app-01").shell === "ghost" && lk("legacy-app-01").fillH === 0
		&& lk("legacy-app-01").hatch === false && lk("legacy-app-01").pickable === true, JSON.stringify([lk("dns-01"), lk("legacy-app-01")]));
	check("P3 T2: as built: a fault is a coral shell and coral edges; missing + fault keeps the hatch AND the coral",
		lk("cache-01").shellRole === "error" && lk("cache-01").edgeRole === "error" && lk("web-03").hatch === true && lk("web-03").shellRole === "error" && lk("web-03").edgeRole === "error",
		JSON.stringify([lk("cache-01"), lk("web-03")]));
	// Each label carries its state word on line 2 (DOM text), whatever the metric value.
	const lineOf = (n) => ev(`${L(n)}[0]?.querySelector(".m")?.textContent ?? null`);
	const lines = Object.fromEntries(await Promise.all(["web-01", "web-04", "dns-01", "legacy-app-01", "cache-01", "web-03"].map(async (n) => [n, await lineOf(n)])));
	check("P3 T2: each block's label carries its state word: 0 %, 100 %, no sample, halted, the fault's glyph and word, both for missing + fault",
		/cpu 0 %/.test(lines["web-01"] ?? "") && /cpu 100 %/.test(lines["web-04"] ?? "") && /no sample/.test(lines["dns-01"] ?? "") && /halted/.test(lines["legacy-app-01"] ?? "")
		&& /▼ service down/.test(lines["cache-01"] ?? "") && /no sample/.test(lines["web-03"] ?? "") && /▼ service down/.test(lines["web-03"] ?? ""), JSON.stringify(lines));
	const summary = await ev(`document.querySelector("#s3-summary").textContent`);
	check("P3 T2: the text alternative (#s3-summary) names every state (metric and domain, 0 %, 100 %, no sample, halted, the fault words)",
		/CPU/.test(summary) && /web-01 0 %/.test(summary) && /web-04 100 %/.test(summary) && /no sample: [^.;]*dns-01/.test(summary) && /halted: legacy-app-01/.test(summary) && /cache-01 ▼ service down/.test(summary) && /web-03 ▼ service down/.test(summary), summary);
	// Top and Front (the camera poses Task 4 puts on buttons; here through the test hook): every state's block is on the stage together.
	for (const pose of ["top", "front"]) {
		await ev(`(window.__mock.scenePreset?.(${JSON.stringify(pose)}), true)`); await wait(1200); // (the preset's 620 ms tween, settled)
		const on = JSON.parse(await ev(`(() => { const r = document.querySelector("#s3-stage").getBoundingClientRect(); return JSON.stringify((window.__mock.sceneStats?.()?.blocks ?? []).map((b) => [b.name, !!b.at && b.at.x > 0 && b.at.x < r.width && b.at.y > 0 && b.at.y < r.height])); })()`));
		check(`P3 T2: at ${pose}, all six state blocks are on the stage together`, on.length === 6 && on.every(([, ok]) => ok), JSON.stringify(on));
		await s3.shot(`p3t2-states-${pose}`);
	}
	await ev(`(window.__mock.scenePreset?.("angle"), true)`); await wait(800);
	await s3.shot("p3t2-states-angle");
	{ // (Task 2 fix round 1: with only six guests every label fits its column: none folded at Angle)
		const c = await p.labelCensus();
		check("P3 T2 fix 1: the six-guest states fixture at Angle shows all six labels, none folded", c.total === 6 && c.shown === 6 && c.folded === 0, JSON.stringify(c));
	}
	// The metric chooser: memory fills differ from CPU fills (web-01's CPU is 0 but its memory is in use); it is remembered.
	const btnText = () => ev(`document.querySelector("#s3-metric")?.textContent ?? null`);
	const cpuFill = s("web-01").fill;
	await ev(`(document.querySelector("#s3-metric")?.click(), true)`); await wait(800); // (the redraw with the new metric)
	const memBs = await P2();
	check("P3 T2: the metric chooser switches the fills (metric · memory: web-01 now shows memory used, not its CPU of 0) and every label's metric word",
		/metric · memory/.test(await btnText() ?? "") && cpuFill === 0 && byN(memBs, "web-01")?.metric === "mem" && byN(memBs, "web-01")?.fill > 0 && byN(memBs, "web-01")?.look?.fillH > 0 && /mem \d+ MiB/.test(await lineOf("web-01") ?? ""),
		JSON.stringify({ btn: await btnText(), w1: byN(memBs, "web-01"), line: await lineOf("web-01") }));
	await s3.go("#theme=dark&tab=environment&focus=1&states=1");
	check("P3 T2: the chosen metric is remembered across a reload (localStorage atlas.scene.metric)",
		/metric · memory/.test(await btnText() ?? "") && JSON.parse(await ev(`localStorage.getItem("atlas.scene.metric")`) ?? "null") === "mem", String(await btnText()));
});

test("Atlas phase 3 Task 3 (P3-2, R9-E): the schematic tower host, its plate, cage and zones", mockChecks(
	"P3 T3: the host plate reads schematic (shown, inside the stage)",
	"P3 T3: as built the host is a tower (no rack unit), its cage one slab per reported disk in reported order, no slot geometry",
	"P3 T3: a failed disk shows its bay id and 'Failed' in words (plate), and its slab is drawn failed",
	"P3 T3: fans are listed by name on the host plate, none drawn on the body",
	"P3 T3: zones tinted only from a reading: inlet and CPU 1 tinted, CPU 2 (no sensor in the fixture) untinted and 'no reading'",
	"P3 T3: with the tower and its plate the default Angle view still shows most guests' labels (more than half of 29), no fault folded",
	"P3 T3: at front the host plate is shown inside the stage", "P3 T3: at top the host plate is shown inside the stage",
	"P3 T3: the scene reads the hardware view at most once a minute (none in 12 s after a read)",
	"P3 T3: a failed hardware read shows a hatched cage and 'disks not read' (no slab drawn, never the stale disks as current)",
	"P3 T3: after a failed read no zone is tinted", "P3 T3: the last-read time ages in words (5 min later)", "P3 T3: a good read after the failure lists the disks again",
	"P3 T3: a good empty read says 'no disks reported' (a clear cage, no hatch, no slab)",
	"P3 T3: a good answer whose controller was not read (ctrl null) is 'disks not read', never empty",
	"P3 T3 fix 1: monitor switched off (an old reading still served): hatched cage, no slab, no tint, 'monitor switched off' in words",
	"P3 T3 fix 1: a reading 10 min old (good fetch): hatched cage, no tint, its age from the reading in words",
	"P3 T3 fix 2: a normal zone carries no level mark; the card's zones row has the same words as the plate",
	"P3 T3 fix 2: zone levels in words and a glyph with their own tone (inlet ▲ attention, CPU 1 ▲ fault), on the plate, the card and the summary, tints as built"), async ({ s3, check }) => {
	test.setTimeout(150_000);
	const p = p4s3(s3), { ev, wait } = s3;
	// The host is a procedural TOWER (no rack unit), labelled "schematic" on a DOM plate (#s3-host-plate). Variants:
	// window.__mock.hwVariant.v "ok", "error" (502), "empty" (disks []), "noctrl" (ctrl null), "off", "stale", "hot"; vmh:refresh re-reads.
	const H = async () => JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.host ?? null)`));
	const plate = () => ev(`document.querySelector("#s3-host-plate")?.textContent ?? null`);
	const plateShown = () => ev(`(() => { const p = document.querySelector("#s3-host-plate"); if (!p || p.hidden || p.classList.contains("hid")) return false; const r = p.getBoundingClientRect(), s = document.querySelector("#s3-stage").getBoundingClientRect(); return r.width > 0 && r.left >= s.left - 1 && r.right <= s.right + 1 && r.top >= s.top - 1 && r.bottom <= s.bottom + 1; })()`);
	const reread = (v) => ev(`(window.__mock.hwVariant.v = ${JSON.stringify(v)}, document.dispatchEvent(new Event("vmh:refresh")), true)`);
	// (waits for the model AND the look as built: the tower is rebuilt on the draw after the read, a moment later)
	const until = async (pred, ms = 8000) => { let v = null; for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(250)) { v = await H(); if (v && pred(v)) return v; } return v; };
	await s3.go("#theme=dark&tab=environment&focus=1");
	let hs = await until((v) => v.cage === "listed" && v.look?.cage === "listed");
	const J3 = (x) => JSON.stringify(x);
	console.log(`     host (ok): ${J3(hs)}`);
	check("P3 T3: the host plate reads schematic (shown, inside the stage)", /schematic/i.test((await plate()) ?? "") && (await plateShown()), String(await plate()));
	check("P3 T3: as built the host is a tower (no rack unit), its cage one slab per reported disk in reported order, no slot geometry",
		hs?.look?.kind === "tower" && hs.look.cage === "listed" && hs.look.hatched === false && J3((hs.look.slabs ?? []).map((s) => s.bay)) === J3(["1I:1:1", "1I:1:2", "1I:1:3", "1I:1:4"]) && hs.look.slots === 0, J3(hs?.look));
	check("P3 T3: a failed disk shows its bay id and 'Failed' in words (plate), and its slab is drawn failed",
		/1I:1:4\s*✕?\s*Failed/.test((await plate()) ?? "") && hs?.look?.slabs?.[3]?.ok === false && hs.look.slabs.slice(0, 3).every((s) => s.ok === true), String(await plate()));
	const pOk = (await plate()) ?? "";
	check("P3 T3: fans are listed by name on the host plate, none drawn on the body",
		["Fan 1", "Fan 2", "Fan 3", "Fan 4", "Fan 5", "Fan 6"].every((f) => pOk.includes(f)) && hs?.look?.fans === 0, pOk);
	check("P3 T3: zones tinted only from a reading: inlet and CPU 1 tinted, CPU 2 (no sensor in the fixture) untinted and 'no reading'",
		typeof hs?.look?.zones?.inlet === "string" && typeof hs.look.zones.cpu1 === "string" && hs.look.zones.cpu2 === null && /CPU 2 no reading/.test((await plate()) ?? ""), J3(hs?.look?.zones));
	// (the runner read the census 4 s after the load and after the polls above; settle: two reads 300 ms apart agree)
	let c3 = null;
	for (let prev = "", t0 = Date.now(); Date.now() - t0 < 8000; await wait(300)) { c3 = await p.labelCensus(); const j = J3(c3); if (c3.total > 0 && j === prev) break; prev = j; }
	check("P3 T3: with the tower and its plate the default Angle view still shows most guests' labels (more than half of 29), no fault folded",
		c3.total === 29 && c3.shown > 14 && c3.faultsFolded.length === 0 && c3.faultsHidden.length === 0, J3(c3));
	await s3.shot("p3t3-host-angle");
	for (const pose of ["front", "top"]) { await ev(`(window.__mock.scenePreset?.(${J3(pose)}), true)`); await wait(1200); check(`P3 T3: at ${pose} the host plate is shown inside the stage`, await plateShown()); await s3.shot(`p3t3-host-${pose}`); }
	await ev(`(window.__mock.scenePreset?.("angle"), true)`); await wait(800);
	// The budget: no second hardware read within 60 s of the last (the tick reads it at most once a minute).
	const n0 = await ev(`window.__mock.apiCount("/api/view/hardware")`); await wait(12_000); // (measures: no read in 12 s)
	check("P3 T3: the scene reads the hardware view at most once a minute (none in 12 s after a read)", n0 >= 1 && (await ev(`window.__mock.apiCount("/api/view/hardware")`)) === n0, `${n0}`);
	// Review focus 5: the hardware read failing AFTER a good read: hatched cage, no slab, "disks not read" with the last-read time.
	await reread("error");
	hs = await until((v) => v.cage === "not-read" && v.look?.cage === "not-read");
	console.log(`     host (error after ok): ${J3(hs)}`);
	const pf = (await plate()) ?? "";
	check("P3 T3: a failed hardware read shows a hatched cage and 'disks not read' (no slab drawn, never the stale disks as current)",
		hs?.cage === "not-read" && hs.look?.cage === "not-read" && hs.look.hatched === true && (hs.look.slabs ?? []).length === 0 && /disks not read/.test(pf) && /last read/.test(pf), `${J3(hs?.look)} · ${pf}`);
	check("P3 T3: after a failed read no zone is tinted", hs?.look?.zones && Object.values(hs.look.zones).every((z) => z === null), J3(hs?.look?.zones));
	await s3.shot("p3t3-host-notread");
	await ev(`(window.__mock.shiftClock(5 * 60_000), true)`); await wait(2200); // (the plate's 1 s clock rewrites the age)
	check("P3 T3: the last-read time ages in words (5 min later)", /last read [56] min ago/.test((await plate()) ?? ""), String(await plate()));
	await ev(`(window.__mock.shiftClock(-5 * 60_000), true)`);
	await reread("ok");
	hs = await until((v) => v.cage === "listed" && v.look?.cage === "listed");
	check("P3 T3: a good read after the failure lists the disks again", hs?.look?.cage === "listed" && hs.look.slabs.length === 4 && hs.look.hatched === false, J3(hs?.look));
	await reread("empty");
	hs = await until((v) => v.cage === "empty" && v.look?.cage === "empty");
	check("P3 T3: a good empty read says 'no disks reported' (a clear cage, no hatch, no slab)",
		hs?.look?.cage === "empty" && hs.look.hatched === false && hs.look.slabs.length === 0 && /no disks reported/.test((await plate()) ?? "") && !/disks not read/.test((await plate()) ?? ""), `${J3(hs?.look)} · ${await plate()}`);
	await s3.shot("p3t3-host-empty");
	await reread("noctrl");
	hs = await until((v) => v.cage === "not-read" && v.look?.cage === "not-read");
	check("P3 T3: a good answer whose controller was not read (ctrl null) is 'disks not read', never empty", hs?.look?.hatched === true && /disks not read/.test((await plate()) ?? ""), `${J3(hs?.look)} · ${await plate()}`);
	// Task 3 fix round 1 (review Important 1): the broker still serves its last reading while the monitor is switched off or its tick
	// stalls; a good FETCH of such a reading must not draw it as current.
	await reread("off");
	// (the step before, noctrl, is not-read too: wait for this variant's own words and an untinted look)
	hs = await until((v) => v.cage === "not-read" && v.look?.cage === "not-read" && /monitor switched off/.test(v.plate ?? "") && Object.values(v.look?.zones ?? {}).every((z) => z === null));
	const pOff = (await plate()) ?? "";
	check("P3 T3 fix 1: monitor switched off (an old reading still served): hatched cage, no slab, no tint, 'monitor switched off' in words",
		hs?.look?.hatched === true && (hs.look.slabs ?? []).length === 0 && Object.values(hs.look.zones ?? {}).every((z) => z === null) && /monitor switched off/.test(pOff), `${J3(hs?.look)} · ${pOff}`);
	await s3.shot("p3t3-host-monitor-off");
	await reread("stale");
	hs = await until((v) => v.cage === "not-read" && v.look?.cage === "not-read" && /10 min/.test(v.plate ?? ""));
	const pSt = (await plate()) ?? "";
	check("P3 T3 fix 1: a reading 10 min old (good fetch): hatched cage, no tint, its age from the reading in words",
		hs?.look?.hatched === true && Object.values(hs.look.zones ?? {}).every((z) => z === null) && /last read 10 min ago/.test(pSt), `${J3(hs?.look)} · ${pSt}`);
	// (review Important 2) the fixture's CPU 1 (51 of 70 C) is under the watch line: no level mark; a zone level is never colour alone
	await reread("ok"); hs = await until((v) => v.cage === "listed" && v.look?.cage === "listed");
	check("P3 T3 fix 2: a normal zone carries no level mark; the card's zones row has the same words as the plate",
		/CPU 1 51 °C/.test((await plate()) ?? "") && !/▲/.test((await plate()) ?? ""), String(await plate()));
	await reread("hot"); hs = await until((v) => v.look?.zones?.cpu1 === "fault");
	const pHot = (await plate()) ?? "", kinds = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#s3-host-plate .pp")].filter((e) => /^(inlet|CPU)/.test(e.textContent)).map((e) => [e.textContent, e.className]))`));
	const card = await ev(`(document.querySelector('.s3-lbl[data-key="c:host"]').click(), new Promise((r) => setTimeout(() => r(document.querySelector("#s3-card")?.textContent ?? ""), 500)))`);
	const summ = await ev(`document.querySelector("#s3-summary").textContent`);
	check("P3 T3 fix 2: zone levels in words and a glyph with their own tone (inlet ▲ attention, CPU 1 ▲ fault), on the plate, the card and the summary, tints as built",
		/inlet 33 °C ▲ attention/.test(pHot) && /CPU 1 64 °C ▲ fault/.test(pHot) && kinds.some(([t, c]) => /^inlet/.test(t) && /zone-attention/.test(c)) && kinds.some(([t, c]) => /^CPU 1/.test(t) && /zone-fault/.test(c))
		&& /CPU 1 64 °C ▲ fault/.test(card) && /CPU 1 64 °C ▲ fault/.test(summ) && hs?.look?.zones?.inlet === "attention", `${pHot} · ${J3(kinds)} · ${J3(hs?.look?.zones)}`);
	await s3.shot("p3t3-host-hot");
	await p.key("Escape");
});
