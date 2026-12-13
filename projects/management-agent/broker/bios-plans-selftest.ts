// bios-plans-selftest.ts: the broker verb host_bios through plans.ts (roadmap 2.2, Task 4): the gates at proposal and in the
// lock, the card, the latest-start hold (and its lapse push), the job's start, the lock kind hand-over on the job's STEP
// lines (only for this plan's own lock), the READING lines into the ledger, the settling of each final line, a job ended by
// TERM (exit 143) resumed (also at night: a back-out is never held), the report on fixture metrics, the owner's Stop, the
// start-guests card for a bios cycle that held its guests down, and the status the broker serves (GET /v1/bios).
// Stub scripts only (plans-selftest.ts world()): nothing here reaches the iLO, dom0, XO, the Keychain, the live lock or the
// live state folder. Called from broker.ts --selftest with the self-test's check().
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appendBiosLedger, biosGuestsUpNote, HAND_RUNS, loadBiosCatalogue, readBiosLedger, type BiosJobState, type BiosMetrics } from "./bios.ts";
import { readCycleStateAt } from "./maintenance.ts";
import { pickScriptPid } from "./plans.ts";
import { status, world } from "./plans-selftest.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;
const J = JSON.stringify;
const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, "fixtures/maintenance");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000;

/** The stub job: what it does is chosen by the file scripts/bios-mode (one word); go1/go2 files release its waits; it writes
 *  the job's state file (bios/<plan>.state.json, 600 in a 700 folder) where the real job would. */
const STUB = String.raw`d=${"$"}{0:A:h}; w=${"$"}{d:h}
print -r -- "args $# $*"
m=$(<$d/bios-mode)
state() { mkdir -p -m 700 $w/bios; chmod 700 $w/bios; print -r -- "{\"v\":1,\"plan\":\"$3\",\"setting\":\"$1\",\"value\":\"$2\",\"previous\":\"IncreasedCooling\",\"phase\":\"$4\",\"patched\":true,\"watch_started\":null,\"backout_reason\":null,\"backout_patched\":false,\"backout_attempt\":0,\"ctrl_slot\":4,\"final\":null,\"code\":null}" > $w/bios/$3.state.json; chmod 600 $w/bios/$3.state.json; }
waitfor() { integer i=0; while [[ ! -e $d/$1 ]] && (( i < 100 )); do sleep 0.1; i=i+1; done; }
case $m in
  ok) print -r -- "STEP previous IncreasedCooling"; print -r -- "STEP watch-begin 30 min"
      print -r -- "READING 1765800000 66 60"; print -r -- "READING 17658 garbage"; print -r -- "READING 1765800030 - 61"; print -r -- "12:00:00 READING 1765800060 99 99"
      print -r -- "READING 1765800060 67 255"; print -r -- "PUSH BIOS experiment done: kept"; print -r -- "BIOS_OK $1 $2" ;;
  backed) print -r -- "STEP watch-begin 30 min"; print -r -- "READING 1765800000 70 60"; print -r -- "READING 1765800030 71 61"; print -r -- "STEP backout-begin ctrl"
      print -r -- "PUSH! BIOS experiment backed out (ctrl)"; print -r -- "BIOS_BACKED_OUT $1 $2 -> IncreasedCooling (ctrl)"; exit 1 ;;
  failed) print -r -- "BIOS_FAILED patch the PATCH was refused"; exit 1 ;;
  wrong) print -r -- "BIOS_OK $1 MaxCooling" ;;
  okexit1) print -r -- "BIOS_OK $1 $2"; exit 1 ;;
  term) state "$@" watch; print -r -- "STEP watch-begin 30 min"; print -r -- "READING 1765800000 66 60"
      if [[ -e $d/second ]]; then print -r -- "READING 1765800100 65 59"; print -r -- "BIOS_OK $1 $2"; exit 0; fi
      touch $d/second; exit 143 ;;
  termnostate) exit 143 ;;
  termwrong) state "$1" MaxCooling "$3" watch; exit 143 ;;
  kill9) state "$@" watch; print -r -- "STEP watch-begin 30 min"
      if [[ -e $d/second ]]; then print -r -- "BIOS_OK $1 $2"; exit 0; fi
      touch $d/second; kill -9 $$ ;;
  backout) state "$@" backout; print -r -- "STEP backout-begin ctrl"
      if [[ -e $d/second ]]; then print -r -- "BIOS_BACKED_OUT $1 $2 -> IncreasedCooling (ctrl)"; exit 1; fi
      touch $d/second; exit 143 ;;
  steps) print -r -- "STEP watch-begin 30 min"; waitfor go1; print -r -- "STEP backout-begin ctrl"; waitfor go2
      print -r -- "BIOS_BACKED_OUT $1 $2 -> IncreasedCooling (ctrl)"; exit 1 ;;
  stop) trap 'print -r -- "BIOS_BACKED_OUT $1 $2 -> IncreasedCooling (stop)"; exit 1' USR1
      print -r -- "STEP watch-begin 30 min"; integer i=0; while (( i < 100 )); do sleep 0.1; i=i+1; done; print -r -- "BIOS_OK $1 $2" ;;
esac
`;

export async function biosPlansSelftest(check: Check): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), `vmh000-biosplans-selftest-${process.pid}-`));
	const guarded = async (name: string, f: () => Promise<void>) => { try { await f(); } catch (e: any) { check(`${name}: crashed`, false, String(e?.stack ?? e).slice(0, 500)); } };
	const rule = loadBiosCatalogue().entries.ThermalConfig.backout;
	/** One world: plans-selftest world() plus the hardware monitor's flags, the XO VM's uuid, a lock that goes stale with its
	 *  pid (as broker.ts judges it), a recording push sender, the BIOS reader (bs.read: what the iLO says now), the lock kind
	 *  recorder, fixture metrics, an XO backup flag and a clock (clock.t; quiet hours off unless `quiet`). */
	const biosWorld = (name: string, opts: { quiet?: boolean; extra?: Record<string, unknown>; metrics?: BiosMetrics | null } = {}) => {
		const hs = { hw: { running: true, enabled: true, last_complete_tick: new Date().toISOString(), findings: [] as any[], a1_open: false, a2_open: false, host_reachable: true as boolean | null } as any };
		const bs = { active: "IncreasedCooling" as string | null, pending: "IncreasedCooling" as string | null, fail: false, backup: false, reads: 0 };
		const sent: { prio: number; title: string; text: string }[] = [];
		const kinds: [string, string][] = [];
		const clock = { t: Date.now() };
		const ref: { w?: any } = {};
		const lockAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };
		const x = world(root, name, { deps: {
			hardwareStatus: () => hs.hw, xoUuid: "u-xo",
			lockHeld: () => (ref.w?.lock && lockAlive(ref.w.lock.pid) ? `held by ${ref.w.lock.holder}` : null),
			lockAcquire: (h: string, _o: string, lo?: { kind?: string; vms?: string[] }) => {
				const cur = ref.w.lock;
				if (cur && lockAlive(cur.pid)) return { ok: false, reason: `held by ${cur.holder}` };
				ref.w.lock = { holder: h, pid: process.pid, ...(lo ? { opts: lo } : {}) };
				return { ok: true };
			},
			lockSetPid: (h: string, pid: number) => { if (ref.w.lock?.holder !== h) return false; ref.w.lock.pid = pid; return true; },
			push: async (prio: number, title: string, text: string) => { sent.push({ prio, title, text }); },
			backupRunning: async () => bs.backup,
			bios: {
				read: async () => { bs.reads++; if (bs.fail) throw new Error("iLO down"); return { active: bs.active, pending: bs.pending }; },
				lockSetKind: (h: string, k: string) => { kinds.push([h, k]); if (ref.w.lock?.holder !== h) return false; ref.w.lock.opts = { ...(ref.w.lock.opts ?? {}), kind: k }; return true; },
				metrics: () => (opts.metrics === undefined ? null : opts.metrics),
			},
			now: () => clock.t,
			...(opts.quiet ? { quietOff: false } : {}),
			...(opts.extra ?? {}) } });
		ref.w = x.w;
		writeFileSync(join(x.w.dir, "scripts", "bios-apply.sh"), STUB);
		writeFileSync(join(x.w.dir, "scripts", "bios-mode"), "ok");
		writeFileSync(join(x.w.dir, "scripts", "host-maintenance.sh"), 'print -r -- "args $#  $*"\nprint -r -- "STEP watch-begin 30 min"\nif [[ $1 == guests-up ]]; then print -r -- "MAINT_OK guests-up"; else print -r -- "MAINT_OK $1"; fi\n');
		const mode = (m: string) => writeFileSync(join(x.w.dir, "scripts", "bios-mode"), m);
		return { ...x, hs, bs, sent, kinds, clock, mode };
	};
	type BW = ReturnType<typeof biosWorld>;
	let k = 0;
	const propose = (x: BW, args: unknown) => status(() => x.pp.create({ verb: "host_bios", args, key: `hb-${++k}` }));
	const approved = async (x: BW, value = "OptimalCooling") => { const p = await x.pp.create({ verb: "host_bios", args: { setting: "ThermalConfig", value }, key: `hb-${++k}` }); await x.pp.approve(p.id, x.signFor(p.id)); return p.id as string; };
	/** Wait until the job's exit file (or the n-th resume's) exists, then poll. */
	const settled = async (x: BW, id: string, run = 0) => {
		const f = join(x.w.dir, "plans", `${run ? `${id}.r${run}` : id}.exit`);
		for (let i = 0; i < 150 && !existsSync(f); i++) await sleep(100);
		await x.pp.poll();
		return x.disk(id);
	};
	const fakePlan = (x: BW, id: string, verb: string, st: string, extra: Record<string, unknown> = {}) => writeFileSync(join(x.w.dir, "plans", `${id}.json`), J({ id, key: `fake-${id}`, verb, args: {}, resolved: { guests: [] }, summary: "fixture",
		created: new Date().toISOString(), expires: new Date(Date.now() + 86400_000).toISOString(), status: st, ...extra }));
	const localAt = (d: number, h: number, mi: number) => new Date(2026, 11, d, h, mi, 0, 0).getTime();
	/** Wait (at most 5 s) until the job's log holds `text`. */
	const logHas = async (x: BW, id: string, text: string) => {
		const f = join(x.w.dir, "plans", `${id}.log`);
		for (let i = 0; i < 50 && !(existsSync(f) && readFileSync(f, "utf8").includes(text)); i++) await sleep(100);
	};

	try {
		await guarded("host_bios args", async () => {
			const H = biosWorld("hb-args");
			const got: string[] = [];
			for (const a of [{}, { setting: "ThermalConfig" }, { setting: "FanSpeed", value: "MaxCooling" }, { setting: "ThermalConfig", value: "Turbo" }, { setting: "ThermalConfig", value: "MaxCooling", extra: 1 }, ["ThermalConfig", "MaxCooling"], { setting: "ThermalConfig", value: ["MaxCooling"] }])
				got.push(await propose(H, a));
			check("host_bios: missing, unknown or extra arguments, a setting or value outside the catalogue → 400, no plan", got.every((s) => s === "400") && H.bs.reads === 0, got.join(","));
		});

		await guarded("host_bios gates", async () => {
			const out: Record<string, string> = {};
			const ok = { setting: "ThermalConfig", value: "OptimalCooling" };
			const H = biosWorld("hb-gates");
			H.bs.active = "OptimalCooling"; H.bs.pending = "OptimalCooling"; out.same = await propose(H, ok);
			H.bs.active = "IncreasedCooling"; H.bs.pending = "MaxCooling"; out.pending = await propose(H, ok);
			H.bs.pending = "IncreasedCooling"; H.bs.fail = true; out.unreadable = await propose(H, ok); H.bs.fail = false;
			H.bs.active = null; out.nullActive = await propose(H, ok); H.bs.active = "IncreasedCooling";
			H.w.lock = { holder: "someone-else", pid: process.pid }; out.lock = await propose(H, ok); H.w.lock = undefined;
			H.hs.hw = { ...H.hs.hw, a1_open: true }; out.a1 = await propose(H, ok); H.hs.hw = { ...H.hs.hw, a1_open: false };
			H.bs.backup = true; out.backup = await propose(H, ok); H.bs.backup = false;
			fakePlan(H, "p-otherhostcyc01", "host_maintenance", "executing"); out.cycle = await propose(H, ok); rmSync(join(H.w.dir, "plans", "p-otherhostcyc01.json"));
			fakePlan(H, "p-otherbiosrun01", "host_bios", "resuming"); out.biosResuming = await propose(H, ok); rmSync(join(H.w.dir, "plans", "p-otherbiosrun01.json"));
			fakePlan(H, "p-restorerun001", "restore_test", "executing"); out.restore = await propose(H, ok); rmSync(join(H.w.dir, "plans", "p-restorerun001.json"));
			const P = biosWorld("hb-gates-paused"); P.w.src.find((v: any) => v.name === "lab-off").power_state = "Paused"; out.paused = await propose(P, ok);
			const N = biosWorld("hb-gates-nobios", { extra: { bios: undefined } }); out.noBios = await propose(N, ok);
			const B = biosWorld("hb-gates-nobackupreader", { extra: { backupRunning: undefined } }); out.noBackupReader = await propose(B, ok);
			const plans = readdirSync(join(H.w.dir, "plans")).filter((f) => /^p-.*\.json$/.test(f));
			check("host_bios: refused (409) when the value is already active, a change is pending, the BIOS cannot be read (error or no value), the lock is held, A1 is open, an XO backup runs, another host cycle runs or resumes, a restore test runs, a VM is paused, BIOS changes are not wired, the backup state cannot be read",
				Object.values(out).every((s) => s === "409") && plans.length === 0, J(out));
			// The refusal texts say why in plain words (Ruling E: "cannot read the BIOS").
			let why = "";
			H.bs.fail = true; try { await H.pp.create({ verb: "host_bios", args: ok, key: "hb-why-1" }); } catch (e: any) { why = String(e?.message); } H.bs.fail = false;
			let why2 = "";
			H.bs.pending = "MaxCooling"; try { await H.pp.create({ verb: "host_bios", args: ok, key: "hb-why-2" }); } catch (e: any) { why2 = String(e?.message); } H.bs.pending = "IncreasedCooling";
			check("host_bios: the refusals say 'cannot read the BIOS' and name the pending change", why.includes("cannot read the BIOS") && why2.includes("pending") && why2.includes("MaxCooling"), `${why} | ${why2}`);
		});

		await guarded("host_bios card", async () => {
			const H = biosWorld("hb-card", { metrics: { query: (n) => (n === "hw.inlet" ? [[Date.now() - 60_000, 22]] : /^hw\.fan\.\d$/.test(n) ? [[Date.now() - 60_000, 12]] : []), names: (p) => ["hw.fan.1", "hw.fan.2", "hw.fan.3"].filter((n) => n.startsWith(p)) } });
			H.clock.t = localAt(14, 10, 0);
			const p = await H.pp.create({ verb: "host_bios", args: { setting: "ThermalConfig", value: "OptimalCooling" }, key: "hb-card-1", ttl_s: 60 });
			const r = p.resolved as any;
			const life = Date.parse(p.expires) - Date.parse(p.created);
			check("host_bios: resolved {setting, value, from (the live active value), rule (the catalogue's), guests, history}; pending; card lives 24 h whatever ttl_s",
				r.setting === "ThermalConfig" && r.value === "OptimalCooling" && r.from === "IncreasedCooling" && J(r.rule) === J(rule) && J(r.guests) === J(["lab-1", "sbx-a", "xo"])
				&& typeof r.history?.line === "string" && p.status === "pending" && Math.abs(life - 86400_000) < 5000, J({ r, life }));
			check("host_bios card: current and new value, the rule in words, a second reboot WITHOUT asking at any hour, the latest start today, and the last time line with today's fans and inlet",
				p.summary.includes("IncreasedCooling -> OptimalCooling") && p.summary.includes(`the controller reads ${rule.ctrl_c} C or more`) && p.summary.includes("second host reboot WITHOUT asking, at any hour")
				&& p.summary.includes("can end before 21:30; otherwise, and in quiet hours, it is held to 09:00") && p.summary.includes("Last time (2026-12-10, by hand): backed out after 2 min at 70 C, 3 fans, inlet not recorded. Now: 3 fans, inlet 22 C."), p.summary);
			check("host_bios card: a pending push says what it is ('Touch ID needed: try a BIOS cooling setting (the host reboots)')", H.sent.some((s) => s.text === "Touch ID needed: try a BIOS cooling setting (the host reboots)"), J(H.sent));
			// The budget counts the ledger's measured cycles: three runs of 40 min make the card say about 40 min, latest 19:40.
			const L = biosWorld("hb-card-budget");
			L.clock.t = localAt(14, 10, 0);
			for (let i = 1; i <= 3; i++) appendBiosLedger(L.w.dir, { plan: `p-budgetrun000${i}`, setting: "ThermalConfig", from: "IncreasedCooling", to: "MaxCooling", started: `2026-12-1${i}T10:00:00Z`, ended: `2026-12-1${i}T11:00:00Z`, outcome: "ok", quiet_hours_backout: false, readings: [], cycle_s: [40 * 60], report: null });
			const q = await L.pp.create({ verb: "host_bios", args: { setting: "ThermalConfig", value: "OptimalCooling" }, key: "hb-card-2" });
			const lv: any = await L.pp.bios();
			check("host_bios card: the budget includes the ledger's cycle_s (3 x 40 min: about 40 min a cycle on the card; the live view's latest start before 19:40)", q.summary.includes("about 40 min") && lv.latest_start_today === "before 19:40", `${q.summary} | ${lv.latest_start_today}`);
		});

		await guarded("host_bios run ok", async () => {
			const H = biosWorld("hb-run-ok", { metrics: { query: () => [], names: () => [] } });
			const id = await approved(H);
			const s = await status(() => H.pp.execute(id));
			const lockKind = H.w.lock?.opts?.kind, lockVms = J(H.w.lock?.opts?.vms);
			const p = await settled(H, id);
			const log = readFileSync(join(H.w.dir, "plans", `${id}.log`), "utf8");
			const led = readBiosLedger(H.w.dir).find((r) => r.plan === id);
			check("host_bios execute: a maintenance lock naming the guests, then bios-apply.sh <setting> <value> <plan id>; BIOS_OK of this plan's value settles done; lock released",
				s === "ok" && lockKind === "maintenance" && lockVms === J(["lab-1", "sbx-a", "xo"]) && log.startsWith(`args 3 ThermalConfig OptimalCooling ${id}`) && p.status === "done" && !H.w.lock, J({ s, lockKind, st: p.status, log: log.slice(0, 80) }));
			check("host_bios ledger: one line: outcome ok, from/to, the READING lines (garbage, indented and invalid values dropped to null), cycle_s, a report with its verdict",
				!!led && led.outcome === "ok" && led.from === "IncreasedCooling" && led.to === "OptimalCooling" && J(led.readings) === J([[1765800000, 66, 60], [1765800030, null, 61], [1765800060, 67, null]])
				&& Array.isArray(led.cycle_s) && led.quiet_hours_backout === false && typeof led.report?.verdict === "string", J(led));
			check("host_bios pushes: the job's PUSH lines go out under 'BIOS experiment'", H.sent.some((x) => x.title === "BIOS experiment" && x.text.includes("BIOS experiment done")), J(H.sent));
			// (This stub ends before the first poll, so no kind change was needed; the lock kind case below drives one.)
			check("host_bios: any lock kind change named only this plan's holder", H.kinds.every(([h]) => h === `broker-plan:${id}`), J(H.kinds));
		});

		await guarded("host_bios outcomes", async () => {
			const out: Record<string, string> = {};
			for (const m of ["backed", "failed", "wrong", "okexit1"]) {
				const H = biosWorld(`hb-out-${m}`);
				H.mode(m);
				const id = await approved(H);
				await H.pp.execute(id);
				const p = await settled(H, id);
				const led = readBiosLedger(H.w.dir).find((r) => r.plan === id);
				out[m] = `${p.status} ${led?.outcome} ${led?.reason ?? "-"} ${H.w.lock ? "locked" : "free"}`;
			}
			check("host_bios settle: BACKED_OUT → failed, ledger backed_out (ctrl); FAILED → failed, ledger failed (patch); BIOS_OK of another value → failed; BIOS_OK with exit 1 → failed; the lock released each time",
				out.backed === "failed backed_out ctrl free" && out.failed === "failed failed patch free" && out.wrong.startsWith("failed failed") && out.okexit1 === "failed failed BIOS_OK with exit 1 free" && out.wrong.endsWith("free"), J(out));
		});

		await guarded("host_bios lock kind", async () => {
			const H = biosWorld("hb-kind");
			H.mode("steps");
			const id = await approved(H);
			await H.pp.execute(id);
			const until = async (f: () => boolean) => { for (let i = 0; i < 60 && !f(); i++) { await sleep(100); await H.pp.poll(); } return f(); };
			const job = await until(() => H.w.lock?.opts?.kind === "job");
			const n1 = H.kinds.length;
			await H.pp.poll(); await H.pp.poll();
			const repeat = H.kinds.length === n1; // the same kind is not written again at every poll
			writeFileSync(join(H.w.dir, "scripts", "go1"), "");
			const maint = await until(() => H.w.lock?.opts?.kind === "maintenance");
			const bAt = H.disk(id).bios?.backout_at;
			writeFileSync(join(H.w.dir, "scripts", "go2"), "");
			const p = await settled(H, id);
			check("host_bios lock: STEP watch-begin → job, STEP backout-begin → maintenance, each once, for this plan's holder only; the back-out's start is recorded",
				job && maint && repeat && J(H.kinds) === J([[`broker-plan:${id}`, "job"], [`broker-plan:${id}`, "maintenance"]]) && typeof bAt === "string" && p.status === "failed", J({ job, maint, repeat, kinds: H.kinds, bAt }));
			// Another verb's job printing the same words changes no lock kind.
			const M = biosWorld("hb-kind-maint");
			const mp = await M.pp.create({ verb: "host_maintenance", args: { mode: "reboot", reason: "fit a fan" }, key: "hb-kind-m1" });
			await M.pp.approve(mp.id, M.signFor(mp.id));
			await M.pp.execute(mp.id);
			const mpd = await settled(M, mp.id);
			check("host_bios lock: a host_maintenance job's 'STEP watch-begin' line changes no lock kind", mpd.status === "done" && M.kinds.length === 0, J({ st: mpd.status, kinds: M.kinds }));
		});

		await guarded("host_bios in-lock", async () => {
			const H = biosWorld("hb-inlock");
			const id = await approved(H);
			H.bs.active = "OptimalCooling"; H.bs.pending = "OptimalCooling"; // someone set it by hand since the card
			const s = await status(() => H.pp.execute(id));
			const d1 = H.disk(id);
			const H2 = biosWorld("hb-inlock-guest");
			const id2 = await approved(H2);
			H2.w.src.push({ name: "lab-new", uuid: "u-new2", power_state: "Running", ip: null, tags: [], distro: null });
			const s2 = await status(() => H2.pp.execute(id2));
			const H3 = biosWorld("hb-inlock-via");
			const id3 = await approved(H3);
			H3.edit(id3, (j: any) => { j.decision.via = "policy"; });
			const s3 = await status(() => H3.pp.execute(id3));
			check("host_bios in the lock: the live read again (value now active → denied), a guest not on the card → denied, a non-passkey approval → denied; nothing started, lock free",
				s === "409" && d1.status === "denied" && !d1.job && !H.w.lock && s2 === "409" && H2.disk(id2).status === "denied" && !H2.w.lock && s3 === "409" && !H3.disk(id3).job, J({ s, st: d1.status, s2, s3 }));
		});

		await guarded("host_bios latest start", async () => {
			// 20:45 local: not quiet hours, but 20:45 + 2 x 20 min + 30 min ends 21:55: held to 09:00 (latest start).
			const H = biosWorld("hb-late", { quiet: true });
			H.clock.t = localAt(14, 20, 45);
			const id = await approved(H);
			const d0 = H.disk(id);
			const s = await status(() => H.pp.execute(id));
			const heldView = (H.pp.get(id) as any).held;
			check("host_bios latest start: the view says why it is held ('held until 09:00 (would not end before 21:30)')", heldView === "held until 09:00 (would not end before 21:30)", String(heldView));
			check("host_bios latest start: approved at 20:45 it is held (still approved, no lock, no job) to 09:00 with the latest-start reason",
				d0.status === "approved" && d0.held_until === new Date(localAt(15, 9, 0)).toISOString() && /latest start/.test(String(d0.hold_reason)) && s === "423" && !H.w.lock && !H.disk(id).job, J({ st: d0.status, h: d0.held_until, r: d0.hold_reason, s }));
			// 09:00 the next day: the broker starts it itself (12 h 15 min after the hold: within the bios hold bound).
			H.clock.t = localAt(15, 9, 0);
			await H.pp.poll();
			const p = await settled(H, id);
			check("host_bios latest start: at 09:00 the broker starts it with every check again, and it runs", p.status === "done" && !!p.job, J({ st: p.status }));
			// A hold longer than quiet hours' own 12.5 h bound (approved 20:20 with a 40 min budget: held 12 h 40 min) is honoured.
			const L = biosWorld("hb-late-long", { quiet: true });
			for (let i = 1; i <= 3; i++) appendBiosLedger(L.w.dir, { plan: `p-longrun0000${i}`, setting: "ThermalConfig", from: "IncreasedCooling", to: "MaxCooling", started: `2026-12-1${i}T10:00:00Z`, ended: `2026-12-1${i}T11:00:00Z`, outcome: "ok", quiet_hours_backout: false, readings: [], cycle_s: [40 * 60], report: null });
			L.clock.t = localAt(14, 20, 20);
			const lid = await approved(L);
			L.clock.t = localAt(15, 9, 0);
			await L.pp.poll();
			const lp = await settled(L, lid);
			check("host_bios latest start: a 12 h 40 min hold (longer than quiet hours' 12.5 h bound) still starts at 09:00 instead of lapsing", lp.status === "done", J({ st: lp.status, lapsed: lp.lapsed }));
			// The lapse: the broker missed 09:00 by more than the run window (the Mac asleep): expired with ONE push.
			const X = biosWorld("hb-late-lapse", { quiet: true });
			X.clock.t = localAt(14, 20, 45);
			const xid = await approved(X);
			X.clock.t = localAt(15, 9, 50);
			await X.pp.poll();
			const xp = X.disk(xid);
			const lapsePush = X.sent.filter((m) => m.title === "BIOS experiment" && m.text.includes("not started at 09:00: it lapsed"));
			check("host_bios latest start: a hold that lapses (09:50, past the 45 min run window) expires with one push under 'BIOS experiment'", xp.status === "expired" && lapsePush.length === 1 && !xp.job, J({ st: xp.status, sent: X.sent }));
			// 10:00: no hold at all.
			const E = biosWorld("hb-early", { quiet: true });
			E.clock.t = localAt(14, 10, 0);
			const eid = await approved(E);
			const ed = E.disk(eid);
			await E.pp.execute(eid);
			const ep = await settled(E, eid);
			check("host_bios latest start: approved at 10:00 it is not held and runs at once", ed.held_until === undefined && ep.status === "done", J({ h: ed.held_until, st: ep.status }));
		});

		await guarded("host_bios resume", async () => {
			// TERM (exit 143) with no final line and a state file (phase watch): resumed with the same arguments under a new
			// maintenance lock; the second run ends BIOS_OK: done. At 23:00 with quiet hours enforced: a resume (here of the
			// watch; a back-out the same way) is never held by quiet hours.
			const H = biosWorld("hb-resume", { quiet: true });
			H.mode("term");
			H.clock.t = localAt(14, 10, 0);
			const id = await approved(H);
			await H.pp.execute(id);
			H.clock.t = localAt(14, 23, 0);
			await settled(H, id);
			const mid = H.disk(id);
			const p = await settled(H, id, 1);
			const r1 = existsSync(join(H.w.dir, "plans", `${id}.r1.log`)) ? readFileSync(join(H.w.dir, "plans", `${id}.r1.log`), "utf8") : "";
			const led = readBiosLedger(H.w.dir).find((r) => r.plan === id);
			check("host_bios resume: exit 143 without a final line → resuming (run 1, the same command under a maintenance lock, at 23:00: never held), then done",
				(mid.status === "resuming" || mid.status === "done") && mid.resumes === 1 && mid.held_until === undefined && r1.startsWith(`args 3 ThermalConfig OptimalCooling ${id}`) && p.status === "done" && !H.w.lock, J({ mid: mid.status, res: mid.resumes, st: p.status, r1: r1.slice(0, 60) }));
			check("host_bios resume: the ledger holds the readings of both runs", !!led && led.readings.length === 3 && led.outcome === "ok", J(led?.readings));
			// A SIGKILL (exit 137, no final line) with the state in the watch: resumed too (never a silent "failed").
			const K = biosWorld("hb-resume-kill9");
			K.mode("kill9");
			const kid = await approved(K);
			await K.pp.execute(kid);
			await settled(K, kid);
			const kmid = K.disk(kid);
			const kp = await settled(K, kid, 1);
			check("host_bios resume: a job killed (exit 137, no final line) in the watch is resumed, not settled failed; then done",
				kmid.status === "resuming" && kmid.resumes === 1 && existsSync(join(K.w.dir, "plans", `${kid}.exit`)) && readFileSync(join(K.w.dir, "plans", `${kid}.exit`), "utf8").trim() === "137" && kp.status === "done",
				J({ mid: kmid.status, res: kmid.resumes, st: kp.status }));
			// A back-out interrupted at 23:00 with quiet hours enforced: resumed at once (Ruling D), never held.
			const Bo = biosWorld("hb-resume-backout", { quiet: true });
			Bo.mode("backout");
			Bo.clock.t = localAt(14, 10, 0);
			const bid = await approved(Bo);
			await Bo.pp.execute(bid);
			Bo.clock.t = localAt(14, 23, 0);
			await settled(Bo, bid);
			const bmid = Bo.disk(bid);
			const bp = await settled(Bo, bid, 1);
			const bled = readBiosLedger(Bo.w.dir).find((r) => r.plan === bid);
			check("host_bios resume: a back-out interrupted at 23:00 (quiet hours on) resumes at once, never held; it ends backed out and the ledger says the back-out began in quiet hours",
				bmid.resumes === 1 && bmid.held_until === undefined && bp.status === "failed" && bled?.outcome === "backed_out" && bled?.quiet_hours_backout === true, J({ mid: bmid.status, res: bmid.resumes, st: bp.status, led: bled && { o: bled.outcome, q: bled.quiet_hours_backout } }));
			// A state file of another value than the approved one: failed, emergency push, nothing re-run.
			const Wr = biosWorld("hb-resume-wrong");
			Wr.mode("termwrong");
			const wid = await approved(Wr);
			await Wr.pp.execute(wid);
			const wp = await settled(Wr, wid);
			check("host_bios resume: a state file recording another setting or value is not resumed: failed with the reason, an emergency push, lock free",
				wp.status === "failed" && !wp.resumes && /not the approved ThermalConfig OptimalCooling/.test(String(wp.result?.error)) && Wr.sent.some((m) => m.prio === 2 && m.title === "BIOS experiment") && !Wr.w.lock, J({ st: wp.status, r: wp.result, res: wp.resumes }));
			// Final review item 10: the mismatch has its own fixed push text, not the "unreadable" one.
			check("host_bios resume: the mismatch push says the state file recorded a different setting or value (not 'unreadable')",
				Wr.sent.some((m) => m.prio === 2 && m.text === "BIOS experiment interrupted and its state file recorded a different setting or value: not resumed; look at the host and the BIOS")
				&& !Wr.sent.some((m) => /unreadable/.test(m.text)), J(Wr.sent));
			// No state file: the job died at its gates (nothing changed): interrupted, one normal push.
			const N = biosWorld("hb-resume-nostate");
			N.mode("termnostate");
			const nid = await approved(N);
			await N.pp.execute(nid);
			const np = await settled(N, nid);
			check("host_bios resume: exit 143 with no state file → interrupted (nothing had changed) with one push; ledger outcome failed",
				np.status === "interrupted" && N.sent.filter((m) => m.title === "BIOS experiment").length === 1 && !N.w.lock && readBiosLedger(N.w.dir).find((r) => r.plan === nid)?.outcome === "failed", J({ st: np.status, sent: N.sent }));
			// An unreadable state file: interrupted with an emergency push (the host may be on the trial value, unwatched).
			const U = biosWorld("hb-resume-bad");
			U.mode("termnostate");
			const uid = await approved(U);
			mkdirSync(join(U.w.dir, "bios"), { recursive: true, mode: 0o700 });
			writeFileSync(join(U.w.dir, "bios", `${uid}.state.json`), "{torn", { mode: 0o600 });
			await U.pp.execute(uid);
			const up = await settled(U, uid);
			check("host_bios resume: an unreadable state file → interrupted with an emergency push", up.status === "interrupted" && U.sent.some((m) => m.prio === 2 && m.title === "BIOS experiment"), J({ st: up.status, sent: U.sent }));
			check("host_bios resume: the unreadable state file keeps its own push text", U.sent.some((m) => m.text === "BIOS experiment interrupted and its state file is unreadable: look at the host and the BIOS"), J(U.sent));
		});

		await guarded("host_bios stop", async () => {
			const H = biosWorld("hb-stop");
			H.mode("stop");
			const id = await approved(H);
			await H.pp.execute(id);
			await logHas(H, id, "watch-begin");
			const v = H.pp.stop(id, "owner");
			const p = await settled(H, id);
			const led = readBiosLedger(H.w.dir).find((r) => r.plan === id);
			check("host_bios stop: the owner's Stop reaches bios-apply.sh (SIGUSR1); the job backs out (stop) and the plan settles failed, ledger backed_out (stop)",
				typeof (v as any).stop?.pid === "number" && p.status === "failed" && led?.outcome === "backed_out" && led?.reason === "stop", J({ stop: (v as any).stop, st: p.status, led: led?.outcome }));
		});

		await guarded("host_bios start guests", async () => {
			// A bios plan whose newest cycle file (backout-1) ended failed with its guests held: the broker proposes the
			// "start guests" card for it; the card names the cycle file; approved, host-maintenance.sh gets it as a 4th argument.
			const H = biosWorld("hb-gu");
			const CYC = "p-hmfixture0001"; // the fixtures' plan id
			fakePlan(H, CYC, "host_bios", "failed", { resolved: { setting: "ThermalConfig", value: "OptimalCooling", from: "IncreasedCooling", guests: [] } });
			const bd = join(H.w.dir, "bios");
			mkdirSync(bd, { recursive: true, mode: 0o700 }); chmodSync(bd, 0o700);
			copyFileSync(join(FIX, "m-done.json"), join(bd, `${CYC}.experiment.json`)); chmodSync(join(bd, `${CYC}.experiment.json`), 0o600);
			copyFileSync(join(FIX, "m-failed.json"), join(bd, `${CYC}.backout-1.json`)); chmodSync(join(bd, `${CYC}.backout-1.json`), 0o600);
			await H.pp.poll();
			const cyc = H.disk(CYC);
			const card = cyc.guests_up_plan ? H.disk(cyc.guests_up_plan) : null;
			check("host_bios start guests: a held bios cycle gets the start-guests card (host_guests_up {plan}), resolved naming the newest cycle file, the card naming the BIOS experiment",
				!!card && card.verb === "host_guests_up" && card.args.plan === CYC && card.resolved.cycle_file === "backout-1" && J(card.resolved.guests) === J(["guest-zeta", "guest-alpha", "guest-gw", "guest-xo"])
				&& /BIOS experiment/.test(card.summary), J({ card: card && { r: card.resolved, s: card.summary } }));
			if (card) {
				await H.pp.approve(card.id, H.signFor(card.id));
				await H.pp.execute(card.id);
				const g = await settled(H, card.id);
				const log = readFileSync(join(H.w.dir, "plans", `${card.id}.log`), "utf8");
				check("host_bios start guests: the job runs host-maintenance.sh guests-up <bios plan> <card plan> backout-1", g.status === "done" && log.startsWith(`args 4  guests-up ${CYC} ${card.id} backout-1`), log.slice(0, 100).replace(/\n/g, " | "));
			}
			// A bios cycle that ended done (guests up) gets no card; an unheld failure neither.
			const D = biosWorld("hb-gu-done");
			fakePlan(D, CYC, "host_bios", "done", { resolved: { setting: "ThermalConfig", value: "OptimalCooling", guests: [] } });
			mkdirSync(join(D.w.dir, "bios"), { recursive: true, mode: 0o700 }); chmodSync(join(D.w.dir, "bios"), 0o700);
			copyFileSync(join(FIX, "m-done.json"), join(D.w.dir, "bios", `${CYC}.experiment.json`)); chmodSync(join(D.w.dir, "bios", `${CYC}.experiment.json`), 0o600);
			await D.pp.poll();
			check("host_bios start guests: a bios cycle that ended done gets no card", !D.disk(CYC).guests_up_plan);
			// host_guests_up {plan} accepts a bios plan by hand too.
			const s = await status(() => H.pp.create({ verb: "host_guests_up", args: { plan: CYC }, key: "hb-gu-hand" }));
			check("host_bios start guests: host_guests_up { plan } accepts a host_bios plan id", s === "ok", s);
		});

		await guarded("host_bios live script (scriptSearch)", async () => {
			// Final review item 7: a `$( )` subshell of bios-apply.sh shares its argv. pickScriptPid takes the outermost match
			// (parent not itself a match), lowest pid only among those; a match filtered out by time still counts as a parent.
			check("pickScriptPid: the outermost match wins over a lower-pid subshell; lowest pid among outermost; none → null; a cycle → lowest",
				pickScriptPid([{ pid: 4100, ppid: 4200 }, { pid: 4200, ppid: 1 }, { pid: 4300, ppid: 4200 }]) === 4200
				&& pickScriptPid([{ pid: 900, ppid: 1 }, { pid: 800, ppid: 1 }]) === 800 && pickScriptPid([]) === null
				&& pickScriptPid([{ pid: 7, ppid: 8 }, { pid: 8, ppid: 7 }]) === 7
				&& pickScriptPid([{ pid: 4100, ppid: 4200 }], [4200, 4100]) === 4100 /* the only candidate left */
				&& pickScriptPid([{ pid: 4100, ppid: 4200 }, { pid: 4500, ppid: 1 }], [4200]) === 4500);
			// Through the broker with a fake ps listing (psCmd): the job's wrapper is gone, its script lives as pid 4200 with a
			// subshell 4100 (lower pid, same argv). The lock must be pointed at 4200, never at the subshell.
			const id = "p-hbliveps0001";
			const fakePs = (dir: string) => {
				const f = join(dir, "scripts", "fake-ps");
				const cmd = `zsh ${join(dir, "scripts", "bios-apply.sh")} ThermalConfig OptimalCooling ${id}`;
				writeFileSync(f, `#!/bin/zsh
if [[ "$*" == *"pid=,ppid=,lstart=,command="* ]]; then
`
					+ `  print -r -- " 4100  4200 Mon Dec 14 10:00:05 2026 ${cmd}"
  print -r -- " 4200     1 Mon Dec 14 10:00:00 2026 ${cmd}"
`
					+ `  print -r -- " 4300  4200 Mon Dec 14 10:00:06 2026 ${cmd}"
  print -r -- " 4400     1 Mon Dec 14 10:00:00 2026 zsh -c grep ${id}"
  exit 0
fi
exec /bin/ps "$@"
`);
				chmodSync(f, 0o755);
				return f;
			};
			mkdirSync(join(root, "hb-liveps", "scripts"), { recursive: true });
			const H2 = biosWorld("hb-liveps", { extra: { psCmd: fakePs(join(root, "hb-liveps")) } });
			fakePlan(H2, id, "host_bios", "executing", { resolved: { setting: "ThermalConfig", value: "OptimalCooling", from: "IncreasedCooling", guests: [] },
				job: { pid: 999_999, started: new Date().toISOString(), log: join(H2.w.dir, "plans", `${id}.log`), exitFile: join(H2.w.dir, "plans", `${id}.exit`) } });
			H2.w.lock = { holder: `broker-plan:${id}`, pid: 999_999, opts: { kind: "maintenance" } };
			await H2.pp.poll();
			const after = H2.disk(id);
			check("host_bios live script: with the wrapper gone, the lock is pointed at the outermost bios-apply.sh (4200), not its lower-pid subshell (4100); the plan is kept",
				after.status === "executing" && H2.w.lock?.pid === 4200, J({ st: after.status, lock: H2.w.lock }));
		});

		await guarded("host_bios start guests: the card's BIOS words", async () => {
			// Final review item 1: the note on a start-guests card after a host_bios cycle, for each kind of cycle file.
			const st = (over: Partial<BiosJobState> = {}): BiosJobState => ({ phase: "done", previous: "IncreasedCooling", setting: "ThermalConfig", value: "OptimalCooling", watch_started: null, backout_reason: null, final: null, ...over });
			const e1 = biosGuestsUpNote("experiment", st({ final: "BIOS_FAILED dom0-timeout dom0 did not come back; the previous value IncreasedCooling was set pending again (it applies at the next reboot)" }));
			check("start-guests BIOS note (experiment, final says pending): trial value probably ACTIVE, previous set pending for the next reboot, a host_maintenance reboot needed, the job's code",
				/trial value OptimalCooling is probably ACTIVE/.test(e1) && /The previous value IncreasedCooling was set pending \(the job's last line says so\): it applies only at the next reboot/.test(e1)
				&& /run a host maintenance reboot \(host_maintenance reboot\) to apply IncreasedCooling/.test(e1) && /last recorded: BIOS_FAILED dom0-timeout\./.test(e1), e1);
			const e2 = biosGuestsUpNote("experiment", st({ final: "BIOS_FAILED dom0-timeout x; WARNING the previous value IncreasedCooling could not be set pending (403): set it back by hand" }));
			check("start-guests BIOS note (experiment, final says NOT pending): says so and asks for it by hand", /could NOT be set pending/.test(e2) && !/was set pending/.test(e2), e2);
			const e3 = biosGuestsUpNote("experiment", st({ phase: "experiment", final: null }));
			check("start-guests BIOS note (experiment, no final line): neutral on pending (it may well not be), check the pending value before any reboot; phase named",
				/Nothing the job recorded says whether the previous value IncreasedCooling is pending/.test(e3) && /Check the pending value first/.test(e3) && /Only when it reads IncreasedCooling, run a host maintenance reboot/.test(e3)
				&& !/to apply IncreasedCooling/.test(e3) && /phase experiment, no final line/.test(e3), e3);
			const e4 = biosGuestsUpNote("experiment", null);
			check("start-guests BIOS note (no state file): no doubled words, nothing claimed as pending, check before any reboot",
				!/value the (trial|previous) value/i.test(e4) && /Nothing the job recorded says whether the previous value is pending/.test(e4) && /Check the pending value first/.test(e4) && /cannot be read/.test(e4) && !/was set pending/.test(e4), e4);
			const b1 = biosGuestsUpNote("backout-2", st({ phase: "done", final: "BIOS_FAILED backout-dom0-timeout dom0 did not come back" }));
			check("start-guests BIOS note (backout-2): the previous value may already be active, the job's last record, check and reboot if needed",
				/back-out cycle 2/.test(b1) && /previous value IncreasedCooling may already be active/.test(b1) && /last recorded: BIOS_FAILED backout-dom0-timeout\./.test(b1)
				&& /if it is not IncreasedCooling, run a host maintenance reboot/.test(b1), b1);
			// Final review item 5: the cycle file of an XO- or health-failed ending carries rc 3 on its `failed` line (bios-apply.sh);
			// the broker's TypeScript reader (readCycleStateAt, used for the start-guests card and the A1 wait's guests) must accept it.
			{
				const R = join(root, "hb-rc3");
				mkdirSync(R, { recursive: true, mode: 0o700 }); chmodSync(R, 0o700);
				const name = "p-hmfixture0001.experiment.json";
				copyFileSync(join(FIX, "m-guests_up.json"), join(R, name)); chmodSync(join(R, name), 0o600);
				const w = spawnSync("/usr/bin/python3", ["-I", join(HERE, "../../xcpng-migration/scripts/lib/cycle-state.py"), "step", join(R, name), "failed", "guests_held=0", "rc=3"], { encoding: "utf8" });
				const rr = readCycleStateAt(R, name, "p-hmfixture0001", "bios");
				const lastLine = JSON.parse(readFileSync(join(R, name), "utf8").trim().split("\n").pop() ?? "{}");
				check("cycle file: a `failed guests_held=0 rc=3` line written by cycle-state.py is read by maintenance.ts readCycleStateAt (last step failed, rc kept in the file)",
					w.status === 0 && rr.ok && rr.st.last === "failed" && lastLine.rc === 3 && lastLine.guests_held === false, J({ w: w.stdout + w.stderr, rr }));
			}
			// Through the broker: a held experiment cycle with the job's state file.
			const H = biosWorld("hb-gu-note");
			const CYC = "p-hmfixture0001";
			fakePlan(H, CYC, "host_bios", "failed", { resolved: { setting: "ThermalConfig", value: "OptimalCooling", from: "IncreasedCooling", guests: [] } });
			const bd = join(H.w.dir, "bios");
			mkdirSync(bd, { recursive: true, mode: 0o700 }); chmodSync(bd, 0o700);
			copyFileSync(join(FIX, "m-failed.json"), join(bd, `${CYC}.experiment.json`)); chmodSync(join(bd, `${CYC}.experiment.json`), 0o600);
			writeFileSync(join(bd, `${CYC}.state.json`), J({ v: 1, plan: CYC, setting: "ThermalConfig", value: "OptimalCooling", previous: "IncreasedCooling", phase: "done", patched: true, watch_started: null,
				backout_reason: null, backout_patched: false, backout_attempt: 0, ctrl_slot: 4, final: "BIOS_FAILED dom0-timeout dom0 did not come back; the previous value IncreasedCooling was set pending again (it applies at the next reboot)", code: 1 }) + "\n", { mode: 0o600 });
			await H.pp.poll();
			const cyc = H.disk(CYC);
			const card = cyc.guests_up_plan ? H.disk(cyc.guests_up_plan) : null;
			check("host_bios start guests: the experiment cycle's card says the trial value is probably ACTIVE, the previous one pending, and a host_maintenance reboot is needed",
				!!card && card.resolved.cycle_file === "experiment" && /OptimalCooling is probably ACTIVE/.test(card.summary) && /IncreasedCooling was set pending/.test(card.summary)
				&& /host_maintenance reboot/.test(card.summary) && /Approval starts it at once/.test(card.summary), card?.summary ?? "no card");
		});

		await guarded("host_bios status view", async () => {
			const H = biosWorld("hb-view");
			H.clock.t = localAt(14, 10, 0);
			appendBiosLedger(H.w.dir, { plan: "p-viewrun000001", setting: "ThermalConfig", from: "IncreasedCooling", to: "MaxCooling", started: "2026-12-12T10:00:00Z", ended: "2026-12-12T11:00:00Z", outcome: "ok", quiet_hours_backout: false, readings: [], cycle_s: [], report: null });
			H.mode("steps");
			const id = await approved(H);
			await H.pp.execute(id);
			await logHas(H, id, "watch-begin");
			const v: any = await H.pp.bios();
			writeFileSync(join(H.w.dir, "scripts", "go1"), ""); writeFileSync(join(H.w.dir, "scripts", "go2"), "");
			await settled(H, id);
			check("GET /v1/bios: active and pending, the catalogue, the running plan with its phase, watch start and readings, the experiments (seed once + ledger, newest first, at most 10), the budget and today's latest start",
				v.active === "IncreasedCooling" && v.pending === "IncreasedCooling" && J(v.catalogue?.ThermalConfig?.values) === J(["OptimalCooling", "IncreasedCooling", "MaxCooling"])
				&& v.running?.plan === id && Array.isArray(v.running?.readings_tail) && "watch_started" in v.running && (v.running.watch_started === null || Number.isSafeInteger(v.running.watch_started)) && v.experiments.length === 3 && v.experiments[0].plan === "p-viewrun000001"
				&& v.experiments.filter((r: any) => r.plan === HAND_RUNS[0].plan).length === 1 && v.budget_ms === 20 * MIN && v.latest_start_today === "before 20:20", J(v).slice(0, 600));
			const F = biosWorld("hb-view-fail");
			F.bs.fail = true;
			const fv: any = await F.pp.bios();
			check("GET /v1/bios: an unreadable BIOS shows null values and the reason, never a guess", fv.active === null && fv.pending === null && typeof fv.read_error === "string" && !fv.running, J(fv).slice(0, 300));
		});
	} finally { rmSync(root, { recursive: true, force: true }); }
}
