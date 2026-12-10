# Behaviour regression harness (Wave 1.4)

Replays recorded investigations against a candidate model and scores the answers, so a model change is judged
on the agent's own past work. This folder holds code only. Cases, labels and results hold site data and live
under `~/.local/share/vmh000-xcpng/eval/` (folder mode 700, files mode 600), never in the repository.

## Extract

Copy the agent's store first (never point the tool at the live file), then:

    node projects/management-agent/agent/eval/extract.ts <store copy> <out dir> [--conv <name>]...

It opens the copy read-only and writes one `t-<submission id>.json` per finished submission of the `triage`
conversation (and of each conversation named with `--conv`). It prints one line:
`cases N, skipped compacted M, skipped unfinished K`.

- Compacted: the investigation's raw entries were replaced by a summary, so its tool results are gone. Skipped, counted.
- Unfinished: queued, placed or unanswered. Skipped, counted.
- Each tool result is cut to 20,000 characters.

A case holds the prompt, the tool calls with the results the agent saw, and the recorded final answer (the reference).

## Run

The scoring, replay and gate steps (`eval-score`, `eval-replay`, `eval-gate`) are added by later tasks of the
plan; this README gains their usage as they land. Replay answers every tool call from the case or with the fixed
text "no recorded result for this call (replay)"; it never reaches the broker, XO, the host or a guest.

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

    node projects/management-agent/agent/eval/gate.ts <results dir> <current model> <candidate model> <prompt version>

Reads the runner's `<model key>__<prompt version>.summary.json` files (`modelFileKey` in `gate.ts` is the file-name
rule: every character outside `[A-Za-z0-9._-]` becomes `_`). Only REVIEWED cases count, and only summaries for the
current prompt version. Exit codes: 0 the candidate may replace the current model (its reviewed pass ratio is not
lower and its ungrounded total is not higher); 3 refused (one line, for example
`candidate scores 31/40, current 35/40: refused`); 4 no usable eval (`no eval for <model> at prompt <v>: run
agent/eval/run.sh first`, also when a summary has no reviewed case); 2 wrong arguments.

`set-model.sh <model>` runs the gate after validating the new setting and before it loads or pins the model, so a
refused model leaves `model.conf` and the loaded model untouched. The prompt version comes from
`node agent/eval/prompt-version.ts`; when that file is missing or fails, the result is "no eval available" (refused).
The results folder is `~/.local/share/vmh000-xcpng/eval/results`.

`SETMODEL_SKIP_EVAL=1` (exactly 1) is the owner's override: `set-model.sh` prints "eval gate skipped by
SETMODEL_SKIP_EVAL=1" and appends that line to `projects/xcpng-migration/LOG.md` through `log-append.py`. Needed
until the first eval results exist.
