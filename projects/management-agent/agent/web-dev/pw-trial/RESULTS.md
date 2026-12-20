# Playwright trial: results (2026-12-20)

A time-boxed trial on branch `trial/playwright`. The question was whether Playwright Test can replace the hand-written CDP suites
(`ui-test.mjs`, `scene3d-test.mjs`). Nothing here is used by the real tests.

## Versions and install

- `@playwright/test` 1.66.1 (exact pin), installed in this folder only (its own `package.json`; the agent's `node_modules`
  symlink was not touched).
- `npx playwright install chromium` fetched Chromium 161 (Playwright build 1260): the full browser plus the "headless shell"
  (103 MiB download for the shell; about 590 MB on disk for both plus ffmpeg). It was kept out of `~/Library/Caches` with
  `PLAYWRIGHT_BROWSERS_PATH`.
- Installed Google Chrome: 159. Node 26. Mac: 24 logical CPUs (M2 Ultra).
- **macOS blocking: none seen.** The downloaded binaries launched and drew at once. There was no "Target crashed" and no EPERM.

## The sample (61 checks)

| Part | Spec | Checks | Pattern |
|---|---|---|---|
| (a) fleet keys, inspector, search, counter | `specs/ui-fleet.spec.mjs` | 15 | one test per chain, `expect.soft` per original check |
| (a) sorting, view change, cold network start, approval card, running cards, compaction | `specs/ui-misc.spec.mjs` | 19 | the same |
| (b) in-place refresh, composer "ask", Z, inspector sections | `specs/ui-dep-fixture.spec.mjs` / `specs/ui-dep-serial.spec.mjs` (shared steps in `dep-steps.mjs`) | 15 | each pattern on its own |
| (c) 3D: start, labels, summary, frames, card, inspector, reduced motion, true idle, 60 VMs (label count, frame time) | `specs/scene3d.spec.mjs` | 12 (+3 screenshots) | one test per view |

- Each check keeps its original condition. It is the same expression string, through `page.evaluate`.
- Each fixed settling wait became `expect.poll`.
- Waits that MEASURE time were kept: true idle (2.5 s, then 3 s), the 60-VM camera drive (12 x 400 ms), and the 300 ms before
  "Stop declined POSTs nothing".
- A mutation run (two expectations changed) failed exactly the three affected tests. The other test passed.
- The baseline is the same sample in the CURRENT runner's style: the CDP client and the original code, cut by line ranges from
  the two suites, waits verbatim. Part 2 is left out (fixed ports).

## Timings (sample (a)+(b fixture)+(c), installed Chrome; wall clock incl. start-up)

| Runner | Run 1 | Run 2 | vs sequential |
|---|---|---|---|
| Current CDP style, sequential (ui part + 3D part) | 52.9 s | 53.0 s | 1x |
| Playwright, workers=1 | 41.1 s | 41.1 s | 1.3x |
| Playwright, workers=4 | 16.3 s | 15.7 s | 3.3x |
| Playwright, workers=8 | 13.2 s | 14.3 s | 3.8x |

- The UI part alone at workers=1 took 21.0 s (Chrome) and 19.4 s (shell), against 19.6 s on the CDP runner. Every test loads
  its own page and waits until ready (about 1.2 s), and that start-up costs what the removed waits saved.
- The 3D part at workers=1 took about 20 s, against 33 s on the CDP runner.
- So the gain is parallelism. With 18 tests, workers=8 is bounded by the longest test (7 s of measured idle).
- Block (b): serial (one shared page) 5.4 s; fixture (independent tests) 8.6 s, both at workers=1.
- Memory: the summed RSS of the process tree (shared pages counted again, so an upper bound) peaked at 1.3 GB (1 worker),
  3.9 GB (4) and 7.2 GB (8). That is about 0.9 GB per Chrome worker. The headless shell needs about half that.

## WebGL

| Option | Renderer | Frame work, 60 VMs | Still view (reduced motion) vs CDP runner | 60-VM view vs CDP runner |
|---|---|---|---|---|
| (i) bundled headless shell, the runner's flags | SwiftShader (Vulkan, software) | 4.2-4.3 ms, 23-25 fps | 0.25 % of pixels differ (rasteriser) | 0.77 % |
| (i') bundled Chromium (`channel: 'chromium'`) | ANGLE Metal, M2 Ultra | 3.8 ms, 60 fps | **identical** | 0.02 % (= the runner's own noise) |
| (ii) installed Chrome (`channel: 'chrome'`) | ANGLE Metal, M2 Ultra | 3.4-4.1 ms, 60 fps | **identical** | 0.10 % |
| (iii) the current runner (baseline) | ANGLE Metal (its non-GPU flags still get Metal under new headless) | 3.4-3.7 ms, 60 fps | run 1 vs run 2 vs run 3 identical | 0.02 % run to run |

- Pixel counts are any channel differing by more than 8, with the wall-clock texts masked: the header clock, an outage time and
  the footer times. Those texts differ between any two runs a minute apart.
- The unmasked differences were checked by eye. They were only those clock texts.
- The 60-VM view is taken after a 12-key camera drive. Its small differences sit in the moving part of the scene.
- Frame work stayed under 16 ms at 8 workers (3.6-3.8 ms).

## Stability

- Every Playwright run passed 18 of 18 tests: 6 timed runs, the per-project runs and the extras.
- Every baseline run passed 61 of 61.
- `retries: 0`; trace, video and screenshots on failure were off.

## Clean shutdown

The runner was signalled 8 s into a workers=4 run, the runner's own node process (not npx). "Mine" means command lines naming
this trial's scratch browser or profile paths, and their descendants.

| Signal | Browser | Processes before | Left 5 s after |
|---|---|---|---|
| SIGKILL | Chrome | 33 | **0** |
| SIGKILL | headless shell | 21 | **0** |
| SIGTERM | Chrome | 33 | **0** |
| SIGTERM | headless shell | 21 | **0** |

No profile folder was left behind. For contrast, a SIGKILL of the current CDP runner (the 3D baseline) left 13 Chrome processes,
the browser re-parented to pid 1, plus its profile folder. The browsers go because Playwright drives them over a pipe, not a port.

## Dependent checks

- **Best pattern: a per-test precondition, on a fresh page.** Each test sets only the state its checks need, through
  `beforeEach` plus a line or two. For example, "web-01 ticked" for the composer and "db-01 open" for the inspector sections.
- This keeps tests independent (any order, any worker) and failures local. A fresh context also clears localStorage, which the
  runner had to clear by hand.
- `test.describe.serial` with a shared page is the cheap fallback for long true chains: about 1 s less per test, but one worker,
  and the rest is skipped after a failure.
- Chains inside one block (key, then inspector, then Esc) stay ONE test, with `expect.soft` per original check.

## Porting estimate (the whole ~960 `check(` sites: ui-test ~800, scene3d-test ~160)

- This sample (61 checks, about 450 lines of spec and fixtures) took about 1.5 hours, including the harness.
- At 40-60 checks an hour that is roughly 16-24 hours of build, plus review.
- The hard parts:
  - ui-test's 201 loads mean long chains, which must be cut at real preconditions.
  - Clock-dependent checks use `__mock.shiftClock`; keep them, do not swap in `page.clock`.
  - The long real mock timers (17.5 s, 14 s, 60 s) stay. Parallel runs hide them; they do not remove them.
  - Part 2 (serve-dev under the production CSP) needs a `webServer` entry on a free port.
- Multi-tab checks get simpler: one extra page in the same context.

## Verdict against the agreed rule

1. At least 3x faster: **met at 4 workers (3.3x) and 8 workers (3.8x)**. Not met at 1 worker (1.3x).
2. 3D renders identically under one Chrome option: **met**. Installed Chrome and bundled Chromium give a pixel-identical still
   view and the same Metal renderer as the current runner. The bundled headless shell does NOT (SwiftShader).
3. Two runs agree: **met**.

Recommendation: a full port, staged section by section, with the 3D project on `channel: 'chrome'` and 4 workers as the default.
