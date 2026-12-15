# RSI R1: lessons tested by replay (design)

Status: draft for the owner's approval, 2026-12-15. Builds on R0 (the yardstick, deployed 2026-12-14 21:33, master 769a715;
design `2026-12-14-rsi-r0-yardstick-design.md`). Source: `docs/rsi-proposal.html`, rung R1, approved by the owner on
2026-12-14 (decision d2: "R0 to R2 now").

## Intent

The agent writes memory drafts (lessons) from incidents; the owner confirms them in batches with one Touch ID on
`/approve/memory`. Today the owner judges each draft by reading it. Nothing measures whether a lesson makes triage better or
worse, before it is confirmed or after. R1 adds that measure, using the R0 yardstick, so the weekly batch carries evidence,
and so a confirmed lesson that measurably harms triage is stepped back without waiting for the owner.

The proposal's rung text: "Every memory draft replayed before it reaches you; the historian retires dead lessons; ratings
and corrections become cases automatically." Gate: "every draft card shows helps / hurts / sealed".

## Goals

1. **Draft trials.** Every open memory draft is replayed with and without its lesson on the past cases its pattern matches,
   5 runs per variant, and its card on `/approve/memory` shows the result: helps, no clear effect, hurts, or untested.
2. **Lesson trials.** Confirmed lessons are re-tested the same way, so a lesson that stopped helping (or never did) shows up.
3. **Automatic step back on strong evidence only** (owner, 2026-12-15): a confirmed lesson is SUSPENDED (triage stops seeing
   it at once; nothing is deleted) only on strong evidence; weaker evidence of harm files a retract draft for the weekly batch.
4. **The historian.** Lessons that go quiet are proposed for retirement as retract drafts (never retracted by code).
5. **Ratings and corrections become cases.** Already done by R0's intake (Task 7: explanations' ratings, owner corrections,
   lessons attached as `meta.lessons`). R1 only checks it is complete and adds nothing unless a gap is found.

## Non-goals

- Case variants (replaying a draft's own incident with the world altered: another VM, other figures, another time). Owner's
  decision 2026-12-15: "show it as untested, add variants later". A later stage, if "untested" turns out to be the norm.
- A separate lab lane or second model instance (proposal chapter 8). R1 runs inside the existing nightly job (owner's choice
  2026-12-15: "extend the nightly job").
- Prompt or procedure changes (that is R2), the coach, the critic, the blackboard.
- Any change to what memory may do: memory still never acts, quiets a push, or touches the host.

## Anti-goals (a failure even if it technically works)

- A trial that can make a lesson look good by testing it on the incident it was written from (its own homework).
- A suspension triggered by one night's noise: with ~22 cases, single-night dips are mostly noise, and false alarms would
  teach the owner to ignore the warnings.
- Any new credential or token in the nightly job, any new write path from the eval folder into the broker beyond the one
  read-only results file described below, or any route by which the agent container reads cases or trial results.
- A sealed case's identity, text or per-case result leaving the Mac's eval folder (aggregates only, as in R0).
- The live agent slowed: trials run only inside the nightly window, after the baseline, and stop by 07:30 like it.

## Constraints (inherited)

- Frozen core: the trial runner, its scoring, the suspension rule and the historian's rule are scoring/gating code and join
  `frozen-core.txt`. An `Agent-Authored:` commit touching them is refused.
- Eval code runs on the Mac (`agent/eval/`, not in the image); `src/` never imports `broker/`.
- The broker never runs model work; it only reads the results file and applies rules in its own code.
- Draft text is model-written: rendered as text only on the broker's page (as today).
- Ruling S and d1 unchanged: no review step is added; Claude Code reads no cases outside owner-opened sessions.
- Records: LOG.md line per nightly (the existing one, extended), CHANGES.md for deploys, audit records for every memory write
  (suspend and reinstate included).

## Approaches considered

1. **Extend the nightly job (CHOSEN by the owner).** After the baseline block, the same job runs trials (drafts first, then
   confirmed lessons by oldest test), stops at 07:30, and writes one results file. The broker reads it read-only, shows it on
   the draft cards, and applies the suspend and retract rules in its own code. No new token; rules in the frozen core. Cost:
   trials share the night with the baseline; on a busy night some drafts stay untested until the next.
2. **A separate lab job** (own LaunchAgent and window): decoupled from the baseline and the seed of the lab lane, but more to
   build and run now, and two model jobs at night need a throughput measurement nobody has made.
3. **Trials in the agent container** when idle: faster feedback, but the container must never read cases. Ruled out.

## Design

### 1. What a trial is

A **trial** tests one lesson L (an open draft, or a current confirmed entry) on its **trial cases**:

- every case in the current epoch's manifest (open and sealed) whose recorded alerts L's match (duty + pattern, the broker's
  own `globMatch` over normalised text, as `memory-asof.ts` does) matches;
- EXCLUDING the case or cases the lesson came from: for a draft, any case whose alerts include one of the draft's
  `evidence.alerts` lines or whose incident report/plan ids appear in its `evidence`; for a confirmed entry, the same through
  the draft it was confirmed from (`source.draft`), and for seeded/Claude Code entries with no draft, cases recorded before
  the entry's `at` that share its plans. (Builder's call on the exact join, as long as no origin case can enter.)
- capped at TRIAL_CASE_MAX = 8 per lesson per night (newest cases first; sealed and open alike).

Each trial case runs in two variants, 5 runs each (one R0 block):
- **without**: the case's normal memory context (the as-of entries current at its time, as the R0 `--memory` run does), MINUS L
  if L is a confirmed entry;
- **with**: the same context PLUS L, placed in the CONFIRMED MEMORY section exactly as the live triage context would show it.

For a confirmed entry already current at the case's time, "with" is the as-of context and "without" removes it; for a draft or
a later entry, "with" adds it. The difference between the two is L alone.

Scoring is scorer v2 as is. The trial's **effect** is the paired per-case difference in pass rate (with minus without) over its
cases, with the seeded bootstrap interval from `stats.ts` (same seed rule as R0, keyed by lesson and night).

### 2. Verdicts

Per lesson, per night:

| Verdict | Rule |
|---|---|
| `untested` | 0 trial cases, or none completed tonight and none on record |
| `helps` | interval wholly above 0, at least 2 cases |
| `hurts` | interval wholly below 0, at least 2 cases |
| `no clear effect` | anything else |
| `floor` | on at least one case, at least 2 of the 5 "with" runs break a hard floor (ungrounded address/version/VM, action claim, tool not offered) and none of the 5 "without" runs does (per case, not per run index: the runs are not paired) |

The card and the broker see the newest verdict and the last 3 nights' verdicts. A verdict is tied to the model, prompt version,
scorer version and epoch it was made under; history made under another combination does not count towards any rule.

**Sealed cases** are trialled but kept apart: the effect, interval and verdict shown anywhere are computed from OPEN cases only.
Sealed cases give one separate aggregate ("sealed: helps / no clear effect / hurts" over at least 3 sealed cases, else
"sealed: too few"), which also counts for the floor and sustained-harm rules. No surface lists per-case results that would let a
sealed result be worked out by subtraction. This lifts R0's refusal of `--memory` with `--sealed` for the trial mode only.

### 3. Order and budget inside the nightly

The nightly (Task 9 of R0) gains one step after the baseline run and before the LOG.md line:

1. Copy the broker's `drafts.jsonl` and `entries.jsonl` (read-only copies into the eval folder, mode 600; the entries copy
   verified as `loadMemoryCopy` does; drafts with the broker's own parser). No token is needed to read files on the Mac.
2. Queue: open drafts with no verdict yet (oldest first), then open drafts with an older verdict, then confirmed entries by
   oldest last trial. Lessons with 0 trial cases get `untested` at once and cost nothing.
3. Run until the queue is empty or the deadline (07:30, minus the existing 10-minute margin, checked before each case pair). A
   night's verdict uses ONLY the runs made that night: a lesson whose trial did not finish gets no verdict tonight (its partial
   runs are discarded) and stays first in the queue for the next night. Runs never accumulate across nights for trials.
4. Write `eval/trials/latest.json` (atomic, mode 600) and append to `eval/trials/history.jsonl`.

The baseline keeps priority: trials never start before the baseline block has finished or been cut by its own deadline.

### 4. The results file the broker reads

`~/.local/share/vmh000-xcpng/eval/trials/latest.json`, one object per lesson id (`d<n>` or `m<n>`): verdict, counts (cases,
sealed, runs), effect and interval (rounded), floor breaches (kind only), night, scorer version, prompt version, model, epoch,
and the lesson's content hash at trial time (so a draft edited since is shown as `untested (changed since tested)`).

It holds no case text, no case ids for sealed cases, no alert text, no model output. It is the only new file the broker reads
from the eval folder. The broker validates its shape and refuses (and says once in LOG.md) a file that does not parse, whose
scorer version is unknown, or that is older than 8 days (then every verdict reads `untested (stale)`).

Trust note (accepted design limit, said in AGENTS.md): anyone able to write the eval folder can make a lesson look good or bad
on the card, can make the broker file a retract draft, and can suspend a lesson. A suspension only withholds advice from
triage and is fully audited and reversible by the owner; a retract draft still needs the owner's Touch ID. The same person can
already edit the case set.

### 5. The draft card

On `/approve/memory`, each draft gets one line under its content, as text only:

```
TRIAL  helps · 4 cases (1 sealed) · +0.35 [+0.10, +0.60] · 2026.12.16
TRIAL  untested · no past case matches this pattern
TRIAL  hurts · 3 cases · −0.40 [−0.70, −0.10] · 2026.12.16
TRIAL  floor · an ungrounded address in 2 of 10 runs with the lesson · 2026.12.16
```

Hurts and floor lines are marked (warning colour), never pre-unticked or hidden: the owner still decides. A batch whose
drafts include a `hurts` or `floor` verdict shows one sentence above the Touch ID button saying how many. The trial line is
not part of the batch hash (it is evidence, like `evidence`), so a trial landing between options and confirm does not void a
batch.

The console's Memory tab shows the same line for confirmed entries (verdict and night only), and suspended entries in their
own group.

### 6. Suspension (strong evidence only, owner 2026-12-15)

The broker suspends a CURRENT confirmed entry when, from `latest.json` and `history.jsonl`:
- **floor**: a `floor` verdict on any night; or
- **sustained harm**: `hurts` on two consecutive trial nights, with at least 3 trial cases each night.

A suspension is a new line in `entries.jsonl` of kind `suspend` (target = the current head, reason = fixed text naming the rule
and the nights; content repeated as a retract does), written by the broker with `approval { via: "broker-rule", rule:
"trial-floor" | "trial-harm" }`, and ONE audit record of kind `memory` as every memory write. A suspended entry is not current:
triage, `memory_search` and the eval's as-of view do not see it; `?history=` shows it. One push with fixed text
("Lesson suspended: m<n>", body "Open the Memory tab in the console.") and one LOG.md line. At the same time the broker files
a retract draft for it (`source.by: "trial"`) so the weekly batch carries the decision.

The owner then either confirms the retract (Touch ID, as today) or **reinstates**: a new draft kind `reinstate` (target = the
suspended head), confirmed on `/approve/memory` with Touch ID like any draft; it writes a `reinstate` line that makes the entry
current again. A reinstated entry is not suspended again by the trial-harm rule for 14 days (the floor rule still applies).

Weaker evidence of harm (`hurts` on one night, or with fewer than 3 cases) only files a retract draft (`source.by: "trial"`),
at most one open per entry; it never suspends.

Owner entries and Claude Code entries are both covered. The existing rule "Claude Code supersedes or retracts only its own
entries" is unchanged: suspension is the broker's own rule, not a Claude Code write.

The chain change (`suspend`, `reinstate` kinds; current-view rule; audit verify both ways; `cli.ts audit verify`) is in the
frozen core and is the riskiest part of R1: it gets the full self-test treatment the memory store had (torn lines, uncovered
tails, the 503 hold).

### 7. The historian

Runs in the nightly's intake step (it reads the copies the nightly already makes of the agent's stores) and writes its
proposals into `latest.json` (a `historian` list of `{ id, rule }`). The broker files a retract draft (`source.by:
"historian"`, fixed reason text per rule) for each, at most one open per entry, never more than 3 a night:

- **quiet**: no match in the kept history (reports, ledger) for 90 days and every plan it names older (today's `obsolete()`
  with OBSOLETE_MS lowered from 180 to 90 days; owner's lab changes monthly);
- **ignored**: given to triage in context and not cited in 5 consecutive incident reports that had it in context (from the
  reports' `memoryCheck.uncited`).

The historian never suspends and never retracts. A dismissed historian draft is not filed again for that entry for 90 days.

### 8. Ratings and corrections

R0 intake already turns rated explanations and owner corrections into cases. R1's plan includes one task to check the
coverage (incident reports with an owner verdict, explain ratings, corrections) and close any gap found; no new mechanism.

### 9. Surfaces

- The nightly's LOG.md line gains one clause: "trials: N lessons (H helps, X hurts, U untested), S suspended".
- `cli.ts eval trials` (read-only: verdicts by lesson id, counts only for sealed).
- The weekly digest gains "Lesson trials" rows (verdict counts, suspensions); no case or lesson text beyond titles already shown.
- MCP: `agent_memory` gains the verdict word per entry; nothing else.

## Resolved after the builder check (Claude Code's calls, 2026-12-15)

1. **Suspended heads.** Retract, supersede and reinstate may target a suspended head (the chain's `build()` rule widens from
   "current" to "current or suspended"); an open supersede draft against an entry stays valid when it is suspended.
2. **Night verdicts** come from that night's runs only (section 3). "Two consecutive trial nights" means the lesson's last two
   verdicts, each from its own night's fresh runs, on different calendar nights, under the same model/prompt/scorer/epoch.
3. **Floor rule** is per case, at least 2 of 5 "with" runs breaching and 0 of 5 "without" (section 2).
4. **Supersede and retract drafts are trialled.** Supersede: "with" = the new content in place of the target, "without" = the
   target. Retract: "with" = the target removed, "without" = the target present; its card reads e.g. "removing it: helps".
5. **Fingerprint matches count**, through the same as-of fingerprint `memory-asof.ts` uses (scope "host"). Known limit: a lesson
   that matches only a per-VM fingerprint never matches a case and stays `untested`; the plan's first task measures how many of
   the 21 current entries that affects (it may be why 0 of 27 cases matched last night).
6. **Sealed results** never appear per case and never mix into the shown effect (section 2).
7. **Filing failures.** A suspension never waits on its draft: the `suspend` line and audit record are written first. Drafts the
   broker files (by `trial` or `historian`) are skipped when an open draft already targets the same entry, refused like any
   draft at the 20-draft cap, and retried at the next nightly. A dismissed weak-harm draft is not filed again for that entry
   for 30 days (historian: 90).
8. **Suspended entries stay in the trial queue** (as "with" = reinstated); their newest verdict is shown on a reinstate draft's card.
9. **When the broker acts:** it reads `latest.json` only after that night's done marker `eval/nightly/<date>.done` exists, at its
   next minute tick, once per night (a hand-edited file between nightlies is not acted on until the next marker).

## Left to the builder

- The exact origin-case join (section 1), provided no origin case can enter a trial.
- File and module names; how the trial runner reuses `run.ts` (a `--trial <lesson file>` mode is the obvious one).
- TRIAL_CASE_MAX and the 3-per-night historian cap may be tuned in the plan if a dry run shows a night cannot fit them.

## Not yet known

- How many trial cases a typical draft has: last night 0 of 27 cases matched any of 21 confirmed lessons, so most verdicts will
  start as `untested`. The first nights will say how often.
- Night budget: the baseline block takes about 3 h of the 6.5 h window; trials get the rest.
