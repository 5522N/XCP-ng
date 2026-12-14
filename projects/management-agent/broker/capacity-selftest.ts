// capacity-selftest.ts: the digest's capacity maths (capacity.ts, roadmap 2.8; pure inputs, no files, no clock) and, in
// capacityWireSelftest, the capacity route's body and the plans/log time windows (scratch store in os.tmpdir(), fake XO).
// Called from broker.ts --selftest through its check().
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCapacity, hostCpuP95, ramHeadroom, storageForecast, storageRunway, tempStats, thermalMargin, vmSlots, wattsSlot, type Series } from "./capacity.ts";
import { judgedDays, localDayStart, runs, scaleFloor, unusual } from "./anomaly.ts";
import { openMetrics } from "./metrics.ts";
import { capacityView, CapacityError, createCapacityCache, criticalLimits, metricsView } from "./metrics-wire.ts";
import { logInWindow, parseWindow, plansInWindow, WindowError } from "./history-window.ts";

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

/**
 * Digest Task 2: the capacity route's body (metrics-wire.ts capacityView) on a scratch store with fake XO readers, and the
 * time windows of /v1/plans and /v1/log (history-window.ts). Scratch files in os.tmpdir() only; the live store is never opened.
 */
export async function capacityWireSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const H = 3600e3, D = 86400e3, GIB = 1024 ** 3;
	const T = Date.UTC(2026, 11, 12, 9, 0, 0); // a bucket boundary
	let clock = T;
	const dir = mkdtempSync(join(tmpdir(), "vmh000-capacity-"));
	const store = openMetrics(join(dir, "c.db"), { now: () => clock });
	try {
		const A = "a0000000-0000-4000-8000-00000000000a", B = "b0000000-0000-4000-8000-00000000000b";
		const C = "c0000000-0000-4000-8000-00000000000c", S = "d0000000-0000-4000-8000-00000000000d"; // C halted, S a sandbox
		const SR = "e0000000-0000-4000-8000-00000000000e";
		const rows: { series: string; at: number; value: number }[] = [];
		for (let at = T - 48 * H; at <= T; at += 5 * 60e3) {
			const cur = at >= T - 24 * H;
			rows.push({ series: "hw.inlet", at, value: cur ? 22 : 20 });
			rows.push({ series: "hw.cpu1", at, value: 40 }, { series: "hw.cpu2", at, value: 41 });
			if (cur) rows.push({ series: "hw.ctrl.slot", at, value: 50 }, { series: "hw.ctrl", at, value: 99 }); // ctrl = the slot sensor, never ssacli
		}
		// Per-VM load every 60 s for the last 24 h: A 4 vCPUs at 50 %, B 2 vCPUs at 100 %: (200 + 200) / 8 threads = 50 %.
		// C (halted now) and S (a sandbox) carry stale or sandbox history that must not count.
		for (let at = T - 24 * H; at <= T; at += 60e3) {
			rows.push({ series: `vm.${A}.cpu`, at, value: 50 }, { series: `vm.${B}.cpu`, at: at + 7, value: 100 });
			rows.push({ series: `vm.${C}.cpu`, at, value: 100 }, { series: `vm.${S}.cpu`, at, value: 100 });
			rows.push({ series: `vm.${A}.mem_used_mib`, at, value: 1024 }, { series: `vm.${B}.mem_used_mib`, at, value: 2048 });
		}
		// The SR: hourly for 7 days, rising 1 GiB a day to 50 GiB now, on 100 GiB: about 50 days to full.
		for (let at = T - 7 * D; at <= T; at += H) rows.push({ series: `sr.${SR}.used`, at, value: (50 - (T - at) / D) * GIB });
		store.add(rows); store.rollup();

		let writes = 0, queries = 0;
		// The route may only read: every write method of this spy counts, and must stay at 0.
		const spy = { query: (q: any) => { queries++; return store.query(q); }, ok: () => store.ok(),
			add: () => { writes++; }, mark: () => { writes++; }, rollup: () => { writes++; }, prune: () => { writes++; }, close: () => { writes++; } };
		const vmList = [
			{ uuid: A, name: "guest-a", power_state: "Running", tags: [], vcpus: 4, memory_gib: 8 },
			{ uuid: B.toUpperCase(), name: "guest-b", power_state: "Running", tags: ["prod"], vcpus: 2, memory_gib: 4 },
			{ uuid: C, name: "guest-c", power_state: "Halted", tags: [], vcpus: 8, memory_gib: 32 },
			{ uuid: S, name: "sbx-x", power_state: "Running", tags: ["sandbox"], vcpus: 8, memory_gib: 16 },
		];
		const hostRec = { cpu: { threads: 8 }, memory_gib: { total: 64, used: 20 } };
		const srList = [{ name: "sr-local", uuid: SR, size_bytes: 100 * GIB, physical_used_bytes: 50 * GIB, allocated_bytes: 120 * GIB }];
		let xoDown = false, srDown = false;
		const deps = (extra: Record<string, unknown> = {}) => ({ metrics: spy, off: false, now: () => clock, cache: createCapacityCache(),
			vms: async () => { if (xoDown) throw new Error("XO down"); return vmList; },
			host: async () => { if (xoDown) throw new Error("XO down"); return hostRec; },
			srs: async () => { if (srDown) throw new Error("XO down"); return srList; }, ...extra });
		const q = (s = "") => new URLSearchParams(s);
		const j = (x: unknown) => JSON.stringify(x);

		const c: any = await capacityView(q(), deps());
		check("capacity route: default window is the last 24 h, version 1", c?.version === 1 && c.to === T && c.from === T - D, j({ from: c?.from, to: c?.to }));
		check("capacity route: temperatures for the window with the change against the window before (ctrl = the slot sensor)",
			c?.temperature?.inlet?.mean === 22 && c.temperature.inlet.change === 2 && c.temperature.ctrl.mean === 50 && c.temperature.ctrl.note === "no earlier data" && c.temperature.cpu2.max === 41, j(c?.temperature));
		check("capacity route: vCPU and RAM count RUNNING non-sandbox VMs only (halted and sandbox left out)",
			c?.vcpu?.vm_vcpus === 6 && c.vcpu.host_threads === 8 && c.vcpu.ratio === 0.75 && c.ram?.configured_gib === 12 && c.ram.measured_gib === 3 && c.ram.total_gib === 64, j({ vcpu: c?.vcpu, ram: c?.ram }));
		check("capacity route: host CPU p95 from vm.<uuid>.cpu x vCPUs over host threads (percent of host threads), source named",
			c?.vcpu?.cpu_p95 === 50 && typeof c.notes?.cpu_p95 === "string" && /vCPU/.test(c.notes.cpu_p95), j({ p95: c?.vcpu?.cpu_p95, notes: c?.notes }));
		const st = c?.storage?.[0];
		check("capacity route: storage from the SR list with a forecast from the hourly sr.<uuid>.used series (about 50 days)",
			st?.uuid === SR && st.size_gib === 100 && st.used_gib === 50 && st.used_pct === 50 && st.allocated_gib === 120 && Math.abs((st.forecast?.days_to_full ?? 0) - 50) <= 1, j(st));
		check("capacity route: no watts reading gives the no-meter slot", j(c?.watts) === j({ meter: null, why: "no meter: iLO reports 0 W" }), j(c?.watts));
		check("capacity route: reads metrics through query() only (no write call on the store)", writes === 0 && queries > 0, `${writes} writes, ${queries} queries`);
		// Task 6a: two days of history is too short a baseline: nothing unusual, and the notes say why (not "all normal").
		check("capacity route: with only two days of history nothing is unusual and notes.unusual says there is not enough history",
			Array.isArray(c?.unusual) && c.unusual.length === 0 && /not enough history/.test(c.notes?.unusual ?? ""), j({ u: c?.unusual, n: c?.notes?.unusual }));

		// The 60 s cache per window key: the same key inside 60 s reads nothing; after it, the store is read again.
		const d1 = deps(); queries = 0;
		await capacityView(q("from=2026-12-11T09:00:00Z&to=2026-12-12T09:00:00Z"), d1);
		const q1 = queries;
		clock = T + 30e3; await capacityView(q("from=2026-12-11T09:00:00Z&to=2026-12-12T09:00:00Z"), d1);
		const q2 = queries;
		clock = T + 61e3; await capacityView(q("from=2026-12-11T09:00:00Z&to=2026-12-12T09:00:00Z"), d1);
		check("capacity route: cached for 60 s per window", q1 > 0 && q2 === q1 && queries > q2, j({ q1, q2, q3: queries }));
		clock = T;

		xoDown = true;
		const nx: any = await capacityView(q(), deps());
		check("capacity route: XO unreadable gives RAM and vCPU with a reason; temperatures still answer",
			typeof nx?.ram?.why === "string" && typeof nx.vcpu?.why === "string" && nx.vcpu.cpu_p95 === null && nx.temperature?.inlet?.mean === 22, j({ ram: nx?.ram, vcpu: nx?.vcpu }));
		xoDown = false; srDown = true;
		const ns: any = await capacityView(q(), deps());
		check("capacity route: an unreadable SR list gives no storage rows and says why; the rest answers",
			Array.isArray(ns?.storage) && ns.storage.length === 0 && typeof ns.notes?.storage === "string" && ns.vcpu?.vm_vcpus === 6, j({ storage: ns?.storage, notes: ns?.notes }));
		srDown = false;

		let offStatus: unknown = null, offMsg = "";
		try { await capacityView(q(), deps({ off: true })); } catch (e: any) { offStatus = e instanceof CapacityError ? e.status : `other ${e}`; offMsg = e?.message; }
		check("capacity route: METRICS_OFF gives 503 'metrics off'", offStatus === 503 && offMsg === "metrics off", `${offStatus} ${offMsg}`);
		let badStatus: unknown = null;
		try { await capacityView(q("from=yesterday"), deps()); } catch (e: any) { badStatus = e instanceof CapacityError ? e.status : `other ${e}`; }
		check("capacity route: a from/to that is not strict ISO-8601 is 400", badStatus === 400, `${badStatus}`);
		const none: any = await capacityView(q(), deps({ metrics: null }));
		check("capacity route: no store answers 'metrics store unavailable' (not a crash)", none?.error === "metrics store unavailable", j(none));

		// ---- /v1/plans and /v1/log windows (history-window.ts) ----
		const iso = (ms: number) => new Date(ms).toISOString();
		const from = T - D, to = T;
		const plan = (id: string, created: number, extra: Record<string, unknown> = {}) => ({ id, status: "done", created: iso(created), ...extra });
		const ps = [
			plan("p-before", from - H),
			plan("p-in-1", from + H),
			plan("p-in-2", to - H),
			plan("p-after", to + H),
			plan("p-ran-in", from - 2 * H, { job: { started: iso(from - 2 * H), finished: iso(from + 10 * 60e3) } }), // finished inside
			plan("p-running", from - 3 * D, { status: "executing", job: { started: iso(from - 3 * D) } }),           // still running
		];
		const pw = plansInWindow(ps, from, to);
		const ids = pw.plans.map((p) => p.id).sort();
		check("plans window: keeps plans created, run or still running in the window; drops those before and after",
			j(ids) === j(["p-in-1", "p-in-2", "p-ran-in", "p-running"]) && pw.truncated_before === null, j(pw));
		const capd = plansInWindow(ps.filter((p) => p.id.startsWith("p-in")).concat([plan("p-in-3", from + 2 * H)]), from, to, 2);
		check("plans window: past the cap the newest are kept and truncated_before names the oldest kept",
			capd.plans.length === 2 && capd.plans[0].id === "p-in-2" && capd.truncated_before === iso(from + 2 * H), j(capd));

		// LOG.md times are LOCAL (logmdEntry): build the fixture with local dates, so this holds in any time zone.
		const L = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();
		const day = (ms: number) => { const x = new Date(ms); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
		const hm = (ms: number) => { const x = new Date(ms); return `${String(x.getHours()).padStart(2, "0")}:${String(x.getMinutes()).padStart(2, "0")}`; };
		const lf = L(2026, 12, 11, 9, 0), lt = L(2026, 12, 12, 9, 0);
		const times = [L(2026, 12, 11, 8, 0), L(2026, 12, 11, 9, 30), L(2026, 12, 12, 8, 59), L(2026, 12, 12, 9, 30)];
		const entries = times.map((t, i) => ({ day: day(t), text: `**${hm(t)} Entry ${i}** (who): text` }));
		const lw = logInWindow(entries, lf, lt);
		check("log window: keeps entries whose local day and time fall in the window", j(lw.entries.map((e) => e.text.slice(8, 15))) === j(["Entry 1", "Entry 2"]) && lw.truncated_before === null, j(lw));
		const early = logInWindow(entries, L(2026, 12, 10, 9, 0), lt);
		check("log window: a log that starts after `from` sets truncated_before to its first entry", early.truncated_before === iso(times[0]) && early.entries.length === 3, j(early.truncated_before));
		const lc = logInWindow(entries, L(2026, 12, 10, 9, 0), L(2026, 12, 13, 9, 0), 2);
		check("log window: past the cap the newest entries are kept and truncated_before names the oldest kept",
			lc.entries.length === 2 && lc.entries[0].text.includes("Entry 2") && lc.truncated_before === iso(times[2]), j(lc));

		check("window: no from and no to is no window (the routes answer as before)", parseWindow(q(), T, D) === null);
		const wOnlyFrom = parseWindow(q("from=2026-12-11T09:00:00Z"), T, D);
		check("window: from alone runs to now", wOnlyFrom?.from === Date.parse("2026-12-11T09:00:00Z") && wOnlyFrom.to === T, j(wOnlyFrom));
		let werr = "";
		try { parseWindow(q("to=12/12/2026"), T, D); } catch (e: any) { werr = e instanceof WindowError ? "WindowError" : String(e); }
		check("window: a time that is not strict ISO-8601 is refused", werr === "WindowError", werr);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

/** unusual() on the fixtures of capacityAmbitionsSelftest, recorded from the code as it stood before runs() existed. */
const EXPECTED_SNAP = "{\"three\":{\"list\":[{\"series\":\"hw.inlet\",\"label\":\"hw.inlet label\",\"z\":3.4,\"since\":1796983200000,\"direction\":\"up\",\"hours\":3}],\"scored\":1,\"hours\":24},\"four\":{\"list\":[],\"scored\":1,\"hours\":24},\"one\":{\"list\":[],\"scored\":1,\"hours\":24},\"apart\":{\"list\":[],\"scored\":1,\"hours\":24},\"gap\":{\"list\":[],\"scored\":1,\"hours\":24},\"down\":{\"list\":[{\"series\":\"hw.cpu1\",\"label\":\"hw.cpu1 label\",\"z\":-3.4,\"since\":1796958000000,\"direction\":\"down\",\"hours\":2}],\"scored\":1,\"hours\":24},\"flat\":{\"list\":[{\"series\":\"hw.cpu2\",\"label\":\"hw.cpu2 label\",\"z\":5,\"since\":1796965200000,\"direction\":\"up\",\"hours\":3}],\"scored\":1,\"hours\":24},\"tiny\":{\"list\":[],\"scored\":1,\"hours\":24},\"none\":{\"list\":[],\"scored\":0,\"hours\":24},\"short\":{\"list\":[],\"scored\":0,\"hours\":24},\"usual\":{\"list\":[],\"scored\":1,\"hours\":24},\"night\":{\"list\":[{\"series\":\"vm.x.cpu\",\"label\":\"vm.x.cpu label\",\"z\":13.5,\"since\":1796954400000,\"direction\":\"up\",\"hours\":3}],\"scored\":1,\"hours\":24},\"twice\":{\"list\":[{\"series\":\"hw.inlet\",\"label\":\"hw.inlet label\",\"z\":4,\"since\":1796983200000,\"direction\":\"up\",\"hours\":3}],\"scored\":1,\"hours\":24},\"edge\":{\"list\":[{\"series\":\"hw.inlet\",\"label\":\"x\",\"z\":3.4,\"since\":1796943600000,\"direction\":\"up\",\"hours\":2}],\"scored\":1,\"hours\":24},\"before\":{\"list\":[],\"scored\":1,\"hours\":24},\"longRun\":{\"list\":[{\"series\":\"hw.inlet\",\"label\":\"x\",\"z\":3.4,\"since\":1796929200000,\"direction\":\"up\",\"hours\":6}],\"scored\":1,\"hours\":24},\"rise\":{\"list\":[{\"series\":\"hw.inlet\",\"label\":\"x\",\"z\":6.7,\"since\":1796860800000,\"direction\":\"up\",\"hours\":48,\"since_clamped\":true}],\"scored\":1,\"hours\":24},\"noHour\":{\"list\":[],\"scored\":0,\"hours\":0},\"many\":{\"list\":[{\"series\":\"hw.s1\",\"label\":\"s1\",\"z\":6.7,\"since\":1796983200000,\"direction\":\"up\",\"hours\":3},{\"series\":\"hw.s3\",\"label\":\"s3\",\"z\":6.1,\"since\":1796983200000,\"direction\":\"up\",\"hours\":3},{\"series\":\"hw.s4\",\"label\":\"s4\",\"z\":5.4,\"since\":1796983200000,\"direction\":\"up\",\"hours\":3}],\"scored\":5,\"hours\":24}}";

/**
 * Digest Task 6a (spec "Ambitions" 1 and 2): what is unusual (anomaly.ts) and runway (capacity.ts), pure first, then through
 * capacityView on a scratch store with fake XO and fake critical limits. Scratch files in os.tmpdir() only.
 */
export async function capacityAmbitionsSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const H = 3600e3, D = 86400e3, GIB = 1024 ** 3;
	const j = (x: unknown) => JSON.stringify(x);
	const utcHour = (at: number) => new Date(at).getUTCHours();
	// Evaluation window: the 24 hours from E (hour-aligned); the baseline is the 30 days before E.
	const E = Date.UTC(2026, 11, 11, 0, 0, 0);
	// Hourly points: `days` baseline days before E from base(day, hour), then the 24 evaluated hours from cur(hour).
	const hourly = (base: (d: number, h: number) => number | null, cur: (h: number) => number | null, days = 30): Series => {
		const out: Series = [];
		for (let d = days; d >= 1; d--) for (let h = 0; h < 24; h++) { const v = base(d, h); if (v !== null) out.push({ at: E - d * D + h * H, value: v }); }
		for (let h = 0; h < 24; h++) { const v = cur(h); if (v !== null) out.push({ at: E + h * H, value: v }); }
		return out;
	};
	// Noisy but steady: 38, 40, 42 by day, so the median is 40 and the MAD is 2 (above the temperature floor of 1).
	const noisy = (d: number) => 40 + [-2, 0, 2][d % 3];
	const run = (name: string, cur: (h: number) => number | null, base: (d: number, h: number) => number | null = noisy, days = 30) =>
		unusual({ series: [{ name, label: name + " label", points: hourly(base, cur, days) }], from: E, to: E + 24 * H, hourOf: utcHour });

	// Ruling L: z = (x - median) / (1.4826 x MAD), the standard robust z. MAD 2 here, so the scale is 2.965 C.
	const three = run("hw.inlet", (h) => (h >= 10 && h <= 12 ? 50 : 40)); // +5 MAD for 3 hours: z 3.4
	const u3 = three.list[0];
	check("unusual: a steady series then +5 MAD for 3 hours is listed (z 3.4, up, since the first hour, 3 hours, label kept)",
		three.list.length === 1 && u3.series === "hw.inlet" && u3.label === "hw.inlet label" && u3.z === 3.4 && u3.direction === "up" && u3.since === E + 10 * H && u3.hours === 3, j(three));
	const four = run("hw.inlet", (h) => (h >= 10 && h <= 12 ? 48 : 40)); // +4 MAD: z 2.7
	check("unusual: +4 MAD for 3 hours is not listed (scaled z about 2.7, under 3)", four.list.length === 0 && four.scored === 1, j(four));
	const one = run("hw.inlet", (h) => (h === 10 ? 50 : 40));
	check("unusual: +5 MAD for 1 hour only is not listed", one.list.length === 0 && one.scored === 1, j(one));
	const apart = run("hw.inlet", (h) => (h === 10 || h === 12 ? 50 : 40));
	check("unusual: two departures with a normal hour between are not 2 consecutive hours", apart.list.length === 0, j(apart));
	const gap = run("hw.inlet", (h) => (h === 10 || h === 12 ? 50 : h === 11 ? null : 40));
	check("unusual: consecutive means adjacent hours, not adjacent points (a missing hour breaks the run)", gap.list.length === 0, j(gap));
	const down = run("hw.cpu1", (h) => (h === 3 || h === 4 ? 30 : 40));
	check("unusual: a drop of 5 MAD for exactly 2 hours is listed as down with a negative z", down.list.length === 1 && down.list[0].direction === "down" && down.list[0].z === -3.4 && down.list[0].hours === 2, j(down));
	const flat = run("hw.cpu2", (h) => (h >= 5 && h <= 7 ? 45 : 40), () => 40);
	const fz = flat.list[0]?.z;
	check("unusual: MAD 0 never divides by zero (a finite z from the scale floor, listed)", flat.list.length === 1 && Number.isFinite(fz) && fz === 5 && !j(flat).includes("null"), j(flat));
	const tiny = run("hw.cpu2", (h) => (h >= 5 && h <= 7 ? 40.5 : 40), () => 40);
	check("unusual: with MAD 0 a departure below the floor's threshold is not listed", tiny.list.length === 0, j(tiny));
	const none = unusual({ series: [{ name: "hw.inlet", label: "x", points: hourly(() => null, () => 48) }], from: E, to: E + 24 * H, hourOf: utcHour });
	check("unusual: no history gives an empty list and nothing scored", none.list.length === 0 && none.scored === 0, j(none));
	const short = run("hw.inlet", (h) => (h >= 10 && h <= 12 ? 48 : 40), noisy, 5);
	check("unusual: fewer than 7 same-hour baseline days is not scored", short.list.length === 0 && short.scored === 0, j(short));
	// Same hour of day: a day/night pattern (20 at night, 60 by day) is normal at its own hour; 60 at 03:00 is not.
	const dayNight = (_d: number, h: number) => (h >= 8 && h < 20 ? 60 : 20) + [-2, 0, 2][_d % 3];
	const usual = run("vm.x.cpu", (h) => (h >= 8 && h < 20 ? 60 : 20), dayNight);
	const night = run("vm.x.cpu", (h) => (h >= 2 && h <= 4 ? 60 : h >= 8 && h < 20 ? 60 : 20), dayNight);
	check("unusual: each hour is judged against the same hour of day (day load by day is normal; the same load at night is not)",
		usual.list.length === 0 && night.list.length === 1 && night.list[0].since === E + 2 * H, j({ usual, night }));
	const twice = run("hw.inlet", (h) => (h === 2 || h === 3 ? 50 : h >= 10 && h <= 12 ? 52 : 40));
	check("unusual: one entry per series, its strongest run", twice.list.length === 1 && twice.list[0].z === 4 && twice.list[0].since === E + 10 * H, j(twice));
	// Across the window start: a departure in the last hour before the window and the first hour of it is one 2-hour run
	// (yesterday's digest saw one hour, today's sees one); since names its real start. A run wholly before the window is not
	// listed (the earlier digest had it). Points before E come from the baseline function at day 1, so override them here.
	const across = (pre: number[], cur: (h: number) => number) => {
		const pts = hourly(noisy, cur).map((p) => ({ at: p.at, value: pre.includes(p.at) ? 50 : p.value }));
		return unusual({ series: [{ name: "hw.inlet", label: "x", points: pts }], from: E, to: E + 24 * H, hourOf: utcHour });
	};
	const edge = across([E - H], (h) => (h === 0 ? 50 : 40));
	const before = across([E - 3 * H, E - 2 * H], () => 40);
	const longRun = across([E - 5 * H, E - 4 * H, E - 3 * H, E - 2 * H, E - H], (h) => (h === 0 ? 50 : 40));
	check("unusual: a 2-hour departure across the window start is listed with its real start; a run wholly before the window is not",
		edge.list.length === 1 && edge.list[0].since === E - H && edge.list[0].hours === 2 && before.list.length === 0
		&& longRun.list.length === 1 && longRun.list[0].since === E - 5 * H && longRun.list[0].hours === 6, j({ edge, before, longRun }));
	// Review Important 1: a rise that began 3 days before the window reaches the scan's first hour (24 h before the window):
	// since is the earliest hour seen, flagged since_clamped (hours then means "at least"); a run that starts inside the
	// look-back carries no flag.
	const rise = unusual({ series: [{ name: "hw.inlet", label: "x", points: hourly((d) => (d <= 3 ? 60 : noisy(d)), () => 60) }], from: E, to: E + 24 * H, hourOf: utcHour });
	check("unusual: a departure older than the look-back is flagged since_clamped (since = the scan's first hour, hours at least 48)",
		rise.list.length === 1 && rise.list[0].since === E - 24 * H && rise.list[0].since_clamped === true && rise.list[0].hours === 48
		&& edge.list[0]?.since_clamped === undefined && longRun.list[0]?.since_clamped === undefined, j({ rise, edge: edge.list, longRun: longRun.list }));
	const noHour = unusual({ series: [{ name: "hw.inlet", label: "x", points: hourly(noisy, () => 48) }], from: E + 10 * 60e3, to: E + 50 * 60e3, hourOf: utcHour });
	check("unusual: a window with no complete hour judges nothing and says so (hours 0)", noHour.list.length === 0 && noHour.hours === 0, j(noHour));
	// z = 2k / 2.965: k 6..10 give 4.0, 6.7, 4.7, 6.1, 5.4.
	const many = unusual({ from: E, to: E + 24 * H, hourOf: utcHour, series: [6, 10, 7, 9, 8].map((k, i) => ({ name: `hw.s${i}`, label: `s${i}`, points: hourly(noisy, (h) => (h >= 10 && h <= 12 ? 40 + 2 * k : 40)) })) });
	check("unusual: the top 3 by |z|, strongest first", j(many.list.map((u) => u.z)) === j([6.7, 6.1, 5.4]) && many.scored === 5, j(many.list));
	// Explain task 1: unusual() is rebuilt on runs(); its outputs on every fixture above are pinned (recorded from the code before
	// the refactor), so any change in behaviour shows here.
	const snap = j({ three, four, one, apart, gap, down, flat, tiny, none, short, usual, night, twice, edge, before, longRun, rise, noHour, many });
	check("unusual: outputs on every fixture are unchanged by the runs() refactor (recorded before it)", snap === EXPECTED_SNAP, snap);
	// Explain task 1: runs() lists EVERY run overlapping the window, per series, in time order; until = the end of its last hour.
	const rr = (name: string, cur: (h: number) => number | null, base = noisy, days = 30) =>
		runs({ series: [{ name, label: name + " label", points: hourly(base, cur, days) }], from: E, to: E + 24 * H, hourOf: utcHour });
	const two = rr("hw.inlet", (h) => (h === 2 || h === 3 ? 50 : h >= 10 && h <= 12 ? 52 : 40));
	check("runs: two separate departures in one series are both returned, in time order, each with until > since",
		two.runs.length === 2 && two.runs[0].since === E + 2 * H && two.runs[0].until === E + 4 * H && two.runs[0].hours === 2 && two.runs[0].z === 3.4
		&& two.runs[1].since === E + 10 * H && two.runs[1].until === E + 13 * H && two.runs[1].hours === 3 && two.runs[1].z === 4
		&& two.runs.every((r) => r.until > r.since && r.series === "hw.inlet" && r.label === "hw.inlet label" && r.direction === "up")
		&& two.scored.length === 1 && two.scored[0] === "hw.inlet" && two.hours === 24, j(two));
	const rShort = rr("hw.inlet", (h) => (h >= 10 && h <= 12 ? 48 : 40), noisy, 5);
	check("runs: a series with fewer than 7 same-hour days is absent from scored (and has no runs)", rShort.scored.length === 0 && rShort.runs.length === 0, j(rShort));
	const rDown = rr("hw.cpu1", (h) => (h === 3 || h === 4 ? 30 : 40));
	const rEdge = runs({ series: [{ name: "hw.inlet", label: "x", points: hourly(noisy, (h) => (h === 0 ? 50 : 40)).map((p) => ({ at: p.at, value: p.at === E - H ? 50 : p.value })) }], from: E, to: E + 24 * H, hourOf: utcHour });
	const rClamp = runs({ series: [{ name: "hw.inlet", label: "x", points: hourly((d) => (d <= 3 ? 60 : noisy(d)), () => 60) }], from: E, to: E + 24 * H, hourOf: utcHour });
	check("runs: direction and since_clamped carry over; a run straddling the window start has its real since; until is the end of its last hour",
		rDown.runs.length === 1 && rDown.runs[0].direction === "down" && rDown.runs[0].z === -3.4 && rDown.runs[0].until === E + 5 * H
		&& rEdge.runs.length === 1 && rEdge.runs[0].since === E - H && rEdge.runs[0].until === E + H
		&& rClamp.runs.length === 1 && rClamp.runs[0].since_clamped === true && rClamp.runs[0].until === E + 24 * H, j({ rDown, rEdge, rClamp }));
	const rNone = runs({ series: [{ name: "hw.inlet", label: "x", points: hourly(noisy, () => 48) }], from: E + 10 * 60e3, to: E + 50 * 60e3, hourOf: utcHour });
	check("runs: a window with no complete hour judges nothing (hours 0, no runs, nothing scored)", rNone.hours === 0 && rNone.runs.length === 0 && rNone.scored.length === 0, j(rNone));

	// Ruling L noise bound: a pure-noise series (Gaussian AR(1) hourly noise, sigma far above the floor so the floor never
	// helps) over 24 h is listed in at most 10 % of runs. Fixed seed (a small LCG), so the result is deterministic.
	// mulberry32 (32-bit integer arithmetic through Math.imul and >>> 0: no float overflow, full period); review Minor 1.
	let seed = 12345;
	const rnd = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
	const gauss = () => { let u0 = 0; while (!u0) u0 = rnd(); return Math.sqrt(-2 * Math.log(u0)) * Math.cos(2 * Math.PI * rnd()); };
	const noiseRate = (phi: number, runs: number) => {
		let hit = 0;
		for (let i = 0; i < runs; i++) {
			const pts: Series = []; let x = 0;
			for (let at = E - 31 * D - 24 * H; at < E + 24 * H; at += H) { x = phi * x + Math.sqrt(1 - phi * phi) * gauss(); pts.push({ at, value: 100000 + 1000 * x }); }
			hit += unusual({ series: [{ name: "vm.x.mem_used_mib", label: "x", points: pts }], from: E, to: E + 24 * H, hourOf: utcHour }).list.length;
		}
		return hit / runs;
	};
	const rates = [0, 0.5, 0.8, 0.95].map((phi) => noiseRate(phi, 200));
	check("unusual: pure noise over 24 h is listed in at most 10 % of seeded runs (autocorrelation 0, 0.5, 0.8, 0.95)", rates.every((r) => r <= 0.1), j(rates));
	check("unusual: scale floors are positive for every series kind (temperature, CPU, memory, bytes per second)",
		["hw.inlet", "vm.x.cpu", "vm.x.mem_used_mib", "vm.x.disk_read_bps", "vm.x.net_tx_bps"].every((n) => scaleFloor(n) > 0));

	// ---- Runway (capacity.ts) ----
	const TO = Date.UTC(2026, 11, 12, 12, 0, 0); // midday: the date below holds in any time zone within 11 hours of UTC
	const fc = (days: number | null, note?: any) => ({ growth_per_day: days === null ? null : GIB, days_to_full: days, ...(note ? { note } : {}) });
	const row = (uuid: string, f: any) => ({ name: "sr-" + uuid.slice(0, 2), uuid, size_gib: 100, used_gib: 50, used_pct: 50, allocated_gib: null, forecast: f });
	const rw = storageRunway([row("aa000000-0000-4000-8000-000000000001", fc(50)), row("bb000000-0000-4000-8000-000000000002", fc(null, "not enough history"))], TO);
	check("runway storage: full_on is the forecast's days from the window's end as a local date; no forecast gives null and why",
		rw.length === 2 && rw[0].full_on === "2027-01-31" && rw[0].uuid.startsWith("aa") && rw[1].full_on === null && rw[1].why === "not enough history", j(rw));
	const ram = { total_gib: 64, configured_gib: 28, measured_gib: null, headroom_gib: 44 };
	const vc = (threads: number, vm_vcpus: number) => ({ host_threads: threads, vm_vcpus, ratio: vm_vcpus / threads, cpu_p95: 10 });
	const rb = vmSlots(ram, vc(8, 6), [{ vcpus: 2, memory_gib: 4 }, { vcpus: 2, memory_gib: 8 }, { vcpus: 2, memory_gib: 16 }]);
	check("runway vm_slots: median running VM size, RAM-bound (44 GiB / 8 GiB = 5; vCPU (32 - 6) / 2 = 13)", rb.n === 5 && rb.size_gib === 8 && rb.vcpus === 2 && rb.bound === "ram", j(rb));
	const vb = vmSlots(ram, vc(4, 14), [{ vcpus: 4, memory_gib: 4 }, { vcpus: 4, memory_gib: 8 }, { vcpus: 6, memory_gib: 16 }]);
	check("runway vm_slots: vCPU-bound under the 4:1 cap ((16 - 14) / 4 = 0)", vb.n === 0 && vb.bound === "vcpu", j(vb));
	const over = vmSlots(ram, vc(4, 20), [{ vcpus: 4, memory_gib: 4 }]);
	check("runway vm_slots: already past the 4:1 cap is 0, never negative", over.n === 0 && over.bound === "vcpu", j(over));
	const even = vmSlots(ram, vc(8, 6), [{ vcpus: 2, memory_gib: 4 }, { vcpus: 4, memory_gib: 8 }]);
	check("runway vm_slots: the median of an even count is the mean of the middle two (6 GiB, 3 vCPUs: 44 / 6 = 7)", even.size_gib === 6 && even.vcpus === 3 && even.n === 7, j(even));
	const nox = vmSlots({ why: "VM list unreadable (XO not answering)" }, { host_threads: null, vm_vcpus: null, ratio: null, cpu_p95: null, why: "XO unreadable" }, null);
	check("runway vm_slots: XO unreadable gives n null with a reason", nox.n === null && typeof nox.why === "string", j(nox));
	// Review Minor 3: running sandboxes' vCPUs are already committed on the host (as their RAM is in the headroom).
	const sbx = vmSlots(ram, vc(8, 6), [{ vcpus: 2, memory_gib: 4 }, { vcpus: 2, memory_gib: 8 }, { vcpus: 2, memory_gib: 16 }], 20);
	check("runway vm_slots: running sandboxes' vCPUs count as committed ((32 - 6 - 20) / 2 = 3, now vCPU-bound)", sbx.n === 3 && sbx.bound === "vcpu", j(sbx));
	const novm = vmSlots(ram, vc(8, 0), []);
	check("runway vm_slots: no running VMs gives n null with a reason (no size to count in)", novm.n === null && typeof novm.why === "string", j(novm));

	const lim = { "hw.inlet": 42, "hw.cpu1": 70 };
	const tm = thermalMargin({ "hw.inlet": [20, 21, 22], "hw.cpu1": [50, 55, 60], "hw.ctrl": [95, 99] }, { "hw.inlet": [20], "hw.cpu1": [50, 55] }, lim);
	check("runway thermal: the smallest margin of any sensor's p95 to its critical limit, with the change against the previous 4 weeks (sensor without a limit skipped)",
		tm.sensor === "hw.cpu1" && tm.margin_c === 10 && tm.p95_c === 60 && tm.critical_c === 70 && tm.change_4w === -5, j(tm));
	const tmNoPrev = thermalMargin({ "hw.cpu1": [60] }, {}, lim);
	check("runway thermal: no earlier data gives change_4w null with the note", tmNoPrev.margin_c === 10 && tmNoPrev.change_4w === null && tmNoPrev.note === "no earlier data", j(tmNoPrev));
	const tmNull = thermalMargin({ "hw.cpu1": [60] }, {}, null), tmEmpty = thermalMargin({ "hw.cpu1": [60] }, {}, {});
	check("runway thermal: no critical limits gives margin null with why", tmNull.margin_c === null && tmNull.sensor === null && typeof tmNull.why === "string" && tmEmpty.margin_c === null && typeof tmEmpty.why === "string", j({ tmNull, tmEmpty }));
	const tmNoData = thermalMargin({}, {}, lim);
	check("runway thermal: limits but no readings in the window gives margin null with why", tmNoData.margin_c === null && typeof tmNoData.why === "string", j(tmNoData));

	// Critical limits from the hardware monitor's status (iLO UpperThresholdCritical): only sensors with a series and a limit.
	const status = { readings: { sensors: [
		{ name: "01-Inlet Ambient", c: 20, critical: 42 }, { name: "02-CPU 1", c: 40, critical: 70 }, { name: "03-CPU 2", c: 40, critical: null },
		{ name: "12-PCI 3", c: 50, critical: 100 }, { name: "13-PCI 3 Zone", c: 45, critical: 65 }, { name: "14-PCI 13", c: 45, critical: 90 }], ctrl: { slot: 3 } }, baseline: {} };
	const cl = criticalLimits(status);
	check("critical limits: inlet, CPU 1 and the controller's slot sensor; no limit, no series (CPU 2, ssacli, PCI zones) skipped",
		j(cl) === j({ "hw.inlet": 42, "hw.cpu1": 70, "hw.ctrl.slot": 100 }), j(cl));
	const clBase = criticalLimits({ readings: { sensors: [{ name: "12-PCI 3", c: 50, critical: 100 }], ctrl: null }, baseline: { ctrlSlot: 3 } });
	check("critical limits: the slot from the monitor's baseline when this reading has no dom0 part", j(clBase) === j({ "hw.ctrl.slot": 100 }), j(clBase));
	check("critical limits: no monitor, or no reading yet, is null", criticalLimits(undefined) === null && criticalLimits({ running: false }) === null && criticalLimits({ readings: null }) === null);

	// ---- Through capacityView on a scratch store (hourly tier, labels from the broker's VM names, sandbox left out) ----
	const T = Date.UTC(2026, 11, 12, 9, 30, 0); // not on the hour: the open hour (09:00-09:30) is not judged
	const hEnd = Math.floor(T / H) * H, hStart = Math.ceil((T - D) / H) * H;
	let clock = T;
	const dir = mkdtempSync(join(tmpdir(), "vmh000-ambitions-"));
	const store = openMetrics(join(dir, "a.db"), { now: () => clock });
	try {
		const A = "a0000000-0000-4000-8000-00000000000a", B = "b0000000-0000-4000-8000-00000000000b", S = "d0000000-0000-4000-8000-00000000000d";
		const SR = "e0000000-0000-4000-8000-00000000000e";
		const inj = [hEnd - 4 * H, hEnd - 3 * H, hEnd - 2 * H]; // three hours before the open one
		const rows: { series: string; at: number; value: number }[] = [];
		// One sample a minute into every hour for 31 days: the hourly tier then holds exactly that value per hour.
		for (let h = hStart - 31 * D; h < hEnd; h += H) {
			const d = Math.floor((h - (hStart - 31 * D)) / D), k = inj.indexOf(h);
			const base = 40 + [-2, 0, 2][d % 3];
			rows.push({ series: "hw.inlet", at: h + 60e3, value: k >= 0 ? 50 : base });             // +5 MAD for 3 h: z 3.4
			rows.push({ series: `vm.${A}.cpu`, at: h + 60e3, value: k >= 1 ? 54 : 30 + [-2, 0, 2][d % 3] * 2 }); // MAD 4: +6 MAD for 2 h: z 4.0
			rows.push({ series: `vm.${S}.cpu`, at: h + 60e3, value: k >= 0 ? 100 : 1 });             // a sandbox: never listed
		}
		// The open hour holds a wild value that must not be judged (a partial hour).
		rows.push({ series: "hw.inlet", at: hEnd + 60e3, value: 90 });
		for (let at = T - 7 * D; at <= T; at += H) rows.push({ series: `sr.${SR}.used`, at, value: (50 - (T - at) / D) * GIB });
		store.add(rows); store.rollup();

		const seen: { maxPoints?: number; steps: string[] }[] = [];
		let writes = 0;
		const spy = { query: (q: any) => { const r = store.query(q); seen.push({ maxPoints: q.maxPoints, steps: r.series.filter((s) => s.points.length).map((s) => s.step) }); return r; }, ok: () => store.ok(),
			add: () => { writes++; }, mark: () => { writes++; }, rollup: () => { writes++; }, prune: () => { writes++; }, close: () => { writes++; } };
		const vmList = [
			{ uuid: A, name: "guest-a", power_state: "Running", tags: [], vcpus: 4, memory_gib: 8 },
			{ uuid: B, name: "guest-b", power_state: "Running", tags: [], vcpus: 2, memory_gib: 4 },
			{ uuid: S, name: "sbx-x", power_state: "Running", tags: ["sandbox"], vcpus: 8, memory_gib: 16 },
		];
		let xoDown = false;
		const deps = (extra: Record<string, unknown> = {}) => ({ metrics: spy, off: false, now: () => clock, cache: createCapacityCache(),
			vms: async () => { if (xoDown) throw new Error("XO down"); return vmList; },
			host: async () => { if (xoDown) throw new Error("XO down"); return { cpu: { threads: 8 }, memory_gib: { total: 64, used: 20 } }; },
			srs: async () => [{ name: "sr-local", uuid: SR, size_bytes: 100 * GIB, physical_used_bytes: 50 * GIB, allocated_bytes: null }],
			limits: () => ({ "hw.inlet": 60 }), ...extra });

		const c: any = await capacityView(new URLSearchParams(), deps());
		const u = c?.unusual ?? [];
		check("capacity route unusual: VM series labelled by the broker's VM name, strongest first, the sandbox left out, the open hour not judged",
			u.length === 2 && u[0].series === `vm.${A}.cpu` && u[0].label === "guest-a CPU" && u[0].z === 4 && u[0].since === hEnd - 3 * H && u[0].hours === 2
			&& u[1].series === "hw.inlet" && u[1].z === 3.4 && u[1].since === hEnd - 4 * H && u[1].hours === 3 && !j(u).includes(S), j(u));
		// C1: the digest's departure and the chart's band are the same run (same since): the capacity view and the metrics route
		// both judge per local day, so the digest's "explained" line finds the key the chart offered.
		const band: any = await metricsView(new URLSearchParams(`series=hw.inlet&from=${encodeURIComponent(new Date(T - 6 * H).toISOString())}&to=${encodeURIComponent(new Date(T).toISOString())}&unusual=1`),
			{ metrics: store, off: false, vmNames: async () => new Map(), now: () => clock });
		const dIn = u.find((x: any) => x.series === "hw.inlet"), bIn = band?.unusual?.runs?.find((x: any) => x.series === "hw.inlet");
		check("capacity route unusual (C1): the digest's departure has the same since as the metrics route's band",
			!!dIn && !!bIn && dIn.since === bIn.since && dIn.direction === bIn.direction, j({ dIn, bIn }));
		const hourly1 = seen.filter((s) => s.maxPoints !== undefined && s.maxPoints < 1000 && s.steps.length);
		check("capacity route unusual: the baseline is read from the hourly tier (every such read answered at step 1h)",
			hourly1.length > 0 && hourly1.every((s) => s.steps.every((x) => x === "1h")), j(seen));
		check("capacity route unusual: still read-only (no write call on the store)", writes === 0, `${writes}`);
		const rwy = c?.runway;
		// RAM 44 / 6 = 7; vCPU (32 - 6 - 8 of the running sandbox) / 3 = 6: vCPU-bound.
		check("capacity route runway: storage full_on from the forecast (about 50 days), vm_slots from the running non-sandbox median with the running sandbox's vCPUs committed (6, vCPU-bound)",
			rwy?.storage?.[0]?.uuid === SR && /^\d{4}-\d{2}-\d{2}$/.test(rwy.storage[0].full_on ?? "") && rwy.vm_slots?.n === 6 && rwy.vm_slots.bound === "vcpu" && rwy.vm_slots.size_gib === 6, j(rwy));
		// Thermal margin: hw.inlet against 60 C. Window p95 (23 judged hours incl. 3 at 50) = 50 -> 10; previous 4 weeks p95 = 42 -> 18.
		check("capacity route runway: thermal margin from hourly p95 against the monitor's limit, with the 4-week change",
			rwy?.thermal_margin?.sensor === "hw.inlet" && rwy.thermal_margin.margin_c === 10 && rwy.thermal_margin.change_4w === -8, j(rwy?.thermal_margin));
		const nl: any = await capacityView(new URLSearchParams(), deps({ limits: undefined }));
		check("capacity route runway: no critical limits from the monitor gives thermal margin null with why", nl?.runway?.thermal_margin?.margin_c === null && typeof nl.runway.thermal_margin.why === "string", j(nl?.runway?.thermal_margin));
		xoDown = true;
		const nx: any = await capacityView(new URLSearchParams(), deps());
		check("capacity route unusual: XO unreadable still scans the hardware series (VM series need the broker's names)",
			nx?.unusual?.length === 1 && nx.unusual[0].series === "hw.inlet" && nx.runway?.vm_slots?.n === null && typeof nx.runway.vm_slots.why === "string", j({ u: nx?.unusual, s: nx?.runway?.vm_slots }));
		xoDown = false;
		// Cost: the scan is a bounded number of hourly reads; time the whole answer (nothing cached) on this store.
		const t0 = performance.now();
		await capacityView(new URLSearchParams(), deps());
		const ms = performance.now() - t0;
		// Generous on purpose (review Minor 6): a loaded Mac must not fail it; it catches only a runaway scan (~100 ms measured).
		check("capacity route unusual: the whole answer with the scan stays under 5 s on this store", ms < 5000, `${Math.round(ms)} ms`);

		// Explain task 1: GET /v1/metrics?unusual=1 serves every run of the judged series with the metrics. A scratch store of its own
		// (hw.inlet with one 3-hour departure, a fan with the same shape, which is not judged).
		const dir2 = mkdtempSync(join(tmpdir(), "vmh000-explain-runs-"));
		const store2 = openMetrics(join(dir2, "r.db"), { now: () => clock });
		try {
			const rows2: { series: string; at: number; value: number }[] = [];
			for (let h = hStart - 31 * D; h < hEnd; h += H) {
				const d = Math.floor((h - (hStart - 31 * D)) / D), k = inj.indexOf(h);
				const base = 40 + [-2, 0, 2][d % 3];
				rows2.push({ series: "hw.inlet", at: h + 60e3, value: k >= 0 ? 50 : base });
				rows2.push({ series: "hw.fan.1", at: h + 60e3, value: k >= 0 ? 50 : base });
			}
			store2.add(rows2); store2.rollup();
			const mv = (qs: string, o: Record<string, unknown> = {}) => metricsView(new URLSearchParams(qs), { metrics: store2, off: false, vmNames: async () => new Map(), now: () => clock, ...o });
			const win = `from=${encodeURIComponent(new Date(hStart).toISOString())}&to=${encodeURIComponent(new Date(T).toISOString())}`;
			const plain: any = await mv(`series=hw.inlet,hw.fan.1&${win}`);
			const withU: any = await mv(`series=hw.inlet,hw.fan.1&${win}&unusual=1`);
			const un = withU?.unusual;
			check("metrics route unusual=1: the answer carries unusual {runs, scored, judged}; the fan is not judged and has no runs",
				un && Array.isArray(un.runs) && un.runs.length === 1 && un.runs[0].series === "hw.inlet" && un.runs[0].since === hEnd - 4 * H && un.runs[0].until === hEnd - H
				&& un.runs[0].hours === 3 && un.runs[0].z === 3.4 && j(un.scored) === j(["hw.inlet"]) && j(un.judged) === j(["hw.inlet"]) && un.to === hEnd && un.from === localDayStart(hStart)
				&& un.hours === (hEnd - localDayStart(hStart)) / H, j(un));
			const { unusual: _drop, ...rest } = withU;
			check("metrics route: without unusual=1 the body is unchanged byte for byte, and unusual=1 only adds its key",
				!("unusual" in plain) && j(rest) === j(plain), j(Object.keys(plain)));
			const fanOnly: any = await mv(`series=hw.fan.1&${win}&unusual=1`);
			check("metrics route unusual=1: a request with no judged series answers empty runs, scored and judged",
				j({ r: fanOnly.unusual?.runs, s: fanOnly.unusual?.scored, j: fanOnly.unusual?.judged }) === j({ r: [], s: [], j: [] }), j(fanOnly.unusual));
			// Fix round 1: a 30-day window is judged whole (not capped at 7 days); a 40-day request is clipped to 31 days and says so.
			const dir3 = mkdtempSync(join(tmpdir(), "vmh000-explain-runs30-"));
			const store3 = openMetrics(join(dir3, "r.db"), { now: () => clock });
			try {
				const start3 = hEnd - 80 * 24 * H, dep = hEnd - 20 * 24 * H; // 80 days of hours; a 3-hour departure 20 days back
				const rows3: { series: string; at: number; value: number }[] = [];
				for (let h = start3; h < hEnd; h += H) rows3.push({ series: "hw.inlet", at: h + 60e3, value: (h >= dep && h < dep + 3 * H) || h >= hEnd - 3 * H ? 50 : 40 + [-2, 0, 2][Math.floor((h - start3) / D) % 3] });
				store3.add(rows3); store3.rollup();
				const mv3 = (qs: string) => metricsView(new URLSearchParams(qs), { metrics: store3, off: false, vmNames: async () => new Map(), now: () => clock });
				const iso3 = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
				// Final fix wave C1: the route judges the LOCAL DAYS the request overlaps (the newest 31 at most), each against the 30
				// days before its own look-back; from/to/hours describe the days judged.
				const daysH = (a: number, b: number) => judgedDays(a, b, clock).reduce((n, [x, y]) => n + (Math.floor(y / H) - Math.ceil(x / H)), 0);
				const w30: any = await mv3(`series=hw.inlet&from=${iso3(hEnd - 30 * D)}&to=${iso3(T)}&unusual=1`);
				check("metrics route unusual=1: from = 30 days back returns the run 20 days back, judged from the start of its local day",
					w30.unusual?.runs?.length === 2 && w30.unusual.runs[0].since === dep && w30.unusual.runs[0].until === dep + 3 * H && w30.unusual.from === localDayStart(hEnd - 30 * D) && w30.unusual.to === hEnd
					&& w30.unusual.hours === daysH(hEnd - 30 * D, T), j(w30.unusual));
				const w40: any = await mv3(`series=hw.inlet&from=${iso3(hEnd - 40 * D)}&to=${iso3(T)}&unusual=1`);
				const days40 = judgedDays(hEnd - 40 * D, T, clock);
				check("metrics route unusual=1: from = 40 days back judges only the newest 31 local days, and from/to/hours say so",
					days40.length === 31 && w40.unusual?.from === days40[0][0] && w40.unusual.to === hEnd && w40.unusual.hours === daysH(hEnd - 40 * D, T) && w40.unusual.runs.length === 2, j(w40.unusual));
				// Fix round 2: a 12-day window is read in chunks; the chunk nearest now must not fall in the store's raw tier (a start within
				// 48 h of now), or its hours (here the run in the last 3 hours) are silently lost.
				const w12: any = await mv3(`series=hw.inlet&from=${iso3(hEnd - 12 * D)}&to=${iso3(T)}&unusual=1`);
				const last12 = w12.unusual?.runs?.[w12.unusual.runs.length - 1];
				check("metrics route unusual=1: a 12-day window returns the run in its last hours (no chunk starts within 48 h of now)",
					w12.unusual?.runs?.length === 1 && last12?.since === hEnd - 3 * H && last12.until === hEnd && w12.unusual.hours === daysH(hEnd - 12 * D, T), j(w12.unusual));
				// C1: the same data from a 6 h, a 48 h and a 30-day view gives the same run with the same since and until (each day is
				// judged the same way whichever view asks for it).
				const view = async (span: number) => (await mv3(`series=hw.inlet&from=${iso3(T - span)}&to=${iso3(T)}&unusual=1`)).unusual?.runs?.find((r: any) => r.until === hEnd);
				const [r6, r48, r30] = [await view(6 * H), await view(48 * H), await view(30 * D)];
				check("metrics route unusual=1 (C1): a 6 h, a 48 h and a 30 d view give the same run with the same since and until",
					!!r6 && j(r6) === j(r48) && j(r6) === j(r30) && r6.since === hEnd - 3 * H, j({ r6, r48, r30 }));
			} finally { store3.close(); rmSync(dir3, { recursive: true, force: true }); }
			// C1: 12 days of history and a 4-hour spike at the end: the 30-day view finds it (the old fixed 30-day scan judged today
			// against readings 31-61 days old and saw no baseline at all).
			const dir4 = mkdtempSync(join(tmpdir(), "vmh000-explain-young-"));
			const store4 = openMetrics(join(dir4, "r.db"), { now: () => clock });
			try {
				const start4 = hEnd - 12 * D;
				const rows4: { series: string; at: number; value: number }[] = [];
				for (let h = start4; h < hEnd; h += H) rows4.push({ series: "hw.inlet", at: h + 60e3, value: h >= hEnd - 4 * H ? 55 : 40 + [-2, 0, 2][Math.floor((h - start4) / D) % 3] });
				store4.add(rows4); store4.rollup();
				const v4 = (span: number) => metricsView(new URLSearchParams(`series=hw.inlet&from=${encodeURIComponent(new Date(T - span).toISOString())}&to=${encodeURIComponent(new Date(T).toISOString())}&unusual=1`),
					{ metrics: store4, off: false, vmNames: async () => new Map(), now: () => clock });
				const y30: any = await v4(30 * D), y6: any = await v4(6 * H);
				const spike = (u: any) => (u?.unusual?.runs ?? []).filter((r: any) => r.since === hEnd - 4 * H && r.until === hEnd && r.direction === "up");
				check("metrics route unusual=1 (C1): 12 days of history and a 4 h spike: the 30 d view finds the spike, as the 6 h view does",
					spike(y30).length === 1 && spike(y6).length === 1 && j(spike(y30)) === j(spike(y6)), j({ y30: y30.unusual, y6: y6.unusual?.runs }));
			} finally { store4.close(); rmSync(dir4, { recursive: true, force: true }); }
			// C1: a slow drift (0.12 C a day over 90 days, the same every hour) is not unusual in the 30 d view: each day is judged
			// against its own 30 days before (the old fixed scan, judging against readings a month older, listed it for days).
			const dir5 = mkdtempSync(join(tmpdir(), "vmh000-explain-drift-"));
			const store5 = openMetrics(join(dir5, "r.db"), { now: () => clock });
			try {
				const start5 = hEnd - 90 * D;
				const rows5: { series: string; at: number; value: number }[] = [];
				for (let h = start5; h < hEnd; h += H) rows5.push({ series: "hw.inlet", at: h + 60e3, value: 30 + 0.12 * ((h - start5) / D) + [-0.5, 0, 0.5][Math.floor((h - start5) / H) % 3] });
				store5.add(rows5); store5.rollup();
				const d30: any = await metricsView(new URLSearchParams(`series=hw.inlet&from=${encodeURIComponent(new Date(T - 30 * D).toISOString())}&to=${encodeURIComponent(new Date(T).toISOString())}&unusual=1`),
					{ metrics: store5, off: false, vmNames: async () => new Map(), now: () => clock });
				check("metrics route unusual=1 (C1): a slow drift of 0.12 C a day is not flagged in the 30 d view (but is judged)",
					Array.isArray(d30.unusual?.runs) && d30.unusual.runs.length === 0 && j(d30.unusual.scored) === j(["hw.inlet"]), j({ n: d30.unusual?.runs?.length, first: d30.unusual?.runs?.[0], s: d30.unusual?.scored }));
			} finally { store5.close(); rmSync(dir5, { recursive: true, force: true }); }
			// C1: a run that straddles local midnight (22:00-02:00) is ONE run: seen from a view covering both days, and from a view
			// that covers only the second day (its look-back carries the true start across the edge), with the same since and until.
			const dir6 = mkdtempSync(join(tmpdir(), "vmh000-explain-midnight-"));
			const store6 = openMetrics(join(dir6, "r.db"), { now: () => clock });
			try {
				const mid = localDayStart(hEnd), start6 = hEnd - 60 * D;
				const rows6: { series: string; at: number; value: number }[] = [];
				for (let h = start6; h < hEnd; h += H) rows6.push({ series: "hw.inlet", at: h + 60e3, value: h >= mid - 2 * H && h < mid + 2 * H ? 55 : 40 + [-2, 0, 2][Math.floor((h - start6) / D) % 3] });
				store6.add(rows6); store6.rollup();
				const v6 = (a: number) => metricsView(new URLSearchParams(`series=hw.inlet&from=${encodeURIComponent(new Date(a).toISOString())}&to=${encodeURIComponent(new Date(T).toISOString())}&unusual=1`),
					{ metrics: store6, off: false, vmNames: async () => new Map(), now: () => clock });
				const both: any = await v6(mid - 6 * H), second: any = await v6(mid + 1 * H);
				const pick = (u: any) => (u?.unusual?.runs ?? []).filter((r: any) => r.since === mid - 2 * H);
				check("metrics route unusual=1 (C1): a run across local midnight is one run with its true since, from a two-day view and from a view of the second day only",
					pick(both).length === 1 && j(pick(both)) === j(pick(second)) && pick(both)[0].until === mid + 2 * H && pick(both)[0].hours === 4 && (both.unusual.runs.length === 1),
					j({ both: both.unusual?.runs, second: second.unusual?.runs }));
			} finally { store6.close(); rmSync(dir6, { recursive: true, force: true }); }
			const offU: any = await mv(`series=hw.inlet&${win}&unusual=1`, { off: true });
			check("metrics route unusual=1: metrics off still answers {off:true}", j(offU) === '{"off":true}', j(offU));
		} finally { store2.close(); rmSync(dir2, { recursive: true, force: true }); }
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}
