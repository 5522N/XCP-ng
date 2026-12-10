# Management agent: review and improvement roadmap

Date: 2026-12-10. Status: proposal for the owner. Evidence period: 2026-11-30 to 2026-12-10 (phases 5-13 in service).
Method: three independent read-only reviews (live performance from the agent's own store and logs; capabilities and
architecture; reporting to the owner), synthesised here. No site values: guests are named by role.

## The verdict in five lines

1. **Safe and honest where it counts.** 72 plans, every outcome reported accurately; triage right on every real incident
   checked (6 of 6), including the 2026-12-08 host hang; the guard would not have acted once in 20,731 ticks.
2. **Slow, and slower since 2026-12-08.** Interactive answers went from a median 18.8 s to 110 s per model call when the
   shadow judge joined the same Ollama (probable cause); triage re-reads 17-19k uncached tokens every call and compacted
   57 times in 49 investigations. Clients give up (60 s MCP, 300 s CLI) long before the agent does (p90 497 s).
3. **Busy explaining planned work.** 69 % of triage runs (34 of 49) concluded "expected or planned": the Fan 2 swap alone
   caused 10, while a maintenance lock was held.
4. **Blind to time, and mostly mute on the phone.** No metric history exists anywhere, so every "check the temps" was a
   fresh hand read; only hardware and firmware events reach the phone; LOG.md is 40 % automatic one-liners.
5. **Host maintenance is still hand work.** Five host down/up cycles in about 40 hours, each the same hand-written
   sequence (six manual autopilot toggles on 2026-12-10 alone); six verbs planned in PLAN.md were never built.

## One thing to look at now

The agent gateway's sshd "certificate does not contain an authorized principal" alert has recurred on 12-04 (~223/h),
12-06 (~20/h) and 12-10 (~1,128/h): a fivefold rise, triaged three times, owned by nobody. Investigate before anything
else on this list (it is either a harness retrying with a stale certificate or something probing the jump user).

## The roadmap

Each item: evidence → what to build → size → how we know it worked. Ordered so that each wave feeds the next.

### Wave 0: quick wins (days; all small, low risk)

| # | Item | Evidence | Measure |
|---|---|---|---|
| 0.1 | **Asynchronous by default**: `agent_ask` waits 45 s then hands back a submission to poll; CLI polls and prints progress (tool being called, queue position) | 3 client timeouts on 12-10 while the agent kept working | client timeouts per week = 0 |
| 0.2 | **Keep the judge out of the owner's way**: unload the shadow judge between sweeps or queue it behind everything else | interactive median per call 18.8 s → 110 s from the day it was co-loaded | interactive p50 back under 25 s |
| 0.3 | **Approvals bound to content**: passkey challenge = plan id + SHA-256 of the canonical resolved plan; broker re-hashes before running; card shows the first 8 hex | challenge binds the id only | self-test: any field altered after approval refuses |
| 0.4 | **Every alert class reaches the phone**: guard containment, failed backup/health, a plan waiting for Touch ID; over-limit pushes merge into one "and N more" | a paused VM or a waiting approval is only a Mac notification; a push was dropped during the Fan 2 cycle | 100 % of alert-level events pushed within 2 min |
| 0.5 | **Recurring-alert ledger**: fingerprint, first seen, count, trend, owner state; repeats append instead of re-triaging; push when a rate doubles | the gateway alert above | days from first alert to acknowledgement |
| 0.6 | **Hygiene**: one line per autopilot tick instead of one per VM; one LOG line per plan (final state); firmware duty shows the check time not "ok" beside "no check yet"; unescape triage newlines; agent reports phase 13; CLAUDE.md corrected (sweep and inventory alerts are on); `snapshot_delete` (Touch ID) | 40 of 102 LOG entries in 3 days automatic; self-contradicting status | LOG automatic lines halved |

### Wave 1: foundations (weeks; medium)

| # | Item | Why it is a foundation | Measure |
|---|---|---|---|
| 1.1 | **Metrics store**: every hardware tick (inlet, CPUs, controller, hottest PCI zone, fan %, PSU watts) and per-VM CPU/RAM/disk into SQLite in the state folder (30 s for 48 h, 5-min rollups for 400 days, ~20 MB/year); `GET /v1/metrics`; sparklines and a chart page with plan/reboot/BIOS markers; trend rules ("controller +10 C in 15 min") | incident reports, digests, SLOs and the cooling question all need history | no ad-hoc sampler scripts in LOG; Optimal-vs-Increased readable off one chart |
| 1.2 | **Maintenance-aware incidents**: while a maintenance lock, VM-scoped lock or plan runs, alerts in its scope fold into one window incident; one recovery check 10 min after release; triage only on what is still wrong | 69 % of triage confirmed planned work | triage runs per maintenance window: 0-1 (from 2-10), while a replayed 12-08 hang still alerts |
| 1.3 | **Triage per incident with a small fixed context** (≤6k tokens: lock and maintenance state, last 20 LOG lines, running plans, previous verdict for the key), instruction prefix byte-identical for prompt caching | 17-19k uncached tokens per call, 57 compactions | triage p50 under 40 s, zero compactions |
| 1.4 | **Behaviour regression harness** (`agent/eval/`): replay the 49 real triage inputs and the owner's prompts with frozen tool results and placeholders; per case the verdict class, forbidden claims ("every component", "all firmware"), a tool budget; a grounding checker fails any address, version or VM name no tool returned; `set-model.sh` refuses a model scoring below the current one | the fw-test overclaim and three wrong triage causes were found by hand, after the event | invented-fact rate 0; score per model and prompt version |
| 1.5 | **Independence from the Mac**: the broker's heartbeat to an external dead-man check that pushes when it stops (no credentials, no site data, alert only); iLO 4 AlertMail/SNMP for critical IML events | a Mac power cut leaves the host unwatched | broker stopped 10 min → phone push from outside; iLO test alert with the Mac off |
| 1.6 | **Priority scheduler in front of the model**: owner questions, then triage, then sweep and judge; a `self` duty tracking p50/p90 per call, uncached input, compactions, tool errors and queue depth, alerting when p90 doubles against a 7-day baseline | triage and owner questions collided at 16:42 and 16:53 on 12-10 | the agent reports its own slowdown before the owner notices |

### Wave 2: capabilities and reporting (one to two months; large)

| # | Item | What changes for the owner | Measure |
|---|---|---|---|
| 2.1 | **`host_maintenance`: the whole cycle under one Touch ID**: maintenance lock and window record; autopilot off with its prior state recorded; guests clean-shut in a declared order, the XO VM from dom0; host disable and reboot or power-off; bring-up in a dependency order (`start_order` in remediation.json), health, Arc, autopilot restored. Power-on after a full power-off stays the owner's (iLO power actions belong to the hardware monitor) | fan swaps, BIOS changes and firmware become "approve and watch" | next hardware cycle: zero hand commands, one Touch ID, zero alerts |
| 2.2 | **`host_bios`: BIOS settings from an allow-list catalogue**, PATCH + read-back, chained into 2.1's reboot, active value verified after boot, a pre-approved back-out rule (e.g. controller ≥70 C within 30 min → revert and reboot); a separate write-capable iLO credential used only here | the 12-10 Optimal Cooling trial was two hand PATCHes and two hand reboots | that experiment as one plan, back-out included |
| 2.3 | **Automatic incident reports**: open on any alert, A1/A2 record, containment, failed plan or host silence; close after 10 clear minutes; timeline from broker events, IML/IEL, plans, autopilot and 1.1's metrics; guests down and for how long; a three-line "probably" cause from the model kept apart from the facts; one LOG entry at open and one at close | the 12-08 freeze and the 12-10 Fan 2 work each become one report without a Claude session | hand-written incident entries in LOG → 0 |
| 2.4 | **Daily and weekly digest, written and spoken (not pushed: owner's decision 2026-12-10)**: incidents, changes, open findings, approvals waiting, temperature range and change, backup result, storage forecast, Arc gaps, what is due; facts built in code, the model only shortens; a console Digest tab with "since you last looked", a spoken line under 40 words; MCP `agent_digest` for session start | "what changed since I last looked?" answered without asking | sessions start with `agent_digest`, not a LOG grep |
| 2.5 | **Per-VM health and availability**: 7- and 30-day availability with planned and unplanned downtime apart; change history; badge "back since 12:44, down 14 min, planned" | "are the guests back?" at a glance after any reboot | fleet table alone answers it |
| 2.6 | **Sentinel and Arc gap ledger**: every outage window of an Arc guest with its cause (plan or incident id), ready to paste into Sentinel; Arc status in the inventory | Sentinel's gaps explained | every Sentinel gap matches a ledger row |
| 2.7 | **Restore proof**: policy verb `restore_test` in monthly rotation (restore, strip VIFs, boot, check, destroy only tagged copies); duty `restores` alerting past 35 days; off-host copy as soon as the NAS arrives | one restore test ever (2026-11-29); backups share the RAID whose controller locked up | every long-lived VM has a restore proof under 35 days old |
| 2.8 | **Power, energy and capacity**: iLO watts → daily kWh; RAM and vCPU headroom; weekly trend | the cooling and replacement-host decisions get numbers | kWh and headroom in the weekly digest |

### Wave 3: ambitious (quarter; high value, high care)

| # | Item | Notes |
|---|---|---|
| 3.1 | **XO and dom0 updates as plans with rollback**: XO by snapshot, build, health, revert on failure; dom0 by recorded package list and `yum history undo`, inside 2.1's workflow | neither has ever been run; rehearse first on a nested XCP-ng host in a sandbox |
| 3.2 | **Broker-served approval ceremony** (closes F01) and a signed, hash-chained audit trail of finished plans | removes the container from the approval path entirely |
| 3.3 | **Incident memory**: an append-only store of signature → cause → fix → plan ids, written only by the owner or Claude Code, read by triage as a tool | the H240 lesson becomes something triage cites, not something it relearns |
| 3.4 | **Model routing by task**, chosen only on 1.4's scores (a fast model for triage and reads, the dense one for proposing changes); settle the shadow judge on the owner's labels of its 18 disagreements | 67 % agreement overall, 90 % when it is confident |
| 3.5 | **Phone status page** behind a passkey over the owner's VPN: host state, temperature sparkline, guests, incidents, approvals waiting; nothing public, site values only after sign-in | needs a security review first: it is a new entry point |
| 3.6 | **"Explain this"** on every alert, row and chart point (sends the item's id, never its text, to the read-only triage conversation) | fewer "what was that?" questions |
| 3.7 | **Replacement-host readiness**: an inventory-driven migration plan (per-VM resources, export order, Arc re-checks) for the EPYC host the owner is weighing | turns the hardware decision into a rehearsed move |

## Non-negotiables every item keeps

Only the owner approves changes (Touch ID); code decides and the model classifies or shortens; new automatic behaviour
starts in observe; the broker alone holds credentials; iLO power actions stay the hardware monitor's; guest and iLO text
is data, rendered as text, never instructions; no site values in tracked files.

## Scorecard (to re-measure after each wave)

| Measure | Now | Target |
|---|---|---|
| Interactive model call p50 | 110 s | under 25 s |
| Triage investigation p50 | 127 s | under 40 s |
| Triage runs that only confirm planned work | 69 % | under 10 % |
| Client timeouts per week | several | 0 |
| Alert-level events reaching the phone | hardware and firmware only | all |
| Metric history | none | 400 days |
| Hand commands per host maintenance cycle | about 20 | 0 (one Touch ID) |
| Restore proofs under 35 days old | 0 of the long-lived VMs | all |
| Invented facts in the regression harness | not measured | 0 |

## Suggested first step

Wave 0 as one small, reviewed branch (0.1-0.6), plus the gateway alert investigation, then a re-measure of the scorecard
before Wave 1 starts. Wave 1.1 (metrics) and 1.4 (the harness) are the two investments everything later depends on.
