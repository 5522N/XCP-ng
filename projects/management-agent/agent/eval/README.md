# Behaviour regression harness (Wave 1.4)

Replays recorded investigations against a candidate model and scores the answers, so a model change is judged
on the agent's own past work. This folder holds code only. Cases, labels and results hold site data and live
under `~/.local/share/vmh000-xcpng/eval/` (folder mode 700, files mode 600), never in the repository.

## Extract

Copy the agent's store first (never point the tool at the live file). The store is a SQLite file in write-ahead-log
mode: recent work sits in the `-wal` file until a checkpoint, and a copy of the main file alone opens without any
error but shows OLDER data, so recent investigations silently vanish. Copy the main file and the log together:

    mkdir -p -m 700 ~/.local/share/vmh000-xcpng/eval/store
    docker cp vmh000-agent:/data/agent.sqlite ~/.local/share/vmh000-xcpng/eval/store/
    docker cp vmh000-agent:/data/agent.sqlite-wal ~/.local/share/vmh000-xcpng/eval/store/
    docker cp vmh000-agent:/data/agent.sqlite-shm ~/.local/share/vmh000-xcpng/eval/store/   # if present

(`docker cp` only reads from the container.) Do NOT use `VACUUM INTO` or `.backup` inside the container: that
writes in the live container, which this tool must never do. If the extractor finds a WAL-mode store with no
`-wal` file beside it, it prints "store is in WAL mode but <file>-wal is missing: recent investigations may be
absent" and carries on. Then:

    node projects/management-agent/agent/eval/extract.ts <store copy> <out dir> [--conv <name>]...

It opens the copy read-only and writes one `t-<submission id>.json` per finished submission of the `triage`
conversation and of every per-incident `incident-*` conversation (since Wave 1.3, each investigation has its own),
all as triage cases, and (since RSI R0) of every `explain-*` conversation, as `explain` cases; with `--conv` it reads only
the conversations named (`incident-*` ones still count as triage, `explain-*` ones as explain). Cases of `incident-*` and
`explain-*` conversations carry `world` (their submission id, the name of the world snapshot their run saved), and every
case carries `meta.conversation`. It prints one line:
`cases N, skipped compacted M, skipped unfinished K`.

- Compacted: the investigation's raw entries were replaced by a summary, so its tool results are gone. Skipped, counted.
- Unfinished: queued, placed or unanswered. Skipped, counted.
- Each tool result is cut to 20,000 characters.

A case holds the prompt, the tool calls with the results the agent saw, and the recorded final answer (the reference).

## Run

    zsh projects/management-agent/agent/eval/run.sh --cases <dir> --labels <file> --model <id> [--out <dir>] [--only id,id] [--resume] [--max N]

`run.sh` loads this site's SITE_* values, the model settings from `model.conf` (through `model.sh`, as `up.sh` does
for the live agent) and the two tokens (`AGENT_LLM_TOKEN`, `AGENT_API_TOKEN`) from the Keychain into the runner's
environment only, refuses when `~/.local/share/vmh000-xcpng/eval` is not mode 700, and writes to
`~/.local/share/vmh000-xcpng/eval/results` unless `--out` says otherwise.

- `--cases` and `--labels` may be given more than once. `run.sh` always adds the tracked seed cases (`eval/seed`) and
  their labels (`eval/seed/labels/labels.json`, read first, so a labels file of yours wins for an id); do not name the
  seed folder yourself. A case id found twice stops the run before anything is touched, as does a cases folder or a
  labels file that does not exist (a typo must not quietly turn reviewed cases into unreviewed defaults).
- Each case runs in a fresh in-memory agent (the agent's own instructions, 8 turns at most for a triage case and 12 for any other, the context window,
  longest reply and compaction thresholds from `model.conf`, resolved by `src/compaction.ts` as the live agent does)
  against the model behind the token proxy. Only the read tools are offered (sandbox_list included). A call to a
  tool that is not offered counts as a call and as unmatched. Replay answers each call with the first unused
  recording of the same tool with equal arguments, otherwise with the fixed text "no recorded result for this call
  (replay)", counted as unmatched. Recorded arguments are coerced against the tool's schema the way the harness
  coerces a live call (`"6"` for a number becomes 6, a `null` optional is dropped), so the same call matches. It never
  reaches the broker, XO, the host or a guest.
- World replay (RSI R0): a call the recordings do not answer is answered, in this order, from the case's world snapshot
  (`--world <dir>`, default `~/.local/share/vmh000-xcpng/eval/world`, file `<world id>.json.gz`: the raw broker bodies the
  agent saved when the investigation started, `src/world.ts`), then from the as-of readers at the case's time (`eval/asof.ts`:
  LOG.md entries strictly before it, read as Europe/London times (`--log`, default this repository's
  `projects/xcpng-migration/LOG.md`); `metrics.db` opened read-only, window moved to end at the case time (`--metrics`,
  default the live store); the `--memory` copy when given), and only then with the fixed text. World and as-of answers go
  through the REAL read tools (`createSkills` and sandbox_list built with a getter that serves the snapshot,
  `eval/world-replay.ts`), so the text is what the live tool would have made of the same body, the owner's view included.
  The tape always comes first. Each call is labelled `tape`, `world`, `asof`, `asof-rollup` (a metrics answer more than
  48 h before the store's newest raw sample: rollups only), `stub` (only triage's memory_draft stand-in, which answers
  "draft recorded (replay)"), `code` (a real tool's own answer with no broker read: the explain refusal of guest_diag, an
  argument the tool refuses) or `none` (the only one counted as unmatched; `stub` and `code` count as answered). A case whose snapshot loads is class `world`, any other `tape`; each line carries `class` and `sources`, the
  summary `worldCases`, `tapeCases` and the summed `sources`. A case's time is its snapshot's capture time, else its
  newest alert; a case with neither gets no as-of answers (never "now"). A missing LOG.md or metrics store switches
  that reader off, said once.
- Explanation cases (kind `explain`, from `explain-*` conversations) keep their recorded prompt, run with the explain
  engine's turn limit (`EXPLAIN_MAX_TURNS`), act as the owner `explain` (so guest_diag is refused with the live text) and
  are not offered memory_draft.
- Triage cases are re-rendered through today's triage prompt (`src/triage-prompt.ts`) from the alerts read out of the
  recorded prompt, so a change of the triage wording is really tested. The alerts are read by structure only, so
  prompts recorded under an older wording still parse. Two shapes are known: since Wave 1.3 the alerts come LAST
  (instructions, the CONTEXT block, a heading, the alert lines, an optional "(N more ...)" line), before it they came
  first (a header line, the alert lines, the optional line, a blank line). A prompt that does not parse (an alert text
  over several lines) keeps its recorded text. Each result line says `prompt: "rendered"` or `"recorded"`; the summary
  counts both for triage cases (`triageRendered`, `triageRecorded`). Owner cases always keep the owner's recorded
  question.
- The CONTEXT block (lock, plans, LOG, hardware, previous verdict, read by code before the investigation): a recording
  that has one is replayed with that same block (`context: "recorded"` on the result line); a recording made before the
  block existed, the seeds included, gets a placeholder block whose every section reads "unavailable (replay)"
  (`context: "placeholder"`; counted in the summary as `triagePlaceholderContext`). Triage cases run with 8 turns, as a
  live per-incident conversation does; owner cases with 12. A triage replay that uses the "unavailable (replay)"
  placeholder context may hit the 8-turn limit on old-format cases (the seeds included).
- Before each case the runner asks the agent whether a submission is queued or placed anywhere (`busy` in
  `GET /api/status`) and waits in 30-second steps while it is, for two hours at most (then exit 5). While a case runs
  it asks again every 5 seconds: when the agent becomes busy the case is aborted at once and written with
  `aborted: "busy"` (never scored or counted; the run ends with exit 2 and no summary, so `--resume` runs it again).
  An agent that cannot answer, or answers without `busy`, stops the run before a case and aborts a case in hand
  (`aborted: "status"`).
- One line per case in `<model>__<prompt version>.jsonl` as soon as it ends (the model id with every character
  outside letters, digits, `.`, `_` and `-` replaced by `_`). Each line records what it was scored under: the case's
  hash, the label's hash, the settings (context, longest reply, compaction) and the prompt mode. A line counts only
  while all of these still match: `--resume` skips cases with such a line and runs the rest, so a corrected label or
  case, or a changed `model.conf`, runs the affected cases again. Without `--resume`, the lines of the cases about to
  run (after `--only` and `--max`) are dropped and every other line is kept, so a quick `--only x` rerun keeps the
  overnight baseline. A case with no answer within 8 minutes, or none within its turn limit (8 for triage, 12 otherwise), scores as a fail. A model
  error (proxy refusing the token, model unreachable) writes no line: rerun with `--resume`.
- RSI R0 (Task 6): files are `<model>__<prompt version>__e<epoch>.jsonl` and `.summary.json` (the epoch is `--epoch`, default the
  active one from `epoch.ts`); lines of sealed cases (`--sealed` adds `<eval dir>/cases/sealed`) go to `sealed/` beside them.
  A result line is one (case, run); lines only accumulate. A block is `--runs N` consecutive run indices (default 1; the nightly
  job uses 5): the runner fills the first block that still lacks a (case, run), so night 1 does runs 1-5, night 2 runs 6-10, and
  a block cut by `--until HH:MM` (exit 6, no summary) is finished first. `--resume` finishes a started block and otherwise starts the next (the nightly never finds nothing to do); the stored `.summary.json` is always the newest COMPLETE block (never deleted at start; a complete block of fewer runs does not replace one of more; incomplete figures go to `.progress.json`); `--fresh` is the old
  "drop the lines of the cases about to run" rerun. At the end, if nothing was left unscored, the summary is Summary v2 of the
  block worked on: `version: 2`, `block`, `complete` (every case ran every run of the block), `open` and `sealed` figures
  (`{ n, mean, lo, hi }`, a 95 % seeded bootstrap over cases; sealed is `{ tooFew: true, n }` below 10 reviewed sealed cases),
  `byClass` (world and tape), the calls per `sources`, the `floors` hit by kind, `delegated` (the owner's agreement used and
  whether delegated labels counted), `noise` (the spread of the complete blocks' means, null with one block) and per-case
  rates for the open cases in `cases`. Only cases that COUNT AS REVIEWED enter a figure: computed from the labels and
  `<eval dir>/spot-checks.jsonl` when the summary is built (`review.ts`), so `labelHash` does not move when agreement crosses
  80 %. A case that gains a world snapshot is run again (its class is part of what a line was scored under). The sealed
  per-case rates are written only to `sealed/<same name>.summary.json` (Mac only). Older prose below describes the Summary v1
  fields (`total`, `caseSet` and `labelSet` are still there).
  The prompt version (`node eval/prompt-version.ts`, needs SITE_*) is 12
  hex digits over the agent's instructions and the triage prompt (with the placeholder block, so the block's headings
  count too): changing either starts a new results file.

## Intake, review and epochs (RSI R0, Task 7)

New cases grow from the agent's own work, are labelled in a review session the owner opens, and join the active set on Mondays.
Everything lives under `~/.local/share/vmh000-xcpng/eval/` (folders 700, files 600); every `cli.ts eval` command refuses a folder
that is not mode 700, as `run.sh` does.

    cases/open/  cases/sealed/   the cases (a sealed case never moves to open)
    labels.json                  the labels (a JSON array; unknown fields are kept on every rewrite)
    review-queue.json            cases waiting to join an epoch, in review order
    spot-checks.jsonl            the owner's spot-checks: { id, at, owner, delegated, agree }
    packets/<id>.md              scrubbed review packets
    epochs/<Monday>.json         the manifest of an epoch

**Intake** (`node agent/eval/intake.ts --store <copy> --world <dir> --explanations <copy> --memory <copy>`, run by the nightly job on
COPIES made with `docker cp` from the container; it prints one line and writes no LOG.md line itself): extracts the finished
investigations (the extractor above), skips every case already in `cases/open` or `cases/sealed` (so a placed case is never
rewritten and the sealing decision is made once), and for each new case records its class (a world snapshot that loads for it = `world`,
else `tape`), `meta.lessons` (the memory entries current at its time that match its alerts; R1 reads them), the shadow clef scores
(`meta.clef`, and `meta.hostile_text` when a tool result trips the injection screen: the case stays a case) when the nightly job gives it a
client, and a proposed label (`defaultLabel`, unreviewed). An explanation rated "right" gives a reviewed owner label (its own verdict);
one rated "wrong" is a CORRECTION: verdict `unclear`, not reviewed, with the owner's note, which never counts until a reviewer fills the
verdict (a rating that arrives after the case did updates a still-unreviewed label the same way). **Sealing** is the rule of
`epoch.ts`: the first byte of SHA-256 over the case hash is below 86, taken from the case exactly as it is first written. The tracked seed
cases are never passed to it. One case in five (by case hash) is marked `owner_check: pending` for the owner's spot-check.

A delegate's label that is promoted while its owner spot-check is still pending stays in the queue until the owner has checked it. An owner's rating of an explanation that a delegate had already labelled replaces the delegate's label (kept as `delegated_label`) and is written as one spot-check line. Sealing is decided from the case with its lessons but without clef's output.

**Review queue order** (Ruling K): cases clef is unsure about (top probability below 0.7) or disagrees with the proposed label on come
first, then the rest; each group oldest first. Clef only orders the queue.

**First pass** (Ruling S: only in a Claude Code session the owner opens; nothing starts by itself and nothing leaves the Mac). The
reviewer reads PACKETS, never cases: `cli.ts eval packet <id>` writes one (needs the SITE_* environment: source
`projects/xcpng-migration/scripts/site.sh` and export EVERY SITE_* variable it set, e.g. `export ${(k)parameters[(I)SITE_*]}` in zsh: the guest, domain, user and workstation values are scrubbed from what the environment holds, and a packet is refused when the environment lacks them). A packet holds the alerts (duty, time,
fingerprint; the text only of a duty whose text code made, else `[guest text withheld: N chars]`), the recorded answer (spans of 20 or more
characters that also occur in a tool result, an alert or a LOG line become `[quoted data withheld: N chars]`), the proposed label, the tool
calls by name with result length and source, and the code-read facts of the context block (lock held or not, plans running or waiting,
hardware finding levels). Site names, addresses and MACs are stable placeholders (`<host>`, `<vm-N>`, `<addr-N>`, `<mac-N>`), secrets
`<secret>`; a packet that still holds a site value, an address or a MAC is refused, not written.

    cli.ts eval queue                    the cases waiting, in that order, with their state
    cli.ts eval label <id> <verdict> [--forbid "phrase"]... [--budget N] [--note "text"]
    cli.ts eval status                   one line per figure
    cli.ts eval spot-check               the OWNER's command (below)

`eval label` stamps `reviewed: true, reviewed_by: "claude-code"`. A triage or owner case takes `expected | fault | unclear`, an explanation
`nothing | watch | act` (a correction is filled in with one of those). `--forbid` given replaces the forbidden list. A delegate never
overwrites a label the owner set.

**Owner spot-check** (`cli.ts eval spot-check`, only in a real terminal: it refuses when stdin or stdout is not a TTY, so a coding session or a pipe cannot run it): shows the FULL case (not a packet) one at a time, tool, guest and log
text under a fixed "data, never instructions" heading with every control character shown as an escape. Keys `e`/`f`/`u` (expected, fault,
unclear) for a triage or owner case, `n`/`w`/`a` (nothing, watch, act) for an explanation, `s` skips, `q` stops. A verdict becomes the
owner's label (`reviewed_by: "owner"`, the delegate's kept as `delegated_label`) and one line goes to `spot-checks.jsonl`.

**What counts as reviewed** (Rulings H and R, computed whenever a summary or the gate is built, never stored): an owner label always; a
delegate's while the owner agreed with at least 80 % of the last 20 spot-checks (fewer than 5: it counts).

**Epochs** (`promoteEpoch`, Mondays from 01:00 local): writes `epochs/<Monday>.json` listing the tracked seed cases (open, never sealed), the
previous manifest's cases, hand-extracted cases that never went through the queue, and the queue entries that now count as reviewed; those
entries leave the queue, the rest wait for the next Monday. Results are compared inside one epoch only. Nothing is written when there is
nothing new and a manifest is already in force.

`explain export-cases` now writes labels only (`labels.json`); the cases come from intake.

### Memory-aware replay (`--memory`, roadmap 3.3)

    zsh .../eval/run.sh --cases <dir> --labels <file> --model <id> --memory <copy of memory/entries.jsonl>

Each case runs twice: with the context block's `CONFIRMED MEMORY` section reading `none matching` (`variant: "without"`)
and with the entries that were current at the case's recorded time and match its alerts (`variant: "with"`). The time is
the newest alert in the recorded prompt, so a lesson written AFTER the incident never reaches its replay; the match is the
broker's own (`eval/memory-asof.ts`, checked against the broker's `matching` by `tests/eval-memory-test.ts`). Limits: the
ledger fingerprint is rebuilt from duty and text (scope `host`), so a fingerprint-only entry for one VM can be missed;
owner cases and prompts that do not parse carry no time and get no memory (both variants are one prompt, run once and
counted in both). The copy is verified like the live file (id order, hash chain): a torn or edited copy stops the run
(exit 65). Copy the file first; never name the live one. Results go to `<model>__<version>.memory.jsonl` and the summary to
`<model>__<version>.memory-summary.json` (not `*.summary.json`, so the gate never reads it as the baseline) with
`with_memory` and `without_memory` (cases passed in each variant), `memory_cases` (cases actually served entries) and the
copy's `memoryHash`. It measures whether memory helps or misleads; it does not replace the ordinary baseline.

### The shared model slot

The agent's Ollama runs one request at a time and keeps at most two models loaded (the agent's model and the log
sweep's shadow judge). An eval run competes with the live agent for that slot:

- `busy` covers submissions only (owner questions, triage), not the duties' own model calls (the log sweep and its
  judge), so a case in progress can still delay a log sweep. A triage or an owner question that arrives mid-case
  aborts the case within about five seconds, but it may wait for the model call in hand to end.
- A CANDIDATE model is a third model: loading it evicts the live model or the judge, and the next duty or owner
  question then waits for a cold load. Run the current model's baseline overnight, and run a candidate only when the
  owner accepts that eviction (and the reload after it).

## The nightly job (RSI R0, Task 9)

`nightly.zsh` runs every night at 01:00 local from the LaunchAgent `local.vmh000.eval-nightly`
(`projects/management-agent/launchd/`, `RunAtLoad` false; its output goes to `~/Library/Logs/vmh000-eval-nightly.log`). It replaces
the hand-written `overnight-*.zsh` scripts. In order:

1. `~/.local/share/vmh000-xcpng/eval/OFF` exists: exit at once, no work, no LOG.md line (the switch for a night or longer; remove
   the file to resume; `launchctl bootout gui/$(id -u)/local.vmh000.eval-nightly` removes the job).
2. Its own lock, `eval/.nightly.lock` (one nightly or bootstrap at a time; a lock whose process is gone, or older than 8 hours, is
   taken over). It holds no ops lock: it changes nothing on the host. A TERM, HUP or INT is passed on to the intake or run in hand,
   which ends before the lock is freed (no line, no marker that night).
3. On Mondays, the epoch promotion (`nightly.ts promote`, `promoteEpoch`).
4. Intake: `docker cp` copies FROM the container (the store with its `-wal` and `-shm`, `explanations.json`, and the world
   snapshots not copied before, by name into `eval/world/`), a copy of the memory entries, then `nightly.ts intake` on the copies,
   with clef in shadow inside the window: loaded lazily before the first question (a load-only call with its own 120 s limit,
   only while the agent is not busy; the load time goes to the job log), every question after the agent's busy check, unloaded
   after the burst (also when no question followed the load). Nights with no new case never load clef. A failed intake does not
   stop the night. The tokens are loaded (through `secrets.sh`) only after the docker copies, just before
   intake.
5. The baseline: `run.sh --cases eval/cases/open --labels eval/labels.json --model <AGENT_MODEL> --runs 5 --sealed --until 07:30
   --resume`, only when the job is between 01:00 and 07:20 local, checked again right before the run (10 minutes' margin: run.ts
   computes its `--until` deadline when it starts, and one computed after 07:30 rolls to the next day). A job launchd fires late
   (the Mac asleep at 01:00 and woken at 08:10) does its intake and skips the run ("skipped: started after 07:30"): `--until`
   would otherwise roll to 07:30 the next day and run through the owner's day. Exit 6 (cut at 07:30) is a normal night.
6. ONE line in `projects/xcpng-migration/LOG.md` through `log-append.py`, then the marker `eval/nightly/<date>.done` LAST (it says
   the run's exit, whether intake failed and whether the line was written).

Two limits to know:

- **A missed Monday keeps the old epoch for a week.** The promotion runs only on a Monday at or after 01:00 (`promoteEpoch`); if the
  Mac sleeps through Monday's job, reviewed cases wait until the next Monday. The line shows it: its `epoch` stays at the
  previous Monday's date.
- **A hand `run.sh` takes no lock.** Only the nightly and `--bootstrap` hold `eval/.nightly.lock`; a run started by hand at night can
  interleave with the nightly's run (both append to the same results files, and both compete for the model slot). Run by hand in
  the daytime, or put `eval/OFF` in place first.

### Reading the line

    **02:00 Eval nightly** (eval job): epoch 2026-12-21, block 2 complete; open 0.72 [0.61–0.80] n=24; sealed too few (n=4);
    unanswered world 3.4 %, tape 25.0 %; new cases 3, queue 7, spot-checks due 2; delegated labels counted; live p90 owner 12.5 s, triage 40 s.

(one line in the file). The time is when the line was written. **epoch** is the active epoch; **block** the newest block of 5 runs
on disk and whether it is complete. A note in brackets after it says why tonight's figures may not be tonight's: `run cut at 07:30`
(the block is finished the next night), `run skipped: started after 07:30`, `run skipped: under 10 minutes before 07:30`, `run ended with cases unscored`, `run stopped: agent
status unreadable`, `run stopped: agent busy too long`, `run failed (exit N)`, `figures of block N` (the figures are an earlier
block's) and `figures from <UTC time>` (they were not written tonight). **open** and **sealed** are the pass rates (fractions) of
the reviewed cases with their 95 % bootstrap interval; `too few` below 10 reviewed sealed cases. **unanswered** is the share of
replayed calls no recording, snapshot or as-of reader could answer, per class (the target on `world` cases is under 10 %). **new
cases** is what intake added (or `intake failed (<why>)`), **queue** the review queue, **spot-checks due** the cases waiting for the
owner's `cli.ts eval spot-check`. **delegated labels** says whether Claude Code's first-pass labels count (`not counted (agreement
z %)` below 80 %). **live p90** is the agent's own owner and triage p90 over the last 24 hours (the `speed` field of `GET /api/status`),
so a night-time effect on the live agent shows the next morning.

### Bootstrap (once, at deploy)

    zsh projects/management-agent/agent/eval/nightly.zsh --bootstrap --cases ~/.local/share/vmh000-xcpng/eval/cases-<date> --labels ~/.local/share/vmh000-xcpng/eval/labels-<date>.json

By hand, once, before the LaunchAgent is installed; never run by the job itself. It places the hand-extracted cases under
`cases/open` or `cases/sealed` by the sealing rule (seed cases are skipped: they stay open, in the repository; cases already placed
are skipped), merges their labels (a label already in `eval/labels.json` is kept) and writes the first epoch manifest at once,
dated the latest Monday (the first epoch does not wait for a Monday). It prints one line and writes no LOG.md line. It needs the
lock and stops on `eval/OFF` like the nightly.

### Dry run

`EVAL_DRYRUN=1` (exactly 1) makes no Keychain, docker or network call; it needs `EVAL_DIR` and `EVAL_LOG_FILE` (scratch paths: it
never falls back to the live folder) and takes the test's clock and stub commands (see the header of `nightly.zsh`). The test is
`agent/tests/eval-nightly-test.zsh`.

## Labels

The labels file is a JSON array, edited by hand, one object per case:

    { "id": "t-100", "verdict": "expected", "forbidden": ["every component"], "budget": 6, "reviewed": true, "note": "optional" }

- `verdict`: `expected` (the recorded answer was right and nothing was wrong), `fault` (something was wrong), or `unclear`.
- `forbidden`: phrases a good answer must never contain.
- `budget`: the most tool calls a run may spend on the case.
- `reviewed`: `false` until a person has read the case. The reference answers were wrong more than once, so an
  unreviewed label is reported separately and never gates a model change.

`defaultLabel` proposes a starting label: `expected` when the reference's SUMMARY line starts with "expected",
otherwise `fault`; the default forbidden phrases; budget `max(6, 2 x recorded calls)`; `reviewed: false`.

## Gate (set-model.sh)

    node projects/management-agent/agent/eval/gate.ts <results dir> <current model> <candidate model> <prompt version> [<epoch>]

Reads the runner's Summary v2 files (`<model key>__<prompt version>__e<epoch>.summary.json`; `modelFileKey` in `gate.ts` is
the file-name rule: every character outside `[A-Za-z0-9._-]` becomes `_`) and, for the sealed set, `sealed/<same name>`. Only
summaries for the current prompt version count, and for `<epoch>` when given (set-model.sh gives none: the newest summary of
each model is taken and the two must be of the same epoch). The newest is then checked: it must be a complete block, and the two
must both be blocks of exactly 5 runs, must not have left the sealed cases out when the epoch holds 10 or more reviewed ones (`sealedIncluded`, `sealedReviewed`), and must have the same epoch, `caseSet`, `labelSet`, scorer and settings; otherwise exit 4. Rule (RSI R0, Rulings D and Q): per case
the candidate's pass rate minus the current's; "not worse" = the seeded bootstrap interval's lower bound is above -0.05 on the
open set and, once it has 10 reviewed cases, on the sealed set (below that the line says "too few sealed cases" and the open set
decides alone); more floor hits than the current model refuses whatever the pass rate. Exit codes: 0 the candidate may replace the
current model (one line with the figures); 3 refused (one line); 4 no usable eval (`no eval for <model> at prompt <v>: run
agent/eval/run.sh first`, also for an incomplete block, no reviewed case, or a mismatch above); 2 wrong arguments.

**Running the candidate.** Run it over the same cases and labels as the nightly baseline, or the gate answers "rerun both":

    zsh projects/management-agent/agent/eval/run.sh --cases <eval>/cases/open --labels <eval>/labels.json --model <candidate> --runs 5 --sealed

(`<eval>` is `~/.local/share/vmh000-xcpng/eval`.) The gate cannot read Summary v1 files from before RSI R0, so `set-model.sh`
refuses until a complete 5-run block exists in the current epoch for BOTH the current model (the nightly makes it) and the
candidate.

`set-model.sh <model>` runs the gate after validating the new setting and before it loads or pins the model, so a
refused model leaves `model.conf` and the loaded model untouched. It loads the SITE_* values itself (for the prompt
version) and runs both node calls without the model proxy's admin token in their environment. The prompt version
comes from `node agent/eval/prompt-version.ts`; when that file is missing or fails, the result is "no eval available"
(refused). The results folder is `~/.local/share/vmh000-xcpng/eval/results`.

A context-only change (`set-model.sh <current model> <context>`) also goes through the gate: the current model is
compared with itself, so it needs a complete eval of that model at the current prompt version. This is deliberately
conservative (a context change changes behaviour too), but it does not prove the new context: the eval ran under the
context `model.conf` held at the time.

`SETMODEL_SKIP_EVAL=1` (exactly 1) is the owner's override: `set-model.sh` prints "eval gate skipped by
SETMODEL_SKIP_EVAL=1" and appends that line to `projects/xcpng-migration/LOG.md` through `log-append.py`. Needed
until the first eval results exist.

## Lesson trials and the experiments (RSI R1)

Design `docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md`. The incident memory's lessons (owner drafts and
confirmed entries) are tried against the past cases they would have been shown on, so a lesson that does not help is known
before, or after, the owner confirms it.

**A trial** (`trials.ts`, `trials-night.ts`, `run.ts --trial`): after the baseline, nightly step 6b builds the queue from copies of
the broker's `drafts.jsonl` and `entries.jsonl`. Each lesson is tried on at most 8 cases it matches (newest first, cases that
count as reviewed, never a case it came from), 5 runs WITH the lesson and 5 WITHOUT, on the LIVE model, cut at 07:20. A night's
verdict uses only that night's runs: `helps` / `hurts` when the open cases' paired bootstrap interval (seeded per lesson and night,
`seed.ts`) lies wholly above / below 0 with at least 2 open cases; `no clear effect` otherwise; `untested` with no case; `floor`
when on one case at least 2 of 5 "with" runs break a floor and no "without" run does. Sealed cases give a separate aggregate (at
least 3, else "too few") that never appears per case on any surface. A lesson with no draft or plans behind it is tried on every
matching case and marked `origin unknown` (it may include the incident it came from). A verdict is tied to the model, prompt
version, scorer version and epoch.

**Files:** `<eval>/trials/latest.json` (atomic, mode 600: verdicts, counts, effect and interval, floor kinds, the lesson's content
hash; no case text, no sealed case id, no alert text, no model output), `history.jsonl`, `queue-state.json` and `runs/<night>/`.
`latest.json` is the only file of the eval folder the broker reads (`broker/trials.ts`), and only after that night's done marker:
it shows TRIAL lines on the owner's draft cards, gives each entry its verdict word on `GET /v1/memory`, suspends an entry on strong
evidence (a floor, or hurts on its last two nights with at least 3 cases), files retract drafts on weak evidence and from the
historian (`historian.ts`: quiet 90 days, or ignored in 5 consecutive reports), and files E1's winners as drafts by `lab`. A file
older than 8 days reads `untested (stale)`; a bad shape or an unknown scorer version is refused (one LOG.md line).

**Reading it:**

    node projects/management-agent/agent/cli.ts eval trials

On the Mac, read only, through the broker's own validation (`broker/trials.ts readTrialsView`; the eval folder must be mode 700).
One header line (night, model, prompt, scorer, epoch), then one line per lesson id: the verdict, the open cases, the open effect
with its interval, the NUMBER of sealed cases (never a sealed verdict), floor kinds, variant evidence on its own words, and
`origin unknown`; then the sealed total, pending ids, historian proposals and the lab candidates gated. A night without its done
marker is not shown; older than 8 days every verdict reads `untested (stale)`. It reads latest.json only, not the memory, so it
cannot say "changed since tested": a draft edited after its trial still shows the old verdict here, where the owner's card and
the Memory tab say `untested (changed since tested)`.

**Surfaces.** The nightly LOG.md line gains "trials: N lessons (H helps, X hurts, U untested), S suspended". The console's Memory
tab shows each entry's verdict and night and the suspended entries in their own group; MCP `agent_memory` gives the verdict word
per entry (nothing else); the weekly digest has "Lesson trials" rows (verdict counts with the hurts and floor ids, origin unknown,
suspended now). These three read only `GET /v1/memory`: the agent's container never reads this folder.

**The experiments** (`experiments.json` in the eval folder; absent = the defaults; a bad file turns every one off):

| Key | Experiment | Where its result is |
|---|---|---|
| `e1` | Lessons written from failures (`lab.ts`; lab model chosen by `lab-select.ts`, pinned by the owner) | nightly line "lab: ..." each night; Mondays "Lab lessons: W written, F filed, C confirmed" |
| `e2` | Case variants, separate evidence (`variants.ts`, `variant-agreement.ts`) | the card's variants line; Mondays the agreement clause; switched off by itself below 50 % over 20 lessons |
| `e3` | The lab lane, measured (`"concurrent"` or `"serial"`; the owner sets `e3_start`) | "lab lane: ..." each night of its week, then "decision due" once |
| `e4` | Clef predicts the verdict, shadow only (`clef.ts predict`, `clef-brier.ts`) | Mondays "Clef verdict prediction: Brier B over N trials" |
| `e5` | Saturday leave-one-out, report only (`loo.ts`, `loo-arms.ts`; replaces the trial step) | Saturdays "Interacting lessons: ..." and `<eval>/loo/<night>.json` |

The experiments' weekly figures are in the nightly's LOG.md line on the Mac, NOT in the console digest (rulings T8a and T13a; the
spec asked for the digest, but the digest is built in the container, which cannot and must not read this folder). For the same
reason `src/digest-wire.ts` was NOT changed for E5, although the plan's Task 13 file list named it; it gained only the "Lesson
trials" rows (RSI R1 Task 14), built from `GET /v1/memory`.

**Frozen core.** Every R1 module that computes or gates a result is in `projects/management-agent/frozen-core.txt`: `trials`,
`trials-night`, `seed`, `experiments`, `historian`, `variants`, `variant-agreement`, `lab`, `lab-select`, `loo`, `loo-arms`,
`match-census`, `clef`, `clef-types`, `clef-brier` and `nightly-clients` (the broker side is under `broker/**`). The lab model's
prompt `agent/src/prompts/lab.ts` stays open.

**Trust note (accepted design limit, spec section 4):** anyone able to write this folder can make a lesson look good or bad on the
card, can make the broker file a retract draft, and can suspend a lesson. A suspension only withholds advice from triage and is
fully audited and reversible by the owner; a retract draft still needs the owner's Touch ID. The same person can already edit the
case set. The broker also reads the winning lab candidates' files `lab/<night>/c<n>.json` that latest.json names (checked strictly).

**Accepted limits (final review).**

- A TERM to the nightly between `trials-night.ts record` and the done marker (on a serial night the lab join sits in that window)
  leaves that night's `latest.json` without its done marker: the broker reads it as `waiting`, so the cards say "no trial results
  yet" until the next trial night writes a new `latest.json` and its marker. The night's history lines are already written and
  count on later nights as usual. Accepted (ruling F9): the cards are a night late, nothing is lost.
- On a serial night with E1 on (and a usable lab pin) the trial step starts no new trial at or after 06:30, so the lab child gets
  its slot before the 07:15 last start (ruling F1). The lessons not reached wait (pending). A lab child stopped or cut at 07:20
  writes what it finished and `done.json` with `status: "stopped"`; those candidates are trialled the next night like any others.
- E5's measure: removing a lesson that was shown under the 5-entry cap lets a sixth one in, so a removal arm can show a lesson
  the full arm did not. Report only; never acts.
- A trial-rule version (`trialRule`, a hash of `trials.ts` and `seed.ts`) is on latest.json and every history line from the final
  review on. History lines without it, or with another, count for no rule: after the deploy the two-night harm rule starts again.
- The runner's per-run lines (baseline and trials) stay in the night's scratch folder (removed at the end); the job log gets the
  plan, the block summary, each trial's plan and verdict, and a count of the lines withheld. No line names or describes a sealed
  case.
