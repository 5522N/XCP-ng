> **Historical record of the trial (branch `trial/playwright`).** The folder is now `web-dev/pw/`; the trial's specs named below
> were replaced in stage 1 of the port by `specs/ui/t0-*` and `specs/3d/t0-*` with named checks. See PORTING.md.

# Playwright trial: results (2026-12-20)

A time-boxed trial on branch `trial/playwright`. The question was whether Playwright Test can replace the hand-written CDP suites
(`ui-test.mjs`, `scene3d-test.mjs`). Nothing here is used by the real tests.

## Versions and install

- `@playwright/test` 1.66.1 (exact pin), installed in this folder only (its own `package.json`; the agent's `node_modules`
  symlink was not touched).
- `npx playwright install chromium` fetched Chromium 161 (Playwright build 1260): the full browser plus the "headless shell".
  The shell's download was 103 MiB; the full browser's size was not recorded. Both, with ffmpeg, take 593 MB on disk. They
  were kept out of `~/Library/Caches` with `PLAYWRIGHT_BROWSERS_PATH`.
- `channel: 'chrome'` drives the installed Chrome and needs no download.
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

The baseline does a little more than the specs: an extra 1 s wait with a second shot (the noise check) and two card
screenshots. Corrected for that, the honest figures are about **3.2x at 4 workers and 3.7x at 8**.

The UI part alone matters most: about 800 of the ~960 checks are UI, and 33 of the baseline's 53 s is the 3D part.

| UI part only (14 tests, 49 checks) | Run 1 | Run 2 | vs the CDP runner's 19.6 s |
|---|---|---|---|
| Playwright, workers=4 | 7.6 s | 7.6 s | 2.6x |
| Playwright, workers=8 | 6.0 s | 6.0 s | 3.3x |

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
- The masks are wide enough to cover an hour rolling over. With them, Chrome vs the baseline reads 0 px in 6 of 7 still-view
  comparisons.
- The seventh differs by 16 px in the header's chip row, not in the scene. The cause is probably a chip's state; it was not
  checked.
- The 60-VM view is taken after a 12-key camera drive, and it is bimodal. Against the baseline it reads either about 270 px or
  about 1,350 px.
  - Installed Chrome landed in the far state in 6 of 7 runs; bundled Chromium matched the baseline.
  - The flipping pixels sit on the host model's indicator cubes. They are probably an animated indicator's phase; not checked.
- **So verdict 2 rests on the still view.**
- Frame work stayed under 16 ms at 8 workers (3.6-3.8 ms), and at 3.8-4.9 ms over the ten-fold repeat below.

## Stability

- Every Playwright run passed 18 of 18 tests: 6 timed runs, the per-project runs and the extras.
- Every baseline run passed 61 of 61.
- `--repeat-each=10 --workers=8` on ui + s3-chrome passed **180 of 180** in 74.7 s, with no flaky result.
- The ready rule in `go()` waits for only 300 ms of quiet; the runner's flake fix (E2) needed 1.5 s before its row marks. The
  refresh check keeps the 1.5 s rule.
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

**Low confidence.**

- The sample (61 checks, about 450 lines of spec and fixtures) took about 30 minutes of agent time, harness included. The mtimes
  run from the build at 20:18 to the first timed runs at about 20:30.
- But the sample is the easy first ~330 of ui-test's 7,105 lines. A careful port with review is more likely 10-20 hours than
  the 8 hours that rate implies.
- The CDP surface used by the rest all has Playwright equivalents:
  - metrics overrides become `setViewportSize`;
  - mouse, keys and `insertText` map directly;
  - emulated media becomes `emulateMedia`;
  - timezone and permissions are context options;
  - the document script becomes `addInitScript`;
  - for anything else, there is `newCDPSession`.
- The hard parts:
  - The runner's `problems` collector (exceptions, console errors, CSP reports; used by 23 lines) needs a fixture of its own,
    on `pageerror` and `console`.
  - ui-test's 201 loads mean long chains, which must be cut at real preconditions.
  - Clock-dependent checks use `__mock.shiftClock`; keep them, do not swap in `page.clock`.
  - The long real mock timers (17.5 s, 14 s, 60 s) stay. Parallel runs hide them; they do not remove them.
  - Part 2 (serve-dev under the production CSP) needs a `webServer` entry on a free port.
  - Porting rule for "keeps" and "stays" checks: settle first, then assert once. A poll can pass before a late repaint
    undoes the state; the refresh block already does this.
    `switching view keeps the inspector` here polls and should be changed.
- Multi-tab checks get simpler: one extra page in the same context.

## Verdict against the agreed rule

1. At least 3x faster: **met at 8 workers** (about 3.7x for the whole sample, 3.3x for the UI part alone).
   - At 4 workers the whole sample makes about 3.2x, but the UI part only 2.6x.
   - Not met at 1 worker (1.3x).
2. 3D renders identically under one Chrome option: **met for the still view**.
   - Installed Chrome and bundled Chromium give a pixel-identical still view and the same Metal renderer as the current runner.
   - The bundled headless shell does NOT (SwiftShader).
   - The moving 60-VM view differs slightly (see above).
3. Two runs agree: **met** (also 180 of 180 under a ten-fold repeat).

**Recommendation: a full port, staged section by section.** Put the 3D project on `channel: 'chrome'` and use 8 workers as the
default. Each worker costs about 0.9 GB.
