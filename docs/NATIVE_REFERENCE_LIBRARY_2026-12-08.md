# Native Reference Library — 2026-12-08

## Scope

- Image Studio: top-right material picker, searchable pose/costume/portrait gallery, preview and selection, extra prompt, one-row upscale/seed/steps layout.
- Settings: same button downloads if absent or updates if installed; ZIP import always available on authenticated localhost. Remote authenticated devices can browse/select. No new service and no PolyStrata changes.
- Data-only adapter for anhao/ai-pose-gallery-zh. Local normalized JSON index and images in user/reference; independent generation pointer, temporary validation before update. GitHub commit check; manual ZIP with commit suffix retains commit, main archive may have unknown commit. Source code never executed.
- Local pose/costume/portrait entries plus optional Shisei multi-view costume entries. Category names do not determine file validity. Online-only entries are not mirrored. No Depth/ControlNet support in this initial version. Source image rights remain with original owners.
- Selected images normalized and snapshotted through existing ImageJobStore reference assets. Extra prompt is separately persisted with the task and merged once by Image Studio; worker strips the metadata-only field. Old tasks do not depend on the library.
- Archive limit 16 GiB, individual images 32 MiB, dimensions 16 million pixels; import requires temporary archive plus extracted disk capacity. ZIP entry traversal, symlinks, duplicates and invalid formats rejected. Archive not shipped in releases.

## Validation

- Native gateway full regression: 210 tests passed, including 4 new reference library tests (fixture imports, update retention, API auth and copied assets).
- After final preview and image verification changes, targeted 4 tests passed, Web 117 tests passed.
- Production supervisor controlled reload completed successfully. Port 15239 served updated HTML and reference-library.js with HTTP 200; unauthenticated API returned 401. No paid generation or full multi-GB upstream archive download was performed.
- Current working version remains 0.5.9. Pre-existing uncommitted changes preserved. No GitHub push/tag/release in this task.

## ZIP download restoration

- One-click download/update now checks the upstream commit and streams its complete GitHub codeload ZIP over the selected direct or explicit HTTP/SOCKS proxy route. No per-image network requests.
- Unknown-length/chunked responses are supported; downloaded bytes and average transfer rate are shown. The socket read timeout is 90 seconds.
- Failed/incomplete ZIP streams are discarded because codeload does not provide reliable Range resume. A complete ZIP is retained on transient local import errors; malformed archives are discarded. The existing installed generation is not replaced until validation succeeds.
- Manual ZIP import shares the same conversion/validation path. Legacy per-file caches are not deleted by this change and are not used by the ZIP downloader.

## Incremental update

- First install and manual import use ZIP. Once installed, update queries the latest commit and its recursive Git tree, then compares the actual local blob size and Git SHA-1 against the new tree. Only required missing or changed blobs are downloaded, including metadata. A legacy installation without raw metadata fetches that metadata once.
- New generations retain raw dataset JSON so later metadata-only changes do not require unchanged datasets or images to be downloaded. Changed blobs use the selected proxy/direct route, up to eight workers and three attempts; successfully verified blobs are kept in a per-commit cache on failure.
- Deleted or no longer referenced files disappear when the validated generation atomically replaces the old one. Old generations and independent task references remain usable during update or failure. Identifiers are based on verified image CRCs for ZIP and incremental imports; older per-blob SHA-based IDs may change once at migration.
- Tests cover initial ZIP, cached archive retry, unchanged files, changed metadata and image, removed thumbnail, failed incremental update, retry using verified cached metadata, proxy and localhost authorization.

- Import revision 2 removes the overly broad category-name exclusion. Legacy indexes report needs_repair even when the upstream commit is unchanged; the existing update endpoint performs an incremental repair, retaining validated assets. The repaired generation records the import revision and resumes normal same-commit short-circuiting.

## Miku style local portraits

- Four user-approved PNGs (768×956) bundled in assets/miku-style: miku-blue.png, miku-green.png, snow-miku.png, sakura-miku.png. The bundled images take precedence over legacy user/miku-style files, remain independent of upstream install/update, and are included in the source release. Prompts omit clothing details.
- Portrait search includes Miku style; the existing authenticated thumbnail/original/selection endpoints serve validated local files, with cached 240×320 WebP thumbnails and content-addressed IDs. Selection uses the existing task reference snapshot and extra prompt path.
- Category selector uses an accessible themed popover with keyboard navigation, Escape, outside-click dismissal and responsive layout. Miku style has four columns on desktop and two on narrow screens.
