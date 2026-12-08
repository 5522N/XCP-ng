# Hardware Monitor (Phase 12) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A deterministic hardware monitor in the broker that reads the iLO and dom0, raises findings, shuts guests down on overheat, restarts a hung host, and pushes to the owner's iPhone, starting in observe mode.

**Architecture:** Pure parsing and decision functions in `broker/hw-rules.ts` (unit-tested on fixtures), a loop `broker/hardware.ts` built like `guard.ts`/`autopilot.ts` (deps object, state files in `STATE_DIR`, `start()` with `setInterval(...).unref()`), a TypeScript iLO client `broker/ilo.ts`, a Pushover sender `broker/push.ts`, a fixed read-only dom0 script, a control script, then the agent duty, tool and console panel.

**Tech Stack:** Node (TypeScript run directly, no build), zsh scripts, curl for HTTPS with pinned keys, HPE iLO 4 Redfish, `ssacli`, Pushover API v1.

**Spec:** `docs/superpowers/specs/2026-12-08-hardware-monitor-design.md` (read it first; this plan argues from it).

## Global Constraints

- No site values in tracked files (AGENTS.md rule 1). Fixtures use RFC 5737 addresses and `02:00:00:00:00:xx` MACs; the XO VM is found by its address `SITE.xo`, never by name.
- Credentials only from the Keychain through the broker's `secretGet(name)`; passed to curl on stdin (`-K -`) or `--form-string` from a file descriptor, never on a command line, never logged.
- Keychain items: `ILO_ADMIN_PASSWORD` (exists), `ILO_MONITOR_USER`, `ILO_MONITOR_PASSWORD`, `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY`, `PUSHOVER_E2E_KEY` (the owner saves the last three).
- iLO TLS: always `--pinnedpubkey` with `SITE_ILO_PIN`; refuse (no request) if the pin is missing or malformed, same regex as `scripts/ilo-pin.sh`.
- Levels inside the monitor: `info | watch | alert | critical`. Watch-feed levels stay `alert | recovered | info` (`watch` maps to `info`; `alert` and `critical` map to `alert`).
- Temperatures: `watch` at 75 %, `alert` at 85 %, `critical` at 90 % of a sensor's `UpperThresholdCritical`, on two consecutive readings 30 s apart. RAID controller override: `watch` 65 C, `alert` 75 C, `critical` 80 C, on EITHER its slot sensor (the iLO sensor whose name ends `PCI <slot>`, slot from ssacli) OR ssacli "Controller Temperature". A reading of 0 or a vanished sensor is "sensor offline", never a temperature.
- A1 (overheat, scope `overheat`): autopilot off, clean-shut running guests via XO (sandboxes, then `agent-built`, then the rest), XO VM left running; no ops-lock wait; refuses only under a `maintenance` lock. A1b: with guests down, any sensor at 95 % of its critical limit (controller: of its iLO limit and of ssacli's 100 C default) on two readings -> iLO `PushPowerButton`, then stop.
- A2 (hung, scope `hung`): dom0 SSH, XAPI-through-XO, XO port and every keep-running probe all silent for 15 min; router (`SITE.lanGw`) and iLO answer; iLO power `On` and POST finished; no `maintenance` lock; no reset in 24 h. Then NMI, wait 5 min, `ForceRestart` if still silent, wait up to 20 min, `host-health.sh`, staged starts gated on temperature. Breaker trips on failed health or a second hang within 24 h.
- Both scopes start in `observe`; nothing switches itself to `act` (owner only, `hardware-ctl.sh mode <scope> act`).
- Pushover: end-to-end encrypted when possible; text at most 200 characters, no site value, no URL; emergency priority (2, retry 60, expire 3600) for A1/A1b/A2 actions and "could not act"; priority 1 for `alert`/`critical` findings; at most 6 non-emergency pushes an hour. Missing Keychain items or API errors fall back to `notifyMac` and a LOG.md line, never throw out of a tick.
- Every action: LOG.md entry via `logmd("Hardware** …")` and a CHANGES.md row (new helper, Task 5).
- Tests: `cd projects/management-agent/broker && node broker.ts --selftest` must end `SELFTEST PASS`; parse every touched file with its real parser (`zsh -n`, `bash -n`, `module.stripTypeScriptTypes`). Work in a git worktree, never in the live checkout.

## Review Focus

1. A sensor reading 0 or missing (POST, a hung controller) must never count as hot or cold: it is "sensor offline" (alert for the controller's slot sensor) and never feeds A1. Test in Task 2.
2. iLO slow or unreachable (curl timeout, status 90 pin mismatch, HTTP 401): readings marked stale, a "cannot read the iLO" finding, never treated as OK, and A2 never fires without an iLO answer. Test in Tasks 3 and 4.
3. The Mac's own network down (router silent) while the host also looks silent: A2 must not fire, and it must not start its 15-minute clock. Test in Task 4.
4. Broker restart during A2: `lastResetAt` is persisted BEFORE the NMI is sent, so a restarted broker never resets twice within 24 h and resumes in the waiting phase. Test in Task 5.
5. Pushover failure (missing token, HTTP 4xx/5xx, rate limit): the tick completes, a Mac notification is sent instead, and the failure is logged once per hour, not per tick. Test in Task 6.

---

### Task 1: Site values and a user-name parameter for the iLO

**Files:**
- Modify: `projects/management-agent/broker/site.ts` (type `Site`, `NEED`, `siteFrom`, `siteSelftest`)
- Modify: `projects/xcpng-migration/scripts/ilo-redfish.sh`
- Modify: `projects/xcpng-migration/site.conf.example` (comments only, keys already exist)

**Interfaces:**
- Produces: `Site` gains `ilo: string; iloPin: string` (from `SITE_ILO`, `SITE_ILO_PIN`); `ilo-redfish.sh` honours `ILO_USER_ITEM` (Keychain item holding the user name; default: literal `Administrator`).

- [ ] **Step 1:** Add to `siteSelftest` checks: `siteFrom` with `SITE_ILO` set to an RFC 5737 documentation address and a valid pin yields that address in `s.ilo`; a pin failing `^sha256//[A-Za-z0-9+/]{43}=(;sha256//[A-Za-z0-9+/]{43}=)*$` makes `siteFrom` throw `SITE_ILO_PIN`.
- [ ] **Step 2:** Run `node broker.ts --selftest | grep -E 'FAIL|site'`; expect the two new checks FAIL.
- [ ] **Step 3:** Implement in `site.ts`; in `ilo-redfish.sh` replace the literal user with `${ILO_USER_ITEM:+$(secret_get $ILO_USER_ITEM)}` defaulting to `Administrator` (load via `secret_load`, never echo).
- [ ] **Step 4:** Self-test passes; `zsh -n projects/xcpng-migration/scripts/ilo-redfish.sh`; `zsh projects/xcpng-migration/scripts/ilo-redfish.sh 'Systems/1/' | head -c 80` still returns JSON (read-only live check).
- [ ] **Step 5:** Commit `phase 12: site ilo/iloPin; ilo-redfish.sh ILO_USER_ITEM`.

### Task 2: Parsers and rules (`hw-rules.ts`)

**Files:**
- Create: `projects/management-agent/broker/hw-rules.ts`
- Create: `projects/management-agent/broker/fixtures/hardware/` (`thermal-normal.json`, `thermal-2026-12-08-hot.json`, `thermal-controller-gone.json`, `system-on.json`, `power.json`, `iml-page.json`, `iel-page.json`, `dom0-ok.txt`, `dom0-degraded.txt`)
- Create: `projects/management-agent/broker/hardware-selftest.ts` (registered in `broker.ts` beside `guardSelftest`, ~`:2749`, and imported ~`:41-54`)

**Interfaces:**
- Produces (all exported from `hw-rules.ts`):
  - `type Level = "info" | "watch" | "alert" | "critical"`
  - `type Sensor = { name: string; c: number | null; critical: number | null }`
  - `type Fan = { name: string; pct: number | null; health: string }`
  - `type LogEntry = { id: string; created: string; severity: string; message: string }`
  - `type Ctrl = { slot: number; status: string; tempC: number | null; firmware: string; arrays: { name: string; status: string }[]; disks: { bay: string; status: string }[] }`
  - `type Readings = { at: string; sensors: Sensor[]; fans: Fan[]; power: { state: string; post: string; health: string }; psus: { name: string; present: boolean; health: string }[]; iml: LogEntry[]; iel: LogEntry[]; ctrl: Ctrl | null; xen: string[]; stale: string[] }`
  - `type Finding = { key: string; level: Level; text: string }`
  - `type HwConfig = { enabled: boolean; overheat: "observe" | "act"; hung: "observe" | "act"; ctrl: { watch: number; alert: number; critical: number }; pct: { watch: number; alert: number; critical: number; powerbutton: number }; silentMin: number; nmiWaitMin: number; bootWaitMin: number; baselineNoise: string[] }` and `DEFAULT_HW_CONFIG` with the Global Constraints values (`baselineNoise`: `["Fan 2 Missing", "could not be authenticated as genuine HPE Memory"]` as message substrings).
  - `type Baseline = { fansMissing: string[]; psus: Record<string, string>; health: string; firmware: string }`
  - `type Prev = { hot: Record<string, number>; seenLog: { iml: string; iel: string } }`
  - `parseThermal(j: any): { sensors: Sensor[]; fans: Fan[] }` (skip `Status.State === "Absent"`; `c` = `CurrentReading ?? ReadingCelsius`, `0` -> `null`)
  - `parseSystem(j: any): Readings["power"]` (`PowerState`, `Oem.Hp.PostState`, `Status.Health`)
  - `parsePower(j: any): Readings["psus"]`
  - `parseLogPage(j: any): LogEntry[]` (`Items` or `Members`; `id` = `Id`, `created` = `Oem.Hp.Updated ?? Created`)
  - `parseDom0(text: string): { ctrl: Ctrl | null; xen: string[] }` (sections delimited by lines `### <name>`, see Task 3)
  - `controllerSlotSensor(sensors: Sensor[], slot: number): Sensor | null` (name matches `/PCI ${slot}$/`)
  - `evaluate(r: Readings, cfg: HwConfig, base: Baseline, prev: Prev): { findings: Finding[]; prev: Prev; newLog: LogEntry[] }`

- [ ] **Step 1: Write the failing tests** in `hardwareSelftest(check)`:
  - `parseThermal(thermal-normal)`: the controller slot sensor reads 45, critical 100; Fan 2 `pct === 0` and health `Critical`.
  - `evaluate` on normal readings with `base.fansMissing = ["Fan 2"]`: no finding above `info`.
  - Controller at 81 C on ONE reading: level `alert`, not `critical`; at 81 then 82 (two `evaluate` calls threading `prev`): a finding `temp:ctrl` with level `critical`.
  - ssacli `tempC: 80` with slot sensor 73 twice: `critical` (either source triggers).
  - `thermal-controller-gone` (slot sensor absent) and a sensor reading `0`: finding `sensor-offline:ctrl` at `alert`; no `critical`; `prev.hot` for the controller reset to 0.
  - A generic sensor with critical 100 at 91 twice: `critical`; at 76: `watch`; at 86: `alert`.
  - IML page with one new Critical "Drive Array Controller Failure (Slot 4)" and the baseline "Fan 2 Missing": exactly one new `alert`, and `prev.seenLog.iml` advanced; the same page again yields nothing new.
  - `dom0-degraded.txt` (logical drive "Interim Recovery Mode", a disk "Failed"): two `alert` findings; `dom0-ok.txt`: none; a `xen` machine-check line: `alert`.
  - PSU health change from baseline `OK` to `Critical`: `alert`; aggregate health unchanged `Warning` (baseline): nothing.
- [ ] **Step 2:** Run `node broker.ts --selftest | grep -E '^FAIL'`; expect the new checks to fail (module missing).
- [ ] **Step 3:** Implement `hw-rules.ts`. Fixtures are made from read-only live captures (`ilo-redfish.sh` GETs and the Task 3 dom0 script) with site values replaced; the hot series uses the readings in `projects/xcpng-migration/logs/hw-2026-12-08/tripwire.log` (local, not committed: copy the numbers into the fixture).
- [ ] **Step 4:** Self-test PASS; `.githooks/pre-commit --all` passes on the fixtures.
- [ ] **Step 5:** Commit `phase 12: hw-rules parsers and detection with fixtures`.

### Task 3: iLO client and dom0 read script

**Files:**
- Create: `projects/management-agent/broker/ilo.ts`
- Create: `projects/xcpng-migration/host/hw-read.sh` (bash, run on dom0 via `ssh … bash -s` with the file as stdin)
- Modify: `projects/management-agent/broker/hardware-selftest.ts`

**Interfaces:**
- Produces:
  - `createIlo(o: { host: string; pin: string; cred: (role: "monitor" | "admin") => Promise<{ user: string; pass: string } | null>; run: typeof run }): { get(rel: string): Promise<any>; getLogTail(kind: "IML" | "IEL"): Promise<LogEntry[]>; reset(type: "Nmi" | "ForceRestart" | "PushPowerButton"): Promise<{ ok: boolean; detail: string }> }`
  - `get` uses role `monitor`, `reset` uses role `admin`. curl: `-s --max-time 20 --pinnedpubkey <pin> -K -` with `user = "<user>:<pass>"` on stdin; throws `IloError` with `kind: "timeout" | "pin" | "auth" | "http" | "parse"`.
  - `getLogTail` reads `Members@odata.count`, fetches the last page (`?page=N`, 30 per page) and the page before when the last holds fewer than 10.
  - `hw-read.sh` prints `### ssacli-status`, `### ssacli-detail` (`ssacli ctrl slot=<n> show detail`, slot found from `ssacli ctrl all show status`), `### ssacli-config`, `### xl-dmesg` (`xl dmesg | grep -iE 'machine check|mce|hardware error' | tail -20`); each command under `timeout 20`; never writes.
- [ ] **Step 1:** Tests with a fake `run`: curl exit 90 -> `IloError kind "pin"`; exit 28 -> `"timeout"`; HTTP 401 body -> `"auth"`; a bad pin string -> refused before `run` is called; `cred` returning null -> refused, no request. `getLogTail` with count 80 requests only `?page=3` (the last page holds 20, not fewer than 10); with count 61 requests `?page=3` (holding 1) and `?page=2`. `reset("Nmi")` posts `{"ResetType":"Nmi"}` to `Systems/1/Actions/ComputerSystem.Reset/` with role admin.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement. `bash -n` on `hw-read.sh`; one read-only live run: `ssh … 'bash -s' < projects/xcpng-migration/host/hw-read.sh | head`.
- [ ] **Step 4:** Self-test PASS.
- [ ] **Step 5:** Commit `phase 12: iLO client (pinned, monitor/admin roles) and dom0 hw-read.sh`.

### Task 4: Decisions for A1, A1b and A2

**Files:**
- Modify: `projects/management-agent/broker/hw-rules.ts`
- Modify: `projects/management-agent/broker/hardware-selftest.ts`
- Modify: `projects/management-agent/broker/broker.ts` (`LockInfo` gains `kind?: "maintenance"`) and `projects/xcpng-migration/scripts/with-ops-lock.sh` (`--maintenance` flag writes `"kind":"maintenance"` into `owner.json`); both changed together per AGENTS.md.

**Interfaces:**
- Produces:
  - `type Probes = { dom0: boolean; xapi: boolean; xo: boolean; keep: boolean; router: boolean; ilo: boolean; power: string; post: string }` (`keep` = at least one keep-running VM answers)
  - `type HwState = { silentSince: string | null; a1: null | { at: string; stopped: string[]; phase: "shutting" | "down" | "powerbutton" }; a2: null | { phase: "nmi-sent" | "forced" | "booting" | "starting" | "done" | "failed"; at: string; running: string[] }; lastResetAt: string | null; breaker: boolean; observedTicks: { overheat: number; hung: number }; wouldAct: { at: string; scope: string; what: string }[] }`
  - `decideOverheat(findings: Finding[], st: HwState, cfg: HwConfig, lock: { kind?: string } | null, guestsDown: boolean, pctOfCritical: number): "none" | "shutdown" | "powerbutton" | "refuse-maintenance"`
  - `decideHung(p: Probes, st: HwState, cfg: HwConfig, lock: { kind?: string } | null, nowMs: number): { action: "none" | "clock" | "nmi" | "force" | "refuse-maintenance" | "breaker"; silentSince: string | null }`
- [ ] **Step 1: Failing tests:**
  - A `critical` `temp:*` finding -> `"shutdown"`; same with lock `{kind:"maintenance"}` -> `"refuse-maintenance"`; with a job lock (no kind) -> `"shutdown"`.
  - `guestsDown` true and `pctOfCritical` 0.95 on two readings -> `"powerbutton"`; 0.94 -> `"none"`.
  - All probes false, router true, iLO true, power On, post `FinishedPost`, silent for 14 min -> `"clock"`; 15 min -> `"nmi"`.
  - Router false -> `"none"` and `silentSince` null (Review Focus 3). iLO false -> `"none"` (Review Focus 2). power `Off` -> `"none"`. `keep` true -> `"none"`, clock cleared.
  - `lastResetAt` 23 h ago -> `"breaker"`; 25 h ago -> `"nmi"`. `breaker` true -> `"none"`.
  - Phase `nmi-sent` 5 min ago and still silent -> `"force"`; 4 min -> `"none"`.
  - `with-ops-lock.sh --maintenance` writes `kind`; `lockStatus` returns it (self-test reads a temp lock dir).
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement (pure functions; no clocks inside: `nowMs` passed in). `zsh -n with-ops-lock.sh`.
- [ ] **Step 4:** PASS.
- [ ] **Step 5:** Commit `phase 12: overheat and hung-host decisions; maintenance lock kind`.

### Task 5: The loop (`hardware.ts`), CHANGES.md helper and broker wiring

**Files:**
- Create: `projects/management-agent/broker/hardware.ts`
- Modify: `projects/management-agent/broker/broker.ts` (deps builder `hardwareDeps()` near `guardDeps()` `:1375`; start near `:2864` as `if (process.env.HARDWARE_OFF !== "1") { hardware = createHardware(hardwareDeps()); hardware.start(); }`; route `[/^\/v1\/hardware$/, () => hardware ? hardware.status() : { running: false }]` in `ROUTES` `:1468` and its path in `ROUTE_PATHS` `:1509`; POST route `/v1/hardware/test-push`; new `async function changesmd(what: string, where: string, undo: string)` appending a row to `projects/xcpng-migration/CHANGES.md`)
- Modify: `projects/management-agent/broker/hardware-selftest.ts`

**Interfaces:**
- Consumes: Tasks 2-4; `run`, `xo`, `xoPost`, `vms()`, `tcpProbe`, `lockStatus`, `logmd`, `notifyMac`, `SITE`.
- Produces: `createHardware(d: HardwareDeps): { tick(): Promise<void>; slowTick(): Promise<void>; status(): object; start(): void }` with `HardwareDeps = { stateDir; ilo: ReturnType<typeof createIlo>; dom0Read: () => Promise<string>; probes: () => Promise<Omit<Probes, "power" | "post">>; vms: () => Promise<{ uuid: string; name: string; ip: string | null; running: boolean; tags: string[] }[]>; xoVmIp: string; shutdown: (uuid: string) => Promise<boolean>; startVm: (uuid: string) => Promise<boolean>; autopilotOff: (why: string) => Promise<void>; health: () => Promise<{ pass: boolean; line: string }>; lock: () => { kind?: string; holder?: string } | null; push: (prio: -1 | 0 | 1 | 2, title: string, text: string) => Promise<void>; logmd; changesmd; notify; now? }`.
  - Files: `hardware.json` (config, default `DEFAULT_HW_CONFIG`, unreadable -> keep last good, as guard), `hardware-state.json` (`HwState` + `Baseline` + `Prev` + last `Readings`), written with a local `writeAtomic` (copy of guard's, mode 0600).
  - `tick` every 30 s: Thermal + System + probes; `slowTick` every 5 min (and at once after an A1/A2 event): Power, IML/IEL tails, `dom0Read`. Baseline is taken on the first complete read and stored; missing fans at that moment become `fansMissing`.
  - In `observe`: record `wouldAct`, push priority 0 "WOULD …", never act. Count `observedTicks` per scope.
  - A1: `autopilotOff` writes `STATE_DIR/autopilot.json` `{ "enabled": false }` (the switch the autopilot reads); shutdown order sandboxes (`sandbox` tag), `agent-built`, rest; skip the VM whose `ip === xoVmIp`.
  - A2: persist `lastResetAt` and `a2.phase = "nmi-sent"` BEFORE calling `ilo.reset("Nmi")` (Review Focus 4); after `ForceRestart`, poll probes up to `bootWaitMin`; `health()` runs `zsh scripts/host-health.sh` (exit code 0 = pass); staged starts: keep-running first, one at a time, pausing while any finding is `watch`+, stopping on `alert`; if `a1` was in force, start nothing.
- [ ] **Step 1: Failing tests** (fake deps, tmp dir, injected `now`): a hot fixture series in `act` -> shutdown called for sandboxes first and never for the VM with `ip === xoVmIp`, `autopilotOff` called once, `changesmd` once; same series in `observe` -> no shutdown, one `wouldAct`, one priority-0 push; hung probes for 15 min in `act` -> `reset("Nmi")` once, state on disk shows `lastResetAt` before the call returns (fake reset reads the state file); a new `createHardware` on the same dir after `nmi-sent` does not send a second NMI; 5 min later still silent -> `ForceRestart`; health fail -> `breaker` true and push priority 2; iLO `get` throwing `timeout` -> `status().stale` lists it and no action.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement and wire. `module.stripTypeScriptTypes` parse check on every touched `.ts`.
- [ ] **Step 4:** Self-test PASS (expect the total check count to rise; record it).
- [ ] **Step 5:** Commit `phase 12: hardware loop, CHANGES.md helper, /v1/hardware`.

### Task 6: Pushover sender (`push.ts`)

**Files:**
- Create: `projects/management-agent/broker/push.ts`
- Modify: `projects/management-agent/broker/broker.ts` (`hardwareDeps().push`), `hardware-selftest.ts`

**Interfaces:**
- Produces: `createPush(o: { secret: (n: string) => Promise<string | null>; run: typeof run; mac: (t: string, x: string) => Promise<void>; logmd; siteValues: () => string[]; now?: () => number }): { send(prio: -1 | 0 | 1 | 2, title: string, text: string): Promise<"sent" | "mac" | "limited"> }`
  - `pushText(text: string, siteValues: string[]): string`: replaces any site value (addresses, VM names from the last `vms()`, MACs, the domain) with `[host]`/`[vm]`, strips URLs, clips to 200 characters.
  - POST `https://api.pushover.net/1/messages.json` with curl `--form-string` fields read from a here-string on stdin (`-F @-` is not allowed: use `--form-string` values passed through a temporary 0600 config file deleted at once, or curl `-K -` with `form-string = "…"` lines). Priority 2 adds `retry=60`, `expire=3600`.
  - End-to-end: implement Pushover's documented encrypted mode (`encrypted=1`, fields per support.pushover.net/i244) with `PUSHOVER_E2E_KEY`; if the API rejects encryption with priority 2, send that one unencrypted and log "sent unencrypted (emergency)".
  - Rate: at most 6 non-emergency sends per rolling hour; excess returns `"limited"`. Missing token/user/key or non-2xx -> `mac` fallback, LOG.md line at most once an hour (Review Focus 5).
- [ ] **Step 1: Failing tests:** `pushText` removes an RFC 5737 address, a VM name in `siteValues`, `02:00:00:00:00:01` and `https://x.example/`; clips 300 characters to 200. Seventh normal send in an hour -> `"limited"`; a priority-2 send after that -> sent. Missing `PUSHOVER_APP_TOKEN` -> `"mac"`, `mac` called, `logmd` once across two calls. Fake curl non-zero -> `"mac"`. The curl argv never contains the token string.
- [ ] **Step 2:** Run; FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `phase 12: Pushover sender with site-value scrub, rate limit and Mac fallback`.

### Task 7: Control script and iLO monitor account

**Files:**
- Create: `projects/xcpng-migration/scripts/hardware-ctl.sh`
- Create: `projects/xcpng-migration/scripts/ilo-monitor-account.sh`

**Interfaces:**
- `hardware-ctl.sh status | on | off | mode <overheat|hung> <observe|act> | reset | test-push` (pattern of `guard-ctl.sh`: writes `STATE_DIR/hardware.json` with the inline Python `put()`, `reset` writes `hardware-reset.json` that the loop consumes to clear `breaker` and `a1`/`a2`; `status` and `test-push` call the broker with `BROKER_TOKEN` via `curl -K -`; every change logged with the actor line).
- `ilo-monitor-account.sh create | check`: `create` (host change, owner's OK) generates `ILO_MONITOR_PASSWORD` with `secret_new`, stores `ILO_MONITOR_USER` = `vmh-monitor`, and POSTs to `AccountService/Accounts/` with `Oem.Hp.Privileges` all false except `LoginPriv: true` (admin role via `ilo-redfish.sh`); `check` reads `Systems/1/` with `ILO_USER_ITEM=ILO_MONITOR_USER ILO_PW_ITEM=ILO_MONITOR_PASSWORD` and then confirms a POST to `Systems/1/Actions/ComputerSystem.Reset/` with `ResetType: "Nmi"` is REFUSED (expects HTTP 400/403; if it is accepted the script prints `DANGER` and exits 1). Never prints a secret.
- [ ] **Step 1:** `zsh -n` both. **Step 2:** `hardware-ctl.sh status` against a broker started from the worktree with `HARDWARE_OFF` unset (or the selftest); `mode hung act` then `status` shows it; revert to observe. **Step 3:** Commit `phase 12: hardware-ctl.sh, ilo-monitor-account.sh`. (Running `ilo-monitor-account.sh create` is part of Task 10, with the owner's OK.)

### Task 8: Agent duty, tool and triage

**Files:**
- Modify: `projects/management-agent/agent/src/duties.ts` (new `hardware` entry in `DUTIES` `:217`: `title: "hardware"`, `every: 2 * MIN`, `quiet: true` (the broker pushes), `check` = `brokerGet(d.broker, "hardware")`, `diff()` over findings with level `alert`/`critical` -> `alert`/`recovered`, `watch` -> `info`, actions and would-acts -> `info`)
- Modify: `projects/management-agent/agent/src/skills.ts` (`read("hardware_status", "Hardware: fans, temperatures, RAID controller, disks, PSUs, iLO log, monitor scopes and last actions (read-only).", obj({}), () => "hardware")` near `:228`)
- Modify: `projects/management-agent/agent/src/main.ts` (`:564` triage tool list gains `hardware_status`; standing instructions text in `skills.ts` `INSTRUCTIONS` gain one line on the hardware monitor)
- Modify: `projects/management-agent/agent/src/mcp.ts:52` (agent_watch description lists the `hardware` duty)
- Test: `agent/tests/duties-test.ts`, `agent/tests/tools-test.ts`
- [ ] **Step 1: Failing tests:** duties-test: a broker stub returning a `critical` finding `temp:ctrl` -> one `alert` item; next call without it -> `recovered`; a `watch` finding -> `info`. tools-test: `hardware_status` exists, is read-only (`replay: "safe"`), and E020 sees the `hardware` title in `agent_watch`; the triage prompt names `hardware_status`.
- [ ] **Step 2:** Run `node projects/management-agent/agent/tests/duties-test.ts` and `tools-test.ts`; FAIL. **Step 3:** Implement. **Step 4:** PASS (all agent tests listed in AGENTS.md).
- [ ] **Step 5:** Commit `phase 12: hardware duty, hardware_status tool, triage`.

### Task 9: Console panel

**Files:**
- Modify: `projects/management-agent/agent/src/ui.ts:66` (`VIEW_VERBS` + `"hardware"`)
- Modify: `projects/management-agent/agent/web/panels.js` (`renderHost()` `:38` gains a hardware section from `view("hardware")`: fans (missing shown as such), the five hottest sensors as bars against their limit, controller status/temperature/firmware, array and disks, PSUs, last five IML entries, both scopes with mode and observed hours, last action). Guest-derived text rendered with `textContent` only.
- Modify: `projects/management-agent/agent/web-dev/fixtures.js` (`MOCK_MISC.hardware`, placeholder values), `web-dev/ui-test.mjs` (checks: the panel renders, the controller bar width matches 45/80, a `critical` fixture variant shows the alert style)
- [ ] **Step 1:** Add the ui-test checks; run `node web-dev/build-mockup.mjs /tmp/m.html && node web-dev/ui-test.mjs /tmp/m.html`; FAIL. **Step 2:** Implement. **Step 3:** All console tests pass (ui-test, scene3d-test, scene3d-layout-test). **Step 4:** Commit `phase 12: hardware panel on the host view`.

### Task 10: Rules text, records and deployment (owner present)

**Files:**
- Modify: `AGENTS.md` (tests table row for the hardware self-test; "Changing the host": the three pre-authorised iLO power actions and their conditions), `skills/xcp-ng/SKILL.md` and `~/.claude/skills/xcp-ng/SKILL.md` (same rule; `hardware-ctl.sh`), local `CLAUDE.md` ("The host acts on its own": hardware monitor entry), `projects/management-agent/PHASE12.md` (local: as built, limits), `PLAN.md` phase table; `BROKER_PHASE`/`AGENT_PHASE` to 12.
- [ ] **Step 1:** Review the whole branch (`superpowers:requesting-code-review`), fix, merge to master by fast-forward.
- [ ] **Step 2 (owner's OK):** `with-ops-lock.sh "create iLO monitor account" -- zsh scripts/ilo-monitor-account.sh create`, then `check` (must show the read works and the NMI is refused).
- [ ] **Step 3 (owner):** saves `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY`, `PUSHOVER_E2E_KEY` with `security add-generic-password -s vmh000-xcpng -a <NAME> -w` (typed by the owner, prompted), enters the E2E key in the iPhone app.
- [ ] **Step 4:** Broker self-test PASS, `ops.lock` free, `launchctl kickstart -k gui/$(id -u)/local.vmh000.agent-broker`; `cd projects/management-agent/agent && zsh up.sh`.
- [ ] **Step 5:** `hardware-ctl.sh status` shows both scopes `observe`, a baseline with Fan 2 missing, controller temperature present; `hardware-ctl.sh test-push` arrives on the phone (owner confirms); Watch feed shows the `hardware` duty.
- [ ] **Step 6:** Records: LOG.md, CHANGES.md (new iLO account, Keychain items, broker/agent deploy), journal. Commit; push only when the owner asks. Stop the 2026-12-08 tripwire job once the monitor is reading (it ends by itself the next morning).
- [ ] **Step 7 (after about a week):** the owner reads `hardware-ctl.sh status` (would-acts, observed hours) and switches scopes to `act` by hand.
