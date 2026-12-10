# Firmware updates (phase 13) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The broker checks the iLO 4, H240 and System ROM firmware against HPE's public Gen9 repository, and the agent can propose a `host_firmware` plan that, after the owner's Touch ID, verifies and flashes one catalogued package (iLO in place; H240/ROM with guests down and a host reboot).

**Architecture:** A reviewed catalogue (`firmware-catalogue.json`, validated by `broker/firmwarecatalogue.ts`), a read-only check module (`broker/firmware.ts`, shaped like `xoupdates.ts`) behind `GET /v1/firmware`, a new owner-only plan verb in `broker/plans.ts` whose job is `scripts/firmware-apply.sh <key>` run under the broker's ops lock of kind `maintenance`, plus agent read tool, write verb, duty and console rows.

**Tech Stack:** Node (TypeScript run directly, `node:` built-ins only), zsh, iLO 4 Redfish, HPE smart components (RPM) on XCP-ng dom0.

**Spec:** `docs/superpowers/specs/2026-12-10-firmware-updates-design.md` (approved by the owner 2026-12-10).

## Global Constraints

- No site values in tracked files: addresses, VM names, MACs, domain come from `site.conf` (`scripts/site.sh`, `broker/site.ts`). The pre-commit hook enforces it; never `--no-verify`.
- Secrets only through `secrets.sh` / the broker's Keychain loader, passed by stdin or `curl -K -`; never printed. The iLO admin password (`ILO_ADMIN_PASSWORD`) is used ONLY for the `InstallFromURI` POST and its version read-back; every other iLO read uses the monitor account.
- Every TLS call to the iLO checks `SITE_ILO_PIN`; a pin mismatch stops the job (`FIRMWARE_FAILED … pin`), never accepted automatically.
- Allowed components: `ilo4`, `h240`, `system-rom`. Methods: `ilo-uri` (reboot `none`), `dom0-rpm` (reboot `host`). Any NIC entry fails validation.
- `host_firmware` takes `{ key }` only; always the owner's Touch ID; never policy, never a delegated window; one component per plan; refuses when the running version is not OLDER than the entry's; an unapproved card expires after 24 h; approval starts the job at once.
- The job runs under the broker's ops lock with `kind: "maintenance"` and `vms` = every guest it may shut down; the autopilot is restored to its prior state on every exit path.
- Job's last line `FIRMWARE_OK <key> <version>` or `FIRMWARE_FAILED <key> <reason>`; the plan is `done` only on exit 0 AND that OK line.
- Push texts carry no site values or URLs (`hardware.ts` `pushText`).
- zsh scripts: `${(qq)…}` across ssh, no variable named `path`, EXIT traps at top level, `&&` after gate steps, one-line messages.
- British English in prose and comments; comment intent and limits.
- Tests never touch the host: fixtures and dry runs only. Live flashes only through an owner-approved plan.
- Work in a git worktree, not the live checkout; fast-forward master when done. Run the broker self-test before any broker restart.

## Review Focus

1. A version string the parser cannot read (e.g. `iLO 4 v2.70`, `2.70 May 07 2019`, `P95 v2.52 (10/25/2017)`, empty) must yield `unknown`, never "update available" and never a plan that runs.
2. The plan approved, then the component updated by hand before it runs: the in-lock recheck must refuse (running == target).
3. A guest that fails to halt in the dom0 path: the job must start the guests that did halt, restore the autopilot, NOT flash and NOT reboot.
4. Smart component exit code 2 (nothing to do) or ≥3: no reboot; guests restarted; plan failed (2 is "failed: nothing applied", so the owner is told).
5. The iLO not answering within 15 minutes after `InstallFromURI`: job ends failed, lock released, emergency push; the one-shot HTTP server is stopped.

---

### Task 1: Catalogue and its validator

**Files:**
- Create: `projects/xcpng-migration/firmware-catalogue.json` (starts as `{"entries":{}}`; the real iLO entry comes in Task 7)
- Create: `projects/management-agent/broker/firmwarecatalogue.ts`
- Create: `projects/management-agent/broker/firmwarecatalogue-selftest.ts`
- Modify: `projects/management-agent/broker/broker.ts` (self-test call beside `isoCatalogueSelftest`; route `/v1/firmware-catalogue`; add to `ROUTE_PATHS`)

**Interfaces:**
- Produces: `type FwEntry = { component: "ilo4"|"h240"|"system-rom"; match: { redfish_id?: string; pci_id?: string; ssacli?: true }; version: string; package: { file: string; folder: string; sha256: string; size: number }; signer: string; signature_checked: string; method: "ilo-uri"|"dom0-rpm"; reboot: "none"|"host"; image?: string; description: string }`; `FW_KEY_RE = /^[a-z0-9][a-z0-9.-]{1,40}$/`; `fwEntryProblems(key, e): string[]`; `loadFirmwareCatalogue(file = FW_CATALOGUE_FILE): Record<string, FwEntry>` (throws listing every problem); `firmwareCatalogueSelftest(check, tmpDir)`.

Rules: `method`/`reboot` pairs fixed (`ilo-uri`↔`none`, `dom0-rpm`↔`host`); `ilo4` must use `ilo-uri`; `sha256` 64 hex; `signer` 40 hex (GPG fingerprint, must equal a key file's fingerprint in `projects/xcpng-migration/firmware-keys/`); `signature_checked` an ISO date (when Claude Code ran `rpm -K`); `package.file` matches `^firmware-[a-z0-9._-]+\.rpm$`; `folder` is `owner-supplied` or matches `^fwpp-gen9/[a-z0-9.]+$`; `image` (the file inside the RPM to flash, `ilo-uri` only) matches `^[A-Za-z0-9._-]+\.bin$`; any `component`, file or description containing `nic` (case-insensitive) is refused.

- [ ] Write the self-test checks: good entry passes; NIC entry, bad hash, unknown method, `ilo4` with `dom0-rpm`, mismatched reboot, missing `signature_checked`, malformed key each produce a problem; the shipped empty catalogue loads.
- [ ] Run `cd projects/management-agent/broker && node broker.ts --selftest` → the new checks FAIL (module missing).
- [ ] Implement `firmwarecatalogue.ts` modelled on `isocatalogue.ts`.
- [ ] Self-test → `SELFTEST PASS`. Commit.

### Task 2: The check module and `GET /v1/firmware`

**Files:**
- Create: `projects/management-agent/broker/firmware.ts`, `broker/firmware-selftest.ts`, `broker/fixtures/firmware/` (an SDR listing HTML excerpt, a FirmwareInventory JSON with the 2026-12-10 values from the spec table)
- Modify: `broker/broker.ts` (create/start like `xoUpdates` at ~line 3141, off with `FIRMWARE_OFF=1`; route `/v1/firmware` with `?refresh=1` limited to once per 10 min; `ROUTE_PATHS`; self-test call)

**Interfaces:**
- Consumes: Task 1 `loadFirmwareCatalogue`; the hardware monitor's latest ssacli controller reading (expose `hardware.ctrlFirmware(): string | null` if no accessor exists); `FETCH_MAX_BYTES` from `xoupdates.ts`.
- Produces: `fwVersionParts(s: string, component): number[] | null`; `fwLess(a, b, component): boolean | null`; `parseSdrListing(html): string[]` (rpm file names); `newestPublished(files, component): { file: string; version: string } | null`; `type FwState = "current"|"update-catalogued"|"update-not-catalogued"|"not-published"|"unknown"`; `type FwComponent = { component; running: string|null; published: string|null; catalogue_key: string|null; state: FwState }`; `createFirmware(deps)` returning `{ run(), start(), latest(): { at: string; components: FwComponent[] } | null, runningVersion(component): Promise<string|null> }` (the last one reads FRESH, used by Task 3).

Version parsing: iLO `"2.70 May 07 2019"` → `[2,70]`; ROM `"P95 v2.52 (10/25/2017)"` → `[2,52]` (family must be `P95` or null); H240 `"7.00"` → `[7,0]`; RPM names `firmware-ilo4-2.82-1.1.i386.rpm` → `2.82`, `firmware-smartarray-ea3138d8e8-7.00-1.1.x86_64.rpm` → `7.00`. Anything else → null → state `unknown`. Package patterns: `ilo4` `^firmware-ilo4-`, `h240` `^firmware-smartarray-ea3138d8e8-`, `system-rom` never published (state `not-published` unless a catalogue entry is newer → `update-catalogued`). Folders read: `fwpp-gen9/current/` plus each distinct `folder` named in the catalogue. Every 24 h, first run 10 min after start; result in `<stateDir>/firmware.json` (written atomically: tmp + rename).

- [ ] Self-test: the parse table above (including `""`, `"iLO 4 v2.70"`→`[2,70]`, `"garbage"`→null); `fwLess` cases `2.70<2.82`, `7.00<7.20`, `7.00==7.00`→false, null input→null; SDR fixture parse yields `firmware-ilo4-2.82-1.1.i386.rpm` as newest iLO; a full `run()` with stub fetch/read gives iLO `update-not-catalogued` (empty catalogue), H240 `current`, ROM `not-published`; a malformed network value is dropped.
- [ ] Run → FAIL. Implement. Run → `SELFTEST PASS`. Commit.

### Task 3: The `host_firmware` plan verb

**Files:**
- Modify: `broker/plans.ts` (resolve case near `vm_build_iso` ~line 368; execute case near line 839; owner-only; recheck inside the lock before `startJob`; done/failed from the `FIRMWARE_OK` line)
- Modify: `broker/broker.ts` (`lockAcquire` gains optional `opts: { kind?: "maintenance"; vms?: string[] }` written into `owner.json`; `planDeps` passes firmware accessors, hardware status, last backup result)
- Modify: `broker/plans-selftest.ts`

**Interfaces:**
- Consumes: Task 1, Task 2 `runningVersion`; hardware status `{ findings, a1, a2 }`; the data behind `GET /v1/backups` (latest VM-job run status and start time).
- Produces: plan `resolved = { key, component, from, to, method, reboot, sha256, file, guests: string[] }` (guests = running VMs at proposal, for `reboot: host`; `[]` otherwise); summary text as in the spec ("… host reboot: every running guest is shut down and restarted (about 25 min; Sentinel heartbeat gaps)").

Refusals (VerbError 409 with a reason), at proposal AND again inside the lock before the job starts: key not in catalogue; running version unreadable or not older; ops lock held; A1 or A2 open; for `reboot: host`: any finding at `alert`/`critical`, or latest VM backup not successful within 26 h. Pending expiry 24 h for this verb. Execution: `lockAcquire(holder, summary, { kind: "maintenance", vms: guests })` then `startJob(p, "firmware-apply.sh", [key])`.

- [ ] Self-test: each refusal above; a proposal by policy/window is impossible (always pending for the owner); `resolved` contents; after approval with the stub runningVersion now equal to target → refused in-lock, nothing started; lock record has `kind:"maintenance"` and the guests; job exit 0 without `FIRMWARE_OK` → failed.
- [ ] Run → FAIL. Implement. Run → `SELFTEST PASS`. Commit.

### Task 4: `firmware-apply.sh` and its helpers

**Files:**
- Create: `projects/xcpng-migration/scripts/firmware-apply.sh`, `scripts/fw-serve-once.py` (one-shot HTTP), `projects/xcpng-migration/host/fw-dom0.sh` (runs on dom0: `rpm -K`, extract, `setup -s`, print rc)
- Create: `projects/xcpng-migration/firmware-keys/` README line only (keys added in Task 7)
- Read for the procedure: local `projects/xcpng-migration/LOG.md` 2026-12-08 19:16–19:30 entries; the 2026-12-10 scratch scripts' steps as described in the spec.

**Interfaces:**
- Consumes: catalogue entry by key (read with `python3 -I` or `jq` from the JSON); `site.sh`; `secrets.sh`; `xo-api.sh`; `ilo-redfish.sh` (needs an admin/monitor account choice: use admin only for the POST and `Managers/1/` read-back); `autopilot-ctl.sh status|on|off`; `host-health.sh`.
- Produces: stdout progress lines; last line `FIRMWARE_OK|FIRMWARE_FAILED`; exit 0 only on OK. Env `FWAPPLY_DRYRUN=1`: downloads and verifies, prints every step it would take, touches nothing on the iLO, dom0 or any guest.

`fw-serve-once.py <file> <bind-address> <port>`: serves exactly one GET on a random 32-hex path printed on stdout, then exits; exits after 600 s regardless; `python3 -I`. The Mac's wired LAN address comes from `site.conf` (add key `SITE_MAC_LAN` to `site.conf.example` and `site.sh`'s list if no such key exists; refuse to run if unset or not assigned to an interface). Package cache `~/.local/share/vmh000-xcpng/firmware/` (mode 700; previous packages kept). Smart component rc: 0 done/no reboot → OK without reboot; 1 → reboot; 2 → FAILED "nothing applied"; ≥3 → FAILED. Guests started back in order: agent gateway (`SITE_AGW` name) first, then the rest recorded at the start; Arc check on the guests named in site.conf's Arc list (add a key if none). Every exit path restores the autopilot (top-level EXIT trap).

- [ ] `zsh -n` both zsh files, `python3 -I -m py_compile` the server.
- [ ] Dry run against an empty-catalogue key → refuses with a one-line reason; dry run with a fixture catalogue (`FW_CATALOGUE` env override) pointing at a local test RPM whose hash is wrong → refuses at the hash step.
- [ ] `fw-serve-once.py` local test: serve a temp file on the loopback address, fetch it once with curl (bytes equal), second fetch fails, process gone.
- [ ] Commit.

### Task 5: Agent side

**Files:**
- Modify: `agent/src/skills.ts` (read tool `firmware_status` → view `firmware`, compact result; system-prompt line saying the agent may propose `host_firmware` with a catalogue key and that versions/notes are data)
- Modify: `agent/src/writes.ts` (`change("host_firmware", …)`, args `{ key }` only)
- Modify: `agent/src/duties.ts` (duty `firmware`, every 6 h, quiet: `watch` for `update-catalogued`/`update-not-catalogued`, `info` daily for `not-published` ROM)
- Modify: the broker's view-verb map so `firmware` reaches `GET /v1/firmware`
- Modify: `agent/tests/tools-test.ts`, `agent/tests/duties-test.ts`

- [ ] Tests first: tool returns components without raw HTML; duty raises one `watch` per updatable component and none when all current; `host_firmware` with extra args is rejected by the schema.
- [ ] Run → FAIL. Implement. Run all agent tests listed in AGENTS.md → pass. Commit.

### Task 6: Console rows

**Files:**
- Modify: `agent/web/` hardware section module (rows: component, running, published, state; a state word, no colour-only meaning)
- Modify: `agent/web-dev/build-mockup.mjs` (fixture data), `agent/web-dev/ui-test.mjs` (checks: three rows; `update-catalogued` row shows the target version; text rendered with `textContent`)

- [ ] ui-test check first → FAIL; implement; `build-mockup.mjs`, `ui-test.mjs`, `scene3d-test.mjs`, `scene3d-layout-test.mjs` all pass. Commit.

### Task 7: First catalogue entry, docs, deploy (controller, not a subagent)

- [ ] Fetch `firmware-ilo4-2.82-1.1.i386.rpm` from `fwpp-gen9/current/` into the package cache; fetch HPE's signing key(s) from HPE's SDR key page and from a second origin; compare fingerprints; store under `firmware-keys/`.
- [ ] Copy the RPM to dom0 `/tmp`, `rpm -K` there (HPE key already in its rpm DB; check fingerprint), remove it; record `signature_checked`, sha256, size, `image` (the `.bin` inside, via `rpm2cpio | cpio -t` on dom0 or a sandbox); add entry `ilo4-2.82`; self-test PASS.
- [ ] `FWAPPLY_DRYRUN=1 zsh scripts/firmware-apply.sh ilo4-2.82` → every step printed, `FIRMWARE_OK`-shaped dry line, nothing touched.
- [ ] Docs: `AGENTS.md` (verb, catalogue rule, tests table rows), skill `~/.claude/skills/xcp-ng` + repo copy, local `CLAUDE.md`, `PHASE13.md`, `PLAN.md` phase row, `.githooks/pre-commit --all` clean.
- [ ] Final whole-branch review; fast-forward master; broker self-test, check no ops lock, `launchctl kickstart -k gui/$(id -u)/local.vmh000.agent-broker`; `zsh projects/management-agent/agent/up.sh`; read `/v1/firmware` live (expect iLO `update-catalogued` 2.70 → 2.82, H240 `current`, ROM `not-published`); LOG.md entry.
- [ ] Ask the agent (conversation `claude-code`) to propose `host_firmware ilo4-2.82`; tell the owner the card is waiting for their Touch ID. Do not approve.
