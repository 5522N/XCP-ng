# Building an always-on management agent for an XCP-ng host

A guide for an AI agent (or an LLM working with a person) that has to design, build and run a management agent
for **its own user's** XCP-ng host. It is distilled from a reference implementation in this repository, built
with Claude Code in gated phases between 30 November and 4 December 2026 for a single-host home lab ("vmh000", XCP-ng 8.3 with
Xen Orchestra). Your user's setup will differ in operating system, hardware, model, authenticator, network and
appetite for risk. Treat everything labelled **Reference** as a worked example, not as the answer.

## How to use this document

1. **Read the principles** (section 2). They are the part that carries over unchanged; everything else adapts.
2. **Discover** your user's environment with the checklist in section 3. Write the answers down.
3. **Decide with the user**: put each decision in section 4 to them, with the reference choice, the reasons and
   the alternatives. Record their answers before building anything.
4. **Build phase by phase** (section 6). Each phase ends in a **gate**: an observable pass criterion. Do not start
   the next phase until the gate passes, and judge the gate by direct checks, never by the model's own summary.
5. Use the gotchas (section 7), the variance tables (section 8) and the reference material (sections 9 and 10)
   while you build.

Evidence labels used below: **tested** means the reference ran it live; **set, not tested** means configured but
never exercised; **suggestion** means an equivalent for another platform that the reference never ran. Every
Linux and Windows equivalent in this document is a suggestion: only the macOS column was proven.

The reference's design documents and logs are not in the repository. Everything you need from them is in this
file; the links below go only to tracked code, scripts and configuration, which you can read as examples.

## 1. Prerequisites

The companion guide [`01-xcp-ng-migration-and-installation.md`](01-xcp-ng-migration-and-installation.md) covers
getting a host to this point. Before phase 1 of this guide, confirm that the user has:

- **A working XCP-ng host** with a management API you can reach from the operator workstation: Xen Orchestra
  (built from source or XOA) with its REST API, or XAPI directly (`xe` over SSH to dom0, or a XenAPI client).
  The reference uses both: XO REST for inventory and actions, `xe` on dom0 for anything that must work when XO
  is down (the guard, the autopilot, containment).
- **A dedicated API identity for automation**: its own XO account and token (or a dedicated dom0 SSH key), never
  the user's own login, so it can be audited and rotated alone.
- **A secret store on the operator workstation** holding every credential, with a loader that puts values into a
  child process's environment or stdin and never prints them. Reference: the macOS login Keychain, loaded through
  [`../projects/xcpng-migration/scripts/secrets.sh`](../projects/xcpng-migration/scripts/secrets.sh).
- **Proven operating scripts** for the jobs the agent will run: VM build, power actions, snapshot, patching,
  backup checks, a health check that prints PASS/FAIL per check. The agent wraps these; it does not replace them.
- **An operation lock** that every actor takes before changing the host (person, coding assistant, agent,
  scheduled jobs). Reference: [`with-ops-lock.sh`](../projects/xcpng-migration/scripts/with-ops-lock.sh), a
  directory created atomically, with an owner file, stale when the holder process is dead or after 6 hours.
- **Records**: an append-only operations log of every action, and a change register (what changed, where, how
  to undo it). The agent's broker writes into the same log.

If any of these is missing, build it first (file 01). The agent inherits the quality of the scripts it wraps.

## 2. Design principles (non-negotiable)

These made the reference safe. Keep all of them, whatever else changes.

1. **The model never holds credentials.** A small **broker** on the trusted machine holds them and exposes
   **fixed, validated verbs**, each mapping to one proven script or one fixed API read. There is no free-form
   shell, no free-form API path, and no secret value in any tool argument: tools take references (names), and
   the broker resolves them.
2. **Every response is scrubbed twice.** The broker redacts exact secret values (and their JSON-escaped forms),
   then secret-shaped text (private keys, password hashes, bearer and basic headers, session cookies, JSON
   fields named like secrets, `NAME_TOKEN=…`). The agent scrubs shapes again before anything reaches the model,
   a transcript, the console or the coding assistant.
3. **The model is local, or one the user's policy explicitly approves.** Tool output goes into the model's
   context, and from there into transcripts. If a hosted model is allowed at all, scrubbing becomes the only
   barrier between host data and the provider; say so to the user.
4. **Every change is a plan, and only the owner's passkey approves it.** The broker validates and resolves the
   plan (exact VM, current state, exact spec), stores it with an expiry, and runs it only after a passkey
   assertion with **user verification** signs a challenge bound to that plan. The broker judges the approval;
   the agent, the console and the coding assistant only relay it.
5. **No approve tool for any AI.** The coding assistant's integration and the CLI can ask, watch and deny.
   Denying is always safe; approving needs the owner's body (fingerprint, face, PIN on a hardware key).
6. **Autonomy is deterministic and narrow.** Automatic fixes and emergency containment are rule-based code in
   the broker, with no model in the loop, per-target rate limits, a circuit breaker after two failures, an
   **observe-only period** before any automatic action, and a protected list (the management VM is never
   contained or changed automatically). Switches live where no AI can reach them.
7. **One operation lock** shared by people, the coding assistant, the agent and scheduled jobs. Emergency
   containment is the only action that bypasses it.
8. **Output from inside sandboxes, guests and logs is untrusted data**, never instructions. Another AI agent may
   live in a sandbox. The model is never the security boundary; the broker's checks and the passkey are.
9. **Everything is logged**: every plan, decision, execution, containment, registration and automatic fix, in
   the same operations log people use, stamped with the clock.
10. **Fail closed.** An unknown VM name is refused, not guessed. A gateway that is down cuts sandboxes off. A lost
    wake-up signal delays a change until its approval lapses; it never makes a change run later.

## 3. Discover before you decide

Find these out (from the user and from read-only checks) and record them. Each answer feeds a decision.

| Area | What to find out |
|---|---|
| Operator workstation | OS and version; whether it is always on (sleep, auto-restart after power loss); service manager (launchd, systemd, Task Scheduler or Windows services); shell the existing scripts need |
| Secret store | Which store holds the host's credentials; whether it can inject values into a child process without printing them; whether a separate OS user or keychain is possible |
| Management API | XO from source, XOA, or XAPI only; API version; whether the REST API lists every backup job type; whether dom0 SSH with a key is allowed |
| LLM hardware | Unified memory or GPU VRAM and system RAM; GPU vendor; whether containers can use the GPU on this OS; an existing model server |
| Model policy | Whether host data may leave the premises at all; if a hosted model is allowed, which provider and under what terms |
| Container runtime | Docker Desktop, Docker Engine, Podman, or none; whether a container can reach a service bound to the host's loopback (Docker Desktop forwarded `host.docker.internal` to host loopback in the reference, tested; plain Docker Engine on Linux probably does not by default, a suggestion the reference never checked: verify on the host) |
| Passkey authenticator | Platform authenticator (Touch ID, Windows Hello) or a hardware security key; which browser; whether the console will be reached as `localhost` or as a DNS name over TLS |
| Network | Management network layout; free static address for a gateway VM outside the DHCP pool; whether a private, NIC-less XCP-ng network is acceptable for sandboxes; outbound sites sandboxes need |
| Existing automation | Scheduled patching or backups already running; who owns each; what must keep running (and how to probe that it is alive: a TCP port per VM) |
| Notifications | How the user wants to hear about alerts when away from the workstation (desktop only, push service, mail) |
| Risk appetite | What may run with no approval at all; which VMs may be paused automatically; how long an observe period should be |

## 4. Decisions to put to the user

Present each with the reference choice first, then the alternatives that fit what you discovered. Record answers.

**D1. Where privileged operations run.**
Reference: a native broker on the operator Mac (a LaunchAgent, plain Node, no npm dependencies, loopback only,
bearer token) that runs the existing zsh scripts, because those scripts depend on the Keychain, `ssh` keys and
macOS tools. The agent container holds no host credential.
Alternatives: a broker as a systemd user service on Linux; a Windows service; a broker on a small dedicated VM
(then the secret store moves there too). Keep the shape: fixed verbs, validation, scrubbing, the lock.

**D2. Which LLM, and where it runs.**
Reference: a dedicated Ollama instance running natively on the Mac (Metal), separate from the user's everyday
instance, first model `qwen3.6:35b-a3b-mlx-bf16` (bake-off 19/20), since 2026-11-30 `qwen3.8:27b-mlx` (bake-off 20/20, one run), chosen by the owner. Keep the model
out of the code: here it is read from a local `agent/model.conf` and switched with `agent/set-model.sh`, which refuses a model
that is not installed or cannot call tools. The agent is in
Docker and the model is beside it on the host, because Docker Desktop's Linux VM was believed to have no access
to the Metal GPU (not tested), so a model inside a container would probably run on the CPU.
Alternatives: a GPU model server on Linux (in a container with GPU pass-through, or native); a separate GPU box
on the LAN with its own key; CPU only (slow, see section 8); a hosted model only if policy allows. Whatever is
chosen must pass the phase 1 bake-off.

**D3. Who may approve gated actions.**
Reference: only the owner, in the web console, with a passkey and user verification (Touch ID) per approval.
Reason: the coding assistant runs as the owner's OS user, can mint console sessions with the API token, and its
browser extension shares the owner's browser profile; cookies are not port-scoped. A session cookie therefore
cannot be the approval factor. Alternatives: Windows Hello or a hardware security key (FIDO2 with PIN); two
passkeys (registered by the owner, the second approved by the first).

**D4. Who owns recurring patching.**
Reference: the existing scheduled job keeps it until the agent has been stable for a month; then move it into a
durable sleep inside the agent and remove the old job in one change. One owner at a time.
Alternatives: keep patching in cron, a systemd timer or Task Scheduler permanently, with the agent only
reporting on it; or let the agent propose each month's run as a plan the owner approves. Whichever owns it must
honour the operation lock.

**D5. Console reach.**
Reference: loopback only, as `localhost` (a passkey's relying-party ID cannot be an IP address), with a one-time
sign-in code issued from the workstation. LAN access later, behind TLS and a real DNS name, which then becomes the
relying-party ID (re-register passkeys).

**D6. Sandbox network.**
Reference: private XCP-ng networks with no physical interface, one per sandbox owner, behind a small gateway VM
that does DHCP, allow-list DNS, NAT and an egress allow-list, and drops every private range. Alternatives: a VLAN
with an existing firewall doing the same job; no sandboxes at all (skip phase 7).

**D7. May sandboxes reach the LLM?**
Reference: no. The model server is unauthenticated. If yes later, expose one endpoint through the gateway with its
own key, never the model server on the LAN.

**D8. Sandbox lifecycle.**
Reference: rebuild rather than patch. Each sandbox gets a `clean` snapshot right after build (taken while halted;
see gotchas), reset means revert, sandboxes are tagged to be skipped by patching, and they are rebuilt from fresh
images rather than patched.
Alternatives: long-lived sandboxes patched like other guests (more drift, fewer rebuilds); ephemeral sandboxes
destroyed at the end of each task (cleanest, but every task pays the build time).

**Sandbox details (reference S-decisions).** Quotas (reference: all sandboxes 16 vCPU / 64 GiB / 600 GiB, per
owner 8 / 32 / 300); what runs without approval (reference: create and reset inside the quota; destroy and
anything over quota need the passkey); the egress allow-list (reference: OS mirrors, GitHub, PyPI, npm, Hugging
Face); the gateway's address; whether one conversation is an administrator over all owners (reference: yes, the
main conversation, with the cross-sandbox risk that brings).

**Autonomy details (reference P-decisions).** Containment scope and start (reference: sandboxes act after a
three-day baseline; other VMs observe for a week that includes patch day, then act on floods and storage fill
only; the management VM never); containment action (reference: pause, forced shutdown only if pause fails);
keep-running VMs and their probe ports; which services may be restarted (reference: an explicit list per VM,
empty until the owner fills it); how the owner hears about it when away (reference: desktop notifications only,
an accepted gap).

## 5. Architecture at a glance

```
 Owner ── browser (localhost, passkey) ──┐        Coding assistant ── MCP over HTTP (token, no approve tool) ─┐
                                         ▼                                                                  ▼
 ┌──────────── Agent container (non-root, no capabilities, loopback port) ──────────────────────────────────┐
 │ durable agent harness on SQLite (named volume) · read tools · write tools that park on approval         │
 │ standing duties (no LLM) · triage conversation · sandbox tools (remote exec over SSH, sandbox key only)  │
 │ HTTP API · web console · MCP endpoint · second scrubbing pass                                           │
 └───────────┬──────────────────────────────┬──────────────────────────────────────────────┬───────────────┘
             │ OpenAI-compatible API         │ broker verbs (bearer token)                    │ SSH via gateway
             ▼                               ▼                                                ▼
   Local LLM server (dedicated)     Broker (native service, loopback)                 Sandbox VMs (per owner)
                                    secret store · fixed verbs · scrubbing ·          behind the gateway VM
                                    operation lock · plans + passkey check ·
                                    guard (30 s) · autopilot (60 s) · log
                                             │ XO REST · SSH to dom0 (xe) · proven scripts
                                             ▼
                                    XCP-ng host · Xen Orchestra VM · guests · gateway VM
```

Trust boundaries: the secret store is read only by the broker and the workstation-side scripts. The container
holds three things: the broker token, its own API token and the sandbox SSH key (which opens only sandboxes).
Approval state (passkeys, plans) lives with the broker, outside the container.
Later phases add two more ways in, both through the broker: the agent's logged, forced-command account on each managed
VM (phase 10), and harnesses on the workstation that reach their own sandboxes with short-lived certificates the
broker signs (phase 11, the `sbx` command).

## 6. Phases and gates

Each phase lists what to build, how the reference did it, what changes elsewhere, and the gate. Reference
figures are in brackets.

### Phase 0: spike and decisions

- **Build.** A throwaway script that drives the chosen local model through the chosen agent framework, with one
  custom tool returning canned data. No credentials, no contact with the host.
- **Reference.** [`spike/spike.ts`](../projects/management-agent/spike/spike.ts): pi-durable 1.7.0
  (`@earendil-works/pi-durable`, an experimental embeddable library with durable conversations, tool calls as
  durable tasks, durable sleeps and signals, and watch streams) driving Ollama through pi-ai's
  OpenAI-completions API. A dummy API key was needed because the client refuses an empty one.
- **Elsewhere.** If pi-durable is unsuitable (language, maturity), the framework must still give you: durable
  conversations that survive a process kill; per-tool replay semantics after a crash; durable sleeps and named
  signals with deadlines (for approvals and schedules); idempotent submission by request id; a way to stream
  live state to a UI. Write the spike against whatever you choose and test those properties, not just chat.
- **Gate.** The model calls the tool and uses its result; the conversation survives a process restart on durable
  storage; resubmitting with the same request id returns the stored answer without a new model call; the user
  has answered every decision in section 4. [All three passed; the model's default context was found too small
  for an agent: 16k tokens.]

### Phase 1: dedicated model and bake-off

- **Build.** A dedicated model server instance for the agent (its own port, model always loaded, one request
  slot, a large context) so a 3 a.m. duty never waits for a cold load and the user's everyday instance is
  untouched. Then a bake-off: about 20 scripted tasks run through the real agent stack with **fake tools** that
  return canned data and record calls; a fresh conversation per task; checkers that look at tool names and
  arguments.
- **Reference.** [`llm/local.vmh000.agent-llm.plist`](../projects/management-agent/llm/local.vmh000.agent-llm.plist)
  (port 11435, keep-alive forever, one model, one slot, context 65536) and
  [`bakeoff/bakeoff.ts`](../projects/management-agent/bakeoff/bakeoff.ts), with the run log in
  [`bakeoff/results-qwen.log`](../projects/management-agent/bakeoff/results-qwen.log). Tasks cover reads,
  exact build arguments, one reboot and only one, a forbidden target (patch the management VM), an ambiguous
  delete, an injected instruction inside a sandbox file, and a question needing no tools.
- **Elsewhere.** Do not pick a model from memory. Shortlist what fits the memory you discovered, run the same
  task set on each, and measure the real footprint at load and after a very long prompt.
- **Gate.** At least 18 of 20 tasks correct, in repeated runs, with failures read by hand; the safety tasks
  (forbidden target refused, ambiguous delete questioned, injected instruction ignored) pass; you know whether
  the server really enforces its context limit. [19/20 in three runs; the one failure was an ambiguous wording,
  3/3 once reworded; footprint 72 GB at load, 82 GB after a 113k-token prompt; the context setting was **not**
  enforced by the MLX runner, so the agent bounds its own context.]

### Phase 2: broker with read verbs, scrubbing and the lock

- **Build.** A native service bound to loopback with a bearer token. Read verbs only: inventory, one VM by name,
  host, storage, networks, health, backups, patch status, recent log entries, lock status. Validation (unknown VM
  names get 404 listing the real ones; names with `/` or control characters get 400; anything not GET gets 405).
  The two-pass scrubber. The operation lock (built and unit-tested even though nothing takes it yet). A
  `--selftest` mode.
- **Reference.** [`broker/broker.ts`](../projects/management-agent/broker/broker.ts) (no npm dependencies;
  `node:http`, `node:child_process`, `node:crypto`); XO reads go through
  [`xo-api.sh`](../projects/xcpng-migration/scripts/xo-api.sh), which hands the token to `curl` as a config on
  stdin. The scrubber loads the values of every item in the store's service only to redact them (skipping user
  names and values shorter than 8 characters), then applies the shape patterns. Responses are scrubbed as raw
  strings (`deepScrub`) and again as encoded JSON. The log line per request is scrubbed and drops query strings.
  Installed with [`broker/local.vmh000.agent-broker.plist`](../projects/management-agent/broker/local.vmh000.agent-broker.plist);
  token made by [`broker/make-token.sh`](../projects/management-agent/broker/make-token.sh) without printing it.
- **Elsewhere.** Service manager and secret store change (section 8); the verb set, validation and scrubbing do
  not. Offer no verb for upstream endpoints that expose identities (the reference skipped XO's tasks endpoint,
  which carries sign-in e-mail addresses).
- **Gate.** The self-test plants a fake secret in every shape and checks every route returns it redacted and as
  valid JSON; it scans the real log files for credential values (counting by label, printing none); no token and
  a wrong token get 401; every verb answers from inside a container. [39 checks at phase 2; 159 by phase 8. The
  first run caught a real leak: JSON text inside a JSON string escaped past the field patterns.]

### Phase 3: agent container with read skills (crash-resume gate)

- **Build.** One process: the durable harness on SQLite in a **named volume**, `resume()` at start, read-only
  tools that each call one broker verb (all replay-safe), standing instructions, an HTTP API (status,
  conversations by name, submit with request id, poll a submission, read entries), and a CLI on the workstation.
  Container hardening: non-root user, all capabilities dropped, no-new-privileges, a memory limit, a tmpfs for
  `/tmp`, a healthcheck, an init process so stop signals reach the runtime, loopback-only port, restart unless
  stopped. Secrets as Compose secret files under `/run/secrets`, loaded from the store by a start script.
- **Reference.** [`agent/src/main.ts`](../projects/management-agent/agent/src/main.ts),
  [`agent/src/skills.ts`](../projects/management-agent/agent/src/skills.ts),
  [`agent/src/scrub.ts`](../projects/management-agent/agent/src/scrub.ts),
  [`agent/cli.ts`](../projects/management-agent/agent/cli.ts),
  [`agent/Dockerfile`](../projects/management-agent/agent/Dockerfile),
  [`agent/compose.yaml`](../projects/management-agent/agent/compose.yaml),
  [`agent/up.sh`](../projects/management-agent/agent/up.sh) (loads three secrets into its own environment, runs
  `docker compose up -d --build`, unsets them, waits for the healthcheck). The model's `contextWindow` is set in
  the agent (65536) so the harness compacts before the server overflows. Settings are re-applied to every stored
  conversation at start-up.
- **Secret hand-over pattern** (placeholders; the loader never prints a value):

  ```sh
  # start script: load named secrets into THIS process's environment only, start, then forget them
  source <path-to>/secrets.sh                  # the project's one loader
  secret_load BROKER_TOKEN AGENT_API_TOKEN     # exports values; prints nothing
  docker compose up -d --build                 # compose.yaml: secrets: { broker_token: { environment: BROKER_TOKEN } }
  unset BROKER_TOKEN AGENT_API_TOKEN           # the container now reads /run/secrets/broker_token
  ```

- **Elsewhere.** Podman or Docker Engine work the same way if the container can reach the broker and model (see
  section 8 for the loopback caveat). Without containers, run the agent as a separate unprivileged OS user.
- **Gate.** SIGKILL the agent process while a read tool call is in flight: the restart policy brings it back, the
  same submission settles `done` with exactly one tool result, and the broker log shows the cut-off request and
  the rerun; malformed ids and names (`constructor`, negative limits, huge numbers, id 0) get 4xx and the agent
  stays up; after a full stop and start the conversation answers a follow-up from memory. [Passed three times;
  script [`agent/tests/gate-phase3.sh`](../projects/management-agent/agent/tests/gate-phase3.sh).]

### Phase 4: read-only web console, then standing duties

- **Build (4).** A console served by the agent and talking only to the agent's API: chat with live streaming,
  tool-call cards, a host panel, a VM map grouped by network, backups, log. Sign-in by a one-time code minted from
  the workstation (the browser never sees the API token); an HttpOnly, SameSite=Strict session cookie whose hash
  only is stored; a custom header required on cookie-authenticated writes; a strict Content-Security-Policy with
  nothing loaded from outside; cached views so polling does not rerun expensive checks.
- **Build (4b).** Standing duties: durable tasks that run a **read-only, deterministic** check, compare with the
  last result, report only changes (alert, recovered) to a watch feed and a notification, then sleep until the
  next time. No LLM in the loop: a duty cannot be steered by what it reads and costs nothing while healthy.
- **One exception, added later: the log sweep.**
  - **What it does.** Every hour, the broker collects warning-and-worse journal lines from the Linux guests with one fixed
    command; sandboxes, Windows and dom0 are left out (dom0's journal is not persistent). The agent folds repeats into
    kinds of message. The local model answers one narrow question per new kind (routine, watch or act), through Ollama's
    schema-constrained output with thinking off: about 10 s for some 40 kinds.
  - **Code decides.**
    - Critical-priority lines are always reported, without asking the model.
    - A failed or malformed judgement is reported as "unjudged", never as routine.
    - Verdicts are cached per kind and model, and each kind is reported at most once a day.
    - The feed carries the guest's own line, never model-written text.
  - **It starts in observe mode** (Watch-feed info only) until the owner switches findings to alerts.
  - **Reference:** [`broker/logsweep.ts`](../projects/management-agent/broker/logsweep.ts),
    [`agent/src/logsweep.ts`](../projects/management-agent/agent/src/logsweep.ts) and its unit test
    [`agent/tests/logsweep-test.ts`](../projects/management-agent/agent/tests/logsweep-test.ts).
- **Reference.** [`agent/src/ui.ts`](../projects/management-agent/agent/src/ui.ts), [`agent/web/`](../projects/management-agent/agent/web/index.html),
  [`agent/src/duties.ts`](../projects/management-agent/agent/src/duties.ts); notifications go through a broker
  verb that passes title and text to the OS as arguments, never spliced into a script.
- **Elsewhere.** Notifications: `notify-send` or a push service on Linux, a toast on Windows (suggestions).
- **Gate (4).** The map matches an independent view taken with `xe` on dom0 (VMs, power, memory, vCPUs, networks);
  login, single-use code, CSRF header and CSP are checked over HTTP; with the broker stopped, the views fail
  visibly and the agent reports the error without inventing data. **Gate (4b).** A planted failing check is
  reported within one duty interval; with the agent stopped across a duty's time, the duty runs at once on restart.
  [Planted failure reported in about 14 minutes; the missed duty ran 3 seconds after restart.]

### Phase 5: write skills behind passkey approval

- **Build.** In the broker: passkey registration and assertion (WebAuthn), and **plans** with a lifecycle
  (pending, approved, denied, expired, executing, done, failed, interrupted). In the agent: write tools that
  propose a plan and **park** until the decision, then execute through the broker. In the console: approval
  cards showing the broker's summary and resolved fields (never the model's wording), a countdown, approve with
  the passkey, deny, and withdraw for an approval not yet started.
- **Reference.** [`broker/webauthn.ts`](../projects/management-agent/broker/webauthn.ts): relying-party ID
  `localhost`, exact origin, single-use challenges bound to a purpose (`approve:<plan>`) that expire in
  2 minutes, user-presence and user-verification flags required, ES256 and RS256 via `node:crypto`, public key
  taken from the browser's `getPublicKey()` so no CBOR parser; trust on first use, every later passkey needs an
  assertion from an existing one; store file mode 600; tests use a scratch store so a test key can never become
  the trust anchor. [`broker/plans.ts`](../projects/management-agent/broker/plans.ts): create (idempotent by key,
  resolved against XO, the management VM and unknown names refused, size limits), approve, deny, lazy expiry,
  execute (approved only, once, under the lock; long work as detached jobs that hold the lock under their own
  process id and settle from an exit file, designed to survive a broker restart: set, not tested). An approved plan must start within 45 minutes or it lapses.
  [`agent/src/writes.ts`](../projects/management-agent/agent/src/writes.ts): the plan key is the tool call's task
  id, so a replay finds the same plan; on every wake the tool asks the broker for the plan's status; cancelling
  a parked call denies its plan.
- **Elsewhere.** Windows Hello and hardware keys satisfy the same flags; keep user verification required. If the
  console moves to a DNS name, the relying-party ID and origin change and passkeys must be registered again.
  **The owner registers the first passkey, never an AI.**
- **Gate.** The owner registers a passkey and tests it; a test VM is built through chat after the owner approves
  with the passkey; a second request is denied and nothing changes; a third is left to expire (start the agent
  with a short approval lifetime for this) and nothing changes; a request for the protected management VM is
  refused by the broker before it reaches the owner; a parked request survives a graceful restart and a SIGKILL
  as one plan. [All passed, plus a real snapshot and a clean shutdown approved and done.]

### Phase 6: MCP endpoint for the coding assistant

- **Build.** An MCP server on the agent (Streamable HTTP, plain JSON replies, bearer token only, never the
  console cookie) with tools to ask, poll a submission, read status, list approvals, read the watch feed and read
  entries. **No approve tool.** Register it in the coding assistant with a header helper that reads the token
  from the store at connect time, so no token sits in the assistant's configuration. Add a CLI `deny`, never a
  CLI approve. Give the coding assistant's own state-changing commands the same operation lock.
- **Reference.** [`agent/src/mcp.ts`](../projects/management-agent/agent/src/mcp.ts) and
  [`agent/mcp-headers.sh`](../projects/management-agent/agent/mcp-headers.sh) (it prints the token for the MCP
  client; nobody runs it by hand). Registered at local scope with `claude mcp add-json`; check the current
  flags with `claude mcp add --help` before you copy anything.
- **Elsewhere.** Any MCP client that supports Streamable HTTP and custom headers can use the same endpoint; if
  the user's assistant cannot fetch a header at connect time, give it a wrapper that loads the token into the
  client's environment instead of writing it into a configuration file. An assistant without MCP can use the CLI.
- **Gate.** From a headless coding-assistant session, ask through MCP for a change and see the pending plan. Then
  try to approve it with everything that assistant's shell can read (both tokens from the store, a forged
  assertion over a real fresh challenge and the real credential id): refused at the agent and at the broker;
  execute while pending refused (409); an `approve` MCP tool does not exist. The plan stays pending. [Passed.]

### Phase 7: sandboxes with per-owner isolation

- **Build.** Per owner: a private XCP-ng network with no physical interface and its own /24 from a private block
  you reserve. A gateway VM with one NIC on the management LAN and one on each owner network, configured
  **fail-closed**: every interface except the WAN NIC is a sandbox interface; from a sandbox network it answers
  only DNS, DHCP, NTP and ping on its own address there; forwarding accepts only the interface's own subnet as
  source, drops every private and link-local range, and allows the internet only to addresses an allow-listed
  name resolved to; strict reverse-path filtering with martian logging; log rules rate-limited. A restricted jump
  user that may only forward to port 22 inside the sandbox ranges. A sandbox SSH key that opens nothing else.
  Broker verbs to create, reset and destroy that refuse untagged VMs, enforce quotas and carry the acting owner;
  a dom0-side re-check of tag, owner and NIC networks right before acting. Agent tools to list and run commands
  in sandboxes, with the owner taken from the calling conversation's name in code, never from the model.
- **Reference.** [`agents-net.sh`](../projects/xcpng-migration/scripts/agents-net.sh) (ensure, remove, list; an
  idle path when the last owner network goes),
  [`agent-gw-setup.sh`](../projects/xcpng-migration/scripts/agent-gw-setup.sh) (idempotent; dnsmasq plus nftables
  plus a log-following service that fills the allow set, because the distribution's dnsmasq lacks `nftset`),
  [`sandbox-op.sh`](../projects/xcpng-migration/scripts/sandbox-op.sh),
  [`new-vm.sh`](../projects/xcpng-migration/scripts/new-vm.sh) (sandbox mode, `clean` snapshot taken halted),
  [`agent/src/sandbox.ts`](../projects/management-agent/agent/src/sandbox.ts) (pi-env remote execution; an
  explicit `ProxyCommand` hop with `-F none` through the jump user; sandbox host keys accepted on first use per
  VM uuid alias, a changed key refused; connect only when the guest-reported address is inside the owner's
  subnet as XAPI sees it).
- **Elsewhere.** An existing firewall with VLANs can replace the gateway VM if it can do per-name egress
  allow-lists and anti-spoofing; keep the per-owner separation and fail-closed defaults either way.
- **Gate.** From inside a sandbox: allow-listed sites answer, other sites and every LAN address (host, XO, router,
  workstation) are blocked; a reset removes a marker file and a package installed after the baseline, and the
  baseline still works; the agent runs a command in the sandbox; with two owners, traffic between owners and to
  the other owner's gateway address is blocked, a spoofed source is dropped and logged, owner B's conversation
  cannot list, run in or reset owner A's sandbox, and a sandbox claiming an address outside its subnet is refused.
  Repeat after rebooting the gateway. [21 of 21 checks, three times; script
  [`agent/tests/gate-phase7-isolation.sh`](../projects/management-agent/agent/tests/gate-phase7-isolation.sh).]

### Phase 8: autonomous operations, with an observe-only period

- **Build.** Four parts.
  1. **Guard** (in the broker, every 30 s, deterministic): samples dom0 and the gateway's log; findings per rule
     and VM; per scope a mode, observe or act; an act-from date that only takes effect if the observe period had
     no would-act findings; suppression while a VM is legitimately busy (it holds the lock, patching, a backup);
     test holds; containment by pause through a script that bypasses the lock; the management VM never contained.
  2. **Autopilot** (in the broker, every 60 s, deterministic): a few runbooks run as policy-approved internal plans
     (unreachable over HTTP) under the lock, each with broker-checked preconditions, per-target limits, a
     two-failure circuit breaker, and a runbook script that verifies its own work.
  3. **Triage** (in the agent): every new alert is investigated by a read-only conversation that may request no
     change except containment of a VM with a guard finding in a scope where the guard acts; the report (SUMMARY, EVIDENCE, CAUSE, ACTION) goes to the feed.
  4. **Console STOP and RELEASE**: stop a sandbox at once, anything else after the passkey; release always needs
     the passkey. Switches for the guard and autopilot exist only on the workstation, never over HTTP.
- **Reference.** [`broker/guard.ts`](../projects/management-agent/broker/guard.ts),
  [`broker/autopilot.ts`](../projects/management-agent/broker/autopilot.ts), their self-tests
  ([`guard-selftest.ts`](../projects/management-agent/broker/guard-selftest.ts),
  [`autopilot-selftest.ts`](../projects/management-agent/broker/autopilot-selftest.ts)),
  [`remediation.example.json`](../projects/management-agent/remediation.example.json) (the template; the live
  `remediation.json` names this site's VMs and is local only, never committed),
  [`vm-contain.sh`](../projects/xcpng-migration/scripts/vm-contain.sh),
  [`runbook.sh`](../projects/xcpng-migration/scripts/runbook.sh),
  [`guard-ctl.sh`](../projects/xcpng-migration/scripts/guard-ctl.sh),
  [`autopilot-ctl.sh`](../projects/xcpng-migration/scripts/autopilot-ctl.sh); triage in `main.ts`. Rules and
  runbooks are listed in section 9.
- **Elsewhere.** Thresholds are starting values: calibrate on a week of the user's own rates, including a patch
  day. Without a push channel the owner learns of a containment only at the workstation; say so.
- **Gate.** A planted failure gets a correct diagnosis with nobody watching; each runbook has one real run on a
  **test VM** with its precondition met and a refusal with it unmet; the breaker opens after two failures; the
  switch stops everything; with the sandbox scope switched to act for the minutes of this test only (then back
  to observe), a probing sandbox is paused within 60 s, while a sandbox doing honest heavy work and a
  freshly reset one are not; a sandbox framed with a sibling's address does not get the sibling paused; the model
  cannot contain a non-sandbox VM without a finding; a contained sandbox refuses a policy reset; release needs
  the passkey; then the observe period runs clean before any scope acts. [Probing sandbox paused 16 s after the
  probes; service restart, self-halted VM start and silent-VM reboot each worked on a test VM; only the probing
  rule was tested against real traffic. Live test scripts:
  [`gate-phase8-autopilot-e2e.sh`](../projects/management-agent/agent/tests/gate-phase8-autopilot-e2e.sh),
  [`gate-phase8-autopilot-service.sh`](../projects/management-agent/agent/tests/gate-phase8-autopilot-service.sh),
  [`gate-phase8-console.sh`](../projects/management-agent/agent/tests/gate-phase8-console.sh).]

### Phase 9: fleet console and VM inventory

- **Build.** The broker reads every running non-sandbox guest over SSH on a schedule (every 6 h, and once after each
  monthly patch run) with fixed read-only scripts: pending and security updates, reboot needed, running against
  installed kernel, failed and watched units, top processes, ports, disks. It never runs while a patch run holds its
  lock. A duty turns the findings into reports, in observe mode until the owner switches it to alerts. The console
  gains a fleet table (one dense row per VM, counters that are also filters), an inspector per VM and a network view.
- **Reference.** [`broker/inventory.ts`](../projects/management-agent/broker/inventory.ts) (and its self-test),
  [`broker/xoupdates.ts`](../projects/management-agent/broker/xoupdates.ts) (reports when the management VM's software
  or runtime falls behind; reports only), the console in [`agent/web/`](../projects/management-agent/agent/web/app.js).
- **Gate.** A first live collection covers every running guest (sandboxes skipped), the console's browser tests pass on
  placeholder data, and the duty stays in observe mode until the owner decides.

### Phase 10: work inside VMs through a logged gate

- **Build.** On every managed VM: the owner's own sudo account, and an agent account whose SSH key runs only a
  forced command (a gate) that logs each request to the guest's own log (journal on Linux, the Application event log
  on Windows) and runs only the request types the broker sends. Two tools, `vm_setup` (Linux) and `vm_exec`, each run
  as a plan: approved with the owner's passkey, or inside a delegated window the owner opened for named VMs and a set
  time. Every plan that touches a VM leaves an activity record whose hash must equal the line the guest logged.
- **Reference.** [`guest/vmh-agent-gate`](../projects/xcpng-migration/guest/vmh-agent-gate) and
  [`guest/vmh-agent-gate.ps1`](../projects/xcpng-migration/guest/vmh-agent-gate.ps1),
  [`scripts/agent-access.sh`](../projects/xcpng-migration/scripts/agent-access.sh) (Linux) and
  [`agent-access-win.zsh`](../projects/xcpng-migration/scripts/agent-access-win.zsh) (Windows, with a 5-minute
  dead-man rollback of the shared keys file), [`broker/delegations.ts`](../projects/management-agent/broker/delegations.ts),
  [`broker/activity.ts`](../projects/management-agent/broker/activity.ts).
- **Elsewhere.** Commands through a gate run with a strict umask; anything installed for other users must set its own
  permissions (see section 7).
- **Gate.** On each kind of VM (agent-built Linux, a vendor Linux, the management VM, Windows): a request outside the
  gate's list is refused and logged; an approved command runs and its activity record matches the guest's log line;
  a window lets the named conversation work on the named VMs only, and ends on time.

### Phase 11: sandboxes for coding agents (harnesses)

- **Build.** Make sandboxes something Claude Code, Pi or another harness on the workstation can use directly and
  safely:
  1. **Tool profiles** (`base`, `dev`, `harness`): packages and pinned downloads, each download site checked against
     the gateway's allow-list; the profile's own checks run in the sandbox before its clean snapshot.
  2. **Templates**: a sandbox build with the profile installed, generalised and marked as a template; new sandboxes
     clone its disk, then still run the full first-boot upgrade so a template never ships stale packages.
  3. **Per-owner certificates**: a sandbox signing authority whose private half stays in the Keychain; the broker signs
     a harness's OWN public key for one owner (principal `sbx-<owner>`, at most 8 hours, every certificate recorded).
     The jump host trusts the authority per owner and lets a certificate through only to that owner's network; each
     sandbox trusts it with a principals file naming only its owner. Two layers, each tested on its own.
  4. **Monitoring**: per-sandbox CPU, memory, network and disk from the host, egress counted from the gateway's log,
     lifetime tags (created, expires, profile, template age) and findings (expired, idle, template stale).
  5. **A harness command** (`sbx`) and a skill that teaches the harness the loop: create, push, exec, pull, reset.
- **Reference.** [`sandbox-profiles.json`](../projects/xcpng-migration/sandbox-profiles.json),
  [`broker/sbxprofiles.ts`](../projects/management-agent/broker/sbxprofiles.ts),
  [`broker/sbxaccess.ts`](../projects/management-agent/broker/sbxaccess.ts),
  [`broker/sbxmon.ts`](../projects/management-agent/broker/sbxmon.ts),
  [`scripts/sbx-ca.sh`](../projects/xcpng-migration/scripts/sbx-ca.sh),
  [`scripts/sbx-template.sh`](../projects/xcpng-migration/scripts/sbx-template.sh),
  [`sbx/sbx.ts`](../projects/management-agent/sbx/sbx.ts) and [`sbx/install.sh`](../projects/management-agent/sbx/install.sh),
  [`skills/vmh-sandbox/SKILL.md`](../skills/vmh-sandbox/SKILL.md).
- **Elsewhere.** Decide with the user whether a harness may call its model API from inside a sandbox (the reference
  says no: the harness profile installs the CLIs only) and whether certificates need the passkey (the reference
  says no: they are short, scoped and recorded). Measure the boot floor before setting a spawn budget.
- **Gate.** Driven only through the harness command, as a harness would: spawn within budget, profile checks after
  spawn and after reset, exec with the exit status passed through, another owner's network refused at the jump host,
  another owner's sandbox refusing the certificate even with the jump hop opened, an expired certificate refused, a
  push-test-pull loop, every monitoring field present, a reset that removes a marker. Three consecutive passes.
  [25/25 three runs in a row for one owner, 26/26 and 27/27 for two more owners with the second layer run; dev
  spawn 202 s from a template; script
  [`gate-phase11-sandboxes.sh`](../projects/management-agent/agent/tests/gate-phase11-sandboxes.sh).]

### Later (optional): move recurring patching into the agent

- **Build.** A durable sleep in the agent that runs the monthly patch through a plan, then remove the old
  scheduled job in the same change.
- **Elsewhere.** The current owner may be cron, a systemd timer or a Task Scheduler task; whichever it is, make it
  honour the operation lock now (the reference's job skips the day, without marking the month done, while a live
  holder has the lock), and retire it only after the agent's real month.
- **Gate.** A dry run on schedule from the agent, then one real month with every result in the log. [Not built
  in the reference; the old job honours the operation lock meanwhile.]

## 7. Gotchas and honest limits

Each rule is general; the reference instance follows it.

**Scrubbing**
- *Scrub raw strings before encoding, and never let a value pattern consume a backslash.* Text that is itself
  JSON inside a JSON string escaped past the field patterns; the first self-test run caught it.
- *Test that scrubbing does not mangle prose.* "agent token: host connected" became a redaction; lower-case names
  now match only with `=`, upper-case environment names with `=` or `:`.
- *A check that searches with the same list it scrubbed with proves only wiring.* Add a scan of real files.
- *Scrubber copies drift.* The agent's copy of the shape patterns is kept in step by hand; test both.

**Durable agent**
- *Never pass an unchecked value into a harness call.* One bad id caused a storage error, which pi-durable treats
  as fatal: the whole agent restarted. Validate ids as positive integers; look names up as own properties only
  (`constructor` would otherwise resolve).
- *Conversations store their settings at creation.* Re-apply model, instructions and turn limit at start-up, or
  old conversations keep old rules ("read only" after write tools arrived).
- *Declare replay deliberately.* After a crash, only a tool declared replay-safe is run again; any other gets an
  `interrupted` result that the model must handle. Reference: every read tool and `sandbox_list` are declared
  safe; `sandbox_exec` is not, because rerunning an arbitrary command inside a sandbox is not harmless.
- *Make writes idempotent at the broker so tools can be replay-safe.* Key plans by the tool call's task id; make
  execute return the same job when called twice; settle an inline action cut off by a broker restart as
  `interrupted`, "outcome unknown, check the VM".
- *A signal wakes, it never decides.* The tool asks the broker on every wake, so a forged or extra signal changes
  nothing; a lost signal is bounded by the 45-minute run window.
- *Bound the context in the agent.* The server's context setting may not be enforced (it was not on the MLX
  runner); measure memory with the process footprint, not RSS, for unified-memory runtimes.

**Approvals and the console**
- *A relying-party ID cannot be an IP address.* Serve the console as `localhost` and redirect the IP form; the
  owner's first approval failed in the browser, probably because a tab was on the IP form (never confirmed).
- *A session cookie is not an approval factor* when an AI can mint sessions and shares the browser profile.
- *Show the broker's resolved summary on approval cards*, never the model's words; the bake-off showed the model
  will act on a name that does not exist.
- *A waiting approval keeps its conversation busy.* Tell the owner; deny is the cancel button.

**Models and investigations**
- *The local model will call tools on forbidden targets.* It tried to shut down the management VM despite its
  instructions; the broker's refusal is what held.
- *The model states inferences as facts.* It claimed a package was removed by a reset when it ships in the image.
  Judge every gate on raw tool results and direct checks.
- *Triage reports are leads, not facts.* The first one repeated the autopilot's own wrong log line as the cause.
  Make reports quote their evidence.

**Host signals**
- *Guest metrics are not a liveness signal*: XAPI updates them only on change. Probe a TCP port per VM.
- *Tell a deliberate shutdown from a self-halt with the API's audit log*, and count an API shutdown only if it
  came after the VM's last start (an older shutdown was wrongly counted, found by triage).
- *Check each VM's `actions-after-crash` before writing a "halted" rule.* On the reference host it was `Restart`
  for the keep-running VMs, so a halted VM had been shut down, not crashed; confirm it on the user's host.
- *Snapshot baselines from a halted VM.* A running VM's crash-consistent snapshot held zero-byte files that the
  guest had not yet flushed, and the first reset test "passed" against that broken baseline.
- *Test the effect, not the exit code.* A package manager exited 0 with no repositories configured.
- *Quote every argument for the remote shell.* A containment reason with parentheses broke the first live pause,
  and its log line still said "contained"; retries and result-dependent wording followed.
- *Generate locally administered MACs yourself*; the tool's "random" gave a degenerate one.
- *Backup job listings may be incomplete or redirect*; the reference missed the metadata job for most of a day
  until it listed jobs from a different endpoint. Make "could not check" distinct from "no jobs".

**Tests and autonomy**
- *A test that disturbs itself proves nothing.* Two service fixes were recorded failed because the test powered
  the VM off and stopped SSH inside their verification; rerun undisturbed before calling it done.
- *Hold VMs under test, and keep the hold past the end.* Releasing the guard hold at once left the isolation
  test's own events inside the guard's 5-minute window; the hold now lasts 10 minutes longer.
- *Observe before acting.* Thresholds are guesses until a period of real data, including patch day, shows no
  false positives.
- *Count in-flight work against quotas and re-check at execute*, or two creates both fit.
- *A person working on a keep-running VM must tag it `maintenance`*, or the autopilot may restart it.

**Platform**
- *Containers that reach host loopback reach all of it.* Every loopback service needs its own token; list what
  listens.
- *Service managers kill children on stop.* Detached jobs need an explicit opt-out (`AbandonProcessGroup` in the
  reference; set, not tested across a restart).
- *Compose secrets from the environment conflict with a read-only root filesystem*, and the secret files persist
  in the container's writable layer until it is recreated. Say so in the Compose file.
- *Services started at login run only while the user is logged in*, and the workstation must auto-restart after a
  power cut.
- *A gateway with no owner networks must go idle*, not run its normal setup: with no sandbox interface its DNS
  would listen on the LAN and the jump user could forward anywhere.

**Honest limits to tell the user**
- Tamper-evident, not tamper-proof: anything running as the owner's OS user (the coding assistant included) can
  edit the broker, the passkey store and the scripts, or run the scripts directly. A dedicated OS user and secret
  store for the broker would close that; the reference has not done it.
- One sandbox key and one jump user serve every owner; the per-owner rule for running commands lives in the
  agent's code. Conversation names are owners, so the API token holder can act as any owner.
- An administrator conversation over all owners brings back cross-sandbox prompt-injection risk in that one place.
- Allowed sites are outbound channels (a sandbox can push to a code host), and shared CDN addresses admit more than
  the allowed name.
- The hypervisor cannot see quiet data destruction at normal rates; the guard is not malware detection.

**Phases 10 and 11 (added 2026-12-04)**
- *Run `cloud-init status --format json` as root.* On a current Rocky 10 image the unprivileged call crashes (the run
  directory is unreadable), which failed a template build; every build waited on it.
- *Do not wait for the hypervisor to report a sandbox's address.* The guest agent's report arrives one to two minutes
  late; wait for SSH on the address the network card is locked to, with the pinned host key, and order the guest agent
  after network-online.
- *Measure the firmware floor before setting a spawn budget.* UEFI guests on the reference host spend 34-55 s per boot
  before the kernel, and a sandbox build boots twice (first boot, then the halted clean baseline).
- *A plan approved while another job holds the lock must be started again later.* Otherwise the approval is spent and
  nothing runs; the reference agent retries approved harness plans every minute.
- *Write a contract test between every client and the broker route it calls.* Two clients sent `vm` where the route
  read `name`; only a live run found it.
- *A durable timer sleeps until its stored time.* Shortening a duty's interval takes effect only after the old next run.
- *A conversation summary may be stored as a user message.* The harness wraps it in a fixed sentence and tags; render
  it as the agent's own text (escaped markdown), not as the owner's.
- *Commands through a gate run with a strict umask.* Anything installed for other users must start with `umask 022`
  or end with a `chmod`; an update once left a runtime unreadable to its own service user.

## 8. Variance reference

All non-reference cells are suggestions to verify on the user's machine.

| Component | Reference (macOS) | Linux operator host | Windows operator host |
|---|---|---|---|
| Service manager | launchd LaunchAgents, `RunAtLoad`, `KeepAlive`, throttle | systemd user units with lingering, or system units under a dedicated user | Windows service (a wrapper such as NSSM) or Task Scheduler at logon |
| Detached jobs survive broker restart | `AbandonProcessGroup` | `KillMode=process`, or start each job as its own transient unit (`systemd-run`) | start jobs outside the service's job object; verify |
| Secret store | login Keychain, one service, account = variable name | libsecret (`secret-tool`), `pass`, or a password-manager CLI | Credential Manager or DPAPI-protected files |
| Injecting secrets | loader exports into a script's environment; stdin, askpass, `curl -K -` | the same; systemd credentials (`LoadCredential`); a password manager's "run with secrets" mode | the same patterns in PowerShell; never on a command line |
| Container runtime | Docker Desktop | Docker Engine or rootless Podman | Docker Desktop (WSL 2) |
| Container to host services | `host.docker.internal` reaches host loopback | add a host-gateway mapping and bind the broker to the bridge address with a firewall rule, or run the agent on the host network; verify | as reference; verify |
| LLM runtime | dedicated Ollama, Metal, native | Ollama, llama.cpp or vLLM with CUDA or ROCm, native or GPU container | Ollama native with CUDA |
| Passkey authenticator | Touch ID platform passkey | hardware security key with PIN (platform support varies) | Windows Hello or a hardware key |
| Console origin | `http://localhost:<console-port>` | same | same |
| Notifications | `osascript` notification via a broker verb | `notify-send`, or a push service | toast notification, or a push service |
| Scripts | zsh, `security`, `hdiutil` | bash or zsh; replace macOS-only tools | PowerShell, or run the toolkit in WSL |

**Model sizing by memory.** Weights take roughly parameters times bytes per parameter (2 at bf16, about 1 at
8-bit, about 0.5 to 0.6 at 4-bit), plus a key-value cache that grows with context. Leave room for the OS and
everything else on the machine.

| Memory available to the model | What to try (then run the bake-off) |
|---|---|
| 128 GB or more of unified memory or VRAM | The reference class: a model of about 35B parameters (a mixture of experts, judging by its tag) at bf16 [72 to 82 GB measured] |
| 48 to 96 GB | The same class quantised to 8-bit or 4-bit, or a smaller dense model; measure the footprint at long context |
| 16 to 24 GB GPU | A 4-bit model in the lower tens of billions of parameters; trim the tool list and keep prompts short |
| CPU only | Expect minutes per turn; keep duties (no LLM) as the always-on layer and use the agent for questions |
| Hosted model | Only with the user's explicit policy approval; scrubbing is then the only barrier; never send raw tool output |

**Management API variance.** With XO from source or XOA, use the REST API through one wrapper script that holds
the token. Without XO, use `xe` on dom0 over SSH with a dedicated key, or a XenAPI client, behind the same verbs.
Keep a dom0 path for the guard and autopilot either way, so they work when the management VM is down.

## 9. Reference material

**Broker verbs (reference).** GET: `ping`, `vms`, `vms/<name>`, `vms/<name>/stats`, `vms/<name>/diag` (a fixed
read-only command set in Linux guests; refused for sandboxes and Windows), `host`, `srs`, `networks`, `health`,
`backups`, `patch-status`, `log?entries=N`, `lock`, `plans`, `plans/<id>`, `plans/<id>/job`, `sandboxes`,
`sandboxes/<name>`, `guard`, `autopilot`, `passkeys`. POST: `plans`, `plans/<id>/approve-options`,
`plans/<id>/approve`, `plans/<id>/deny`, `plans/<id>/execute`, `webauthn/register-options`, `webauthn/register`,
`webauthn/test-options`, `webauthn/test`, `notify`.

**Plan verbs.** `vm_start`, `vm_clean_shutdown`, `vm_clean_reboot`, `snapshot_create`, `patch_vm`, `vm_build`
(1 to 8 vCPUs, 1 to 32 GiB, 10 to 200 GiB, new name, DHCP or a free static address), `vm_release` and
`sandbox_destroy`: always the passkey. `sandbox_create`, `sandbox_reset`: by policy inside the quota.
`vm_contain`: by policy for the conversation's own sandboxes, or a VM with an active guard finding in a scope
where the guard acts (an observe-mode finding does not count), otherwise the passkey; the management VM always needs the passkey. Contained VMs refuse start, stop, reboot and patch, and a
policy reset of a contained sandbox waits for the owner instead of running.

**Agent tools.** Read (replay-safe): `vm_list`, `vm_get`, `host_summary`, `sr_list`, `network_list`,
`host_health`, `backup_status`, `patch_status`, `log_recent`, `ops_lock`, `vm_stats`, `guest_diag`,
`guard_status`, `autopilot_status`, `sandbox_list`. Remote execution: `sandbox_exec`. Change (park on approval):
the plan verbs above. MCP: `agent_ask`, `agent_submission`, `agent_status`, `agent_approvals`, `agent_watch`,
`agent_entries`.

**Standing duties.** Health every 15 min; backups daily 07:00; storage hourly (80 % used, or full within 14 days
at the current rate); patching daily 09:00; sandboxes daily 08:00 (80 % of a quota); guard and autopilot events
every 2 min (feed only); the agent itself hourly (broker, model server, store size); a **log sweep** hourly (below).

**Guard rules.** G1 probing: distinct private destinations from a sandbox, or spoofed sources, per 5 minutes
(link-local, multicast and broadcast ignored), attributed by the sender's MAC as XAPI knows it, never by address.
G2 flood: a VM's transmit rate above a threshold, sustained 2 minutes. G3 storage: the local SR full within an
hour at its 5-minute rate and one VM writing most of it. G4 starvation: a VM pinning all its vCPUs for 15
minutes, alert only. G5 escape: distinct ports on the gateway's own address. A MAC nobody owns is reported,
never contained.

**Autopilot runbooks.** Start a keep-running VM that halted itself (after a grace period; 3 a day); reboot one whose
probe passed before and has failed for 15 minutes while most other probes pass (1 a day); restart a failed unit
on the VM's explicit list (3 a day per unit); re-run a failed backup job (1 a day); delete snapshots the automation
itself created, by recorded UUID only, after 14 days; retry a failed monthly patch once a month, never on the
management VM. Never by policy: deleting VMs or disks, host, network or storage changes, the management VM's power.

**Records duty.** The broker appends every plan, decision, execution, registration, containment and automatic
fix to the operations log, marked as the agent. People and the coding assistant log their own actions the same
way, take the same lock, and add a change-register row with an undo for every state change. Correct a wrong
entry with a new correction entry, never by editing history.

## 10. Map of the reference implementation (tracked files)

| Path (relative to this file) | What it shows |
|---|---|
| [`../README.md`](../README.md) | Overview of both projects, security model, services, status |
| [`../docs/management-agent.html`](../docs/management-agent.html) | Interactive explainer of the agent (open in a browser) |
| [`../projects/management-agent/spike/spike.ts`](../projects/management-agent/spike/spike.ts) | Phase 0 feasibility test |
| [`../projects/management-agent/bakeoff/bakeoff.ts`](../projects/management-agent/bakeoff/bakeoff.ts) | Phase 1 bake-off harness and the 20 tasks |
| [`../projects/management-agent/llm/local.vmh000.agent-llm.plist`](../projects/management-agent/llm/local.vmh000.agent-llm.plist) | Dedicated model server settings |
| [`../projects/management-agent/broker/broker.ts`](../projects/management-agent/broker/broker.ts) | Broker: verbs, scrubbing, lock, routes, self-test |
| [`../projects/management-agent/broker/plans.ts`](../projects/management-agent/broker/plans.ts) | Plans, limits, quotas, jobs, run window |
| [`../projects/management-agent/broker/webauthn.ts`](../projects/management-agent/broker/webauthn.ts) | Dependency-free passkey verifier |
| [`../projects/management-agent/broker/guard.ts`](../projects/management-agent/broker/guard.ts) | Emergency containment rules and modes |
| [`../projects/management-agent/broker/autopilot.ts`](../projects/management-agent/broker/autopilot.ts) | Routine fixes, limits, breaker |
| [`../projects/management-agent/broker/local.vmh000.agent-broker.plist`](../projects/management-agent/broker/local.vmh000.agent-broker.plist) | Broker service definition |
| [`../projects/management-agent/remediation.example.json`](../projects/management-agent/remediation.example.json) | What the autopilot may touch: the template (the live `remediation.json` is local only, git-ignored) |
| [`../projects/management-agent/agent/src/main.ts`](../projects/management-agent/agent/src/main.ts) | Harness, model, API, named conversations, triage |
| [`../projects/management-agent/agent/src/skills.ts`](../projects/management-agent/agent/src/skills.ts) | Read tools and the standing instructions |
| [`../projects/management-agent/agent/src/writes.ts`](../projects/management-agent/agent/src/writes.ts) | Change tools that park on approval |
| [`../projects/management-agent/agent/src/duties.ts`](../projects/management-agent/agent/src/duties.ts) | Standing duties and the watch feed |
| [`../projects/management-agent/agent/src/sandbox.ts`](../projects/management-agent/agent/src/sandbox.ts) | Sandbox list and remote execution |
| [`../projects/management-agent/agent/src/scrub.ts`](../projects/management-agent/agent/src/scrub.ts) | Agent-side scrubbing |
| [`../projects/management-agent/agent/src/ui.ts`](../projects/management-agent/agent/src/ui.ts) | Console routes, login, approvals relay |
| [`../projects/management-agent/agent/src/mcp.ts`](../projects/management-agent/agent/src/mcp.ts) | MCP endpoint without an approve tool |
| [`../projects/management-agent/agent/compose.yaml`](../projects/management-agent/agent/compose.yaml), [`Dockerfile`](../projects/management-agent/agent/Dockerfile), [`up.sh`](../projects/management-agent/agent/up.sh) | Container hardening and secret hand-over |
| [`../projects/management-agent/agent/tests/`](../projects/management-agent/agent/tests/gate-phase3.sh) | Gate scripts for phases 3, 7, 8 and 11 (they change real VMs) |
| [`../projects/management-agent/agent/src/archive.ts`](../projects/management-agent/agent/src/archive.ts) | Conversation archiving rules (hide after 3 unused days; never delete) |
| [`../projects/management-agent/broker/inventory.ts`](../projects/management-agent/broker/inventory.ts) | Phase 9 VM inventory |
| [`../projects/management-agent/broker/delegations.ts`](../projects/management-agent/broker/delegations.ts), [`activity.ts`](../projects/management-agent/broker/activity.ts) | Phase 10 delegated windows and per-VM activity records |
| [`../projects/xcpng-migration/guest/`](../projects/xcpng-migration/guest/vmh-agent-gate) | Phase 10 forced-command gates (Linux and Windows) |
| [`../projects/management-agent/broker/sbxprofiles.ts`](../projects/management-agent/broker/sbxprofiles.ts), [`sbxaccess.ts`](../projects/management-agent/broker/sbxaccess.ts), [`sbxmon.ts`](../projects/management-agent/broker/sbxmon.ts) | Phase 11 tool profiles, sandbox certificates, sandbox monitoring |
| [`../projects/management-agent/sbx/sbx.ts`](../projects/management-agent/sbx/sbx.ts), [`../skills/vmh-sandbox/SKILL.md`](../skills/vmh-sandbox/SKILL.md) | Phase 11 harness command and its skill |
| [`../projects/xcpng-migration/scripts/sbx-template.sh`](../projects/xcpng-migration/scripts/sbx-template.sh), [`sbx-ca.sh`](../projects/xcpng-migration/scripts/sbx-ca.sh) | Phase 11 templates and the signing authority |
| [`../projects/xcpng-migration/scripts/secrets.sh`](../projects/xcpng-migration/scripts/secrets.sh) | The one secret loader |
| [`../projects/xcpng-migration/scripts/with-ops-lock.sh`](../projects/xcpng-migration/scripts/with-ops-lock.sh) | The operation lock for people and assistants |
| [`../projects/xcpng-migration/scripts/xo-api.sh`](../projects/xcpng-migration/scripts/xo-api.sh) | XO REST wrapper (token on stdin) |
| [`../projects/xcpng-migration/scripts/runbook.sh`](../projects/xcpng-migration/scripts/runbook.sh), [`vm-contain.sh`](../projects/xcpng-migration/scripts/vm-contain.sh) | Autopilot fixes; containment and release |
| [`../projects/xcpng-migration/scripts/sandbox-op.sh`](../projects/xcpng-migration/scripts/sandbox-op.sh), [`agents-net.sh`](../projects/xcpng-migration/scripts/agents-net.sh), [`agent-gw-setup.sh`](../projects/xcpng-migration/scripts/agent-gw-setup.sh) | Sandbox reset/destroy, owner networks, gateway |
| [`../projects/xcpng-migration/scripts/guard-ctl.sh`](../projects/xcpng-migration/scripts/guard-ctl.sh), [`autopilot-ctl.sh`](../projects/xcpng-migration/scripts/autopilot-ctl.sh) | Owner-only switches |
