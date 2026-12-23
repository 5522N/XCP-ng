# Porting the console's browser checks to Playwright Test

> **History.** The port is finished: `ui-test.mjs` and `scene3d-test.mjs` were deleted at the end of Atlas phase 3, so nothing below that
> says to run them, or to regenerate the baseline from them (`--write-baseline`, `--log`, `--static`), can be done any more. The rules and
> "The framework" still hold for new specs; `README.md` says how to run and add checks today.

The CDP runners `ui-test.mjs` (7,105 lines) and `scene3d-test.mjs` (1,176 lines), and the two small page tests
`richtext-page-test.mjs` and `chartblock-page-test.mjs`, move to Playwright Test in this folder, in four work packages that
can run in parallel. Stage 1 (this commit series) built the framework, the parity tool and the shared helpers, and ported
the trial's 61 checks (`specs/ui/t0-*`, `specs/3d/t0-*`).

The old suites stay in place and stay the gate until the port is merged. Test code only: never change `agent/web/`,
`agent/src/` or the broker.

## The rules

1. **Parity is the gate.** Every original check keeps its EXACT name (the string after `PASS ` in the old output, `${…}`
   parts expanded to what the old run printed) and its meaning: the same condition expression, the same strings passed to
   `page.evaluate`. Nothing is dropped, merged, renamed or weakened. A check you believe is wrong is ported as it is and
   reported to the lead, never "fixed" on the way.
2. **A fresh page per test.** Each test sets up only the precondition its checks need (a load with the right hash, a tick,
   an open inspector, a stored draft) and never relies on another test. `test.describe.serial` only for a real long chain
   whose later steps need the earlier steps' state AND whose setup cannot be reached directly; say why in a comment.
3. **One test per old section.** A `t3section("name", …)` becomes `test("name", …)`; an older block becomes one test per
   chain of dependent checks. Inside a test, each original check is one `check()` or `checkPoll()` call.
4. **Settling waits become polls**: a fixed `wait(N)` before a check whose state arrives by itself becomes
   `checkPoll(name, fn, want)` (or an unnamed `expect.poll` for a step that is not a check). **Waits that measure time stay**
   (true idle, a throttle, "nothing happens for N s", a negative check such as "POSTs nothing"), each with a comment saying
   what it measures. Waits inside the shared helpers stay as they are.
5. **"Keeps" and "stays" checks: settle first, then assert once** with `check()`. A poll can pass before a late repaint
   undoes the state. Wait for the event that would undo it (or the old runner's measured wait), then read once.
6. **Long mock timers stay.** The 17.5 s, 14 s and 60 s waits on the mock's real timers are kept; parallel workers hide them,
   they do not remove them. Clock checks keep `window.__mock.shiftClock`; do not swap in `page.clock`.
7. **Problems.** On the mock-up, declare with `mockChecks(...)`: every test then also carries
   `mock-up: no exceptions or console errors` (the old runner checked it once for the whole part; the port checks it per
   test). A test that provokes an error on purpose calls `problems.expected()` and asserts on `problems` itself, as the
   old code did with `problems.length` before and after.
8. **No site values**: fixtures only, as today. Documents hold no IPv4 address; write "loopback".

## The framework

| File | What |
|---|---|
| `playwright.config.mjs` | projects `ui` (`specs/ui/`) and `3d` (`specs/3d/`), both on the installed Chrome with the old runners' flags; 8 workers (`PW_WORKERS` or `--workers`); a fresh run folder per run |
| `global-setup.mjs` | builds the single-file mock-up (`PW_MOCK`) and, for `PW_3D_BUILD=folder`, the `--folder` build (`PW_MOCK_DIR`) |
| `lib/fixtures.mjs` | `test`, `expect`, `checks`, `mockChecks`; fixtures `check`, `checkPoll`, `con`, `problems`, `served` (below) |
| `lib/con.mjs` | the old helpers over one page: `ev`, `go(hash, { query, quietMs, ready })`, `goUrl(url)`, `key`, `insertText`, `wait`, `rowNames`, `inspTitle`, `dockMode`, `dockShown`, `paneShown`, `clearComposer`, `ctxChips`, plus `con.dialogs`, `con.netLog`, `con.problems` |
| `lib/ui-helpers.mjs` | `uiHelpers(con, { context })`: the top-level helper families of ui-test.mjs that several packages use (dockW, t3, t5, t9, t11, t16, t20, t22, t23, t24, t25) |
| `lib/s3.mjs` | the 3D project's `test` with the `s3` fixture: `go(hash, settleMs, { frame })`, `stats`, `statsOnce`, `sceneFlows`, `cardTitle`, `blockAt`, `shot`, `key(k, mods)`, `click(x, y)`, `base` |
| `lib/check-reporter.mjs` | one `PASS <name>` / `FAIL <name> · <detail>` line per check, as before; `FAIL [test] …` for an error outside a check; a summary line |
| `tools/parity.mjs` | the gate (below) |
| `specs/ui/t0-*.spec.mjs`, `specs/3d/t0-*.spec.mjs` | the trial's 61 checks, and the framework's self-test (`pw self-test:` names) |

### Writing a test

```js
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";

test("Task 20: two guests of one name are two chips …", mockChecks(
	"Task 20: ticking each web-01 separately and asking gives two chips, …",
	"Task 20: the outgoing request's text names both guests by uuid: …"), async ({ con, context, check, checkPoll }) => {
	const h = uiHelpers(con, { context });
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops&dup=web-01");   // the old go(`file://${MOCK}#…`, 2500)
	…
	check("Task 20: ticking each web-01 separately …", sep.length === 2 && …, JSON.stringify({ sep, u0, u1 }));
});
```

- `checks(...)`/`mockChecks(...)` declare the names; the declared names must equal, as a multiset, the names that ran. A
  check in a loop of three is declared three times (with its expanded names). A declared check that does not run prints
  `FAIL <name> · not reached`; a check that runs undeclared fails the test.
- `check(name, ok, detail)` never throws; `checkPoll(name, fn, want, { timeout = 8000, intervals, detail })` polls until
  `fn()` equals `want` (deep for objects) or `want(value)` is true; `detail` may be a function of the last value.
- `go()` waits for the READY rule (every scheduler job ran once, the fleet table quiet for 300 ms) in place of the runner's
  fixed 1800-2500 ms. A section that needs a longer quiet (the E2 refresh block) passes `quietMs`.
- Old CDP calls: `Emulation.setDeviceMetricsOverride` → `page.setViewportSize`; `Emulation.setEmulatedMedia` →
  `page.emulateMedia`; `Input.insertText` → `con.insertText`; `Input.dispatchMouseEvent` → `page.mouse`; `keyMod(k, m)` →
  `h.keyMod`; `Page.bringToFront` → `page.bringToFront()`; anything else → `await page.context().newCDPSession(page)`.
- A second tab: `const b = await h.t25tab()` (a page of the same context: same storage as one Chrome profile). Its
  exceptions and console errors land in `problems` labelled `tab B`.
- **Ruling (stage 1): under Playwright every page reads `document.visibilityState === "visible"`, the one in front or not**
  (measured: A and B both visible, both schedulers running, after `t25front` either way). The old runner's background tab
  was probably hidden and throttled; `t25front` existed to give a tab full-rate timers (the 300 ms draft save), and no check
  in lines 5849-6924 asserts a hidden background tab. So `t25front` stays (it also gives the tab focus), and nothing more is
  needed. A check that needs a HIDDEN page (the mock seams that dispatch `visibilitychange` do this themselves) emulates it
  explicitly and says so.
- The served console (part 2 of each suite): the `served` fixture starts `serve-dev.mjs` once per WORKER on a free loopback
  port (`served.url("/")`). mock-api.js keeps state (sends, transcripts, archive, explanations), so it is never shared
  between workers; within one worker the state carries from test to test, exactly as it did through the old part 2. Put a
  served chain in one file with `test.describe.configure({ mode: "serial" })` when its checks depend on that state.
- 3D: `import { test, mockChecks } from "../../lib/s3.mjs"`. `s3.go()` waits for the first frame instead of the runner's
  3.5-5 s; add `settleMs` only where time must pass (particles that must have moved, a simulation event at 40 s).
  `PW_3D_BUILD=folder` runs the same specs on the `--folder` build (AGENTS.md runs scene3d-test on both builds).

### Running

```sh
cd projects/management-agent/agent/web-dev/pw
npm ci                                    # once per worktree: @playwright/test 1.66.1, pinned
npx playwright test                       # all, 8 workers
npx playwright test specs/ui/p2-          # one package's specs
npx playwright test -g "Task 20"          # by title
PW_3D_BUILD=folder npx playwright test --project=3d
PW_REPORT=list npx playwright test …      # Playwright's list output too
```

Both projects drive the installed Google Chrome: no browser download is needed. Never install through `agent/node_modules`
(in a worktree it is a symlink into the live folder).

### The parity tool

```sh
node tools/parity.mjs                                                      # the whole port against tools/baseline.json
node tools/parity.mjs --range ui-test.mjs:3832-6202 --pw 'ui/p3-'          # package 3's slice, in the CURRENT baseline's lines (3d14cd2)
node tools/parity-selftest.mjs                                             # the gate's own proof (no browser)
```

`tools/baseline.json` holds, for every PASS/FAIL line of a full old run (1,082 lines), the EXACT printed name and the old
site (file and line) it came from. The tool compares those names, as a multiset, with every test's declared checks
(`playwright test --list --reporter=json`): a loop's variants count one by one ("memory (dark): …" and "memory (light): …"),
and a name printed twice must be declared twice. It prints `MISSING`, `SHORT` (declared fewer times than printed), `OVER`
(more), `EXTRA` (a name the old run never printed) and `OUTSIDE` (a check of another range in this slice's specs); exit code
= the number of differences. `--range` selects by the OLD line, so a package checks exactly its own slice. Three
failure-only sites (a `t3section` that aborted, a page that never polled, the add-on load's catch) are never expected.
`--pw` is a regular expression over each spec's path RELATIVE TO `specs/` as Playwright lists it (`ui/p3-t20.spec.mjs`,
`3d/p4-start.spec.mjs`): write `ui/p3-`, never `specs/ui/p3-`, which matches nothing and reports every check MISSING. A slice
whose checks were partly ported in the trial needs the trial's specs too (`--pw ui/p1- --pw ui/t0-`). The framework's per-test
check `mock-up: no exceptions or console errors` is never OUTSIDE (every mock-up test declares it) and counts once in the
whole-port total. `tools/parity-selftest.mjs` shows the gate failing on a dropped loop variant, a renamed check, missing page tests and a
check ported into the wrong package, and passing an exact port.

**Since stage 3 the baseline is at the phase 3 head 3d14cd2** (1,096 entries; README.md "The parity gate"), and `--range` takes
that commit's line numbers. The rest of this section, the "Baseline" section and the package tables below are in the BASE
numbering (142db0a), valid with `tools/baseline-base-142db0a.json`. (Stage 1's text follows.) **The baseline was pinned** to the
old suites as last changed at 142db0a (this branch's base is dfd9347). Phase 3 builders
are still adding checks to `scene3d-test.mjs` (and may to `ui-test.mjs`): after a rebase that changes the old suites, rerun
them (copies with their fixed ports moved), regenerate with `node tools/parity.mjs --write-baseline --log ui=<ui log>
--log ui:richtext-page-test.mjs=<log> --log ui:chartblock-page-test.mjs=<log> --log 3d=<3d log>`, and re-derive the
package ranges below (the line numbers move). `--static` still compares against the sources alone (one count per site).

## Baseline (stage 1, 2026-12-20)

- A full old run at this branch's base (the runners copied with their fixed ports moved, nothing else changed):
  `ui-test.mjs` printed **864** checks (806 sites; loops add 58), ALL PASS, in 59 min; `scene3d-test.mjs` **161** (159
  sites), ALL PASS, in 11 min; `richtext-page-test.mjs` 35 (33 sites), all pass; `chartblock-page-test.mjs` 22, **3 FAIL
  at the base, twice in a row** (a pre-existing failure, not the port's: the chart stays "empty", its axis tick is blank,
  the legend check fails; the harness runs the browser in a non-UTC zone). Other agents' Chrome was running throughout.
- Every printed line matched a site of its own suite; every site printed at least once. That is `tools/baseline.json`.
- So the port's target is **1,082 checks** (864 + 161 + 35 + 22). Done in stage 1: 61 (49 ui, 12 3D), plus the mock-up
  problems check per test.
- Speed of the ported sample repeated six times (108 tests, 474 check lines), interleaved 8, 12, 15, 8, 12, 15 workers:
  45.8 / 38.7 / 36.6 s, then 46.3 / 39.9 / 37.0 s; 474 of 474 checks passed in every run. The 60-VM frame work stayed
  3.5-4.4 ms at 8 workers, 3.6-5.0 ms at 12 and 3.8-4.7 ms at 15 (limit 16 ms). So 12 workers is about 15 % faster than
  8 and 15 about 20 %, with no loss seen; other agents' load rose from 2 to 30 during the runs. Each Chrome worker takes
  about 0.9 GB. Recommendation: keep 8 as the default (the owner's), use `--workers=12` for whole-port runs; measure again
  on the full port.
- **UI flags, GPU on vs software rendering** (the owner's question; `PW_UI_GPU=1` launches the ui project with no rendering
  flags). The ui trial specs x6 (84 tests, 378 checks) at 8 workers, interleaved: software 26.6 s and 24.6 s, GPU 25.3 s and
  27.8 s (load averages 20-26 throughout, other agents running); every check passed in all four runs. Screenshots of five
  views (fleet dark and Atlas, host, network, watch light), each mode twice: within a mode 59-169 px differ, all in the clock
  and time texts; across the modes 586-1,954 px differ, spread over the whole page (text and edge rasterisation). So the GPU
  launch is not faster and does not render identically: **the ui project keeps `--disable-gpu --enable-unsafe-swiftshader`**
  (the old runner's flags). The 3d project stays on installed Chrome as decided.

## Stage 3: the whole port, measured (2026-12-20/21)

The four packages merged (P1 87d42aa, P2 2965ec5, P3 1b2bdfb, P4 fb851da; their spec files were disjoint). Whole-port parity at
base 142db0a: **1,082 of 1,082 ported, 0 missing, 0 extra**. Six full runs, one after another: phase A = both projects (ui and 3d
on the single-file build), phase B = the 3d project on the `--folder` build (`PW_3D_BUILD=folder`). A run prints 1,363 check lines
in phase A (1,360 pass and the 3 chartblock checks under `test.fail`) and 185 in phase B, every one passing as expected in all
twelve phases. Load is the 1-minute `uptime` average at start and end (other agents ran Chrome throughout).

| Run | Workers | Phase A (ui + 3d single) | Load A | Phase B (3d folder) | Load B | Tests A / B |
|---|---|---|---|---|---|---|
| r1 | 8 | 509 s | 8.0 → 9.0 | 155 s | 9.0 → 7.4 | 291 + 1 expected / 26 |
| r2 | 8 | 509 s | 6.0 → 6.6 | 155 s | 6.6 → 5.7 | 291 + 1 expected / 26 |
| r3 | 12 | 380 s | 5.7 → 6.6 | 141 s | 6.6 → 6.3 | 291 + 1 expected / 26 |
| r4 | 12 | 380 s | 6.3 → 18.1 | 142 s | 18.1 → 15.3 | 291 + 1 expected / 26 |
| r5 | 15 | 323 s | 15.3 → 22.9 | 141 s | 22.9 → 15.2 | 291 + 1 expected / 26 |
| r6 | 15 | 320 s | 15.2 → 11.4 | 141 s | 11.4 → 16.4 | 291 + 1 expected / 26 |

- Against the old runners (ui-test 59 min, scene3d-test 11 min per build, page tests about 1 min): about 82 min sequential, against
  11 min (8 workers), 8.7 min (12) or 7.7 min (15) here.
- No check failed at a higher worker count, so no check needed a rerun alone. The load-sensitive margins did not move: the 60-VM
  frame work 4.65-5.07 ms (limit 16) in phase A and 3.99-4.58 ms in phase B at every count; the budget windows 25 a minute (limit 30)
  in all six runs; richtext's worst reading under its 50 ms limits 37.2-38.3 ms at every count, under its 150 ms limits 96.3-96.9 ms
  (8 workers), 98.6-100.5 (12) and 99.7-103.4 (15).
- The old runners' times are measured (ui-test 59 min, scene3d-test 11 min) except the two page tests' "about 1 min", an estimate.
- Phase A's floor is its longest test, "budget: Environment, band shown" (3.4 min of real 60 s windows); phase B's is the 3D
  simulation and Codex 004-04 tests (about 1.4 min each). More workers cannot go below them.

Catch-up 1 (README.md): the phase 3 head 3d14cd2 adds 14 check lines (ui-test 9; scene3d-test 5, from 4 sites, as the
I1 loop prints twice), so the baseline has 1,096 entries; whole-port parity at that head is 1,096 of 1,096. Full runs at that head, from an export of its console
code: 405 s (12 workers) and 340 s (15) for both projects, 149 s and 145 s for the folder build; only the four `test.fail` checks
failed (chartblock x3, D5-F).

## The four work packages

Sizes: printed checks (the baseline), lines to port, and an effort score of lines + 2 x checks (3D lines x 1.3: waits and
pixels). The trial's checks already count as done. Estimated effort per package: about 3-5 hours of agent
time with self-review, low confidence (the trial ported the easiest 61 checks at about 2 a minute; the later Atlas sections
are denser: multi-tab, viewport changes, mock seams).

| Package | Old lines | Check sites (left) | Effort score | Spec files |
|---|---|---|---|---|
| P1 | ui-test.mjs 94-1552 and 6922-7105 (part 2, served); richtext-page-test.mjs | 355 + 35 (340 left) | ~2,340 | `specs/ui/p1-*.spec.mjs` |
| P2 | ui-test.mjs 1553-3755; chartblock-page-test.mjs | 206 + 22 | ~2,860 | `specs/ui/p2-*.spec.mjs` |
| P3 | ui-test.mjs 3756-6126 | 227 | ~2,830 | `specs/ui/p3-*.spec.mjs` |
| P4 | ui-test.mjs 6127-6921; scene3d-test.mjs (all) | 76 + 161 (224 left) | ~2,620 | `specs/ui/p4-*.spec.mjs`, `specs/3d/p4-*.spec.mjs` |

(Check counts are the lines the old run PRINTED, from the baseline. P1 has the most checks but the shortest code per check;
its early sections are long chains with few loads, which is where its time goes.)

Line 6923 (`mock-up: no exceptions or console errors`) is the framework's per-test check: nobody ports it. A package
creates only its own spec files (and helper modules named `specs/<project>/<package>-*.mjs`); `lib/` and `tools/` change
only through the lead. A helper used by one package only is ported inside that package; one that turns out to be needed by
two packages is reported to the lead, who adds it to `lib/ui-helpers.mjs`.

Not ported (Node tests, no browser): `scene3d-layout-test.mjs` (pure layout), `mock-sim-test.mjs` (node:test fake timers),
`units-test.mjs` and the other `*-units-test.mjs`. They stay as they are; Playwright would add start-up cost and nothing else.

### P1: the classic sections, part 2, the richtext page test

`specs/ui/p1-*`. Most sections here are LONG CHAINS on one page from the old runner's first years; cut them at their real
preconditions. Some of lines 115-330 are done already (t0); the exact list of what is left is
`node tools/parity.mjs --range ui-test.mjs:94-1552 --range ui-test.mjs:6922-7105 --range richtext-page-test.mjs:1-262`.

| Lines | Checks | Section | Starts with |
|---|---|---|---|
| 94-363 | 67 | part 1 opening: fleet, refresh, collect 409/429 (real 17.5 s mock timer), groups, persistence, sorting, cards, Stop, compaction, send, theme | `#theme=dark&tab=fleet`; later loads `?reload=1`, `#theme=dark&tab=network&vm=db-01` |
| 364-713 | 84 | Atlas phase 1 Task 2: the workspace and the dock (drag, keys, reload `?reload=2`, widths) | `#theme=dark&tab=fleet&dock=agent` |
| 714-762 | 13 | Roadmap 2.2 BIOS card on the host tab | continues from 443 (`?reload=t2b`): read the state it needs |
| 763-843 | 16 | Roadmap 3.2 Audit tab | continues from 443 |
| 844-920 | 11 | Roadmap 3.3 Memory tab (per theme: names carry `(${theme})`) | `#theme=${theme}&tab=fleet` |
| 921-982 | 17 | Incident reports | `#theme=${theme}&tab=watch` |
| 983-1136 | 37 | Explain this (a fixture with `onerror=alert(1)`: dialogs) | `#theme=dark&tab=watch` |
| 1137-1243 | 25 | Digest tab | `#theme=${theme}&tab=digest` |
| 1244-1371 | 21 | Atlas Task 1: theme, theme cycle, colour maths (`atlas categories: …(worst …)`: runtime values in the name) | continues from 1141; own load 1273 |
| 1372-1552 | 10 | Task 7: the Intersect style audit (`styleCheck`), screenshots | continues; own load 1444 |
| 6922-7105 | 40 | part 2: the real modules under the production CSP (`served`; serial in one file; the CSP pair, sign-out, seam imports) | `served.url("/")` |
| richtext-page-test.mjs | 35 | its own page under the CSP (it serves its own page: use a free port, never a fixed one) | |

### P2: Atlas phase 1 Tasks 3-6, phase 2 Tasks 9-11, final review A/B, Tasks 16, 18, 19, 23

`specs/ui/p2-*`. Mostly `t3section` blocks: one test each. Also `chartblock-page-test.mjs` (22 checks, its own page under
the CSP on a free port; three of its checks FAIL at the base, see Baseline: port them as they are and report).

| Lines | Checks | Section | Starts with |
|---|---|---|---|
| 1553-1710 | 17 | Task 3: views, More menu, account menu, the band | continues from 1508; own load 1575 |
| 1711-1891 | 25 | keyboard parity (one check per row) | `#theme=dark&tab=environment&dock=agent` |
| 1892-2163 | 25 | Task 4: one scheduler, header chips, runtime evidence; budget checks (60 s hidden: real timers) | `#${hashq}` per case |
| 2164-2339 | 12 | Task 5: the reviews tray | `#theme=atlas&tab=environment&dock=agent` |
| 2340-2485 | 9 | Task 6: the command palette | own load 2354 |
| 2486-2710 | 18 | Task 9: the transcript, switcher | own load 2511 |
| 2711-2858 | 12 | Task 10: the activity strip | own load 2726 |
| 2859-2912 | 5 | final review group A | `#theme=atlas&tab=environment&dock=agent` |
| 2913-3035 | 12 | Task 19: one authority model | own load 2939 |
| 3036-3283 | 22 | Task 23: authority answers (loops: names carry `${name}`); final review A3-A7 | own load 3066 |
| 3284-3303 | 2 | final review group B | `#theme=atlas&tab=fleet&dock=inspector` |
| 3304-3482 | 18 | Task 16: identity by uuid (`dup=web-01`), its carry | own loads 3313, 3364 |
| 3483-3658 | 14 | Task 11: drafts and sends | own load 3498 (`t11page`) |
| 3659-3755 | 6 | Task 18: a send settles only on its own entry | `t11page()` |

### P3: final review C/D/E, Tasks 13, 15, 20, 22, 24, 25, PRE-004, PRE-005

`specs/ui/p3-*`. Task 25 is the multi-tab block (`h.t25tab`).

| Lines | Checks | Section | Starts with |
|---|---|---|---|
| 3756-3925 | 13 | final review group C, Task 18 carry | `t11page()` |
| 3926-4239 | 28 | final review groups D (D1-D7) and E (E1, E3, E4) | each its own load (`conv=…`, `fleetdelay=5000`, `dw=1100`) |
| 4240-4320 | 8 | Task 13: immutable-id chips, "find <name>" | own load 4253 |
| 4321-4635 | 39 | Task 15: rich entries, tool cards, chart blocks, motion, the parity table | each its own load |
| 4636-4865 | 21 | PRE-004 fix wave | own load 4667 |
| 4866-5024 | 18 | Task 20: Ask keeps guest identity (loops `${n}`) | own load 4890 |
| 5025-5335 | 29 | Task 22: the dock (720 x 460 viewport), its fix round | own load 5042; `t11page()` |
| 5336-5673 | 17 | PRE-005 fix wave (viewports per `${k}`) | own load 5405 |
| 5674-5848 | 19 | Task 24: guest context in the composer (`${name}` loops) | own load 5700 |
| 5849-6126 | 16 | Task 25: two tabs (`h.t25tab`, `h.t25front`, `h.t25end`) | own load 5904 |

### P4: FX2, Task 26, the composer fix, round 4, and all of scene3d-test.mjs

`specs/ui/p4-*` for ui-test 6127-6921; `specs/3d/p4-*` for scene3d-test. Done already in 3D (t0): lines 118-125, 148-155,
871-879, 1036-1044 (12 checks and the mock-up problems check).

| Lines | Checks | Section | Starts with |
|---|---|---|---|
| ui 6127-6392 | 18 | FX2: the second final review's fix wave (D1 loops over `${start}` and `${name}`) | `t11page()` |
| ui 6393-6577 | 11 | Task 26: drafts across tabs | own load 6476; two tabs |
| ui 6578-6894 | 31 | the composer fix (R8-B) and Task 26's rounds (loops over `${kind}`) | own load 6619 |
| ui 6895-6921 | 2 | round 4: the activity strip's throttle (performance.now patched: a measured wait) | continues from 6890 |
| 3d 117-335 | 51 | start, labels, cards, canvas pick, keyboard, pointer, failed engine load, themes, battery (another tab), name clashes, live simulation (a sandbox at 40 s: real timers), the pause off the 3D tab (25 s) | `#theme=dark&tab=environment&sim=1` and others |
| 3d 336-470 | 16 | Task 21 | `#theme=dark&tab=environment&focus=1` |
| 3d 471-630 | 28 | P3 Tasks 2 and 3: glass blocks, composed states, the tower host (loops over `${pose}`) | `…&states=1`; own load 555 |
| 3d 631-880 | 23 | P3 Task 4: presets, hover, motion timings, WebGL failure | own load 643 |
| 3d 881-1119 | 33 | P3 Task 5: focus modes, 60 VMs label space, the add-ons | own load 906; the add-on probe's catch (1117) is failure-only |
| 3d 1120-1176 | 9 | part 2: served, three.js and add-ons NOT requested until the band shows (`served`; requests from `con.netLog` or `page.on("request")`) | `served.url("/login.html")` |

## When a package is done

1. `node tools/parity.mjs --range <its ranges> --pw '<its spec prefix>'` prints `parity: OK for the selected slice`.
2. `npx playwright test <its specs>` passes twice in a row at 8 workers, with no retries.
3. The same specs pass with `--repeat-each=3` (flakes show up there, not in one run).
4. The lead runs the whole-port parity (`node tools/parity.mjs`, no range) before merging, after regenerating the baseline
   if the old suites changed in a rebase.
