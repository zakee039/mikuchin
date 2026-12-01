# Native image database stability — 2026-12-01

## Incident
Gateway and Worker repeatedly reported SQLite `locking protocol`; the watchdog recovered repeatedly and eventually quarantined a partial recovery. One paid job had an uncertain outcome; both old Gateway and Worker had exited before the restart. GPU was idle, the official model was unloaded, and chat turns had no nonterminal state.

## Fix (product remains 0.5.5)
- Windows image-job DB migrates WAL to DELETE through SQLite itself. Other operating systems retain WAL. A dedicated OS-held file lock serializes DB transactions between Gateway, Worker and Supervisor. Never delete the lock file while services run; never hold it across a provider call. Provider execution parallelism and idempotency are unchanged.
- Normal DB admission/SQLite wait budget is 5 s; health DB calls use 150 ms each; heartbeat DB write uses 500 ms. Health returns degraded rather than waiting for the old 15 s SQLite timeout. Authenticated `/internal/live` performs no DB/model operations; the existing watchdog still uses `/health`. Upstream health timeout is 600 ms.
- Successful high-frequency polling is omitted from access logs; disconnected-client exceptions are suppressed. Child logs rotate at process launch if >=32 MiB, retaining three previous files. This is not continuous size enforcement during a running process.
- No retries of possibly billed provider requests and no upstream source/pin modifications.

## Verification
Existing 191 Gateway regressions passed; three new isolated SQLite tests passed (Windows WAL migration, bounded contention, two processes/20 threads/2400 DB operations). Additional HTTP test passed for real lock contention, authenticated liveness and 401 without auth. Initial artificial test with 20 heartbeat writers hit the intentionally short heartbeat admission budget; final load test uses ordinary DB writes as the concurrent operation. No paid calls made for testing.

Production online backup: `user/recovery-backups/image-jobs-stability-prechange-20261201-171117.sqlite3`. The launcher cooperatively stopped and reloaded the stack after the failed recovery. Live journal `delete`, `quick_check=ok`, all 86 IDs retained, all 70 successful results and the chat idempotency ledger unchanged. One orphaned running task was marked failed by existing startup policy; no replay. Live Supervisor/Worker/Gateway started, admin eligibility succeeded when idle and refused reload when a new real job became active. Original 181790373-byte Gateway log preserved as `user/logs/gateway.log.1`.

## Limits
Short real-world observation only; this does not prove absence of future contention. Health still depends on upstream/catalog checks; liveness is available separately. Existing unrelated worktree modifications were left intact. No version bump, GitHub push, tag, or release.
