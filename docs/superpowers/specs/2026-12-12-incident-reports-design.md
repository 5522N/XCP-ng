# Automatic incident reports (roadmap 2.3): design

Date: 2026-12-12. Status: draft for the owner's approval. Roadmap row: `docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md`, item 2.3.

## Intent

The owner wants themselves and Claude Code out of the loop as much as possible, with the management agent acting on its own
as far as is practical. They must stay informed, but a stream of alerts and phone pushes is not productive. Today every
alert is triaged on its own and (alert level) pushed on its own: the host power-on on 2026-12-11 raised about twenty alerts
in twenty minutes, and the 2026-12-08 freeze and the 2026-12-10 Fan 2 work each needed a Claude session to write up.

After this change, the agent turns each **episode** (a burst of related trouble) into **one incident report**, written by
itself: facts first (a timeline, which guests were down and for how long), then a short cause from the model marked
"probably", one LOG entry when it opens and one when it closes, and **one push per report** instead of one per alert.

Success: the 12-08 freeze, the 12-10 Fan 2 work and the 12-11 power-on would each have become one report without a Claude
session; hand-written incident entries in LOG.md go to zero; the owner's phone gets a few pushes per incident, not dozens.

## Decisions (the owner's, 2026-12-12)

1. **One report per episode.** Alerts close together in time share one report.
2. **Serious events get their own report at once**; everything else is collected into a standard report.
3. **Pushes per report**: one push when a report opens, one when it closes; alerts inside an open report do not push on their
   own. Serious events still push the moment they happen.
4. **Built in the agent** (option 1 of three): an extension of its incident module, not the broker and not a new service.
5. **Ordinary hardware alerts go through the report.** The hardware monitor (broker) stops pushing ordinary alert-level findings
   by itself while the agent's reports are on and the agent is alive; critical findings and the A1/A1b/A2 actions still push
   from the broker at once, and every hardware push returns to the broker whenever the agent is not confirmed alive.
6. **A standard report waits 5 minutes before pushing.** It pushes only if it is still open after 5 minutes; one that closes
   sooner shows as a Mac notification and in the Reports list only. Serious events still push at once.

## Goals

- Group alerts into episodes and keep one report per episode, with a clear open and close.
- Serious events open their own report immediately and push immediately.
- The report holds facts gathered in code and, apart from them, a model-written cause of at most three lines, always
  labelled "probably".
- Triage runs once per report (at open, and once more at close if new kinds of alert joined), not once per alert.
- One LOG.md entry at open and one at close, written by the broker (the only writer of LOG.md).
- Reports readable in the console (a Reports view in the Watch tab), on MCP and in the CLI; kept for at least 90 days.

## Non-goals

- No new automatic actions on the host. The agent's agency today is: duties, triage, the autopilot's fixed runbooks (in the
  broker), and plans it proposes for the owner's Touch ID. A report may name a next step and, where an existing verb fits,
  the agent may propose that plan through the existing path (it waits for Touch ID as now). Wider autonomy is later roadmap
  work, not this.
- No change to what raises an alert (the duties' rules stay as they are), or to the recurring-alert ledger's rules, except
  where its suppression and the report's grouping must agree (below).
- No digest (that is 2.4) and no off-host delivery beyond the existing push.

## Anti-goals (a failure even if it works)

- A real fault hidden inside a report: a serious event must never be folded silently into a lesser report, and a report must
  never suppress the guard, a containment, the self-check or the hardware monitor's own pushes (see Constraints).
- The model's text presented as fact, or guest text (log lines, command output) in a push, the LOG entry or an MCP reply.
- More pushes than today for the same events.

## Constraints (binding, from the project)

- Push text follows the existing privacy rule: title "<level>: <duty>"-style fixed text, body "Open the Watch feed in the
  console.", never VM names or guest text (broker `notifyAlert` allow-list). A report push therefore says e.g.
  "incident open: host" / "incident closed" / "incident still open", nothing more specific. The broker's allow-list gains
  exactly these titles.
- Push routing today (builder check, 2026-12-12): the guard and the hardware monitor push from the broker for every new
  alert-level finding (`hardware.ts` ~889-903); the agent never notifies for those two duties (`PUSHES_ITSELF` in
  `duties.ts`); every other duty's alert and the triage diagnosis push go through the broker's `notifyAlert` (`/v1/notify`).
- **Decision 5 needs one broker change** (the only one beyond the LOG route): the agent tells the broker every minute that
  reports are on (a small authenticated POST, e.g. `/v1/reports/alive`); while the last such call is under 3 minutes old, the
  hardware monitor does not push ORDINARY alert-level findings (it still records them and the agent's duty still sees them).
  It always pushes critical findings and A1/A1b/A2 actions, and pushes everything as today when the agent is silent or
  reports are not `on`. The guard keeps its own pushes unchanged (containment is a serious event in its own right).
- **What the gate holds** (final review I1, as built): every ALERT-level finding of the hardware monitor whose push is due
  (it appears, or rises to alert): temperatures and fans at alert, `ctrl:gone` (the controller missing from ssacli),
  `sensor-offline:*`, `stale:*` (a source unreadable for two ticks in a row), power supplies, aggregate health, and new
  critical IML/IEL entries (alert level). Never held: critical findings, a reading AT a critical limit (`criticalReading`),
  the A1/A1b/A2 actions and their notices, the SITE_XO_UUID notice, the monitor's own breaker and health pushes. A held
  finding is still recorded as told (`S.active`: it is not pushed late when the gate closes), and the monitor keeps it in
  `GET /v1/hardware` `findings` (marked `held_by_reports` with the holding time) for **15 minutes** after the tick that
  held it, saved across a broker restart, so the agent's hardware duty (every 2 minutes) raises it even when it cleared
  between two reads. One entry per key: a finding that is also current is shown once.
- Guest text is untrusted data: cut before scrubbing (`scrubCut`), rendered as text, never in MCP replies beyond length.
- The agent's incident module is pure logic plus a state file (`incidents.ts`); wiring lives in `main.ts`. Keep that split.
- LOG.md entries only through the broker; one entry at open, one at close, each one line, stamped with the clock.
- Local model capacity is limited: one triage per report, bounded prompt size, and the report must be complete (facts) even
  when the model times out.

## How it behaves

### Episodes

- **Serious events** open a report of their own at once: hardware monitor A1/A2 records and critical hardware alerts, guard
  containment, a failed plan, host silence (the hardware monitor's hung-host finding or the agent losing the broker/XO for
  longer than its existing threshold), and the autopilot's circuit breaker opening. Failed plans and A1/A2 records raise no
  alert-level feed item today, so the report module reads `/v1/plans` and `/v1/hardware` itself to open these; a failed plan's
  report pushes (new, but one push per failure: my call, the owner wants to be told); A1/A2 already push from the broker, so
  their report does not push again. A failed `host_maintenance`, `host_firmware` or `host_guests_up` plan counts as
  pushed by the broker only when its plan record shows a push sent (`pushes.sent` > 0 in `/v1/plans`: the job's forwarded
  `PUSH`/`PUSH!` lines plus the broker's own pushes for an early death or a bad state file, saved with the failed status);
  its report then does not push at open (final review I2, re-review N2; the agent's copy of the verbs is cross-checked
  against `plans.ts pushSpec` in reports-test). A failed one with no push sent gets the report's own push: a refusal
  before the job acted (`refuse()` in both scripts), an owner's Stop before any guest went down, a job that died before its
  first push, an external termination (exit 143) of a `host_maintenance` run before its cycle was recorded or of a
  `host_guests_up` run (which pushes nothing before its ending); a terminated cycle that was recorded is resumed by the
  broker, not failed. A missing or malformed count counts as none. `sent` also counts the jobs' progress pushes ("update started",
  "guests shutting down"), so a failure after one is taken as pushed; every failed ending of the scripts after their first
  push therefore prints its own failure push (firmware-apply.sh's unexpected exit, which may leave the firmware applied,
  pushes `PUSH!` since N2). Named exceptions, silent in `on` after an earlier progress push: a `host_maintenance` resume
  that found no guest down (`fin_push` "-": nothing was shut down, the host was not touched), the owner's own Stop when no
  guest was down yet, and a `refuse()` in a resumed run (the broker holds the lock for it, so only a bug reaches it).
  **Owner's decision (2026-12-12): these stay silent.**
  *(The exact list of duty/level/text keys
  is the builder's to pin from the duties, with this list as the intent.)*
- **Lesser alerts** (every other alert-level feed item) join the open report if one is open whose scope overlaps or which is
  host-wide, and they arrived within the episode gap; otherwise they open a standard report. A ledger repeat (an alert seen
  again within 7 days) only joins, except from a duty the broker pushes for itself (hardware): such a repeat opens a
  standard report when none is open (final review I4), because with the gate on the broker's own push for it is held. That
  report is not triaged for the repeat (the ledger's decision stands); the first non-repeat alert that joins it gets the
  report's one triage.
- **Episode gap: 15 minutes** (my call): an alert more than 15 minutes after the report's last alert starts a new episode.
- **A lesser alert arriving while a serious report is open joins it** (my call); a serious event arriving while a standard
  report is open opens its own report and the standard one is linked to it ("see also").
- **Maintenance windows** (my call, builder check 2): a maintenance window (a lock or plan, today's folding) with folded
  alerts becomes a **maintenance report**: written, shown and logged, **never pushed**, closed by the window's recovery check.
  Alerts arriving after the lock is released but before that recovery check (10 minutes) join the maintenance report rather
  than opening a standard one (the Fan 2 work: lock released 12:08, guests back 12:06-12:10). If the recovery check finds
  something still wrong, the report turns standard and pushes under the normal rules.
- **Recovered items** (level "recovered") are attached to the report that holds their alert and count toward closing.
- **Close: after 10 clear minutes** (the roadmap's figure): nothing new joined for 10 minutes and no alert in the report is
  still wrong by the existing `stillWrong` test (the alert's duty reports ok again, or the ledger marks it fixed; my call,
  builder check 3). One-shot alerts that never get a "recovered" item (log sweep, autopilot outcomes, guard findings,
  "rate doubled") count as clear once their duty's status is ok; a serious event's report additionally needs its own
  condition cleared (the plan re-run or acknowledged, the containment released, A1/A2 record closed) or stays open. A report that cannot close in 24 hours is marked "still open, needs you" once (one push) and stays open.

### The report

A record per report (state file in the agent volume, like `incidents.json`; kept 90 days, capped):

- id, kind (serious / standard), scope (host or VM names), opened, closed, status (open / closed / needs-you);
- **Facts** (built in code, at close and refreshed while open): the alerts and recoveries in order; plans that ran or failed in
  the span (broker `/v1/plans`); autopilot and guard actions (`/v1/autopilot`, `/v1/guard`); hardware findings and iLO
  IML/IEL lines in the span (`/v1/hardware`), as broker-composed text only; temperature range from the metrics store
  (`/v1/metrics`); **guests down and for how long** from the availability history (`/v1/availability/outages`, today's
  2.5 work), with class and cause;
- **Cause** (model, apart from the facts): at most three lines, labelled "probably", from the triage run; the triage's full
  diagnosis stays in the Watch feed as now, linked;
- **Next step** (optional): one line; when an existing plan verb fits, the agent may propose it through the existing path.

### Triage

- Today: every new alert (not a repeat) is triaged by the `triage` conversation. After: a report is triaged **once when it
  opens** (with its first alerts) and **once at close** only if alerts of a new kind joined after the first run. Alerts
  that join an open report are not triaged on their own. Serious events are triaged at open as now.
- The ledger's existing "always triage" duties (guard, backups, containment) are triaged at their report's open, never
  skipped.

### Pushes

- Report opens: a **serious** report pushes at once ("incident open: host" or "incident open: VM"), unless its event already
  pushed by itself (A1/A2, containment: no second push). A **standard** report pushes only if it is still open 5 minutes
  after it opened (decision 6); a maintenance report never pushes.
- Report closes: one push "incident closed" (Mac notification only if the report was standard and lasted under 15 minutes:
  my call, to cut the noisiest short blips) or "incident still open" at the 24-hour mark. A report whose serious events
  are all failed plans closes to the Mac only (final review I2): the failure reached the phone once, at open or from the
  broker, and a plan that failed stays failed, so "incident closed" would be a second push for one failure.
- Alerts inside an open report: no push. The existing six-per-hour merge stays as a backstop.
- Triage diagnosis pushes ("info: diagnosis") are replaced by the report push (no separate diagnosis push).

### Records

- LOG.md: one line at open ("incident <id> opened: <kind>, <scope>, first alert <duty>") and one at close ("incident <id>
  closed after N min: <alert count> alerts, guests down: <names and minutes>, cause (probably): <first cause line>"), through a
  new broker route that accepts only these two fixed shapes (no free text beyond the cut cause line and names it can check
  against the VM list).
- Console: the Watch tab gains a Reports list (newest first; open ones at the top) and a report view (facts, then cause).
- MCP `agent_reports` / CLI `reports [ID]`: the list and one report; MCP replies leave out guest text (lengths only), as
  elsewhere.

### Switches

- `AGENT_REPORTS=off|observe|on` in model.conf (default observe at first deploy: reports are written, shown and logged to
  LOG.md with "(observe)" in the line (my call, builder check 6), while pushes, triage and the hardware monitor's pushes
  behave exactly as today; `on` switches pushes and triage to per report and sends the broker the alive call). Same pattern
  as `AGENT_INCIDENTS`.

## Switching to `on` (checklist; final review, 2026-12-12)

Before the owner sets `AGENT_REPORTS=on` in `model.conf` and runs `up.sh`:

1. **Observe soak clean**: at least a day including the 03:30 window and an hourly log sweep; pushes per hour unchanged
   against the days before; every `(observe)` open line in LOG.md has its close line; no report open past its episode
   (A1/A2 flags read false); the reports file's size noted.
2. **Deploy order**: broker first (self-test, ops-lock check, kickstart), then `up.sh`: an agent started before the broker
   would read A1 records without `a1_open` and open a spurious serious report.
3. **What the gate holds** (Constraints above): every ordinary alert-level hardware finding, `ctrl:gone`, `sensor-offline:*`
   and `stale:*` included, while the agent's alive call is under 3 minutes old. Each reaches the phone only through its
   report: after 5 minutes if the report is still open, and never if it closed sooner (Mac notice only). A 30-second blip
   held by the gate stays in the hardware status for 15 minutes, so its report sees the finding standing, pushes at
   5 minutes and closes only after about 18 to 20 minutes (the duty reads it as clear only once the 15 minutes have passed
   and two polls in a row miss it; the 10 clear minutes from its last alert have run out by then). Critical findings and the A1/A1b/A2 actions push from the broker at once, as today.
   A recurring ordinary hardware fault that has closed by itself often enough, with no guest down, becomes a **known
   pattern** (ambition 1): its report then never pushes, so with the gate on that fault reaches the phone no more (read in
   `reports-insight.ts episodeMemory` and the wiring's hold rule; not run). The plan gates (host reboot for firmware) skip
   findings shown only because the gate held them (`held_by_reports`), so they judge as before; the console host tab and
   the triage context show such a finding as an alert until its 15 minutes are up.
4. **Maintenance windows (M7)**: a one-shot alert (a log-sweep "act" finding, a failed autopilot run) inside a lock or plan
   window goes into a maintenance report, which never pushes; if its duty reads ok at the window's recovery check
   (10 minutes after it ends) the report closes with no push and no triage. Today such an alert pushes and is triaged.
   Accept this knowingly, or keep `AGENT_INCIDENTS`/reports in observe for maintenance-heavy days. A host plan held for
   quiet hours opens no window until its job starts (final review I5), so overnight alerts are not folded into it.
5. **Push budget per report**: standard: at most one open push (5 minutes, unless all its alerts recovered or it is a known
   pattern) and one close push (only if the open push went out and it lasted 15 minutes or more; else a Mac notice); one
   "still open" push at 24 hours. Serious: one open push unless the broker pushed the event itself (A1/A2, containment,
   host silence, failed host-cycle plans); one close push, except a report of failed plans only (Mac notice); one push for
   each serious event the broker did not push that joins it. The triage diagnosis push is not sent for a report's triage.
   The broker's six-per-hour merge stays as the backstop.
6. **Going back**: set `AGENT_REPORTS=observe` (or `off`) in `model.conf` and run `up.sh`. The agent stops its alive
   calls; the broker's gate lapses within 3 minutes and the hardware monitor pushes every finding as today. Findings held
   during those 3 minutes are not pushed late (they are recorded as told) but stay visible in the hardware status and the
   Watch feed.

## What is left to the builder

- The exact serious-event keys, the report state file layout, the broker route's validation, the console layout (Intersect
  house style, as the rest of the console), and how the facts are fetched without slowing the duty loop.
- Tests: replaying the 2026-12-11 power-on feed (from the watch feed's own history, with names replaced by fixtures) must give
  one report; a serious event inside a standard episode must give its own report; a model time-out must still give a complete
  facts section.

## Ambitions (owner, at approval: "push the envelope; ambitious and innovative is encouraged")

Additions inside the approved design, each kept apart from the facts/cause split and the push rules above:

1. **Episode memory.** Each report carries a fingerprint set (the ledger fingerprints of its alerts). At open, the agent
   matches it against past reports: "seen before N times, last on <date>, closed after M min, cause then (probably): …,
   resolved by: <plan / autopilot / by itself>". Facts from code. A recurring benign episode (closed by itself every time,
   no guest down) is marked **known pattern**: its standard report never pushes, only its LOG lines and the Reports list.
   **Owner accepted (2026-12-12)** that a recurring hardware episode can become a known pattern and stop pushing
   (critical findings and A1/A2 always push).
2. **Fact-checked cause.** The model's three cause lines are checked in code against the report's facts before they are
   shown: a VM, plan id, duty or time it names must exist in the report's span and scope; a line that fails is dropped and
   counted ("1 cause line dropped: named a VM outside this incident"). The model never adds facts.
3. **Timeline figure.** The console report view draws the episode as a swimlane timeline (host row plus one row per VM in
   scope; alerts, recoveries, plans, autopilot and guard actions, guest outages from the availability history, and the
   temperature trace), in the console's Intersect style, text-only rendering for any guest-derived label.
4. **Next step with a track record.** When an existing plan verb fits, the report's next step says how that verb fared on
   the same fingerprint before ("restart worked 3 of 3 times") and the agent may propose it as a plan card (Touch ID as
   always). Nothing runs without the owner.
5. **Spoken line.** Each closed report has a one-sentence spoken summary (under 25 words, no names of guests' contents), for
   the coming digest (2.4) and for MCP session start.
