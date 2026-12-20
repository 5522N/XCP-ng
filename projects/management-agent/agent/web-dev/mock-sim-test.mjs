// mock-sim-test.mjs: DEV ONLY. Node test of the console's conversation simulations (Atlas phase 2 Task 8): the fixture
// routes and seams in mock-api.js that the single-file mock-up (through mock-shim.js and mock-sim.js's window.__mock) and
// the dev server (serve-dev.mjs) share. No Chrome: the EventSource look-alike, sends and scripted runs are driven
// directly, on a fake clock (node:test's mock timers), with a recording sink in place of the console.
//
//   node projects/management-agent/agent/web-dev/mock-sim-test.mjs [--serve [<port>]]
//
// --serve also starts serve-dev.mjs (on an ephemeral port, or on <port> when one is given; never 8470 or 8479) and reads the
// real SSE stream and the entries routes over HTTP. Every check prints PASS/FAIL; the exit code is the number of
// failures. It touches no host, agent, broker or Keychain.

import { mock } from "node:test";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEV = dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${String(detail).replace(/[\r\n]+/g, " ").slice(0, 300)}` : ""}`); };

// The fake clock: setTimeout, setInterval and Date are mocked; setImmediate is not, so it flushes promise chains.
mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse("2026-12-15T10:00:00Z") });
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
/** Move the fake clock on by ms in small steps, letting promise chains run between them. */
async function advance(ms, step = 10) { for (let t = 0; t < ms; t += step) { mock.timers.tick(Math.min(step, ms - t)); await flush(); } }
/** Call a promise-returning function and drive the clock until it settles (mockApi waits 60-180 ms itself). */
async function settle(fn, maxMs = 5000) {
	let out, done = false;
	fn().then((v) => { out = { ok: true, v }; done = true; }, (e) => { out = { ok: false, e }; done = true; });
	for (let t = 0; t < maxMs && !done; t += 10) await advance(10);
	if (!done) throw new Error("did not settle on the fake clock");
	return out;
}

const api = await import("./mock-api.js");
const { mockApi, mockStream, transcriptOf, streamBacklog, sendMode, sendLog, streamRun, dropStream, appendEntries, storageFail, placeQueued, withdrawQueued } = api;

/** A recording sink around the EventSource look-alike: every event in order, as the console's listeners would see it. */
function openSink(url) {
	const es = mockStream(url), seen = [];
	for (const t of ["entries", "live", "gap"]) es.addEventListener(t, (ev) => seen.push({ type: t, data: JSON.parse(ev.data) }));
	es.onopen = () => seen.push({ type: "open", state: es.readyState });
	es.onerror = () => seen.push({ type: "error", state: es.readyState });
	return { es, seen, ids: () => seen.filter((x) => x.type === "entries").flatMap((x) => x.data.map((e) => e.id)) };
}
const post = (conv, text, request_id) => settle(() => mockApi(`/api/conversations/${conv}/messages`, { method: "POST", body: JSON.stringify({ text, wait_s: 0, ...(request_id ? { request_id } : {}) }) }));
const get = async (p) => (await settle(() => mockApi(p))).v.body;

// ---- the long conversation ---------------------------------------------------------------------------------------------
{
	const t = transcriptOf("long-run");
	const roles = new Set(t.map((e) => e.role));
	check("fixture: long-run holds 450 entries, ids 1..450 ascending", t.length === 450 && t.every((e, i) => e.id === i + 1));
	check("fixture: long-run has user, assistant (some with tool calls) and tool result entries", roles.has("user") && roles.has("assistant") && roles.has("toolResult") && t.some((e) => e.role === "assistant" && e.tool_calls?.length));
	check("fixture: long-run names no IPv4 address", !/\b\d{1,3}(\.\d{1,3}){3}\b/.test(JSON.stringify(t)));
	const list = await get("/api/conversations/list");
	check("fixture: long-run is listed (not archived)", list.conversations.some((c) => c.name === "long-run" && !c.archived));
}

// ---- the stream: ?after=, newest 200, gap ------------------------------------------------------------------------------
{
	const s = openSink("/api/conversations/long-run/stream?after=0");
	check("stream: CONNECTING until opened", s.es.readyState === 0);
	await advance(100);
	const types = s.seen.map((x) => x.type);
	const gap = s.seen.find((x) => x.type === "gap"), ids = s.ids();
	check("mock: a long conversation opens on its newest 200 entries with a gap event",
		types.join(",") === "open,gap,entries,live" && gap?.data.before === 251 && ids.length === 200 && ids[0] === 251 && ids.at(-1) === 450, types.join(","));
	s.es.close();
	const s2 = openSink("/api/conversations/long-run/stream?after=400"); await advance(100);
	check("stream: ?after=400 sends 401..450 and no gap", !s2.seen.some((x) => x.type === "gap") && s2.ids().length === 50 && s2.ids()[0] === 401);
	s2.es.close();
	const s3 = openSink("/api/conversations/long-run/stream?after=junk"); await advance(100);
	check("stream: a malformed after counts as 0 (as ui.ts)", s3.ids()[0] === 251);
	s3.es.close();
	const b = streamBacklog("long-run", "250");
	check("stream: exactly 200 after the cursor still sends a gap (ui.ts's own rule)", b.gap?.before === 251 && b.entries.length === 200);
	const s4 = openSink("/api/conversations/ops/stream?after=0"); await advance(100);
	check("stream: a short conversation opens whole, no gap", !s4.seen.some((x) => x.type === "gap") && s4.ids().length === transcriptOf("ops").length);
	s4.es.close();
	const live = s4.seen.find((x) => x.type === "live");
	check("stream: an idle conversation's first live event is busy false", live?.data.busy === false);
}

// ---- the entries routes ------------------------------------------------------------------------------------------------
{
	const r = async (q) => settle(() => mockApi(`/api/conversations/long-run/entries${q}`)).then((x) => x.v);
	let x = await r("?before=201&limit=100");
	check("entries: before=201&limit=100 gives 101..200 ascending, more true", x.status === 200 && x.body.entries.length === 100 && x.body.entries[0].id === 101 && x.body.entries.at(-1).id === 200 && x.body.more === true && x.body.conversation === "long-run");
	x = await r("?before=50");
	check("entries: before=50 gives 1..49, more false", x.body.entries.length === 49 && x.body.entries[0].id === 1 && x.body.more === false);
	x = await r("?before=451&limit=500");
	check("entries: limit=500 is clamped to 200", x.body.entries.length === 200 && x.body.entries[0].id === 251 && x.body.more === true);
	x = await r("?before=451&limit=0");
	check("entries: limit=0 with before gives one entry", x.body.entries.length === 1 && x.body.entries[0].id === 450);
	const bad = [];
	for (const q of ["?before=abc", "?before=0", "?before=-1", "?before=5&after=2", "?before=5&limit=abcd", "?after=-1", "?after=1&limit=0"]) { const y = await r(q); if (y.status !== 400) bad.push(`${q}:${y.status}`); }
	check("entries: malformed before, after or limit, and before with after, answer 400", !bad.length, bad.join(" "));
	const unknown = await settle(() => mockApi("/api/conversations/no-such/entries?before=5")).then((y) => y.v);
	check("entries: an unknown conversation answers 404", unknown.status === 404);
	x = await r("?after=440");
	check("entries: after=440 gives 441..450 ascending, no more field (main.ts)", x.body.entries.length === 10 && x.body.entries[0].id === 441 && !("more" in x.body));
	x = await r("");
	check("entries: no cursor gives the first 50 (main.ts's default limit)", x.body.entries.length === 50 && x.body.entries[0].id === 1);
	x = await r("?after=0&limit=999");
	check("entries: after with limit=999 is capped at 200", x.body.entries.length === 200);
}

// ---- sends: request ids, modes -------------------------------------------------------------------------------------------
{
	const s = openSink("/api/conversations/ops/stream?after=0"); await advance(100);
	const n0 = transcriptOf("ops").length;
	let a = await post("ops", "First question", "rid-1");
	check("send ok: accepted, the user entry recorded and streamed", a.ok && a.v.status === 200 && transcriptOf("ops").length === n0 + 1 && s.ids().includes(transcriptOf("ops").at(-1).id));
	await advance(2000);
	check("send ok: the canned reply follows at 1800 ms (ui-test's msgs + 2)", transcriptOf("ops").length === n0 + 2 && transcriptOf("ops").at(-1).role === "assistant");
	const n1 = transcriptOf("ops").length;
	a = await post("ops", "First question", "rid-1");
	await advance(2000);
	check("mock: a repeated request id adds no entry", a.ok && a.v.status === 200 && transcriptOf("ops").length === n1, `${n1} → ${transcriptOf("ops").length}`);
	check("send: sendLog lists every attempt's request id in order", sendLog.slice(-2).map((x) => x.request_id).join() === "rid-1,rid-1" && sendLog.at(-1).conv === "ops");
	const idsOk = transcriptOf("ops").every((e, i, arr) => i === 0 || e.id > arr[i - 1].id);
	check("send: new entry ids keep rising after the fixture's highest", idsOk);

	sendMode("network");
	a = await post("ops", "Lost on the way", "rid-2");
	check("send network: rejects with a TypeError and records nothing", !a.ok && a.e instanceof TypeError && transcriptOf("ops").length === n1 && sendLog.at(-1).request_id === "rid-2" && sendLog.at(-1).mode === "network");

	sendMode("lost-reply");
	a = await post("ops", "Arrived, answer lost", "rid-3");
	check("send lost-reply: rejects with a TypeError but the user entry is recorded", !a.ok && a.e instanceof TypeError && transcriptOf("ops").at(-1).text === "Arrived, answer lost");
	await advance(2000);
	sendMode("ok");
	const n2 = transcriptOf("ops").length;
	a = await post("ops", "Arrived, answer lost", "rid-3");
	await advance(2000);
	check("send: a retry with the same request id after a lost reply adds no entry", a.ok && transcriptOf("ops").length === n2 && transcriptOf("ops").filter((e) => e.text === "Arrived, answer lost").length === 1);

	sendMode("slow");
	const t0 = Date.now(); let settledAt = 0;
	const p = mockApi("/api/conversations/ops/messages", { method: "POST", body: JSON.stringify({ text: "Slowly", request_id: "rid-4" }) }).then((v) => { settledAt = Date.now(); return v; });
	await advance(2900);
	check("send slow: no answer before 3 s", settledAt === 0);
	await advance(400); await p;
	check("send slow: answers after 3 s and records the entry", settledAt - t0 >= 3000 && transcriptOf("ops").some((e) => e.text === "Slowly"));
	sendMode("ok");
	await advance(2000);
	check("sendMode: an unknown mode is refused", (() => { try { sendMode("sometimes"); return false; } catch { return true; } })());
	s.es.close();
}

// ---- Atlas Task 18: a send's own record by request id (POST reply fields and GET …/requests/<id>, as send-request.ts) -----------
{
	const U = (n) => `0000000${n}-aaaa-4bbb-8ccc-${String(n).padStart(12, "0")}`;
	const req = async (conv, rid) => { const r = await settle(() => mockApi(`/api/conversations/${conv}/requests/${rid}`)); return r.ok ? r.v : { status: "rejected" }; };
	let a = await post("ops", "Placed at once", U(1));
	const placedEntry = transcriptOf("ops").at(-1).id;
	check("Task 18 mock: an ok POST answers { state: placed, entry } with the user entry's id",
		a.ok && a.v.body.state === "placed" && a.v.body.entry === placedEntry && a.v.body.submission_id && transcriptOf("ops").at(-1).text === "Placed at once", JSON.stringify(a.v?.body));
	let r = await req("ops", U(1));
	check("Task 18 mock: GET …/requests/<id> maps the id to the same entry", r.status === 200 && JSON.stringify(r.body) === JSON.stringify({ state: "placed", entry: placedEntry }), JSON.stringify(r));
	await advance(2000);
	sendMode("queued");
	const n0 = transcriptOf("ops").length;
	a = await post("ops", "Wait your turn", U(2));
	r = await req("ops", U(2));
	check("Task 18 mock: a queued POST answers { state: queued } with no entry and places nothing",
		a.ok && a.v.body.state === "queued" && !("entry" in a.v.body) && transcriptOf("ops").length === n0 && JSON.stringify(r.body) === JSON.stringify({ state: "queued" }), JSON.stringify({ a: a.v?.body, r: r.body }));
	a = await post("ops", "Wait your turn", U(3)); // another client's identical text: its own id
	sendMode("ok");
	check("Task 18 mock: placeQueued places the queued sends in order, each under its own id",
		placeQueued("ops") === 2 && transcriptOf("ops").filter((e) => e.text === "Wait your turn").length === 2);
	const [e2, e3] = transcriptOf("ops").filter((e) => e.text === "Wait your turn").map((e) => e.id);
	const r2 = await req("ops", U(2)), r3 = await req("ops", U(3));
	check("Task 18 mock: identical texts map to different entries by request id", r2.body.entry === e2 && r3.body.entry === e3 && e2 !== e3, JSON.stringify({ r2: r2.body, r3: r3.body }));
	a = await post("ops", "Wait your turn", U(2));
	check("Task 18 mock: a repeated id after placing answers the current state and entry (no new entry)", a.ok && a.v.body.state === "placed" && a.v.body.entry === e2 && transcriptOf("ops").filter((e) => e.text === "Wait your turn").length === 2);
	await advance(2000);
	sendMode("queued"); await post("ops", "Never placed", U(4)); sendMode("ok");
	check("Task 18 mock: withdrawQueued ends a queued send unplaced (state withdrawn)", withdrawQueued("ops") === 1 && JSON.stringify((await req("ops", U(4))).body) === JSON.stringify({ state: "withdrawn" }));
	check("Task 18 mock: an id with no send is unknown", JSON.stringify((await req("ops", U(9))).body) === JSON.stringify({ state: "unknown" }));
	const bad = await req("ops", "rid-1"), upper = await req("ops", U(1).toUpperCase()), nope = await req("no-such-conv", U(1));
	check("Task 18 mock: a non-UUID id is 400; an unknown conversation 404", bad.status === 400 && upper.status === 400 && nope.status === 404, JSON.stringify({ bad: bad.status, upper: upper.status, nope: nope.status }));
}

// ---- scripted runs ---------------------------------------------------------------------------------------------------------
{
	const s = openSink("/api/conversations/lab-03-setup/stream?after=0"); await advance(100);
	s.seen.length = 0;
	const n0 = transcriptOf("lab-03-setup").length;
	streamRun("lab-03-setup", [
		{ at: 0, busy: true, partial: "Reading the inventory", tools: [{ name: "vm_inventory", status: "running" }] },
		{ at: 1000, busy: true, partial: "", tools: [], entries: [{ role: "assistant", text: "", tool_calls: [{ name: "vm_inventory", arguments: {} }] }, { role: "toolResult", tool: "vm_inventory", text: "{\"ok\":true}" }] },
		{ at: 2000, busy: true, compacting: "threshold" },
		{ at: 3000, busy: true, retry: "model timed out", entries: [{ role: "assistant", text: "First part of the answer." }] },
		{ at: 4000, busy: false, failure: "aborted: owner stop", entries: [{ role: "assistant", text: "Second part." }] },
	]);
	await advance(500);
	const live0 = s.seen.filter((x) => x.type === "live");
	check("streamRun: the first live step is sent at once with partial and tools", live0.length === 1 && live0[0].data.busy === true && live0[0].data.partial === "Reading the inventory" && live0[0].data.tools[0].name === "vm_inventory");
	await advance(4000);
	const lives = s.seen.filter((x) => x.type === "live").map((x) => x.data);
	check("streamRun: one live event per step, in liveSummary's shape", lives.length === 5 && lives[2].compacting === "threshold" && lives[3].retry === "model timed out" && lives[4].busy === false && lives[4].failure === "aborted: owner stop" && Array.isArray(lives[4].tools));
	check("streamRun: several durable assistant entries in one run, ids rising", transcriptOf("lab-03-setup").length === n0 + 4 && s.ids().length === 4 && s.ids().every((id, i, a) => i === 0 || id > a[i - 1]));
	const order = s.seen.map((x) => x.type).join(",");
	check("streamRun: a step's entries arrive before its live event", order === "live,entries,live,live,entries,live,entries,live", order);
	s.es.close();
	const r = openSink("/api/conversations/lab-03-setup/stream?after=0"); await advance(100);
	check("streamRun: a stream opened afterwards replays the run's entries and the last live state", r.ids().length === n0 + 4 && r.seen.filter((x) => x.type === "live").at(-1).data.failure === "aborted: owner stop");
	r.es.close();
}

// ---- dropping the stream -----------------------------------------------------------------------------------------------------
{
	const s = openSink("/api/conversations/long-run/stream?after=420"); await advance(100);
	check("drop: the stream first sends 421..450", s.ids().length === 30 && s.es.readyState === 1);
	s.seen.length = 0;
	const n = dropStream("long-run", "transient", 3000);
	check("drop transient: CONNECTING and onerror at once", n === 1 && s.es.readyState === 0 && s.seen[0]?.type === "error" && s.seen[0].state === 0);
	appendEntries("long-run", 2); await flush();
	check("drop transient: nothing is delivered while reconnecting", s.ids().length === 0);
	await advance(3100);
	const ids = s.ids();
	check("drop transient: reopens with the ORIGINAL after and replays (duplicates included)", s.es.readyState === 1 && s.seen.some((x) => x.type === "open") && ids[0] === 421 && ids.length === 32, `${ids[0]}..${ids.at(-1)} (${ids.length})`);
	s.seen.length = 0;
	appendEntries("long-run", 3); await flush();
	check("appendEntries: n new durable entries at once, in one entries event", s.seen.filter((x) => x.type === "entries").length === 1 && s.ids().length === 3 && transcriptOf("long-run").length === 455);
	s.seen.length = 0;
	dropStream("long-run", "closed");
	await advance(5000);
	check("drop closed: CLOSED, onerror, and never reopened by the mock", s.es.readyState === 2 && s.seen.map((x) => x.type).join() === "error");
	appendEntries("long-run", 1); await flush();
	check("drop closed: a closed stream gets nothing more", s.ids().length === 0);
	const c = openSink("/api/conversations/long-run/stream?after=0"); await advance(100);
	dropStream("long-run", "transient", 3000); c.es.close(); await advance(3500);
	check("drop transient: a stream the console closed while reconnecting stays closed", c.es.readyState === 2 && !c.seen.slice(-1).some((x) => x.type === "open"));
	check("dropStream: an unknown mode is refused", (() => { try { dropStream("long-run", "sideways"); return false; } catch { return true; } })());
}

// ---- storage failure -----------------------------------------------------------------------------------------------------------
{
	class FakeStorage { constructor() { this.m = new Map(); } setItem(k, v) { this.m.set(k, String(v)); } getItem(k) { return this.m.get(k) ?? null; } }
	const st = new FakeStorage();
	storageFail(true, FakeStorage.prototype);
	let threw = null; try { st.setItem("a", "1"); } catch (e) { threw = e; }
	check("storageFail on: setItem throws a quota error", threw?.name === "QuotaExceededError" && st.getItem("a") === null);
	storageFail(true, FakeStorage.prototype); // twice on must not lose the real setItem
	storageFail(false, FakeStorage.prototype);
	st.setItem("a", "1");
	check("storageFail off: setItem works again", st.getItem("a") === "1");
}

mock.timers.reset();

// ---- serve-dev (S): the real SSE stream and the entries routes over HTTP -------------------------------------------------------
const si = process.argv.indexOf("--serve");
if (si > 0) {
	// (a port after --serve is honoured; none, or 0, asks serve-dev for an ephemeral one, read back from its ready line)
	const arg = process.argv[si + 1];
	const port = arg === undefined || arg.startsWith("--") ? 0 : Number(arg);
	if (!Number.isInteger(port) || port === 8470 || port === 8479) throw new Error("--serve needs a free port of your own (not 8470 or 8479), or none for an ephemeral one");
	const server = spawn(process.execPath, [join(DEV, "serve-dev.mjs"), String(port)], { stdio: ["ignore", "pipe", "inherit"] });
	try {
		let buf = "";
		const base = await new Promise((res, rej) => { server.stdout.on("data", (d) => { buf += d; const m = buf.match(/dev console on (http:\/\/127\.0\.0\.1:\d+)/); if (m) res(m[1]); }); server.on("exit", () => rej(new Error("serve-dev exited"))); });
		const ac = new AbortController();
		const r = await fetch(`${base}/api/conversations/long-run/stream?after=0`, { signal: ac.signal });
		const reader = r.body.getReader(); let text = "";
		while (!/event: live/.test(text)) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
		ac.abort();
		const evs = [...text.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map((m) => ({ type: m[1], data: JSON.parse(m[2]) }));
		const ent = evs.find((x) => x.type === "entries")?.data ?? [];
		check("serve-dev: the SSE stream opens long-run on its newest 200 with a gap event first", evs.map((x) => x.type).join() === "gap,entries,live" && evs[0].data.before === 251 && ent.length === 200 && ent[0].id === 251);
		const r2 = await fetch(`${base}/api/conversations/long-run/stream?after=440`); const rd2 = r2.body.getReader(); let t2 = "";
		while (!/event: live/.test(t2)) { const { value, done } = await rd2.read(); if (done) break; t2 += new TextDecoder().decode(value); }
		rd2.cancel();
		check("serve-dev: the SSE stream honours ?after=", !/event: gap/.test(t2) && JSON.parse(t2.match(/event: entries\ndata: (.*)\n/)[1])[0].id === 441);
		const e1 = await (await fetch(`${base}/api/conversations/long-run/entries?before=201&limit=100`)).json();
		check("serve-dev: entries?before= answers as Task 7", e1.entries.length === 100 && e1.entries[0].id === 101 && e1.more === true);
		const e2 = await fetch(`${base}/api/conversations/long-run/entries?before=0`);
		check("serve-dev: a bad before answers 400", e2.status === 400);
	} finally { server.kill(); }
}

console.log(`${failures ? "FAIL" : "PASS"} mock-sim-test: ${failures} failure(s)`);
process.exit(failures);
