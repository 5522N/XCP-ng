# Firmware updates by the management agent: design

Date: 2026-12-10. Status: awaiting the owner's approval. Phase: 13 (local notes go in `projects/management-agent/PHASE13.md`).
This document holds no site values: addresses, VM names and the iLO's identity come from `site.conf` and the broker's
state at run time, as everywhere else in this repository.

## Why

On 2026-12-10 the owner asked the agent "Are there any further firmware updates available for the server?" and it
could not answer: the hardware monitor reads the RAID controller's firmware version, but nothing compares any
component with what HPE publishes, and the agent has no way to install firmware. On 2026-12-08 the H240's firmware
had to be updated by hand from a Claude Code session (6.06 to 7.00, a lock-up fix) with the guests shut down and the
host rebooted. The owner wants the agent to **check for firmware updates and apply them itself**, after their Touch ID
(owner's answer, 2026-12-10: "apply updates it's self"; approach 1 below chosen the same day).

## What the host runs and what HPE publishes (read 2026-12-10, read-only)

| Component | Redfish `Systems/1/FirmwareInventory/` | Free from HPE's public repository (SDR `fwpp-gen9`) |
|---|---|---|
| iLO 4 (`SystemBMC`) | 2.70 (May 2019) | `firmware-ilo4` up to **2.82** |
| Smart HBA H240 (slot 4) | 7.00 | `firmware-smartarray-ea3138d8e8-7.00` (in `2022.03.0`; nothing newer found in `current`) |
| System ROM P95 (`SystemRomActive`) | v2.52 (2017); backup v2.40 | **not in the public repository**: Gen9 ROMs probably need an HPE support entitlement |
| HPE 330i NIC (embedded) | 20.6.61 | Broadcom NIC packages exist; **excluded** (see non-goals) |
| Intelligent Provisioning, SPS, CPLD, PDT | 2.61.8, 3.1.3.21.8, 0x0B, 22.03 | out of scope for now |

iLO 4 offers `Managers/1/UpdateService/Actions/HpiLOFirmwareUpdate.InstallFromURI/` (seen 2026-12-10): the iLO
fetches an image from an HTTP URI and flashes itself; the iLO restarts, the host keeps running.

## Goals

1. **Check**: the broker regularly compares every in-scope component's running version with HPE's public repository
   and keeps the result; the agent can answer "are there firmware updates?" from it, and a newer version raises a
   `watch` finding in the Watch feed (no push).
2. **Apply** one component at a time, **only after the owner's Touch ID** on a plan card that names the component, the
   running version, the target version, the package's SHA-256 and whether the host must reboot (and so every guest
   go down).
3. **Verify before flashing**: the package's hash must match a pinned catalogue entry AND its RPM signature must check
   against a pinned HPE key; the target version must be newer than the running one.
4. **Verify after flashing**: read the component's version back from the hardware itself (Redfish inventory, ssacli),
   run `host-health.sh`, bring the guests back as they were, check Azure Arc on the Arc guests.
5. **Record** everything as today: LOG.md entry, CHANGES.md row (with the undo: the previous package, kept), activity
   in the plan, a push to the owner's phone at the start and end of a host-reboot update.

## Non-goals

- **The NIC.** It carries the host's management bond; a failed flash cuts every route except the iLO. The catalogue
  refuses NIC entries outright.
- Automatic updates without the owner's Touch ID, scheduling updates by itself, or batching several components in one
  plan.
- HPE's Smart Update Manager / Service Pack ISO, and anything needing an HPE support login from the agent.
- Intelligent Provisioning, SPS, CPLD and PDT (CPLD flashes need a full power cycle; out of scope until asked).
- Downgrades (a rollback is a separate, owner-driven decision).

## Anti-goals (a failure even if it works)

- Flashing anything whose bytes were not checked against BOTH the pinned hash and HPE's signature.
- Rebooting the host after a flash that reported failure, or with a guest that did not shut down cleanly.
- The hardware monitor acting (A1/A2) or the autopilot restarting guests during an update.
- The iLO administrator password used for anything but the iLO flash itself, or any credential, address or URL in a
  push message.
- A package fetched from the internet reaching dom0 or the iLO before it is verified on the Mac.
- The model deciding anything: it may propose a plan for a catalogue key; code checks everything else.

## Constraints

- Credentials stay in the broker / Keychain (`ILO_ADMIN_PASSWORD` for the iLO flash, the admin SSH key for dom0); the
  iLO is reached with the TLS pin check (`SITE_ILO_PIN`), dom0 with host-key checking.
- Every host change runs under the operation lock naming the VMs it touches, plus the **maintenance** lock
  (`with-ops-lock.sh --maintenance`) for the whole update, so the hardware monitor refuses to act and does not count
  the host's silence; the autopilot is switched off for the update and back on only if it was on.
- Tests must not touch the host: the broker self-test covers the catalogue, plan validation and the version compare
  with fixtures; the first real flash of each method is an owner-approved live run.
- Repository rules: no site values in tracked files, British English, zsh scripts, `&&` chains after gate steps.

## Approaches considered

1. **A pinned firmware catalogue (chosen by the owner, 2026-12-10).** Like `iso-catalogue.json`: a reviewed JSON list
   of installable packages (component, version, package file, SHA-256, HPE key fingerprint, method, reboot needed),
   a broker check that reports newer versions, a new plan verb `host_firmware` that takes a catalogue key only, and
   one job script per method. Cost: a newly published version is reported at once but becomes installable only after
   a reviewed commit adds its entry.
2. HPE's Smart Update Manager or the Service Pack ISO. Heavy, needs an entitlement, poor control over each step.
   Rejected.
3. A check in the broker plus a general "run this on dom0" plan for flashing. Every update would hang on a free-form
   command the owner must read correctly. Rejected.

## The design

### The catalogue: `projects/xcpng-migration/firmware-catalogue.json` (tracked; no site values)

One entry per installable package, keyed (e.g. `ilo4-2.82`, `h240-7.00`):

- `component`: `ilo4` | `h240` | `system-rom` (the only three allowed; anything else, NIC included, fails validation);
- `match`: how the running version is read: the Redfish inventory id (`SystemBMC`, `SystemRomActive`) or the
  PCI device id the inventory shows for the controller (`103c3239103c21c7`), plus `ssacli` for the H240;
- `version`: the target version, in the same form the hardware reports it (compare rule below);
- `package`: file name, its SDR folder (or `owner-supplied`), SHA-256, size;
- `signer`: the HPE GPG key fingerprint the RPM must verify against (key files pinned in the repository under
  `projects/xcpng-migration/firmware-keys/`, fetched once from HPE's site and compared with a second origin, as the
  ISO catalogue does for its signing keys);
- `method`: `ilo-uri` (iLO flashes the image itself) or `dom0-rpm` (HPE smart component run on dom0);
- `reboot`: `none` (iLO) or `host` (H240, ROM).

The broker validates the file at start and in the self-test (allowed components, methods, hash and fingerprint shapes,
no NIC, no duplicate keys). Adding an entry is a reviewed commit: Claude Code downloads the package, checks the
signature against the pinned key, records hash and size, and the owner sees the entry in the plan card before approving.

### The check (broker, `firmware.ts`, like `xoupdates.ts`)

- Every 24 h (first run 10 minutes after start) and on demand from the console (at most once per 10 minutes):
  1. read the running versions: Redfish `Systems/1/FirmwareInventory/` with the read-only monitor account, and the
     H240's from the hardware monitor's latest ssacli reading;
  2. fetch the SDR folder listings for `fwpp-gen9` (`current` plus the dated folders the catalogue names) from this Mac
     and pick, per component, the newest package name that matches (`firmware-ilo4-*`, `firmware-smartarray-ea3138d8e8-*`);
  3. compare, and store `<stateDir>/firmware.json`: per component the running version, newest published version, the
     catalogue key that installs it (if any), and the state: `current` | `update-catalogued` | `update-not-catalogued` |
     `not-published` (the ROM) | `unknown`.
- Strict shapes for everything read from the network (version strings, file names); anything else is dropped.
- Served as `GET /v1/firmware`; a duty `firmware` in the agent reports `update-catalogued` and `update-not-catalogued`
  at `watch`; an agent read tool `firmware_status`; a firmware panel (or rows) in the console's hardware view.
- Version compare: numeric fields left to right (`2.70` < `2.82`; `7.00` < `7.20`; ROM `v2.52` vs the package's
  `2.80`, with the date in brackets ignored). A version the parser cannot read makes the component `unknown`, never
  "update available".

### The plan verb `host_firmware` (args: `key` only)

Resolution (broker, at proposal and again just before running): the key exists in the catalogue; the component's
running version is read fresh and is OLDER than the entry's; no other plan or job holds the ops lock; no A1/A2 record
is open in the hardware monitor; for `reboot: host`, the hardware monitor's latest readings show no `alert` or
`critical` finding (do not reboot a host that is already in trouble) and the latest XO backup run succeeded within
26 h. Always the owner's Touch ID; never policy, never a delegated window. The card shows: component, running →
target, package name and SHA-256, method, "host reboot: every running guest is shut down and restarted (about 25 min;
Sentinel heartbeat gaps)" when it applies, and the list of guests that will go down.

### The job: `scripts/firmware-apply.sh <key>` (run by the broker as a job, like `iso-vm.sh`)

Common start, on the Mac:
1. download the package (or take the owner-supplied file from `~/.local/share/vmh000-xcpng/firmware/`), check size and
   SHA-256 against the catalogue, then `rpm -K` / gpg against the pinned key; extract the image (`rpm2cpio`) into a
   private folder. Keep the package in `~/.local/share/vmh000-xcpng/firmware/` (the previous one stays: the undo).
2. take the maintenance lock and the ops lock (naming every guest for `reboot: host`); push "Firmware update started:
   <component> <from> → <to>".

Method `ilo-uri` (iLO 4):
3. serve the extracted `.bin` once from the Mac on the LAN with a one-shot HTTP server bound to the Mac's LAN address
   and a random path, for at most 10 minutes; POST `InstallFromURI` with the administrator account; stop the server as
   soon as the iLO has fetched the file (or on timeout).
4. wait for the iLO to go away and come back (up to 15 minutes), then read `Managers/1/` until it reports the target
   version; check the TLS pin still matches (an iLO update can keep or regenerate its certificate: if the pin changed,
   stop, alert the owner and do NOT accept the new certificate automatically).
5. confirm the hardware monitor reads again (read-only account still works).

Method `dom0-rpm` (H240, System ROM), the 2026-12-08 procedure made into a script:
3. record which guests run and the autopilot state; autopilot off;
4. copy the package to dom0, `rpm -K` there too (the HPE key is already in dom0's rpm database for ssacli; check its
   fingerprint against the pin), `rpm -i --nodeps --noscripts` into a temporary root or the HPE-documented extract, as
   done on 2026-12-08;
5. clean-shut every running guest through XO (`clean_shutdown?sync=true`), the XO VM last from dom0 (`xe vm-shutdown`);
   any guest that does not halt cleanly ends the job here: restart the guests that did halt, autopilot back, alert;
6. run the smart component's silent install (`setup -s`); its exit code decides (HPE: 0 = done, no reboot; 1 = done,
   reboot needed; 2 = nothing to do; 3 and above = failure, probably; the builder checks HPE's current list). On
   failure: no reboot, start the guests again, alert;
7. `xe host-disable` + `xe host-reboot`; wait for dom0, XO, `host-health.sh` all PASS (with retries while XO is
   "connecting"); read the version back (ssacli for the H240, Redfish for the ROM); remove the package from dom0;
8. start the guests that were running, the agent gateway first; wait for their addresses; check Azure Arc Connected on
   the Arc guests; autopilot back on if it was on.

Common end: release the locks; LOG.md entry and CHANGES.md row; push "Firmware <component> now <to>; host back,
N/N guests running" (or what failed). The job's last line is `FIRMWARE_OK <key> <version>` or
`FIRMWARE_FAILED <key> <reason>`; the plan is done only on `FIRMWARE_OK` with exit 0.

### The System ROM

Not in HPE's public repository. The check reports it as `not-published` with the running version. If the owner
downloads a Gen9 P95 ROM smart component from HPE themselves and drops it in
`~/.local/share/vmh000-xcpng/firmware/`, a catalogue entry with `package.folder: owner-supplied` makes it installable by
the same `dom0-rpm` path (hash and HPE signature still required). Flashing the ROM from dom0 needs the HPE iLO channel
interface driver in dom0's kernel (probably present; the builder checks with a dry run that flashes nothing).

## Owner's decisions after the builder check (2026-12-10)

- **Both methods are built now.** The `dom0-rpm` (host reboot) path is proven by its dry-run mode and the self-tests;
  its first real run waits for the next H240 or ROM package, with the owner's Touch ID.
- **Approval starts the update at once.** The card says so, and for `reboot: host` that every running guest goes
  down for about 25 minutes. An unapproved card expires after 24 h.

## Calls made after the builder check (Claude Code's, for the owner to check)

- **Serving the iLO image:** from the Mac's wired LAN address (the Mac served the installer repository to the host
  over plain HTTP on 2026-11-29, so the LAN path works). iLO 4 accepting an `http://` URI for `InstallFromURI` is
  probably true (HPE's iLO 4 Redfish docs); if the first live run shows otherwise, the fallback is a one-shot server on
  dom0 (the package already verified on the Mac). The job refuses to start when the Mac has no wired LAN address.
- **Signatures:** macOS has no `rpm`. The HPE signature is checked when an entry is ADDED (Claude Code verifies with
  `rpm -K` against the pinned key, on dom0, whose rpm database already holds HPE's key, or in a sandbox) and the entry
  records the result; an unsigned package can never become an entry. At run time the Mac checks size and SHA-256
  against the entry (that pins the bytes that were signature-checked), and the `dom0-rpm` method runs `rpm -K` again on
  dom0 before installing. The iLO also checks its own image's signature when it flashes.
- **Locks:** the broker wraps the job itself: `with-ops-lock.sh --maintenance "<firmware key>" --vm … -- zsh
  scripts/firmware-apply.sh <key>`, so the lock exists before the script's first step and is released when it exits,
  whatever happens. The resolution checks run again inside the lock (closes the race between proposal and run).
- **Failure contract:** any failure ends the plan `failed` with `FIRMWARE_FAILED <key> <reason>`, releases both locks
  (the job exits) and sends an emergency push. If the iLO has not come back in 15 minutes or its TLS pin changed, the
  host itself is untouched and the hardware monitor's hung-host action already refuses while the iLO is silent; the
  owner re-takes the pin by hand (site.conf.example recipe). The autopilot is always restored to its prior state.
- **Broker facts for the checks:** the hardware monitor's current findings and A1/A2 state, and the backups duty's
  `/v1/backups` data, are read in-process; the builder exposes small accessors where none exist.
- **The 2026-12-08 procedure** is in the local LOG.md (19:16-19:30 entries) and in the session's scratch scripts;
  the builder may read LOG.md (local, never committed).

## Left to the builder

- The exact SDR URLs and listing format; the HPE key files and fingerprints (download, cross-check, pin).
- The one-shot HTTP server (a small Node or Python script; bound to the Mac's LAN address from site.conf, random
  path, closes after one GET).
- How the job reports progress lines to the plan (as `iso-vm.sh` does).
- The console layout of the firmware rows.

## Tests

- Broker self-test: catalogue validation (good file, NIC entry, bad hash, unknown method, duplicate key), version
  compare table (including unreadable versions), `host_firmware` resolution (older/equal/newer running version, lock
  held, open A1/A2, alert finding present, stale backup), SDR listing parse from a fixture.
- `firmware-apply.sh`: `zsh -n`, and a dry-run mode (`FWAPPLY_DRYRUN=1`) that downloads and verifies the package and
  prints every step without touching the iLO, dom0 or a guest.
- Agent tests for the new read tool and duty.
- Live, each with the owner's Touch ID: first `ilo4-2.82` (no host reboot), later an H240 update when HPE publishes a
  newer one.
