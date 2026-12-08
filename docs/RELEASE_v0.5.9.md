# Mikuchin v0.5.9

Main / Launcher / Android 0.5.9 (509). Official PolyStrata v0.2.20-poly.11 remains unchanged.

- Link gallery images to generation tasks, including request parameters, references, edit and retry. Keep hidden task provenance until associated images are deleted; the 1000-task limit applies to the UI only.
- Reuse neighboring image preloads after deletion and preserve unaffected gallery cards. Add responsive numbered pagination and a compact scrolling category bar.
- Fix tab re-entry and stale requests; bound thumbnail loading concurrency.
- Separate thumbnail and full-image memory pools, and add configurable IndexedDB disk caches (256 / 4096 MB defaults), including ordinary HTTP support and identity-scoped access.
- Reuse the full-screen finished-image viewer for reference images in the editor, task list and gallery details.
- Editing or retrying a failed task creates its replacement atomically and removes the previous failed row; surviving artwork retains generation provenance.

