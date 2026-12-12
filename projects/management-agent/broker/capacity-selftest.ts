// capacity-selftest.ts: the digest's capacity maths (capacity.ts, roadmap 2.8). Pure inputs, no files, no clock.
// Called from broker.ts --selftest through its check().
import { buildCapacity, hostCpuP95, ramHeadroom, storageForecast, tempStats, wattsSlot, type Series } from "./capacity.ts";

export async function capacitySelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const D = 86400e3, GIB = 1024 ** 3, NOW = Date.UTC(2026, 11, 12, 9, 0, 0);
	const j = (x: unknown) => JSON.stringify(x);
	// Daily samples ending at NOW: `days` days, one per day, used = start + perDay x day index.
	const daily = (days: number, startGib: number, perDayGib: number): Series => Array.from({ length: days + 1 }, (_, i) => ({ at: NOW - (days - i) * D, value: (startGib + perDayGib * i) * GIB }));

	// Temperatures
	const cur: Series = [{ at: 1, value: 20 }, { at: 2, value: 24 }, { at: 3, value: 22 }];
	const withPrev = tempStats(cur, [{ at: 0, value: 20 }, { at: 0, value: 20 }]);
	check("capacity temp: min, max, mean and the change against the previous window", withPrev.min === 20 && withPrev.max === 24 && withPrev.mean === 22 && withPrev.prev_mean === 20 && withPrev.change === 2 && withPrev.note === undefined, j(withPrev));
	const noPrev = tempStats(cur, []);
	check("capacity temp: no previous window gives change null and the note, never 0", noPrev.change === null && noPrev.prev_mean === null && noPrev.note === "no earlier data" && noPrev.mean === 22, j(noPrev));
	const empty = tempStats([], []);
	check("capacity temp: an empty window is all null", empty.min === null && empty.max === null && empty.mean === null && empty.change === null, j(empty));

	const emptyCur = tempStats([], [{ at: 0, value: 20 }]);
	check("capacity temp: an empty current window with a previous one gives no misleading 'no earlier data' note", emptyCur.change === null && emptyCur.note !== "no earlier data", j(emptyCur));

	// Storage forecast
	const f2 = storageForecast(daily(2, 50, 1), 100 * GIB, NOW);
	check("capacity forecast: 2 days of samples is not enough history", f2.note === "not enough history" && f2.days_to_full === null && f2.growth_per_day === null, j(f2));
	check("capacity forecast: no samples and one sample are not enough history (no division by zero)",
		storageForecast([], 100 * GIB, NOW).note === "not enough history" && storageForecast([{ at: NOW, value: 1 }], 100 * GIB, NOW).note === "not enough history");
	const f2s = storageForecast([{ at: NOW - 3 * D, value: 50 * GIB }, { at: NOW, value: 53 * GIB }], 100 * GIB, NOW);
	check("capacity forecast: two samples exactly 3 days apart are not enough history (needs 3 samples)", f2s.note === "not enough history" && f2s.days_to_full === null, j(f2s));
	const f7 = storageForecast(daily(7, 43, 1), 100 * GIB, NOW); // 43 + 7 = 50 GiB used now, +1 GiB/day
	check("capacity forecast: 7 days rising 1 GiB/day on a 100 GiB SR at 50 GiB used is 50 days (+-0.5)", f7.days_to_full !== null && Math.abs(f7.days_to_full - 50) <= 0.5 && f7.note === undefined && Math.abs((f7.growth_per_day ?? 0) - GIB) < 1024, j(f7));
	const flat = storageForecast(daily(7, 50, 0), 100 * GIB, NOW);
	check("capacity forecast: flat is null days and 'shrinking or flat'", flat.days_to_full === null && flat.note === "shrinking or flat", j(flat));
	const fall = storageForecast(daily(7, 60, -1), 100 * GIB, NOW);
	check("capacity forecast: shrinking is null days and 'shrinking or flat' (never negative)", fall.days_to_full === null && fall.note === "shrinking or flat", j(fall));
	const full = storageForecast(daily(7, 95, 1), 100 * GIB, NOW);
	check("capacity forecast: an SR already past its size is 0 days, never negative", full.days_to_full === 0, j(full));
	const old = storageForecast([...daily(7, 43, 1).map((p) => ({ at: p.at - 30 * D, value: p.value })), ...daily(2, 50, 1)], 100 * GIB, NOW);
	check("capacity forecast: samples older than 7 days are ignored", old.note === "not enough history", j(old));

	// Host CPU p95: VM A 2 vCPUs at 50 %, VM B 4 vCPUs at 25 %, on 8 threads = (100 + 100) / 8 = 25 %.
	const t = (v: number): Series => Array.from({ length: 20 }, (_, i) => ({ at: i * 60e3 + (v === 25 ? 7 : 0), value: v }));
	const p = hostCpuP95([{ vcpus: 2, series: t(50) }, { vcpus: 4, series: t(25) }], 8);
	check("capacity cpu p95: two VMs (2 and 4 vCPUs) on 8 threads, samples a few ms apart, is 25", p === 25, `${p}`);
	const spike: Series = Array.from({ length: 100 }, (_, i) => ({ at: i * 60e3, value: i === 99 ? 100 : 10 }));
	check("capacity cpu p95: one spike in 100 buckets does not move the 95th percentile", hostCpuP95([{ vcpus: 8, series: spike }], 8) === 10);
	// Two samples of one VM in one minute (collector drift) must average, not add: one VM, 8 vCPUs at 50 % on 8 threads is 50.
	const drift: Series = [{ at: 0, value: 50 }, { at: 20e3, value: 50 }, { at: 60e3, value: 50 }];
	check("capacity cpu p95: two samples of one VM in the same minute are averaged, not summed", hostCpuP95([{ vcpus: 8, series: drift }], 8) === 50, `${hostCpuP95([{ vcpus: 8, series: drift }], 8)}`);
	check("capacity cpu p95: no VMs or no thread count is null", hostCpuP95([], 8) === null && hostCpuP95([{ vcpus: 2, series: t(50) }], 0) === null);

	// RAM
	const noHost = ramHeadroom(null, [{ memory_gib: 4, mean_used_mib: 1024 }]);
	check("capacity ram: host unreadable gives { why }", "why" in noHost && typeof noHost.why === "string" && noHost.why.length > 0, j(noHost));
	check("capacity ram: VM list unreadable gives { why }", "why" in ramHeadroom({ total_gib: 64, used_gib: 20 }, null));
	const ram = ramHeadroom({ total_gib: 64, used_gib: 20 }, [{ memory_gib: 8, mean_used_mib: 2048 }, { memory_gib: 16, mean_used_mib: 4096 }]);
	check("capacity ram: totals, configured, measured and headroom", !("why" in ram) && ram.total_gib === 64 && ram.configured_gib === 24 && ram.measured_gib === 6 && ram.headroom_gib === 44, j(ram));
	const part = ramHeadroom({ total_gib: 64, used_gib: 20 }, [{ memory_gib: 8, mean_used_mib: 2048 }, { memory_gib: 16, mean_used_mib: null }]);
	check("capacity ram: a VM with no reading makes measured null, not an understatement", !("why" in part) && part.measured_gib === null, j(part));

	// Watts
	check("capacity watts: all zero is no meter", j(wattsSlot([{ at: 1, value: 0 }, { at: 2, value: 0 }])) === j({ meter: null, why: "no meter: iLO reports 0 W" }));
	check("capacity watts: no points is no meter", wattsSlot([]).meter === null);
	check("capacity watts: real readings give their mean", wattsSlot([{ at: 1, value: 0 }, { at: 2, value: 200 }, { at: 3, value: 300 }]).meter === 250);

	// Assembly
	const T = { cur, prev: [] as Series };
	const base = { from: NOW - D, to: NOW, temps: { inlet: T, cpu1: T, cpu2: T, ctrl: T }, watts: [] as Series };
	const sr = { name: "sr-placeholder", uuid: "aaaaaaaa-0000-4000-8000-000000000001", size_bytes: 100 * GIB, used_bytes: 50 * GIB, allocated_bytes: 80 * GIB, used_samples: daily(2, 50, 1) };
	const noXo = buildCapacity({ ...base, xo: null, srs: [sr] }, NOW);
	check("capacity build: XO unreadable keeps temperatures and storage, with RAM and vCPU null and a reason",
		noXo.version === 1 && noXo.temperature.inlet.mean === 22 && "why" in noXo.ram && noXo.vcpu.ratio === null && noXo.vcpu.cpu_p95 === null && typeof noXo.vcpu.why === "string" && noXo.storage.length === 1 && noXo.storage[0].used_pct === 50, j(noXo));
	check("capacity build: first days after deploy, every SR says 'not enough history' with no negative or infinite figure",
		noXo.storage[0].forecast.note === "not enough history" && noXo.storage[0].forecast.days_to_full === null && noXo.storage[0].allocated_gib === 80 && noXo.storage[0].size_gib === 100);
	const withXo = buildCapacity({ ...base, srs: [], xo: { host_threads: 8, host_mem: { total_gib: 64, used_gib: 20 }, vms: [{ vcpus: 2, memory_gib: 8, mean_used_mib: 2048, cpu: t(50) }, { vcpus: 4, memory_gib: 16, mean_used_mib: 4096, cpu: t(25) }] } }, NOW);
	check("capacity build: vCPU ratio and p95 with XO readable", withXo.vcpu.host_threads === 8 && withXo.vcpu.vm_vcpus === 6 && withXo.vcpu.ratio === 0.75 && withXo.vcpu.cpu_p95 === 25 && !("why" in withXo.ram), j(withXo.vcpu));
	const zeroSize = buildCapacity({ ...base, xo: null, srs: [{ ...sr, size_bytes: 0 }] }, NOW);
	check("capacity build: an SR of size 0 gives null percentage, no NaN", zeroSize.storage[0].used_pct === null && !Number.isNaN(zeroSize.storage[0].used_pct) && zeroSize.storage[0].size_gib === 0, j(zeroSize.storage));
}
