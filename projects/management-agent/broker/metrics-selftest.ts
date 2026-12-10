// metrics-selftest.ts: the metrics store (metrics.ts, Wave 1.1) on a temporary SQLite file with an injected clock.
// Called from broker.ts --selftest; prints through its check(). Never touches the live store (it uses os.tmpdir()).
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openMetrics, type Marker, type Metrics } from "./metrics.ts";
import { bootCheck, createSeen, createVmCollector, metricsView, MetricsQueryError } from "./metrics-wire.ts";
import { createFirmware } from "./firmware.ts";

export async function metricsSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "vmh000-metrics-"));
	const H = 3600e3, D = 86400e3, T0 = Date.UTC(2026, 11, 1, 0, 0, 0); // a bucket boundary
	let clock = T0 + 6 * H;
	const logs: string[] = [];
	const open = (name: string): Metrics => openMetrics(join(dir, name), { now: () => clock, log: (m) => logs.push(m) });
	try {
		// ---- raw round trip and gaps ----
		const m = open("a.db");
		const rows = [];
		for (let i = 0; i < 10; i++) rows.push({ series: "s1", at: T0 + i * 30e3, value: i });
		m.add(rows);
		m.add([{ series: "s1", at: T0 + 9 * 30e3 + 5 * 60e3, value: 99 }, { series: "s1", at: T0 + 9 * 30e3 + 5 * 60e3 + 30e3, value: NaN }]);
		const q = m.query({ series: ["s1"], from: T0, to: T0 + H });
		const pts = q.series[0]?.points ?? [];
		check("metrics: add then query raw returns the points in order", q.series[0]?.step === "raw" && pts.slice(0, 10).every((p, i) => p[0] === T0 + i * 30e3 && p[1] === i), JSON.stringify(pts.slice(0, 3)));
		check("metrics: a NaN reading is not stored", pts.length === 12 && !pts.some((p) => p[1] !== null && Number.isNaN(p[1])), `n=${pts.length}`);
		check("metrics: a gap longer than 3 intervals comes back as a null point",
			pts[10]?.[1] === null && pts[10][0] > pts[9][0] && pts[10][0] < pts[11][0] && pts[11][1] === 99 && pts.filter((p) => p[1] === null).length === 1, JSON.stringify(pts.slice(9)));
		check("metrics: markers in range are returned with the series", (() => {
			m.mark({ at: T0 + 60e3, kind: "plan", label: "patch guest-a" });
			m.mark({ at: T0 + 30 * D, kind: "boot", label: "outside" });
			const r = m.query({ series: ["s1"], from: T0, to: T0 + H });
			return r.markers.length === 1 && r.markers[0].kind === "plan" && r.markers[0].label === "patch guest-a";
		})());
		check("metrics: from after to is swapped, not an error", (() => {
			const r = m.query({ series: ["s1"], from: T0 + H, to: T0 });
			return r.error === undefined && r.series[0]?.points.length === 12;
		})());
		check("metrics: seriesNames lists by prefix, wildcards literal", (() => {
			m.add([{ series: "a_b", at: T0, value: 1 }, { series: "axb", at: T0, value: 1 }]);
			return JSON.stringify(m.seriesNames("a_")) === JSON.stringify(["a_b"]) && m.seriesNames().length === 3;
		})());

		// ---- rollup: min/max/avg/n per bucket, idempotent ----
		const dump = () => { const d = new DatabaseSync(join(dir, "a.db")); try { return JSON.stringify(d.prepare("SELECT 's1' AS series, r.bucket * 300000 AS bucket, r.min, r.max, r.avg, r.n FROM rollups r JOIN series s ON s.id = r.sid WHERE s.name = 's1' ORDER BY r.bucket").all()); } finally { d.close(); } };
		m.rollup();
		const first = dump();
		const r0 = JSON.parse(first)[0];
		m.rollup();
		check("metrics: rollup makes min/max/avg/n per 5-min bucket and running it twice gives the same rows",
			JSON.parse(first).length === 2 && r0.bucket === T0 && r0.min === 0 && r0.max === 9 && r0.avg === 4.5 && r0.n === 10 && dump() === first, first);
		m.close();

		// ---- prune retention (clock advanced) and rollup-backed wide queries ----
		const p = open("p.db");
		const day = [];
		for (let i = 0; i < 288; i++) day.push({ series: "s", at: T0 + i * BUCKET5, value: i % 7 });
		p.add(day); // 24 h of 5-min samples
		clock = T0 + 25 * H; // every bucket is complete
		p.rollup();
		clock = T0 + 73 * H; // cutoff = T0 + 25 h: all 24 h of samples are older than 48 h
		p.prune();
		const rawGone = (() => { const d = new DatabaseSync(join(dir, "p.db")); try { return (d.prepare("SELECT COUNT(*) c FROM samples").get() as { c: number }).c; } finally { d.close(); } })();
		// Everything older than 48 h is raw-pruned; the rollups survive.
		const rollCount = (() => { const d = new DatabaseSync(join(dir, "p.db")); try { return (d.prepare("SELECT COUNT(*) c FROM rollups").get() as { c: number }).c; } finally { d.close(); } })();
		check("metrics: prune keeps raw 48 h and rollups 400 days (73 h: raw gone, rollups kept)", rawGone === 0 && rollCount === 288, `raw=${rawGone} rollups=${rollCount}`);
		p.add([{ series: "s", at: clock - 49 * H, value: 0 }, { series: "s", at: clock - 47 * H, value: 1 }, { series: "s", at: clock - H, value: 2 }]);
		p.prune();
		const keptRaw = p.query({ series: ["s"], from: clock - 48 * H, to: clock }).series[0].points.length;
		check("metrics: prune keeps raw rows inside 48 h", keptRaw === 2, `n=${keptRaw}`);
		clock = T0 + 401 * D;
		p.prune();
		const gone = (() => { const d = new DatabaseSync(join(dir, "p.db")); try { return (d.prepare("SELECT COUNT(*) c FROM rollups").get() as { c: number }).c; } finally { d.close(); } })();
		check("metrics: rollups older than 400 days are pruned", gone === 0, `rollups=${gone}`);
		p.close();

		// ---- wide query answers from rollups, capped at 1000 points ----
		clock = T0 + 10 * D;
		const w = open("w.db");
		const many = [];
		for (let i = 0; i < 3 * 288; i++) many.push({ series: "w", at: T0 + 2 * D + i * BUCKET5, value: i });
		w.add(many);
		w.rollup();
		const wide = w.query({ series: ["w"], from: T0, to: clock });
		const capped = w.query({ series: ["w"], from: T0, to: clock, maxPoints: 50 });
		check("metrics: query beyond 48 h answers from rollups; maxPoints caps each series at 1,000",
			wide.series[0].step === "5m" && wide.series[0].points.length > 500 && w.query({ series: ["w"], from: T0, to: clock, maxPoints: 5000 }).series[0].points.length <= 1000
			&& capped.series[0].points.length <= 50, `n=${wide.series[0].points.length}/${capped.series[0].points.length}`);
		check("metrics: a rollup gap longer than 3 buckets comes back as a null point", (() => {
			const g = open("g.db");
			g.add([{ series: "g", at: T0, value: 1 }, { series: "g", at: T0 + 3 * H, value: 2 }]);
			clock = T0 + 5 * D; g.rollup();
			const pts2 = g.query({ series: ["g"], from: T0 - D, to: T0 + D }).series[0].points;
			g.close();
			return pts2.length === 3 && pts2[1][1] === null;
		})());
		const big = (() => { const b = open("b.db"); const xs = []; for (let i = 0; i < 20000; i++) xs.push({ series: "b", at: clock - 40 * H + i * 6e3, value: i }); b.add(xs);
			const t = Date.now(); const r = b.query({ series: ["b"], from: clock - 48 * H, to: clock }); const ms = Date.now() - t; b.close(); return { n: r.series[0].points.length, ms }; })();
		check("metrics: a wide raw query is capped at 1,000 points and answers fast", big.n <= 1000 && big.ms < 1000, JSON.stringify(big));
		w.close();


		// ---- fix round 1: gaps survive capping, SQL aggregation speed, size, incremental rollup, recovery ----
		clock = T0 + 400 * D;
		const h = open("h.db");
		const hs = [];
		for (let i = 0; i < 400 * 24; i++) {
			const at = T0 + i * H;
			if (i >= 100 * 24 && i < 200 * 24) continue; // a 100-day hole
			hs.push({ series: "hole", at, value: 1 }, { series: "full", at, value: 2 });
		}
		for (let i = 100 * 24; i < 200 * 24; i++) hs.push({ series: "full", at: T0 + i * H, value: 2 });
		h.add(hs);
		h.rollup();
		const hq = h.query({ series: ["hole", "full"], from: T0, to: clock });
		const nulls = (n: string) => hq.series.find((x) => x.name === n)!.points.filter((pt) => pt[1] === null).length;
		check("metrics: a 100-day hole in a capped 400-day query comes back as a null; a series without gaps has none",
			hq.series[0].step !== "raw" && hq.series[0].points.length <= 1000 && nulls("hole") >= 1 && nulls("full") === 0, `hole=${nulls("hole")} full=${nulls("full")} n=${hq.series[0].points.length}`);
		h.close();

		// 78 series x 400 days of rollups, answered in under 1 s (SQL aggregation, at most 1,000 rows per series).
		const tm = open("t.db");
		const names = Array.from({ length: 78 }, (_, i) => `t${i}`);
		tm.add(names.map((series) => ({ series, at: T0, value: 1 })));
		tm.close();
		const raw = new DatabaseSync(join(dir, "t.db"));
		const base = Math.floor((clock - 399 * D) / BUCKET5), top = Math.floor(clock / BUCKET5);
		raw.exec(`WITH RECURSIVE c(b) AS (SELECT ${base} UNION ALL SELECT b + 1 FROM c WHERE b < ${top}) INSERT INTO rollups SELECT s.id, c.b, 1.0, 3.0, 2.0, 10 FROM series s CROSS JOIN c`);
		raw.exec(`WITH RECURSIVE c(b) AS (SELECT ${Math.floor(base / 12)} UNION ALL SELECT b + 1 FROM c WHERE b < ${Math.floor(top / 12)}) INSERT INTO rollups1h SELECT s.id, c.b, 2.0 FROM series s CROSS JOIN c`);
		raw.close();
		const tq = open("t.db");
		const t0 = Date.now();
		const tr = tq.query({ series: names, from: clock - 400 * D, to: clock });
		const ms = Date.now() - t0;
		check("metrics: 78 series x 400 days of rollups answer in under 1 s", tr.series.length === 78 && tr.series.every((x) => x.points.length > 900 && x.points.length <= 1000) && ms < 1000, `${ms} ms`);
		tq.close();

		// Size: bytes per rollup row from a synthetic fill (5 series x 100 days), after the raw rows are pruned and the file vacuumed.
		clock = T0 + 100 * D;
		const sz = open("sz.db");
		const fill = [];
		for (let k = 0; k < 5; k++) for (let i = 0; i < 100 * 288; i++) fill.push({ series: `size-${k}-${"x".repeat(30)}`, at: T0 + i * BUCKET5, value: 20 + ((i * 7 + k) % 100) / 10 });
		sz.add(fill);
		sz.rollup();
		clock = T0 + 103 * D;
		sz.prune();
		sz.close();
		const vac = new DatabaseSync(join(dir, "sz.db"));
		const nRows = Number((vac.prepare("SELECT COUNT(*) c FROM rollups").get() as { c: number }).c);
		vac.exec("PRAGMA wal_checkpoint(TRUNCATE)"); vac.exec("VACUUM"); vac.close();
		const perRow = statSync(join(dir, "sz.db")).size / nRows;
		check("metrics: a rollup row costs at most 40 bytes on disk (hourly tier included)", nRows >= 5 * 99 * 288 && perRow <= 40, `${perRow.toFixed(1)} bytes/row over ${nRows} rows`);

		// Incremental rollup: a second run with no new data reads nothing and is quick; new buckets are picked up.
		clock = T0 + 60 * H;
		const inc = open("inc.db");
		const incRows = [];
		for (let k = 0; k < 3; k++) for (let i = 0; i < 48 * 360; i++) incRows.push({ series: `i${k}`, at: T0 + 12 * H + i * 10e3, value: i });
		inc.add(incRows);
		inc.rollup();
		const w0 = Date.now(); inc.rollup(); const again = Date.now() - w0;
		inc.add([{ series: "i0", at: clock + 60e3, value: 5 }]);
		clock += 10 * 60e3; inc.rollup();
		const lastB = inc.query({ series: ["i0"], from: clock - 20 * 60e3, to: clock }).series[0].points;
		check("metrics: a second rollup with no new data takes under 20 ms and new buckets are rolled", again < 20 && lastB.some((pt) => pt[1] === 5), `${again} ms`);
		inc.close();

		// Recovery: an open error is retried at most once an hour; ok() is true again after a good call.
		const rec = (() => {
			writeFileSync(join(dir, "r.db"), Buffer.alloc(8192, 0x41));
			const r = open("r.db");
			const bad1 = !r.ok();
			rmSync(join(dir, "r.db"), { force: true });
			r.add([{ series: "r", at: 1, value: 1 }]); // inside the hour: no retry
			const still = !r.ok();
			clock += 61 * 60e3;
			r.add([{ series: "r", at: clock, value: 1 }]);
			const back = r.ok() && r.query({ series: ["r"], from: clock - 1, to: clock + 1 }).series[0].points.length === 1;
			r.close();
			return bad1 && still && back;
		})();
		check("metrics: after an open error the store reopens (at most hourly) and ok() recovers", rec);

		// ---- fix round 2: retention by class, id cache after a rolled-back add, no rows before `from` in bucket 0 ----
		clock = T0 + H;
		const rt = open("rt.db");
		const rtRows = [];
		for (let i = 0; i < 12; i++) for (const series of ["vm.a", "hw.a"]) rtRows.push({ series, at: T0 + i * BUCKET5, value: 1 });
		rtRows.push({ series: "vm.a", at: T0 + 10 * H, value: 3 }); // a later hour: a gap in the hourly tier
		clock = T0 + 11 * H;
		rt.add(rtRows);
		rt.rollup();
		const tiers = () => { const d = new DatabaseSync(join(dir, "rt.db")); try {
			const c = (tbl: string, nm: string) => Number((d.prepare(`SELECT COUNT(*) c FROM ${tbl} r JOIN series s ON s.id = r.sid WHERE s.name = ?`).get(nm) as { c: number }).c);
			return { vm5: c("rollups", "vm.a"), vm1: c("rollups1h", "vm.a"), hw5: c("rollups", "hw.a") };
		} finally { d.close(); } };
		clock = T0 + 91 * D; rt.prune();
		const at91 = tiers();
		clock = T0 + 300 * D; rt.prune();
		const at300 = tiers();
		const old = rt.query({ series: ["vm.a"], from: T0 - H, to: T0 + 12 * H }).series[0];
		clock = T0 + 399 * D; rt.prune();
		const at399 = tiers();
		check("metrics: a vm. series is pruned at 91 days in the 5-minute tier but answers from the hourly tier at 300 days, gaps kept",
			at91.vm5 === 0 && at91.hw5 > 0 && at300.vm1 > 0 && old.step === "1h" && old.points.length >= 2 && old.points.some((pt) => pt[1] === null), JSON.stringify({ at91, at300, step: old.step, n: old.points.length }));
		check("metrics: an hw. series keeps its 5-minute rollups at 399 days", at399.hw5 === 12, JSON.stringify(at399));
		rt.close();

		// Projection for the full set: 78 series, 66 of them vm.*, from measured bytes per row.
		const hb = open("hb.db");
		hb.add([{ series: "h", at: T0, value: 1 }]); hb.close();
		const hd = new DatabaseSync(join(dir, "hb.db"));
		hd.exec("WITH RECURSIVE c(b) AS (SELECT 1 UNION ALL SELECT b + 1 FROM c WHERE b < 100000) INSERT INTO rollups1h SELECT 1, c.b, 20.5 + c.b * 0.001 FROM c");
		hd.exec("PRAGMA wal_checkpoint(TRUNCATE)"); hd.exec("VACUUM"); hd.close();
		const hourlyRow = statSync(join(dir, "hb.db")).size / 100000;
		const fineRow = perRow - hourlyRow / 12; // perRow counted the hourly tier too
		const rows5 = 66 * 90 * 288 + 12 * 400 * 288, rowsH = 78 * 400 * 24;
		const projMB = (rows5 * fineRow + rowsH * hourlyRow) / 1e6;
		check("metrics: the full set (78 series, 66 of them vm.*) projects under 250 MB for 400 days", projMB < 250, `${projMB.toFixed(0)} MB (${fineRow.toFixed(1)} B per 5-min row, ${hourlyRow.toFixed(1)} B per hourly row)`);

		// An add that throws mid-transaction must not leave cached ids for rolled-back series.
		clock = T0 + 5 * D;
		const rb = open("rb.db");
		const boom = { at: 5, value: 1, get series(): string { throw new Error("boom"); } };
		rb.add([{ series: "ghost", at: 1, value: 1 }, boom as unknown as { series: string; at: number; value: number }]);
		rb.add([{ series: "n2", at: clock - 1000, value: 22 }]);
		rb.add([{ series: "n3", at: clock - 1000, value: 33 }]);
		const rr = rb.query({ series: ["n2", "n3", "ghost"], from: clock - H, to: clock });
		check("metrics: an add that throws mid-transaction, then two new names, gives each its own id and values",
			rr.series[0].points[0]?.[1] === 22 && rr.series[1].points[0]?.[1] === 33 && rr.series[2].points.length === 0 && !rb.seriesNames().includes("ghost"), JSON.stringify(rr.series.map((x) => x.points)));
		rb.close();

		// Rollup rows that start before `from` are left out: they must not be dragged into bucket 0 of a capped answer.
		clock = T0 + 20 * D;
		const eb = open("eb.db");
		const ebRows = [];
		for (let i = 0; i < 3000; i++) ebRows.push({ series: "e", at: T0 + 5 * D + i * BUCKET5, value: i < 5 ? 1000 : 1 });
		eb.add(ebRows); eb.rollup();
		const eq = eb.query({ series: ["e"], from: T0 + 5 * D + 2 * BUCKET5 + 1000, to: T0 + 5 * D + 3000 * BUCKET5, maxPoints: 100 }).series[0].points;
		check("metrics: rollup rows before `from` do not fall into bucket 0", eq.length > 0 && eq[0][1] === 1 && eq[0][0] >= T0 + 5 * D + 2 * BUCKET5 + 1000, JSON.stringify(eq.slice(0, 2)));
		eb.close();

		// ---- corrupt file: fail-open ----
		writeFileSync(join(dir, "bad.db"), Buffer.alloc(8192, 0x41));
		const bad = open("bad.db");
		let threw = false;
		try { bad.add([{ series: "x", at: 1, value: 1 }]); bad.mark({ at: 1, kind: "boot", label: "x" }); bad.rollup(); bad.prune(); bad.seriesNames(); } catch { threw = true; }
		const bq = bad.query({ series: ["x"], from: 0, to: 10 });
		check("metrics: a corrupt file gives ok()=false, add/mark do not throw, query answers error",
			!threw && bad.ok() === false && bq.error === "metrics store unavailable" && bq.series.length === 0 && logs.some((l) => l.startsWith("metrics: open")), JSON.stringify(bq));
		const before = logs.length;
		bad.add([]); bad.add([]);
		bad.close();
		check("metrics: a failing method logs at most once an hour", logs.length === before);

		// ---- a failure after opening (store dropped underneath) also flips ok() ----
		clock = T0 + 20 * D;
		const x = open("x.db");
		x.close();
		check("metrics: a closed store is fail-open too", (() => { x.add([{ series: "z", at: 1, value: 1 }]); return x.query({ series: ["z"], from: 0, to: 9 }).error !== undefined; })());
		await wiringSelftest(check, dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const BUCKET5 = 300e3;

/** Wave 1.1 Task 2: the collection and the route (metrics-wire.ts), the boot and firmware markers, on temporary stores. */
async function wiringSelftest(check: (name: string, ok: boolean, detail?: string) => void, dir: string) {
	const T = Date.UTC(2026, 11, 10, 12, 0, 0);
	let clock = T;
	const U = (n: number) => `0000000${n}-0000-4000-8000-00000000000${n}`;
	// XO's seconds-granularity stats shape (one figure per 5 s; cpus per vCPU, devices per key; memory in bytes).
	const stats = (cpu: number) => ({ interval: 5, stats: {
		cpus: { 0: Array(12).fill(cpu), 1: Array(12).fill(cpu) }, memory: Array(12).fill(4 * 2 ** 30), memoryFree: Array(12).fill(3 * 2 ** 30),
		vifs: { rx: { 0: Array(12).fill(1000) }, tx: { 0: Array(12).fill(2000) } }, xvds: { r: { xvda: Array(12).fill(300) }, w: { xvda: Array(12).fill(400) } } } });
	const store = openMetrics(join(dir, "wire.db"), { now: () => clock });
	const asked: string[] = [];
	let held = false, rolled = 0, boots = 0;
	const list = [{ uuid: U(1), running: true }, { uuid: U(2).toUpperCase(), running: true }, { uuid: U(3), running: false }, { uuid: "not-a-uuid", running: true }];
	const col = createVmCollector({
		metrics: { add: (x) => store.add(x), rollup: () => { rolled++; store.rollup(); }, prune: () => store.prune() },
		vms: async () => list, stats: async (u) => { asked.push(u); return stats(u === U(1) ? 10 : 30); },
		patchHeld: () => held, every5: async () => { boots++; }, now: () => clock, log: () => {},
	});
	const r1 = await col.run();
	const names = store.seriesNames("vm.");
	const cpu1 = store.query({ series: [`vm.${U(1)}.cpu`], from: T - 1, to: T + 1 }).series[0].points;
	check("metrics wiring: the per-VM collector turns an XO stats fixture into vm.<uuid>.* samples for every running VM, and skips halted ones",
		r1.vms === 2 && asked.length === 2 && !asked.includes(U(3)) && names.length === 12 && names.includes(`vm.${U(2)}.net_tx_bps`) && !names.some((n) => n.includes(U(3)))
		&& cpu1[0]?.[1] === 10 && store.query({ series: [`vm.${U(1)}.mem_used_mib`], from: T - 1, to: T + 1 }).series[0].points[0]?.[1] === 1024, JSON.stringify({ r1, asked, names }));
	held = true; asked.length = 0; clock += 60_000;
	const r2 = await col.run();
	await col.tick();
	check("metrics wiring: no XO stats request while patch.lock is held; rollup, prune and the boot check still run", r2.skipped === "patch.lock is held" && asked.length === 0 && rolled === 1 && boots === 1, JSON.stringify(r2));
	held = false;
	// One VM whose stats fail (destroyed inside the list's cache) is skipped and the rest are still read; three failures in
	// a run, or one timeout, end it (XO is then probably down or hung).
	const many = Array.from({ length: 9 }, (_, i) => ({ uuid: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`, running: true }));
	let calls = 0;
	const sink = { add: () => {}, rollup: () => {}, prune: () => {} }; // these runs count samples; the store stays as above
	const oneBad = createVmCollector({ metrics: sink, vms: async () => many, stats: async (u) => { calls++; if (u === many[0].uuid) throw new Error("no such VM"); return stats(5); }, patchHeld: () => false, now: () => clock, log: () => {} });
	const r3 = await oneBad.run();
	calls = 0;
	const allBad = createVmCollector({ metrics: sink, vms: async () => many, stats: async () => { calls++; throw new Error("XO down"); }, patchHeld: () => false, now: () => clock, log: () => {} });
	const r4 = await allBad.run();
	const allBadCalls = calls; calls = 0;
	const hung = createVmCollector({ metrics: sink, vms: async () => many, stats: () => { calls++; return new Promise(() => {}); }, patchHeld: () => false, now: () => clock, log: () => {}, timeoutMs: 20 });
	const r5 = await hung.run();
	check("metrics wiring: a failing VM is skipped and the others are read; three failures or one timeout end the run",
		r3.failed === 1 && r3.samples === 8 * 6 && !r3.error && r4.error === "stats" && allBadCalls < 9 && allBadCalls >= 3 && r5.error === "stats" && calls <= 4,
		JSON.stringify({ r3, r4, allBadCalls, r5, hungCalls: calls }));

	// ---- the route ----
	const names2 = new Map([[U(2), "guest-b"]]); // U(1) was destroyed: not in the VM list any more
	const view = (qs: string, o: Partial<Parameters<typeof metricsView>[1]> = {}) =>
		metricsView(new URLSearchParams(qs), { metrics: store, off: false, vmNames: async () => names2, now: () => clock, ...o });
	const v1: any = await view(`series=vm.${U(1)}.cpu,vm.${U(2)}.cpu&from=${new Date(T - 3600e3).toISOString()}`);
	check("metrics wiring: a destroyed VM's series keeps its uuid and is labelled by uuid, never by another VM's name",
		v1.series.length === 2 && v1.labels[`vm.${U(1)}`] === U(1) && v1.labels[`vm.${U(2)}`] === "guest-b" && Object.keys(v1.labels).length === 2, JSON.stringify(v1.labels));
	const vDown: any = await view(`series=vm.${U(2)}.cpu`, { vmNames: async () => { throw new Error("XO down"); } });
	const tSlow = Date.now();
	const vSlow: any = await view(`series=vm.${U(2)}.cpu`, { vmNames: () => new Promise(() => {}), namesTimeoutMs: 30 });
	const slowMs = Date.now() - tSlow;
	let asks = 0;
	const vHw: any = await view("series=hw.inlet", { vmNames: async () => { asks++; return names2; } });
	check("metrics wiring: with the VM list unreadable or hung the labels fall back to uuids; an hw-only query never asks for it",
		vDown.labels[`vm.${U(2)}`] === U(2) && vSlow.labels[`vm.${U(2)}`] === U(2) && slowMs < 1000 && asks === 0 && JSON.stringify(vHw.labels) === "{}", JSON.stringify({ vDown: vDown.labels, slowMs, asks }));
	const off: any = await view("series=hw.inlet", { off: true });
	writeFileSync(join(dir, "wire-corrupt.db"), Buffer.alloc(8192, 0x41));
	const corrupt = openMetrics(join(dir, "wire-corrupt.db"), { now: () => clock, log: () => {} });
	const err: any = await view("series=hw.inlet", { metrics: corrupt });
	const none: any = await view("series=hw.inlet", { metrics: null });
	check("metrics wiring: /v1/metrics answers {off:true} with METRICS_OFF=1 and {error} when ok() is false",
		JSON.stringify(off) === '{"off":true}' && corrupt.ok() === false && JSON.stringify(err) === '{"error":"metrics store unavailable"}' && none.error === "metrics store unavailable", JSON.stringify({ off, err, none }));
	corrupt.close();
	const listed: any = await view("list=1");
	const pref: any = await view(`series=vm.${U(2)}.*&points=3`);
	const throws = async (qs: string) => { try { await view(qs); return false; } catch (e) { return e instanceof MetricsQueryError; } };
	check("metrics wiring: ?list=1 lists names; a prefix* expands; malformed names, times and an empty list are refused",
		listed.names.length === 12 && pref.series.length === 6 && pref.series.every((x: any) => x.name.startsWith(`vm.${U(2)}.`))
		&& await throws("series=VM.x") && await throws("series=a;b") && await throws("series=a*b") && await throws("series=") && await throws("series=hw.inlet&from=yesterday"),
		JSON.stringify({ n: listed.names.length, p: pref.series.length }));
	const wide = openMetrics(join(dir, "wire-wide.db"), { now: () => clock });
	wide.add(Array.from({ length: 100 }, (_, i) => ({ series: `w.s${String(i).padStart(3, "0")}`, at: clock - 1000, value: i })));
	const capped: any = await view("series=w.*", { metrics: wide });
	check("metrics wiring: at most 80 series per answer (truncated says more matched)", capped.series.length === 80 && capped.truncated === true, `${capped.series.length}`);
	wide.close();

	// ---- markers: host boot and firmware ----
	const seen = createSeen(join(dir, "seen.json"));
	const bm: Marker[] = [];
	const b1 = bootCheck(seen, "2026-12-01T08:00:00.000Z", (m) => bm.push(m), () => clock);
	const b2 = bootCheck(seen, "2026-12-01T08:00:00.000Z", (m) => bm.push(m), () => clock);
	const b3 = bootCheck(createSeen(join(dir, "seen.json")), "2026-12-10T11:00:00.000Z", (m) => bm.push(m), () => clock); // after a "restart"
	const b4 = bootCheck(seen, "not a time", (m) => bm.push(m), () => clock);
	check("metrics wiring: host up_since: the first sighting and an unchanged value add no marker; a change adds one boot marker at the boot time",
		!b1 && !b2 && b3 && !b4 && bm.length === 1 && bm[0].kind === "boot" && bm[0].label === "host booted" && bm[0].at === Date.parse("2026-12-10T11:00:00.000Z"), JSON.stringify(bm));
	const fwDir = join(dir, "fw"); mkdirSync(fwDir);
	let ilo = "2.70", h240: string | null = "7.00";
	const fmarks: string[] = [];
	const fw = () => createFirmware({ stateDir: fwDir, catalogue: () => ({}), fetchText: async () => "", now: () => clock, mark: (l) => fmarks.push(l), ctrlFirmware: () => h240,
		ilo: { get: async () => ({ Current: { SystemBMC: [{ VersionString: ilo }], SystemRomActive: [{ VersionString: "P95 v2.52 (10/25/2017)" }] } }) } });
	const f1 = fw();
	await f1.run(); await f1.run();
	const firstTwo = fmarks.length;
	ilo = "2.82"; h240 = null; await f1.run();   // the controller reading is stale: skipped, not a change
	h240 = "7.20"; await f1.run();
	await fw().run();                              // a restart with nothing changed
	check("metrics wiring: a firmware change adds one marker per component change (old -> null -> new counts once); an unchanged value or a restart adds none",
		firstTwo === 0 && JSON.stringify(fmarks) === JSON.stringify(["ilo4 2.70 -> 2.82", "h240 7.00 -> 7.20"]), JSON.stringify(fmarks));
	store.close();
}
