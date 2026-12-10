# Mikuchin v0.7.3 — main-only source release

- Main: 0.7.3. Windows Launcher: 0.7.2 (unchanged). Android: 0.7.2 / 702 (unchanged). PolyStrata pin unchanged.
- Image APIs: explicit paid/non-billed setting; bounded retries for non-billed failures and recovery of known asynchronous remote task IDs.
- Random material batches: independent form, three slots, fixed/random material selection, portrait upload, stable references and prompts, atomic bounded admission and same-request receipt.
- Material picker: one item per category; replacement in original reference slot, retained other types and manual uploads; material_type persisted, legacy material prompt prefix recognized.
- Verification prior to version bump: 71 backend related tests and 157 frontend tests passed, including isolated Chromium tests. No production generation triggered by testing.
- Reference library hotfix: shared three-level classification and search, pose viewpoint and portrait hairstyle filters, compact multi-select costume tag intersection. Existing reference IDs and source assets preserved. Verified 76 related backend tests, 159 frontend tests, Chromium interaction and safe production reload. See `docs/NATIVE_REFERENCE_FACETS_2026-12-10.md`. Unpinned random batches still draw from the full category.
- Source tag only; no new Release assets or binary builds requested. The previous v0.7.2 Release remains available unchanged.

- Production rollout on 2026-12-10: idle-only native reload completed; gateway and image worker restarted, health OK, zero running image jobs, live version script verified 0.7.3 / 0.7.2 / 0.7.2. Existing billing settings retained. No launcher or APK rebuild.
