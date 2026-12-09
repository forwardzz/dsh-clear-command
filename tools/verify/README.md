# tools/verify

These scripts validate the `/clear` replacement against a real DSH session log.

`v34.mjs` is extracted from the locally installed DeepSeek Harness (`app.asar`) and is **not** committed or published: it is DeepSeek Harness code, and its redistribution terms are separate from this plugin's MIT license. To run these scripts, copy or generate the validator from your own DSH installation into this directory as `v34.mjs`; without it, `check.mjs` and `check_restore.mjs` will fail at import time.

This directory is dev-only and is excluded from the npm package by `package.json#files`.
