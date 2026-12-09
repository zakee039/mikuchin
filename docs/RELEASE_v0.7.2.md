# Mikuchin v0.7.2 — Batch references and Android media compatibility

Main / Launcher / Android 0.7.2 (702). PolyStrata stays v0.2.20-poly.12.

- Batch reference archives: independent image jobs with shared fixed references, thumbnail previews and atomic, idempotent activation. Detect images by content, normalize to PNG, accept ZIP/7Z/RAR/TAR family (7-Zip required for 7Z/RAR). Up to 1 GiB archive and 1000 valid images, subject to server and proxy limits.
- Android mirrors available server navigation dynamically, including the video studio, translated navigation labels, mobile video layout, document picker for archives, and an authenticated native MP4 save flow.
- Local artifacts: release APK, Windows EXE and NSIS rebuilt. APK v2 signature verified and signer matches v0.7.1. Launcher executable reports 0.7.2 and passed isolated self-test. Android Kotlin unit tests: 2 passed; targeted gateway tests: 67 passed; frontend tests: 149 passed. APK shell assets match source. No Android device installation/playback or native download test. The desktop Chromium shell test fixture did not yield a conclusive result.
- Production Gateway/Worker safely reloaded, updated web resources verified on port 15239. After the user safely exited 0.7.1, the portable 0.7.2 launcher was started (PID 26424); Supervisor and all three backend children healthy, port 15239 returned HTTP 200; temporary launch task removed.

## Published release

- GitHub: https://github.com/zakee039/mikuchin/releases/tag/v0.7.2
- Published: 2026-12-09 04:39:01 UTC (stable release)
- Original published source archive commit: `39d1b0a330ec4a8f63224f5d52a106b45f7e232e`
- All six uploaded asset sizes and SHA-256 digests verified against GitHub.

| Asset | Bytes | SHA-256 |
|---|---:|---|
| Mikuchin-Main-v0.7.2-source.zip | 90311279 | `597d526032ac3e9eb21c34640c15f56901872fc76ffbe6b897e454fd67689388` |
| Mikuchin-Main-v0.7.2-source.zip.sha256 | 99 | `80ed54cd253886f73f64ebca30d11ab8133cf3a7e786eb2caaef6fcc596cf96a` |
| Mikuchin-Launcher-v0.7.2.exe | 13197312 | `4516af3eb6560549a419d6642f77e4bb6e8e7a6cc3daf203aa02ebc818030bdf` |
| Mikuchin-Launcher-v0.7.2-Setup.exe | 4568504 | `1a6ff22af3c70e1f26ffdc46408cc3e9b8eab6c5c4fc34aae0ce49ce9e60aaf7` |
| Mikuchin-Android-v0.7.2.apk | 17627700 | `715aa8bc6786ed35b4fc0ccdae9f3ad6af41acb6030d8b950935c9c75b6d63fa` |
| Mikuchin-v0.7.2-release-manifest.json | 1626 | `e0102df52289a7f86863c002591933cb0dc74382ed1420e9cfbcd378a9a91ca7` |

## Queue controls hotfix (same version)

- Unify image request capacity at 1,000 across normal, batch, retry, chat and upscale submission.
- Pause unclaimed generation jobs atomically without interrupting claimed provider requests.
- Retry all visible failed and paused generation records from an explicit server snapshot, including records beyond the displayed page. Invalid requests, full capacity and still-finishing requests remain visible for a later retry; original failures are hidden only on successful replacement.
- The existing release assets above are the original published snapshot. The updated tag carries the server/web hotfix; APK and Launcher binaries are unchanged.
