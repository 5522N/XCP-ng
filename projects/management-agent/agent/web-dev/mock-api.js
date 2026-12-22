// mock-api.js: DEV ONLY. The fixture answers to every /api request the console makes, as a pure function (no DOM), so
// the same routes serve the single-file mock-up (through mock-shim.js and core.js's transport seam) and the dev server
// web-dev/serve-dev.mjs (which serves the REAL web/ modules under the production Content-Security-Policy).
//
// mockApi(path, opts) → Promise<{ status, body }>. Conversation messages are pushed to subscribers registered with
// onEvent(fn), which the shim's EventSource look-alike and the dev server's SSE stream relay.

import { MOCK_VMS, mockBios, mockAudit, mockMemory, mockMemoryHistory, MOCK_INVENTORY, MOCK_NETWORKS, MOCK_MISC, MOCK_TRANSCRIPT, mockStats, mockActivity, mockVm, mockHardwareCritical, mockHardwareBetween, MOCK_METRIC_NAMES, MOCK_METRIC_UUIDS, MOCK_METRIC_VM_NAMES, MOCK_JOB_OUTPUT, mockAvailability, mockOutages, mockArcGaps, MOCK_REPORTS, MOCK_DIGEST, MOCK_EXPLAIN, MOCK_LONG_RUN } from "./fixtures.js";
import { RICH_EVERY, RICH_HOSTILE } from "./richtext-fixtures.js";
import { MOCK_CHART_TEXTS } from "./chart-fixtures.js";

// One transcript per conversation: ops has the fixture exchange, triage a short report, the rest start empty. A new
// conversation appears in /api/conversations once its first message is sent (as in the agent).
const TRIAGE = [{ id: 1, role: "user", text: "Alert from guard: sbx-alpha-03 probed 14 ports on the backend network." }, { id: 2, role: "assistant", text: "**Lead:** the probes came from a port scanner started inside the sandbox at 18:51. It was contained (paused) at 18:52; nothing reached the backend VMs. Releasing it needs the owner's Touch ID." }];
// Atlas Task 15: the "rich" conversation: every construct, the hostile text, a 20-line code block with a tool call whose arguments
// run past the card's 120-character summary, its JSON result, and an owner line full of markdown characters (shown as typed).
const RICH_LONG_CODE = "A long block:\n\n```bash\n" + Array.from({ length: 20 }, (_, i) => `if true; then echo "line ${i + 1}"; fi # c`).join("\n") + "\n```";
const RICH_CALL_ARGS = { name: "web-01", command: "journalctl -u nginx --since '-2h' --no-pager | tail -n 200", reason: "the owner asked why nginx restarted twice this morning", window: "w-mock0001" };
const RICH_CONV = [{ id: 1, role: "user", text: "Show me every construct, then the hostile one." }, { id: 2, role: "assistant", text: RICH_EVERY }, { id: 3, role: "assistant", text: RICH_HOSTILE },
	{ id: 4, role: "assistant", text: RICH_LONG_CODE, tool_calls: [{ name: "vm_exec", arguments: RICH_CALL_ARGS }] },
	{ id: 5, role: "toolResult", tool: "vm_exec", text: JSON.stringify({ exit: 0, lines: 2, out: ["nginx restarted", "nginx restarted"] }) },
	{ id: 6, role: "user", text: "**not bold** `not code` # not a heading [not](https://example.org/) <b>x</b>" }];
const transcripts = new Map([["ops", MOCK_TRANSCRIPT.slice()], ["triage", TRIAGE], ["lab-03-setup", []], ["old-drill", [{ id: 1, role: "user", text: "Run the restore drill on test-arch-01." }]],
	// Task 3b: a per-incident triage conversation (read-only in the console; the agent refuses messages to it).
	["incident-guard-web-01-1", [{ id: 1, role: "assistant", text: "SUMMARY: expected: a planned scan of web-01." }]],
	// Atlas phase 2 Task 8: a 450-entry conversation (the stream opens on its newest 200 with a gap; older pages by ?before=).
	["long-run", MOCK_LONG_RUN.slice()],
	// Atlas Task 15: the rich-text fixtures (Task 12) and the chart blocks (Task 14) as durable assistant entries, each in a
	// conversation of its own so ops's counts stay as they were and "seven" is alone in its view (six drawn, the seventh capped).
	// "charts" holds the absolute, relative and unknown blocks and the paragraph that only CLAIMS the console's provenance.
	["rich", RICH_CONV],
	["charts", [{ id: 1, role: "user", text: "Chart the CPUs, the inlet and the controller." }, { id: 2, role: "assistant", text: MOCK_CHART_TEXTS.absolute }, { id: 3, role: "assistant", text: MOCK_CHART_TEXTS.relative },
		{ id: 4, role: "assistant", text: MOCK_CHART_TEXTS.unknown }, { id: 5, role: "assistant", text: MOCK_CHART_TEXTS.claim }]],
	["charts-seven", [{ id: 1, role: "user", text: "Seven charts at once." }, { id: 2, role: "assistant", text: MOCK_CHART_TEXTS.seven }]]]);
// Archiving (agent src/archive.ts): "old-drill" starts archived by the automatic sweep; the rules mirror the agent's
// (ops refused, unknown names refused, a message restores). lastUsed: hours since each conversation was used.
const PROTECTED = ["ops", "watch", "triage"];
const archived = new Map([["old-drill", { at: new Date(Date.now() - 2 * 86400_000).toISOString(), by: "auto" }]]);
const lastUsedH = { ops: 0.2, triage: 5, "lab-03-setup": 30, "old-drill": 130, "incident-guard-web-01-1": 2, "long-run": 1, rich: 1.5, charts: 1.6, "charts-seven": 1.7 };
// Atlas Task 9: last_active is fixed at load time (T0 minus lastUsedH) and moves only when an entry is recorded (touched), as the
// agent's does; computing it from "now" on every read made every conversation look freshly active to the switcher's activity dot.
const T0 = Date.now();
const touched = new Map(); // conv -> ms of its newest recorded entry
const convRows = () => [...transcripts.keys()].sort((a, b) => (a === "ops" ? -1 : b === "ops" ? 1 : a.localeCompare(b))).map((k) => {
	const a = archived.get(k);
	return { name: k, id: MOCK_MISC.conversations[k] ?? transcripts.get(k).length, last_active: new Date(touched.get(k) ?? T0 - (lastUsedH[k] ?? 0) * 3600_000).toISOString(),
		archived: !!a, archived_at: a?.at ?? null, archived_by: a?.by ?? null, protected: PROTECTED.includes(k) };
});
export const transcriptOf = (conv) => transcripts.get(conv) ?? [];
const listeners = new Set();
/** Subscribe to stream events: fn(type, data, conv). */
export function onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
// Entry ids rise across every conversation (as pi-durable's do), always above the highest fixture id: a new entry of
// long-run (ids up to 450) must come after its last one, or a stream's "id > last" filter would drop it.
let lastId = Math.max(999, ...[...transcripts.values()].flat().map((e) => e.id));
const newId = () => ++lastId;

const json = (body, status = 200) => Promise.resolve({ status, body: structuredClone(body) });
const delay = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
/** Which hardware fixture GET /api/view/hardware serves: "ok", "critical", "between", "slotcold" (the ui-test flips it), and
 *  "error", "empty", "noctrl" (scene3d-test, Atlas phase 3 Task 3), "off" (monitor switched off, a 2 h old reading) and "stale" (a
 *  10 min old reading), "hot" (inlet at attention, CPU 1 at fault) (Task 3 fix round 1). */
export const hwVariant = { v: "ok" };
/** "ok" or "none": which firmware fixture GET /api/view/firmware serves ("none" = no check has run yet, latest null). */
export const fwVariant = { v: "ok" };
// Task 9: every Stop the console POSTed (path and body), read back by the UI test through window.__mock.stopLog.
export const stopLog = [];
// Task 9 fix round 1: test hooks. delegationsDelay slows /api/delegations (the await between building a running card and
// attaching it); addRunning adds a running host plan with the given job text; setJob changes a plan's job text.
export const delegationsDelay = { ms: 0 };
export function addRunning(id, text) {
	MOCK_MISC.approvals.running.push({ id, verb: "host_maintenance", status: "executing", summary: `Host maintenance ${id}`, created: new Date().toISOString(), finished: null, key: "agent-ops-92" });
	MOCK_JOB_OUTPUT[id] = text; return true;
}
export function setJob(id, text) { MOCK_JOB_OUTPUT[id] = text; return true; }
/** The hardware fixture as the broker serves it with a frozen reading (Task 3 fix round 1): readings.at `ageMs` old, plus `extra`
 *  ({ enabled: false } = the monitor switched off; the broker keeps and still returns its last reading). */
function mockHardwareAged(ageMs, extra = {}) {
	const hw = structuredClone(MOCK_MISC.hardware);
	hw.readings.at = new Date(Date.now() - ageMs).toISOString();
	return Object.assign(hw, extra);
}
/** Hot zones (Task 3 fix round 1): the inlet at 33 of 42 C (79 %: attention) and CPU 1 at 64 of 70 C (91 %: fault). */
function mockHardwareHot() {
	const hw = structuredClone(MOCK_MISC.hardware);
	hw.readings.sensors.find((x) => x.name === "01-Inlet Ambient").c = 33;
	hw.readings.sensors.find((x) => x.name === "02-CPU 1").c = 64;
	return hw;
}
/** The hardware fixture with the controller's disks replaced (Atlas phase 3 Task 3): [] = a good read listing none; null = the
 *  controller not read (the broker sends readings.ctrl null when dom0's read is stale or pending). */
function mockHardwareCtrl(disks) {
	const hw = structuredClone(MOCK_MISC.hardware);
	if (disks === null) hw.readings.ctrl = null; else hw.readings.ctrl.disks = disks;
	return hw;
}
/** The hardware fixture with the controller's slot sensor (08-PCI 1) cool, so it falls out of the five hottest rows. */
function mockHardwareSlotCold() {
	const hw = structuredClone(MOCK_MISC.hardware);
	hw.readings.sensors.find((s) => s.name === "08-PCI 1").c = 20;
	return hw;
}
/** Wave 1.1 metrics view: "ok", "error" (the broker's { error: "metrics store unavailable" }) or "empty" (no series). `log` keeps the
 *  query strings of the calls (the ui-test reads from/to/series back). */
export const metricsVariant = { v: "ok" };
export const metricsLog = [];
/** VM history and availability: "ok", "error" (the broker's { error: "availability unavailable" }) or "empty" (no VM in the answer).
 *  `log` keeps the query strings of the calls (the ui-test reads days/vm/format back). */
export const availVariant = { v: "ok" };
/** Restore proofs (roadmap 2.7): "ok" (the fixture), "error" (the broker had no restore proofs to give), "off" (RESTORE_OFF:
 *  no next test, the ledger still served) or "missing" (an older agent without the view: 404). `shotLog` keeps the uuids whose
 *  boot screenshot the console asked for (mock-shim.js media.restoreShot). */
export const restoresVariant = { v: "ok" };
/** Roadmap 2.2 (host_bios): "ok" (a running watch and the experiments), "idle" (no running experiment), "cycle" (running, in its
 *  host cycle), "error" (the broker had no BIOS view to give) or "missing" (an older agent without the view: 404). */
export const biosVariant = { v: "ok" };
/** Roadmap 3.2: the Audit tab: "ok", "fail" (the broker's check names a failing seq), "nokey", "error" (the broker could not give
 *  it) or "missing" (an older agent without the view: 404). `auditLog` keeps the query strings asked for (verify=1). */
export const auditVariant = { v: "ok" };
/** Roadmap 3.3: the Memory tab: "ok" (three entries, two drafts), "empty", "error" (the broker could not give it) or "missing"
 *  (an older agent without the view: 404). */
export const memoryVariant = { v: "ok" };
/** Final review I4: every history query the Memory tab asked (read back by ui-test.mjs through window.__mock.memoryLog). */
export const memoryLog = [];
export const auditLog = [];
export const shotLog = [];
export const availLog = [];

/** Atlas phase 3 Task 6 (design §14 P3-4, §15 R9-A/R9-B): the Layers reads, i.e. /api/view/metrics asked for `vm.<uuid>.<metric>` of a
 *  fleet guest (MOCK_VMS; the chart fixtures' own MOCK_METRIC_UUIDS keep their old answers). The broker's raw form: one sample a minute
 *  at its real time, a null MARKER after the last sample before a gap. `v` (every guest) and `by[uuid]` (one guest) choose:
 *  "staggered" (the default: the first uuid of the request sampled at :10 past each minute, any other at :40, so a reader that compares
 *  array positions misplaces them), "gap10" (staggered, minus the ten samples 30 to 20 minutes before `to`, with the null marker),
 *  "zero" (staggered times, every value a measured 0), "uncollected" (points: [], the broker's answer for a series with no rows in the window, whether never collected or
 *  only not in this hour; the console reads it as "empty", ruling T6-N) or "error"
 *  (the whole read answers the broker's { error: "metrics store unavailable" }).
 *  (Atlas phase 3 final fix wave item 6, Codex 010-03) "txold": staggered, but the SECOND directions (net_tx_bps, disk_read_bps) only from
 *  47 to 19 minutes before `to` (about 29 one-minute slots, the newest about 19 min old); "rxgone": staggered, but the MAIN directions
 *  (net_rx_bps, disk_write_bps) left out of the answer entirely, the second ones as in "txold". */
export const layersVariant = { v: "staggered", by: {} };
/** The hold (ms) of each coming Layers read, taken in order at the START of each request (before the mock's jitter), so a test can
 *  deliver an older pair's reply after a newer one's: layersDelay.queue = [2500, 0] holds the next read 2.5 s and the one after not. */
export const layersDelay = { queue: [] };
const LAYER_RE = /^vm\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(cpu|mem_used_mib|net_rx_bps|net_tx_bps|disk_read_bps|disk_write_bps)$/;
/** Fleet guests the store has history for: every guest at load (a guest removed later keeps its history, as in the broker) and any
 *  guest in the fleet now (a replacement's new uuid). */
const LAYER_KNOWN = new Set(MOCK_VMS.map((v) => v.uuid));
const layerUuid = (n) => { const m = LAYER_RE.exec(n); return m && !MOCK_METRIC_UUIDS.includes(m[1]) && (LAYER_KNOWN.has(m[1]) || MOCK_VMS.some((v) => v.uuid === m[1])) ? m[1] : null; };
/** The asked names that are Layers series (in the order asked). */
const layerNamesOf = (url) => (url.searchParams.get("series") ?? "").split(",").filter((n) => layerUuid(n) !== null);
/** One Layers series over [from, to] for the uuid at position k among the request's uuids, per its variant. */
function layerSeries(name, k, from, to) {
	const uuid = layerUuid(name), metric = name.slice(name.lastIndexOf(".") + 1), v = layersVariant.by[uuid] ?? layersVariant.v, MIN = 60_000;
	if (v === "uncollected") return { name, step: "raw", points: [] };
	if (v === "rxgone" && (metric === "net_rx_bps" || metric === "disk_write_bps")) return null; // (final fix wave item 6: absent from the answer)
	const older = (v === "txold" || v === "rxgone") && (metric === "net_tx_bps" || metric === "disk_read_bps");
	const off = k === 0 ? 10_000 : 40_000, base = { cpu: 9, mem_used_mib: 1600, net_rx_bps: 240_000, net_tx_bps: 120_000, disk_read_bps: 600_000, disk_write_bps: 1_100_000 }[metric];
	const points = [];
	for (let t = Math.ceil((from - off) / MIN) * MIN + off; t <= to; t += MIN) {
		if (v === "gap10" && t >= to - 30 * MIN && t < to - 20 * MIN) { if (points.length && points.at(-1)[1] !== null) points.push([points.at(-1)[0] + MIN, null]); continue; }
		if (older && (t < to - 47 * MIN || t > to - 19 * MIN)) continue; // (final fix wave item 6: the second direction's own, older window)
		const m = Math.floor(t / MIN);
		points.push([t, v === "zero" ? 0 : +(base * (1 + 0.35 * Math.sin(m / 7 + k))).toFixed(metric === "cpu" ? 2 : 0)]);
	}
	return { name, step: "raw", points };
}

/** A placeholder answer for /api/view/metrics, shaped like the broker's /v1/metrics: hw.inlet has ONE gap (a null in the middle),
 *  every other series is whole; markers sit inside the asked range, with a label that carries markup to prove it stays text. */
function mockMetrics(url) {
	metricsLog.push(url.search);
	if (metricsVariant.v === "error") return json({ error: "metrics store unavailable" });
	if (url.searchParams.get("list") === "1") return json({ names: MOCK_METRIC_NAMES });
	const to = Date.parse(url.searchParams.get("to") ?? "") || Date.now(), from = Date.parse(url.searchParams.get("from") ?? "") || to - 6 * 3600_000;
	const n = Math.min(Number(url.searchParams.get("points")) || 120, 300);
	// Only series the store knows are answered (as the broker does), so a console asking for a wrong name gets nothing back.
	const names = (url.searchParams.get("series") ?? "").split(",").filter((n) => MOCK_METRIC_NAMES.includes(n));
	// (Atlas phase 3 Task 6: the Layers series of fleet guests, per layersVariant; the uuids' order is the request's)
	const lnames = layerNamesOf(url), luuids = [...new Set(lnames.map(layerUuid))];
	if (lnames.length && (layersVariant.v === "error" || luuids.some((u) => layersVariant.by[u] === "error"))) return json({ error: "metrics store unavailable" });
	const lseries = lnames.map((n) => layerSeries(n, luuids.indexOf(layerUuid(n)), from, to)).filter(Boolean); // (fix wave item 6: "rxgone" leaves series out)
	const series = metricsVariant.v === "empty" ? lseries : lseries.concat(names.map((name, k) => ({ name, step: to - from > 48 * 3600_000 ? "1h" : to - from > 6 * 3600_000 ? "5m" : "raw",
		points: Array.from({ length: n }, (_, i) => {
			if (name === "hw.inlet" && i >= Math.floor(n * 0.45) && i < Math.floor(n * 0.55)) return [Math.round(from + (i / (n - 1)) * (to - from)), null]; // the gap
			if (name.startsWith("hw.fan.") && i >= Math.floor(n * 0.3) && i < Math.floor(n * 0.4)) return [Math.round(from + (i / (n - 1)) * (to - from)), null]; // every fan unread here: the average is null
			// Roadmap 2.2: the BIOS cards ask for hw.ctrl ALONE (their before-window and 7-day band): answer it near the controller's
			// real level, so the mock card's history sits beside its watch readings. Every other query is unchanged.
			const base = name === "hw.ctrl" && names.length === 1 ? 59 : name.startsWith("hw.fan.") ? 32 : name.endsWith(".mem_used_mib") ? 2048 : name.endsWith(".cpu") ? 12 : 30 + k * 3;
			return [Math.round(from + (i / (n - 1)) * (to - from)), +(base + Math.sin(i / 9 + k) * (name.endsWith(".mem_used_mib") ? 200 : 3)).toFixed(2)];
		}) })));
	// A VM with a third unit: net_rx_bps is returned beside cpu and memory for the last placeholder VM.
	if (names.includes(`vm.${MOCK_METRIC_UUIDS[2]}.cpu`) && metricsVariant.v !== "empty") series.push({ name: `vm.${MOCK_METRIC_UUIDS[2]}.net_rx_bps`, step: "raw", points: Array.from({ length: n }, (_, i) => [Math.round(from + (i / (n - 1)) * (to - from)), 1500 + i * 40]) });
	const at = (f) => Math.round(from + f * (to - from));
	// Final-review I2: "manyplans" sends 120 plan markers and ONE BIOS marker newer than all of them (the old ascending cut at 60
	// dropped it); the chart must still draw the BIOS line and label.
	if (metricsVariant.v === "manyplans") {
		const many = [...Array.from({ length: 120 }, (_, i) => ({ at: at(0.05 + (i / 119) * 0.8), kind: "plan", label: `plan ${i}` })), { at: at(0.95), kind: "bios", label: "ThermalConfig" }];
		return json({ series, markers: many, labels: {} });
	}
	const markers = [{ at: at(0.2), kind: "plan", label: "plan p-41" }, { at: at(0.35), kind: "boot", label: "web-01 boot" }, { at: at(0.5), kind: "firmware", label: "iLO 2.99 <b>x</b>" }, { at: at(0.65), kind: "bios", label: "BIOS" }, { at: at(0.8), kind: "broker", label: "broker start" }, { at: at(0.9), kind: "hardware", label: "fan 6" }];
	// Roadmap 3.6: the fast rise (a trend marker at a FIXED time, so its rise: key is the same in every range) when in range.
	if (metricsVariant.v !== "empty" && MOCK_EXPLAIN.rise.at >= from && MOCK_EXPLAIN.rise.at <= to) markers.push({ ...MOCK_EXPLAIN.rise });
	const body = { series, markers, labels: Object.fromEntries(MOCK_METRIC_UUIDS.map((u, i) => [`vm.${u}`, MOCK_METRIC_VM_NAMES[i]])) };
	// &unusual=1 (Task 1's shape): the runs of the judged series asked for that overlap the window (a run that began before the
	// window starts at its first whole hour, since_clamped), which series were scored, and the window judged.
	if (url.searchParams.get("unusual") === "1") {
		const H = 3600_000, judged = names.filter((n) => JUDGED.includes(n)), hStart = Math.ceil(from / H) * H, hEnd = Math.floor(to / H) * H;
		const runs = metricsVariant.v === "empty" ? [] : MOCK_EXPLAIN.runs.filter((r) => judged.includes(r.series) && r.until > hStart && r.since < hEnd)
			.map((r) => (r.since < hStart ? { ...r, since: hStart, since_clamped: true } : { ...r }));
		body.unusual = { runs, scored: judged.filter((n) => MOCK_EXPLAIN.scored.includes(n)), judged, hours: Math.max(0, (hEnd - hStart) / H), from: hStart, to: hEnd };
	}
	return json(body);
}
const JUDGED = ["hw.inlet", "hw.cpu1", "hw.cpu2", "hw.ctrl", "hw.ctrl.slot", "hw.pcizone.max"];

// ---- Explain this (roadmap 3.6, Task 6): the agent's /api/explain routes on fixtures (MOCK_EXPLAIN). A feed key is computed
// from the item exactly as the agent's explain.ts feedKey does (first 12 hex of SHA-256 over at, duty, level and text joined
// by newlines), so the console's own key must match it. A hardware watch trend line resolves to its rise: key (Ruling L).
// A fixture marked `queue` answers "queued, position 2" until window.__mock.explainReady(key) is called; then it is kept.
// explainLog keeps every POST (path and body) for the UI test.
export const explainLog = [];
const exState = new Map(); // key -> { rec, status, ready, ask }
const exReady = new Set();
export function explainReady(key) { exReady.add(key); return true; }
async function sha12(t) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)); return [...new Uint8Array(b)].slice(0, 6).map((x) => x.toString(16).padStart(2, "0")).join(""); }
const feedItemKey = async (i) => `feed:${await sha12(`${i.at}\n${i.duty}\n${i.level}\n${i.text}`)}`;
const EX_KEY = /^(feed:[0-9a-f]{12}|unusual:[a-z0-9.]+:(up|down):[0-9]{1,15}|rise:[0-9]{1,15}:trend:(ctrl|inlet))$/;
/** The fixture a key resolves to: { key (the key it is stored under), rec, last } or null. */
async function exResolve(key) {
	if (key.startsWith("feed:")) {
		for (const i of MOCK_MISC.watch.items) {
			if (await feedItemKey(i) !== key) continue;
			const explainable = (i.level === "alert" && i.duty !== "triage") || (i.level === "info" && i.duty === "hardware" && i.text.startsWith("hardware watch "));
			if (!explainable) return null;
			if (/^hardware watch trend:ctrl:/.test(i.text)) return exResolve(`rise:${MOCK_EXPLAIN.rise.at}:trend:ctrl`);
			const rec = MOCK_EXPLAIN.byText[i.text];
			return rec ? { key, rec: { ...rec, snapshot: { at: i.at, text: i.text, ...rec.snapshot } }, last: MOCK_EXPLAIN.last[i.text] ?? [] } : null;
		}
		return null;
	}
	return Object.hasOwn(MOCK_EXPLAIN.byKey, key) ? { key, rec: MOCK_EXPLAIN.byKey[key], last: [] } : null;
}
function exStatus(key) {
	const st = exState.get(key);
	if (!st) return null;
	// A follow-up is answered on the first read after it was asked: answered BEFORE the record is copied (Task 6 M1), so that read
	// already shows it (copying first made it take two polls and the ui-test wait 9 s).
	for (const a of st.rec.asks) if (a.pending && Date.now() - Date.parse(a.at) > 1000) { delete a.pending; a.answer = "This is the mock-up: the agent would answer here, from the item's own conversation."; }
	const { queue, ...rec } = st.rec;
	const explanation = { key, ...rec, asks: st.rec.asks.map((a) => ({ ...a })) };
	if (st.status === "queued" && exReady.has(key)) st.status = "kept";
	if (st.status === "working" && Date.now() - st.started > 1500) { st.status = "kept"; delete st.rec.stale; delete explanation.stale; }
	if (st.status === "queued") return { key, status: "queued", position: 2, waiting: 3, by: "owner" };
	if (st.status === "working") return { key, status: "working", by: "owner", started: new Date(st.started).toISOString(), ...(st.had ? { explanation, last: st.last } : {}) };
	return { key, status: "kept", explanation, last: st.last };
}
async function mockExplain(p, method, body, url) {
	if (p === "/api/explain" && method === "GET") {
		// Kept answers only (the agent's list also has queued and working rows; the console keys its tags on kept ones).
		const rows = [];
		for (const i of MOCK_MISC.watch.items) { const r = await exResolve(await feedItemKey(i)).catch(() => null); if (r && !r.rec.queue && !rows.some((x) => x.key === r.key)) rows.push({ key: r.key, kind: r.rec.kind, status: "kept", verdict: r.rec.verdict, at: r.rec.at, flags: r.rec.flags, ...(r.rec.stale ? { stale: r.rec.stale } : {}) }); }
		for (const [k, rec] of Object.entries(MOCK_EXPLAIN.byKey)) if (!rec.queue && !rows.some((x) => x.key === k)) rows.push({ key: k, kind: rec.kind, status: "kept", verdict: rec.verdict, at: rec.at, flags: rec.flags });
		for (const [k, st] of exState) { const s = exStatus(k); const row = rows.find((x) => x.key === k); if (row) Object.assign(row, { status: s.status, verdict: s.explanation?.verdict ?? null }); else if (s.status === "kept") rows.push({ key: k, kind: st.rec.kind, status: "kept", verdict: st.rec.verdict, at: st.rec.at, flags: st.rec.flags }); }
		return json({ explanations: rows });
	}
	if (p === "/api/explain" && method === "POST") {
		explainLog.push({ path: p, body });
		const key = typeof body.key === "string" ? body.key : "";
		if (!EX_KEY.test(key)) return json({ error: "not an explainable key" }, 400);
		const r = await exResolve(key);
		if (!r) return json({ error: "nothing to explain under this key" }, 404);
		let st = exState.get(r.key);
		if (!st) { st = { rec: structuredClone(r.rec), last: r.last, status: r.rec.queue ? "queued" : "kept" }; exState.set(r.key, st); }
		if (body.again === true && st.status === "kept") Object.assign(st, { status: "working", started: Date.now(), had: true });
		return json(exStatus(r.key));
	}
	const m = p.match(/^\/api\/explain\/([^/]+)(?:\/(rate|ask|lesson))?$/);
	if (!m) return json({ error: "not found" }, 404);
	const key = decodeURIComponent(m[1]);
	if (!EX_KEY.test(key)) return json({ error: "not an explainable key" }, 400);
	if (!exState.has(key)) return json({ error: "not explained" }, 404);
	if (!m[2] && method === "GET") return json(exStatus(key));
	if (method !== "POST") return json({ error: "method not allowed" }, 405);
	explainLog.push({ path: p, body });
	const st = exState.get(key);
	if (m[2] === "rate") {
		if (body.rating !== "right" && body.rating !== "wrong") return json({ error: "rating must be right or wrong" }, 400);
		st.rec.rating = body.rating; if (body.note) st.rec.rating_note = String(body.note).slice(0, 200); else delete st.rec.rating_note;
		return json(exStatus(key));
	}
	if (m[2] === "ask") {
		const q = String(body.text ?? "").trim();
		if (!q) return json({ error: "a question is required" }, 400);
		if (st.rec.asks.some((a) => a.pending)) return json({ error: "a question is already waiting" }, 409);
		st.rec.asks.push({ at: new Date().toISOString(), text: q.slice(0, 500), answer: "", pending: true });
		return json(exStatus(key));
	}
	// lesson: the guard alert already has an open draft at the broker (its 409 reason, in the agent's fixed words).
	if (st.rec.kind !== "feed") return json({ error: "lessons come from alerts" }, 400);
	if (st.rec.snapshot?.fp) return json({ error: "a draft for this alert is already open (fingerprint_open)" }, 409);
	st.rec.lesson = { at: new Date().toISOString(), draft: "d7" };
	return json({ draft: "d7" });
}

const refresh = { runningUntil: 0, last: new Map() };
/** Digest tab (Task 5): "on", "off" (AGENT_DIGEST=off: { mode: "off" }) or "capoff" (the capacity view fails as with METRICS_OFF).
 *  `log` keeps every /api/view/digest query string (the ui-test checks a repaint passes the window's start back). */
export const digestVariant = { v: "on" };
export const digestLog = [];
/** Every /api/view/capacity query string: a stored digest must never ask for it (it carries its own figures). */
export const capacityLog = [];
/** /api/view/digest and /api/view/digests as the agent answers them (ui.ts): since (with or without a start), daily, weekly. */
function mockDigest(p, url) {
	if (digestVariant.v === "off") return json({ mode: "off" });
	const kind = url.searchParams.get("kind") ?? (p === "/api/view/digest" ? "since" : "");
	if (p === "/api/view/digests") return kind === "daily" || kind === "weekly" ? json({ mode: "on", kind, items: MOCK_DIGEST.list[kind] }) : json({ error: "kind must be daily or weekly" }, 400);
	digestLog.push(url.search);
	if (kind === "since") {
		const s = url.searchParams.get("since"), t = s ? Date.parse(s) : MOCK_DIGEST.defaultFrom;
		if (s && !Number.isFinite(t)) return json({ error: "since must be an ISO time such as 2026-12-11T09:00:00Z" }, 400);
		const clamped = t < MOCK_DIGEST.defaultFrom - 29 * 86_400_000;
		return json(MOCK_DIGEST.since(clamped ? MOCK_DIGEST.defaultFrom - 29 * 86_400_000 : t, clamped ? "clamped to the last 30 days" : undefined));
	}
	if (kind !== "daily" && kind !== "weekly") return json({ error: "kind must be since, daily or weekly" }, 400);
	const id = url.searchParams.get("id") || MOCK_DIGEST.list[kind][0].id;
	return Object.hasOwn(MOCK_DIGEST[kind], id) ? json(MOCK_DIGEST[kind][id]) : json({ error: `no ${kind} digest ${id}` }, 404);
}

/** Atlas Task 4 (the idle budget): every call mockApi answers, in order, as { path, method, at, limited } (at = Date.now() when it
 *  was asked). The ui-test clears it (calls.length = 0) at the start of a window and counts the paths in it. `limited` (Task 16
 *  carry, ST-5): the call came with an abort signal, which core.js api() passes only when the caller gave a time limit
 *  (timeoutMs), so a test can see which reads are bounded without waiting out the 90 s limit itself. */
export const callLog = [];
/** Atlas Task 9 fix round 1: list reads to fail (n), and the delay (ms) of a ?before= entries read. */
export const convReadFail = { n: 0 };
export const entriesDelay = { ms: 0 };
/** Atlas Task 15: the delay (ms) of a metrics DATA read (?series=; never the ?list=1 read), so a test can scroll while a chart
 *  block's data is on its way and check where the reader is once it grows in place (ruling T9-e). */
export const metricsDelay = { ms: 0 };
export async function mockApi(path, opts = {}) {
	callLog.push({ path: String(path), method: opts.method ?? "GET", at: Date.now(), limited: Boolean(opts.signal) });
	const url = new URL(path, "http://mock.invalid");
	if (url.pathname === "/api/ui/client-error" || url.pathname === "/api/ui/logout") return json({ ok: true });
	const p = url.pathname, method = opts.method ?? "GET", body = opts.body ? JSON.parse(opts.body) : {};
	const name = url.searchParams.get("name");
	// (Atlas phase 3 Task 6: a Layers read takes its hold NOW, at the start of the request, before the jitter below)
	const layerHold = method === "GET" && url.pathname === "/api/view/metrics" && layersDelay.queue.length && layerNamesOf(url).length ? Math.max(0, Number(layersDelay.queue.shift()) || 0) : 0;
	// Atlas Task 23 (Codex 005-02): a scripted GET takes its entry and its body NOW, when the request starts (before the jitter
	// below), so two overlapping reads answer in the order the script says, each with the body of its own entry.
	if (method === "GET") {
		for (const [pre, list] of getSeam.script) {
			if (!p.startsWith(pre) || !list.length) continue;
			const e = list.shift(), st = Number(e.status) || 200, b = st >= 400 ? { error: `mock: ${p} scripted failure (test)` } : structuredClone(e.body);
			await delay(Math.max(0, Number(e.ms) || 0));
			return json(b, st);
		}
	}
	await delay(60 + Math.random() * 120);
	if (p === "/api/explain" || p.startsWith("/api/explain/")) return mockExplain(p, method, body, url);
	if (method === "GET") {
		// Final review A1/C1 test seams: a GET whose path starts with a prefix in getSeam.delay is held that long first (a hung read:
		// the console's opt-in timeouts end it); one in getSeam.fail answers with its status (502: the broker not answering; 404).
		for (const [pre, ms] of getSeam.delay) if (p.startsWith(pre)) { await delay(ms); break; }
		for (const [pre, st] of getSeam.fail) if (p.startsWith(pre)) return json({ error: `mock: ${p} failing on purpose (test)` }, st);
		// Atlas Task 23 (Codex 005-01): a GET whose path starts with a prefix in getSeam.body answers 200 with exactly that body (null,
		// {}, a wrongly typed field), so a test can feed each authority source an answer of the wrong shape.
		for (const [pre, b] of getSeam.body) if (p.startsWith(pre)) return json(b);
		// Atlas phase 2 Task 8: a conversation's entries, ?before= as Task 7's ui.ts route and ?after= as main.ts's.
		const ent = p.match(/^\/api\/conversations\/([^/]+)\/entries$/);
		if (ent) {
			// Atlas Task 9 fix round 1: entriesDelay holds an older-entries read (?before=) so a test can restart the view meanwhile.
			if (url.searchParams.has("before") && entriesDelay.ms) await delay(entriesDelay.ms);
			return entriesRoute(decodeURIComponent(ent[1]), url.searchParams);
		}
		// Atlas Task 18: one send by its own request id, as ui.ts (send-request.ts): the id must be the console's UUID form (400),
		// the conversation must exist (404); then { state, entry? } from the recorded submission, or { state: "unknown" }.
		const req = p.match(/^\/api\/conversations\/([^/]+)\/requests\/([^/]*)$/);
		if (req) {
			const conv = decodeURIComponent(req[1]), rid = req[2];
			if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(rid)) return json({ error: "bad request id" }, 400);
			if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(conv) || !transcripts.has(conv)) return json({ error: `no conversation called ${conv}` }, 404);
			return json(requestViewOf(conv, rid));
		}
		// Atlas Task 9 fix round 1: convReadFail.n > 0 fails that many list reads (both routes) with 503, as an agent not answering.
		if ((p === "/api/conversations" || p === "/api/conversations/list") && convReadFail.n > 0) { convReadFail.n--; return json({ error: "mock: the agent is not answering" }, 503); }
		if (p === "/api/conversations") return json(Object.fromEntries([...transcripts.keys()].map((k) => [k, MOCK_MISC.conversations[k] ?? transcripts.get(k).length])));
		if (p === "/api/conversations/list") return json({ auto_days: 3, protected: PROTECTED, conversations: convRows() });
		if (p === "/api/status") return json(MOCK_MISC.status);
		if (p === "/api/approvals") return approvalsFail.on ? json({ error: "mock: the broker did not answer" }, 502) : json(MOCK_MISC.approvals);
		if (p === "/api/delegations") { if (delegationsDelay.ms) await delay(delegationsDelay.ms); return json(MOCK_MISC.delegations.filter((w) => !w.ended)); }
		if (p === "/api/watch") return json(MOCK_MISC.watch);
		// The passkeys page (served by serve-dev.mjs; ui-test audits its style): one placeholder credential, so the page
		// draws its list (fingerprint and id are dummies; nothing here is a real key).
		if (p === "/api/passkeys") return json({ credentials: [{ label: "owner · mac touch id", fingerprint: "SHA256:placeholder0000", alg: "ES256", created: "2026-12-01T09:00:00Z", id: "mock-credential-01" }] });
		const job = p.match(/^\/api\/plans\/(p-[a-z0-9]+)\/job$/);
		if (job) return MOCK_JOB_OUTPUT[job[1]] === undefined ? json({ error: `no plan ${job[1]}` }, 404) : json({ id: job[1], status: "executing", output: MOCK_JOB_OUTPUT[job[1]] });
		// Incident reports (Task 6): the agent's own views (src/reports-view.ts), not broker verbs.
		if (p === "/api/view/reports") return json(MOCK_REPORTS.list);
		const rep = p.match(/^\/api\/view\/report\/([^/]+)$/);
		if (rep) return Object.hasOwn(MOCK_REPORTS.detail, rep[1]) ? json(MOCK_REPORTS.detail[rep[1]]) : json({ error: `no report ${rep[1]}` }, 404);
		// Digest (Task 5): the agent's own views, not broker verbs.
		if (p === "/api/view/digest" || p === "/api/view/digests") return mockDigest(p, url);
		const verb = p.match(/^\/api\/view\/([a-z-]+)$/)?.[1];
		if (simFailing.has(verb)) return json({ error: `mock: /api/view/${verb} failing on purpose (test)` }, 502);
		// Task 16: the broker's vmByName answers 409 "more than one VM is called <name>" for a name two VMs share; the mock does too.
		if (["vm", "vm-inventory", "vm-stats", "vm-activity"].includes(verb) && name && MOCK_VMS.filter((x) => x.name === name).length > 1) return json({ error: `more than one VM is called ${name}` }, 409);
		switch (verb) {
			case "vms": return json(MOCK_VMS);
			case "inventory": return json({ ...MOCK_INVENTORY, running: Date.now() < refresh.runningUntil });
			case "networks": return json(MOCK_NETWORKS);
			// (Atlas phase 3 Task 3, R9-E: "error" fails the read (502), "empty" is a good read whose controller lists no disks, "noctrl" a good
			// answer whose controller was not read (dom0 stale: the broker sends ctrl null))
			case "hardware": if (hwVariant.v === "error") return json({ error: "mock: hardware read failing on purpose (test)" }, 502);
				return json(hwVariant.v === "slotcold" ? mockHardwareSlotCold() : hwVariant.v === "critical" ? mockHardwareCritical() : hwVariant.v === "between" ? mockHardwareBetween() : hwVariant.v === "empty" ? mockHardwareCtrl([]) : hwVariant.v === "noctrl" ? mockHardwareCtrl(null) : hwVariant.v === "off" ? mockHardwareAged(2 * 3600_000, { enabled: false }) : hwVariant.v === "stale" ? mockHardwareAged(10 * 60_000) : hwVariant.v === "hot" ? mockHardwareHot() : MOCK_MISC.hardware);
			case "metrics": if (metricsDelay.ms && url.searchParams.has("series")) await delay(metricsDelay.ms); if (layerHold) await delay(layerHold); return mockMetrics(url);
			case "availability": case "outages": case "arc-gaps": {
				availLog.push(`${verb}${url.search}`);
				if (availVariant.v === "error") return json({ error: "availability unavailable" });
				if (verb === "availability") return json(availVariant.v === "empty" ? { vms: [] } : mockAvailability(url.searchParams.get("vm"), url.searchParams.get("days") === "30" ? 30 : 7, availVariant.v));
				if (verb === "outages") return json(availVariant.v === "empty" ? { outages: [] } : mockOutages(url.searchParams.get("vm")));
				return json(availVariant.v === "empty" ? (url.searchParams.get("format") === "csv" ? { format: "csv", csv: "vm,uuid,from,to,minutes,cls,cause,source\n" } : { rows: [] }) : mockArcGaps(url.searchParams.get("format")));
			}
			case "capacity": {
				capacityLog.push(url.search);
				if (digestVariant.v === "capoff") return json({ error: "broker: metrics off" }, 502);
				const to = Date.parse(url.searchParams.get("to") ?? "") || Date.now(), from = Date.parse(url.searchParams.get("from") ?? "") || to - 86_400_000;
				return json(MOCK_DIGEST.capacity(from, to));
			}
			case "restores":
				if (restoresVariant.v === "missing") return json({ error: "no such view" }, 404);
				if (restoresVariant.v === "error") return json({ policy: "owner", off: false, error: true, max_age_days: 35, next: { vm: null, due_at: null, state: "none", plan: null, plan_status: null }, vms: [], leftovers: [] });
				if (restoresVariant.v === "off") return json({ ...MOCK_MISC.restores, off: true, next: { vm: null, due_at: null, state: "off", plan: null, plan_status: null } });
				return json(MOCK_MISC.restores);
			case "firmware": return json(fwVariant.v === "none" ? { latest: null, schedule: null } : MOCK_MISC.firmware);
			case "audit":
				auditLog.push(url.search);
				if (auditVariant.v === "missing") return json({ error: "no such view" }, 404);
				if (auditVariant.v === "error") return json({ error: true, key: false, appending: false, note: null, notes: [], head: null, count: null, torn: null, verify: null, records: [] });
				return json(mockAudit(auditVariant.v));
			case "memory":
				if (memoryVariant.v === "missing") return json({ error: "no such view" }, 404);
				if (memoryVariant.v === "error") return json({ entries: [], drafts_open: null, error: true, approve_at: "http://localhost:8471/approve/memory" });
				// Final review I4: an entry's history (the only query the agent passes for this view); logged for the UI test.
				if (url.searchParams.has("history")) { memoryLog.push(url.search); return json(mockMemoryHistory(url.searchParams.get("history"))); }
				return json(mockMemory(memoryVariant.v));
			case "bios":
				if (biosVariant.v === "missing") return json({ error: "no such view" }, 404);
				if (biosVariant.v === "error") return json({ error: true, active: null, pending: null, readable: false, catalogue: null, running: null, experiments: [], budget_ms: null, latest_start_today: null });
				return json(mockBios(biosVariant.v));
			case "vm": { const v = mockVm(name); return v ? json(v) : json({ error: `no VM called ${name}` }, 404); }
			case "vm-inventory": { const e = MOCK_INVENTORY.vms.find((x) => x.vm === name); return e ? json(e) : json({ error: `no VM called ${name}` }, 404); }
			case "vm-stats": {
				let s = mockStats(name);
				// Atlas Task 21: a per-guest variant (statsVariant.by[name]) wins over the fleet-wide one, so a test can stop one guest
				// while another keeps moving.
				const sv = statsVariant.by?.[name] ?? statsVariant.v;
				// Final review A2: statsVariant "nonet" answers without the net figures (a reading the broker did not carry).
				if (s && sv === "nonet") { delete s.net_tx_mib_s; delete s.net_rx_mib_s; }
				// Atlas Task 17: "txonly" (receive measured 0), "rxonly" (send measured 0), "zero" (both measured 0), for every guest.
				const z = { last_min_avg: 0, window_peak: 0 };
				if (s && (sv === "rxonly" || sv === "zero") && s.net_tx_mib_s) s.net_tx_mib_s = z;
				if (s && (sv === "txonly" || sv === "zero") && s.net_rx_mib_s) s.net_rx_mib_s = z;
				// Atlas Task 21 (Codex 004-04): "empty" is the broker's answer for a guest that stopped before the fleet read shows it
				// (200, no figures at all); "cpuonly" carries the CPU figure alone; "rxfig" the receive figure alone (no CPU, no send).
				if (s && sv === "empty") s = { vm: name, power_state: "Halted", note: "not running: no stats" };
				if (s && sv === "cpuonly") { delete s.net_tx_mib_s; delete s.net_rx_mib_s; delete s.memory_free_mib; }
				if (s && sv === "rxfig") { delete s.cpu_pct_all_vcpus; delete s.net_tx_mib_s; delete s.memory_free_mib; }
				// Atlas phase 3 Task 2 (the states fixture): "cpuzero" measures 0 for CPU, send, receive and disk (memory still in use);
				// "cpumax" measures the CPU at the top of the guest's own domain (100 % of each vCPU, summed as the broker sums it).
				if (s && sv === "cpuzero") for (const k of ["cpu_pct_all_vcpus", "net_tx_mib_s", "net_rx_mib_s", "disk_write_mib_s", "disk_read_mib_s"]) s[k] = { ...z };
				if (s && sv === "cpumax") { const top = 100 * (MOCK_VMS.find((x) => x.name === name)?.vcpus ?? 1); s.cpu_pct_all_vcpus = { last_min_avg: top, window_peak: top }; }
				return s ? json(s) : json({ error: `no VM called ${name}` }, 404);
			}
			case "vm-activity": return mockVm(name) ? json(mockActivity(name)) : json({ error: `no VM called ${name}` }, 404);
			case undefined: break;
			default: if (Object.hasOwn(MOCK_MISC, verb)) return json(MOCK_MISC[verb]);
		}
		return json({ error: `mock: no fixture for ${p}` }, 404);
	}
	if (p === "/api/inventory/refresh") {
		const scope = body.vm ?? "*";
		if (Date.now() < refresh.runningUntil) return json({ error: "an inventory collection is already running" }, 409);
		if (Date.now() - (refresh.last.get(scope) ?? 0) < 120_000) return json({ error: `the inventory of ${scope === "*" ? "all VMs" : scope} was collected less than 2 minutes ago` }, 429);
		refresh.last.set(scope, Date.now()); refresh.runningUntil = Date.now() + 20_000;
		return json({ started: true, vms: scope === "*" ? MOCK_INVENTORY.vms.filter((e) => e.status !== "skipped").map((e) => e.vm) : [scope] });
	}
	// Atlas Task 5 fix round 1: a POST whose path starts with a prefix in postSeam.fail answers 502 (a failed revoke or withdraw);
	// postSeam.delayMs holds every POST that long first (a deny still in flight while the tray refreshes).
	if (method === "POST" && postSeam.delayMs) await delay(postSeam.delayMs);
	if (method === "POST" && [...postSeam.fail].some((x) => p.startsWith(x))) return json({ error: "mock: the broker did not answer" }, 502);
	const vmAct = p.match(/^\/api\/vms\/([^/]+)\/(contain|release)$/);
	if (vmAct) return json({ plan: { id: "p-mock", status: decodeURIComponent(vmAct[1]).startsWith("sbx-") && vmAct[2] === "contain" ? "running" : "pending" } });
	// Phase 10 stage 3: revoking a window ends it (it leaves the open list).
	const rev = p.match(/^\/api\/delegations\/([^/]+)\/revoke$/);
	if (rev && method === "POST") {
		const w = MOCK_MISC.delegations.find((x) => x.id === rev[1]);
		if (!w) return json({ error: `no window ${rev[1]}` }, 404);
		w.ended = { at: new Date().toISOString(), reason: body.reason ?? "revoked" };
		return json(w);
	}
	const stop = p.match(/^\/api\/plans\/(p-[a-z0-9]+)\/stop$/);
	if (stop && method === "POST") {
		stopLog.push({ path: p, body });
		const plan = MOCK_MISC.approvals.running.find((x) => x.id === stop[1]);
		return plan?.verb === "host_maintenance" ? json({ id: plan.id, status: plan.status }) : json({ error: "only host_maintenance can be stopped" }, 409);
	}
	// Roadmap 3.2 stage 2: the console's only decision is deny (approving is on the broker's page, which the mock-up does not
	// serve); approve and approve-options are not routes any more, so they fall through to the 404 below.
	const appr = p.match(/^\/api\/approvals\/([^/]+)\/deny$/);
	if (appr && method === "POST") {
		// The denied plan leaves "pending" and shows under "recent decisions".
		const plan = MOCK_MISC.approvals.pending.find((x) => x.id === appr[1]) ?? MOCK_MISC.approvals.recent.find((x) => x.id === appr[1]);
		MOCK_MISC.approvals.pending = MOCK_MISC.approvals.pending.filter((x) => x.id !== appr[1]);
		MOCK_MISC.approvals.recent = [{ ...plan, status: "denied", decision: { at: new Date().toISOString() } }, ...MOCK_MISC.approvals.recent.filter((x) => x.id !== appr[1])];
		return json({ plan: { status: "denied" }, wake: "woken" });
	}
	if (method === "POST" && p === "/api/conversations/archive") {
		const { action, names } = body;
		if (action !== "archive" && action !== "restore") return json({ error: 'action must be "archive" or "restore"' }, 400);
		if (!Array.isArray(names) || !names.length) return json({ error: "names must be a non-empty list" }, 400);
		const bad = names.find((n) => !transcripts.has(n)); if (bad) return json({ error: `no conversation called ${bad}` }, 400);
		if (action === "archive" && names.includes("ops")) return json({ error: "ops is the main conversation and cannot be archived" }, 400);
		const changed = names.filter((n) => (action === "archive" ? !archived.has(n) : archived.has(n)));
		for (const n of changed) action === "archive" ? archived.set(n, { at: new Date().toISOString(), by: "owner" }) : archived.delete(n);
		return json({ action, changed });
	}
	const msg = p.match(/^\/api\/conversations\/([^/]+)\/messages$/);
	if (msg) {
		const conv = decodeURIComponent(msg[1]);
		// As the agent (archive.ts askRefusal, fix round 1 I3): incident-* is reserved for the automatic investigation.
		if (conv.startsWith("incident-")) return { status: 403, body: { error: "incident-* conversations are read-only: they belong to the automatic investigation; ask in another conversation (for example ops)" } };
		// I4 (final fix wave): explain-* too (archive.ts EXPLAIN_READ_ONLY).
		if (conv.startsWith("explain-")) return { status: 403, body: { error: "explain-* conversations are read-only: they belong to Explain this; ask a follow-up in the explanation's panel, or ask in another conversation (for example ops)" } };
		// Atlas phase 2 Task 8: every attempt is logged (what the console sent), then the send mode decides what happens.
		const rid = typeof body.request_id === "string" ? body.request_id : null, mode = send.mode;
		sendLog.push({ conv, request_id: rid, text: body.text, mode, at: Date.now() });
		sharedPush({ conv, request_id: rid, text: body.text, mode, at: Date.now() }); // (Task 26: the shared request store, when on)
		if (mode === "network") throw new TypeError("Failed to fetch"); // never reached the agent: nothing recorded
		// Task 25 (Codex 005 hypothesis 1, ruling R5-A): the agent's 4xx answers come BEFORE its request store is read (src/main.ts:
		// the auth gate, then the body checks), so these record nothing and answer whatever the request id: "unauthorised" is the
		// sign-in gate's 401 (a session that ended between a send and its Retry), "bad-request" a 400 of the message route.
		if (mode === "unauthorised") return { status: 401, body: { error: "not signed in (bearer token or UI session required)" } };
		if (mode === "bad-request") return { status: 400, body: { error: "text is required" } };
		if (mode === "slow") await delay(3000); // the whole request takes 3 s; the entry is recorded when it lands
		// A repeated request id is the same submission (pi-durable's requestId): answered again with its CURRENT state, no second
		// entry, no reply run.
		const key = rid ? `${conv}\n${rid}` : null;
		// (final review E3, TST-6: the reply has the agent's shape, src/main.ts settle(): { submission_id, conversation_id, status };
		// Task 18: plus the send's own { state, entry? } from send-request.ts submittedView)
		if (key && seenRequests.has(key)) { const rec = seenRequests.get(key); return json({ ...rec.reply, ...viewOf(rec) }); }
		// (Task 26: with the shared store on, a request id ANOTHER tab's mock recorded is the same submission here too: answered with
		// its state, no second entry; the shared log still shows this tab's POST)
		const other = key ? sharedRec(key) : null;
		if (other) return json({ submission_id: other.submission_id, conversation_id: `conv-mock-${conv}`, status: "working", ...(other.entry !== null ? { state: other.state, entry: other.entry } : { state: other.state }) });
		const rec = { reply: { submission_id: `sub-mock-${++submissionSeq}`, conversation_id: `conv-mock-${conv}`, status: "working" }, conv, reqId: rid, text: body.text, state: "queued", entry: null };
		if (key) { seenRequests.set(key, rec); sharedSet(key, rec); }
		archived.delete(conv); // a message to an archived conversation restores it (as the agent does)
		if (!transcripts.has(conv)) transcripts.set(conv, []);
		// Task 18: "queued" admits the send but places nothing yet (a busy conversation); placeQueued(conv) places it later,
		// withdrawQueued(conv) ends it unplaced. Every other mode places the user entry at once.
		if (mode === "queued") { queuedSends.push(rec); touched.set(conv, Date.now()); return json({ ...rec.reply, ...viewOf(rec) }); }
		place(rec);
		if (mode === "lost-reply") throw new TypeError("Failed to fetch"); // recorded, but the answer never came back
		return json({ ...rec.reply, ...viewOf(rec) });
	}
	return json({ error: `mock: no fixture for ${method} ${p}` }, 404);
}
/** Send an event to every subscriber (the shim's streams, the dev server's SSE responses). A conversation's newest live
 *  summary is kept, so a stream opened (or reopened) later starts from it, as ui.ts sends the watch's current value. */
function emit(type, data, conv) { if (type === "live") liveNow.set(conv, data); for (const l of listeners) l(type, data, conv); }

// ---- Atlas phase 2 Task 8: conversation simulations ----------------------------------------------------------------------
// The seams the console's chat tests drive (window.__mock in the single-file mock-up, wired by mock-sim.js) and the parts
// the dev server shares (S): the stream's backlog, the entries routes, the long-run fixture. Everything here is pure and
// works under Node (web-dev/mock-sim-test.mjs drives it on a fake clock); nothing touches the DOM at import.

const liveNow = new Map(); // conv -> the newest live summary emitted
const seenRequests = new Map(); // `${conv}\n${request_id}` of every recorded send → its record (the same submission on a repeat)
let submissionSeq = 0;
/** Task 18: sends admitted in "queued" mode and not yet placed or withdrawn, oldest first (their records, also in seenRequests). */
const queuedSends = [];
/** A recorded send's { state, entry? } as src/send-request.ts gives it (placed sends read "placed", as an agent whose run is on). */
const viewOf = (rec) => (rec.entry !== null ? { state: rec.state, entry: rec.entry } : { state: rec.state });
/** GET …/requests/<id>: the recorded send of this conversation and id, or unknown. */
const requestViewOf = (conv, rid) => { const rec = seenRequests.get(`${conv}\n${rid}`) ?? sharedRec(`${conv}\n${rid}`); return rec ? viewOf(rec) : { state: "unknown" }; };

// ---- Atlas Task 26 (item 6): an opt-in request store SHARED between the tabs of one browser profile -----------------------------
// Off by default (every existing check runs as before: each tab's mock is its own agent). The single-file mock-up turns it on with
// the hash flag sharedstore=1 (mock-sim.js passes localStorage and a short tab id). Then every POST of the message route is also
// appended to one shared log (with the tab that made it), and every recorded request's state and entry are kept under its
// conversation and request id, so tab B's POST of a request id tab A's mock recorded is the SAME submission (as one agent would
// answer it), its Check reads A's record, and a duplicate POST under a NEW request id is visible end to end in the shared log.
// It lives under its own localStorage key, which the console's storage listener ignores (composer.js reacts to its drafts key and
// the sign-out marker only), so the app never misreads it. Pure apart from the storage it is given; nothing at import.
const SHARED_KEY = "vmh-mock-shared-requests";
const shared = { store: null, tab: null };
/** Turn the shared store on over `storage` ({ getItem, setItem }), naming this tab `tab` in the log. */
export function useSharedStore(storage, tab) { shared.store = storage ?? null; shared.tab = String(tab ?? ""); return Boolean(shared.store); }
function sharedRead() {
	try { const o = JSON.parse(shared.store.getItem(SHARED_KEY) ?? "null"); return o && typeof o === "object" && Array.isArray(o.log) && o.recs && typeof o.recs === "object" ? o : { log: [], recs: {} }; } catch { return { log: [], recs: {} }; }
}
function sharedWrite(o) { try { shared.store.setItem(SHARED_KEY, JSON.stringify(o)); } catch { /* a full or blocked store: the tab's own log still has it */ } }
/** Append one POST to the shared log (nothing when off). */
function sharedPush(entry) { if (!shared.store) return; const o = sharedRead(); o.log.push({ ...entry, tab: shared.tab }); sharedWrite(o); }
/** Record a request's state and entry for every tab (nothing when off). */
function sharedSet(key, rec) { if (!shared.store) return; const o = sharedRead(); o.recs[key] = { state: rec.state, entry: rec.entry, submission_id: rec.reply?.submission_id ?? null, tab: o.recs[key]?.tab ?? shared.tab }; sharedWrite(o); }
/** A request another tab's mock recorded ({ state, entry, submission_id }), or null (also when off). */
function sharedRec(key) { if (!shared.store) return null; const r = sharedRead().recs[key]; return r && typeof r.state === "string" ? { state: r.state, entry: Number.isSafeInteger(r.entry) ? r.entry : null, submission_id: r.submission_id ?? null } : null; }
/** The shared log of every tab's POSTs (oldest first, each with its `tab`), or null while the store is off. */
export function sharedLog() { return shared.store ? sharedRead().log : null; }
/** Place a recorded send: its user entry goes into the transcript (and the stream), then the canned agent run answers it. */
function place(rec) {
	const conv = rec.conv, t = transcripts.get(conv) ?? (transcripts.set(conv, []), transcripts.get(conv));
	const user = { id: newId(), role: "user", text: rec.text };
	rec.state = "placed"; rec.entry = user.id;
	if (rec.reqId) sharedSet(`${conv}\n${rec.reqId}`, rec);
	t.push(user); touched.set(conv, Date.now()); emit("entries", [user], conv);
	// (final review E3, TST-6: pi-durable's slot states are pending | running | sleeping | waiting | done: the canned run's tool
	// is "pending" first, then "running", as a real call goes; streamRun sends any of the five for the tests)
	emit("live", { busy: true, partial: "", tools: [{ name: "vm_inventory", status: "pending" }] }, conv);
	setTimeout(() => emit("live", { busy: true, partial: "Looking at the inventory", tools: [{ name: "vm_inventory", status: "running" }] }, conv), 300);
	setTimeout(() => { const a = { id: newId(), role: "assistant", text: "This is the **mock-up**: no agent is behind it. In the console the agent would answer here, using `vm_inventory` for patch levels and watched units." }; t.push(a); emit("entries", [a], conv); emit("live", { busy: false }, conv); }, 1800);
}
/** Task 18 seam: place every queued send of a conversation, oldest first (the busy run ended and took its inbox). → how many */
export function placeQueued(conv) { const mine = queuedSends.filter((r) => r.conv === conv); for (const r of mine) { queuedSends.splice(queuedSends.indexOf(r), 1); place(r); } return mine.length; }
/** Task 18 seam: withdraw every queued send of a conversation (pi-durable's "unanswered" with no entry). → how many */
export function withdrawQueued(conv) { const mine = queuedSends.filter((r) => r.conv === conv); for (const r of mine) { queuedSends.splice(queuedSends.indexOf(r), 1); r.state = "withdrawn"; if (r.reqId) sharedSet(`${conv}\n${r.reqId}`, r); } return mine.length; }
/** Every POST …/messages the console made, in order (also the failed ones): { conv, request_id, text, mode, at }. */
export const sendLog = [];
const send = { mode: "ok" };
const SEND_MODES = ["ok", "network", "lost-reply", "slow", "queued", "unauthorised", "bad-request"];
/** How the next sends behave until changed: "ok"; "network" (rejects with a TypeError, nothing recorded); "lost-reply"
 *  (records the user entry and runs the reply, then rejects with a TypeError); "slow" (the request takes 3 s); "queued" (Task 18:
 *  admitted and answered { state: "queued" } with no entry, as a busy conversation does; placeQueued places it later);
 *  "unauthorised" (Task 25: a 401 before the request store, nothing recorded) and "bad-request" (Task 25: a 400, likewise). */
export function sendMode(mode) { if (!SEND_MODES.includes(mode)) throw new Error(`sendMode: one of ${SEND_MODES.join(", ")}`); send.mode = mode; return true; }

const BACKLOG = 200;
/** The stream's opening backlog, exactly as ui.ts: `after` counts only when it is 1-15 digits (else 0); the NEWEST 200
 *  entries after it, oldest first; and when exactly 200 came back a gap { before: first id } (ui.ts sends it then even if
 *  nothing older exists: the same quirk here). → { gap: { before } | null, entries } */
export function streamBacklog(conv, afterRaw) {
	const after = /^[0-9]{1,15}$/.test(String(afterRaw ?? "0")) ? Number(afterRaw) : 0;
	const entries = transcriptOf(conv).filter((e) => e.id > after).slice(-BACKLOG);
	return { gap: entries.length === BACKLOG ? { before: entries[0].id } : null, entries };
}
/** The live summary a newly opened stream sends after its backlog (idle unless a run is under way). */
export const liveOf = (conv) => liveNow.get(conv) ?? { busy: false };

/** GET /api/conversations/<name>/entries. With ?before= as Task 7's ui.ts route: before 1-15 digits (not 0), limit 0-999
 *  (default 100, clamped to 1..200), the entries just below `before` ascending, `more` when older ones remain; before with
 *  after is 400. Without before as main.ts's route: after 0 or a positive integer, limit a positive integer (default 50,
 *  at most 200), the entries after `after` ascending, no `more`. An unknown conversation is 404 either way. */
function entriesRoute(name, q) {
	const bad = (error) => json({ error }, 400);
	const has = (k) => q.get(k) !== null;
	if (has("before")) {
		if (has("after")) return bad("before and after cannot be combined");
		if (!/^[1-9][0-9]{0,14}$/.test(q.get("before"))) return bad("before must be a positive integer");
		if (has("limit") && !/^[0-9]{1,3}$/.test(q.get("limit"))) return bad("limit must be 0-999");
	}
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name) || !transcripts.has(name)) return json({ error: `no conversation called ${name}` }, 404);
	const all = transcriptOf(name);
	if (has("before")) {
		const before = Number(q.get("before")), limit = Math.min(Math.max(has("limit") ? Number(q.get("limit")) : 100, 1), 200);
		const older = all.filter((e) => e.id < before);
		return json({ conversation: name, entries: older.slice(-limit), more: older.length > limit });
	}
	const posInt = (v) => (/^[0-9]{1,15}$/.test(v) && Number(v) >= 1 ? Number(v) : NaN);
	const afterRaw = q.get("after") ?? "0", after = afterRaw === "0" ? 0 : posInt(afterRaw);
	if (Number.isNaN(after)) return bad("after must be a positive integer");
	const limitN = posInt(q.get("limit") ?? "50");
	if (Number.isNaN(limitN)) return bad("limit must be a positive integer");
	return json({ conversation: name, entries: all.filter((e) => e.id > after).slice(0, Math.min(limitN, 200)) });
}

/** Record new durable entries in a conversation (ids assigned) and stream them in ONE entries event. */
function addDurable(conv, parts) {
	if (!transcripts.has(conv)) transcripts.set(conv, []);
	const added = parts.map((x) => ({ ...x, id: newId() }));
	transcripts.get(conv).push(...added);
	if (added.length) { touched.set(conv, Date.now()); emit("entries", added, conv); }
	return added;
}
/** n new durable entries at once (alternating owner and agent lines), as if another client or a run wrote them. → their ids */
export function appendEntries(conv, n) {
	const parts = Array.from({ length: Math.max(0, Math.min(Number(n) || 0, 1000)) }, (_, i) => (i % 2 ? { role: "assistant", text: `Appended answer ${i + 1}.` } : { role: "user", text: `Appended question ${i + 1}.` }));
	return addDurable(conv, parts).map((e) => e.id);
}

/** A scripted agent run. Each step: { at: ms after the call, busy?, partial?, tools?, compacting?, retry?, failure?,
 *  entries? }. A step with `entries` (entry shapes without ids, e.g. { role: "assistant", text, tool_calls? } or
 *  { role: "toolResult", tool, text }) records them as durable entries at that time; a step with a boolean `busy` then
 *  emits a live event in ui.ts's liveSummary shape ({ busy, partial, tools, retry?, compacting?, failure? }; partial
 *  defaults to "", tools to []). Several assistant entries in one run are simply several steps with entries. */
export function streamRun(conv, script) {
	for (const step of Array.isArray(script) ? script : []) {
		setTimeout(() => {
			if (Array.isArray(step.entries) && step.entries.length) addDurable(conv, step.entries);
			if (typeof step.busy === "boolean") {
				const live = { busy: step.busy, partial: typeof step.partial === "string" ? step.partial : "", tools: Array.isArray(step.tools) ? step.tools : [] };
				for (const k of ["retry", "compacting", "failure"]) if (typeof step[k] === "string") live[k] = step[k];
				emit("live", live, conv);
			}
		}, Math.max(0, Number(step.at) || 0));
	}
	return true;
}

// ---- the EventSource look-alike (the shim installs it as the mock-up's stream transport) ---------------------------------
const OPEN_MS = 50; // a new stream opens this long after it is made (as the old shim did)
const streams = new Set(); // every stream not yet closed: dropStream's targets
/** An EventSource look-alike for /api/conversations/<name>/stream?after=N: CONNECTING, then OPEN with onopen, the
 *  backlog (gap, entries) for the ORIGINAL url's after, and the live summary; then relays emitted events, entries only
 *  past the last id it sent (as ui.ts's watch). readyState 0/1/2 as EventSource (CONNECTING/OPEN/CLOSED). */
export function mockStream(url) {
	const u = new URL(url, "http://mock.invalid");
	const conv = decodeURIComponent(u.pathname.match(/\/api\/conversations\/([^/]+)\/stream/)?.[1] ?? "ops");
	const handlers = {};
	let off = null, last = 0, gen = 0;
	const fire = (t, d) => (handlers[t] ?? []).slice().forEach((f) => f({ type: t, data: JSON.stringify(d) }));
	const es = {
		url, conv, readyState: 0, onopen: null, onerror: null,
		addEventListener: (t, f) => { (handlers[t] ??= []).push(f); },
		removeEventListener: (t, f) => { handlers[t] = (handlers[t] ?? []).filter((x) => x !== f); },
		close() { gen++; off?.(); off = null; es.readyState = 2; streams.delete(es); },
	};
	/** Open (or reopen after a transient drop): replay from the ORIGINAL after, as a real EventSource reconnects. */
	const open = (g) => {
		if (g !== gen || es.readyState === 2) return;
		es.readyState = 1; es.onopen?.({ type: "open" });
		if (g !== gen) return; // closed from inside onopen
		const b = streamBacklog(conv, u.searchParams.get("after"));
		if (b.gap) fire("gap", b.gap);
		const afterRaw = u.searchParams.get("after") ?? "0";
		last = b.entries.length ? b.entries.at(-1).id : /^[0-9]{1,15}$/.test(afterRaw) ? Number(afterRaw) : 0; // as ui.ts's `last`
		if (b.entries.length) fire("entries", b.entries);
		fire("live", liveOf(conv));
		off = onEvent((t, d, c) => {
			if (c !== conv || es.readyState !== 1) return;
			if (t === "entries") { const fresh = d.filter((e) => e.id > last); if (fresh.length) { last = fresh.at(-1).id; fire("entries", fresh); } }
			else fire(t, d);
		});
	};
	/** Drop the connection: "closed" (CLOSED, onerror, the console must reopen) or "transient" (CONNECTING, onerror,
	 *  reopened by itself after ms with the original url). */
	es.drop = (mode, ms) => {
		gen++; off?.(); off = null;
		es.readyState = mode === "closed" ? 2 : 0;
		if (mode === "closed") streams.delete(es);
		else { const g = gen; setTimeout(() => open(g), ms); }
		es.onerror?.({ type: "error" });
	};
	streams.add(es);
	const g = gen; setTimeout(() => open(g), OPEN_MS);
	return es;
}
/** Atlas Task 4: every stream not yet closed, as [{ conv, readyState, url }] (the hidden-tab check: a hidden tab keeps its stream;
 *  Task 9: the url, so a test can read the ?after= a reopened stream asked for). */
export const streamStates = () => [...streams].map((es) => ({ conv: es.conv, readyState: es.readyState, url: es.url }));
/** Drop every open stream of a conversation: "transient" (default; reconnects after ms, default 3 s, with the ORIGINAL
 *  after and replays, duplicates included) or "closed" (stays CLOSED). → how many streams were dropped */
export function dropStream(conv, mode = "transient", ms = 3000) {
	if (mode !== "transient" && mode !== "closed") throw new Error('dropStream: mode "transient" or "closed"');
	const hit = [...streams].filter((es) => es.conv === conv);
	for (const es of hit) es.drop(mode, ms);
	return hit.length;
}

/** While on, Storage.prototype.setItem (or the given prototype's) throws a QuotaExceededError, as a full or blocked store
 *  does; off puts the real one back. Turning it on twice keeps the real one. */
const realSetItem = new WeakMap();
export function storageFail(on, proto = globalThis.Storage?.prototype) {
	if (!proto) return false;
	if (on && !realSetItem.has(proto)) {
		realSetItem.set(proto, proto.setItem);
		proto.setItem = function () { const e = new Error("mock: storage is full or blocked"); e.name = "QuotaExceededError"; throw e; };
	} else if (!on && realSetItem.has(proto)) { proto.setItem = realSetItem.get(proto); realSetItem.delete(proto); }
	return true;
}
/** Test hook: delete a VM from the fixtures (as if destroyed while the console is open). */
export function removeVm(vm) { for (const a of [MOCK_VMS, MOCK_INVENTORY.vms]) { const i = a.findIndex((x) => (x.name ?? x.vm) === vm); if (i >= 0) a.splice(i, 1); } return true; }
/** Test hooks (Atlas Task 16): rename one guest, addressed by uuid (two guests may share a name), and replace one with a NEW guest
 *  (a fresh uuid) under the same name: the old one is destroyed and another is built in its place. → the new uuid, or null. */
export function renameVmUuid(uuid, to) { for (const a of [MOCK_VMS, MOCK_INVENTORY.vms]) for (const x of a) if (x.uuid === uuid) { if ("name" in x) x.name = to; else x.vm = to; } return true; }
export function replaceVm(uuid) {
	const i = MOCK_VMS.findIndex((v) => v.uuid === uuid);
	if (i < 0) return null;
	const nu = crypto.randomUUID();
	MOCK_VMS.splice(i, 1, { ...structuredClone(MOCK_VMS[i]), uuid: nu });
	const j = MOCK_INVENTORY.vms.findIndex((e) => e.uuid === uuid);
	if (j >= 0) MOCK_INVENTORY.vms.splice(j, 1, { ...structuredClone(MOCK_INVENTORY.vms[j]), uuid: nu });
	return nu;
}
/** Test hook (Atlas Task 2 fix round 1): rename a VM in the fixtures (XO list and inventory), keeping its uuid, so the next
 *  refresh shows the same guest under a new name. */
/** Test hook (Atlas phase 3 final fix wave item 7): replace a guest's NICs (its `networks` list as Xen Orchestra answers it: { device,
 *  network, network_uuid }, a device left out to test a missing number) for the next VM-list read. */
/** Test hook (final fix wave item 14): take a network out of the networks list (/api/view/networks), as when it is destroyed; the
 *  guests' NICs are left as they are. → whether one was removed. */
export function removeNetwork(uuid) { const i = MOCK_NETWORKS.findIndex((n) => n.uuid === uuid); if (i < 0) return false; MOCK_NETWORKS.splice(i, 1); return true; }
export function setNics(uuid, nics) { const v = MOCK_VMS.find((x) => x.uuid === uuid); if (!v || !Array.isArray(nics)) return false; v.networks = structuredClone(nics); return true; }
export function renameVm(from, to) { for (const a of [MOCK_VMS, MOCK_INVENTORY.vms]) { const x = a.find((v) => (v.name ?? v.vm) === from); if (x) { if ("name" in x) x.name = to; else x.vm = to; } } return true; }
/** Test hook (web-dev/scene3d-test.mjs via mock-sim.js): view verbs that answer 502, to test a failing source. */
export const simFailing = new Set();
/** Simulation hook (web-dev/mock-sim.js, 3D tab): an inventory collection "runs" for ms milliseconds. */
export function simCollect(ms) { refresh.runningUntil = Math.max(refresh.runningUntil, Date.now() + ms); }
/** Test hook (Atlas Task 22): the running collection ends now (simCollect only ever lengthens one). */
export function simCollectEnd() { refresh.runningUntil = 0; }
/** Test hook (final review A2): "ok", or "nonet" (vm-stats answers carry no net_tx/net_rx figures); Atlas Task 17: "txonly",
 *  "rxonly", "zero" (the other direction, or both, measured 0). window.__mock.statsVariant.v */
// Atlas Task 21: "empty", "cpuonly", "rxfig" (see vm-stats above), and `by`: { <guest name>: variant } for one guest alone.
// Atlas phase 3 Task 2: "cpuzero" and "cpumax" (the states fixture, mock-sim.js #states=1).
export const statsVariant = { v: "ok", by: {} };
/** Test hooks (final review A1, C1): GET path prefix → status to answer (window.__mock.failGet(prefix, status), 0 or false clears
 *  it), and GET path prefix → a delay in ms before the answer (window.__mock.delayGet(prefix, ms), 0 clears it). */
// Atlas Task 23: `body` (prefix → the 200 body to answer with, null included: window.__mock.bodyGet(prefix, body); bodyGet(prefix)
// with no body clears it) and `script` (prefix → a list of { ms, status?, body? } consumed one per request, its body taken when the
// request starts: window.__mock.scriptGet(prefix, list); an empty list clears it).
export const getSeam = { fail: new Map(), delay: new Map(), body: new Map(), script: new Map() };
/** Test hook (Atlas Task 5): while `on`, GET /api/approvals answers 502, so the reviews tray's currency line can show a failed
 *  read and the last good one (window.__mock.failApprovals(on)). */
export const approvalsFail = { on: false };
/** Test hooks (Atlas Task 5 fix round 1): POST paths starting with a prefix in `fail` answer 502; every POST waits `delayMs`
 *  first (window.__mock.failPost(prefix, on), window.__mock.postDelay(ms)). */
export const postSeam = { fail: new Set(), delayMs: 0 };
/** Test hook (Atlas Task 5): give a pending plan a new content digest (64 lower-case hex; a shorter hex string is repeated to 64
 *  characters, so the card always has a usable digest), as the broker would after the plan's content changed. → true when found */
export function setDigest(id, hex) {
	const h = String(hex ?? "").toLowerCase();
	if (!/^[0-9a-f]{1,64}$/.test(h)) throw new Error("setDigest: hex digits only");
	const p = MOCK_MISC.approvals.pending.find((x) => x.id === id);
	if (!p) return false;
	p.digest = h.repeat(Math.ceil(64 / h.length)).slice(0, 64);
	return true;
}
/** Test hook: change one VM's pending count, so a refresh has a real difference to apply. */
export function setPending(vm, n) { const e = MOCK_INVENTORY.vms.find((x) => x.vm === vm); e.patch.pending = n; return true; }
