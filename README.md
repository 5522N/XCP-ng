![xcp-ng-manager: the console's fleet table and 3D environment view, drawn from placeholder data](docs/images/readme-hero.png)

# xcp-ng-manager

A home-lab virtualisation host, and the always-on AI agent that runs it.

> **The object of the exercise.** Move the lab server **vmh000** from VMware ESXi to **XCP-ng 8.3** with Xen Orchestra.
> Then hand its day-to-day running to a **management agent**: a local LLM that can read everything about the host, and
> proposes changes that only run once the owner approves them with **Touch ID**. It also fixes routine faults by itself,
> within fixed rules. One constraint shaped every design decision: **credentials never reach Anthropic or the model**.
> Claude Code built both halves with the owner in two days (29–30 November 2026), and it remains the operator alongside the agent.

![The agent console: a conversation that waits for a Touch ID approval, beside the fleet table with its compliance counters](docs/images/console-dark-fleet-chat.png)

---

## Contents

- [Illustrated guides](#illustrated-guides)
- [For AI agents: to repeat this build](#for-ai-agents-to-repeat-this-build)
- [The two projects](#the-two-projects)
  - [1. `xcpng-migration`: the host](#1-xcpng-migration-the-host)
  - [2. `management-agent`: the agent](#2-management-agent-the-agent)
- [How the two connect](#how-the-two-connect)
- [Security model](#security-model)
- [The agent console](#the-agent-console)
- [Running it](#running-it)
- [Working on it with Claude Code](#working-on-it-with-claude-code)
- [Status and known limits](#status-and-known-limits)
- [Repository layout](#repository-layout)

---

## Illustrated guides

Two self-contained, interactive HTML pages tell the story of each project with animated figures, diagrams and
step-through flows. Each is a single file with its fonts in `docs/fonts/`: it makes no network requests, works offline
and has light and dark themes. Open them in a browser from a clone; GitHub shows only their source.

| Guide | What it covers |
|---|---|
| [`docs/xcpng-migration.html`](docs/xcpng-migration.html) | **The migration: ESXi 6.7 to XCP-ng 8.3 in one day.** The animated hero, "the host swap", shows a crane carrying the two kept VMs off the old host and back. Below it: before and after, the day's timeline, the three-hash copy proof, the network-shaping diagnosis, the iLO and the SD-card installer, the network bond, the VM imports, typing through VNC, patch day, credential rotation, recovery paths and the lessons learnt. |
| [`docs/management-agent.html`](docs/management-agent.html) | **The management agent: how it is built and kept safe.** The animated hero, "the approval interlock", shows a change held until the owner's Touch ID. Below it: the architecture with its credential and trust boundaries, the Docker container, the pi-durable crash-and-resume simulator, the security model, the guard, autopilot and triage, console screenshots, the Floorplan map and the honest limits. |

---

## For AI agents: to repeat this build

The `4AI/` folder is written **for an AI, not for a person**. Hand these files to whichever AI assistant or agent you
want to use (Claude Code, or another LLM with a shell) when you want to do the same thing on your own hardware. They
turn this repository's work into a phased procedure, so the AI can carry it out with you:

1. it discovers your setup;
2. it puts each decision to you;
3. it acts one step at a time, only after you approve;
4. it proves each phase passes its gate before starting the next.

Everything specific to vmh000 is marked as a worked reference example to adapt, not a value to copy.

| File | For the AI to |
|---|---|
| [`4AI/01-xcp-ng-migration-and-installation.md`](4AI/01-xcp-ng-migration-and-installation.md) | Move a server from another hypervisor or OS to XCP-ng 8.3 with Xen Orchestra (or clean-install it), then set the host up so an agent can run it safely. It covers discovery, the decisions to make, the gated phases, gotchas, recovery and the hand-over to the agent. |
| [`4AI/02-management-agent.md`](4AI/02-management-agent.md) | Design, build and run an always-on management agent for that host. It covers the design principles that carry over unchanged, the decisions to put to the user, the architecture, the gated phases, gotchas and honest limits, platform variants and a map of the reference code in this repository. |

---

## The two projects

The repository holds two projects that sit side by side under `projects/`. They are separate on purpose: one is the
host and its proven tooling, the other is the agent that drives that tooling.

| | `projects/xcpng-migration/` | `projects/management-agent/` |
|---|---|---|
| **What it is** | The host: how vmh000 was migrated and rebuilt, and every script that operates it | The agent: a credential broker, a containerised LLM agent, a web console and an MCP endpoint |
| **Runs where** | zsh scripts on the Mac; helpers on dom0, the XO VM and Windows guests | A native macOS service (broker) plus a Docker container (agent) plus a local Ollama model |
| **Main language** | zsh (around 50 scripts), a little Python, JavaScript and PowerShell | TypeScript on Node 24 (run directly, no build step), plain HTML, CSS and JS for the UI |
| **Holds credentials?** | Reads them from the macOS Keychain at run time, never stores or prints them | Only the broker can reach them; the container holds two API tokens and a sandbox-only SSH key |
| **Built** | 29 November 2026 (phases 0–7) | 30 November 2026 (phases 0–8) |

### 1. `xcpng-migration`: the host

**vmh000** is an HPE ProLiant ML150 Gen9 (32 threads, 200 GiB RAM, an H240 controller with a RAID 10 array of about
1.8 TB). It ran ESXi 6.7. This project replaced that with **XCP-ng 8.3 LTS** in one day. The project:

1. surveyed the hardware and decided which VMs were worth keeping;
2. copied those VMs off ESXi and hash-verified them three ways;
3. regained out-of-band access through the iLO 4 (Redfish, SSH and the virtual serial console);
4. rebuilt the array and installed XCP-ng unattended from an SD card;
5. built **Xen Orchestra from source** on its own VM (`xo`) and set up nightly backups;
6. imported the two surviving guests, a Windows VM (`win-01`) and a RHEL 9 VM (`rhel-01`), and fixed them up;
7. handed the host over to an agent: a Claude Code skill (`xcp-ng`) and a written guide.

The **server toolkit** that came out of this is what everything else stands on:

| Area | Scripts (in `scripts/` unless noted) |
|---|---|
| Credentials and safety | `secrets.sh` (the one Keychain loader), `with-ops-lock.sh` (the operation lock), `rotate-credential.sh`, `log-append.py` |
| Building VMs | `new-vm.sh` (Rocky Linux 9/10 or Arch from official cloud images), `vm-image.sh`, `vm-set-console-password.sh`, `vnc-type*.{sh,py}`, `host/new-vm-dom0.sh` |
| Patching | `patch-linux.sh`, `patch-windows.sh` (`win/wu-run.ps1`), `patch-monthly.sh` (a LaunchAgent, daily check, once a month) |
| Xen Orchestra and health | `xo-api.sh` (XO REST with the agent's token), `xo-backup.sh` and `xo-vm/*.mjs`, `host-health.sh` (PASS/FAIL per check) |
| Agent support | `vm-contain.sh` (pause or release a VM), `runbook.sh` (the autopilot's fixes), `sandbox-op.sh`, `agents-net.sh`, `agent-gw-setup.sh`, `guard-ctl.sh`, `autopilot-ctl.sh` |
| Hardware | `ilo-redfish.sh`, `ilo-ssh.sh`, `ilo-rotate.sh`, `vsp-type.sh` |
| The migration itself (finished, kept as a record) | `pull-*.sh`, `esx*.sh`, `*-sdcard.sh`, `render-answerfile.sh`, `linux-prep.sh` |

Its documents (`README.md`, `GUIDE.md`, `PLAN.md`, `FINDINGS.md`, `LOG.md`, `CHANGES.md`) stay on the Mac and are **not
in git**, because they contain network addresses (see [Security model](#security-model)). `LOG.md` records every action
on the host. `CHANGES.md` records every state change, with how to undo it.

### 2. `management-agent`: the agent

The agent turns the toolkit into something you can talk to, and something that keeps watching when nobody is. It has
three running parts and two ways in:

- **Broker** (`broker/`, a LaunchAgent on the loopback interface, port 8471). This is the only component that can reach vmh000's credentials, and it never
  hands them out. Every verb maps to one proven toolkit script or one XO REST read; arguments are validated, and every
  response is scrubbed twice. It also owns the operation lock, the **plans** that changes go through, the
  **WebAuthn/passkey** check that approves them, the **guard** and the **autopilot**. It has no npm dependencies.
  It also signs short-lived sandbox access certificates and measures each sandbox (phase 11). `node broker.ts --selftest` runs 692 checks before every restart.
- **Agent** (`agent/`, a Docker Compose project). This is a pi-durable (`@earendil-works/pi-durable`)
  harness on SQLite, so a conversation, a tool call or a long wait survives a crash or a `docker kill`. Its tools come in three kinds:
  - **read skills**, which are safe to replay: health, VMs, storage, backups, the log and so on;
  - **write skills**, which file a plan with the broker and park until the owner decides;
  - **sandbox tools** (pi-env over SSH), which run commands inside per-owner sandbox VMs;
  - **work inside VMs** (`vm_setup`, `vm_exec`, phase 10): commands run through a logged, forced-command account on each
    managed VM, with Touch ID or inside a time-boxed window the owner opened, and every run leaves an activity record.
- **Local LLM** (`llm/`). This is a dedicated Ollama instance on the Mac. The model is configuration, not code: `agent/model.conf`
  (local; template `agent/model.conf.example`), now `qwen3.8:27b-mlx`. `zsh agent/set-model.sh <model>` checks that the model is
  installed and can call tools, writes the file, loads the model and restarts the agent. The owner chooses the model, and a
  20-task bake-off with fake tools (`bakeoff/`) checks its tool calls. Conversations never leave the house.
- **Web console** (`agent/web/`, `http://localhost:8470`). Chat (agent replies and conversation summaries rendered as
  markdown), a live map of the host and VMs, host, backups, log and watch panels, the approvals queue and an emergency
  stop. Conversations unused for 3 days are archived (hidden, never deleted; not `ops`, `watch` or `triage`), and any can
  be ticked and archived or restored by hand. Sign-in uses a one-time code from the Mac; approval needs Touch ID.
- **Claude Code** reaches the agent through an **MCP endpoint** (`/mcp`) or `agent/cli.ts`. It can ask, read answers and
  watch reports, but **there is no approve tool**: only the owner approves.
- **`sbx`** (`sbx/`, phase 11) is the command Claude Code and Pi use to run work in sandbox VMs of their own: create one
  with a tool profile (`base`, `dev`, `harness`) from a template, open it with a short-lived SSH certificate that reaches
  only that owner's sandboxes, push a project, run its tests, pull the result and reset it. The `vmh-sandbox` skill
  (`skills/vmh-sandbox/`) tells a harness how.

The agent was built in gated phases (`PLAN.md`). Each phase had to pass a live test before the next one started:

| Phase | What it added |
|---|---|
| 1–2 | Model bake-off; the broker with read verbs, scrubbing and the operation lock |
| 3–4b | Agent container, web console (read-only), **standing duties**: scheduled checks with no LLM in the loop, except the hourly **log sweep**, where the local model only classifies new kinds of journal message |
| 5–6 | State-changing skills behind **Touch ID approval**; the MCP endpoint for Claude Code |
| 7 | **Sandboxes** for other AI agents: per-owner private networks behind a gateway VM (`agent-gw`), proven by a 21-check isolation gate |
| 8 | Autonomous operation: **guard** (containment), **autopilot** (routine fixes by policy), **triage** (the model investigates each alert, read-only) |
| 9 | Fleet console (fleet table, inspector, network and 3D views) and the broker's 6-hourly **VM inventory** (patch level, processes, watched units) |
| 10 | **Work inside VMs**: the owner's account and the agent's logged, forced-command account on every managed VM (Linux and Windows); `vm_setup`/`vm_exec` with Touch ID or a delegated window; a per-VM activity record checked against the guest's own log |
| 11 | **Sandboxes for harnesses**: tool profiles, template clones, per-owner SSH certificates, sandbox monitoring and the `sbx` command, proven by a live gate run for three owners |
| later (optional) | Move monthly patching from launchd into the agent |

---

## How the two connect

The agent project never manages vmh000 directly. It calls the broker, and the broker runs the host project's
scripts. The one direct path is the sandbox tools: they SSH into sandbox VMs through the `agent-gw` gateway, with a key
that opens nothing else. The folders must stay siblings, because the broker finds the toolkit by a relative path.

![Floorplan overview: the web console, the management assistant, the broker and the server toolkit, with the outside services they use](docs/images/floorplan-overview.png)

The connections, concretely:

- **Scripts as the only way in.** The broker's read verbs run `xo-api.sh` and `host-health.sh`. Approved plans run
  `new-vm.sh`, `patch-linux.sh`, `patch-windows.sh`, `vm-contain.sh` and `sandbox-op.sh` as jobs. The autopilot runs
  `runbook.sh`. No free-form shell or XO paths ever cross from the agent.
- **One credential store.** Both projects use the Keychain service `vmh000-xcpng` through `secrets.sh`. The broker
  loads the values only to redact them from output.
- **One operation lock.** `with-ops-lock.sh` and the broker take the same lock, so a person, Claude Code and the agent
  never change the host at the same moment.
- **Shared records.** The broker appends its own entries to the host project's `LOG.md`, and reads the monthly patch logs
  in its `logs/` folder.
- **Owner controls live with the host.** `guard-ctl.sh` and `autopilot-ctl.sh` in the toolkit switch the broker's
  guard and autopilot. `agents-net.sh` and `agent-gw-setup.sh` build the sandbox networks that phase 7 relies on.

Inside the broker, read questions, change approvals, the guard and the autopilot are separate parts. All of them end in
the same toolkit:

![Floorplan board for the broker: what uses it, its four parts, and the toolkit, host and Keychain it depends on](docs/images/floorplan-broker.png)

The floorplan also walks through the system's main jobs step by step. Here is a change on its way to the owner's Touch ID:

![Floorplan guided flow, step 2 of 7: a change waits for the owner's Touch ID](docs/images/floorplan-flow.png)

> **Explore the full map:** [`blueprints/vmh000-home-lab-and-its-management-agent-map.html`](blueprints/vmh000-home-lab-and-its-management-agent-map.html)
> is a self-contained copy of the map. Open it in a browser to click through every part, file and flow. It
> works offline, and is tracked in git. The map copies each script's header comment, and some of those name
> addresses, so `projects/floorplan/mask-ips.mjs` masks them before every build or export; the pre-commit hook
> refuses the export if one slips through.
>
> These diagrams come from a Floorplan map of `projects/` (the Claude Code `floorplan` plugin; the live version is in
> `projects/floorplan/`, also kept out of git). In Claude Code, ask to "update the floorplan" after changing code, then
> export a fresh copy from the map's **Export** button.

---

## Security model

The owner's standing constraint, given when the credentials were handed over: they must not be passed to Anthropic.
Everything below serves that.

- **Secrets live only in the macOS login Keychain.** Scripts load them with `secret_load`/`secret_get` and pass them on
  by stdin, askpass or `curl -K -`. Nothing prints a value. A repository hook (`.claude/hooks/secret-guard.sh`) refuses
  commands that would echo one.
- **The broker is the trust boundary.** The container holds only the broker's bearer token, its own API token and a
  sandbox-only SSH key. Every broker response is scrubbed, first for exact secret values and then for secret-shaped
  text (keys, hashes, tokens, auth headers). The agent scrubs again before anything reaches the model or a transcript.
- **The model is local.** Tool output goes to Ollama on the Mac, never to a hosted LLM. The log sweep's judge is the
  same local model (a hosted classifier was considered and kept out, 2026-11-30).
- **Changes need a passkey.** A plan runs only after the owner's passkey signs a single-use challenge for *that* plan,
  with user verification (Touch ID). The broker checks the signature itself. Claude Code can request, deny and watch,
  but cannot approve.
- **Autonomy is narrow and deterministic.** The guard and the autopilot are rule-based, with no model in the loop.
  - The **autopilot** has daily limits and a circuit breaker after two failures.
  - The **guard** observes for a set period before it may act, and never contains the `xo` VM.
  - Plans that touch `xo` are refused; the autopilot only keeps it running.
- **Sandbox output is data, not instructions.** Another agent may live inside a sandbox, so its output is treated as untrusted.
- **Harnesses reach only their own sandboxes.** Each harness keeps its own key on the Mac; the broker signs it into a
  certificate of at most 8 hours for one owner (no Touch ID; every certificate is recorded). The jump host lets that
  certificate through only to the owner's own network, and each sandbox accepts only its owner's principal. Sandbox
  network cards are locked to their own address and their host keys are pinned. The signing key stays in the Keychain.
- **Work inside a VM goes through a gate.** The agent's account on each managed VM runs only a forced command that logs
  every request (journal or Windows event log); its activity record must match the guest's own log line.
- **Addresses stay out of git.** No tracked script or code holds this site's addresses or VM names (since
  30 November 2026): they live in one local, git-ignored file, `projects/xcpng-migration/site.conf`, which the scripts,
  the broker and the agent container all read (`site.conf.example` lists every key, with placeholder values). The
  autopilot's VM list, `remediation.json`, is local too (`remediation.example.json`). Documents that contain IP
  addresses are git-ignored and were scrubbed from history. A pre-commit hook (`.githooks/pre-commit`) refuses any
  staged document, or HTML page under `docs/` or `blueprints/`, that has one, and any code or config that holds an
  address other than a generic constant or documentation example, or any value from the local `site.conf`.
  The screenshots in this README have every address masked as `x.x.x.x`.

---

## The agent console

The console uses the [Intersect](https://intersect.codes) design system, in dark and light themes, and loads nothing
from outside the agent (a strict Content-Security-Policy).

| | |
|---|---|
| ![Light theme: the fleet table in focus mode, grouped by network, with the compliance counters](docs/images/console-light-fleet.png) | ![Dark theme: the inspector's patch tab for one VM](docs/images/console-dark-patch.png) |
| **Fleet (light).** One dense row per VM, grouped here by network. The counters at the top (security updates, reboot pending, kernel behind, watched units down, unreachable, stale) are also filters; search, sort and group-by keep their state across refreshes. | **Patch level (dark).** The inspector beside the table: pending and security updates, running against installed kernel, last update, this month's patch result and the pending package list, from the broker's 6-hourly inventory. |
| ![Dark theme: the 3D environment view in focus mode, with its legend](docs/images/console-dark-3d.png) | ![Light theme: the 3D view with one VM's status card unfurled](docs/images/console-light-3d-card.png) |
| **3D environment (dark).** The host, its networks, the VMs on them, the fenced sandbox network behind its gateway, storage, backups and the Mac-side agent, all generated from live data. Markers show problems by shape and colour; flows animate only where activity is measured. | **Unfurled card (light).** Click any component for its status and key figures, then open it in the inspector or ask the agent about it. The scene updates in place as the environment changes. |
| ![Light theme: the inspector's processes tab, with watched units, failed units and top processes](docs/images/console-light-processes.png) | ![Dark theme: the standing duties, including the inventory duty, and the report feed](docs/images/console-dark-watch.png) |
| **Processes (light).** The units the owner watches for this VM (from `remediation.json`; "may restart" means the autopilot may restart it), failed units, top processes by CPU and memory, listening ports and disks. | **Standing duties (dark).** Each duty with its state and next run, including the inventory duty, and the feed of alerts and reports. |

These screenshots show the real console code running on placeholder data (29 VMs named `web-01`, `db-01` …, documentation
addresses only), because the live console shows the site's own names and addresses, which stay out of git. They are
rebuilt with `node docs/figures/readme-shots.mjs --gpu`.

---

## Running it

Everything runs on the Mac. After a power cut the Mac restarts by itself (`pmset autorestart 1`), and the services
come back at login (LaunchAgents and Docker).

| Service | How it runs | Check or restart |
|---|---|---|
| Broker (loopback, port 8471) | LaunchAgent `local.vmh000.agent-broker` | Run `node broker.ts --selftest` first, then `launchctl kickstart -k gui/$(id -u)/local.vmh000.agent-broker` |
| Agent and console (`localhost:8470`) | Docker Compose project `vmh000-agent` | `cd projects/management-agent/agent && zsh up.sh`, which reads its tokens from the Keychain (never bare `docker compose up`) |
| Local LLM (port 11435) | LaunchAgent `local.vmh000.agent-llm` | `~/Library/Logs/vmh000-agent-llm.log` |
| Monthly guest patching | LaunchAgent `local.vmh000.patch-monthly` (checks daily at 03:30) | The summary is appended to the host `LOG.md` |

Useful entry points:

```sh
node projects/management-agent/agent/cli.ts ui         # sign in to the console (one-time code, opens the browser)
node projects/management-agent/agent/cli.ts watch      # standing duties and the newest reports
node projects/management-agent/agent/cli.ts conversations   # conversations, last use, archived or not (archive|restore NAME… to change)
sbx ls; sbx new <name> --profile dev --wait            # a sandbox of your own (Claude Code: owner claude-code; Pi: SBX_OWNER=pi)
zsh  projects/xcpng-migration/scripts/host-health.sh   # PASS/FAIL health check of the host
zsh  projects/xcpng-migration/scripts/with-ops-lock.sh [--vm <name>]… "<what>" -- <command…>   # any state-changing command; --vm names each VM it loads (the guard exempts only those)
zsh  projects/xcpng-migration/scripts/guard-ctl.sh status
zsh  projects/xcpng-migration/scripts/autopilot-ctl.sh status
```

---

## Working on it with Claude Code

This repository is meant to be worked on by Claude Code together with the owner.

- **`CLAUDE.md`** (local only) holds the workspace rules. They cover the security constraint, the records duty (every host action in
  `LOG.md`, every state change in `CHANGES.md`) and the services that are running.
- **The `xcp-ng` skill** (`~/.claude/skills/xcp-ng/`, with a local copy in `skills/`) holds access commands,
  live look-ups, safety rules and procedures. It keeps no inventory or addresses: it looks VMs, addresses and
  tags up through Xen Orchestra each time, and reads the few fixed site facts from the host project's local README.
  Load it before any work on vmh000.
- **The `vmh000-agent` MCP server** gives Claude Code `agent_ask`, `agent_watch`, `agent_approvals`, `sandbox_list`,
  `sandbox_create`, `sandbox_reset` and related tools.
- **The `vmh-sandbox` skill and `sbx`** let Claude Code (and Pi) run builds, tests and untrusted code in a sandbox VM
  instead of on the Mac.
- **Guardrails** apply to Claude Code as well as to the agent:
  - destroying VMs, disks or snapshots, dom0, XO or firmware updates, and host reboots each need the owner's explicit OK;
  - guest patching is pre-authorised;
  - tag a VM `maintenance` in XO before working on it by hand, or the autopilot may restart it.

---

## Status and known limits

As of 4 December 2026:

- Phases 2 to 11 are live. The host passes its 12 health checks; besides `xo` and `agent-gw` it runs the long-lived
  guests, the agent-built VMs and two older sandboxes kept as a baseline for the guard.
- The guard only **observes** for now. It starts acting on sandboxes from 5 December 2026, and on other VMs (floods and
  storage fill only) from 12 December, each only if its observe period stayed clean.
- **Backups stay on the host.** Nightly XO backups sit on the host's own RAID, and there is no VM copy off the host until a NAS arrives.
- The autopilot restarts no services yet: the service lists in `remediation.json` are empty until the owner fills them.
- Sandboxes: a `dev` sandbox is ready in about 200 s from its template (two UEFI boots set the floor near 190 s); a first
  sandbox for a new owner adds about 15 s for its network. The `harness` template is new and not yet timed.
- Not yet tested for real:
  - the reboot branch of Windows patching;
  - restarting the broker while a job is running;
  - the first unattended monthly patch run (due 9 December 2026).

---

## Repository layout

```text
.
├── README.md                     this file
├── CLAUDE.md                     workspace rules for Claude Code (local only)
├── .githooks/pre-commit          refuses documents (and HTML under docs/, blueprints/) that contain an IP address
├── .claude/                      settings.json and the secret-guard hook for Claude Code (settings.local.json is local only)
├── 4AI/                          instructions for any AI the reader uses to repeat this build (see "For AI agents")
│   ├── 01-xcp-ng-migration-and-installation.md   migrate or clean-install XCP-ng, make the host agent-manageable
│   └── 02-management-agent.md                    design and build the management agent on that host
├── docs/                         the illustrated guides (see "Illustrated guides")
│   ├── xcpng-migration.html      the migration, with the animated "host swap" hero
│   ├── management-agent.html     the agent, with the animated "approval interlock" hero
│   ├── figures/                  build scripts for the two animated heroes (anatomy kit; each writes into its page)
│   ├── fonts/                    Instrument Sans and JetBrains Mono, with their OFL licences
│   └── images/                   screenshots used here and in the agent guide (addresses masked)
├── blueprints/                   exported Floorplan map, a single HTML file (addresses masked)
├── projects/
│   ├── xcpng-migration/          the host
│   │   ├── site.conf.example     every site address and name the code needs (copy to site.conf, local only)
│   │   ├── scripts/              the server toolkit (zsh; site.sh, secrets.sh, with-ops-lock.sh, new-vm.sh, patch-*.sh …)
│   │   ├── host/                 scripts that run on dom0
│   │   ├── xo-vm/                Xen Orchestra build, set-up and backup scripts (run on the xo VM)
│   │   ├── win/                  Windows Update runner for Windows guests
│   │   ├── launchd/              the monthly patching LaunchAgent
│   │   ├── installer/, sdcard/   the unattended XCP-ng install (finished)
│   │   └── *.md                  README, GUIDE, PLAN, FINDINGS, LOG, CHANGES (local only)
│   ├── management-agent/         the agent
│   │   ├── broker/               broker.ts, plans.ts, webauthn.ts, guard.ts, autopilot.ts, inventory.ts, sbx*.ts (+ self-tests)
│   │   ├── agent/                container: src/ (harness, skills, duties, UI and MCP routes), web/, cli.ts, tests/
│   │   │                         model.conf.example + set-model.sh: which LLM the agent uses (model.conf is local)
│   │   ├── sbx/                  the `sbx` sandbox command for harnesses (install.sh puts it on the PATH)
│   │   ├── llm/                  the Ollama LaunchAgent
│   │   ├── bakeoff/, spike/      model selection and the first feasibility test
│   │   ├── remediation.example.json   what the autopilot may touch (copy to remediation.json, local only)
│   │   └── PLAN.md, PHASE*.md    design, phases and gates (local only)
│   └── floorplan/                the live Floorplan map and mask-ips.mjs (local only)
├── skills/xcp-ng/                copy of the Claude Code skill (no addresses: it reads site.conf)
├── skills/vmh-sandbox/           the sandbox skill for Claude Code and Pi (install.sh copies it into place)
└── reference/journal/            project journal (local only)
```
