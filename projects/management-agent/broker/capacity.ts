// capacity.ts: the capacity figures of the daily/weekly digest (roadmap 2.8). Pure maths: no I/O, no clock, no import from
// broker.ts (importing that starts a live broker). The caller (Task 2's route) reads metrics.db and XO and hands plain
// numbers in; every function here is deterministic and takes `now` explicitly, so the self-test needs no fake timers.
//
// Units: timestamps are epoch milliseconds. CPU series keep whatever unit metrics.ts stores (percent of a VM's own vCPUs),
// so host CPU comes out in percent of the host's threads. Storage series are bytes.

export type Series = { at: number; value: number }[];

const DAY = 86400e3;

/** Mean of a series, or null when it is empty. Non-finite values are ignored (a sensor glitch must not poison a mean). */
function clean(s: Series | null | undefined): Series {
	return (s ?? []).filter((p) => p && Number.isFinite(p.at) && Number.isFinite(p.value));
}
function mean(s: Series): number | null {
	return s.length ? s.reduce((a, p) => a + p.value, 0) / s.length : null;
}
// Round to one decimal: digest figures are read by people, and float noise would make the stored JSON differ run to run.
const r1 = (x: number) => Math.round(x * 10) / 10;

export type TempStats = { min: number | null; max: number | null; mean: number | null; prev_mean: number | null; change: number | null; note?: "no earlier data" };

/**
 * Min, max and mean of one temperature over the current window, and the change of the mean against the previous window.
 * With no previous data the change is null and says why: never 0, which would read as "steady".
 */
export function tempStats(cur: Series, prev: Series): TempStats {
	const c = clean(cur), p = clean(prev);
	const m = mean(c), pm = mean(p);
	const out: TempStats = {
		min: c.length ? r1(Math.min(...c.map((x) => x.value))) : null,
		max: c.length ? r1(Math.max(...c.map((x) => x.value))) : null,
		mean: m === null ? null : r1(m),
		prev_mean: pm === null ? null : r1(pm),
		change: m !== null && pm !== null ? r1(m - pm) : null,
	};
	// Only say "no earlier data" when there IS current data to compare; an empty current window has nothing to say.
	if (out.change === null && c.length) out.note = "no earlier data";
	return out;
}

export type Forecast = { growth_per_day: number | null; days_to_full: number | null; note?: "not enough history" | "shrinking or flat" };

/**
 * Storage forecast: least-squares line through the last 7 days of used-bytes samples, extended to the SR's size.
 * Fewer than 3 days between the first and last usable sample (or fewer than 3 samples: two points always fit a line) is "not enough history": a line
 * through a few hours of data swings wildly and would raise false alarms in the first days after deploy. A flat or
 * falling line gives no days_to_full (null), never a negative or infinite figure. days_to_full is measured from the
 * fitted value at the newest sample and never below 0 (an SR already at its size is 0 days from full).
 */
export function storageForecast(samples: Series, sizeBytes: number, now: number): Forecast {
	const s = clean(samples).filter((p) => p.at >= now - 7 * DAY && p.at <= now).sort((a, b) => a.at - b.at);
	if (s.length < 3 || s[s.length - 1].at - s[0].at < 3 * DAY) return { growth_per_day: null, days_to_full: null, note: "not enough history" };
	// Work in days from the first sample: keeps the sums small enough that float error cannot matter.
	const t0 = s[0].at;
	const xs = s.map((p) => (p.at - t0) / DAY), ys = s.map((p) => p.value);
	const n = s.length, mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
	let sxx = 0, sxy = 0;
	for (let i = 0; i < n; i++) { sxx += (xs[i] - mx) ** 2; sxy += (xs[i] - mx) * (ys[i] - my); }
	if (sxx <= 0) return { growth_per_day: null, days_to_full: null, note: "not enough history" };
	const slope = sxy / sxx; // bytes per day
	if (!(slope > 0)) return { growth_per_day: Math.round(slope), days_to_full: null, note: "shrinking or flat" };
	const fitNow = my + slope * (xs[n - 1] - mx);
	const days = Math.max(0, (sizeBytes - fitNow) / slope);
	return { growth_per_day: Math.round(slope), days_to_full: Number.isFinite(days) ? r1(days) : null };
}

/**
 * Host CPU load as the 95th percentile of: per time bucket, the sum over VMs of (cpu x vcpus) / host threads. Samples are
 * bucketed by minute because the collector stamps each VM a few milliseconds apart; a VM with no sample in a bucket counts
 * as 0 there. Null when there is nothing to measure or the host's thread count is unknown.
 */
export function hostCpuP95(vmCpu: { vcpus: number; series: Series }[], hostThreads: number): number | null {
	if (!(hostThreads > 0)) return null;
	const buckets = new Map<number, number>();
	for (const vm of vmCpu ?? []) {
		if (!(vm.vcpus > 0)) continue;
		// Average this VM's samples within a minute first: if the collector drifts and gives one VM two samples in a
		// bucket (and none in the next), summing them would double that minute and understate the next.
		const per = new Map<number, { sum: number; n: number }>();
		for (const p of clean(vm.series)) {
			const k = Math.floor(p.at / 60e3), e = per.get(k) ?? { sum: 0, n: 0 };
			e.sum += p.value; e.n++; per.set(k, e);
		}
		for (const [k, e] of per) buckets.set(k, (buckets.get(k) ?? 0) + ((e.sum / e.n) * vm.vcpus) / hostThreads);
	}
	if (!buckets.size) return null;
	const v = [...buckets.values()].sort((a, b) => a - b);
	// Nearest-rank percentile: the smallest value with at least 95 % of the buckets at or below it.
	return r1(v[Math.max(0, Math.ceil(0.95 * v.length) - 1)]);
}

export type RamHeadroom = { total_gib: number; configured_gib: number; measured_gib: number | null; headroom_gib: number } | { why: string };

/**
 * RAM: the host's total against what the VMs are configured with (can exceed total: overcommit) and what they actually
 * use (mean of their in-guest readings). Headroom is total minus the host's own used figure. When XO is unreadable either
 * input is null and the answer is `{ why }`, so the digest can say it plainly instead of printing zeros.
 */
export function ramHeadroom(host: { total_gib: number; used_gib: number } | null, vms: { memory_gib: number; mean_used_mib: number | null }[] | null): RamHeadroom {
	if (!host) return { why: "host memory unreadable (XO or dom0 not answering)" };
	if (!vms) return { why: "VM list unreadable (XO not answering)" };
	const configured = vms.reduce((a, v) => a + (Number.isFinite(v.memory_gib) ? v.memory_gib : 0), 0);
	const known = vms.filter((v) => v.mean_used_mib !== null && Number.isFinite(v.mean_used_mib));
	// A partial reading would understate use, so measured is null unless every VM reported.
	const measured = vms.length && known.length === vms.length ? known.reduce((a, v) => a + (v.mean_used_mib as number), 0) / 1024 : null;
	return { total_gib: r1(host.total_gib), configured_gib: r1(configured), measured_gib: measured === null ? null : r1(measured), headroom_gib: r1(host.total_gib - host.used_gib) };
}

/**
 * Power slot. This iLO reports 0 W, so with no non-zero point there is no meter and no kWh is invented. If the iLO ever
 * reports real watts the slot returns their mean (kWh would need the whole window covered; left to a later task).
 */
export function wattsSlot(watts: Series): { meter: number | null; why?: string } {
	const nz = clean(watts).filter((p) => p.value > 0);
	if (!nz.length) return { meter: null, why: "no meter: iLO reports 0 W" };
	return { meter: r1(mean(nz) as number) };
}

export type SrInput = { name: string; uuid: string; size_bytes: number; used_bytes: number; allocated_bytes: number | null; used_samples: Series };
export type CapacityInput = {
	from: number; to: number;
	temps: Record<"inlet" | "cpu1" | "cpu2" | "ctrl", { cur: Series; prev: Series }>;
	/** null when XO could not be read: RAM and vCPU fields then carry a reason, the metrics parts still answer. */
	// The caller passes RUNNING VMs only (vm_vcpus and the RAM sums count every VM given).
	xo: { host_threads: number; host_mem: { total_gib: number; used_gib: number } | null; vms: { vcpus: number; memory_gib: number; mean_used_mib: number | null; cpu: Series }[] } | null;
	srs: SrInput[];
	watts: Series;
};
export type Capacity = {
	version: 1; from: number; to: number;
	temperature: Record<"inlet" | "cpu1" | "cpu2" | "ctrl", TempStats>;
	ram: RamHeadroom;
	vcpu: { host_threads: number | null; vm_vcpus: number | null; ratio: number | null; cpu_p95: number | null; why?: string };
	storage: { name: string; uuid: string; size_gib: number; used_gib: number; used_pct: number | null; allocated_gib: number | null; forecast: Forecast }[];
	watts: { meter: number | null; why?: string };
};

const GIB = 1024 ** 3;

/** Assemble the digest's capacity block. Each part degrades alone: a missing XO never blanks the temperatures or storage. */
export function buildCapacity(input: CapacityInput, now: number): Capacity {
	const T = input.temps;
	const temperature = { inlet: tempStats(T.inlet.cur, T.inlet.prev), cpu1: tempStats(T.cpu1.cur, T.cpu1.prev), cpu2: tempStats(T.cpu2.cur, T.cpu2.prev), ctrl: tempStats(T.ctrl.cur, T.ctrl.prev) };
	const xo = input.xo;
	const ram = ramHeadroom(xo ? xo.host_mem : null, xo ? xo.vms : null);
	const vcpu: Capacity["vcpu"] = xo
		? (() => {
			const vm_vcpus = xo.vms.reduce((a, v) => a + (v.vcpus > 0 ? v.vcpus : 0), 0);
			return { host_threads: xo.host_threads > 0 ? xo.host_threads : null, vm_vcpus, ratio: xo.host_threads > 0 ? Math.round((100 * vm_vcpus) / xo.host_threads) / 100 : null, cpu_p95: hostCpuP95(xo.vms.map((v) => ({ vcpus: v.vcpus, series: v.cpu })), xo.host_threads) };
		})()
		: { host_threads: null, vm_vcpus: null, ratio: null, cpu_p95: null, why: "XO unreadable" };
	const storage = input.srs.map((s) => ({
		name: s.name, uuid: s.uuid,
		size_gib: r1(s.size_bytes / GIB), used_gib: r1(s.used_bytes / GIB),
		used_pct: s.size_bytes > 0 ? r1((100 * s.used_bytes) / s.size_bytes) : null,
		allocated_gib: s.allocated_bytes === null ? null : r1(s.allocated_bytes / GIB),
		forecast: s.size_bytes > 0 ? storageForecast(s.used_samples, s.size_bytes, now) : { growth_per_day: null, days_to_full: null, note: "not enough history" as const },
	}));
	return { version: 1, from: input.from, to: input.to, temperature, ram, vcpu, storage, watts: wattsSlot(input.watts) };
}
