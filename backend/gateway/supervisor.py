"""Isolated Mikuchin Native three-process supervisor (development entrypoint).

Starts the *official* engine, then an independent Image Worker, then the
Mikuchin Gateway. Each child receives a write-only stdin control pipe and
never requires changes to upstream source. No entrypoint opens production
port 15239. Crash restarts are bounded; paid tasks are never auto-replayed.
"""
from __future__ import annotations

import argparse
import contextlib
import http.client
import json
import logging
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from collections import defaultdict, deque
from pathlib import Path

from .image_jobs import ImageJobStore, image_db_gate
from .worker import singleton_lock
from .gpu_gate import read_state
from .admin_control import ControlServer
from . import model_configs
from .user_reset import pending_work


LOG = logging.getLogger("mikuchin.supervisor")
ROOT = Path(__file__).resolve().parents[2]
STABLE_PORT = 25239


def _is_available(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            # On Windows, SO_REUSEADDR can steal a port from a running service.
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            sock.bind(("127.0.0.1", port))
        except OSError:
            return False
        return True


def _health(port, key):
    # http.client never uses the user's HTTP(S) proxy settings. An internal
    # health check must never send a private Bearer key to a proxy.
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1.2)
    try:
        conn.request("GET", "/health", headers={"Authorization": "Bearer " + key})
        response = conn.getresponse()
        if response.status != 200:
            return None
        return json.loads(response.read(32768))
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        conn.close()


class NativeSupervisor:
    roles = ("official", "image-worker", "gateway")

    def __init__(self, *, data_dir, engine="mock", config=None, gateway_port=15249,
                 upstream_port=15240, api_key=None, python=None, startup_timeout=120,
                 control_stdin=False, lan_access=False):
        if not isinstance(gateway_port, int) or not isinstance(upstream_port, int) or \
           not all(1024 <= port <= 65535 for port in (gateway_port, upstream_port)) or \
           gateway_port == upstream_port or STABLE_PORT in (gateway_port, upstream_port):
            raise ValueError("Use separate unprivileged ports; old-mixed 25239 is reserved")
        self.data_dir = Path(data_dir).expanduser().resolve()
        stable = (ROOT.parent / "mikuchin-old").resolve()
        if self.data_dir == stable or stable in self.data_dir.parents:
            raise ValueError("Native runtime must not use the stable Mikuchin data directory")
        if engine not in ("mock", "strata"):
            raise ValueError("Unknown official engine")
        self.config = Path(config).resolve() if config else None
        if engine == "strata" and (not self.config or not self.config.is_file()):
            raise ValueError("A valid official model JSON config is required")
        self.engine = engine
        self.python = str(Path(python or sys.executable).resolve())
        self.gateway_port, self.upstream_port = gateway_port, upstream_port
        self.lan_access = bool(lan_access)
        self.api_key = api_key or os.environ.get("MIKUCHIN_GATEWAY_API_KEY", "")
        if len(self.api_key) < 12:
            raise ValueError("Provide MIKUCHIN_GATEWAY_API_KEY (at least 12 characters)")
        self.upstream_key = secrets.token_urlsafe(42)
        self.startup_timeout = startup_timeout
        self.control_stdin = control_stdin
        self.stop = threading.Event()
        self.children = {}
        self.child_logs = {}
        self.launch_times = {}
        self.restarts = defaultdict(deque)
        self.child_restarts = defaultdict(int)
        self.last_recovery = None
        self.start_time = time.time()
        self.image_store = None
        self.status_file = self.data_dir / "supervisor-status.json"
        self.health_reason = ""
        self.health_failures = 0
        self.health_last_probe = 0.0
        self.health_recoveries = deque()
        self.health_retry_after = 0.0
        self.recovery_quarantined = False  # partial shutdown must not bypass safety gates
        self.admin = None
        self.admin_thread = None
        self.reset_stop = threading.Event()

    def _watch_stdin(self):
        """A parent Launcher or test harness can request STOP without signals."""
        def monitor():
            try:
                for line in sys.stdin:
                    if line.strip() == "STOP":
                        break
                    if line.strip() == "RESET_STOP":
                        self.reset_stop.set()
            finally:
                self.stop.set()
        threading.Thread(target=monitor, name="native-supervisor-stdin", daemon=True).start()

    def _environment(self):
        env = dict(os.environ)
        env["MIKUCHIN_GATEWAY_API_KEY"] = self.api_key
        env["MIKUCHIN_UPSTREAM_API_KEY"] = self.upstream_key
        env["STRATA_API_KEY"] = self.upstream_key
        env["MIKUCHIN_NATIVE_DATA_DIR"] = str(self.data_dir)
        env["MIKUCHIN_NATIVE_OFFICIAL_PORT"] = str(self.upstream_port)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        env["PYTHONPATH"] = str(ROOT) + os.pathsep + env.get("PYTHONPATH", "")
        if self.config:
            model = json.loads(self.config.read_text(encoding="utf-8-sig"))
            dirs = model.get("lib_dirs") or []
            if not isinstance(dirs, list) or not all(isinstance(d, str) for d in dirs):
                raise ValueError("Official config lib_dirs must be a list of paths")
            env["PATH"] = os.pathsep.join(dirs) + os.pathsep + env.get("PATH", "")
        return env

    def _args(self, role):
        command = [self.python, "-u", "-B", "-m", "backend.gateway.managed_child",
                   "--role", role, "--data-dir", str(self.data_dir),
                   "--gateway-port", str(self.gateway_port),
                   "--upstream-port", str(self.upstream_port), "--engine", self.engine]
        if self.config:
            command += ["--config", str(self.config)]
        if role == "gateway" and self.lan_access:
            command.append("--lan-access")
        return command

    def _launch(self, role):
        logs = self.data_dir / "logs"
        logs.mkdir(parents=True, exist_ok=True)
        # Rotate only before opening a child log; never rename an active
        # Windows stdout handle. Preserve the last three incident logs.
        log_path = logs / (role + ".log")
        if log_path.exists() and log_path.stat().st_size >= 32*1024*1024:
            try:
                for index in (3, 2):
                    previous = log_path.with_suffix(".log." + str(index-1))
                    if previous.exists():
                        previous.replace(log_path.with_suffix(".log." + str(index)))
                log_path.replace(log_path.with_suffix(".log.1"))
            except OSError:
                LOG.warning("Could not rotate %s log; continuing append", role)
        handle = log_path.open("a", encoding="utf-8")
        creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        try:
            child = subprocess.Popen(self._args(role), cwd=str(ROOT), env=self._environment(),
                                     stdin=subprocess.PIPE, stdout=handle,
                                     stderr=subprocess.STDOUT, text=True,
                                     creationflags=creationflags)
        except Exception:
            handle.close()
            raise
        self.children[role] = child
        self.child_logs[role] = handle
        self.launch_times[role] = time.time()
        LOG.info("Started %s PID=%d", role, child.pid)
        self._write_status("starting")

    def _write_status(self, phase):
        public = {"phase": phase, "engine": self.engine,
                  "supervisor_pid": os.getpid(), "started_at": self.start_time,
                  "gateway_port": self.gateway_port,
                  "lan_access": self.lan_access,
                  "official_port": self.upstream_port,
                  "children": {role: child.pid for role, child in self.children.items()
                               if child.poll() is None},
                  "child_restarts": dict(self.child_restarts),
                  "last_recovery": self.last_recovery,
                  "health_reason": self.health_reason[:120],
                  "health_failures": self.health_failures,
                  "admin_port": self.admin.server_port if self.admin else None}
        self.data_dir.mkdir(parents=True, exist_ok=True)
        temp = self.status_file.with_suffix(".tmp")
        temp.write_text(json.dumps(public, indent=2) + "\n", encoding="utf-8")
        os.replace(temp, self.status_file)

    def _wait(self, role, predicate, timeout):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not self.stop.is_set():
            child = self.children[role]
            if child.poll() is not None:
                raise RuntimeError(f"{role} exited with code {child.returncode}; check its local log")
            if predicate():
                return
            self.stop.wait(.25)
        raise RuntimeError(f"{role} did not become healthy within {timeout}s")

    def _wait_role(self, role):
        if role == "official":
            self._wait(role, lambda: bool((s := _health(self.upstream_port, self.upstream_key))
                                          and s.get("status") == "ok" and
                                          (self.engine == "mock" or s.get("loaded") is True)),
                       self.startup_timeout)
        elif role == "image-worker":
            self._wait(role, lambda: self.image_store.worker_healthy() and
                       self.image_store.worker_last_heartbeat() >=
                       self.launch_times[role], 16)
        else:
            self._wait(role, lambda: bool((s := _health(self.gateway_port, self.api_key))
                                          and s.get("status") == "ok" and
                                          s.get("official_polystrata_reachable") and
                                          s.get("image_worker_ready")), 20)

    def _start_role(self, role):
        self._launch(role)
        self._wait_role(role)
        LOG.info("%s is healthy", role)

    def _service_problem(self):
        """Probe application health, not just child.poll(). Runs outside startup."""
        response = _health(self.gateway_port, self.api_key)
        if not response:
            return "gateway-unresponsive", None
        if response.get("status") != "ok":
            names = response.get("degraded_components") or []
            return "degraded:" + ",".join(str(n)[:40] for n in names[:4]), response
        if not response.get("official_polystrata_reachable"):
            return "official-unreachable", response
        if not response.get("image_worker_ready"):
            return "worker-unhealthy", response
        return "", response

    def _worker_idle(self):
        """Independent freshness+active evidence survives a broken SQLite WAL."""
        path = self.data_dir / "images" / "native-worker-health.json"
        try:
            report = json.loads(path.read_text(encoding="utf-8"))
            return (not report.get("stopped") and
                    report.get("started_at", 0) >= self.launch_times["image-worker"] - 1 and
                    0 <= time.time() - report.get("updated", 0) < 4 and
                    report.get("active") == 0)
        except (OSError, ValueError, KeyError, TypeError):
            return False

    def _safe_to_recover(self, gateway_health, *, strict=False):
        """Fail closed on active/unknown work; NEVER replay a chargeable job."""
        if read_state(self.data_dir).get("busy"):
            return False, "gpu-handoff-active"
        if not self._worker_idle():
            return False, "worker-active-or-unknown"
        if gateway_health is not None and gateway_health.get("active_inference_requests", 0) != 0:
            return False, "inference-active"
        # A Native Turn can be queued even when the provider has not begun.
        turns = self.data_dir / "native-chat-turns.sqlite3"
        if turns.exists():
            try:
                with contextlib.closing(sqlite3.connect(turns, timeout=.4)) as db:
                    row = db.execute("""SELECT count(*) FROM turns
                        WHERE state IN ('queued','running','image_done','vision_running',
                                        'failure_running','deciding','awaiting_approval')
                        OR start_state='running'""").fetchone()
                    if row[0]:
                        return False, "native-turn-active"
            except (sqlite3.Error, OSError):
                return False, "native-turn-state-unknown"
        # Query the actual job queue, not only the Worker thread-count.
        # When WAL locking is broken, *only* a recent independent idle
        # Worker heartbeat permits a cooperative, non-forced recovery.
        jobs = self.data_dir / "images" / "native-image-jobs.sqlite3"
        try:
            # Tauri on Windows passes a verbatim drive path. pathlib.as_uri()
            # would make its \? prefix a URI authority, which SQLite rejects.
            # Normalize only the drive prefix, retaining read-only mode.
            uri_path = jobs
            raw_path = str(jobs)
            if os.name == "nt" and raw_path.startswith("\\\\?\\") and len(raw_path)>6 and raw_path[5:7]==":\\":
                uri_path = Path(raw_path[4:])
            with image_db_gate(jobs, .4), contextlib.closing(sqlite3.connect(f"{uri_path.as_uri()}?mode=ro", uri=True, timeout=.4)) as db:
                row = db.execute("""SELECT count(*) FROM jobs
                    WHERE state IN ('queued','working','running')""").fetchone()
                if row[0]:
                    return False, "image-jobs-pending"
        except (sqlite3.Error, OSError):
            if strict or not self._worker_idle():
                return False, "image-job-state-unknown"
        return True, ""

    def _checkpoint_image_jobs(self):
        """All DB-owning children are stopped. Back up before WAL recovery."""
        path = self.data_dir / "images" / "native-image-jobs.sqlite3"
        if not path.is_file():
            raise RuntimeError("Image task database disappeared during recovery")
        backup_dir = self.data_dir / "recovery-backups"
        backup_dir.mkdir(parents=True, exist_ok=True)
        backup = backup_dir / ("image-jobs-health-" + time.strftime("%Y%m%d-%H%M%S") + ".sqlite3")
        with contextlib.closing(sqlite3.connect(path, timeout=3)) as source:
            result = source.execute("PRAGMA quick_check").fetchone()
            if not result or result[0] != "ok":
                raise RuntimeError("Image database integrity check failed; no automatic replay")
            with contextlib.closing(sqlite3.connect(backup)) as destination:
                source.backup(destination, pages=128, sleep=.05)
            result = source.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
            if result and result[0]:
                raise RuntimeError("Image database WAL checkpoint stayed busy")
        LOG.warning("Image database recovered with SQLite online backup %s", backup.name)

    def _recover_api_stack(self, cause):
        # Do not restart official PolyStrata or discard its KV cache.
        # First stop new Gateway submissions, then allow Worker to drain.
        self.health_reason = cause
        self._write_status("recovering")
        for role, grace in (("gateway", 12), ("image-worker", 20)):
            self._stop_role(role, grace)
            if self.children[role].poll() is None:
                raise RuntimeError(role + " did not exit cooperatively; recovery deferred")
        self._checkpoint_image_jobs()
        for role in ("image-worker", "gateway"):
            if self.stop.is_set():
                raise RuntimeError("Manual stop requested during health recovery")
            self._start_role(role)
            self.child_restarts[role] += 1
        self.last_recovery = {"role": "api-stack-health", "at": time.time()}
        self.health_reason = ""
        self.health_failures = 0
        self._write_status("running")

    def _manual_eligibility(self):
        try:
            if self.stop.is_set() or self.recovery_quarantined or not all(
                    role in self.children and self.children[role].poll() is None for role in self.roles):
                return False, "stack-not-ready"
            health = _health(self.gateway_port, self.api_key)
            if not health or health.get("status") != "ok" or health.get("active_mutation_requests") != 0:
                return False, "gateway-busy-or-unknown"
            return self._safe_to_recover(health, strict=True)
        except (OSError, ValueError, sqlite3.Error, RuntimeError):
            return False, "state-unknown"

    def _set_gateway_drain(self, enabled):
        conn = http.client.HTTPConnection("127.0.0.1", self.gateway_port, timeout=2)
        try:
            conn.request("POST", "/internal/admin/" + ("drain" if enabled else "resume"),
                         body=b"", headers={"Authorization": "Bearer " + self.upstream_key})
            response = conn.getresponse()
            response.read(4096)
            return response.status == 200
        except (OSError, http.client.HTTPException):
            return False
        finally:
            conn.close()

    def _switch_registered_model(self, name):
        # Only a trusted local launcher-registered filename may be selected.
        # Never accept executable paths, flags, or arbitrary config JSON over HTTP.
        active = self.data_dir / "active-model-config.json"
        prefs_path = self.data_dir / "launcher" / "preferences.json"
        if self.engine != "strata" or self.config != active.resolve():
            raise ValueError("switch requires launcher-managed native config")
        old = model_configs.read_json(active)
        prefs = model_configs.read_json(prefs_path)
        target = model_configs.registered(self.data_dir, name)
        target["idle_unload_s"] = prefs.get("idle_unload_s", 900)
        target["mikuchin_config_file"] = name
        # No outstanding image handoff can exist after the strict drain check.
        # Persist only the model choice after the new process is healthy.
        self._write_status("recovering")
        self._stop_role("official", 45)
        if self.children["official"].poll() is None:
            self.recovery_quarantined = True
            raise RuntimeError("old official process did not stop")
        try:
            model_configs.atomic_json(active, target)
            self._start_role("official")
            latest = model_configs.read_json(prefs_path)
            if latest.get("model_config") != prefs.get("model_config"):
                raise RuntimeError("launcher model preference changed during switch")
            latest["model_config"] = name
            model_configs.atomic_json(prefs_path, latest)
        except (OSError, ValueError, RuntimeError):
            self._stop_role("official", 45)
            if self.children["official"].poll() is None:
                self.recovery_quarantined = True
                raise RuntimeError("candidate process did not stop")
            model_configs.atomic_json(active, old)
            try:
                self._start_role("official")
            except (OSError, ValueError, RuntimeError):
                self.recovery_quarantined = True
                raise
            raise RuntimeError("candidate failed; original model restored")
        self.child_restarts["official"] += 1
        self.last_recovery = {"role": "model-switch", "at": time.time()}
        self.health_reason = ""
        self.health_failures = 0
        self._write_status("running")

    def _manual_reload(self):
        if not self.admin or not self.admin.claim():
            return
        target = self.admin.requested_config()
        # Give the public Gateway's POST response time to leave its admission
        # counter before evaluating strict drain eligibility.
        if target is not None:
            self.stop.wait(.5)
        allowed, reason = self._manual_eligibility()
        if not allowed:
            self.admin.update("blocked", reason)
            return
        if not self._set_gateway_drain(True):
            self._set_gateway_drain(False)
            self.admin.update("blocked", "gateway-drain-not-confirmed")
            return
        allowed, reason = self._manual_eligibility()
        if not allowed:
            self._set_gateway_drain(False)
            self.admin.update("blocked", reason)
            return
        self.admin.update("reloading")
        try:
            if target is None:
                self._recover_api_stack("manual-admin-reload")
            else:
                self._switch_registered_model(target)
                if not self._set_gateway_drain(False):
                    raise RuntimeError("gateway resume not confirmed")
            self.admin.update("done")
        except (OSError, ValueError, sqlite3.Error, RuntimeError) as exc:
            LOG.error("Manual cooperative operation failed: %s", type(exc).__name__)
            self.recovery_quarantined = self.recovery_quarantined or any(
                self.children[role].poll() is not None for role in self.roles)
            if not self.recovery_quarantined:
                self._set_gateway_drain(False)
            self.health_reason = "manual-reload-failed:" + type(exc).__name__
            self._write_status("degraded")
            self.admin.update("failed", self.health_reason)

    def _watch_health(self):
        if self.recovery_quarantined:
            return  # database or cooperative-stop failed after partial shutdown
        if time.monotonic() - self.health_last_probe < 2:
            return
        self.health_last_probe = time.monotonic()
        problem, gateway_health = self._service_problem()
        if not problem:
            if self.health_failures or self.health_reason:
                self.health_failures = 0
                self.health_reason = ""
                self._write_status("running")
            return
        self.health_failures += 1
        self.health_reason = problem
        if self.health_failures < 3:
            return  # avoid restarting for transient port / DB contention
        if time.monotonic() < self.health_retry_after:
            return
        safe, reason = self._safe_to_recover(gateway_health)
        if not safe:
            if self.health_failures == 3 or self.health_failures % 15 == 0:
                LOG.warning("Health degraded: %s; holding recovery: %s", problem, reason)
            self.health_reason = problem + ";blocked:" + reason
            self._write_status("degraded")
            return
        now = time.monotonic()
        while self.health_recoveries and now - self.health_recoveries[0] > 300:
            self.health_recoveries.popleft()
        if len(self.health_recoveries) >= 3:
            self.health_reason = "recovery-rate-limited"
            self.health_retry_after = now + 60
            self._write_status("degraded")
            return
        self.health_recoveries.append(now)
        LOG.warning("Health probe failed %d times (%s); recovering idle API stack",
                    self.health_failures, problem)
        try:
            self._recover_api_stack(problem)
        except (OSError, sqlite3.Error, RuntimeError) as exc:
            LOG.error("Cooperative recovery failed (%s): %s", type(exc).__name__, str(exc))
            self.health_reason = "recovery-failed:" + type(exc).__name__
            # Never allow the crash-only branch to blindly relaunch an
            # intentionally stopped child after a failed WAL checkpoint.
            self.recovery_quarantined = any(
                self.children[role].poll() is not None
                for role in ("gateway", "image-worker"))
            self.health_retry_after = time.monotonic() + 20
            self._write_status("degraded")

    def _check_reset_stop(self):
        if not self.reset_stop.is_set():
            return
        self.reset_stop.clear()
        allowed, reason = self._manual_eligibility()
        drained = False
        try:
            if allowed:
                drained = self._set_gateway_drain(True)
                allowed, reason = self._manual_eligibility() if drained else (False, "drain-not-confirmed")
            if allowed:
                pending = pending_work(self.data_dir)
                if pending:
                    allowed, reason = False, "pending-task:" + pending
        except (OSError, ValueError, sqlite3.Error, RuntimeError):
            allowed, reason = False, "task-state-unknown"
        if not allowed and drained:
            self._set_gateway_drain(False)
        path = self.data_dir / "reset-stop-result.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"allowed": allowed, "reason": reason}), encoding="utf-8")
        os.replace(tmp, path)
        if allowed:
            self.stop.set()

    def _watch(self):
        while not self.stop.wait(.5):
            self._check_reset_stop()
            if self.stop.is_set():
                break
            if self.recovery_quarantined:
                continue  # fail closed; explicit operator intervention required
            for role in self.roles:
                child = self.children[role]
                if child.poll() is None:
                    continue
                LOG.warning("%s exited unexpectedly (code %s)", role, child.returncode)
                now = time.monotonic()
                failures = self.restarts[role]
                while failures and now - failures[0] > 60:
                    failures.popleft()
                failures.append(now)
                if len(failures) > 3:
                    raise RuntimeError(f"{role} crashed more than three times in 60 seconds")
                old_log = self.child_logs.pop(role, None)
                if old_log is not None:
                    old_log.close()
                self.stop.wait(min(len(failures) * .5, 2.0))
                if self.stop.is_set():
                    break
                if role == "official":
                    # A local image owns the GPU exclusively between model
                    # unload and reload. Never re-launch the crashed LLM
                    # into an image job that still owns that GPU lease.
                    if read_state(self.data_dir)["busy"]:
                        self._write_status("waiting-for-gpu")
                    while not self.stop.is_set() and read_state(self.data_dir)["busy"]:
                        self.stop.wait(.25)
                    if self.stop.is_set():
                        break
                self._start_role(role)
                self.child_restarts[role] += 1
                self.last_recovery = {"role": role, "at": time.time()}
                self._write_status("running")
            # All children are still alive, but may be *functionally* dead.
            # Avoid an unbounded restart loop; recovery requires idle proof.
            if not self.stop.is_set() and all(
                    child.poll() is None for child in self.children.values()):
                self._manual_reload()
                self._watch_health()

    def _stop_role(self, role, grace):
        child = self.children.get(role)
        if child is None:
            return
        if child.poll() is None:
            try:
                if child.stdin and not child.stdin.closed:
                    child.stdin.write("STOP\n")
                    child.stdin.flush()
            except (BrokenPipeError, OSError):
                pass
            try:
                child.wait(timeout=grace)
            except subprocess.TimeoutExpired:
                if role == "image-worker":
                    # Provider calls may have been accepted and charged. The
                    # worker keeps its private pipe alive until it finishes;
                    # never terminate/replay the billing-sensitive operation.
                    LOG.error("Image Worker is still executing; leaving it running to finish safely")
                else:
                    LOG.error("%s did not stop gracefully; refusing to kill its process tree", role)
        if child.stdin is not None and child.poll() is not None:
            child.stdin.close()
        handle = self.child_logs.pop(role, None)
        if handle is not None:
            handle.close()

    def run(self):
        if not _is_available(self.upstream_port) or not _is_available(self.gateway_port):
            raise RuntimeError("Development service port already in use; existing service untouched")
        self.data_dir.mkdir(parents=True, exist_ok=True)
        with singleton_lock(self.data_dir / "native-supervisor.lock"):
            self.image_store = ImageJobStore(self.data_dir / "images")
            if self.control_stdin:
                self._watch_stdin()
            try:
                for role in self.roles:
                    self._start_role(role)
                self.admin = ControlServer(self)
                self.admin_thread = threading.Thread(target=self.admin.serve_forever, daemon=True, name="native-admin")
                self.admin_thread.start()
                self._write_status("running")
                LOG.info("Native stack ready at http://127.0.0.1:%d", self.gateway_port)
                self._watch()
            finally:
                self.stop.set()
                if self.admin:
                    self.admin.shutdown()
                    self.admin.server_close()
                    self.admin = None
                self._write_status("stopping")
                for role, seconds in (("gateway", 12), ("image-worker", 300), ("official", 30)):
                    self._stop_role(role, seconds)
                leftovers = [role for role, child in self.children.items() if child.poll() is None]
                if leftovers:
                    # A paid provider request can outlive the normal shutdown grace.
                    # Keep the controlling parent and its private pipes alive until
                    # the worker finishes: never orphan a charged request or claim
                    # a clean STOP before the actual child has exited.
                    LOG.warning("Waiting for active native jobs to finish: %s", leftovers)
                    self._write_status("waiting-for-active-jobs")
                    while leftovers:
                        time.sleep(0.5)
                        leftovers = [role for role, child in self.children.items()
                                     if child.poll() is None]
                self._write_status("stopped")


def main():
    ap = argparse.ArgumentParser(description="Mikuchin Native isolated process supervisor")
    ap.add_argument("--engine", choices=("mock", "strata"), default="mock")
    ap.add_argument("--config", help="Pinned official engine model JSON (for --engine strata)")
    ap.add_argument("--data-dir", required=True, help="Fresh Native storage; never stable Mikuchin chat")
    ap.add_argument("--gateway-port", type=int, default=15249)
    ap.add_argument("--upstream-port", type=int, default=15240)
    ap.add_argument("--startup-timeout", type=int, default=120)
    ap.add_argument("--control-stdin", action="store_true",
                    help="Enable private STOP/EOF pipe; for a parent launcher")
    ap.add_argument("--lan-access", action="store_true",
                    help="Explicitly allow remote access to authenticated Gateway only")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        supervisor = NativeSupervisor(data_dir=args.data_dir, engine=args.engine,
                                      config=args.config, gateway_port=args.gateway_port,
                                      upstream_port=args.upstream_port,
                                      startup_timeout=args.startup_timeout,
                                      control_stdin=args.control_stdin,
                                      lan_access=args.lan_access)
        supervisor.run()
    except KeyboardInterrupt:
        pass
    except (ValueError, RuntimeError, OSError) as exc:
        LOG.error("Native supervisor stopped: %s", str(exc))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
