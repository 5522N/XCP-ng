// metrics-selftest.ts: the metrics store (metrics.ts, Wave 1.1) on a temporary SQLite file with an injected clock.
// Called from broker.ts --selftest; prints through its check(). Never touches the live store (it uses os.tmpdir()).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openMetrics, type Metrics } from "./metrics.ts";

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
		const dump = () => { const d = new DatabaseSync(join(dir, "a.db")); try { return JSON.stringify(d.prepare("SELECT * FROM rollups WHERE series = 's1' ORDER BY bucket").all()); } finally { d.close(); } };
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
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const BUCKET5 = 300e3;
