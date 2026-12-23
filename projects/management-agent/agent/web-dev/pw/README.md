# The console's browser checks on Playwright Test

This folder holds the console's browser checks (the port of `ui-test.mjs`, `scene3d-test.mjs`, `richtext-page-test.mjs` and
`chartblock-page-test.mjs`) as Playwright Test specs, run in parallel. Every check keeps the exact name the old runners printed,
and a parity gate proves that nothing was dropped, renamed or invented. `PORTING.md` holds the porting rules, the framework and
the measurements; `RESULTS.md` holds the trial that chose Playwright. Dev only: nothing here touches the host, the agent or the
broker.

## Running

```sh
cd projects/management-agent/agent/web-dev/pw
npm ci                                          # once per checkout: @playwright/test 1.66.1, pinned (never through agent/node_modules)
npx playwright test                             # everything: the ui and 3d projects, 3d on the single-file build
PW_3D_BUILD=folder npx playwright test --project=3d    # the 3d project on the --folder build (AGENTS.md runs 3D on both builds)
npx playwright test --project=ui                # one project
npx playwright test specs/ui/p3-t20.spec.mjs    # one spec file (or a prefix: specs/ui/p2-)
npx playwright test -g "budget: 60 guests"      # tests whose TITLE matches (a title is the old section's name)
npx playwright test --grep "D5 \(A11Y-5\)"      # the same, as a regular expression
PW_REPORT=list npx playwright test …            # add Playwright's list output (per-test durations) to the PASS/FAIL lines
```

- Both projects drive the installed Google Chrome; no browser download is needed.
- Output: one `PASS <name>` / `FAIL <name> · <detail>` line per check, as the old runners printed, then one summary line:
  `checks: N passed, M failed · tests: … passed, … failed (K as expected: test.fail) · passed|failed in S s`. The exit code is
  Playwright's (0 when every test went as expected). `grep '^FAIL'` and `grep -F '<exact check name>'` work as before.
- **Finding one original check.** `-g`/`--grep` match test titles, not check names. To find the test that holds a check, search
  the specs for its exact name (`grep -rlF '<name>' specs/`) and run that file, or that test's title with `-g`.
- Each worker serves its own `serve-dev.mjs` on a free loopback port; nothing binds a fixed port, so runs in several worktrees can
  go side by side.

## Workers

The default is **12** (`playwright.config.mjs`, since integration 1); `--workers=N` or `PW_WORKERS=N` overrides it. Measured on the whole port (PORTING.md
"Stage 3", six runs one after another, other agents running Chrome throughout, load 6-30):

| Workers | Both projects, single-file build | 3d on the folder build | Unexpected failures |
|---|---|---|---|
| 8 | 509 s, 509 s | 155 s, 155 s | none |
| 12 | 380 s, 380 s | 141 s, 142 s | none |
| 15 | 323 s, 320 s | 141 s, 141 s | none |

At the phase 3 head (catch-up 1 included, run from the export described below) both projects took 405 s at 12 workers and
340 s at 15, and the folder build 149 s and 145 s, with only the four `test.fail` checks failing. No check failed at any count, and the timing-sensitive checks kept the same margins at 8, 12 and 15 workers: the 60-VM frame
work 4.0-5.1 ms against 16 ms; the idle budget 25 a minute against 30; richtext's worst reading under its 50 ms limits 37.2-38.3
ms, and under its 150 ms limits 96.3-103.4 ms (the 150 ms reading rises a little with workers, 97 to 103 ms; the 50 ms one does
not). A run cannot go below its longest test ("budget: Environment, band shown", 3.4
minutes of real 60 s windows). About 0.9 GB of memory per worker.

**12 workers is the default** (set in integration 1). Accuracy was the same at 8,
12 and 15, and 12 is 25 % faster than 8. 15 saved only another 60 s, at 25 % more memory and more load on a machine other
agents share; the richtext 150 ms readings were highest there. On the phase
3 head the Layers budget check reads 29 requests in a minute against its limit of 30; see "Known failures and tight checks".

## One shared page

Every spec starts each test on a fresh page, except `specs/3d/shared-page.spec.mjs`. It drives one page through a long session with no
reload: a lane, connections, Layers with a comparison, the list, a filter set in Fleet, the dock, site data taken away, failed fleet and
inventory reads, and ten returns to the scene from the other views. It is there to catch what one feature leaves behind for the next.
After each step the whole page is compared with the step before, except for the fields that step names. A new feature that adds a
lasting state (a mode, a panel, a stored choice) belongs in its `SNAP` and gets a step. It runs twice, with site data working and with
site data blocked from the start, and takes about 3.7 minutes.

## The parity gate

```sh
node tools/parity.mjs                                    # the whole port against tools/baseline.json: must end "parity: OK"
node tools/parity.mjs --range ui-test.mjs:3832-6202 --pw 'ui/p3-'   # one slice: P3, in the HEAD's line numbers (3d14cd2); spec paths relative to specs/
node tools/parity-selftest.mjs                           # the gate's own proof (no browser)
```

- `tools/baseline.json` lists every check line a full old run printed: the exact name and its old file and line, 1,096 entries at
  the phase 3 head 3d14cd2 (ui-test 873, richtext page 35, chartblock page 22, scene3d 166). The tool compares those names, as a
  multiset, with the names the specs declare (`playwright test --list`). It reports MISSING, SHORT, OVER, EXTRA, OUTSIDE and
  PORT-ONLY differences, and the exit code is their count. Its summary line reads `parity: whole port N of N ported, 0 missing,
  …`.
- `tools/baseline-base-142db0a.json` is the stage 1 baseline (1,082 entries), kept for the record.
- The framework's per-test check `mock-up: no exceptions or console errors` is declared by every mock-up test. It counts once
  towards the total and is never OUTSIDE a slice.
- **Port-only checks** are checks the port adds beside a kept original, such as a strengthened one. They are listed in
  `tools/port-only.json` (name, spec, count, why). They are never EXTRA, and in a whole-port check each must be declared exactly
  `count` times.
- `--range` selects by the OLD line as the baseline records it. The current baseline is at 3d14cd2, so ranges use that commit's
  line numbers; PORTING.md's package tables use the base 142db0a's. Between the two, ui-test lines after 1995 move down by 76
  (P3 is 3756-6126 at base, 3832-6202 at the head) and scene3d-test lines after 908 move too. With a base range against the
  current baseline the tool reports MISSING and OUTSIDE that are not real.

### When a builder adds or changes old checks

The old suites stay the gate until the port is merged, so a check added to `ui-test.mjs` or `scene3d-test.mjs` must be added here
too, under its exact name.

1. Port the new or changed checks into a new spec file for that catch-up: `specs/ui/c<N>-<topic>.spec.mjs` or
   `specs/3d/c<N>-<topic>.spec.mjs`. Each test reaches its check's precondition itself. A check that sits inside a chain another
   spec already ports gets its own test, which repeats the chain's steps without their checks, so no name is declared twice.
2. Get full old-run logs at that head, one suite at a time. A builder's end-of-task logs are fine if they ran at the same commit:
   build the mock-up from that commit and `cmp` it with the one the logs ran on.
3. Export the head's console code without a worktree, and regenerate the baseline from the head's old suites:

   ```sh
   git archive <hash> projects/management-agent/agent/web projects/management-agent/agent/web-dev projects/management-agent/agent/src | tar -x -C <scratch>
   node tools/parity.mjs --write-baseline --old <scratch>/projects/management-agent/agent/web-dev --head <hash> \
     --log ui=<ui-test log> --log ui:richtext-page-test.mjs=<log> --log ui:chartblock-page-test.mjs=<log> --log 3d=<scene3d log>
   ```

   The tool refuses a log line that matches no check site, and names any site no log printed.
4. `node tools/parity.mjs` must print `N of N ported, 0 missing, 0 extra` and `parity: OK`.
5. Run the specs against the head's console. Put a REAL copy of this folder inside the export's `web-dev/` (rsync without
   `node_modules`, then symlink `node_modules` back to this one) and run Playwright there. Every spec reaches `agent/web`,
   `serve-dev.mjs` and `src/ui.ts` through paths relative to its own file. A symlinked folder would resolve to this checkout and
   test the wrong code; `PW_MOCK` alone would leave the served and page tests on this checkout's code.

**Every new check gets a declared, original-style name.** That is the exact string an old runner prints after `PASS `, or, for a
port-only check, a sentence in the same style that says what is asserted. Declare it with `checks(...)` or `mockChecks(...)`. A
port-only check also gets a line in `tools/port-only.json`. An undeclared check fails its test, and a declared check that never
runs prints `FAIL <name> · not reached`.

## Catch-up 1 (phase 3 head 3d14cd2)

- `specs/ui/c1-layers.spec.mjs` (removed by catch-up 2, replaced by `c2-layers.spec.mjs`): "budget: Layers open on Environment", 9 checks (Task 6).
- `specs/3d/c1-p3t5-fix1.spec.mjs`: Task 5 fix round 1, 5 checks (M3; M5/M2/M1; M4; I1 for webgl-failed and for loading).
- **They need the phase 3 console.** All 14 checks pass on an export of 3d14cd2 (20 lines, with each test's mock-up problems
  check). On this branch's own `agent/web` (the port's base dfd9347) all 14 fail, because the Layers controller and the fix round are missing. That is expected until this branch meets
  `feat/atlas-p3`. They are deliberately neither skipped nor marked `test.fail`.

## Catch-up 2 (integration 1, integ/p3-1)

The phase 3 head with Task 6's fix rounds, Task 7 and its fix rounds, and master's D5 focus fix (old checks added or changed after
3d14cd2):

- `specs/ui/c2-layers.spec.mjs` REPLACES `c1-layers.spec.mjs`: "budget: Layers open on Environment" as it now stands (13 checks:
  ruling T6-B's sliding 60 s window over 180 s, the coalesced pair-change reads, the 12 s held reverse-order reply, Task 6's M1, M2
  and M4) and "layers: pending before mount and while hidden" (2 checks, Task 6 fix round 2).
- `specs/ui/c2-d5-held.spec.mjs`: "final review D5 (A11Y-5), held stream" (10 checks, the Minor 1 loop's two variants included).
- `specs/3d/c2-p3t7.spec.mjs`: scene3d-test.mjs's Task 7 block, Layers and Compare (54 checks: the main chain as one test, 52 with
  the narrow loop's 15 variants; the WebGL-failure table; the T6-B budget with a pick burst, 180 s).
- `specs/ui/p3-d5f.spec.mjs` is no longer `test.fail`: the console's D5 fix is in, so it must pass.
- Not ported, by design: `scene3d-p3-units-test.mjs` and the other pure Node suites (`units-test.mjs` runs them); the port covers
  the browser suites only.
- Generated verbatim from the old sections (the generators' substitutions are listed in each spec's header); every wait is the
  old runner's.

## Known failures and tight checks

- **chartblock, 3 checks, `test.fail`** (`specs/ui/p2-chartblock.spec.mjs`): "chart: drawn inside the console's own frame …", "chart:
  the axis is in UTC …", "chart: the legend names the VM …". They fail at the base in the old runner too: the block is drawn empty,
  probably because the fixture's absolute window (2026-12-14) now lies outside the mock store's 4 days. When the cause is fixed the
  test passes, `test.fail` turns that into a failure, and `test.fail` must be removed.
- **D5-F, 1 port-only check** (`specs/ui/p3-d5f.spec.mjs`): no longer a known failure. It was `test.fail` while the console dropped
  the focus to the body after an accepted Retry (ruling D5-F); the D5 focus fix (master 2027a76, 8ccaa29) is in since integration 1,
  and ui-test.mjs's own held-stream section (`c2-d5-held.spec.mjs`) now checks the same hand-off.
- **Tight: the Layers budget** (`c2-layers`): at the phase 3 head the second minute read 29 requests against a limit of 30 in all
  three runs (alone at 8 workers, and in full runs at 12 and 15), so the margin is the console's own and not the load's (the
  builder's ruling T6-B: the base console already reaches 30 in some windows). If it fails, rerun it alone before blaming load,
  and never raise the limit.
