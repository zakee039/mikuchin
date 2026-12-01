# Mikuchin v0.5.6

Main, Windows Launcher and Android: 0.5.6 (Android versionCode 506). PolyStrata remains v0.2.20-poly.6.

- Stabilize Windows image-task SQLite transactions with a cross-process gate and rollback journal, retaining concurrent provider execution and paid-request idempotency.
- Bound database waits for health probes, provide independent authenticated liveness, and reduce/rotate routine logs.
- Synchronize the Image Studio model dropdown, restored drafts, historical task editing and submitted profile ID.
- Preserve existing user data and task history; no automatic replay of uncertain paid jobs.

See [database stability notes](NATIVE_IMAGE_DB_STABILITY_2026-12-01.md). Production deployment of the fixes was verified before the version bump. Source submission only; no GitHub Release or tag requested.

## Local build verification

Windows EXE and NSIS rebuilt with ProductVersion 0.5.6 (debug-profile launcher, matching the prior build). Android release APK rebuilt with package com.mikuchin.client, versionName 0.5.6, versionCode 506; signing certificate matches v0.5.5. Local artifacts are in `dist/release/`; they have not been uploaded. The running launcher was not replaced or restarted for this source submission.
