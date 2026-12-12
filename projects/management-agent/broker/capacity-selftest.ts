// capacity-selftest.ts: the digest's capacity maths (capacity.ts, roadmap 2.8; pure inputs, no files, no clock) and, in
// capacityWireSelftest, the capacity route's body and the plans/log time windows (scratch store in os.tmpdir(), fake XO).
// Called from broker.ts --selftest through its check().
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCapacity, hostCpuP95, ramHeadroom, storageForecast, tempStats, wattsSlot, type Series } from "./capacity.ts";
import { openMetrics } from "./metrics.ts";
import { capacityView, CapacityError, createCapacityCache } from "./metrics-wire.ts";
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
		const pw = plansInWindow(ps, from, to, T);
		const ids = pw.plans.map((p) => p.id).sort();
		check("plans window: keeps plans created, run or still running in the window; drops those before and after",
			j(ids) === j(["p-in-1", "p-in-2", "p-ran-in", "p-running"]) && pw.truncated_before === null, j(pw));
		const capd = plansInWindow(ps.filter((p) => p.id.startsWith("p-in")).concat([plan("p-in-3", from + 2 * H)]), from, to, T, 2);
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
