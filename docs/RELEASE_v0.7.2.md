# Mikuchin v0.7.2 — Batch references and Android media compatibility

Main / Launcher / Android 0.7.2 (702). PolyStrata stays v0.2.20-poly.12.

- Batch reference archives: independent image jobs with shared fixed references, thumbnail previews and atomic, idempotent activation. Detect images by content, normalize to PNG, accept ZIP/7Z/RAR/TAR family (7-Zip required for 7Z/RAR). Up to 1 GiB archive and 1000 valid images, subject to server and proxy limits.
- Android mirrors available server navigation dynamically, including the video studio, translated navigation labels, mobile video layout, document picker for archives, and an authenticated native MP4 save flow.
- Local artifacts: release APK, Windows EXE and NSIS rebuilt. APK v2 signature verified and signer matches v0.7.1. Launcher executable reports 0.7.2 and passed isolated self-test. Android Kotlin unit tests: 2 passed; targeted gateway tests: 67 passed; frontend tests: 149 passed. APK shell assets match source. No Android device installation/playback or native download test. The desktop Chromium shell test fixture did not yield a conclusive result.
- Production Gateway/Worker safely reloaded, updated web resources verified on port 15239. After the user safely exited 0.7.1, the portable 0.7.2 launcher was started (PID 26424); Supervisor and all three backend children healthy, port 15239 returned HTTP 200; temporary launch task removed. No GitHub commit/tag/release was requested or performed.
