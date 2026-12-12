// metrics-wire.ts: what feeds the history store (metrics.ts, Wave 1.1) and what reads it back over GET /v1/metrics.
// Pure helpers and small factories, so the self-test can drive them without the broker (broker.ts only wires them):
//   - hwSamples: one hardware tick's readings -> hw.* samples (the series names are listed in metrics.ts's header);
//   - vmSamples / createVmCollector: XO's per-VM stats -> vm.<uuid>.* samples, every 60 s, plus rollup and prune every 5 min;
//   - createSeen / seenChange: "the last value seen" for marker sources that have no history of their own (the host's boot
//     time, the BIOS thermal setting), kept in a small JSON file so a broker restart does not lose or invent a change;
//   - biosThermal: the one value taken from the iLO's BIOS settings document;
//   - metricsView: the body of GET /v1/metrics.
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
};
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
			// Detection gets every VM (power and start time); it drops sandboxes itself. An empty list counts as unreadable.
			avail(Array.isArray(list) && list.length > 0 ? list.filter((v) => v && typeof v === "object").map((v) => ({
				uuid: String(v.uuid), power: typeof v.power === "string" ? v.power : (v.running ? "Running" : "Halted"),
				startTime: typeof v.startTime === "number" && Number.isFinite(v.startTime) ? v.startTime : null,
				tags: Array.isArray(v.tags) ? v.tags.map(String) : [], ...(typeof v.name === "string" ? { name: v.name } : {}) })) : null);
			if (held) return { vms: 0, samples: 0, skipped: "patch.lock is held" };
			// Final-review M5: sandboxes (tag "sandbox") are short-lived harness machines: no per-VM history for them.
			const todo = (Array.isArray(list) ? list : []).filter((v) => v && v.running && !(Array.isArray(v.tags) && v.tags.includes("sandbox"))).map((v) => String(v.uuid).toLowerCase()).filter((u) => UUID_RE.test(u));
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
	return { series: res.series, markers: res.markers as Marker[], labels, ...(uniq.length > MAX_SERIES ? { truncated: true } : {}) };
}
