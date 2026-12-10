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
conversation (and of each conversation named with `--conv`). It prints one line:
`cases N, skipped compacted M, skipped unfinished K`.

- Compacted: the investigation's raw entries were replaced by a summary, so its tool results are gone. Skipped, counted.
- Unfinished: queued, placed or unanswered. Skipped, counted.
- Each tool result is cut to 20,000 characters.

A case holds the prompt, the tool calls with the results the agent saw, and the recorded final answer (the reference).

## Run

    zsh projects/management-agent/agent/eval/run.sh --cases <dir> --labels <file> --model <id> [--out <dir>] [--only id,id] [--resume] [--max N]

`run.sh` loads this site's SITE_* values and the two tokens (`AGENT_LLM_TOKEN`, `AGENT_API_TOKEN`) from the Keychain
into the runner's environment only, refuses when `~/.local/share/vmh000-xcpng/eval` is not mode 700, and writes to
`~/.local/share/vmh000-xcpng/eval/results` unless `--out` says otherwise.

- Each case runs in a fresh in-memory agent (the agent's own instructions, 12 turns at most, the shared triage prompt)
  against the model behind the token proxy. Only the read tools are offered (sandbox_list included). A call to a
  tool that is not offered counts as a call and as unmatched. Replay answers each call with the first
  unused recording of the same tool with equal arguments, otherwise with the fixed text "no recorded result for this
  call (replay)", counted as unmatched. It never reaches the broker, XO, the host or a guest.
- Before each case the runner asks the agent whether a submission is queued or placed anywhere (`busy` in
  `GET /api/status`) and waits in 30-second steps while it is, for two hours at most (then exit 5). An agent that
  cannot answer, or answers without `busy`, stops the run.
- One line per case in `<model>__<prompt version>.jsonl` as soon as it ends (the model id with every character
  outside letters, digits, `.`, `_` and `-` replaced by `_`). `--resume` skips cases already in that file; without
  it the file starts afresh. A case with no answer within 8 minutes, or none within 12 turns, scores as a fail.
  A model error (proxy refusing the token, model unreachable) writes no line: rerun with `--resume`.
- At the end, if every case of the run was scored, `<model>__<prompt version>.summary.json` sums up the results of
  this model and prompt version for the cases in the folder: `total` is the number of cases in the folder, and
  `complete` is true only when every one of them has a result. A run with `--only` or `--max` that leaves cases
  unscored writes `complete: false`; the gate refuses any summary that is not complete. The prompt version (`node eval/prompt-version.ts`, needs SITE_*) is 12 hex digits over the agent's
  instructions and the triage prompt: changing either starts a new results file.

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
