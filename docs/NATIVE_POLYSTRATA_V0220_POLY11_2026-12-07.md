# PolyStrata poly.11 and native model selection

- Official tag v0.2.20-poly.11 / 7cef9524a6e938cc12a62da17e0380333938b05d; Windows CUDA archive SHA-256 a15a184b385a1c84d26f7cbbe066ce39b2781100b4e61cc7a23bb6bc797c1b93 verified.
- Gemma 4 tested on the desktop at configured 131072 context: generation, 3929-token prompt, SSE, CPU vision, automatic tool calling, slot save/unload/load/restore all passed. Prior startup crash did not reproduce.
- Swift Qwen Flash Next Q2_0 (two shards) tokenizer round-trip 16/16; real 8192-context inference answered 2+3 correctly. Cold prompt 28.9 s, decode 15.3 t/s for nine tokens, not a benchmark. Text-only, no vision configured.
- Chat model dropdown uses existing theme, groups registered local configurations and online API services. A global local-model change uses registered filenames, strict idle/drain checks, cooperative official-child restart and rollback; active job and gateway processes are preserved.
- Launcher rebuilt and deployed; actual Supervisor switch Gemma -> Qwen -> Gemma succeeded. Gateway and Image Worker PIDs unchanged during switching. Final Supervisor running with zero health failures. No active image jobs were interrupted.
- Frontend tests 107/107; backend initial 199/200, isolated rerun of failed health-recovery test passed. Actual browser click-through and rollback failure path not independently tested.
- Backup: runtime/polystrata-v0.2.20-poly.11/pre-deploy-backup. Previous local upstream harness deletion preserved in stash. Product version stays 0.5.7; no push/tag/release.
