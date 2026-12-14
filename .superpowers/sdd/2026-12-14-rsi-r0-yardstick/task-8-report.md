# Task 8 report: clef in shadow

Status: DONE. New: agent/eval/clef.ts (clefClient), agent/tests/eval-clef-test.ts (23 checks, fake fetch only); AGENTS.md row added.
Unchanged on purpose: intake.ts (Task 7 already batches Q1/Q2 in 12s, records meta.clef/hostile_text, seals before clef fields, orders the queue by Ruling K, unloads in finally) and logsweep.ts (its clefAsk is bound to Group, runBackground and an all-or-nothing batch; exporting a helper would change the sweep).
Behaviour: isBusy checked before every call (throw = busy; busy = no request, all null); <=12 questions/call; state cut to 24,000 chars per call; usage missing or >=14,000 -> all null for that call; bad choice/probability -> null for that item only; unload = keep_alive 0 to /api/chat, only if a call was attempted since the last unload, still sent when busy; probe asks 8/12/32/64, returns largest fully answered, inputTokens = the 14,000 limit constant.
Tests run: eval-clef, intake, packet, review, extract, gate, memory, replay, results, score, seed, stats, world, tools all pass; pre-commit selftest ok.
Concerns: injection/verdict wording (criteria text) is untested against the real model; probe's inputTokens is the enforced limit, not a measurement; the real nightly caller must pass the LLM proxy token and isBusy (not wired in this task).
