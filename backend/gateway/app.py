"""Mikuchin-owned Gateway for an UNMODIFIED official PolyStrata HTTP server.

Inference streams through the official HTTP API; new chat, character, lore and
workflow state remains private to Mikuchin. Image tool and visible-answer-budget
semantics are refused until they have faithful adapters.

The Gateway transport and CRUD use the Python stdlib; optional character image
uploads use Pillow in the isolated official Python environment.
"""
from __future__ import annotations

import argparse
import contextlib
import hmac
import http.client
import json
import logging
import os
import re
import sqlite3
import threading
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs
import base64
import io
import zipfile
import tarfile

try:
    from .conversations import ConversationStore, MissingConversation, valid_id
    from .characters import CharacterStore, card_from_tavern
    from .workflows import WorkflowRuntime
    from .lore import search_sources
    from .image_jobs import ImageJobStore, HEALTH_DB_TIMEOUT
    from . import image_providers, chat_providers, model_configs
    from . import gallery
    from . import local_images
    from .gpu_gate import gpu_turn, GPUUnavailable, read_state
    from .request_monitor import RequestMonitor
    from .chat_turn_service import TurnCoordinator
    from .chat_turns import TurnForbidden
    from .reference_library import ReferenceLibrary, MAX_ARCHIVE
    from .video_jobs import VideoJobs
except ImportError:  # unittest discover -s backend/gateway imports app as a top-level module
    from conversations import ConversationStore, MissingConversation, valid_id
    from characters import CharacterStore, card_from_tavern
    from workflows import WorkflowRuntime
    from lore import search_sources
    from image_jobs import ImageJobStore, HEALTH_DB_TIMEOUT
    import image_providers
    import chat_providers
    import model_configs
    import gallery
    import local_images
    from gpu_gate import gpu_turn, GPUUnavailable, read_state
    from request_monitor import RequestMonitor
    from chat_turn_service import TurnCoordinator
    from chat_turns import TurnForbidden
    from reference_library import ReferenceLibrary, MAX_ARCHIVE
    from video_jobs import VideoJobs

LOG = logging.getLogger("mikuchin.gateway")
MAX_BODY_BYTES = 8 * 1024 * 1024
INFERENCE_POSTS = frozenset((
    "/v1/chat/completions", "/v1/messages", "/v1/responses",
    "/v1/images/generations",
))
INFERENCE_GETS = frozenset(("/v1/models", "/models", "/api/models", "/metrics", "/mcp"))
UNPORTED_FIELDS = frozenset((
    "strata_image_tool", "answer_budget_tokens",
))
IMAGE_PATH = re.compile(r"^/v1/images/files/[a-f0-9]{32}\.png$")
SESSIONS = "/v1/strata/sessions"
SAMPLING_DEFAULT = "/v1/strata/sampling-default"
UI_LANGUAGE = "/v1/mikuchin/ui-language"
CHARACTERS = "/v1/strata/characters"
REFERENCE = CHARACTERS + "/reference/"
IMAGE_JOBS = "/v1/mikuchin/image-jobs"
IMAGE_SERVICES = "/v1/mikuchin/image-api-services"
CHAT_SERVICES = "/v1/mikuchin/chat-api-services"
MODEL_CONFIGS = "/v1/mikuchin/model-configs"
IMAGE_MODELS = "/v1/mikuchin/image-models"
LOCAL_IMAGE_MODELS = "/v1/mikuchin/local-image-models"
IMAGE_REFERENCE = "/v1/mikuchin/image-job-reference/"
IMAGE_BATCH_IMPORT = "/v1/mikuchin/image-batch-import"
REFERENCE_LIBRARY = "/v1/mikuchin/reference-library"
VIDEO_JOBS = "/v1/mikuchin/video-jobs"
VIDEO_SERVICE = "/v1/mikuchin/video-api-service"
GALLERY = "/v1/mikuchin/gallery"
GALLERY_THUMB = GALLERY + "/thumb/"
GALLERY_ITEM = GALLERY + "/item"
REQUEST_MONITOR = "/v1/mikuchin/request-monitor"
CHAT_TURNS = "/v1/mikuchin/chat/turns"
CHAT_TURNS_STREAM = CHAT_TURNS + "/stream"
CHAT_TURN_PATH = re.compile(r"^/v1/mikuchin/chat/turns/([a-f0-9]{32})(?:/(approve|cancel))?$")
WEB_ROOT = Path(__file__).resolve().parents[2] / "frontend" / "web"
STATIC_FILE = re.compile(r"^/web/([a-z][a-z0-9_-]{0,80}\.(?:js|css|svg))$")
STATIC_MIME = {"js":"text/javascript; charset=utf-8", "css":"text/css; charset=utf-8",
               "svg":"image/svg+xml", "html":"text/html; charset=utf-8"}


class GatewayServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, *, api_key: str, upstream_key: str,
                 upstream_host: str, upstream_port: int, allowed_origins=(),
                 conversations: ConversationStore | None = None,
                 characters: CharacterStore | None = None,
                 image_jobs: ImageJobStore | None = None,
                 tool_calling_enabled: bool | None = None, video_root=None):
        if not api_key or not upstream_key:
            raise ValueError("Both gateway and upstream API keys are required")
        if upstream_host not in ("127.0.0.1", "::1", "localhost"):
            raise ValueError("The upstream service must be bound to loopback")
        if not 1 <= upstream_port <= 65535:
            raise ValueError("Invalid upstream port")
        self.api_key = api_key
        self.upstream_key = upstream_key
        self.upstream_host = upstream_host
        self.upstream_port = upstream_port
        self.allowed_origins = frozenset(allowed_origins)
        self.conversations = conversations
        self.characters = characters
        self.image_jobs = image_jobs
        self.reference_library = ReferenceLibrary(image_jobs.root.parent / "reference") if image_jobs else None
        self.data_reset = {"generation": "", "full": False}
        if image_jobs is not None:
            try:
                marker = json.loads((image_jobs.root.parent / "data-reset.json").read_text(encoding="utf-8"))
                generation = marker.get("generation", "")
                if isinstance(generation, str) and re.fullmatch(r"[0-9a-f]{32}", generation):
                    self.data_reset = {"generation": generation, "full": marker.get("full") is True}
            except (OSError, ValueError, AttributeError):
                pass
        self.request_monitor = RequestMonitor()
        self.admission_lock = threading.Lock()
        self.admission_draining = False
        self.active_posts = 0
        super().__init__(address, GatewayHandler)
        self.video_jobs = None
        if video_root is not None:
            try:
                self.video_jobs = VideoJobs(video_root, start=True, admission=self)
            except (OSError, sqlite3.Error):
                LOG.warning("Video storage unavailable; core Gateway remains enabled")
        # Read-only state recovery remains available even if the new feature
        # has been disabled after a failed rollout.
        self.chat_turns = (TurnCoordinator(self, image_jobs.root.parent)
                           if image_jobs is not None and characters is not None
                           and conversations is not None else None)
        # Rollout passed isolated real-model/image and browser paid-consent
        # acceptance. Enabled on Native Gateway by default; explicit 0/off
        # remains a fast fail-closed rollback switch for new turns.
        rollout = os.getenv("MIKUCHIN_NATIVE_TOOL_CALLING", "1").strip().lower()
        self.tool_calling_enabled = (rollout not in {"0", "false", "off", "no"}
                                     if tool_calling_enabled is None
                                     else bool(tool_calling_enabled))

    def handle_error(self, request, client_address):
        # Health probes or disconnected clients can close their socket before
        # a reply. Do not flood the log with normal Windows reset tracebacks.
        import sys
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionError, TimeoutError)):
            return
        super().handle_error(request, client_address)

    def server_close(self):
        if self.video_jobs is not None:
            self.video_jobs.close()
        if self.chat_turns is not None:
            self.chat_turns.close()
        super().server_close()


class GatewayHandler(BaseHTTPRequestHandler):
    server: GatewayServer
    protocol_version = "HTTP/1.1"
    server_version = "MikuchinGateway/0.1"

    def log_message(self, fmt, *args):
        # Never log raw request lines: /?q=... can contain chat content, and
        # per-session paths contain private conversation IDs. No headers,
        # query values, prompts, image data or Authorization enter this log.
        path = urlsplit(self.path).path
        if path.startswith(SESSIONS + "/"):
            path = SESSIONS + "/{id}"
        elif path.startswith(REFERENCE):
            path = REFERENCE + "{id}"
        elif path.startswith(IMAGE_REFERENCE):
            path = IMAGE_REFERENCE + "{id}"
        elif path.startswith(GALLERY_THUMB):
            path = GALLERY_THUMB + "{id}"
        elif path.startswith("/v1/images/files/"):
            path = "/v1/images/files/{image}"
        if len(path) > 100:
            path = "{other}"
        status = str(args[1]) if len(args) >= 2 else "unknown"
        # High-frequency successful polls are not useful incident evidence.
        if self.command == "GET" and status == "200" and path in (
                "/health", "/metrics", REQUEST_MONITOR, IMAGE_JOBS):
            return
        LOG.info("client=%s method=%s path=%s status=%s",
                 self.client_address[0], self.command, path, status)

    def _json(self, status: int, data: dict):
        payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self._send_cors_headers()
        self.end_headers()
        self.wfile.write(payload)

    def _send_cors_headers(self):
        origin = self.headers.get("Origin", "")
        if origin and origin in self.server.allowed_origins:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")

    def _error(self, status: int, message: str, code="gateway_error"):
        self.close_connection = True
        self._json(status, {"error": {"message": message, "type": code}})

    def _authorized(self):
        value = self.headers.get("Authorization", "")
        candidate = value[7:] if value.startswith("Bearer ") else ""
        if not candidate or not hmac.compare_digest(candidate, self.server.api_key):
            self._error(401, "Missing or invalid gateway API key", "unauthorized")
            return False
        origin = self.headers.get("Origin", "")
        if origin:
            # Requests from the gateway's own origin are normal; other origins
            # must be explicitly enabled (no wildcard CORS access).
            same_origin = (urlsplit(origin).netloc.lower() ==
                           self.headers.get("Host", "").lower())
            if not same_origin and origin not in self.server.allowed_origins:
                self._error(403, "Cross-origin request not permitted", "forbidden")
                return False
        return True

    def _local_model_admin(self, message="本地模型导入仅允许服务器本机浏览器操作"):
        """Host-only import of model paths; reverse-proxied clients forbidden.

        Ordinary Bearer auth deliberately cannot register local executable
        capabilities. Existing runtime executable/flags are trusted and reused.
        """
        from ipaddress import ip_address
        host=self.headers.get("Host","")
        origin=self.headers.get("Origin","")
        try:
            parsed=urlsplit("http://"+host)
            orig=urlsplit(origin)
            host_name=(parsed.hostname or "").lower()
            host_port=parsed.port or 80
            allowed_names=("127.0.0.1","localhost","::1")
            peer=ip_address(self.client_address[0]).is_loopback
            allowed=(peer and host_name in allowed_names and
                     host_port==self.server.server_port and
                     orig.scheme=="http" and
                     (orig.hostname or "").lower()==host_name and
                     (orig.port or 80)==host_port)
        except (ValueError,TypeError):
            allowed=False
        if any(self.headers.get(h) for h in (
             "CF-Connecting-IP","CF-Ray","X-Forwarded-For",
             "X-Forwarded-Host","X-Real-IP","Forwarded")):
            allowed=False
        if not allowed:
            self._error(403,message,"local_only")
        return allowed

    def do_OPTIONS(self):
        origin = self.headers.get("Origin", "")
        requested = self.headers.get("Access-Control-Request-Method", "")
        if origin in self.server.allowed_origins and requested in ("GET", "POST"):
            self.send_response(204)
            self._send_cors_headers()
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Mikuchin-Data-Generation")
            self.send_header("Content-Length", "0")
            self.end_headers()
        else:
            self._error(403, "Cross-origin requests are disabled by default", "forbidden")

    def do_GET(self):
        # Public browser shell; all APIs, generated images and session data
        # remain behind the existing Bearer/Origin gate below.
        static_path = urlsplit(self.path).path
        if static_path in ("/", "/index.html", "/monitor.html", "/api-spec.html") or STATIC_FILE.fullmatch(static_path):
            self._serve_static(static_path)
            return
        if not self._authorized():
            return
        if not self.path.startswith("/") or self.path.startswith("//"):
            self._error(400, "Invalid request target")
            return
        path = urlsplit(self.path).path
        match = CHAT_TURN_PATH.fullmatch(path)
        if path == REFERENCE_LIBRARY or path.startswith(REFERENCE_LIBRARY + "/"):
            self._handle_reference_library_get(path)
            return
        if path in (VIDEO_JOBS, VIDEO_SERVICE) or path.startswith(VIDEO_JOBS + "/"):
            self._handle_video(path)
            return
        if match and match.group(2) is None:
            self._handle_chat_turn_get(match.group(1))
            return
        if path in (GALLERY,GALLERY_ITEM) or path.startswith(GALLERY_THUMB):
            self._handle_gallery_get(path)
            return
        if path == MODEL_CONFIGS or path.startswith(MODEL_CONFIGS + "/"):
            self._handle_model_configs(path)
            return
        if path == CHAT_SERVICES:
            self._handle_chat_services()
            return
        if path in (IMAGE_JOBS,IMAGE_SERVICES,IMAGE_MODELS) or path.startswith(IMAGE_REFERENCE):
            self._handle_image_get(path)
            return
        if path == CHARACTERS or path.startswith(REFERENCE):
            self._handle_character_get(path)
            return
        if path == SESSIONS or path.startswith(SESSIONS + "/") or path in (SAMPLING_DEFAULT, UI_LANGUAGE):
            self._handle_private("GET", path)
            return
        if path == "/internal/live":
            self._json(200, {"status": "ok", "component": "mikuchin-gateway"})
            return
        if path == "/health":
            upstream_health = {}
            try:
                conn = http.client.HTTPConnection(self.server.upstream_host,
                                                  self.server.upstream_port, timeout=.6)
                try:
                    conn.request("GET", "/health", headers={
                        "Authorization": "Bearer " + self.server.upstream_key})
                    response = conn.getresponse()
                    reachable = response.status == 200
                    body = response.read(32768)
                    if reachable:
                        upstream_health = json.loads(body)
                finally:
                    conn.close()
            except (OSError, TimeoutError, http.client.HTTPException, ValueError):
                reachable = False
            image_catalog = []
            degraded_components = []
            worker_ready = False
            image_activity = {"running": None, "drafts": None, "phase": "unknown"}
            if self.server.image_jobs is not None:
                try:
                    image_catalog = (image_providers.catalog(self.server.image_jobs) +
                                     local_images.catalog(self.server.image_jobs)[0])
                except Exception:
                    degraded_components.append("image_catalog")
                try:
                    worker_ready = self.server.image_jobs.worker_healthy(timeout=HEALTH_DB_TIMEOUT)
                    image_activity = self.server.image_jobs.activity(timeout=HEALTH_DB_TIMEOUT)
                except Exception:
                    degraded_components.append("image_job_store")
            if not worker_ready:
                degraded_components.append("image_worker")
            self._json(200 if reachable else 503, {
                "status": "ok" if reachable and not degraded_components else "degraded",
                "degraded_components": sorted(set(degraded_components)),
                # Active inference is separate from the independent image pool.
                # The Supervisor must not interrupt a streaming reply.
                "active_inference_requests": self.server.request_monitor.snapshot()["active"],
                "active_mutation_requests": self.server.active_posts,
                "admin_draining": self.server.admission_draining,
                "data_reset": self.server.data_reset,
                "component": "mikuchin-gateway", "official_polystrata_reachable": reachable,
                "official_polystrata_release": "v0.2.20-poly.18",
                "model": str(upstream_health.get("model") or "official-polystrata")[:180],
                # None is intentional when the upstream lacks a loaded flag:
                # never misreport an unknown model as idle-unloaded.
                "official_model_loaded": (upstream_health.get("loaded")
                                         if isinstance(upstream_health.get("loaded"), bool)
                                         else None),
                "max_context": upstream_health.get("max_context") or 0,
                "images": bool(upstream_health.get("images")),
                "image_generation": any(x.get("available") for x in image_catalog),
                "video_generation": self.server.video_jobs is not None,
                # Image Studio can submit jobs to the independent Worker, but
                # chat-triggered generation is a *different* contract. Never
                # advertise it until the Gateway can orchestrate the tool and
                # send its generated image back to the LLM for follow-up.
                "chat_image_tool": False,
                # Explicit per-user-action chat image jobs (not an LLM tool).
                # No hidden paid submissions during ordinary text responses.
                "chat_image_jobs": bool(self.server.image_jobs),
                # Image Studio capabilities do not imply model-driven tools.
                "chat_api_services": bool(self.server.chat_turns and self.server.tool_calling_enabled),
                "chat_tool_calling": bool(reachable and self.server.tool_calling_enabled
                                          and self.server.chat_turns),
                # The official engine counts thinking and answer together in
                # max_tokens. The previous Mikuchin answer_budget_tokens cap
                # applies to visible answer tokens alone; substituting
                # max_tokens would silently violate that contract.
                "answer_budget_tokens": False,
                # Pinned official PolyStrata can execute opt-in strata_mcp
                # tools. GET /mcp remains behind Gateway authentication.
                "chat_mcp": reachable,
                "image_worker_ready": worker_ready,
                "native_gpu": (read_state(self.server.image_jobs.root.parent)
                               if self.server.image_jobs else {"busy": False, "phase": "idle"}),
                "native_image_jobs": image_activity,
                "native_upscaler_ready": bool(self.server.image_jobs and
                                              local_images.upscaler_ready(self.server.image_jobs)),
            })
            return
        if path == REQUEST_MONITOR:
            self._json(200, self.server.request_monitor.snapshot())
            return
        if path not in INFERENCE_GETS and not IMAGE_PATH.fullmatch(path):
            self._error(404, "Endpoint is not yet available on the native gateway", "not_found")
            return
        if IMAGE_PATH.fullmatch(path) and self.server.image_jobs:
            ident=path[len("/v1/images/files/"):-4]
            try:
                file=gallery._file(self.server.image_jobs,ident)
                if file.is_file():
                    gallery.detail(self.server.image_jobs,ident)  # indexed, not arbitrary local file
                    self._binary("image/png",file.read_bytes())
                    return
            except (gallery.GalleryError,ValueError,OSError):
                pass
        self._proxy("GET")

    def _serve_static(self, path):
        if path in ("/", "/index.html"):
            name = "index.html"
        elif path == "/monitor.html":
            name = "monitor.html"
        elif path == "/api-spec.html":
            name = "api-spec.html"
        else:
            match = STATIC_FILE.fullmatch(path)
            if match is None:
                self._error(404, "Unknown static asset", "not_found")
                return
            name = match.group(1)
        file = WEB_ROOT / name
        if not file.is_file() or file.is_symlink():
            self._error(404, "Static asset not found", "not_found")
            return
        try:
            if file.stat().st_size > 2 * 1024 * 1024:
                self._error(413, "Static asset too large", "invalid_asset")
                return
            data = file.read_bytes()
        except OSError:
            self._error(503, "Static asset unavailable", "unavailable")
            return
        content_type = STATIC_MIME[file.suffix.lstrip(".")]
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        # Only the Supervisor knows the private upstream credential. This
        # command is not exposed by the public Gateway API credential.
        if self.path in ("/internal/admin/drain", "/internal/admin/resume"):
            auth = self.headers.get("Authorization", "")
            local = (self.client_address[0] == "127.0.0.1" and
                     self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}" and
                     not any(self.headers.get(h) for h in ("Origin", "Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Real-IP", "CF-Connecting-IP", "CF-Ray")))
            if not local or not hmac.compare_digest(auth, "Bearer " + self.server.upstream_key):
                self._error(403, "Private supervisor control only", "forbidden")
                return
            if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Length", "0") != "0":
                self._error(400, "Empty body required")
                return
            with self.server.admission_lock:
                blocked = self.path.endswith("/drain") and self.server.active_posts != 0
                if not blocked:
                    self.server.admission_draining = self.path.endswith("/drain")
            self._json(409 if blocked else 200, {"accepted": not blocked})
            return
        if (urlsplit(self.path).path == SESSIONS and self.server.data_reset["generation"]
                and (self.headers.get("Origin") or self.headers.get("Sec-Fetch-Mode"))
                and self.headers.get("X-Mikuchin-Data-Generation") != self.server.data_reset["generation"]):
            if not self._authorized():
                return
            self._error(409, "User data was reset; reload this client before saving", "data_reset")
            return
        with self.server.admission_lock:
            blocked = self.server.admission_draining
            if not blocked:
                self.server.active_posts += 1
        if blocked:
            self._error(503, "API stack is being safely reloaded", "maintenance")
            return
        try:
            self._do_post()
        finally:
            with self.server.admission_lock:
                self.server.active_posts -= 1

    def _do_post(self):
        if not self._authorized():
            return
        if not self.path.startswith("/") or self.path.startswith("//"):
            self._error(400, "Invalid request target")
            return
        path = urlsplit(self.path).path
        if path == IMAGE_BATCH_IMPORT:
            self._handle_image_batch_import()
            return
        if path in (REFERENCE_LIBRARY + "/install", REFERENCE_LIBRARY + "/import",
                    REFERENCE_LIBRARY + "/select"):
            self._handle_reference_library_post(path)
            return
        private = (path == SESSIONS or path.startswith(SESSIONS + "/")
                   or path in (SAMPLING_DEFAULT, UI_LANGUAGE) or path == CHARACTERS
                   or path in (IMAGE_JOBS,IMAGE_SERVICES,CHAT_SERVICES,MODEL_CONFIGS,LOCAL_IMAGE_MODELS,GALLERY,CHAT_TURNS,VIDEO_JOBS,VIDEO_SERVICE,
                               CHAT_TURNS_STREAM)
                   or bool(CHAT_TURN_PATH.fullmatch(path)))
        if path not in INFERENCE_POSTS and not private:
            self._error(404, "Endpoint is not yet available on the native gateway", "not_found")
            return
        if self.headers.get("Transfer-Encoding"):
            self._error(411, "Chunked request bodies are not supported yet")
            return
        raw_length = self.headers.get("Content-Length", "")
        try:
            size = int(raw_length)
        except ValueError:
            self._error(411, "Content-Length is required")
            return
        if size < 0 or size > MAX_BODY_BYTES:
            self._error(413, "Request body exceeds gateway limit")
            return
        body = self.rfile.read(size)
        if len(body) != size:
            self._error(400, "Incomplete request body")
            return
        try:
            request = json.loads(body, parse_constant=lambda x: (_ for _ in ()).throw(
                ValueError("Non-finite JSON numbers are not permitted")))
        except (ValueError, UnicodeDecodeError):
            self._error(400, "Expected a JSON request body")
            return
        if not isinstance(request, dict):
            self._error(400, "Expected a JSON object")
            return
        if private:
            if path == CHAT_TURNS_STREAM:
                self._handle_chat_turn_stream(request)
            elif path == CHAT_TURNS or CHAT_TURN_PATH.fullmatch(path):
                self._handle_chat_turn_post(path, request)
            elif path == GALLERY:
                self._handle_gallery_post(request)
            elif path == MODEL_CONFIGS:
                self._handle_model_configs(path, request)
            elif path == CHAT_SERVICES:
                self._handle_chat_services(request)
            elif path in (IMAGE_JOBS,IMAGE_SERVICES):
                self._handle_image_post(path,request)
            elif path in (VIDEO_JOBS,VIDEO_SERVICE):
                self._handle_video(path,request)
            elif path == LOCAL_IMAGE_MODELS:
                if self._local_model_admin():
                    self._handle_local_image_model_post(request)
            elif path == CHARACTERS:
                self._handle_character_post(request)
            else:
                self._handle_private("POST", path, request)
            return
        # The Image Studio's prompt editor explicitly sends
        # strata_image_tool:false to opt OUT of a tool call. That is safe and
        # must not be confused with requesting an unported image tool.
        # Strip this Mikuchin-only hint rather than passing it upstream.
        if request.get("strata_image_tool") is False:
            request.pop("strata_image_tool")
        unsupported = sorted(UNPORTED_FIELDS.intersection(request))
        if unsupported:
            self._error(501,
                        "Mikuchin semantics not yet ported: " + ", ".join(unsupported),
                        "feature_not_ported")
            return
        # The UI transmits the entire context each turn. These two fields are
        # application metadata, not a native KV snapshot or hidden engine state.
        if "strata_session_id" in request:
            try:
                valid_id(request.pop("strata_session_id"))
            except ValueError as exc:
                self._error(400, str(exc), "invalid_session")
                return
        if "mikuchin_stateless" in request:
            if request.pop("mikuchin_stateless") is not True:
                self._error(400, "mikuchin_stateless must be true", "invalid_request")
                return
        body = json.dumps(request, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self._proxy("POST", body)

    def _handle_video(self, path, request=None):
        jobs=self.server.video_jobs
        if jobs is None:
            self._error(503,"Video API module unavailable","unavailable")
            return
        try:
            if path==VIDEO_SERVICE:
                if request is None:
                    self._json(200,{"service":jobs.service(),"services":jobs.services()})
                elif request.get("action")=="discover":
                    self._json(200,jobs.discover_models(request))
                elif request.get("action")=="delete":
                    self._json(200,jobs.delete_service(request.get("id")))
                else:
                    self._json(200,{"service":jobs.save_service(request),"services":jobs.services()})
            elif path==VIDEO_JOBS:
                if request is None:
                    query=parse_qs(urlsplit(self.path).query)
                    result={"job":jobs.detail(query["id"][0])} if query.get("id") else {"jobs":jobs.listing(completed=query.get("completed")==["1"])}
                elif request.get("action")=="submit":
                    result={"job":jobs.submit(request)}
                elif request.get("action")=="save_draft":
                    result={"job":jobs.save_draft(request)}
                elif request.get("action")=="queue_drafts":
                    result=jobs.queue_drafts(request.get("ids"))
                else:
                    result=jobs.action(request)
                self._json(200,result)
            elif request is None:
                match=re.fullmatch(VIDEO_JOBS+r"/(content|reference|last-frame|ref-[1-9])/([a-f0-9]{32})",path)
                if not match:
                    self._error(404,"Video resource not found","not_found")
                    return
                reference=match[1]!="content"
                file=jobs.media(match[2],reference,last=match[1]=="last-frame",ref_index=int(match[1][4:]) if match[1].startswith("ref-") else None)
                with file.open("rb") as stream:
                    size=os.fstat(stream.fileno()).st_size
                    self.send_response(200)
                    self.send_header("Content-Type","image/jpeg" if reference else "video/mp4")
                    self.send_header("Content-Length",str(size))
                    self.send_header("Cache-Control","private, no-store")
                    self.send_header("X-Content-Type-Options","nosniff")
                    self._send_cors_headers()
                    self.end_headers()
                    try:
                        while chunk:=stream.read(256*1024):
                            self.wfile.write(chunk)
                    except (ConnectionError,TimeoutError):
                        self.close_connection=True
            else:
                self._error(404,"Video resource not found","not_found")
        except (ValueError,TypeError,OverflowError) as exc:
            self._error(400,str(exc),"invalid_video_request")
        except (OSError,sqlite3.Error):
            LOG.warning("Video storage unavailable")
            self._error(503,"Video storage unavailable","unavailable")

    def _handle_reference_library_get(self, path):
        lib = self.server.reference_library
        if lib is None:
            self._error(503, "Reference library unavailable", "unavailable")
            return
        try:
            if path == REFERENCE_LIBRARY:
                self._json(200, lib.status())
            elif path == REFERENCE_LIBRARY + "/search":
                params = parse_qs(urlsplit(self.path).query)
                kind = params.get("type", ["pose"])[0]
                q = params.get("q", [""])[0][:200]
                category = params.get("category", [""])[0][:100]
                page = int(params.get("page", ["1"])[0])
                if kind not in ("pose", "costume", "portrait") or not 1 <= page <= 1000:
                    raise ValueError("Invalid search parameters")
                first = params.get("first", [""])[0]
                second = params.get("second", [""])[0]
                tags = params.get("tag", [])
                if (len(first)>240 or len(second)>240 or len(tags)>100
                        or any(not t or len(t)>240 for t in tags)
                        or (kind!="costume" and tags) or (kind=="costume" and second)):
                    raise ValueError("Invalid facet parameters")
                self._json(200, lib.search(kind, q, category, page, first, second, tags))
            else:
                match = re.fullmatch(REFERENCE_LIBRARY + r"/(thumb|image)/([a-f0-9]{32})", path)
                if not match:
                    self._error(404, "Unknown reference endpoint", "not_found")
                    return
                data, mime = lib.image(match[2], match[1] == "thumb")
                self._binary(mime, data)
        except (OSError, ValueError, KeyError):
            self._error(400, "Reference material unavailable or invalid", "invalid_reference")

    def _handle_reference_library_post(self, path):
        lib = self.server.reference_library
        if lib is None:
            self._error(503, "Reference library unavailable", "unavailable")
            return
        admin = path != REFERENCE_LIBRARY + "/select"
        if admin and not self._local_model_admin():
            self.close_connection = True
            return
        if self.headers.get("Transfer-Encoding"):
            self._error(411, "Content-Length required")
            self.close_connection = True
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if path.endswith("/install"):
                if not 0 <= size <= 2048:
                    raise ValueError("Invalid download options")
                options = json.loads(self.rfile.read(size)) if size else {}
                if not isinstance(options, dict) or set(options) - {"proxy_url"}:
                    raise ValueError("Invalid download options")
                # Keep the mutation lease after the short HTTP request ends.
                # A browser refresh/disconnect must not stop installation,
                # nor may the supervisor reload while it is committing.
                server = self.server
                def release_install():
                    with server.admission_lock:
                        server.active_posts -= 1
                with server.admission_lock:
                    server.active_posts += 1
                try:
                    lib.start_install(release_install, proxy_url=options.get("proxy_url", ""))
                except BaseException:
                    release_install()
                    raise
                self._json(202, {"accepted": True, **lib.status()})
            elif path.endswith("/import"):
                if not 0 < size <= MAX_ARCHIVE:
                    raise ValueError("Invalid ZIP size")
                self._json(200, lib.install(self.rfile, size))
            else:
                if not 0 < size <= 8192:
                    raise ValueError("Invalid selection")
                payload = json.loads(self.rfile.read(size))
                ids = payload.get("ids") if isinstance(payload, dict) else None
                if (not isinstance(ids, list) or not 1 <= len(ids) <= 8
                        or any(not isinstance(x, str) or not re.fullmatch(r"[a-f0-9]{32}", x) for x in ids)):
                    raise ValueError("Invalid selection")
                from PIL import Image, ImageOps
                assets = []
                with lib.lock:
                    for ident in ids:
                        entry = lib.entry(ident)
                        raw, mime = lib.image(ident)
                        with Image.open(io.BytesIO(raw)) as image:
                            if image.width * image.height > 16_000_000:
                                raise ValueError("Image too large")
                            image = ImageOps.exif_transpose(image)
                            image.thumbnail((2048, 2048))
                            out = io.BytesIO()
                            image.convert("RGB").save(out, "JPEG", quality=92)
                        encoded = "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode("ascii")
                        asset = self.server.image_jobs._store_ref(encoded)
                        assets.append({"id": asset, "name": entry["name"],
                                       "type": entry["type"], "prompt": entry["prompt"]})
                self._json(200, {"assets": assets})
        except (ValueError, OSError, KeyError, TypeError, zipfile.BadZipFile) as exc:
            self.close_connection = True
            LOG.warning("Reference library operation failed: %s", type(exc).__name__)
            detail = lib.status().get("progress", {}).get("error") if admin else None
            if str(exc) == "Reference installation already running":
                self._error(409, "素材库正在安装，请查看进度", "reference_busy")
            else:
                self._error(400, detail or "Reference operation failed; previous library preserved", "invalid_reference")

    def do_DELETE(self):
        if not self._authorized():
            return
        if not self.path.startswith("/") or self.path.startswith("//"):
            self._error(400, "Invalid request target")
            return
        path = urlsplit(self.path).path
        if path.startswith(SESSIONS + "/"):
            self._handle_private("DELETE", path)
        else:
            self._error(404, "Endpoint not found", "not_found")

    def _handle_chat_turn_get(self, turn_id):
        if not self.server.chat_turns:
            self._error(503,"Native image tool turns are unavailable","unavailable")
            return
        from urllib.parse import parse_qs
        query = parse_qs(urlsplit(self.path).query)
        session_id = query.get("session_id",[None])[0]
        try:
            result = self.server.chat_turns.get(session_id,turn_id)
            if result is None:
                self._error(404,"Turn not found in this session","not_found")
            else:
                self._json(200,result)
        except (TurnForbidden,ValueError):
            self._error(404,"Turn not found in this session","not_found")
        except (sqlite3.Error,OSError):
            LOG.exception("native tool turn read failed")
            self._error(503,"Native tool turn storage unavailable","unavailable")

    def _handle_chat_turn_stream(self,request):
        service=self.server.chat_turns
        if service is None or not self.server.tool_calling_enabled:
            self._error(503,"Native image tool calling is unavailable","feature_disabled")
            return
        try:
            service._validate(request)
        except (ValueError,TypeError) as exc:
            self._error(400,str(exc)[:160],"invalid_request")
            return
        self.send_response(200)
        self.send_header("Content-Type","text/event-stream; charset=utf-8")
        self.send_header("Cache-Control","no-store, no-transform")
        self.send_header("Connection","close")
        self.send_header("X-Content-Type-Options","nosniff")
        self.end_headers()
        self.close_connection=True
        delivered=True
        def publish(obj):
            nonlocal delivered
            if not delivered:return
            try:
                raw=("data: "+json.dumps(obj,ensure_ascii=False,allow_nan=False)+
                     "\n\n").encode("utf-8")
                self.wfile.write(raw)
                self.wfile.flush()
            except (BrokenPipeError,ConnectionError,OSError):
                delivered=False
        publish({"type":"started"})
        try:
            result=service.submit(request,on_delta=lambda delta:
                publish({"type":"delta",**delta}))
            publish({"type":"done","turn":result})
        except (sqlite3.Error,OSError,ValueError,TypeError):
            LOG.exception("native tool streaming turn failed")
            publish({"type":"error","message":"模型工具状态保存失败；请只读查询本次任务"})
        finally:
            publish({"type":"end"})

    def _handle_chat_turn_post(self, path, request):
        if not self.server.chat_turns:
            self._error(503,"Native image tool turns are unavailable","unavailable")
            return
        match = CHAT_TURN_PATH.fullmatch(path)
        if not match and path != CHAT_TURNS:
            self._error(404,"Unknown turn endpoint","not_found")
            return
        if not self.server.tool_calling_enabled and (path == CHAT_TURNS or
                                                     (match and match.group(2)=="approve")):
            self._error(503,"Model image tool calling is disabled","feature_disabled")
            return
        try:
            service=self.server.chat_turns
            if path == CHAT_TURNS:
                result=service.submit(request)
            else:
                turn_id,action=match.groups()
                session_id=request.get("session_id")
                if action=="approve":
                    result=service.approve(session_id,turn_id,request.get("approval_token"))
                elif action=="cancel":
                    result=service.cancel(session_id,turn_id)
                else:
                    self._error(405,"Unsupported turn action","invalid_request")
                    return
            if result is None:
                self._error(404,"Turn not found in this session","not_found")
            else:
                self._json(200,result)
        except TurnForbidden:
            self._error(404,"Turn not found in this session","not_found")
        except (ValueError,TypeError,OverflowError) as exc:
            # Never echo untrusted tool arguments, model response, or keys.
            self._error(400,str(exc)[:160],"invalid_request")
        except (sqlite3.Error,OSError):
            LOG.exception("native tool turn storage failed")
            self._error(503,"Native tool turn storage unavailable","unavailable")

    def _handle_private(self, method, path, request=None):
        store = self.server.conversations
        if store is None:
            self._error(503, "Native conversation store is not configured", "unavailable")
            return
        try:
            if path == UI_LANGUAGE:
                if method == "GET":
                    result = store.ui_language()
                elif method == "POST":
                    result = store.save_ui_language(request.get("language"))
                else:
                    self._error(405, "Method not allowed")
                    return
            elif path == SAMPLING_DEFAULT:
                if method == "GET":
                    result = {"sampling": store.default_sampling()}
                elif method == "POST":
                    result = store.save_default_sampling(request.get("sampling"))
                else:
                    self._error(405, "Method not allowed")
                    return
            elif path == SESSIONS:
                if method == "GET":
                    result = {"sessions": store.listing()}
                elif method == "POST":
                    result = store.save_messages(request.get("id"), request.get("web_messages"))
                else:
                    self._error(405, "Method not allowed")
                    return
            elif path.startswith(SESSIONS + "/"):
                ident = path[len(SESSIONS) + 1:]
                if method == "GET":
                    result = store.get(ident)
                elif method == "POST":
                    if request.get("action") == "lock_kv":
                        self._error(410, "Manual KV locking has been retired", "feature_retired")
                        return
                    if request.get("action")=="chat_profile" and request.get("chat_profile")!="local":
                        if not self.server.chat_turns:raise ValueError("Native chat services unavailable")
                        chat_providers.resolve(self.server.chat_turns.store.path.parent,{"id":request.get("chat_profile"),"revision":request.get("chat_revision")})
                    result = store.change(ident, request.get("action"), request)
                elif method == "DELETE":
                    result = store.delete(ident)
                    if self.server.characters:
                        self.server.characters.forget_session(ident)
                else:
                    self._error(405, "Method not allowed")
                    return
            else:
                self._error(404, "Endpoint not found", "not_found")
                return
            self._json(200, result)
        except MissingConversation:
            self._error(404, "Conversation not found", "not_found")
        except (ValueError, TypeError, OverflowError) as exc:
            self._error(400, str(exc), "invalid_request")
        except (sqlite3.Error, OSError):
            LOG.exception("native conversation store failed")
            self._error(503, "Native conversation store is unavailable", "unavailable")

    def _handle_character_get(self, path):
        cards = self.server.characters
        if cards is None:
            self._error(503, "Native character store is not configured", "unavailable")
            return
        try:
            if path == CHARACTERS:
                self._json(200, cards.snapshot())
                return
            if not path.startswith(REFERENCE):
                self._error(404, "Character resource not found", "not_found")
                return
            reference = cards.image_file(path[len(REFERENCE):])
            if reference is None:
                self._error(404, "Character reference image not found", "not_found")
                return
            payload = reference.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "private, no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self._send_cors_headers()
            self.end_headers()
            self.wfile.write(payload)
        except (ValueError, TypeError) as exc:
            self._error(400, str(exc), "invalid_request")
        except (sqlite3.Error, OSError):
            LOG.exception("native character read failed")
            self._error(503, "Native character store is unavailable", "unavailable")

    def _handle_character_post(self, req):
        cards = self.server.characters
        sessions = self.server.conversations
        if cards is None or sessions is None:
            self._error(503, "Native character/session store is not configured", "unavailable")
            return
        try:
            action = req.get("action")
            if action == "save":
                result = {"card": cards.save(req.get("card"))}
            elif action == "import":
                result = {"card": cards.save(card_from_tavern(req.get("card")))}
            elif action == "delete":
                cards.remove(req.get("id"))
                result = {"deleted": True}
            elif action == "assign":
                ident = valid_id(req.get("session_id"))
                if sessions.has_messages(ident):
                    raise ValueError("角色只能在空白新会话中选择")
                cards.assign(ident, req.get("card_id"))
                result = {"saved": True}
            elif action == "reference_upload":
                result = {"card": cards.upload_reference(req.get("id"), req.get("data"))}
            elif action == "reference_remove":
                result = {"card": cards.remove_reference(req.get("id"))}
            elif action == "global":
                api = image_providers.catalog(self.server.image_jobs)
                models, loras = local_images.catalog(self.server.image_jobs)
                choices = {item["id"]: item for item in (api + models) if item["available"]}
                # Character/persona settings remain editable even when no
                # image provider has been configured on this fresh device.
                if not choices:
                    choices["default"] = {"family":"qwen_turbo","max_side":1024,
                                          "upscale_available":False,"available":True}
                result = {"global": cards.set_global(req.get("global"),
                    allowed_image_profiles=set(choices),
                    image_profile_configs={item_id: {
                        "family": item["family"], "max_side": item["max_side"],
                        "sizes": item.get("sizes","all"),
                        "available_loras": {l["id"] for l in loras if l["available"]},
                        "upscale_available": item.get("upscale_available",False)}
                        for item_id,item in choices.items()})}
            elif action in ("inspect_workflow", "prepare_workflow", "commit_workflow"):
                workflow = WorkflowRuntime(cards)
                if action == "inspect_workflow":
                    result = workflow.inspect(req.get("card_id"))
                elif action == "prepare_workflow":
                    ident = valid_id(req.get("session_id"))
                    result = workflow.prepare(ident, req.get("first_user_turn"))
                else:
                    ident = valid_id(req.get("session_id"))
                    result = workflow.commit(ident)
            elif action in ("retrieve", "test_retrieve"):
                query = req.get("query", "")
                if not isinstance(query, str) or len(query) > 4000:
                    raise ValueError("query must be text up to 4000 characters")
                card = cards.get(req.get("card_id")) if action == "test_retrieve" else (
                    cards.assigned_card(valid_id(req.get("session_id"))))
                result = search_sources(card.get("sources", []), query) if card else {
                    "snippets": [], "scanned_files": 0, "errors": [], "elapsed_ms": 0}
            else:
                raise ValueError("unknown character action")
            self._json(200, result)
        except (ValueError, TypeError, OverflowError) as exc:
            self._error(400, str(exc), "invalid_request")
        except (sqlite3.Error, OSError):
            LOG.exception("native character operation failed")
            self._error(503, "Native character store is unavailable", "unavailable")

    def _binary(self, mime, raw):
        self.send_response(200)
        self.send_header("Content-Type",mime)
        self.send_header("Content-Length",str(len(raw)))
        self.send_header("Cache-Control","private, no-store")
        self.send_header("X-Content-Type-Options","nosniff")
        self._send_cors_headers()
        self.end_headers()
        self.wfile.write(raw)

    def _handle_model_configs(self, path, request=None):
        if self.server.image_jobs is None:
            self._error(503, "Native model configuration unavailable")
            return
        root = self.server.image_jobs.root.parent
        try:
            if request is None and path == MODEL_CONFIGS:
                self._json(200, model_configs.catalog(root))
                return
            if request is not None:
                if set(request) != {"config"}: raise ValueError("invalid model selection")
                model_configs.registered(root, request["config"])
                admin_path = "/admin/switch-model"
                method = "POST"
                body = json.dumps(request).encode("utf-8")
            else:
                ident = path[len(MODEL_CONFIGS)+1:]
                if not re.fullmatch(r"[a-f0-9]{32}", ident): raise ValueError("invalid operation")
                admin_path = "/admin/operations/" + ident
                method = "GET"
                body = None
            status = model_configs.read_json(root / "supervisor-status.json")
            port = status.get("admin_port")
            if type(port) is not int or not 1024 <= port <= 65535: raise ValueError("supervisor unavailable")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=4)
            try:
                conn.request(method, admin_path, body=body, headers={"Authorization":"Bearer "+self.server.api_key})
                response = conn.getresponse()
                data = json.loads(response.read(65536))
                self._json(response.status, data)
            finally:
                conn.close()
        except (ValueError, TypeError):
            self._error(400, "Invalid model configuration or operation")
        except (OSError, http.client.HTTPException):
            self._error(503, "Model switching service unavailable")

    def _handle_chat_services(self,request=None):
        service=self.server.chat_turns
        if service is None:
            self._error(503,"Native chat services unavailable","unavailable")
            return
        root=service.store.path.parent
        try:
            if request is None:result={"services":chat_providers.listing(root)}
            elif request.get("action")=="save":result={"service":chat_providers.save(root,request.get("service"))}
            elif request.get("action")=="discover":result=chat_providers.discover(root,request.get("connection"))
            elif request.get("action")=="delete":
                chat_providers.delete(root,request.get("id"));result={"deleted":True}
            else:raise ValueError("Unknown chat service action")
            self._json(200,result)
        except (ValueError,TypeError,OverflowError) as exc:
            self._error(400,str(exc)[:160],"invalid_request")
        except (OSError,sqlite3.Error):
            self._error(503,"Native chat service registry unavailable","unavailable")

    def _handle_image_get(self,path):
        jobs=self.server.image_jobs
        if jobs is None:
            self._error(503,"Native image task worker is not configured","unavailable")
            return
        try:
            if path == IMAGE_SERVICES:
                self._json(200,{"services":image_providers.list_services(jobs)})
            elif path == IMAGE_MODELS:
                models, loras = local_images.catalog(jobs)
                api = image_providers.catalog(jobs)
                for item in api:
                    item["upscale_available"] = local_images.upscaler_ready(jobs)
                self._json(200,{"models":models + api,"loras":loras})
            elif path == IMAGE_JOBS:
                from urllib.parse import parse_qs
                query=parse_qs(urlsplit(self.path).query)
                ident=query.get("id",[None])[0]
                kind=query.get("kind",[None])[0]
                session_id=query.get("session_id",[None])[0]
                image_id=query.get("image_id",[None])[0]
                if image_id is not None:
                    self._json(200,jobs.for_image(image_id))
                else:
                    self._json(200,jobs.listing(ident,kind=kind,session_id=session_id,limit=int(query.get("limit",["100"])[0])))
            elif path.startswith(IMAGE_REFERENCE):
                ident=path[len(IMAGE_REFERENCE):]
                if ident.startswith("thumb/"):
                    from PIL import Image, ImageOps
                    raw,_=jobs.reference_bytes(ident[6:])
                    with Image.open(io.BytesIO(raw)) as image:
                        image=ImageOps.exif_transpose(image)
                        image.thumbnail((160,160))
                        out=io.BytesIO()
                        image.convert("RGB").save(out,"JPEG",quality=82)
                    data,mime=out.getvalue(),"image/jpeg"
                else:
                    data,mime=jobs.reference_bytes(ident)
                self._binary(mime,data)
            else:
                self._error(404,"Native image resource not found","not_found")
        except (ValueError,TypeError,OverflowError) as exc:
            self._error(400,str(exc),"invalid_request")
        except (sqlite3.Error,OSError):
            LOG.exception("native image read failed")
            self._error(503,"Native image storage unavailable","unavailable")

    def _handle_image_batch_import(self):
        if not self.server.image_jobs:
            self._error(503,"Native image storage unavailable","unavailable")
            self.close_connection = True
            return
        try:
            try:
                from . import image_batch
            except ImportError:
                import image_batch
            if self.headers.get("Transfer-Encoding"):
                raise ValueError("Content-Length required")
            size = int(self.headers.get("Content-Length","0"))
            self._json(200,image_batch.import_archive(self.server.image_jobs,self.rfile,size))
        except (ValueError,OSError,zipfile.BadZipFile,zipfile.LargeZipFile,tarfile.TarError,UnicodeError) as exc:
            self.close_connection = True
            self._error(400,str(exc)[:180],"invalid_reference_archive")

    def _handle_image_post(self,path,req):
        jobs=self.server.image_jobs
        if jobs is None:
            self._error(503,"Native image task worker is not configured","unavailable")
            return
        try:
            action=req.get("action")
            if path == IMAGE_SERVICES:
                if action == "save":
                    result={"service":image_providers.save_service(jobs,req.get("service"))}
                elif action == "delete":
                    image_providers.delete_service(jobs,req.get("id"))
                    result={"deleted":True}
                elif action == "discover":
                    result=image_providers.discover_models(jobs,req.get("connection"))
                else:
                    raise ValueError("unknown image API service action")
            elif path == IMAGE_JOBS:
                if action == "chat_submit":
                    if self.server.conversations is None:
                        raise ValueError("native conversation store not configured")
                    ident=valid_id(req.get("session_id"))
                    result=jobs.chat_submit(ident,req.get("request_id"),req.get("request"),
                                            edit_previous=req.get("edit_previous",False))
                elif action == "chat_cancel":
                    result=jobs.chat_cancel(valid_id(req.get("session_id")),req.get("request_id"))
                elif action == "random_batch":
                    result=jobs.random_batch(self.server.reference_library,req)
                elif action == "upscale" or req.get("kind") == "upscale":
                    result=jobs.submit_upscale(req.get("image_id"))
                elif action in ("delete","clear_completed"):
                    result=jobs.delete(req.get("id"),clear=action=="clear_completed")
                else:
                    result=jobs.submit(req)
            else:
                raise ValueError("unknown image action")
            self._json(200,result)
        except image_providers.ImageProviderError as exc:
            self._error(502,str(exc),"image_provider_error")
        except (ValueError,TypeError,OverflowError) as exc:
            self._error(400,str(exc),"invalid_request")
        except (sqlite3.Error,OSError):
            LOG.exception("native image operation failed")
            self._error(503,"Native image storage unavailable","unavailable")

    def _handle_local_image_model_post(self,req):
        if not self.server.image_jobs:
            self._error(503,"Native image registry unavailable","unavailable")
            return
        try:
            if req.get("action")!="import":
                raise ValueError("仅支持注册本地已有模型文件")
            result=local_images.register_existing_model(self.server.image_jobs,req.get("model"))
            self._json(200,{"model":result})
        except (ValueError,TypeError) as exc:
            self._error(400,str(exc),"invalid_local_model")
        except (OSError,sqlite3.Error,local_images.LocalImageError):
            LOG.exception("native local model registry failed")
            self._error(503,"Local image registry unavailable","unavailable")

    def _handle_gallery_get(self,path):
        jobs=self.server.image_jobs
        if jobs is None:
            self._error(503,"Native gallery is not configured","unavailable")
            return
        from urllib.parse import parse_qs
        params=parse_qs(urlsplit(self.path).query)
        try:
            if path == GALLERY:
                self._json(200,gallery.listing(jobs,
                    limit=int(params.get("limit",["60"])[0]),
                    offset=int(params.get("offset",["0"])[0]),
                    source=params.get("source",["all"])[0],
                    order=params.get("order",["newest"])[0],category=params.get("category",["all"])[0]))
            elif path == GALLERY_ITEM:
                self._json(200,gallery.detail(jobs,params.get("id",[None])[0]))
            elif path.startswith(GALLERY_THUMB):
                data=gallery.thumbnail(jobs,path[len(GALLERY_THUMB):])
                if data is None:
                    self._error(404,"Gallery thumbnail not found","not_found")
                else:
                    self._binary("image/jpeg",data)
            else:
                self._error(404,"Gallery resource not found","not_found")
        except (gallery.GalleryError,ValueError,TypeError,OverflowError) as exc:
            self._error(400,str(exc),"invalid_request")
        except (OSError,sqlite3.Error):
            LOG.exception("native gallery read failed")
            self._error(503,"Native gallery storage unavailable","unavailable")

    def _handle_gallery_post(self,req):
        jobs=self.server.image_jobs
        if jobs is None:
            self._error(503,"Native gallery is not configured","unavailable")
            return
        try:
            action=req.get("action")
            if action == "nsfw":
                result=gallery.set_nsfw(jobs,req.get("id"),req.get("nsfw"))
            elif action == "nsfw_many":
                result=gallery.set_nsfw_many(jobs,req.get("ids"),req.get("nsfw"))
            elif action == "delete":
                result=jobs.gallery_delete(req.get("ids"))
            elif action == "delete_variant":
                result=jobs.gallery_delete(ident=req.get("id"),variant=req.get("variant"))
            elif action == "repair":
                result=gallery.repair(jobs)
            elif action in ("tag_create","tag_rename","tag_delete","favorite","tags_add","tags_set"):
                result=gallery.organize(jobs,req)
            else:
                raise ValueError("unknown gallery action")
            self._json(200,result)
        except (gallery.GalleryError,ValueError,TypeError) as exc:
            self._error(400,str(exc),"invalid_request")
        except (sqlite3.Error,OSError):
            LOG.exception("native gallery operation failed")
            self._error(503,"Native gallery storage unavailable","unavailable")

    def _proxy(self, method: str, body: bytes | None = None):
        path = urlsplit(self.path).path
        kinds = {
            "/v1/chat/completions": "chat",
            "/v1/messages": "messages",
            "/v1/responses": "responses",
            "/v1/images/generations": "images",
        }
        ticket = (self.server.request_monitor.begin(kinds[path])
                  if method == "POST" and path in kinds else None)
        root = self.server.image_jobs.root.parent if self.server.image_jobs else None
        try:
            with gpu_turn(root, timeout=1) if root else contextlib.nullcontext():
                self._proxy_unguarded(method, body, monitor_ticket=ticket)
        except GPUUnavailable:
            if ticket is not None:
                self.server.request_monitor.finish(ticket, status=503, outcome="gpu_busy")
            self._error(503, "Native GPU is reserved for an image task", "gpu_busy")

    def _proxy_unguarded(self, method: str, body: bytes | None = None, monitor_ticket=None):
        conn = http.client.HTTPConnection(self.server.upstream_host,
                                          self.server.upstream_port, timeout=1800)
        sent_headers = False
        upstream_status = 502
        transferred = 0
        outcome = "completed"
        headers = {
            "Authorization": "Bearer " + self.server.upstream_key,
            "Accept": self.headers.get("Accept", "application/json"),
            "Accept-Encoding": "identity",
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
        try:
            conn.request(method, self.path, body=body, headers=headers)
            upstream = conn.getresponse()
            upstream_status = upstream.status
            # Do not buffer SSE or tool-call events. Force close framing for
            # clients; upstream's chunking is decoded by HTTPResponse.read1().
            self.send_response(upstream.status)
            for name in ("Content-Type", "Retry-After"):
                value = upstream.getheader(name)
                if value is not None:
                    self.send_header(name, value)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.send_header("X-Content-Type-Options", "nosniff")
            self._send_cors_headers()
            self.end_headers()
            sent_headers = True
            self.close_connection = True
            while True:
                data = upstream.read1(65536)
                if not data:
                    break
                transferred += len(data)
                self.wfile.write(data)
                self.wfile.flush()
        except (OSError, TimeoutError, http.client.HTTPException) as exc:
            outcome = ("client_disconnect" if sent_headers and
                       isinstance(exc, (BrokenPipeError, ConnectionResetError))
                       else "upstream_error")
            # Never retry a POST automatically: upstream may have accepted it.
            LOG.warning("upstream failure class=%s method=%s", type(exc).__name__, method)
            if not sent_headers:
                self._error(502, "Official PolyStrata is unavailable", "bad_gateway")
            self.close_connection = True
        finally:
            conn.close()
            if monitor_ticket is not None:
                self.server.request_monitor.finish(monitor_ticket, status=upstream_status,
                    response_bytes=transferred, outcome=outcome)


def main():
    parser = argparse.ArgumentParser(description="Native PolyStrata Mikuchin development gateway")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=15249,
                        help="Default isolated dev port; the promoted Tauri main binds 15239")
    parser.add_argument("--upstream-port", type=int, default=15240)
    args = parser.parse_args()
    gateway_key = os.environ.get("MIKUCHIN_GATEWAY_API_KEY", "")
    upstream_key = os.environ.get("MIKUCHIN_UPSTREAM_API_KEY", "")
    if not gateway_key or not upstream_key:
        parser.error("Set MIKUCHIN_GATEWAY_API_KEY and MIKUCHIN_UPSTREAM_API_KEY")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    origins = tuple(x.strip() for x in os.environ.get("MIKUCHIN_ALLOWED_ORIGINS", "").split(",")
                    if x.strip())
    data_dir = os.environ.get("MIKUCHIN_NATIVE_DATA_DIR") or ConversationStore.default_root()
    conversations = ConversationStore(data_dir)
    characters = CharacterStore(os.path.join(data_dir, "character"))
    images = ImageJobStore(os.path.join(data_dir, "images"))
    with GatewayServer((args.host, args.port), api_key=gateway_key,
                       upstream_key=upstream_key, upstream_host="127.0.0.1",
                       upstream_port=args.upstream_port, allowed_origins=origins,
                       conversations=conversations, characters=characters,
                       image_jobs=images,video_root=os.path.join(data_dir,"video")) as server:
        LOG.info("Gateway on %s:%d; official PolyStrata on 127.0.0.1:%d",
                 args.host, args.port, args.upstream_port)
        try:
            server.serve_forever(poll_interval=.2)
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
