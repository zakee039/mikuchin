# Mikuchin v0.5.7

Main, Windows Launcher and Android: 0.5.7 (Android versionCode 507). PolyStrata remains v0.2.20-poly.6.

- Image Studio opt-in automatic retries, separate timeout retry option, preserved task-list position, per-task stop, latest 1000 records with 50 per page, and status filters.
- Stop prevents further retries, closes the local API socket where possible and interrupts local image inference while preserving the GPU handoff cleanup. Third-party requests may still complete or be billed.
- Gallery adds persistent favorites and user-defined tags, double-click rename, right-click delete, single and batch tagging, and sticky selection controls. Tags and favorites are shared by the original and 4× variant; deleting a tag does not delete artwork.
- Full-screen viewer retains its original full viewport layout with a favorite star on the actual image and an add-to-tag action in the existing toolbar.
- User data and official engine pin are retained. The release keeps the exact upstream engine pin. Windows launcher and Android APK are separately built; the Windows installer requires the backend runtime and model weights.
