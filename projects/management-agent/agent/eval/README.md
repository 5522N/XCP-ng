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
