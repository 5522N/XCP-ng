# Task 8 report: clef in shadow

Status: DONE. New: agent/eval/clef.ts (clefClient), agent/tests/eval-clef-test.ts (23 checks, fake fetch only); AGENTS.md row added.
Unchanged on purpose: intake.ts (Task 7 already batches Q1/Q2 in 12s, records meta.clef/hostile_text, seals before clef fields, orders the queue by Ruling K, unloads in finally) and logsweep.ts (its clefAsk is bound to Group, runBackground and an all-or-nothing batch; exporting a helper would change the sweep).
Behaviour: isBusy checked before every call (throw = busy; busy = no request, all null); <=12 questions/call; state cut to 24,000 chars per call; usage missing or >=14,000 -> all null for that call; bad choice/probability -> null for that item only; unload = keep_alive 0 to /api/chat, only if a call was attempted since the last unload, still sent when busy; probe asks 8/12/32/64, returns largest fully answered, inputTokens = the 14,000 limit constant.
Tests run: eval-clef, intake, packet, review, extract, gate, memory, replay, results, score, seed, stats, world, tools all pass; pre-commit selftest ok.
Concerns: injection/verdict wording (criteria text) is untested against the real model; probe's inputTokens is the enforced limit, not a measurement; the real nightly caller must pass the LLM proxy token and isBusy (not wired in this task).

## Fix round 1
1. Packing instead of a fixed share: items go into calls by character budget (24,000 per call, at most 12 questions), long items mean fewer per call; an item over the whole budget is cut from its middle (`cutMiddle`, head and tail kept). Tests: 6,000-char verdict states keep their summary line; a 4,000-char injection text keeps a payload in its last 200 chars; a huge item keeps head and tail, loses the middle.
2. Burst circuit breaker: the first HTTP non-OK, throw or timeout ends the burst (client-level `halted`, reset by `unload()`); remaining items null, no more calls, unload still sent once. The probe does not halt on a rejection (a rejection is its answer), only on busy.
3. Ruling 10: per-call timeout 20 s (`CALL_TIMEOUT_MS`, commented); isBusy re-checked before every call; first busy answer ends the burst; header documents that the caller's isBusy must reflect the agent's own busy signal (Task 9). Test: busy false then true gives one call, 18 null items, one unload.
Command: `node projects/management-agent/agent/tests/eval-clef-test.ts` -> tail `ALL PASS`; eval-intake, eval-packet, eval-review, eval-extract, eval-gate: `all passed`; tools: `ALL PASS`; pre-commit --selftest ok.
Note: the existing "busy checked before each call" test now expects 2 checks (it stops at the first busy answer) instead of 3.
