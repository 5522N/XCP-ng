// metrics-wire.ts: what feeds the history store (metrics.ts, Wave 1.1) and what reads it back over GET /v1/metrics.
// Pure helpers and small factories, so the self-test can drive them without the broker (broker.ts only wires them):
//   - hwSamples: one hardware tick's readings -> hw.* samples (the series names are listed in metrics.ts's header);
//   - vmSamples / createVmCollector: XO's per-VM stats -> vm.<uuid>.* samples, every 60 s, plus rollup and prune every 5 min;
//   - createSeen / seenChange: "the last value seen" for marker sources that have no history of their own (the host's boot
//     time, the BIOS thermal setting), kept in a small JSON file so a broker restart does not lose or invent a change;
//   - biosThermal: the one value taken from the iLO's BIOS settings document;
//   - metricsView: the body of GET /v1/metrics;
//   - srSamples and the collector's hourly SR step: sr.<uuid>.used for the digest's storage forecast;
//   - capacityView: the body of GET /v1/capacity (the digest's capacity figures, capacity.ts), with "what is unusual"
//     (anomaly.ts, from the hourly tier) and the runway block (Task 6a);
//   - criticalLimits: the iLO critical limit of each hw.* series, from the hardware monitor's status (thermal margin).
// Limits worth knowing:
//  - Series are keyed by VM uuid, never by name (names change, and a name is guest-adjacent text); the route labels each
//    vm.<uuid> by the VM's CURRENT name, or by the uuid when the VM is gone, so a destroyed VM's history never shows under
//    another VM's name.
//  - Everything here is fail-open towards its caller: the collector catches every error, logs at most once an hour, and a
//    failing store never throws back into the hardware tick (hardware.ts wraps its calls as well).
import { renameSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { Readings } from "./hw-rules.ts";
import type { Marker, Metrics, Sample } from "./metrics.ts";
import type { VmSeen } from "./availability-wire.ts";
import { metricsFromStats, type Metrics as VmMetrics } from "./sbxmon.ts";
import { buildCapacity, storageRunway, thermalMargin, vmSlots, type Capacity, type Series, type ThermalMargin, type VmSlots } from "./capacity.ts";
import { dayReadFrom, dayRuns, judgedDays, topOfRuns, type Unusual, type UnusualRun } from "./anomaly.ts";
import { parseWindow, WindowError } from "./history-window.ts";
import { isRestoreCopy, isSandbox } from "./vmtags.ts";

/** A VM uuid as XAPI prints it (lower case after .toLowerCase()); the only form that reaches a series name or an XO path. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const COLLECT_MS = 60_000;
export const MAINTAIN_MS = 5 * 60_000;
/** One XO stats request may take at most this long. A timeout ends the run (XO is then probably hung); any other failure
 *  skips that VM only (one destroyed or halted inside the VM list's 10 s cache must not starve the rest), until
 *  STATS_MAX_FAILS failures in one run end it. */
export const STATS_TIMEOUT_MS = 10_000;
export const STATS_MAX_FAILS = 3;
/** The VM list for labels may take at most this long: an hw.* query never asks for it, a vm.* one falls back to uuids. */
export const NAMES_TIMEOUT_MS = 3_000;
export const STATS_CONCURRENCY = 4;
/** The fixed sensor names of the HPE ML150 Gen9's iLO 4 (live capture 2026-12-08) and their series. */
const HW_SENSORS: [string, string][] = [["01-Inlet Ambient", "hw.inlet"], ["02-CPU 1", "hw.cpu1"], ["03-CPU 2", "hw.cpu2"]];
const PCI_ZONE_RE = /PCI \d+ Zone/;
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/**
 * The hw.* samples of one tick. A sensor that reads null (offline, or the thermal document unreadable: no sensors at all)
 * adds nothing, so a gap stays a gap. hw.ctrl is the ssacli temperature, written only on a tick that carries a FRESH one (tempC is
 * non-null only on the first tick after a dom0 read); hw.ctrl.slot is the iLO sensor of the controller's PCI slot, every
 * tick. Two sources, two series: they differ in offset, so mixing them would read as a rise (trend rules use the slot).
 * watts is passed only on the first tick after a fresh Power read (the caller's job), so a 5-minute reading is stored once.
 */
export function hwSamples(r: Pick<Readings, "sensors" | "fans" | "ctrl">, o: { at: number; ctrlSlot?: number | null; watts?: number | null }): Sample[] {
	const out: Sample[] = [];
	const at = o.at;
	const add = (series: string, v: unknown) => { if (finite(v)) out.push({ series, at, value: v }); };
	for (const [name, series] of HW_SENSORS) add(series, r.sensors.find((s) => s.name === name)?.c);
	if (r.ctrl && finite(r.ctrl.tempC)) add("hw.ctrl", r.ctrl.tempC);
	const slot = r.ctrl?.slot ?? o.ctrlSlot;
	if (Number.isInteger(slot)) add("hw.ctrl.slot", r.sensors.find((s) => new RegExp(`PCI ${slot}$`).test(s.name))?.c);
	const zones = r.sensors.filter((s) => PCI_ZONE_RE.test(s.name) && finite(s.c)).map((s) => s.c as number);
	if (zones.length) add("hw.pcizone.max", Math.max(...zones));
	for (const f of r.fans) {
		// "Fan 2" -> hw.fan.2; a name without digits has no stable number and is skipped.
		const n = /(\d+)/.exec(f.name)?.[1];
		// Final-review M4: a fan with no reading stores nothing (a gap), never 0 %: pct null or 0 (hw-rules' "dead" rule:
		// the iLO reads a missing or stopped fan as 0) or health saying missing/absent. A 0 would drag the console's
		// "Fans (average)" down; the fan finding itself reports the dead fan.
		if (!n || f.pct === null || f.pct === 0 || /missing|absent/i.test(f.health ?? "")) continue;
		add(`hw.fan.${Number(n)}`, f.pct);
	}
	if (finite(o.watts) && o.watts > 0) add("hw.psu.watts", o.watts);
	return out;
}

/**
 * Digest runway (Task 6a, Ruling B): the critical limit (iLO UpperThresholdCritical, as hw-rules.ts parses it) of every
 * hw.* series that has both a sensor and a limit, from the hardware monitor's status(). The mapping is hwSamples' own
 * (HW_SENSORS, and "PCI <slot>" for hw.ctrl.slot), so a limit always belongs to the series it is compared with. Skipped on
 * purpose: hw.ctrl (ssacli: no iLO limit) and hw.pcizone.max (the highest of several zones: no one limit is its own).
 * null when the monitor is off or has no reading yet.
 */
export function criticalLimits(status: unknown): Record<string, number> | null {
	const st = status as { readings?: Pick<Readings, "sensors" | "ctrl"> | null; baseline?: { ctrlSlot?: number } } | null | undefined;
	const r = st?.readings;
	if (!r || !Array.isArray(r.sensors)) return null;
	const out: Record<string, number> = {};
	const lim = (s: { critical: number | null } | undefined) => (s && finite(s.critical) && s.critical > 0 ? s.critical : null);
	for (const [name, series] of HW_SENSORS) { const c = lim(r.sensors.find((s) => s.name === name)); if (c !== null) out[series] = c; }
	const slot = r.ctrl?.slot ?? st?.baseline?.ctrlSlot;
	if (Number.isInteger(slot)) { const c = lim(r.sensors.find((s) => new RegExp(`PCI ${slot}$`).test(s.name))); if (c !== null) out["hw.ctrl.slot"] = c; }
	return out;
}

/** The sr.<uuid>.used samples of one SR read (bytes physically used: what fills the disk; thin-provisioned allocation is
 *  not a fill level). A uuid that is not one, or a value that is not a finite number of bytes, adds nothing. */
export function srSamples(srs: SrUsed[], at: number): Sample[] {
	const out: Sample[] = [];
	for (const s of Array.isArray(srs) ? srs : []) {
		const u = String(s?.uuid ?? "").toLowerCase();
		if (UUID_RE.test(u) && finite(s.physical_used_bytes) && s.physical_used_bytes >= 0) out.push({ series: `sr.${u}.used`, at, value: s.physical_used_bytes });
	}
	return out;
}

/** The six per-VM series of one VM's one-minute figures (null figures add nothing). uuid must already be checked. */
export function vmSamples(uuid: string, m: VmMetrics, at: number): Sample[] {
	const out: Sample[] = [];
	const add = (k: string, v: number | null) => { if (finite(v)) out.push({ series: `vm.${uuid}.${k}`, at, value: v }); };
	add("cpu", m.cpu_pct); add("mem_used_mib", m.memory_used_mib);
	add("disk_read_bps", m.disk_read_bps); add("disk_write_bps", m.disk_write_bps);
	add("net_rx_bps", m.net_rx_bps); add("net_tx_bps", m.net_tx_bps);
	return out;
}

/** A time limit that fired (within()): the caller can tell it from the request's own failure. */
class StatsTimeout extends Error {}
/** `p`, or a StatsTimeout rejection after `ms` (the request itself goes on; its answer is then ignored). */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const t = setTimeout(() => reject(new StatsTimeout(`${what}: no answer within ${ms / 1000} s`)), ms);
		p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
	});
}

export type CollectorDeps = {
	metrics: Pick<Metrics, "add" | "rollup" | "prune">;
	/** the VM list the hardware monitor reads (uuid, running, tags); sandbox-tagged VMs are left out (final-review M5).
	 *  Availability (roadmap 2.5) also needs power (XAPI power_state), startTime (epoch ms, null when not running or unknown)
	 *  and the name (kept in memory only, to map lock and plan targets to uuids); a list without them reads power from
	 *  `running` and the start time as unknown. */
	vms: () => Promise<CollectorVm[]>;
	/** XO's `vms/<uuid>/stats?granularity=seconds` answer ({stats, interval}); the uuid is checked before the call */
	stats: (uuid: string) => Promise<any>;
	/** the monthly patch run holds patch.lock: no XO stats requests then (rollup and prune still run) */
	patchHeld: () => boolean;
	/** runs with each 5-minute maintenance (the host boot check); its errors are caught and logged */
	every5?: () => Promise<void>;
	now?: () => number;
	log?: (line: string) => void;
	timeoutMs?: number;
	/** Availability (roadmap 2.5): runs FIRST in every run, also while patch.lock is held (heartbeat, re-class requests, Arc
	 *  reads). Its errors are caught and logged. */
	beat?: (at: number, held: boolean) => void;
	/** Availability: the VM list (or null when it cannot be read or is empty), once per run that is not skipped as in flight,
	 *  before any stats request. ALSO while patch.lock is held (owner's decision 2026-12-12, spec "Settled" item 1): then the
	 *  run reads the VM list only (power state and start time; no stats, no ssh, no inventory), so each patch reboot is timed
	 *  by its own ticks instead of from before the run took the lock. Its errors are caught and logged. */
	availability?: (list: VmSeen[] | null, at: number) => void;
	/** Digest (roadmap 2.8): the SR list's physical use in bytes (the broker's cached SR read). Read by maintain() at most once
	 *  per clock hour into sr.<uuid>.used; never by run() and never by the capacity route. */
	srs?: () => Promise<SrUsed[]>;
};
export type SrUsed = { uuid: string; physical_used_bytes: number };
export type CollectorVm = { uuid: string; running: boolean; tags?: string[]; power?: string; startTime?: number | null; name?: string };
export type CollectResult = { vms: number; samples: number; skipped?: string; error?: string; failed?: number };

/** The per-VM collector: run() reads every running VM's last minute (at most 4 requests at once) and stores it; maintain()
 *  rolls up and prunes; start() runs both on their own unref'd timer (60 s; maintenance when 5 min have passed). */
export function createVmCollector(d: CollectorDeps) {
	const now = d.now ?? Date.now;
	const lastLog = new Map<string, number>();
	const log = (key: string, line: string) => {
		const t = now(), prev = lastLog.get(key);
		if (prev !== undefined && t - prev < 3600e3) return;
		lastLog.set(key, t);
		try { (d.log ?? ((l: string) => console.error(l)))(line.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 240)); } catch { /* logging must not throw */ }
	};
	const err = (e: unknown) => String((e as Error)?.message ?? e);
	let inflight = false, lastMaintain = -Infinity;
	/** The clock hour (epoch ms / 1 h) whose SR sample is stored; set only on success, so a failed read is retried at the next
	 *  maintenance of the same hour. In memory: a broker restart may add a second sample in that hour (harmless for a fit). */
	let srHour = -Infinity;

	async function run(): Promise<CollectResult> {
		const at = now();
		let held = true;
		try { held = d.patchHeld(); } catch { held = true; } // unreadable lock: when in doubt, leave XO alone
		// Availability first, whatever the lock says (the heartbeat and the cause log must cover a patch run too), and BEFORE the
		// in-flight check (fix round 1): a run held up by a slow XO must not stop the heartbeat, or the broker would record
		// "not watched" time while it ran. beat itself makes no XO call.
		if (d.beat) { try { d.beat(at, held); } catch (e) { log("beat", `availability: step failed: ${err(e)}`); } }
		if (inflight) return { vms: 0, samples: 0, skipped: "a run is still going" };
		inflight = true;
		try {
			const avail = (l: VmSeen[] | null) => { if (d.availability) { try { d.availability(l, at); } catch (e) { log("availability", `availability: detection step failed: ${err(e)}`); } } };
			// While patch.lock is held only the light list read runs, and only when detection wants it (no stats: XO and the guests
			// stay as quiet as before apart from this one list call a minute).
			if (held && !d.availability) return { vms: 0, samples: 0, skipped: "patch.lock is held" };
			let list: CollectorVm[];
			try { list = await d.vms(); } catch (e) {
				avail(null);
				if (held) return { vms: 0, samples: 0, skipped: "patch.lock is held" };
				log("vms", `metrics: VM list unreadable, no per-VM samples this minute: ${err(e)}`); return { vms: 0, samples: 0, error: "vm list" };
			}
			// Detection gets every VM (power and start time); it drops sandboxes and restore-test copies itself. An empty list counts as unreadable.
			avail(Array.isArray(list) && list.length > 0 ? list.filter((v) => v && typeof v === "object").map((v) => ({
				uuid: String(v.uuid), power: typeof v.power === "string" ? v.power : (v.running ? "Running" : "Halted"),
				startTime: typeof v.startTime === "number" && Number.isFinite(v.startTime) ? v.startTime : null,
				tags: Array.isArray(v.tags) ? v.tags.map(String) : [], ...(typeof v.name === "string" ? { name: v.name } : {}) })) : null);
			if (held) return { vms: 0, samples: 0, skipped: "patch.lock is held" };
			// Final-review M5: sandboxes (tag "sandbox") are short-lived harness machines: no per-VM history for them. Roadmap 2.7
			// (R4): nor for restore-test copies (a restored backup booted for minutes only to prove it boots; not a guest).
			const todo = (Array.isArray(list) ? list : []).filter((v) => v && v.running && !isSandbox(v.tags) && !isRestoreCopy(v.tags)).map((v) => String(v.uuid).toLowerCase()).filter((u) => UUID_RE.test(u));
			let next = 0, fails = 0, stop: string | undefined, lastErr = "", samples = 0;
			const worker = async () => {
				while (stop === undefined && next < todo.length) {
					const uuid = todo[next++];
					let s: any;
					try { s = await within(Promise.resolve().then(() => d.stats(uuid)), d.timeoutMs ?? STATS_TIMEOUT_MS, "XO stats"); }
					catch (e) {
						lastErr = err(e); fails++;
						if (e instanceof StatsTimeout) stop = "a stats request timed out";
						else if (fails >= STATS_MAX_FAILS) stop = `${fails} stats requests failed`;
						continue;
					}
					const xs = vmSamples(uuid, metricsFromStats(s, 12), now());
					if (xs.length) { d.metrics.add(xs); samples += xs.length; } // the store is fail-open: add never throws
				}
			};
			await Promise.all(Array.from({ length: Math.min(STATS_CONCURRENCY, todo.length) }, worker));
			if (stop !== undefined) { log("stats", `metrics: per-VM stats run stopped (${stop}): ${lastErr}`); return { vms: todo.length, samples, error: "stats" }; }
			if (fails) log("stats-skip", `metrics: ${fails} VM(s) skipped this minute (stats failed): ${lastErr}`);
			return { vms: todo.length, samples, ...(fails ? { failed: fails } : {}) };
		} finally { inflight = false; }
	}
	/** Rollup and prune (the store is fail-open), then the 5-minute hook. Runs whatever the patch lock or XO say. */
	async function maintain(): Promise<void> {
		lastMaintain = now();
		try { d.metrics.rollup(); d.metrics.prune(); } catch (e) { log("maintain", `metrics: rollup/prune failed: ${err(e)}`); }
		// Hourly SR use for the storage forecast. Hourly is plenty for a line fitted over 7 days, and 24 rows a day per SR keep
		// the 400-day class small. It runs whatever patch.lock says: one cached SR list call is no per-VM stats request.
		const hr = Math.floor(lastMaintain / 3600e3);
		if (d.srs && hr !== srHour) {
			try {
				const xs = srSamples(await within(Promise.resolve().then(() => d.srs!()), d.timeoutMs ?? STATS_TIMEOUT_MS, "XO SR list"), lastMaintain);
				if (xs.length) d.metrics.add(xs);
				srHour = hr;
			} catch (e) { log("srs", `metrics: SR list unreadable, SR use not recorded this hour yet: ${err(e)}`); }
		}
		if (d.every5) { try { await d.every5(); } catch (e) { log("every5", `metrics: 5-minute check failed: ${err(e)}`); } }
	}
	async function tick(): Promise<void> {
		if (now() - lastMaintain >= MAINTAIN_MS) await maintain();
		await run();
	}
	return {
		run, maintain, tick,
		start() { setInterval(() => { tick().catch((e) => log("tick", `metrics: collector tick failed: ${err(e)}`)); }, COLLECT_MS).unref(); },
	};
}

/** "The last value seen" per key, in a small JSON file (atomic write, mode 0600). Read fresh each call: two writers in one
 *  process (the broker's boot check, the hardware monitor's BIOS read) never overwrite each other's key. A missing or
 *  unreadable file reads as empty, which only means the next value is a first sighting (no marker), never a change. */
export function createSeen(file: string) {
	const read = (): Record<string, string> => {
		try { const j = JSON.parse(readFileSync(file, "utf8")); return j && typeof j === "object" && !Array.isArray(j) ? j : {}; } catch { return {}; }
	};
	return {
		get(k: string): string | null { const v = read()[k]; return typeof v === "string" ? v : null; },
		set(k: string, v: string): void {
			const all = { ...read(), [k]: v };
			const tmp = `${file}.tmp-${process.pid}`;
			try { writeFileSync(tmp, JSON.stringify(all, null, 1), { mode: 0o600 }); renameSync(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
		},
	};
}
/** Record `value` under `key`; the old value when it CHANGED, else null (first sighting or unchanged). A failed write
 *  means the change is reported again next time, which is the lesser evil than losing it. */
export function seenChange(seen: ReturnType<typeof createSeen>, key: string, value: string): string | null {
	const old = seen.get(key);
	if (old === value) return null;
	try { seen.set(key, value); } catch { /* reported again next time */ }
	return old;
}

/** The host's boot (XO's host startTime as host().up_since, ISO): a boot marker, placed at the boot time itself, when the
 *  value differs from the last one seen. The first observation (no file yet) is not a boot. A value that is not a time is
 *  ignored (XO answering oddly must not invent a boot). */
export function bootCheck(seen: ReturnType<typeof createSeen>, upSince: unknown, mark: (m: Marker) => void, now: () => number = Date.now): boolean {
	if (typeof upSince !== "string" || !Number.isFinite(Date.parse(upSince))) return false;
	const old = seenChange(seen, "host_up_since", upSince);
	if (old === null) return false;
	const at = Date.parse(upSince);
	mark({ at: at <= now() ? at : now(), kind: "boot", label: "host booted" });
	return true;
}

/** The ThermalConfig value of the iLO's Systems/1/Bios/ document: text cut to 40 characters, control characters removed;
 *  null when the answer is not a JSON object holding a non-empty ThermalConfig string (then no bios markers). */
export function biosThermal(j: unknown): string | null {
	if (!j || typeof j !== "object" || Array.isArray(j)) return null;
	const v = (j as Record<string, unknown>).ThermalConfig;
	if (typeof v !== "string") return null;
	const t = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, "").trim().slice(0, 40);
	return t || null;
}

export const UNAVAILABLE = "metrics store unavailable";
export const MAX_SERIES = 80;
export const DEFAULT_SPAN_MS = 6 * 3600e3;
const NAME_RE = /^[a-z0-9._-]+\*?$/;
/** Strict ISO-8601 (the same pattern as agent/src/ui.ts): date, time to the minute, optional seconds and ms, a zone. */
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
/** A bad query string (HTTP 400 in the broker). */
export class MetricsQueryError extends Error {}

/**
 * The body of GET /v1/metrics. `off` (METRICS_OFF=1) answers {off:true} before anything else; no store, or one whose
 * ok() is false, answers {error:"metrics store unavailable"}. ?list=1 lists the series names. Otherwise:
 * series = a comma list of names made of [a-z0-9._-], each optionally ending in * (a prefix, expanded from the store);
 * at most 80 series after expansion (truncated:true says more matched); points clamped to 10..1000 (default 500);
 * from/to strict ISO-8601 times (default: the last 6 h; a value that is not strict ISO is dropped and the default used;
 * reversed ranges are swapped by the store). labels maps each vm.<uuid> in the
 * answer to the VM's current name, or to the uuid itself when the VM is not in the list (destroyed) or the list cannot
 * be read. Throws MetricsQueryError for a malformed series list (bad times are dropped, not refused).
 */
export async function metricsView(q: URLSearchParams, o: { metrics: Metrics | null; off: boolean; vmNames: () => Promise<Map<string, string>>; now?: () => number; namesTimeoutMs?: number }) {
	if (o.off) return { off: true };
	const m = o.metrics;
	if (!m || !m.ok()) return { error: UNAVAILABLE };
	if (q.get("list") === "1") return { names: m.seriesNames() };
	const raw = (q.get("series") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
	if (raw.length === 0) throw new MetricsQueryError("series is required (a comma list of names, or a prefix ending in *)");
	if (raw.length > MAX_SERIES) throw new MetricsQueryError(`at most ${MAX_SERIES} series names`);
	const bad = raw.find((s) => s.length > 120 || !NAME_RE.test(s));
	if (bad !== undefined) throw new MetricsQueryError("a series name may hold only a-z, 0-9, '.', '_' and '-', with an optional trailing *");
	const names: string[] = [];
	for (const s of raw) {
		if (s.endsWith("*")) names.push(...m.seriesNames(s.slice(0, -1)));
		else names.push(s);
	}
	const uniq = [...new Set(names)];
	const series = uniq.slice(0, MAX_SERIES);
	const t = (o.now ?? Date.now)();
	const time = (k: string, dflt: number) => {
		// Final-review M7: only a strict ISO-8601 time counts; anything else (Date.parse's loose forms included) is dropped
		// and the default used, so the broker does not depend on its caller's own check.
		const v = q.get(k);
		if (v === null || !ISO_8601.test(v)) return dflt;
		const ms = Date.parse(v);
		return Number.isFinite(ms) ? ms : dflt;
	};
	const to = time("to", t), from = time("from", to - DEFAULT_SPAN_MS);
	const pn = Number(q.get("points") ?? 500);
	const points = Math.min(1000, Math.max(10, Number.isFinite(pn) ? Math.trunc(pn) : 500));
	const res = m.query({ series, from, to, maxPoints: points });
	if (res.error) return { series: [], markers: [], labels: {}, error: res.error === "bad range" ? res.error : UNAVAILABLE };
	const labels: Record<string, string> = {};
	const uuids = [...new Set(res.series.map((s) => /^vm\.([0-9a-f-]{36})\./.exec(s.name)?.[1]).filter((u): u is string => !!u))];
	if (uuids.length) {
		// Only an answer holding vm.* series asks for names, with a short limit: XO down must not slow the history down.
		let byUuid = new Map<string, string>();
		try { byUuid = await within(Promise.resolve().then(() => o.vmNames()), o.namesTimeoutMs ?? NAMES_TIMEOUT_MS, "XO VM list"); } catch { /* label by uuid (history matters most then) */ }
		for (const u of uuids) labels[`vm.${u}`] = byUuid.get(u) ?? u;
	}
	const body = { series: res.series, markers: res.markers as Marker[], labels, ...(uniq.length > MAX_SERIES ? { truncated: true } : {}) };
	if (q.get("unusual") !== "1") return body;
	// Explain this (roadmap 3.6): every unusual run of the JUDGED series among those asked for, for the console's bands. Final
	// fix wave C1: judged per LOCAL DAY (anomaly.ts dayRuns): the local days the request's from..to overlaps (at most the newest
	// 31), each against the 30 days before its own look-back, each up to the last complete hour; the runs overlapping from..to
	// are served. So a 6 h, a 48 h and a 30-day view (and the agent naming a stretch) see the same run with the same since. The
	// days actually judged are served as from/to/hours. The hourly tier is read in chunks (the store's 1,000-point cap bounds one
	// read, not the detector's input). An unreadable hourly read leaves scored empty ("not enough history"), never a failure of
	// the history itself.
	const judged = series.filter((n) => JUDGED_SERIES.includes(n));
	let ur: { runs: UnusualRun[]; scored: string[] } = { runs: [], scored: [] };
	const days = judgedDays(from, to, t);
	const hStart = days.length ? Math.ceil(days[0][0] / HOUR_MS) : 0, hEnd = days.length ? Math.floor(days[days.length - 1][1] / HOUR_MS) : 0;
	// The hours judged: the complete hours of the judged days (the same count dayRuns gives).
	let judgedHours = 0;
	for (const [a, b] of days) judgedHours += Math.max(0, Math.floor(b / HOUR_MS) - Math.ceil(a / HOUR_MS));
	if (judged.length && days.length) {
		const hourly = readHourlyChunked(m, judged, Math.floor(dayReadFrom(days) / HOUR_MS), hEnd);
		if (!hourly.failed) {
			const labelOf = new Map(HW_TEMPS.map((x) => [x.name, x.label]));
			const r = dayRuns({ series: judged.map((n) => ({ name: n, label: labelOf.get(n) ?? n, points: hourly.points.get(n) ?? [] })), from, to, now: t });
			ur = { runs: r.runs, scored: r.scored };
		}
	}
	return { ...body, unusual: { runs: ur.runs, scored: ur.scored, judged, hours: judgedHours, from: hStart * HOUR_MS, to: hEnd * HOUR_MS } };
}


// ---------------------------------------------------------------------------------------------------
// GET /v1/capacity (daily/weekly digest, roadmap 2.8; spec "Broker: GET /v1/capacity" and rulings 1-3). Reads the history
// store through query() only (typed so: no write method is reachable from here), the broker's cached VM, host and SR reads,
// and hands plain numbers to capacity.ts buildCapacity.
// Sources and units (the builder's calls, named in the answer's `notes`):
//  - Host CPU: there is no host CPU series. vm.<uuid>.cpu is sbxmon.ts metricsFromStats' cpu_pct: the mean of XO's cpuUsage
//    (or of the per-vCPU `cpus` figures), i.e. percent of the VM's OWN vCPUs (checked in code and the sbx-selftest fixture,
//    not against a live capture). So cpu x vcpus / host threads is percent of host threads: no conversion here.
//  - Only RUNNING non-sandbox VMs count, for vCPUs, configured memory and CPU (a halted VM's old history must not count).
//  - Temperatures: hw.inlet, hw.cpu1, hw.cpu2 and hw.ctrl.slot (the iLO slot sensor, as the trend rule; hw.ctrl is the ssacli
//    reading, a different offset). The previous window has the same length and ends 1 ms before `from`.
//  - Tiers as /v1/metrics: raw within 48 h, else 5-minute rollups, hourly for wide answers; at most 1,000 points per series,
//    so a capped answer is bucket MEANS: min, max and the CPU p95 are then extremes of means (a short peak reads lower).
//  - Storage: the current size and use from the SR list; the forecast from sr.<uuid>.used over the 7 days ending at `to`.
// ---------------------------------------------------------------------------------------------------

/** HTTP-shaped refusal of the capacity route: 503 "metrics off", 400 for a bad window. */
export class CapacityError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
export const CAPACITY_CACHE_MS = 60_000;
/** At most this many windows cached: each caller-chosen from/to pair is a key, and the cache must not grow without bound. */
export const CAPACITY_CACHE_MAX = 32;
export const CAPACITY_SPAN_MS = 24 * 3600e3;
export const CAPACITY_XO_TIMEOUT_MS = 10_000;
const DAY_MS = 86400e3;
export type CapacityCache = Map<string, { at: number; value: unknown }>;
export function createCapacityCache(): CapacityCache { return new Map(); }
export type CapacityVm = { uuid: string; name?: string; power_state?: string; tags?: string[]; vcpus?: number | null; memory_gib?: number | null };
export type CapacityHost = { cpu?: { threads?: number }; memory_gib?: { total?: number; used?: number } };
export type CapacitySr = { name: string; uuid: string; size_bytes: number; physical_used_bytes: number; allocated_bytes?: number | null };
export type CapacityDeps = {
	metrics: Pick<Metrics, "query" | "ok"> | null;
	off: boolean;
	vms: () => Promise<CapacityVm[]>;
	host: () => Promise<CapacityHost>;
	srs: () => Promise<CapacitySr[]>;
	now?: () => number;
	cache?: CapacityCache;
	timeoutMs?: number;
	/** Task 6a: critical limits per hw.* series from the hardware monitor (criticalLimits(hardware.status())); absent or
	 *  null = none known, and the thermal margin says so. */
	limits?: () => Record<string, number> | null;
};
export type CapacityRunway = { storage: { uuid: string; name: string; full_on: string | null; why?: string }[]; vm_slots: VmSlots; thermal_margin: ThermalMargin };
export type CapacityAnswer = Capacity & { unusual: Unusual[]; runway: CapacityRunway; notes: { cpu_p95: string; tier: string; storage?: string; unusual: string; runway: string } };

/**
 * The body of GET /v1/capacity?from=ISO&to=ISO (default: the last 24 h). METRICS_OFF -> CapacityError 503 "metrics off";
 * a loose time -> 400; no usable store -> {error:"metrics store unavailable"} (HTTP 200, as /v1/metrics). XO failing makes
 * ram/vcpu carry { why } (capacity.ts) and an unreadable SR list gives storage [] with notes.storage; the rest answers.
 * Cached 60 s per window key (the raw from/to strings, so the default window is one key whose answer is at most 60 s old).
 */
export async function capacityView(q: URLSearchParams, d: CapacityDeps): Promise<CapacityAnswer | { error: string }> {
	if (d.off) throw new CapacityError(503, "metrics off");
	const now = (d.now ?? Date.now)();
	let win: { from: number; to: number } | null;
	try { win = parseWindow(q, now, CAPACITY_SPAN_MS); } catch (e) { if (e instanceof WindowError) throw new CapacityError(400, e.message); throw e; }
	const { from, to } = win ?? { from: now - CAPACITY_SPAN_MS, to: now };
	const m = d.metrics;
	if (!m || !m.ok()) return { error: UNAVAILABLE };
	const key = `${q.get("from") ?? ""}|${q.get("to") ?? ""}`;
	const hit = d.cache?.get(key);
	if (hit && now - hit.at < CAPACITY_CACHE_MS && now >= hit.at) return hit.value as CapacityAnswer;

	const lim = d.timeoutMs ?? CAPACITY_XO_TIMEOUT_MS;
	// The three XO reads at once, each bounded (xo() itself may wait a minute): one failing never blanks the others.
	const [vmsR, hostR, srsR] = await Promise.allSettled([
		within(Promise.resolve().then(() => d.vms()), lim, "XO VM list"),
		within(Promise.resolve().then(() => d.host()), lim, "XO host"),
		within(Promise.resolve().then(() => d.srs()), lim, "XO SR list")]);
	const running = vmsR.status === "fulfilled" && Array.isArray(vmsR.value)
		? vmsR.value.filter((v) => v && v.power_state === "Running" && !(Array.isArray(v.tags) && v.tags.includes("sandbox")))
			.map((v) => ({ uuid: String(v.uuid).toLowerCase(), vcpus: Number(v.vcpus) || 0, memory_gib: Number(v.memory_gib) || 0 }))
			.filter((v) => UUID_RE.test(v.uuid))
		: null;
	const h = hostR.status === "fulfilled" ? hostR.value : null;
	const threads = Number(h?.cpu?.threads);
	const srList = srsR.status === "fulfilled" && Array.isArray(srsR.value)
		? srsR.value.filter((s) => s && UUID_RE.test(String(s.uuid).toLowerCase()) && finite(s.size_bytes) && finite(s.physical_used_bytes)) : null;

	// Every series the answer needs, read in batches of at most 100 (the store's per-query limit).
	const span = to - from;
	let failed = false;
	const steps = new Set<string>();
	const read = (names: string[], f: number, t: number): Map<string, Series> => {
		const out = new Map<string, Series>();
		for (let i = 0; i < names.length; i += 100) {
			const r = m.query({ series: names.slice(i, i + 100), from: f, to: t, maxPoints: MAX_POINTS_PER_SERIES });
			if (r.error) { failed = true; continue; }
			for (const s of r.series) {
				if (s.points.length) steps.add(s.step);
				// Gap points (null) only break a chart's line; they are not readings.
				out.set(s.name, s.points.filter((p) => p[1] !== null).map((p) => ({ at: p[0], value: p[1] as number })));
			}
		}
		return out;
	};
	const TEMP = { inlet: "hw.inlet", cpu1: "hw.cpu1", cpu2: "hw.cpu2", ctrl: "hw.ctrl.slot" } as const;
	const vmNames = (running ?? []).flatMap((v) => [`vm.${v.uuid}.cpu`, `vm.${v.uuid}.mem_used_mib`]);
	const cur = read([...Object.values(TEMP), "hw.psu.watts", ...vmNames], from, to);
	const prev = read(Object.values(TEMP), from - span - 1, from - 1);
	const srHist = read((srList ?? []).map((s) => `sr.${String(s.uuid).toLowerCase()}.used`), to - 7 * DAY_MS, to);

	// Task 6a: "what is unusual" and the thermal margin read the HOURLY tier: the judged hours are the complete hours of the
	// window (the open hour is a partial mean and is left out), at most the last 7 days of them. Final fix wave C1: they are
	// judged per LOCAL DAY (anomaly.ts dayRuns), exactly as the metrics route judges them, so a departure listed here has the
	// same since as the chart's band and the Explain key; the day holding the window's end is judged up to that end. The read
	// starts at the first day's look-back and its 30-day baseline: at most (8 + 1 + 30) x 24 = 936 rows per series, read in
	// chunks.
	const hEnd = Math.floor(to / HOUR_MS), hStart = Math.max(Math.ceil(from / HOUR_MS), hEnd - UNUSUAL_MAX_HOURS);
	const uDays = judgedDays(hStart * HOUR_MS, hEnd * HOUR_MS, hEnd * HOUR_MS);
	const hBase = uDays.length ? Math.min(Math.floor(dayReadFrom(uDays) / HOUR_MS), hStart - 28 * 24) : hStart - 28 * 24;
	// Every non-sandbox VM in XO's list (any power state: a halted VM simply has no recent hours), labelled by the broker's
	// VM name (owner-set in XO, never guest text), cut and cleaned of control characters; with no list, hardware only.
	const named = vmsR.status === "fulfilled" && Array.isArray(vmsR.value)
		? vmsR.value.filter((v) => v && !(Array.isArray(v.tags) && v.tags.includes("sandbox")))
			.map((v) => ({ uuid: String(v.uuid).toLowerCase(), name: String(v.name ?? v.uuid).replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 64) }))
			.filter((v) => UUID_RE.test(v.uuid))
		: [];
	const scanList: { name: string; label: string }[] = [
		...HW_TEMPS,
		...named.flatMap((v) => VM_KINDS.map(([k, word]) => ({ name: `vm.${v.uuid}.${k}`, label: `${v.name} ${word}` }))),
	];
	const hourly = hEnd > hStart ? readHourlyChunked(m, scanList.map((x) => x.name), hBase, hEnd) : null;
	if (failed || (hourly && hourly.failed)) return { error: UNAVAILABLE };

	const S = (mp: Map<string, Series>, k: string): Series => mp.get(k) ?? [];
	const mean = (s: Series) => (s.length ? s.reduce((a, p) => a + p.value, 0) / s.length : null);
	const xoOk = running !== null && h !== null && Number.isFinite(threads) && threads > 0;
	const hostMem = h?.memory_gib && finite(h.memory_gib.total) && finite(h.memory_gib.used) ? { total_gib: h.memory_gib.total, used_gib: h.memory_gib.used } : null;
	const cap = buildCapacity({
		from, to,
		temps: Object.fromEntries(Object.entries(TEMP).map(([k, n]) => [k, { cur: S(cur, n), prev: S(prev, n) }])) as any,
		xo: xoOk ? { host_threads: threads, host_mem: hostMem,
			vms: running!.map((v) => ({ vcpus: v.vcpus, memory_gib: v.memory_gib, mean_used_mib: mean(S(cur, `vm.${v.uuid}.mem_used_mib`)), cpu: S(cur, `vm.${v.uuid}.cpu`) })) } : null,
		srs: (srList ?? []).map((s) => ({ name: String(s.name), uuid: String(s.uuid).toLowerCase(), size_bytes: s.size_bytes, used_bytes: s.physical_used_bytes,
			allocated_bytes: finite(s.allocated_bytes) ? s.allocated_bytes : null, used_samples: S(srHist, `sr.${String(s.uuid).toLowerCase()}.used`) })),
		watts: S(cur, "hw.psu.watts"),
	}, to);
	const hp = hourly?.points ?? new Map<string, Series>();
	// Running sandboxes' vCPUs: committed on the host though left out of vm_vcpus (review Minor 3; vmSlots).
	const sandboxVcpus = vmsR.status === "fulfilled" && Array.isArray(vmsR.value)
		? vmsR.value.filter((v) => v && v.power_state === "Running" && Array.isArray(v.tags) && v.tags.includes("sandbox")).reduce((a, v) => a + (Number(v.vcpus) > 0 ? Number(v.vcpus) : 0), 0) : 0;
	const judgedRuns = dayRuns({ series: scanList.map((x) => ({ ...x, points: hp.get(x.name) ?? [] })), from: hStart * HOUR_MS, to: hEnd * HOUR_MS, now: hEnd * HOUR_MS });
	const scan = { list: topOfRuns(judgedRuns.runs), scored: judgedRuns.scored.length, hours: Math.max(0, hEnd - hStart) };
	// Thermal margin from the same hourly means: the judged hours against the 4 weeks before them.
	const vals = (name: string, a: number, b: number) => (hp.get(name) ?? []).filter((p) => p.at >= a * HOUR_MS && p.at < b * HOUR_MS).map((p) => p.value);
	let limits: Record<string, number> | null = null;
	try { limits = d.limits ? d.limits() : null; } catch { limits = null; } // a failing monitor read must not blank the answer
	const temps = Object.keys(limits ?? {});
	const runway: CapacityRunway = {
		storage: storageRunway(cap.storage, to),
		vm_slots: vmSlots(cap.ram, cap.vcpu, xoOk ? running! : null, sandboxVcpus),
		thermal_margin: thermalMargin(Object.fromEntries(temps.map((n) => [n, vals(n, hStart, hEnd)])), Object.fromEntries(temps.map((n) => [n, vals(n, hStart - 28 * 24, hStart)]))
			, limits),
	};
	const answer: CapacityAnswer = { ...cap, unusual: scan.list, runway, notes: {
		unusual: scan.hours === 0
			? "no complete hour in the window to judge"
			: scan.scored === 0
			? "not enough history: no series has a week of same-hour readings in the 30 days before the window"
			: `${scan.scored} series judged hour by hour against their own median at the same hour of day over the 30 days before each local day (hourly means; robust z = deviation / (1.4826 x MAD), listed at |z| >= 3 for 2 hours or more)`,
		runway: "storage dates from the 7-day forecast; VM slots from the median running non-sandbox VM, RAM headroom and at most 4 vCPUs per thread (running sandboxes' vCPUs counted as committed); thermal margin = critical limit (iLO) minus the hourly 95th percentile, against the 4 weeks before",
		cpu_p95: "host CPU = sum over running non-sandbox VMs of vm.<uuid>.cpu (percent of the VM's vCPUs) x vCPUs / host threads; 95th percentile over the window (no host CPU series exists)",
		tier: steps.size ? `history read from the ${[...steps].sort().join(", ")} tier (raw within 48 h, else 5-minute or hourly means)` : "no history in the window",
		...(srList === null ? { storage: "SR list unreadable (XO not answering)" } : {}) } };
	if (d.cache) {
		d.cache.delete(key);
		d.cache.set(key, { at: now, value: answer });
		// Oldest out first (a Map iterates in insertion order).
		while (d.cache.size > CAPACITY_CACHE_MAX) d.cache.delete(d.cache.keys().next().value as string);
	}
	return answer;
}
const MAX_POINTS_PER_SERIES = 1000;
const HOUR_MS = 3600e3;
/** The judged hours of "what is unusual": at most the last 7 days of the window (a weekly digest's whole week). */
const UNUSUAL_MAX_HOURS = 7 * 24;
/** Every hardware temperature series (labels fixed here; hw.ctrl is the controller as ssacli reads it, hw.ctrl.slot its PCI
 *  slot's iLO sensor). Fans and watts are not temperatures and are not judged. */
const HW_TEMPS: { name: string; label: string }[] = [
	{ name: "hw.inlet", label: "inlet temperature" }, { name: "hw.cpu1", label: "CPU 1 temperature" }, { name: "hw.cpu2", label: "CPU 2 temperature" },
	{ name: "hw.ctrl", label: "RAID controller temperature" }, { name: "hw.ctrl.slot", label: "RAID controller slot temperature" },
	{ name: "hw.pcizone.max", label: "hottest PCI zone temperature" }];
/** The only series that get unusual marks on the metrics route (Explain this): the hardware temperatures. */
export const JUDGED_SERIES: string[] = HW_TEMPS.map((x) => x.name);
/** The per-VM series judged, and the word after the VM's name in the label. */
const VM_KINDS: [string, string][] = [["cpu", "CPU"], ["mem_used_mib", "memory"], ["disk_read_bps", "disk read"], ["disk_write_bps", "disk write"], ["net_rx_bps", "network in"], ["net_tx_bps", "network out"]];

/** readHourly over a span longer than one read allows: chunks of at most 500 hours, merged in time order. Chunks are cut from the
 *  END backwards, so the short one is the OLDEST: Metrics.query answers from its RAW tier whenever a read's `from` is within 48 h of
 *  now, and readHourly drops such an answer (step "raw"), so no chunk may start that close to now. The newest chunk starts 500 h
 *  (more than 48 h) before `hTo`, or at `hFrom` when the whole span is one chunk; callers' spans are at least 745 h (look-back and
 *  baseline), and `hTo` is the end of a complete hour at or before now. A `hTo` more than 452 h in the future would break this. */
function readHourlyChunked(m: Pick<Metrics, "query">, names: string[], hFrom: number, hTo: number): { points: Map<string, Series>; failed: boolean } {
	const chunks: Map<string, Series>[] = [];
	for (let b = hTo; b > hFrom; b -= 500) {
		const r = readHourly(m, names, Math.max(hFrom, b - 500), b);
		if (r.failed) return { points: new Map(), failed: true };
		chunks.unshift(r.points);
	}
	const points = new Map<string, Series>();
	for (const c of chunks) for (const [k, v] of c) points.set(k, [...(points.get(k) ?? []), ...v]);
	return { points, failed: false };
}

/**
 * Hourly rows [hFrom, hTo) of each series, straight from the store's hourly tier (rollups1h) through query() only. The
 * request is shaped so query() picks that tier uncapped: `from` on an hour boundary, `to` one ms before the last hour's end
 * and maxPoints = the hour count, so its bucket width is exactly one hour (a wider or narrower width would pick the 5-minute
 * tier or average across hours). A series answered at any other step (a window inside the raw tier's 48 h) is treated as
 * having no hourly data rather than mixing tiers. Batches of 100 (the store's per-query limit).
 */
function readHourly(m: Pick<Metrics, "query">, names: string[], hFrom: number, hTo: number): { points: Map<string, Series>; failed: boolean } {
	const points = new Map<string, Series>();
	const n = hTo - hFrom;
	if (!(n > 0) || n > MAX_POINTS_PER_SERIES) return { points, failed: false };
	for (let i = 0; i < names.length; i += 100) {
		const r = m.query({ series: names.slice(i, i + 100), from: hFrom * HOUR_MS, to: hTo * HOUR_MS - 1, maxPoints: n });
		if (r.error) return { points, failed: true };
		for (const s of r.series) {
			if (s.step !== "1h") continue;
			points.set(s.name, s.points.filter((p) => p[1] !== null).map((p) => ({ at: p[0], value: p[1] as number })));
		}
	}
	return { points, failed: false };
}
