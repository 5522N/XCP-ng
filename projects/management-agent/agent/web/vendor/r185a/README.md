# vendor/r185a: three.js r185 core and add-ons (VENDORED, DO NOT EDIT)

Written by `web-dev/vendor-addons.mjs` (Atlas phase 3, design P3-6). Re-create or verify it with:

    node projects/management-agent/agent/web-dev/vendor-addons.mjs --tarball <three-0.185.1.tgz> [--check]

- **Origin.** npm `three@0.185.1`, tarball `three-0.185.1.tgz`, the same tarball as `../r185/`.
- **Integrity.** `dist.integrity` sha512-5aojFCXKwnjBRZvUnt3WFfEcvUJgkN5LlijRFN95hMy8WVkG4I0QNcJE+OuWvuJ0bOdStrbfXn0pkd6/QyiAlg==, the value both `../r185/` headers record. The copier refuses a tarball
  whose sha512 differs, or whose `package.json` is not version 0.185.1.
- **Core.** `three.core.min.js` and `three.module.min.js` are byte-for-byte copies of `../r185/`'s (their 9-line header included).
  A NEW folder rather than files added to `r185/`: the agent lets browsers cache `vendor/` for a day, so a changed set must change the path.
- **Add-ons.** 9 files from `examples/jsm/`, in the same tree under `addons/` so their relative imports resolve:
  `addons/environments/RoomEnvironment.js`,
  `addons/postprocessing/EffectComposer.js`,
  `addons/postprocessing/RenderPass.js`,
  `addons/postprocessing/UnrealBloomPass.js`,
  `addons/postprocessing/ShaderPass.js`,
  `addons/postprocessing/Pass.js`,
  `addons/postprocessing/MaskPass.js`,
  `addons/shaders/CopyShader.js`,
  `addons/shaders/LuminosityHighPassShader.js`.
  OutputPass and OutputShader are left out (selective bloom adds over a canvas that is already tone-mapped).
- **Rewrite rule.** Each add-on gets a 5-line header and ONE change: every `from 'three'` (or `"three"`) becomes
  `from '../../three.module.min.js'`, this folder's own module, so the page holds one THREE instance. Comment lines are untouched.
  7 imports were rewritten; none is left, and every relative import resolves inside this folder.
- **Served.** `src/ui.ts` (STATIC) serves exactly these 11 file names; this README is not served.
