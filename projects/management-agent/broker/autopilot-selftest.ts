// autopilot-selftest.ts: the autopilot's triggers, preconditions, limits and breaker with synthetic host state
// (PHASE8.md 8b). Called from broker.ts --selftest. Never touches the host or the live state directory.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAutopilot, failedTargetsFromPatchLog, failedVmsFromPatchLog, krScript, parseKr, unattendedPatchRefusal } from "./autopilot.ts";
import { BINDING_OLD } from "./plans.ts";

export async function autopilotSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const NOW = Date.parse("2026-12-02T11:00:00Z");
	const kr = parseKr(["KR|lab-rhel|u-z|halted|os:rocky||Dec  2 10:40:01|20261202T09:00:00Z", "KR|xo|u-x|running||192.0.2.8||", "KR|ghost|-|missing||||"].join("\n"), NOW);
	check("autopilot: parses dom0 state, the XAPI audit time of an API shutdown and the last start", kr.length === 3 && kr[0].apiShutdownAt === Date.parse("Dec 2 10:40:01 2026") && kr[0].startedAt === Date.parse("2026-12-02T09:00:00Z") && kr[1].ip === "192.0.2.8" && kr[2].power === "missing");
	check("autopilot: the dom0 script refuses names with quotes", !krScript(["ok-vm", "bad'name"]).includes("bad'name"));
	// E084: every use of a name in the dom0 script is a single-quoted literal, so shell syntax that the name filter lets
	// through ($, backticks, double quotes) is printed, never run. The script runs here under a local bash with a stub
	// `xe` (nothing reaches dom0): a name "…ghost…" is missing, any other exists and is running.
	const krRun = (names: string[]) => spawnSync("/bin/bash", ["-c", 'xe() { case "$*" in *ghost*vm-list*|*vm-list*ghost*) echo "";; *vm-list*) echo u-1;; *power-state*) echo running;; *) echo "";; esac; }\n' + krScript(names)], { encoding: "utf8" }).stdout;
	const inj = krRun(["lab-$(echo RAN)", "ghost-`echo RAN`"]);
	check("autopilot: a VM name is never run as shell code in the dom0 script (both branches)", inj.includes("KR|lab-$(echo RAN)|u-1|running|") && inj.includes("KR|ghost-`echo RAN`|-|missing|") && !inj.includes("|RAN") && !/-RAN\|/.test(inj), inj);

	// E022: dom0 turns the audit stamp into epoch seconds in ITS OWN zone (date -d), so the Mac's zone never shifts a
	// deliberate shutdown; the epoch wins over the text. A stamp that comes out in the future is last year's.
	const e1 = Date.parse("2026-12-02T09:40:01Z") / 1000;
	const kz = parseKr([`KR|a|u-a|halted||| Dec  2 10:40:01|20261202T09:00:00Z|${e1}`, `KR|b|u-b|halted|||Dec 31 23:59:00||${Date.parse("2027-12-31T23:59:00Z") / 1000}`].join("\n"), Date.parse("2027-01-01T00:05:00Z"));
	check("autopilot: the audit time comes from dom0's epoch, not the Mac's zone", kz[0]?.apiShutdownAt === e1 * 1000, String(kz[0]?.apiShutdownAt));
	check("autopilot: an audit epoch in the future (no year in the log) is taken a year earlier", kz[1]?.apiShutdownAt === Date.parse("2026-12-31T23:59:00Z"), String(kz[1]?.apiShutdownAt));
	const krDate = spawnSync("/bin/bash", ["-c", 'xe() { case "$*" in *vm-list*) echo u-1;; *power-state*) echo halted;; *) echo "";; esac; }\ngrep() { case "$1" in -h) echo "Dec  2 10:40:01 host xapi: audit";; esac; }\ndate() { [ "$1" = -d ] && echo 1764668401; }\n' + krScript(["lab-a"])], { encoding: "utf8" }).stdout;
	check("autopilot: the dom0 script prints the audit stamp's epoch as the last field", parseKr(krDate, NOW)[0]?.apiShutdownAt === 1764668401_000, krDate);

	const dir = mkdtempSync(join(tmpdir(), "vmh000-autopilot-selftest-"));
	try {
		const cfgFile = join(dir, "remediation.json");
		writeFileSync(cfgFile, JSON.stringify({ keep_running: { a: { probe: 22 }, b: { probe: 22 }, c: { probe: 443 } }, services: { a: ["nginx.service"] },
			start_grace_min: 10, reboot_after_min: 15, snapshot_max_age_days: 14, patch_retry_hours: [10, 20] }));
		let now = NOW;
		let host: Record<string, { power: string; tags?: string; ip?: string; audit?: string; started?: string }> = {};
		let up: Record<string, boolean> = {}, failed: string[] = [], backups: any[] = [], snaps: any[] = [], patchF: { month: string; vms: string[]; uuids?: Record<string, string | undefined> } = { month: "", vms: [] as string[] };
		// F37: what XO shows for a VM now (uuid, tags), and the uuid the monthly run patched (by default the same: a fake
		// uuid made from the name, so the tests written before F37 run unchanged).
		const fakeUuid = (vm: string) => `00000000-0000-4000-8000-${Buffer.from(vm).toString("hex").padStart(12, "0").slice(-12)}`;
		let vmNow: Record<string, { uuid?: string; tags?: string[] }> = {}, withdrawn: string[] = [];
		let plans: { verb: string; args: any; key: string; by: string }[] = [], statusOf: Record<string, string> = {}, lockBusy = false;
		// Like plans.ts createInternal + execute: a key made while the lock was busy keeps its approved plan, and that
		// plan lapses (status expired, execute answers 409) once it has waited more than 45 min (RUN_WINDOW_MS).
		let xoDown = false;
		let waiting: Record<string, number> = {}, dom0Down = false, lockFollowsPlans = false, failUuids: string[] = [];
		// W0.3: keys whose approved plan dates from before content-bound approvals: execute refuses it as plans.ts does.
		let oldBinding: string[] = [];
		const deps = {
			stateDir: dir, configFile: cfgFile, now: () => now,
			dom0: async () => { if (dom0Down) throw new Error("dom0: ssh: connect timed out"); return Object.entries(host).map(([n, h]) => `KR|${n}|u-${n}|${h.power}|${h.tags ?? ""}|${h.ip ?? ""}|${h.audit ?? ""}|${h.started ?? ""}`).join("\n"); },
			probe: async (ip: string) => up[ip] ?? false,
			failedUnits: async () => failed, backupState: async () => backups, agentSnapshots: async () => snaps,
			patchFailed: async () => ({ ...patchF, uuids: patchF.uuids ?? Object.fromEntries(patchF.vms.map((v) => [v, fakeUuid(v)])) }),
			// Like broker.ts vmByName: 404 for a name that is no VM, 502 when XO cannot be asked.
			patchVmOf: async (vm: string) => { if (xoDown) { const e: any = new Error("XO API call failed (exit 1)"); e.status = 502; throw e; } if (vm === "gone-vm") { const e: any = new Error("no VM called gone-vm"); e.status = 404; throw e; } if (vm === "twin-vm") { const e: any = new Error("more than one VM is called twin-vm"); e.status = 409; throw e; }
				return { os: "linux" as const, uuid: vmNow[vm]?.uuid ?? fakeUuid(vm), tags: vmNow[vm]?.tags ?? [] }; },
			withdrawPatchPlans: async (vm: string) => { withdrawn.push(vm); return 1; },
			runPlan: async (verb: string, args: any, _s: string, key: string, by: string) => {
				if (oldBinding.includes(key)) { const e: any = new Error(`plan p-old refused: ${BINDING_OLD}`); e.status = 409; throw e; }
				if (waiting[key] !== undefined && now - waiting[key] > 45 * 60_000) { const e: any = new Error("plan p-lapsed is expired; only an approved plan runs"); e.status = 409; throw e; }
				if (lockBusy || (lockFollowsPlans && Object.values(statusOf).includes("executing"))) { waiting[key] ??= now; const e: any = new Error("operation lock: busy"); e.status = 423; throw e; }
				delete waiting[key];
				if (failUuids.includes(args?.uuid)) { const e: any = new Error("XO: snapshot call failed"); e.status = 502; throw e; }
				const id = `p-${plans.length}`; plans.push({ verb, args, key, by }); statusOf[id] = "executing"; return { id, status: "executing" };
			},
			planStatus: (id: string) => statusOf[id], busy: async () => ({ all: false, vms: [] as string[] }),
			logmd: async (t: string) => { logs.push(t); }, notify: async () => {},
		};
		let logs: string[] = [];
		const fresh = () => { rmSync(join(dir, "autopilot-state.json"), { force: true }); plans = []; statusOf = {}; waiting = {}; return createAutopilot(deps); };
		const verbs = () => plans.map((p) => `${p.verb}:${p.args.vm ?? p.args.job ?? p.args.uuid}`);

		// start: deliberate (API shutdown in the last 24 h) is left alone; halted by itself waits the grace time, then starts.
		host = { a: { power: "halted", audit: "Dec  2 10:40:01", started: "20261202T09:00:00Z" }, b: { power: "running", ip: "198.51.100.2" }, c: { power: "running", ip: "198.51.100.3" } };
		up = { "198.51.100.2": true, "198.51.100.3": true };
		let ap = fresh(); await ap.tick(); now += 11 * 60_000; await ap.tick();
		check("autopilot start: a VM shut down through XO/xe after its last start is NOT restarted", plans.length === 0);
		host.a = { power: "halted", audit: "Dec  2 08:00:01", started: "20261202T09:00:00Z" };
		ap = fresh(); now = NOW; await ap.tick(); now += 11 * 60_000; await ap.tick();
		check("autopilot start: an API shutdown BEFORE the last start does not count (the guest halted by itself later)", verbs().join() === "rb_start:a");
		now = NOW;
		host.a = { power: "halted" };
		ap = fresh(); await ap.tick();
		check("autopilot start: a VM that halted by itself is announced, not started at once", plans.length === 0);
		now += 11 * 60_000; await ap.tick();
		check("autopilot start: it is started after the grace time", verbs().join() === "rb_start:a" && /policy/.test(plans[0].by));
		host.a = { power: "halted", tags: "maintenance" };
		ap = fresh(); now = NOW; await ap.tick(); now += 11 * 60_000; await ap.tick();
		check("autopilot start: a VM tagged maintenance is left alone", plans.length === 0);
		host.a = { power: "halted", tags: "contained" };
		ap = fresh(); now = NOW; await ap.tick(); now += 11 * 60_000; await ap.tick();
		check("autopilot start: a contained VM is never started", plans.length === 0);
		// Roadmap 2.7 (R4): a restore-test copy (tag alone, without the maintenance tag the restore job also adds) that
		// carries a keep-running name is never started, and when running and silent is never probed or rebooted.
		host.a = { power: "halted", tags: "restore-test" };
		ap = fresh(); now = NOW; await ap.tick(); now += 11 * 60_000; await ap.tick();
		const rstStart = plans.length;
		host.a = { power: "running", ip: "198.51.100.1", tags: "restore-test" };
		up = { "198.51.100.1": true, "198.51.100.2": true, "198.51.100.3": true };
		// Every probe is recorded for this case (the stub is swapped and put back): the copy's address is never asked.
		const plainProbe = deps.probe, probedIps: string[] = [];
		logs = [];
		deps.probe = async (ip: string) => { probedIps.push(ip); return plainProbe(ip); };
		ap = fresh(); now = NOW; await ap.tick();
		up["198.51.100.1"] = false;
		for (let k = 0; k < 20; k++) { now += 60_000; await ap.tick(); }
		deps.probe = plainProbe;
		// Fix round 1: the dropped keep-running name is said in LOG.md, once a day.
		const rstSaid = logs.filter((l) => /\ba\b.*restore-test/.test(l));
		check("autopilot (2.7): a keep-running name that is a restore-test copy is logged once a day, not silently dropped", rstSaid.length === 1, JSON.stringify(logs));
		check("autopilot (2.7): a restore-test copy is never started, probed or rebooted",
			rstStart === 0 && plans.length === 0 && !probedIps.includes("198.51.100.1") && probedIps.includes("198.51.100.2"), JSON.stringify({ v: verbs(), probedIps: [...new Set(probedIps)] }));
		up = { "198.51.100.2": true, "198.51.100.3": true };

		// W0.6 (hygiene): the per-VM "does not exist" / "halted by itself" notes of one tick are ONE LOG.md line with a count,
		// each VM still at most once a day: a host restart no longer writes one line per keep-running VM.
		{
			host = { a: { power: "missing" }, b: { power: "missing" }, c: { power: "missing" } }; up = {}; // as krScript prints a name xe does not find
			ap = fresh(); now = NOW; logs = [];
			await ap.tick();
			const first = logs.filter((l) => /keep-running VM/.test(l));
			now += 60_000; await ap.tick(); now += 60_000; await ap.tick();
			const later = logs.filter((l) => /keep-running VM/.test(l));
			check("W0.6 autopilot: three absent keep-running VMs in one tick give ONE LOG.md line with the count, and the next ticks none",
				first.length === 1 && /^Autopilot\*\* 3 keep-running VMs absent \(a, b, c\): probably the host restarting/.test(first[0]) && later.length === 1, JSON.stringify(later));
			host = { a: { power: "halted" }, b: { power: "halted" }, c: { power: "running", ip: "198.51.100.3" } }; up = { "198.51.100.3": true };
			ap = fresh(); now = NOW; logs = [];
			await ap.tick(); now += 60_000; await ap.tick();
			const h = logs.filter((l) => /halted by itself/.test(l));
			check("W0.6 autopilot: two VMs halted by themselves in one tick give one line naming both, said once", h.length === 1 && /2 keep-running VMs halted by itself.*\(a at \d\d:\d\d, b at \d\d:\d\d\)/.test(h[0]), JSON.stringify(h));
			host = { a: { power: "halted" }, b: { power: "missing" }, c: { power: "running", ip: "198.51.100.3" } };
			ap = fresh(); now = NOW; logs = [];
			await ap.tick();
			const mix = logs.filter((l) => /keep-running VM/.test(l));
			check("W0.6 autopilot: one absent and one halted in the same tick share one line", mix.length === 1 && /1 keep-running VM absent \(b\): not found on the host/.test(mix[0]) && /1 keep-running VM halted by itself/.test(mix[0]), JSON.stringify(mix));
		}
		// reboot: silent for 15 min after passing before; not when most probes fail (the Mac's network).
		host = { a: { power: "running", ip: "198.51.100.1" }, b: { power: "running", ip: "198.51.100.2" }, c: { power: "running", ip: "198.51.100.3" } };
		up = { "198.51.100.1": true, "198.51.100.2": true, "198.51.100.3": true };
		ap = fresh(); now = NOW; await ap.tick();
		up["198.51.100.1"] = false;
		for (let i = 1; i <= 16; i++) { now = NOW + i * 60_000; await ap.tick(); }
		check("autopilot reboot: 15 min silent after passing before -> one reboot", verbs().join() === "rb_reboot:a");
		ap = fresh(); now = NOW; up = { "198.51.100.1": true, "198.51.100.2": true, "198.51.100.3": true }; await ap.tick();
		up = { "198.51.100.1": false, "198.51.100.2": false, "198.51.100.3": true };
		for (let i = 1; i <= 16; i++) { now = NOW + i * 60_000; await ap.tick(); }
		check("autopilot reboot: when most probes fail, nothing is rebooted (network suspected)", plans.length === 0);
		ap = fresh(); now = NOW; up = { "198.51.100.1": false, "198.51.100.2": true, "198.51.100.3": true };
		for (let i = 0; i <= 16; i++) { now = NOW + i * 60_000; await ap.tick(); }
		check("autopilot reboot: a VM never seen alive is not rebooted", plans.length === 0);
		// E088 is HELD for the owner (2026-12-01): today half or more silent probes are taken for a network fault, so one
		// dead VM of two is NOT rebooted. This check pins the behaviour in force; the fix and its check are on fix/autopilot (a33d539).
		host = { a: { power: "running", ip: "198.51.100.1" }, b: { power: "running", ip: "198.51.100.2" } };
		ap = fresh(); now = NOW; up = { "198.51.100.1": true, "198.51.100.2": true }; await ap.tick();
		up["198.51.100.1"] = false;
		for (let i = 1; i <= 16; i++) { now = NOW + i * 60_000; await ap.tick(); }
		check("autopilot reboot: one of two probed VMs silent -> not rebooted (half counts as a network fault; E088 held for the owner)", verbs().join() === "", verbs().join());
		host = { a: { power: "running", ip: "198.51.100.1" }, b: { power: "running", ip: "198.51.100.2" }, c: { power: "running", ip: "198.51.100.3" } };

		// limits and breaker: reboot 1/day; two failures in a row stop it.
		ap = fresh(); now = NOW; up = { "198.51.100.1": true, "198.51.100.2": true, "198.51.100.3": true }; await ap.tick();
		up["198.51.100.1"] = false;
		for (let i = 1; i <= 40; i++) { now = NOW + i * 60_000; await ap.tick(); if (statusOf["p-0"] === "executing" && i > 20) statusOf["p-0"] = "done"; }
		check("autopilot limit: at most one reboot a day per VM", plans.filter((p) => p.verb === "rb_reboot").length === 1);
		// lock busy: nothing counted, the same key is retried.
		ap = fresh(); now = NOW; host = { a: { power: "halted" } }; up = {};
		await ap.tick(); now += 11 * 60_000; lockBusy = true; await ap.tick(); lockBusy = false; now += 60_000; await ap.tick();
		check("autopilot: a busy operation lock defers the fix (retried next cycle)", verbs().join() === "rb_start:a");
		// E086/E012: a lock busy for longer than the 45-min run window (patch night, a 4-hour backup re-run) lets the
		// waiting plan lapse; that is a "make a new plan", never a failure, so the breaker stays shut and the VM is
		// started once the lock is free.
		ap = fresh(); now = NOW;
		await ap.tick(); now += 11 * 60_000; lockBusy = true;
		for (let i = 0; i < 100; i++) { await ap.tick(); now += 60_000; }
		lockBusy = false; await ap.tick();
		const brk = (ap.status() as any).breaker, failedLedger = (ap.status() as any).recent.filter((l: any) => l.outcome === "failed").length;
		check("autopilot: a plan that lapsed behind a lock busy for 100 min is remade, not counted (breaker shut, VM started)", verbs().join() === "rb_start:a" && !Object.keys(brk).length && failedLedger === 0, `${verbs().join()} ${JSON.stringify(brk)} failed=${failedLedger}`);
		// W0.3: a runbook plan approved before content-bound approvals (waiting behind the lock at deploy) is refused at
		// execute; nothing ran, so it is remade under a fresh key, as a lapse is, and the breaker is not touched.
		ap = fresh(); now = NOW;
		await ap.tick(); now += 11 * 60_000;
		{ const x = new Date(now), two = (n: number) => String(n).padStart(2, "0"); oldBinding = [`autopilot-start-a-${x.getFullYear()}-${two(x.getMonth() + 1)}-${two(x.getDate())}-0`]; } // autopilot.ts day(): local date
		await ap.tick(); now += 60_000; await ap.tick(); oldBinding = [];
		const brk3 = (ap.status() as any).breaker, failed3 = (ap.status() as any).recent.filter((l: any) => l.outcome === "failed").length;
		check("autopilot (W0.3): a plan refused as 'approved under the old binding' is remade under a fresh key, not counted (breaker shut, VM started)",
			verbs().join() === "rb_start:a" && /-r1$/.test(plans[0]?.key ?? "") && !Object.keys(brk3).length && failed3 === 0, `${verbs().join()} ${plans[0]?.key} ${JSON.stringify(brk3)} failed=${failed3}`);
		// breaker: two failed starts in a row, then it stops.
		ap = fresh(); now = NOW;
		for (let k = 0; k < 3; k++) {
			await ap.tick(); now += 11 * 60_000; await ap.tick();
			for (const id of Object.keys(statusOf)) statusOf[id] = "failed";
			now += 60_000; await ap.tick();
		}
		check("autopilot breaker: two failures in a row stop the runbook on that VM", plans.filter((p) => p.verb === "rb_start").length === 2, verbs().join());
		// E087: a reset request read half-written is kept for the next cycle, never deleted unread.
		const resetFile = join(dir, "autopilot-reset.json");
		writeFileSync(resetFile, '{"keys":["start:a"'); now += 60_000; await ap.tick();
		const keptHalf = existsSync(resetFile) && (ap.status() as any).breaker["start:a"] === 2;
		writeFileSync(resetFile, '{"keys":["start:a"]}'); now += 60_000; await ap.tick();
		check("autopilot breaker: a half-written reset request is kept and applied once it reads whole", keptHalf && !existsSync(resetFile) && !(ap.status() as any).breaker["start:a"], `kept=${keptHalf}`);

		// E024: a runbook whose plan record is gone (or never reads again) is settled as interrupted after 10 min,
		// instead of staying "already running" for ever.
		host = { a: { power: "halted" } }; up = {};
		ap = fresh(); now = NOW; await ap.tick(); now += 11 * 60_000; await ap.tick();
		const pid0 = Object.values((ap.status() as any).running)[0] as string;
		delete statusOf[pid0];
		now += 5 * 60_000; await ap.tick();
		const stillRunning = (ap.status() as any).running["start:a"] === pid0;
		now += 10 * 60_000; await ap.tick();
		const s24 = ap.status() as any;
		check("autopilot: a runbook whose plan record is missing is settled as interrupted after a grace time", stillRunning && s24.running["start:a"] !== pid0 && s24.recent.find((l: any) => l.plan === pid0)?.outcome === "interrupted" && s24.breaker["start:a"] === 1, JSON.stringify({ stillRunning, running: s24.running, breaker: s24.breaker }));

		// E091: "a day" is the Mac's local day, the same clock as the 06:00 snapshot and patch working-hour windows.
		// In a zone 13 h ahead of UTC, local midnight falls at 11:00Z: a second reboot of a still-silent VM is allowed
		// then, not only at UTC midnight. (TZ is switched for this check only and restored.)
		const oldTZ = process.env.TZ;
		try {
			process.env.TZ = "Pacific/Auckland";
			host = { a: { power: "running", ip: "198.51.100.1" }, b: { power: "running", ip: "198.51.100.2" }, c: { power: "running", ip: "198.51.100.3" } };
			const T0 = Date.parse("2026-12-02T10:00:00Z");
			ap = fresh(); now = T0 - 20 * 60_000; up = { "198.51.100.1": true, "198.51.100.2": true, "198.51.100.3": true }; await ap.tick();
			up["198.51.100.1"] = false;
			for (now = T0 - 19 * 60_000; now <= T0 + 90 * 60_000; now += 60_000) { await ap.tick(); for (const id of Object.keys(statusOf)) statusOf[id] = "done"; }
			check("autopilot: daily limits follow the local day (a new local day allows the next reboot)", plans.filter((p) => p.verb === "rb_reboot").length === 2, verbs().join());
		} finally { if (oldTZ === undefined) delete process.env.TZ; else process.env.TZ = oldTZ; }

		// service: only listed units.
		host = { a: { power: "running", ip: "198.51.100.1" } }; up = { "198.51.100.1": true };
		ap = fresh(); now = Date.parse("2026-12-02T11:05:00Z"); failed = ["nginx.service", "sshd.service"]; await ap.tick();
		check("autopilot service: only a unit on the VM's list is restarted", verbs().join() === "rb_service:a" && plans[0].args.unit === "nginx.service");
		failed = [];

		// E089: service and backup checks run when their interval has passed, not only in a tick that lands exactly on a
		// minute divisible by 5 or 10 (ticks here come at minutes ending in 1, so the old rule never ran them).
		host = { a: { power: "running", ip: "198.51.100.1" } }; up = { "198.51.100.1": true };
		ap = fresh(); failed = []; backups = [];
		for (let i = 0; i < 3; i++) {
			now = Date.parse("2026-12-02T11:01:00Z") + i * 10 * 60_000;
			if (i === 1) { failed = ["nginx.service"]; backups = [{ job: "nightly", schedule: "s-1", status: "failure", start: now - 3600_000 }]; }
			await ap.tick();
		}
		check("autopilot: service and backup checks do not depend on a tick landing in an exact minute", verbs().sort().join() === "rb_backup:nightly,rb_service:a", verbs().join());
		failed = []; backups = [];

		// E090: dom0 unreachable stops only the keep-running checks: a failed backup is still re-run, and the tick still
		// reports the dom0 failure (so "cannot check the host" is still counted).
		host = { a: { power: "running", ip: "198.51.100.1" } }; dom0Down = true;
		ap = fresh(); now = Date.parse("2026-12-02T11:10:00Z");
		backups = [{ job: "nightly", schedule: "s-1", status: "failure", start: now - 9 * 3600_000 }];
		let dom0Err = ""; await ap.tick().catch((e) => { dom0Err = String(e?.message ?? e); });
		check("autopilot: with dom0 unreachable the backup re-run still runs, and the tick still reports the dom0 error", verbs().join() === "rb_backup:nightly" && /dom0/.test(dom0Err), `${verbs().join()} err=${dom0Err}`);
		dom0Down = false; backups = [];
		// REVIEW-1 (E090): the snapshot runbook DOES need dom0 (runbook.sh snapshot runs xe over ssh), so it is not started
		// in a cycle whose dom0 read failed; the day stays open and it starts once dom0 answers again.
		host = { a: { power: "running", ip: "198.51.100.1" } }; up = { "198.51.100.1": true }; dom0Down = true;
		ap = fresh(); now = Date.parse("2026-12-02T07:00:00Z");
		snaps = [{ uuid: "55555555-5555-5555-5555-555555555555", name: "old-dom0", vm: "a", created: now - 20 * 86400_000 }];
		await ap.tick().catch(() => {});
		const whileDown = plans.length;
		dom0Down = false; now += 60_000; await ap.tick();
		check("autopilot snapshot: not started while dom0 cannot be read, started once it answers (same day)", whileDown === 0 && plans.length === 1 && plans[0].args.uuid === "55555555-5555-5555-5555-555555555555", `whileDown=${whileDown} then=${verbs().join()}`);
		snaps = [];

		// backup: a failed run in 26 h is re-run through its schedule; a success is not.
		host = {}; ap = fresh(); now = Date.parse("2026-12-02T11:10:00Z");
		backups = [{ job: "nightly", schedule: "s-1", status: "failure", start: now - 9 * 3600_000 }, { job: "meta", schedule: "s-2", status: "success", start: now - 9 * 3600_000 }];
		await ap.tick();
		check("autopilot backup: a failed job is re-run through its schedule, a good one is not", verbs().join() === "rb_backup:nightly" && plans[0].args.schedule === "s-1");
		backups = [];

		// snapshots: only old ones the agent made.
		ap = fresh(); now = Date.parse("2026-12-02T07:00:00Z");
		snaps = [{ uuid: "11111111-1111-1111-1111-111111111111", name: "old", vm: "a", created: now - 20 * 86400_000 }, { uuid: "22222222-2222-2222-2222-222222222222", name: "new", vm: "a", created: now - 2 * 86400_000 }];
		await ap.tick();
		check("autopilot snapshot: only agent-made snapshots older than 14 days are deleted", plans.length === 1 && plans[0].verb === "rb_snapshot" && plans[0].args.uuid === "11111111-1111-1111-1111-111111111111");
		snaps = [];
		// E092: several old snapshots are deleted one per cycle (each job holds the operation lock), all on the same
		// day, without leaving approved plans waiting for the lock; a deleted one is never tried again.
		ap = fresh(); now = Date.parse("2026-12-02T07:00:00Z"); lockFollowsPlans = true;
		const old = (k: number) => ({ uuid: `3333333${k}-3333-3333-3333-333333333333`, name: `old-${k}`, vm: "a", created: now - 20 * 86400_000 });
		snaps = [old(1), old(2), old(3), { uuid: "44444444-4444-4444-4444-444444444444", name: "new", vm: "a", created: now - 86400_000 }];
		for (let i = 0; i < 8; i++) { await ap.tick(); for (const id of Object.keys(statusOf)) statusOf[id] = "done"; now += 60_000; }
		const sameDay = plans.map((p) => p.args.uuid), leftWaiting = Object.keys(waiting).length;
		now = Date.parse("2026-12-03T07:00:00Z"); await ap.tick();
		check("autopilot snapshot: all due snapshots are deleted the same day, one at a time, none left waiting, none twice",
			sameDay.length === 3 && new Set(sameDay).size === 3 && leftWaiting === 0 && plans.length === 3, `${sameDay.join()} waiting=${leftWaiting} total=${plans.length}`);
		// A snapshot stopped by its breaker, first in the list, must not hold the others back after one busy-lock cycle
		// (run() used to keep the busy flag of an earlier call when it refused one).
		ap = fresh(); now = Date.parse("2026-12-02T07:00:00Z");
		snaps = [old(1)]; failUuids = [old(1).uuid];
		for (const at of ["2026-12-02T07:00:00Z", "2026-12-02T07:01:00Z", "2026-12-03T07:00:00Z", "2026-12-03T07:01:00Z"]) { now = Date.parse(at); await ap.tick(); }
		const brk1 = (ap.status() as any).breaker[`snapshot:${old(1).uuid}`];
		failUuids = []; snaps = [old(1), old(2), old(3)];
		now = Date.parse("2026-12-04T07:00:00Z"); lockBusy = true; await ap.tick(); lockBusy = false;
		for (let i = 1; i <= 6; i++) { now = Date.parse("2026-12-04T07:00:00Z") + i * 60_000; await ap.tick(); for (const id of Object.keys(statusOf)) statusOf[id] = "done"; }
		check("autopilot snapshot: one stopped by its breaker does not hold the others back after a busy-lock cycle",
			brk1 === 2 && plans.map((p) => p.args.uuid).sort().join() === [old(2).uuid, old(3).uuid].join(), `breaker=${brk1} started=${plans.map((p) => p.args.name).join()}`);
		lockFollowsPlans = false; snaps = [];
		// REVIEW-3 (E086 + E092): a snapshot whose plan lapsed behind a busy lock keeps the day open and is deleted the
		// same day once the lock frees (lock busy 07:00-07:50, free until 08:20).
		ap = fresh(); now = Date.parse("2026-12-02T07:00:00Z"); snaps = [old(5)];
		lockBusy = true;
		for (let i = 0; i < 80; i++) { if (i === 50) lockBusy = false; await ap.tick(); now += 60_000; }
		check("autopilot snapshot: a plan that lapsed behind the lock does not end the day; deleted once the lock frees", plans.length === 1 && plans[0].args.uuid === old(5).uuid, `started=${plans.length}`);
		lockBusy = false; snaps = [];

		// patch retry: this month's failures, in working hours, never xo.
		ap = fresh(); now = Date.parse("2026-12-10T08:00:00Z"); patchF = { month: "2026-12", vms: ["lab-rhel", "xo"] };
		await ap.tick();
		const early = plans.length;
		now = Date.parse("2026-12-10T12:00:00Z"); await ap.tick();
		check("autopilot patch: retried in working hours only, never xo", early === 0 && verbs().join() === "rb_patch:lab-rhel");
		now = Date.parse("2026-12-10T13:00:00Z"); statusOf["p-0"] = "failed"; await ap.tick();
		check("autopilot patch: once a month per VM", plans.length === 1);
		// E085: no "did NOT … already running" entry while a runbook runs; a retry that succeeded is not reported as a
		// refusal for the rest of the month; a failed retry's "limit reached" is said once per limit period (month).
		ap = fresh(); now = Date.parse("2026-12-10T12:00:00Z"); patchF = { month: "2026-12", vms: ["lab-rhel"] }; logs = [];
		await ap.tick(); now += 60_000; await ap.tick();
		const saidRunning = logs.some((l) => /already running/.test(l));
		statusOf["p-0"] = "done";
		for (const at of ["2026-12-10T13:00:00Z", "2026-12-11T12:00:00Z", "2026-12-12T12:00:00Z"]) { now = Date.parse(at); await ap.tick(); }
		check("autopilot: no 'already running' entry, and a patch retry that succeeded is not reported as refused afterwards", !saidRunning && plans.length === 1 && !logs.some((l) => /did NOT patch/.test(l)), logs.join(" / "));
		ap = fresh(); now = Date.parse("2026-12-10T12:00:00Z"); logs = [];
		await ap.tick(); statusOf["p-0"] = "failed";
		for (const at of ["2026-12-10T13:00:00Z", "2026-12-11T12:00:00Z", "2026-12-12T12:00:00Z"]) { now = Date.parse(at); await ap.tick(); }
		check("autopilot: a monthly limit is announced once a month, not every day", logs.filter((l) => /did NOT patch lab-rhel: limit reached/.test(l)).length === 1, logs.join(" / "));
		// A failed name that is no VM any more is skipped; the tick goes on and the real VM is still retried.
		ap = fresh(); now = Date.parse("2026-12-10T12:00:00Z"); patchF = { month: "2026-12", vms: ["gone-vm", "lab-rhel"] };
		let threw = false; await ap.tick().catch(() => { threw = true; });
		check("autopilot patch: a failed name that is no VM any more does not stop the tick", !threw && verbs().join() === "rb_patch:lab-rhel");
		patchF = { month: "", vms: [] };
		// REVIEW-2: with XO (and dom0) down, a failed VM is NOT reported as "not a VM now"; it is retried once XO answers.
		ap = fresh(); now = Date.parse("2026-12-10T12:00:00Z"); patchF = { month: "2026-12", vms: ["lab-rhel"] }; logs = []; dom0Down = true; xoDown = true;
		await ap.tick().catch(() => {});
		const falseGone = logs.filter((l) => /is not a VM now/.test(l)).length, triedDown = plans.length;
		dom0Down = false; xoDown = false; now += 60_000; await ap.tick();
		check("autopilot patch: XO unreachable is not 'not a VM now'; the retry runs once XO answers", falseGone === 0 && triedDown === 0 && verbs().join() === "rb_patch:lab-rhel", `notes=${falseGone} then=${verbs().join()}`);
		// M2 (autopilot REVIEW2): a failed name that matches several VMs (409 from vmByName) is not retried, and the owner is
		// told once a day, rather than nothing every cycle; a 404 keeps its own note and the real VM is still retried.
		ap = fresh(); now = Date.parse("2026-12-10T12:00:00Z"); patchF = { month: "2026-12", vms: ["twin-vm", "gone-vm", "lab-rhel"] }; logs = [];
		await ap.tick(); now += 60_000; await ap.tick();
		const dupSameDay = logs.filter((l) => /patch retry: twin-vm matches several VMs; not retried/.test(l)).length;
		const goneNote = logs.filter((l) => /gone-vm failed in the 2026-12 run but is not a VM now/.test(l)).length;
		now = Date.parse("2026-12-11T12:00:00Z"); await ap.tick();
		const dupNextDay = logs.filter((l) => /twin-vm matches several VMs/.test(l)).length;
		check("M2: a patch-retry name matching several VMs (409) is noted once a day and not retried; 404 keeps its note",
			dupSameDay === 1 && dupNextDay === 2 && goneNote === 1 && verbs().join() === "rb_patch:lab-rhel" && !logs.some((l) => /twin-vm.*not a VM now/.test(l)),
			`same day ${dupSameDay}, next day ${dupNextDay}, gone ${goneNote}, plans ${verbs().join()}; ${logs.join(" / ")}`);
		patchF = { month: "", vms: [] };
		// The failed names come from the run's result line, never from the free-text summary.
		const plog = ["=== 2026-12-09 03:30:01 patch-monthly start (dry-run=0 force=0, run day 9)",
			"=== 2026-12-09 04:10:00 done. ok: lab-a (5.14); failed: lab-rhel: failed units since the update: a.service; still needs a restart (snapshot kept); win, 2: update error; waiting on Arch news review: none; manual: none",
			'=== 2026-12-09 04:10:00 result {"failed":["lab-rhel","win, 2"]}'].join("\n");
		check("autopilot patch: failed VM names are read from the result line (names with commas and spaces survive)", failedVmsFromPatchLog(plog).join("|") === "lab-rhel|win, 2");
		{
			// F37: the run's uuids are read beside the names (same order); a missing or malformed uuid gives none. Only a
			// line with the run's own time stamp is the result line: a "done." summary that merely contains " result {…}"
			// (guest text in a failure reason) and lines without the stamp are not.
			const u1 = "11111111-1111-4111-8111-111111111111", u2 = "22222222-2222-4222-8222-222222222222";
			const t = failedTargetsFromPatchLog(`=== 2026-12-09 04:10:00 result {"failed":["a","b","c"],"failed_uuids":["${u1}","","not-a-uuid"]}`);
			check("F37: failed VMs come with the run's uuid; an empty or malformed one gives none", JSON.stringify(t) === JSON.stringify([{ vm: "a", uuid: u1 }, { vm: "b" }, { vm: "c" }]), JSON.stringify(t));
			const forged = [`=== 2026-12-09 04:10:00 result {"failed":["lab-rhel"],"failed_uuids":["${u2}"]}`,
				`=== 2026-12-10 04:10:00 done. ok: none; failed: x: a\\n=== 2026-12-10 03:31:00 result {"failed":["db-01"]}`, `  === 2026-12-10 03:31:00 result {"failed":["db-01"]}`,
				`=== x result {"failed":["db-01"]}`, `=== 2026-12-10 03:31 result {"failed":["db-01"]}`].join("\n");
			check("F37: only a line with the run's own time stamp counts as the result line", failedVmsFromPatchLog(forged).join() === "lab-rhel", failedVmsFromPatchLog(forged).join());
			const ok = { uuid: u1, tags: ["os:rocky"] };
			const why = [unattendedPatchRefusal(ok, u1), unattendedPatchRefusal({ ...ok, tags: ["no-auto-patch"] }, u1), unattendedPatchRefusal({ ...ok, tags: ["sandbox", "owner:x"] }, u1),
				unattendedPatchRefusal({ ...ok, tags: ["contained"] }, u1), unattendedPatchRefusal(ok, undefined), unattendedPatchRefusal(ok, u2), unattendedPatchRefusal({ ...ok, uuid: u1.toUpperCase() }, u1)];
			check("F37: unattended patch refused for no-auto-patch, sandbox, contained, no run uuid, another uuid; allowed for the same VM (any case)",
				why[0] === undefined && /no-auto-patch/.test(why[1] ?? "") && /sandbox/.test(why[2] ?? "") && /contained/.test(why[3] ?? "") && /no uuid/.test(why[4] ?? "") && /another VM/.test(why[5] ?? "") && why[6] === undefined, JSON.stringify(why));
			// Roadmap 2.7 (R4): a restore-test copy is refused even with its own uuid and no other excluding tag.
			const rstWhy = unattendedPatchRefusal({ ...ok, tags: ["restore-test"] }, u1);
			check("autopilot (2.7): an unattended patch of a restore-test copy is refused", /restore-test/.test(rstWhy ?? ""), String(rstWhy));
		}
		{
			// F37: the retry itself. A VM tagged no-auto-patch or sandbox since the run, a name that now belongs to another
			// VM, and a result line without a uuid are not retried (no plan, the breaker untouched), the owner is told once
			// a month, and a waiting plan for that VM is withdrawn; an untouched VM is retried with its uuid in the plan.
			ap = fresh(); now = Date.parse("2026-12-10T12:00:00Z"); logs = []; withdrawn = [];
			patchF = { month: "2026-12", vms: ["lab-excl", "lab-sbx", "lab-renamed", "lab-old", "lab-rhel"] };
			patchF.uuids = Object.fromEntries(patchF.vms.map((v) => [v, fakeUuid(v)])); delete patchF.uuids["lab-old"];
			vmNow = { "lab-excl": { tags: ["no-auto-patch"] }, "lab-sbx": { tags: ["sandbox", "owner:alpha"] }, "lab-renamed": { uuid: "99999999-9999-4999-8999-999999999999" } };
			await ap.tick(); now += 60_000; await ap.tick(); now = Date.parse("2026-12-11T12:00:00Z"); await ap.tick();
			const said = (re: RegExp) => logs.filter((l) => re.test(l)).length;
			check("F37: retry refused for no-auto-patch, sandbox, another uuid and no uuid; the untouched VM is retried with its uuid",
				verbs().join() === "rb_patch:lab-rhel" && plans[0]?.args?.uuid === fakeUuid("lab-rhel"), `${verbs().join()} ${JSON.stringify(plans[0]?.args)}`);
			check("F37: each refusal is said once a month, and waiting plans for those VMs are withdrawn",
				said(/lab-excl .*not retried: tagged no-auto-patch/) === 1 && said(/lab-sbx .*not retried: tagged sandbox/) === 1 && said(/lab-renamed .*another VM/) === 1 && said(/lab-old .*no uuid/) === 1
				&& ["lab-excl", "lab-sbx", "lab-renamed", "lab-old"].every((v) => withdrawn.includes(v)) && !withdrawn.includes("lab-rhel"), logs.join(" / "));
			vmNow = {}; patchF = { month: "", vms: [] };
		}
		check("autopilot patch: a log without a result line, or with a broken one, names nothing", failedVmsFromPatchLog(plog.split("\n").slice(0, 2).join("\n")).length === 0
			&& failedVmsFromPatchLog("=== x result {broken}").length === 0 && failedVmsFromPatchLog('=== x result {"failed":"lab"}').length === 0);

		// E023: a switch file that cannot be read (caught half-written by autopilot-ctl.sh, or damaged) never means ON:
		// the last value read is kept, and with none read yet the autopilot does nothing.
		host = { a: { power: "halted" } }; up = {};
		writeFileSync(join(dir, "autopilot.json"), JSON.stringify({ enabled: false }));
		ap = fresh(); now = NOW; await ap.tick(); now += 11 * 60_000;
		logs = []; writeFileSync(join(dir, "autopilot.json"), '{"enab'); await ap.tick();
		// REVIEW-4: one unreadable read (caught mid-write) is not yet worth a note; three cycles in a row are.
		const noteAfterOne = logs.some((l) => /autopilot\.json cannot be read/.test(l));
		await ap.tick(); await ap.tick();
		check("autopilot: an unreadable switch file is reported after 3 cycles, not after one", !noteAfterOne && logs.some((l) => /autopilot\.json cannot be read/.test(l)), logs.join(" / "));
		check("autopilot: an unreadable switch file keeps the last value read (off stays off)", plans.length === 0 && (ap.status() as any).enabled === false, verbs().join());
		ap = fresh(); now = NOW; await ap.tick(); now += 11 * 60_000; await ap.tick();
		check("autopilot: an unreadable switch file with no earlier reading counts as off", plans.length === 0, verbs().join());
		writeFileSync(join(dir, "autopilot.json"), JSON.stringify({ enabled: true })); now += 60_000; await ap.tick();
		check("autopilot: once the switch file reads again, ON works", verbs().join() === "rb_start:a", verbs().join());

		// switch off: nothing runs.
		writeFileSync(join(dir, "autopilot.json"), JSON.stringify({ enabled: false }));
		host = { a: { power: "halted" } }; ap = fresh(); now = NOW; await ap.tick(); now += 11 * 60_000; await ap.tick();
		check("autopilot: switched off, nothing runs", plans.length === 0);
	} finally { rmSync(dir, { recursive: true, force: true }); }
	await secondWaveChecks(check);
}

/** Second-wave checks (w2-broker), each in its own scratch directory so the shared sequence above is untouched.
 *  `mini` builds an autopilot with one keep-running VM "a" that is up, and counts the dom0 reads and notes. */
async function secondWaveChecks(check: (name: string, ok: boolean, detail?: string) => void) {
	const NOW = Date.parse("2026-12-02T11:00:00Z");
	const mini = (dir: string, over: Record<string, unknown> = {}) => {
		const seen = { dom0: 0, logs: [] as string[], notes: [] as string[] };
		const deps = {
			stateDir: dir, configFile: join(dir, "remediation.json"), now: () => NOW,
			dom0: async () => { seen.dom0++; return "KR|a|u-a|running||198.51.100.9||"; },
			probe: async () => true, failedUnits: async () => [] as string[], backupState: async () => [], patchFailed: async () => ({ month: "", vms: [] as string[] }),
			agentSnapshots: async () => [], patchVmOf: async () => ({ os: "linux" as const, uuid: "00000000-0000-4000-8000-000000000001", tags: [] as string[] }),
			runPlan: async () => { const e: any = new Error("operation lock: busy"); e.status = 423; throw e; },
			planStatus: () => undefined, busy: async () => ({ all: false, vms: [] as string[] }),
			logmd: async (t: string) => { seen.logs.push(t); }, notify: async (_t: string, x: string) => { seen.notes.push(x); },
			...over,
		};
		return { ap: createAutopilot(deps as any), seen };
	};
	const scratch = (name: string) => mkdtempSync(join(tmpdir(), `vmh000-autopilot-${name}-`));
	const cfg = (dir: string, c: unknown) => writeFileSync(join(dir, "remediation.json"), typeof c === "string" ? c : JSON.stringify(c));

	// H03 (guard E103): a state save that fails must not leave the running flag set (every later tick returned at once,
	// so the autopilot stopped for good and silently); the failure is shown in the status with the last run time.
	{
		const dir = scratch("h03");
		try {
			cfg(dir, { keep_running: { a: { probe: 22 } } });
			mkdirSync(join(dir, "autopilot-state.json")); // a state "file" that cannot be written
			const { ap, seen } = mini(dir);
			await ap.tick().catch(() => {}); await ap.tick().catch(() => {});
			const s = ap.status() as any;
			check("H03: a failed state save does not stop later ticks, and status shows it with last_run and errors", seen.dom0 === 2 && typeof s.save_error === "string" && typeof s.last_run === "string" && typeof s.errors === "number",
				JSON.stringify({ dom0: seen.dom0, save_error: s.save_error, last_run: s.last_run, errors: s.errors }));
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}

	// H02 (guard E027), part 1: the state file is replaced whole (temporary file, then rename), never rewritten in
	// place, so a reader or a crash never meets half of it. Shown by a read-only state file: an in-place write is
	// refused (EACCES), a rename over it is not.
	{
		const dir = scratch("h02a");
		try {
			cfg(dir, { keep_running: { a: { probe: 22 } } });
			writeFileSync(join(dir, "autopilot-state.json"), JSON.stringify({ ledger: [] }), { mode: 0o400 });
			const inoBefore = statSync(join(dir, "autopilot-state.json")).ino; // REVIEW-9: the effect itself, a new file
			const { ap } = mini(dir);
			await ap.tick().catch(() => {});
			const s = ap.status() as any;
			let ok = false; try { ok = Array.isArray(JSON.parse(readFileSync(join(dir, "autopilot-state.json"), "utf8")).ledger); } catch {}
			const leftovers = readdirSync(dir).filter((f) => f.includes(".tmp"));
			const replaced = statSync(join(dir, "autopilot-state.json")).ino !== inoBefore;
			check("H02: the autopilot state is written by temporary file and rename (no in-place rewrite, no leftovers)", s.save_error === undefined && ok && leftovers.length === 0 && replaced, `save_error ${s.save_error}, leftovers ${leftovers.join(",")}`);
		} finally { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); }
	}
	// H02 part 2: a state file that exists but cannot be read is not "absent": a copy is kept, the owner is told, and
	// the status says so (the breaker counts and daily limits it held are gone; the autopilot carries on as before).
	{
		const dir = scratch("h02b");
		try {
			cfg(dir, { keep_running: { a: { probe: 22 } } });
			writeFileSync(join(dir, "autopilot-state.json"), '{"ledger": [');
			const { ap, seen } = mini(dir);
			await new Promise((r) => setTimeout(r, 10));
			const kept = readdirSync(dir).filter((f) => f.startsWith("autopilot-state.json.unreadable-"));
			const keptText = kept.length ? readFileSync(join(dir, kept[0]), "utf8") : "";
			check("H02: an unreadable state file is kept as a copy, logged, notified and shown as state_lost", kept.length === 1 && keptText === '{"ledger": ['
				&& seen.logs.some((l) => /autopilot-state\.json could not be read/.test(l)) && seen.notes.length === 1 && typeof (ap.status() as any).state_lost === "string",
				JSON.stringify({ kept, logs: seen.logs, notes: seen.notes.length }));
			const dir2 = scratch("h02b2");
			try {
				const fresh = mini(dir2);
				await new Promise((r) => setTimeout(r, 10));
				check("H02: a missing state file is a first start: no note, no state_lost", fresh.seen.logs.length === 0 && (fresh.ap.status() as any).state_lost === undefined);
			} finally { rmSync(dir2, { recursive: true, force: true }); }
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
	// H08 (broker E006): a service check that fails (SSH refused, the guest down) used to read as "no failed units", so a
	// failed unit on the allow-list was silently never restarted. Now the failure is shown per VM in the status and
	// noted once a day; a later successful check clears it. Nothing is restarted on a failed check.
	{
		const dir = scratch("h08");
		try {
			cfg(dir, { keep_running: { a: { probe: 22 } }, services: { a: ["nginx.service"] } });
			let t = NOW, fail = true, restarts = 0;
			const { ap, seen } = mini(dir, { now: () => t,
				failedUnits: async () => { if (fail) throw new Error("service check failed (exit 255): ssh: connect to host port 22: Connection refused"); return [] as string[]; },
				runPlan: async () => { restarts++; return { id: "p-x", status: "executing" }; } });
			await ap.tick().catch(() => {});
			const s1 = JSON.parse(JSON.stringify(ap.status())) as any; // a snapshot: status() hands out live objects
			t += 6 * 60_000; await ap.tick().catch(() => {});
			const told = seen.logs.filter((l) => /service check/.test(l)).length;
			fail = false; t += 6 * 60_000; await ap.tick().catch(() => {});
			const s3 = ap.status() as any;
			check("H08: a failed service check is shown in the status and noted once a day; nothing is restarted; a good check clears it",
				typeof s1.service_check_errors?.a?.error === "string" && told === 1 && restarts === 0 && s3.service_check_errors?.a === undefined,
				JSON.stringify({ s1: s1.service_check_errors, told, restarts, s3: s3.service_check_errors }));
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
	// H02 part 3: remediation.json that cannot be read or has the wrong shape no longer becomes the built-in defaults
	// silently: the last good settings stay in force (none read yet: the defaults, which keep nothing running), the
	// status shows config_error, and three bad cycles in a row are reported once.
	{
		const dir = scratch("h02c");
		try {
			cfg(dir, { keep_running: { a: { probe: 22 } }, services: { a: ["nginx.service"] } });
			const { ap, seen } = mini(dir);
			await ap.tick().catch(() => {});
			cfg(dir, '{"keep_running": {"a"');
			for (let i = 0; i < 3; i++) await ap.tick().catch(() => {});
			const s1 = ap.status() as any;
			const told = seen.logs.filter((l) => /remediation\.json/.test(l)).length;
			cfg(dir, { keep_running: { a: { probe: "22" } } });
			const s2 = ap.status() as any;
			cfg(dir, { keep_running: { b: { probe: 443 } } });
			const s3 = ap.status() as any;
			check("H02: an unreadable remediation.json keeps the last good settings, shows config_error and is reported once after 3 cycles",
				s1.config?.keep_running?.a?.probe === 22 && s1.config?.services?.a?.[0] === "nginx.service" && typeof s1.config_error === "string" && told === 1, JSON.stringify({ cfg: s1.config?.keep_running, err: s1.config_error, told }));
			check("H02: a remediation.json of the wrong shape (a probe that is not a port number) is refused the same way; a good one clears the error",
				s2.config?.keep_running?.a?.probe === 22 && typeof s2.config_error === "string" && s3.config_error === undefined && s3.config?.keep_running?.b?.probe === 443, JSON.stringify({ e2: s2.config_error, e3: s3.config_error }));
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
	// REVIEW-1 (H02): the note about an unusable remediation.json must say what is really in force: the settings last
	// read (the autopilot goes on keeping those VMs running), or, with none read since the broker started, nothing.
	{
		const dir = scratch("rv1");
		try {
			cfg(dir, { keep_running: { a: { probe: 22 } } });
			const { ap, seen } = mini(dir);
			await ap.tick().catch(() => {});
			cfg(dir, '{"keep_running": {"a"');
			for (let i = 0; i < 3; i++) await ap.tick().catch(() => {});
			const note = seen.logs.find((l) => /remediation\.json/.test(l)) ?? "";
			const dir2 = scratch("rv1b");
			let note2 = "";
			try {
				cfg(dir2, '{"keep_running": {"a"');
				const m2 = mini(dir2);
				for (let i = 0; i < 3; i++) await m2.ap.tick().catch(() => {});
				note2 = m2.seen.logs.find((l) => /remediation\.json/.test(l)) ?? "";
			} finally { rmSync(dir2, { recursive: true, force: true }); }
			check("REVIEW-1: the note names the settings in force (1 keep-running VM from the last good read), or none when none was read",
				/1 keep-running VM/.test(note) && !/nothing is kept running/.test(note) && /nothing is kept running/.test(note2), JSON.stringify([note, note2]));
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
	// REVIEW-2 (H02): a remediation.json whose top level is not an object (null, a list, a string, a number: e.g. a jq
	// rewrite that printed null) was merged over the defaults and accepted as them: every keep-running VM dropped silently.
	{
		const dir = scratch("rv2");
		try {
			cfg(dir, { keep_running: { a: { probe: 22 } } });
			const { ap } = mini(dir);
			await ap.tick().catch(() => {});
			const got = ["null", "[]", '"abc"', "42"].map((text) => { cfg(dir, text); const s = ap.status() as any; return `${text}:${typeof s.config_error === "string" && s.config?.keep_running?.a?.probe === 22 ? "refused" : "accepted"}`; });
			check("REVIEW-2: a remediation.json that is not a JSON object is refused (config_error), the last good settings stay", got.every((g) => g.endsWith(":refused")), got.join(" "));
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
	// REVIEW-4 (H02): state_lost clears 24 h after it was set (as the guard's does), so an alert on it can clear.
	{
		const dir = scratch("rv4");
		try {
			cfg(dir, { keep_running: { a: { probe: 22 } } });
			writeFileSync(join(dir, "autopilot-state.json"), '{"ledger": [');
			let t = NOW;
			const { ap } = mini(dir, { now: () => t });
			t += 3600_000; await ap.tick().catch(() => {});
			const after1h = (ap.status() as any).state_lost;
			t += 24 * 3600_000; await ap.tick().catch(() => {});
			const after25h = (ap.status() as any).state_lost;
			check("REVIEW-4: autopilot state_lost is shown for 24 h after it was set, then cleared", typeof after1h === "string" && after25h === undefined, JSON.stringify([after1h, after25h]));
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
	// REVIEW-5 (H03): a tick error carries its time (last_error_at), so an old last_error beside errors: 0 reads as old.
	{
		const dir = scratch("rv5");
		try {
			cfg(dir, { keep_running: { a: { probe: 22 } } });
			const { ap } = mini(dir, { dom0: async () => { throw new Error("dom0: ssh: connect timed out"); } });
			await ap.tick().catch(() => {});
			const s = ap.status() as any;
			check("REVIEW-5: a tick error is shown with its time (last_error_at)", typeof s.last_error === "string" && s.last_error_at === new Date(NOW).toISOString(), JSON.stringify([s.last_error, s.last_error_at]));
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
}
