# Notice

`kit/` is the app kit of [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps)
at commit `9a04014` (MIT License, see LICENSE), copied as it is but for:

- `kit/tools/build.py`: `--store` builds the MGU Store package without BMW's oap-sdk (the head unit generates it from
  its donor app), root-owned, 0644 / 0755, no clock time.
- `kit/tools/test_flapclean.js`: new, the app's tests.

Only the kit's files the app and its build use are here (runtime, platform, the build and preview tools).
