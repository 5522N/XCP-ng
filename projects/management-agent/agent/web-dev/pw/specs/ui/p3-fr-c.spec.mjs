// p3-fr-c.spec.mjs: ui-test.mjs 3756-3925, the Atlas final review's group C (sends and drafts: C1, C3, C5) and the Task 18 carry
// (final re-review, ruling FR-RR). One test per old t3section. Settle waits before a snapshot became p.until polls on the state
// the check reads; the client time limits (15 s Check, 30 s POST), the "stays"/"keeps" reads and the "writes nothing" reads keep
// their measured waits, each commented.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";

test("final review C1: no send stays 'sending' or 'checking' for good (client time limits on the send path)", mockChecks(
	"Task 18: a send makes no floor read before its POST (it settles by its own request id)",
	"final review C1: a Check that never answers ends after its limit as 'Delivery unknown · check status · Check failed: timed out…' with Check offered again",
	"final review C1: a POST that never answers ends after its limit as 'unknown' with Check and Retry, never a permanent 'sending'",
	"final review C1: after a timed-out POST, Retry sends the SAME request id and the send settles as accepted"), async ({ con, context, check }) => {
	// (about 55 s of measured client limits: 16.3 s for the Check, 31.5 s for the POST, plus the sends)
	test.setTimeout(180_000);
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await h.t11page();
	// (Task 18: the floor read is gone: a send no longer reads the conversation before its POST, so there is nothing to hang there.)
	await h.t11type("no floor read");
	await ev(`(window.__mock.calls.length = 0, true)`);
	await h.t11submit();
	const f2 = await p.read(900, h.t11, (x) => x.send === "accepted"); // (the runner's 900 ms)
	const floorReads = await ev(`window.__mock.calls.filter((c) => /\\/entries\\?before=/.test(c.path)).length`);
	check("Task 18: a send makes no floor read before its POST (it settles by its own request id)", f2.send === "accepted" && floorReads === 0, JSON.stringify({ f2, floorReads }));
	await con.clearComposer();
	// Check: the send is unknown (a network failure); its request read hangs past 15 s.
	await ev(`window.__mock.sendMode("network")`);
	await h.t11type("check that hangs"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "unknown" && x.check); // (the runner's 1200 ms)
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.delayGet("/api/conversations/ops/requests", 25000)`);
	await ev(`(document.querySelector("#send-check").click(), true)`);
	const tCheck = Date.now();
	const c1 = await p.read(800, h.t11, (x) => /^Checking this send's request record/.test(x.line ?? "")); // (the runner's 800 ms)
	// MEASURES the Check's 15 s client limit: the runner read c2 800 + 15500 ms after the click; so does this.
	await wait(Math.max(0, 16300 - (Date.now() - tCheck)));
	const c2 = await h.t11(), c2dis = await ev(`document.querySelector("#send-check").disabled`);
	await ev(`window.__mock.delayGet("/api/conversations/ops/requests", 0)`);
	// (5d, pre-005: the outcome leads the line and the failed Check follows it)
	check("final review C1: a Check that never answers ends after its limit as 'Delivery unknown · check status · Check failed: timed out…' with Check offered again",
		/^Checking this send's request record/.test(c1.line ?? "") && /^Delivery unknown · check status · Check failed: timed out after 15 s/.test(c2.line ?? "") && c2.check && c2dis === false
		&& (await ev(`document.querySelector("#send-check").getAttribute("aria-disabled")`)) === "false", JSON.stringify({ c1, c2, c2dis }));
	await ev(`(document.querySelector("#send-retry").click(), true)`);
	await p.until(h.t11, (x) => x.send === "accepted"); // (the runner's 2500 ms)
	await con.clearComposer();
	// POST: the agent never answers the POST (it lands in the mock only after 60 s, past this test).
	await h.t11type("post that hangs");
	await ev(`window.__mock.postDelay(60000)`);
	await h.t11submit();
	const tPost = Date.now();
	const p1 = await p.read(1500, h.t11, (x) => x.send === "sending"); // (the runner's 1500 ms)
	// MEASURES the POST's 30 s client limit: the runner read p2 1500 + 30000 ms after the submit; so does this.
	await wait(Math.max(0, 31500 - (Date.now() - tPost)));
	const p2 = await h.t11();
	const rid = await ev(`(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}"); return all.ops?.pending?.request_id ?? null; })()`);
	await ev(`window.__mock.postDelay(0)`);
	check("final review C1: a POST that never answers ends after its limit as 'unknown' with Check and Retry, never a permanent 'sending'",
		p1.send === "sending" && p2.send === "unknown" && p2.line === "Delivery unknown · check status" && p2.check && p2.retry, JSON.stringify({ p1, p2 }));
	await ev(`(document.querySelector("#send-retry").click(), true)`);
	const r = await p.read(2500, h.t11, (x) => x.send === "accepted"); // (the runner's 2500 ms)
	const ids = (await h.t11sends("post that hangs")).map((x) => x.request_id);
	check("final review C1: after a timed-out POST, Retry sends the SAME request id and the send settles as accepted",
		r.send === "accepted" && rid !== null && ids.length >= 1 && ids.every((x) => x === rid), JSON.stringify({ r, ids, rid }));
	await con.clearComposer();
});

test("final review C3: another tab's sign-out and accepted send reach this tab (storage events, synthetic)", mockChecks(
	"final review C3 (ST-9): another tab's accepted send clears this tab's stale pending send, and this tab never writes it back",
	"final review C3 (TRI-6, SEC-1): after a sign-out in another tab this tab writes no draft (typing, a switch)"), async ({ con, context, check }) => {
	// Storage events fire only in OTHER tabs, so this test dispatches the StorageEvent another tab's write would cause (synthetic).
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await h.t11page();
	// (1) ST-9: this tab holds ops' send as unknown; the other tab's send was accepted and it stored ops without the pending send.
	await ev(`window.__mock.sendMode("network")`);
	await h.t11type("two tabs, one send"); await h.t11submit();
	const u = await p.read(1200, h.t11, (x) => x.send === "unknown" && x.check); // (the runner's 1200 ms)
	await ev(`window.__mock.sendMode("ok")`);
	const wrote = await ev(`(() => { const raw = localStorage.getItem("vmh-drafts"); const all = JSON.parse(raw); const map = all.drafts ?? all; const d = map.ops; delete d.pending; d.text = ""; const nv = JSON.stringify(all); localStorage.setItem("vmh-drafts", nv); dispatchEvent(new StorageEvent("storage", { key: "vmh-drafts", oldValue: raw, newValue: nv, storageArea: localStorage })); return true; })()`);
	const after = await p.read(300, h.t11, (x) => x.send === "idle" && !x.check && x.value === "" && x.sent === null); // (the runner's 300 ms)
	await h.t9open("triage"); await h.t9open("ops");
	const stored = await ev(`(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts") ?? "null"); const map = all?.drafts ?? all ?? {}; return map.ops ? { pending: !!map.ops.pending } : null; })()`);
	check("final review C3 (ST-9): another tab's accepted send clears this tab's stale pending send, and this tab never writes it back",
		u.send === "unknown" && wrote && after.send === "idle" && !after.check && after.value === "" && after.sent === null && (stored === null || stored.pending === false), JSON.stringify({ u, after, stored }));
	await con.clearComposer();
	// (2) TRI-6/SEC-1: the other tab signs out (its marker); this tab then writes no draft at all.
	// (Task 18 carry: the marker is a JSON stamp { at, id } as composer.js clearDrafts writes it; a junk value is ignored.)
	await ev(`(() => { const m = JSON.stringify({ at: Date.now(), id: crypto.randomUUID() }); localStorage.setItem("vmh-signed-out", m); dispatchEvent(new StorageEvent("storage", { key: "vmh-signed-out", newValue: m, storageArea: localStorage })); localStorage.removeItem("vmh-drafts"); dispatchEvent(new StorageEvent("storage", { key: "vmh-drafts", newValue: null, storageArea: localStorage })); return true; })()`);
	// MEASURES "writes nothing": the 300 ms draft save has had twice its time (600 ms), then the switch's save (200 ms), as the runner.
	await h.t11type("typed after the other tab signed out"); await wait(600);
	await h.t9open("triage"); await wait(200);
	const after2 = await ev(`localStorage.getItem("vmh-drafts")`);
	await ev(`(localStorage.removeItem("vmh-signed-out"), true)`);
	check("final review C3 (TRI-6, SEC-1): after a sign-out in another tab this tab writes no draft (typing, a switch)", after2 === null, String(after2).slice(0, 200));
});

test("Task 18 carry: a pending send that lives only in memory survives other tabs' storage writes", mockChecks(
	"Task 18 carry: while storage refuses writes, an unknown send held only in memory keeps Check, Retry and its request id after another tab's storage write (open and other conversation); Send stays off",
	"Task 18 carry: once storage works again, each Retry uses the send's ORIGINAL request id and settles it"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await h.t11page();
	await ev(`window.__mock.storageFail(true)`);
	try {
		// Open conversation: the send is lost (unknown) and could not be stored ("draft not saved"); another tab then writes drafts.
		await ev(`window.__mock.sendMode("network")`);
		await h.t11type("memory only, open"); await h.t11submit();
		const u1 = await p.read(800, h.t11, (x) => x.send === "unknown" && x.draft === "draft not saved"); // (the runner's 800 ms)
		// MEASURES "keeps": the storage event has had the runner's 300 ms to undo the send before it is read once.
		await p.t18storage(JSON.stringify({ "other-tab": { text: "theirs", ctx: [], at: Date.now() } })); await wait(300);
		const u2 = await h.t11(), u2dis = await ev(`document.querySelector("#send").disabled`);
		// Not the open conversation: the same, after switching away (the switch's save fails too).
		await h.t9open("triage");
		await h.t11type("memory only, away"); await h.t11submit();
		await p.until(h.t11, (x) => x.send === "unknown" && x.check && x.retry); // (the runner's 800 ms)
		// MEASURES "keeps" again: the runner's 300 ms after the other tab's write, then the switch back.
		await h.t9open("ops"); await p.t18storage(JSON.stringify({ "other-tab": { text: "theirs again", ctx: [], at: Date.now() } })); await wait(300);
		await h.t9open("triage");
		const a2 = await h.t11();
		check("Task 18 carry: while storage refuses writes, an unknown send held only in memory keeps Check, Retry and its request id after another tab's storage write (open and other conversation); Send stays off",
			u1.send === "unknown" && u1.draft === "draft not saved" && u2.send === "unknown" && u2.check && u2.retry && u2.sent === "memory only, open" && u2dis === true
			&& a2.conv === "triage" && a2.send === "unknown" && a2.check && a2.retry && a2.sent === "memory only, away", JSON.stringify({ u1, u2, u2dis, a2 }));
	} finally { await ev(`window.__mock.storageFail(false)`); await ev(`window.__mock.sendMode("ok")`); }
	await ev(`(document.querySelector("#send-retry").click(), true)`);
	const t = await p.read(1200, h.t11, (x) => x.send === "accepted"); // (the runner's 1200 ms)
	const tsends = await h.t11sends("memory only, away");
	await h.t9open("ops"); await ev(`(document.querySelector("#send-retry").click(), true)`);
	const o = await p.read(1200, h.t11, (x) => x.send === "accepted"); // (the runner's 1200 ms)
	const osends = await h.t11sends("memory only, open");
	check("Task 18 carry: once storage works again, each Retry uses the send's ORIGINAL request id and settles it",
		t.send === "accepted" && o.send === "accepted" && tsends.length === 2 && tsends[0].request_id === tsends[1].request_id && osends.length === 2 && osends[0].request_id === osends[1].request_id,
		JSON.stringify({ t, o, tsends, osends }));
	await con.clearComposer();
});

test("Task 18 carry: a junk or stale sign-out marker never stops drafts or wipes a pending send", mockChecks(
	"Task 18 carry: a junk sign-out marker leaves the unknown send's Check and Retry, and drafts are still written",
	"Task 18 carry: a stale sign-out marker (a backwards clock step) does not stop a new session's drafts, and sign-in clears it",
	"Task 18 carry: a real sign-out stamp written after this page started stops its draft writes, whatever its clock says (no storage event needed)"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	await h.t11page();
	// A junk marker from another tab (not the stamp clearDrafts writes): an unknown send keeps Check and Retry, and drafts are written.
	await ev(`window.__mock.sendMode("network")`);
	await h.t11type("junk marker send"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "unknown" && x.check && x.retry); // (the runner's 800 ms)
	await ev(`window.__mock.sendMode("ok")`);
	// MEASURES "keeps": the junk marker's storage event has had the runner's 200 ms before the state is read once.
	await ev(`(localStorage.setItem("vmh-signed-out", "junk"), dispatchEvent(new StorageEvent("storage", { key: "vmh-signed-out", newValue: "junk", storageArea: localStorage })), true)`); await wait(200);
	const j = await h.t11();
	await h.t9open("triage"); await h.t11type("written after junk");
	const jStored = await p.read(600, () => p.t18stored("written after junk"), (v) => v === true); // (the runner's 600 ms)
	await h.t9open("ops");
	await ev(`(document.querySelector("#send-retry").click(), true)`);
	const j2 = await p.read(1200, h.t11, (x) => x.send === "accepted"); // (the runner's 1200 ms)
	check("Task 18 carry: a junk sign-out marker leaves the unknown send's Check and Retry, and drafts are still written",
		j.send === "unknown" && j.check && j.retry && j.sent === "junk marker send" && jStored === true && j2.send === "accepted", JSON.stringify({ j, jStored, j2 }));
	await h.t9open("triage"); await con.clearComposer(); await h.t9open("ops");
	// A stale marker from an earlier session, stamped by a clock that later stepped back (an hour ahead of now), present when a new
	// page starts: the new session writes drafts, and its first authenticated read (sign-in) clears the marker.
	await ev(`(localStorage.setItem("vmh-signed-out", String(Date.now() + 3_600_000)), localStorage.removeItem("vmh-drafts"), true)`);
	await con.go("#theme=atlas&tab=fleet&dock=agent"); await h.t9ops();
	await h.t11type("a new session's draft");
	const s = await p.until(async () => ({ sStored: await p.t18stored("a new session's draft"), marker: await ev(`localStorage.getItem("vmh-signed-out")`) }),
		(x) => x.sStored === true && x.marker === null); // (the runner's 600 ms)
	const { sStored, marker } = s;
	check("Task 18 carry: a stale sign-out marker (a backwards clock step) does not stop a new session's drafts, and sign-in clears it",
		sStored === true && marker === null, JSON.stringify({ sStored, marker }));
	await con.clearComposer();
	// A real sign-out after this page started still stops it (the stamp clearDrafts writes, from another tab).
	await ev(`(() => { const m = JSON.stringify({ at: Date.now() - 3_600_000, id: crypto.randomUUID() }); localStorage.setItem("vmh-signed-out", m); return true; })()`);
	// MEASURES "writes nothing": twice the 300 ms draft save, as the runner.
	await h.t11type("after a real sign-out"); await wait(600);
	const rStored = await p.t18stored("after a real sign-out");
	await ev(`(localStorage.removeItem("vmh-signed-out"), localStorage.removeItem("vmh-drafts"), true)`);
	check("Task 18 carry: a real sign-out stamp written after this page started stops its draft writes, whatever its clock says (no storage event needed)",
		rStored === false, JSON.stringify({ rStored }));
});

test("final review C5: one composer height across its lines; the field's growth is capped by the window", mockChecks(
	"final review C5 (A11Y-4): the composer keeps one height across the hint, sending, unknown and 'draft not saved', at 480 px and 360 px",
	"final review C5 (A11Y-12): on a 560 px window a 30-line draft takes at most a quarter of the window, and the transcript keeps room"), async ({ con, context, page, check }) => {
	// A11Y-4 (T11-c): the composer's height is the same with the hint, "sending…", "unknown" with Check and Retry, and "draft not
	// saved", at the default dock (480 px at 1440) and at its narrowest (360 px). A11Y-12: on a short window a long draft leaves
	// the transcript room (the field takes at most a quarter of the window's height).
	test.setTimeout(120_000);
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const hgt = () => ev(`Math.round(document.querySelector("#composer").getBoundingClientRect().height)`);
	const heights = {};
	for (const w of [480, 360]) {
		// (a test's fresh page is about:blank, where localStorage is refused: the first load comes before the drafts are removed)
		if (!page.url().startsWith("file:")) await con.go("#theme=atlas&tab=fleet&dock=agent", { ready: false });
		await ev(`(localStorage.removeItem("vmh-drafts"), true)`); await con.go(`#theme=atlas&tab=fleet&dock=agent&dw=${w}`); await h.t9ops(); await con.clearComposer();
		const dock = await ev(`Math.round(document.querySelector("#dock")?.getBoundingClientRect().width ?? 0)`);
		const hint = await hgt();
		await ev(`window.__mock.postDelay(3000)`); await h.t11type("height check"); await h.t11submit();
		await p.until(h.t11, (x) => x.send === "sending" && x.line !== null); // (the runner's 600 ms)
		const sending = await hgt();
		await p.until(h.t11, (x) => x.send === "accepted"); // (the runner's 3000 ms: the delayed POST lands)
		await ev(`window.__mock.postDelay(0)`);
		await con.clearComposer(); await ev(`window.__mock.sendMode("network")`); await h.t11type("height check two"); await h.t11submit();
		await p.until(h.t11, (x) => x.send === "unknown" && x.check && x.retry); // (the runner's 1000 ms)
		const unknown = await hgt(); await ev(`window.__mock.sendMode("ok")`);
		await ev(`(document.querySelector("#send-retry").click(), true)`);
		await p.until(h.t11, (x) => x.send === "accepted"); // (the runner's 1500 ms)
		await con.clearComposer();
		await ev(`window.__mock.storageFail(true)`); await h.t11type("x");
		await p.until(h.t11, (x) => x.draft === "draft not saved"); // (the runner's 600 ms)
		const notSaved = await hgt(), dl = (await h.t11()).draft;
		await ev(`window.__mock.storageFail(false)`); await con.clearComposer();
		heights[w] = { dock, hint, sending, unknown, notSaved, dl };
	}
	const same = (x) => x.hint > 0 && [x.sending, x.unknown, x.notSaved].every((v) => Math.abs(v - x.hint) <= 1) && x.dl === "draft not saved";
	check("final review C5 (A11Y-4): the composer keeps one height across the hint, sending, unknown and 'draft not saved', at 480 px and 360 px", same(heights[480]) && same(heights[360]), JSON.stringify(heights));
	await page.setViewportSize({ width: 1440, height: 560 }); // (the runner's Emulation.setDeviceMetricsOverride)
	try {
		await h.t11page();
		// (a settle kept as a "keeps" read: the field grows on input and is then capped; read once after the runner's 300 ms)
		await ev(`(() => { const p = document.querySelector("#prompt"); p.focus(); p.value = Array.from({ length: 30 }, (_, i) => "line " + (i + 1)).join("\\n"); p.dispatchEvent(new Event("input")); return true; })()`); await wait(300);
		const g = await ev(`({ rows: document.querySelector("#prompt").rows, field: Math.round(document.querySelector("#prompt").getBoundingClientRect().height), box: document.querySelector("#transcript").clientHeight, inner: innerHeight })`);
		// (Measured: 3641bb7 grew the field to 12 rows, 278 px, and left the transcript 32 px; capped, 5 rows, 131 px, 84 px.)
		check("final review C5 (A11Y-12): on a 560 px window a 30-line draft takes at most a quarter of the window, and the transcript keeps room", g.field <= g.inner * 0.25 + 2 && g.rows >= 3 && g.box >= 80, JSON.stringify(g));
		await con.clearComposer();
	} finally { await page.setViewportSize({ width: 1440, height: 900 }); }
});
