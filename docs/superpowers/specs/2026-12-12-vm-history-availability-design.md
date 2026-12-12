# VM history, availability and the Arc gap ledger: design

Roadmap Wave 2, items 2.5 (per-VM health and availability) and 2.6 (Sentinel and Arc gap ledger), on a shared base: a
recorded history of every VM's outages and their causes. Approved approach (owner, 2026-12-12): **the broker records it as
it happens**. Later items 2.3 (incident reports) and 2.4 (digest) read this history; they are not part of this design.

## Why

After any reboot the owner asks "are the guests back, how long were they down, and was that us?". Today the answer is a
hand grep of LOG.md, the plan log and XO. Sentinel shows heartbeat gaps for the two Azure Arc guests with no reason
attached. And the next items (incident reports, digest) need the same facts. One trustworthy record of "VM X was down
from A to B because of C" answers all three.

## Goals

1. A per-VM outage history, recorded live by the broker: start, end, duration, and a **cause** attributed from what the
   broker itself knows at that moment (plan, lock, patch run, autopilot, guard, hardware action, host restart).
2. Each outage classed **planned**, **unplanned** or **unexplained**, with the cause's reference (plan id, lock holder…).
3. Time the broker could not watch (Mac off, broker stopped) is **not watched**, never counted as up or down.
4. Availability per VM over 7 and 30 days: percentage up, planned and unplanned minutes down, minutes not watched.
5. In the console: a badge on the fleet table ("back since 12:44, down 14 min, planned"; "down 5 min, unplanned" while
   open), a 7-day availability figure, and a history list in the VM inspector.
6. The Arc gap ledger (2.6): every outage of an Azure Arc guest, plus any time its Arc agent was seen disconnected, with
   cause and UTC times, readable in the console and exportable as CSV to paste next to Sentinel's heartbeat gaps.
7. Arc status in the VM inventory (Connected / Disconnected / Expired / absent), read with the inventory's fixed
   read-only scripts.
8. Reachable by the agent (read-only tool) and by Claude Code (CLI and MCP), so session start and triage can use it.

## Non-goals

- Incident reports (2.3) and the digest (2.4): later designs, built on this record.
- Any new phone push. This item records and shows; it never alerts (existing duties keep alerting as today).
- Sandboxes: excluded, as in the per-VM metrics (they come and go by design; their lifetime is already tracked).
- Guest-side uptime or service-level availability (a VM "up" means XAPI says Running; whether its services answer is the
  autopilot's probe, shown separately as today).

## Anti-goals (a failure even if it works)

- A guessed cause shown as fact. A cause is either taken from a recorded source (plan, lock, autopilot action…) or the
  outage is **unexplained**; backfilled entries are marked "probably".
- Time the broker was not running counted as "up" (it would hide exactly the outages that matter: the Mac and host losing
  power together).
- Guest text or VM names in stored records (names are shown by looking up the uuid's CURRENT name, as the metrics do).
- Anything that slows or can break the existing 60-second collector or the hardware tick (fail-open, as metrics).

## Constraints

- The non-negotiables: no site values in tracked files (fixtures use RFC 5737 addresses and `02:00:00:00:00:xx` MACs);
  credentials only in the broker; guest output is data, rendered as text, never parsed for facts that decide anything
  beyond the constrained Arc status word; British English in prose and comments.
- Stored in the existing metrics store (`~/.local/share/vmh000-xcpng/metrics.db`, `broker/metrics.ts`) as new tables,
  written only by the broker; retention 400 days. Never opened for writing by anything else while the broker runs.
- Off without a code change: `AVAILABILITY_OFF=1` in the broker LaunchAgent's environment (the route then answers
  "unavailable"; nothing else changes).
- Run before deploy: the broker self-test (new checks), the agent unit tests touched, the console tests for `agent/web/`.

## Approaches considered

1. **Broker records as it happens (chosen by the owner).** The broker already reads every VM's power state and start time
   each minute for the metrics; it compares with the last state it saw and records outages with a cause taken from its own
   live knowledge. Exact causes, minute-level starts, exact ends (from XAPI's start time), works across Mac restarts.
2. Reconstruct afterwards from stored metrics gaps, markers and LOG.md prose: nothing new recorded, but causes from prose,
   no difference between a halted VM and a stopped broker, and no data for halted VMs. Rejected: fragile.
3. XO's own history (audit log, tasks): authoritative times but no cause, and XO is itself down in every host cycle.
   Rejected as the source; XAPI's per-VM start time is still used (approach 1) to pin exact boot times.

## How it works

### Detection (each run of the existing 60-second VM collector)

The collector's VM list (`power_state`, `startTime`, tags; non-sandbox VMs only) is compared with a small persisted
"last seen" record per VM uuid (state, start time, last tick seen running), kept in the store so a broker restart neither
loses nor invents an outage.

- Running → not Running: an outage **opens**, start = the last tick the VM was seen Running (so starts are accurate to
  about a minute; the outage record says so).
- Not Running → Running: the open outage **closes**, end = the VM's XAPI start time (exact).
- Running → Running with a **changed start time**: a reboot inside one tick (or while the list was unreadable): one closed
  outage from the last tick seen running to the new start time.
- **VM list unreadable** (XO down, which is every host cycle; or the broker stopped / Mac off): nothing is opened yet. When
  the list is readable again, each VM's start time decides: unchanged → it ran throughout (no outage); changed → an outage
  from the last tick seen running to the new start time; now halted → an outage open since the last tick seen running.
  The part of that span during which the broker itself was not running (from its start markers / last tick) is recorded
  on the outage as **not watched** minutes, so a power cut of Mac and host together reads "down at least …, not watched
  for …", never as clean uptime.
- A VM that appears for the first time (new build) starts its history then; a VM that disappears (destroyed) closes any
  open outage as "removed" and keeps its history under its uuid.
- XO VM: XO is down whenever the host is; the same start-time rule covers it.

### Cause attribution

Decided in code when the outage opens, and re-checked when it closes (a plan may have started between the two). First
match wins; each gives a class and a reference:

| Source (all already in the broker) | Class | Reference |
|---|---|---|
| An autopilot plan (`via: "autopilot"`) on the VM (checked first; see "Settled", item 5) | unplanned (recovery) | plan id + runbook |
| An owner-approved plan executing whose targets include the VM, or a host-wide plan (host_maintenance, host_firmware, host_guests_up) | planned | plan id |
| The ops lock held with the VM named (`--vm`), or a `maintenance`-kind lock (host-wide) | planned | lock holder and its description, cut |
| The monthly patch run (patch.lock held) for a VM it patches | planned | "patch run" + month |
| Guard containment (pause) | unplanned | guard finding key |
| Hardware monitor A1 or A2 | unplanned | A1/A2 record id |
| A host boot (new dom0 boot id) with none of the above | unplanned | "host restarted" + boot time |
| A VM halted through XO/xe with none of the above (the autopilot calls this "deliberate") | unexplained | "halted outside any plan or lock" |
| Nothing at all | unexplained | none |

The owner may re-class an outage afterwards, from the Mac only: `scripts/availability-ctl.sh mark <outage id>
planned|unplanned|unexplained "<why>"` (plan ruling: a request file in the state folder the broker reads, as `hardware-ctl.sh`
does, because the agent container shares the broker token but not that folder; recorded with who and when; the original
attribution is kept beside it). The agent cannot re-class.

### Availability figures

Per VM, for 7 and 30 days: up % = up minutes / (window minutes − not-watched minutes − minutes before the VM existed);
planned, unplanned and unexplained minutes down; not-watched minutes. Percentages are shown for the **keep-running VMs**
(`remediation.json` `keep_running`) and for any VM that ran at some point in the window; a VM halted for the whole window
shows "halted since <time> (<class>)" instead of 0 %.

### Arc gap ledger (2.6)

- **Arc status in the inventory:** the inventory's fixed read-only scripts (Linux and Windows) add one read of the Azure
  Connected Machine agent's status; only the status word is kept, checked against a fixed set (Connected, Disconnected,
  Expired, absent; anything else = "unknown"). Guest text goes no further. A VM is an **Arc guest** while the inventory
  last found an agent on it.
- **Ledger rows:** every outage of an Arc guest, plus every interval in which consecutive inventory reads (every 6 h, and
  the patch scripts' own checks where they log one) saw Arc not Connected while the VM ran. Each row: VM, from, to (UTC,
  ISO), minutes, class, cause reference, and a source flag (outage / arc-disconnected / backfill).
- **Out:** a console table with a date range and "Copy as CSV"; `GET /v1/availability/arc-gaps?from=&to=`; `cli.ts
  arc-gaps [--from ISO] [--to ISO] [--csv]`. Times UTC, because Sentinel's Heartbeat table is UTC.

### Backfill

Once per backfill version (a `availability_backfill_version` key in `meta`; raising the version reruns it deliberately), from
the metrics store since it began (2026-12-10 22:03): for each non-sandbox VM, gaps in its `vm.<uuid>.cpu` samples (see
"Settled", item 6) become outages marked **backfill, probably**, with causes only from the plan and boot markers in the same
store (no LOG.md parsing). Whether the broker was running is judged from its own evidence only: each "broker started" marker
back to the last sample of any series before it (a hole in the iLO's `hw.*` samples alone is not broker downtime: the host
in POST leaves one). The part of a gap the broker was not running for is "not watched" (the gap is kept when the rest of it
is still a gap), and the backfill writes the stretches the broker ran as heartbeat stretches, so figures do not count its
downtime before deploy as up. It also records each VM's first sample, where the figures window starts. A backfilled outage
never overrides a live one. Plan markers name no VM, so only a host-wide verb (`host_maintenance`, `host_firmware`,
`host_guests_up`) whose job ran (done, failed, interrupted) makes a gap planned, when it finished up to 30 min after the gap
ended (a host cycle's checks run after the guests are back); else a boot marker up to 5 min after it gives "host
restarted"; else unexplained. (Fix wave after the final review, 2026-12-12.)

### Where it shows

- `GET /v1/availability?vm=<uuid|name>&days=7|30` (figures + outages), `GET /v1/availability/outages?from=&to=&vm=`,
  `GET /v1/availability/arc-gaps?from=&to=`. Labels by the uuid's current name.
- Agent: read-only tool `vm_availability` (figures and recent outages for one VM or all); triage may use it.
- MCP: `agent_availability` (length-capped, no guest text). CLI: `cli.ts availability [vm] [--days 7|30]`, `arc-gaps …`; re-class with `availability-ctl.sh mark` (owner).
- Console: fleet table gets a 7-day availability column and the badge (shown while an outage is open, and for 24 h after
  it closes); the VM inspector gets a "History" section (outages, newest first, class and cause, re-class mark if any); the
  host tab gets an "Arc gaps" panel. Rendered as text; no innerHTML for anything taken from a record.

## Decided by the owner

- Approach 1 (broker records live), 2026-12-12; backfill from the metrics store, marked "probably".
- Order: this history with 2.5 and 2.6 first; then 2.3; then 2.4 with 2.8 capacity; 2.2 and 2.7 after their open decisions.
- Digest not pushed (2026-12-10); no new pushes here.

## My calls (correct any while reading)

- Stored in metrics.db (one store, one retention policy) rather than a new file.
- Sandboxes excluded.
- Outage starts at the last tick seen Running (±1 min); ends at XAPI start time (exact).
- Three classes (planned / unplanned / unexplained); autopilot recoveries count as unplanned (the outage itself was not
  intended, even though the recovery was).
- Re-classing by the owner through the CLI only, kept beside the original.
- Badge shown for 24 h after an outage closes.
- Arc status from the inventory (6-hourly) rather than a new frequent guest poll.

## Settled after the builder check (my calls, from the code as it is)

1. **Its own detection read, also during a patch run (owner's decision 2026-12-12).** Detection is a separate step in the
   collector's tick, placed BEFORE its `patchHeld` early return. While `patch.lock` is held the collector still does the
   light VM-list read once a minute (power state and start time only; no stats, no ssh, no inventory) and detection runs on
   it, so each patch reboot is timed by its own ticks (before this decision a patch reboot was caught only after the run, and
   its outage began at the last tick before the run took the lock: about 70 minutes "down" for a reboot of a minute or two).
   Everything else the patch window skips stays skipped. Its cause comes from the cause log (item 3), which records that the
   patch run held the lock. The collector's dependency is widened to return `power_state` and `startTime` (XO already
   returns both, `broker.ts` VM list).
2. **A heartbeat for "not watched".** The broker writes a `last alive` time into the store every minute from the
   availability step itself (not from the hardware tick, so `HARDWARE_OFF` changes nothing). A span between the last
   heartbeat before a broker start and that start is "not watched".
3. **A cause log, written on change.** Live lock and plan state has no history, so each tick the step compares a small
   snapshot (executing plans with their VM targets and how they were approved; the ops lock's holder, kind and named VMs;
   patch.lock held; contained VMs; an open A1/A2 with its VM lists; the host's start time) with the previous one and stores
   only the changes, with their times. Attribution for any span (live or after an XO-down gap) reads this log over the span.
4. **Plan targets by verb.** A per-verb extractor gives a plan's VMs: `resolved.vm`/`uuid` for single-VM verbs,
   `resolved.vms` for `vm_delegate`, none for builds (the VM does not exist yet: its history starts when it appears), and
   "host-wide" for `host_maintenance`, `host_firmware` and `host_guests_up`. Lock names are mapped to uuids through the VM
   list of the same tick (stored as uuids).
5. **Order of causes, explicit.** Autopilot plans (`via: "autopilot"`: `rb_start`, `rb_reboot`) are checked FIRST and give
   **unplanned (recovery)**; then plans approved by the owner's passkey and any other agent plan → **planned**; then locks,
   patch run, guard, A1/A2 (matched by the record's `at` and its uuid lists; A2 = the VMs running at its NMI), host start
   time changed → **unplanned** "host restarted"; else **unexplained** (for every VM: "halted outside any plan or lock" needs
   no extra evidence). The host restart comes from XO's host start time (`up_since`, read every 5 min); an outage opened
   before it is known is re-attributed when it closes.
6. **Backfill at the stored resolution.** Raw samples cover only the last 48 h; older data are 5-minute rollups. Between two
   raw (60 s) samples a gap is a step of more than 3.5 min (three samples in a row missed), from the last sample before it
   to the first after it, so a host reboot of a few minutes is found; in the rollup tier (and across the tier boundary) a gap
   must span **at least two whole 5-minute buckets** (10 min). It marks each "probably", takes causes only from plan and boot
   markers, and accepts that a long stats failure (or a Mac asleep with the broker suspended, which leaves no start marker)
   could read as an outage (that is why it says "probably"). Entries never override live ones. Consequence: an outage
   shorter than about 10 min is found only while its raw samples exist (48 h), so the deploy should run the backfill within
   48 h of the events it should record. (Fix wave, 2026-12-12: the first version used the two-bucket rule everywhere and judged
   broker downtime from `hw.*` holes, and found none of this host's three cycles.)
7. **Arc-disconnected intervals are bounded, not exact.** With 6-hourly reads a row gives the last read that saw Connected
   and the first read that saw it again (or "still"), and the reads that saw it not Connected; the CSV carries both bounds.
   The inventory reuses the patch scripts' existing parse of the `Agent Status` line (Linux and Windows), and a VM without
   the agent reads "absent".
8. **Schema change** through `metrics.ts`'s `meta` table (a schema version key), adding the new tables in one migration.

## Left to the builder

Table layout and indexes; exact console styling within the existing console (it keeps its own look); the self-test
fixtures (VM list sequences replaying this morning's reboot and power-off cycles, a broker restart mid-outage, a Mac-off
gap, a destroyed VM, a rename); how the agent tool's answer is laid out; the CSV column order (with a header row).
