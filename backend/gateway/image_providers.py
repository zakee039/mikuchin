"""Mikuchin-owned image-service registry and OpenAI Images HTTP adapter.

The official PolyStrata engine has no role in calling third-party image APIs.
Credentials stay under the isolated Mikuchin Native data directory, never in
the official source tree or returned through public GET endpoints.
"""
from __future__ import annotations

import base64
import contextlib
import hashlib
import io
import ipaddress
import json
import os
import re
import secrets
import socket
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import urlsplit

import requests
from PIL import Image
from requests.adapters import HTTPAdapter

_LOCK = threading.RLock()
_IDENT = re.compile(r"^api-[a-z0-9-]{6,64}$")
_ALLOWED_PROXY = {"http", "https", "socks5", "socks5h"}
_MAX_IMAGE = 12 * 1024 * 1024
_MAX_OUTPUT = 20 * 1024 * 1024
_MAX_API_JSON = 40 * 1024 * 1024  # 20 MB image encoded as base64 plus JSON overhead
_MAX_REFERENCES = 8
_CONNECT_TIMEOUT = 30
_READ_TIMEOUT = 300
_QUALITIES = ("default", "auto", "low", "medium", "high")
_OUTPUT_FORMATS = ("default", "png", "jpeg", "webp")
_UPLOAD_MODES = ("chunked", "fixed")
_MULTIPART_CHUNK = 65536
LOCAL_SIZES = (384, 512, 768, 1024)
STANDARD_SIZES = (
    (1024, 1024), (1536, 1536), (2048, 2048), (1536, 1024), (1024, 1536),
    (1536, 864), (2560, 1440), (3840, 2160), (2160, 3840),
)


def allowed_image_size(mode: str, width: int, height: int) -> bool:
    """Width x height, never height x width. Providers may impose tighter limits."""
    if mode == "unified":
        return all(256 <= value <= 4096 for value in (width,height))
    if mode == "standard":
        return (width, height) in STANDARD_SIZES
    if mode == "all":  # Historic name; now the local-recommended preset pack.
        return width in LOCAL_SIZES and height in LOCAL_SIZES
    if mode == "square":  # Historic saved service: keep its existing capability.
        return (width, height) == (1024, 1024)
    if mode == "custom":
        return all(256 <= value <= 4096 and value % 16 == 0
                   for value in (width, height))
    return False


class ImageServiceError(ValueError):
    pass


class ImageProviderError(RuntimeError):
    pass


class RetryableImageProviderError(ImageProviderError):
    """Explicit transient HTTP failure (may still have incurred upstream work)."""


class ImageProviderTimeout(ImageProviderError):
    """A timeout with an uncertain upstream outcome."""


def _url(value, *, proxy=False):
    if not isinstance(value, str) or len(value) > 2048:
        raise ImageServiceError("invalid URL")
    val = value.strip().rstrip("/")
    parsed = urlsplit(val)
    if parsed.scheme not in (_ALLOWED_PROXY if proxy else {"http", "https"}):
        raise ImageServiceError("unsupported URL scheme")
    if not parsed.hostname or parsed.username or parsed.password or parsed.fragment or parsed.query:
        raise ImageServiceError("URL needs a hostname, without user info, query or fragment")
    if not proxy and (parsed.path.endswith("/images/generations") or parsed.path.endswith("/images/edits")):
        raise ImageServiceError("Base URL must end before /images/generations or /images/edits")
    if proxy and parsed.path not in ("", "/"):
        raise ImageServiceError("proxy URL must not include a path")
    return val


def _config_dir(svc):
    return Path(svc.root) / "config" / "image-api-services.json"


def _read(svc):
    p = _config_dir(svc)
    if not p.exists():
        return []
    data = json.loads(p.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("services"), list):
        raise ImageServiceError("invalid image API service registry")
    return data["services"]


def _write(svc, values):
    p = _config_dir(svc)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name("." + p.name + "." + secrets.token_hex(4) + ".tmp")
    try:
        with tmp.open("x", encoding="utf-8") as f:
            json.dump({"services": values}, f, ensure_ascii=False, indent=2)
            f.write("\n")
        if os.name != "nt":
            os.chmod(tmp, 0o600)
        os.replace(tmp, p)
    finally:
        tmp.unlink(missing_ok=True)


def service_models(entry):
    """Legacy registries contain one model; read them without mutating files."""
    models=entry.get("models")
    return models if isinstance(models,list) and models else [entry["model"]]


def validate_models(payload):
    values=payload.get("models")
    if values is None:
        values=[payload.get("model")]
    if not isinstance(values,list) or not 1 <= len(values) <= 50:
        raise ImageServiceError("Select 1–50 model IDs")
    result=[]
    for value in values:
        if not isinstance(value,str) or not 1<=len(value.strip())<=120 or any(ord(c)<32 for c in value):
            raise ImageServiceError("model ID must be 1–120 characters")
        if value.strip() not in result:
            result.append(value.strip())
    return result


def model_profile(entry,model):
    # Existing profile IDs retain their original model identity. Never route
    # an old draft or queued request to a different model after deselection.
    if model==entry.get("legacy_model",entry["model"]):
        return entry["id"]
    digest=hashlib.sha256((entry["id"]+"\0"+model).encode()).hexdigest()
    return "api-m-"+digest[:40]


def public(entry):
    return {k: entry[k] for k in (
        "id", "name", "base_url", "model", "proxy", "proxy_url",
        "reference_mode", "negative", "seed", "steps", "sizes", "concurrency",
        "chat_confirm_each_call",
        "timeout_seconds", "connect_timeout_seconds",
    ) if k in entry} | {"models":service_models(entry),"has_key": bool(entry.get("api_key")),
                       "supports_async": entry.get("supports_async", False) is True,
                       "billing_mode": "free" if entry.get("billing_mode") == "free" else "paid",
                       "concurrency": entry.get("concurrency", 1),
                       "chat_confirm_each_call": entry.get("chat_confirm_each_call", False),
                       "timeout_seconds": entry.get("timeout_seconds", _READ_TIMEOUT),
                       "connect_timeout_seconds": entry.get("connect_timeout_seconds", _CONNECT_TIMEOUT),
                        "quality": entry.get("quality", "medium"),
                        "output_format": entry.get("output_format", "jpeg"),
                         "upload_mode": entry.get("upload_mode", "chunked")}


def list_services(svc):
    with _LOCK:
        return [public(s) for s in _read(svc)]


def get(svc, ident):
    with _LOCK:
        for entry in _read(svc):
            for model in service_models(entry):
                if model_profile(entry,model)==ident:
                    return dict(entry,id=ident,service_id=entry["id"],model=model)
        return None


def save_service(svc, payload):
    if not isinstance(payload, dict):
        raise ImageServiceError("service must be an object")
    with _LOCK:
        entries = _read(svc)
        ident = payload.get("id") or "api-" + secrets.token_hex(8)
        if not isinstance(ident, str) or not _IDENT.fullmatch(ident):
            raise ImageServiceError("invalid image API service id")
        prev = next((s for s in entries if s.get("id") == ident), None)
        if prev is None and len(entries) >= 30:
            raise ImageServiceError("at most 30 image API services")
        name = payload.get("name")
        models = validate_models(payload)
        model = models[0]
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
            raise ImageServiceError("service name must be 1–80 characters")
        ref = payload.get("reference_mode", "none")
        if ref not in ("multi", "single", "none"):
            raise ImageServiceError("reference mode must be multi, single or none")
        sizes = payload.get("sizes", (prev or {}).get("sizes","standard"))
        if sizes not in ("standard", "all", "square", "custom"):
            raise ImageServiceError("invalid size preset")
        concurrency = payload.get("concurrency", 1)
        if type(concurrency) is not int or not 1 <= concurrency <= 20:
            raise ImageServiceError("API concurrency must be between 1 and 20")
        timeout_seconds = payload.get("timeout_seconds", (prev or {}).get("timeout_seconds", _READ_TIMEOUT))
        if type(timeout_seconds) is not int or not 30 <= timeout_seconds <= 1200:
            raise ImageServiceError("API timeout must be between 30 and 1200 seconds")
        connect_timeout = payload.get("connect_timeout_seconds", (prev or {}).get("connect_timeout_seconds", _CONNECT_TIMEOUT))
        quality = payload.get("quality", (prev or {}).get("quality", "medium"))
        output_format = payload.get("output_format", (prev or {}).get("output_format", "jpeg"))
        upload_mode = payload.get("upload_mode", (prev or {}).get("upload_mode", "chunked"))
        if upload_mode not in _UPLOAD_MODES:
            raise ImageServiceError("invalid image API upload mode")
        if quality not in _QUALITIES or output_format not in _OUTPUT_FORMATS:
            raise ImageServiceError("invalid image API quality or output format")
        if type(connect_timeout) is not int or not 5 <= connect_timeout <= 60:
            raise ImageServiceError("API connection timeout must be between 5 and 60 seconds")
        supports_async = payload.get("supports_async", (prev or {}).get("supports_async", False))
        if type(supports_async) is not bool:
            raise ImageServiceError("supports_async must be boolean")
        billing_mode = payload.get("billing_mode", (prev or {}).get("billing_mode", "paid"))
        if billing_mode not in ("paid", "free"):
            raise ImageServiceError("billing_mode must be paid or free")
        proxy = payload.get("proxy", False)
        if not isinstance(proxy, bool):
            raise ImageServiceError("proxy must be a boolean")
        # The optional consent dialog belongs to chat Tool Calling only,
        # NEVER to explicit standalone Image Studio actions.
        confirm = payload.get("chat_confirm_each_call",
                              prev.get("chat_confirm_each_call", False) if prev else False)
        if type(confirm) is not bool:
            raise ImageServiceError("Chat-only confirmation must be boolean")
        proxy_url = _url(payload.get("proxy_url"), proxy=True) if proxy else ""
        key = payload.get("api_key", "")
        if key is None:
            key = ""
        if not isinstance(key, str) or len(key) > 1024 or "\r" in key or "\n" in key:
            raise ImageServiceError("invalid API key")
        # Never silently send the existing credential to a newly edited origin.
        if not key and prev:
            if _url(payload.get("base_url")) != prev.get("base_url"):
                raise ImageServiceError("Base URL changed; enter an API key for the new endpoint")
            key = prev.get("api_key", "")
        entry = {
            "id": ident, "name": name.strip(), "base_url": _url(payload.get("base_url")),
            "api_key": key, "model": model, "models":models,
            "legacy_model":(prev.get("legacy_model",prev["model"]) if prev and "models" in payload else model),
            "proxy": proxy,
            "proxy_url": proxy_url, "reference_mode": ref,
            "negative": payload.get("negative") is True,
            "seed": payload.get("seed") is True,
            "steps": payload.get("steps") is True, "sizes": sizes,
            "chat_confirm_each_call": confirm,
            "supports_async": supports_async,
            "billing_mode": billing_mode,
            "concurrency": concurrency,
            "timeout_seconds": timeout_seconds,
            "connect_timeout_seconds": connect_timeout,
            "quality": quality, "output_format": output_format, "upload_mode": upload_mode,
        }
        entries = [s for s in entries if s.get("id") != ident]
        entries.append(entry)
        _write(svc, entries)
        return public(entry)


def delete_service(svc, ident):
    with _LOCK:
        entries = _read(svc)
        new = [s for s in entries if s.get("id") != ident]
        if len(new) == len(entries):
            raise ImageServiceError("image API service not found")
        _write(svc, new)


def catalog(svc):
    result=[]
    with _LOCK:
        entries=_read(svc)
        for entry in entries:
            s=public(entry)
            for model in service_models(entry):
                result.append({
                    "id":model_profile(entry,model),"service_id":entry["id"],
                    "service_name":s["name"],"name":f'{s["name"]}-[{model}]',"family":"api",
                    "type":"api","available":bool(s["has_key"]),
                    "steps":8,"max_side":4096 if s["sizes"] in ("standard","custom") else 1024,
                    "sizes":s["sizes"],"reference_mode":s["reference_mode"],
                    "negative":s["negative"],"seed":s["seed"],"supports_steps":s["steps"],
                    "model":model,"chat_confirm_each_call":s["chat_confirm_each_call"],
                    "timeout_seconds":s["timeout_seconds"],
                    "billing_mode":s["billing_mode"],
                    "upscale_available":False,
                })
    return result


# OpenAI-compatible providers may expose both chat and image models from
# GET /models. Metadata is advisory; no model is confirmed to generate images.
_IMAGE_NAMES = re.compile(
    r"(image|imagen|dall[-_ ]?e|gpt[-_ ]?image|flux|seedream|"
    r"ideogram|recraft|stable[-_ ]?diffusion|sdxl|qwen[-_ ]?image|"
    r"kolors|hunyuan[-_ ]?image|banana|z[-_ ]?image)", re.IGNORECASE
)


def discover_models(svc, payload):
    """Probe GET <Base URL>/models using unsaved form inputs.

    A saved service ID allows reusing its secret if the editing form leaves
    API Key blank. Results never contain credentials and are not persisted.
    """
    if not isinstance(payload, dict):
        raise ImageServiceError("model discovery expects a JSON object")
    ident = payload.get("id")
    existing = None
    if ident is not None:
        if not isinstance(ident, str) or not _IDENT.fullmatch(ident):
            raise ImageServiceError("invalid service ID")
        with _LOCK:
            existing = next((dict(e) for e in _read(svc) if e["id"]==ident),None)
        if existing is None:
            raise ImageServiceError("saved service not found")
    base = _url(payload.get("base_url"))
    proxy = payload.get("proxy", False)
    if not isinstance(proxy, bool):
        raise ImageServiceError("proxy must be a boolean")
    proxy_url = _url(payload.get("proxy_url"), proxy=True) if proxy else ""
    key = payload.get("api_key", "")
    if not isinstance(key, str) or len(key) > 1024 or "\r" in key or "\n" in key:
        raise ImageServiceError("invalid API key")
    if not key and existing:
        if base != existing.get("base_url"):
            raise ImageServiceError("Base URL changed; enter an API key before discovering models")
        key = existing.get("api_key", "")
    service = {"proxy": proxy, "proxy_url": proxy_url}
    auth = {"Authorization": "Bearer " + key} if key else {}
    try:
        with _session(service) as session:
            with session.get(base + "/models", headers=auth, timeout=(8, 20),
                             allow_redirects=False, stream=True) as response:
                if not response.ok:
                    raise ImageProviderError(
                        f"model catalog HTTP {response.status_code}: {str(response.reason)[:80]}")
                # Bound memory for providers returning very large model lists.
                chunks, total = [], 0
                for chunk in response.iter_content(65536):
                    total += len(chunk)
                    if total > 2 * 1024 * 1024:
                        raise ImageProviderError("model catalog exceeds 2 MB")
                    chunks.append(chunk)
                try:
                    raw = json.loads(b"".join(chunks))
                except (UnicodeDecodeError, ValueError) as exc:
                    raise ImageProviderError("provider returned an invalid models JSON") from exc
    except requests.RequestException as exc:
        raise ImageProviderError("could not fetch model catalog: " + str(exc)[:240]) from exc

    # The OpenAI shape is {"data":[{"id":"..."}]}; some gateways
    # use {"models":[...]}, and some return model IDs as strings.
    items = raw.get("data", raw.get("models")) if isinstance(raw, dict) else None
    if not isinstance(items, list):
        raise ImageProviderError("provider does not return an OpenAI-compatible model list")
    models, seen = [], set()
    for item in items:
        if isinstance(item, str):
            ident, label, metadata = item, item, ""
        elif isinstance(item, dict):
            ident = item.get("id") or item.get("model")
            label = item.get("name") or item.get("display_name") or ident
            metadata = " ".join(str(item.get(field) or "")[:160] for field in
                                ("type", "modality", "capabilities", "description"))
        else:
            continue
        if not isinstance(ident, str) or not 0 < len(ident) <= 120 or ident in seen:
            continue
        if not isinstance(label, str):
            label = ident
        seen.add(ident)
        models.append({"id": ident, "name": label[:160],
                       "image_likely": bool(_IMAGE_NAMES.search(ident + " " + label + " " + metadata))})
    models.sort(key=lambda item: (not item["image_likely"], item["id"].casefold()))
    return {"models": models[:500], "total": len(models),
            "truncated": len(models) > 500}

def _reference(data_url):
    if not isinstance(data_url, str) or len(data_url) > _MAX_IMAGE * 2:
        raise ImageServiceError("reference image is too large")
    m = re.fullmatch(r"data:image/(png|jpeg|webp);base64,([A-Za-z0-9+/=\r\n]+)", data_url)
    if not m:
        raise ImageServiceError("reference must be a base64 PNG/JPEG/WebP image")
    try:
        raw = base64.b64decode(m.group(2), validate=True)
        if not 0 < len(raw) <= _MAX_IMAGE:
            raise ValueError("size")
        with Image.open(io.BytesIO(raw)) as im:
            if im.format != {"png":"PNG", "jpeg":"JPEG", "webp":"WEBP"}[m.group(1)] or im.width * im.height > 28_000_000:
                raise ValueError("format/dimensions")
            im.verify()
        ext = "jpg" if m.group(1) == "jpeg" else m.group(1)
        return raw, "image/" + m.group(1), ext
    except (ValueError, OSError, base64.binascii.Error, Image.DecompressionBombError) as exc:
        raise ImageServiceError("invalid reference image") from exc


def select_references(req, mode):
    refs = req.get("strata_reference_images")
    if refs is None:
        refs = [req["strata_reference_image"]] if req.get("strata_reference_image") else []
    if not isinstance(refs, list) or len(refs) > _MAX_REFERENCES:
        raise ImageServiceError("reference image list must contain at most 8 images")
    if mode == "none":
        return []
    if mode == "single":
        refs = refs[:1]
    return [_reference(item) for item in refs]


def _is_public_address(url, through_proxy=False):
    """Image URLs returned by remote providers cannot become an internal-network SSRF proxy."""
    p = urlsplit(url)
    if p.scheme != "https" or not p.hostname or p.username or p.password:
        return False
    if through_proxy:
        # SOCKS5H resolves remotely: never leak DNS by resolving here first.
        host = p.hostname.lower().rstrip(".")
        try:
            return ipaddress.ip_address(host).is_global
        except ValueError:
            return "." in host and not host.endswith((".local", ".localhost", ".internal", ".home.arpa"))
    try:
        return all(ipaddress.ip_address(record[4][0]).is_global
                   for record in socket.getaddrinfo(p.hostname, p.port or 443, type=socket.SOCK_STREAM))
    except (socket.gaierror, ValueError, OSError):
        return False


def _png(raw):
    if not raw or len(raw) > _MAX_OUTPUT:
        raise ImageProviderError("provider image response exceeds 20 MB")
    try:
        with Image.open(io.BytesIO(raw)) as im:
            if im.width * im.height > 35_000_000:
                raise ImageProviderError("provider image too large")
            out = io.BytesIO()
            im.convert("RGBA").save(out, format="PNG")
            return out.getvalue()
    except (OSError, ValueError) as exc:
        raise ImageProviderError("provider returned an invalid image") from exc


def _multipart_chunks(params, refs, boundary):
    """Miku Camera style UTF-8 multipart, streamed as HTTP/1.1 chunks.

    The generator deliberately has no __len__, seek or file size. Requests
    therefore emits Transfer-Encoding: chunked, with no Content-Length.
    Each yielded body segment is at most 64 KiB, including large images.
    No automatic fallback or replay is allowed after submission.
    """
    def segments():
        for name, value in params.items():
            yield (f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n').encode("utf-8")
        for i, (raw, mime, ext) in enumerate(refs):
            stem = "photo" if i == 0 else ("reference" if i == 1 else f"reference-{i}")
            yield (f'--{boundary}\r\nContent-Disposition: form-data; name="image[]"; filename="{stem}.{ext}"\r\nContent-Type: {mime}\r\n\r\n').encode("ascii")
            yield raw
            yield b"\r\n"
        yield f"--{boundary}--\r\n".encode("ascii")
    for segment in segments():
        for start in range(0, len(segment), _MULTIPART_CHUNK):
            yield segment[start:start + _MULTIPART_CHUNK]


class _ImageTraceAdapter(HTTPAdapter):
    """Session-local urllib3 connection hooks; no global patches or extra HTTP calls."""

    def __init__(self, on_event):
        self._on_event = on_event
        super().__init__(max_retries=0)

    def _instrument(self, manager):
        if getattr(manager, "_mikuchin_image_traced", False):
            return manager
        notify = self._on_event
        track = getattr(notify,"track_socket",lambda sock: None)

        class ConnectionTrace:
            def connect(self):
                notify("connecting")
                super().connect()
                track(self.sock)
                notify("sending")

            def request(self, method, url, *args, **kwargs):
                # For HTTPS the pool may have already connected; for HTTP
                # connect() can happen lazily inside the first socket send.
                if self.sock is not None:
                    track(self.sock)
                    notify("sending")
                else:
                    notify("connecting")
                super().request(method, url, *args, **kwargs)
                track(self.sock)
                # Local socket writes completed, not a provider acknowledgement.
                notify("request_sent")

        manager.pool_classes_by_scheme = {
            scheme: type("ImageTracePool", (pool,), {
                "ConnectionCls": type("ImageTraceConnection", (ConnectionTrace, pool.ConnectionCls), {})
            }) for scheme, pool in manager.pool_classes_by_scheme.items()
        }
        manager._mikuchin_image_traced = True
        return manager

    def init_poolmanager(self, *args, **kwargs):
        super().init_poolmanager(*args, **kwargs)
        self._instrument(self.poolmanager)

    def proxy_manager_for(self, proxy, **kwargs):
        # The returned pool classes are route-specific (HTTP CONNECT or SOCKS).
        return self._instrument(super().proxy_manager_for(proxy, **kwargs))


def _session(service, *, on_event=None):
    session = requests.Session()
    if on_event is not None:
        for scheme in ("http://", "https://"):
            session.mount(scheme, _ImageTraceAdapter(on_event))
    session.trust_env = False   # direct means truly direct, without OS HTTP_PROXY
    if service["proxy"]:
        url = service["proxy_url"]
        if urlsplit(url).scheme.startswith("socks"):
            try:
                import socks  # noqa: F401 (PySocks, installed with requirements)
            except ImportError as exc:
                raise ImageProviderError("SOCKS5 proxy requires PySocks (pip install PySocks)") from exc
        session.proxies = {"http": url, "https": url}
    return session


@contextlib.contextmanager
def _cancel_session(service, on_event, cancelled):
    """Interrupt only this request's socket, not a worker or another paid job."""
    done=threading.Event()
    lock=threading.Lock()
    sockets=[]
    def track(sock):
        if sock is not None:
            with lock:
                sockets[:] = [sock]
    on_event.track_socket=track
    def watch():
        while not done.wait(.4):
            try:
                stopped=cancelled()
            except sqlite3.Error:
                continue
            if stopped:
                with lock:
                    for sock in sockets:
                        try: sock.shutdown(socket.SHUT_RDWR)
                        except OSError: pass
                # Continue until the connection finishes: a socket might only
                # be established after the user requested cancellation.
    thread=None
    if cancelled is not None:
        thread=threading.Thread(target=watch,daemon=True,name="image-cancel-watch")
        thread.start()
    try:
        with _session(service,on_event=on_event) as session:
            yield session
    finally:
        done.set()
        if thread is not None: thread.join(timeout=1)


def _safe_error_text(value, *, secret=""):
    text = str(value or "")
    if secret:
        text = text.replace(secret, "[private key]")
    # Preserve the provider's actual diagnostic, including tool arguments,
    # prompts and file IDs. Only credential-like values are redacted.
    text = re.sub(r"(?i)(Bearer\s+)[^\s,;\"']+", r"\1[private key]", text)
    text = re.sub(r"(?i)([\"']?(?:api[_-]?key|access_token|api_token)[\"']?\s*[:=]\s*[\"']?)[^\s,;\"'&}]+", r"\1[private key]", text)
    text = re.sub(r"\bsk-[A-Za-z0-9_-]{8,}", "[private key]", text)
    return text


def _provider_error(response, payload=None, *, secret=""):
    obj = payload if isinstance(payload, dict) else {}
    error = obj.get("error")
    info = error if isinstance(error, dict) else {}
    message = info.get("message") or (error if isinstance(error, str) else None) or obj.get("message") or obj.get("detail")
    if not message and isinstance(payload, str):
        message = payload
    text = _safe_error_text(message or (json.dumps(payload,ensure_ascii=False) if payload else response.reason), secret=secret)
    extras = []
    for key in ("type", "code"):
        value = info.get(key)
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", value):
            extras.append(f"{key}={value}")
    return f"image API HTTP {response.status_code}: {text}" + (" (" + ", ".join(extras) + ")" if extras else "")


def _read_response(response, *, on_bytes=None, limit=_MAX_API_JSON):
    chunks, total = [], 0
    for chunk in response.iter_content(chunk_size=65536):
        if not chunk:
            continue
        total += len(chunk)
        if on_bytes is not None:
            on_bytes(total)
        if total > limit:
            raise ImageProviderError("image API response exceeds size limit")
        chunks.append(chunk)
    return b"".join(chunks)


def _read_json_response(response, *, on_bytes=None):
    if not callable(getattr(response, "iter_content", None)):
        return response.json()
    raw = _read_response(response, on_bytes=on_bytes)
    try:
        return json.loads(raw)
    except (UnicodeDecodeError, ValueError) as exc:
        if not response.ok:
            return raw.decode("utf-8", errors="replace")
        raise ImageProviderError(f"image API returned incomplete/invalid JSON ({len(raw)} bytes received)") from exc


def _image_item(obj):
    if not isinstance(obj, dict):
        raise ImageProviderError("provider returned an invalid image response")
    candidates = []
    for key in ("data", "images", "image"):
        value = obj.get(key)
        if isinstance(value, list) and value and isinstance(value[0], dict):
            candidates.append(value[0])
        elif isinstance(value, dict):
            candidates.append(value)
    candidates.append(obj)
    for item in candidates:
        for key in ("b64_json", "base64", "b64", "url", "image_url", "output_url"):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                return item, key, value
    raise ImageProviderError("provider returned no recognized image field")


def _network_trace(job_id, route, phase, elapsed, *, status=None, received=None, error=None):
    """Per-task metadata only: never log prompts, images, proxy URLs or tokens."""
    if not isinstance(job_id, str) or not re.fullmatch(r"img-[0-9a-f]{24}", job_id):
        return
    parts = [f"job={job_id}", f"route={route}", f"phase={phase}",
             f"elapsed={elapsed:.2f}s"]
    if status is not None:
        parts.append(f"http={status}")
    if received is not None:
        parts.append(f"received={received}")
    if error:
        parts.append(f"error={error}")
    print("[mikuchin:image-api] " + " ".join(parts), flush=True)


def _async_image(svc, service, params, refs, auth, check_cancel, stage, diagnostic_id):
    """Paid: one POST only. Free: resume a known remote ID on bounded Worker retries."""
    timeout=service.get("timeout_seconds", _READ_TIMEOUT)
    connect=service.get("connect_timeout_seconds", _CONNECT_TIMEOUT)
    base=service["base_url"]+"/images/jobs"
    params={k:v for k,v in params.items() if k in ("model","prompt","size","negative_prompt","seed","steps")}
    params["response_format"]="url"
    remote=None
    free=service.get("billing_mode")=="free"
    receipt=None
    binding=hashlib.sha256((service["base_url"]+"\\0"+service["id"]+"\\0"+service["model"]).encode()).hexdigest()
    if diagnostic_id and re.fullmatch(r"img-[0-9a-f]{24}",diagnostic_id) and getattr(svc,"root",None):
        receipt=Path(svc.root)/"async-remote"/(diagnostic_id+".json")
        if free:
            try:
                saved=json.loads(receipt.read_text(encoding="utf8"))
                candidate=saved.get("remote_id")
                if saved.get("binding")==binding and isinstance(candidate,str) and re.fullmatch(r"imgjob_[A-Za-z0-9_-]{1,100}",candidate):
                    remote=candidate
            except (OSError,ValueError,AttributeError):
                pass
    def forget_terminal():
        if free and receipt:
            receipt.unlink(missing_ok=True)
    try:
        with _session(service) as session:
            check_cancel()
            if remote:
                stage("恢复查询原异步任务："+remote)
            else:
                stage("正在提交异步生图任务")
                kwargs={"json":params}
                if refs:
                    if len(refs)>3:
                        raise ImageProviderError("异步接口最多支持3张参考图")
                    kwargs={"data":params,"files":[("image",(f"ref-{i}.{ext}",raw,mime)) for i,(raw,mime,ext) in enumerate(refs)]}
                with session.post(base,headers=auth,**kwargs,timeout=(connect,min(timeout,60)),stream=True,allow_redirects=False) as r:
                    if r.status_code!=202:
                        raise ImageProviderError(_provider_error(r,_read_json_response(r),secret=service["api_key"]))
                    obj=_read_json_response(r)
                remote=obj.get("id") if isinstance(obj,dict) else None
                if not isinstance(remote,str) or not re.fullmatch(r"imgjob_[A-Za-z0-9_-]{1,100}",remote):
                    remote=None
                    raise ImageProviderError("异步接口未返回有效任务ID；"+("将按重试设置处理" if free else "请核对供应商，不会重发"))
                stage("远端任务已接收："+remote)
                if receipt:
                    receipt.parent.mkdir(parents=True,exist_ok=True)
                    tmp=receipt.with_suffix(".tmp")
                    tmp.write_text(json.dumps({"remote_id":remote,"service_id":service["id"],"model":service["model"],"binding":binding,"created_at":time.time()}),encoding="utf-8")
                    os.replace(tmp,receipt)
            deadline=time.monotonic()+timeout
            url=base+"/"+remote
            completed=False
            while time.monotonic()<deadline:
                check_cancel()
                try:
                    with session.get(url+("/content" if completed else ""),headers=auth,timeout=(connect,min(timeout,30)),stream=True,allow_redirects=False) as r:
                        if r.status_code in (429,500,502,503,504,409):
                            stage("异步查询或下载暂时失败，继续原任务")
                        elif r.status_code!=200:
                            if not completed and r.status_code in (404,410):
                                forget_terminal()
                            raise ImageProviderError(_provider_error(r,_read_json_response(r),secret=service["api_key"]))
                        elif completed:
                            if not r.headers.get("Content-Type","").lower().startswith("image/"):
                                raise ImageProviderError("异步成品不是图片")
                            raw=_read_response(r,limit=_MAX_OUTPUT)
                            return raw
                        else:
                            status=_read_json_response(r)
                            if not isinstance(status,dict) or status.get("id",remote)!=remote:
                                raise ImageProviderError("异步任务ID不匹配")
                            state=status.get("status")
                            if state=="completed":
                                completed=True
                                stage("远端生成完成，正在下载成图")
                                continue
                            if state=="failed":
                                forget_terminal()
                                raise ImageProviderError(_provider_error(r,status,secret=service["api_key"]))
                            if state not in ("queued","in_progress"):
                                raise ImageProviderError("未知异步任务状态")
                            stage(("远端排队中：" if state=="queued" else "远端生成中：")+remote)
                except requests.RequestException:
                    stage("异步查询或下载网络异常，继续原任务")
                time.sleep(2)
            raise ImageProviderError("异步查询超时；远端任务可能仍在运行："+remote)
    except (requests.RequestException,ValueError,OSError):
        raise ImageProviderError("异步请求异常；"+("将按重试设置处理" if free else "不会自动重新提交")+("，远端ID："+remote if remote else "，请核对供应商")) from None


def generate(svc, req, *, ident=None, on_status=None, diagnostic_id=None):
    """Call standard /images/generations or /images/edits; return Mikuchin's PNG response shape."""
    ident = ident or req.get("strata_image_profile")
    service = get(svc, ident)
    if not service:
        raise ImageServiceError("image API service not found")
    if not service.get("api_key"):
        raise ImageServiceError("image API key not configured")
    override=req.get("strata_timeout_seconds")
    if override is not None:
        if type(override) is not int or not 30<=override<=1200:
            raise ImageServiceError("API timeout must be between 30 and 1200 seconds")
        service=dict(service,timeout_seconds=override)
    timeout_seconds = service.get("timeout_seconds", _READ_TIMEOUT)
    connect_timeout = service.get("connect_timeout_seconds", _CONNECT_TIMEOUT)
    prompt = req.get("prompt")
    if not isinstance(prompt, str) or not 0 < len(prompt.strip()) <= 16000:
        raise ImageServiceError("prompt must be 1–16000 characters")
    size = req.get("size") or "1024x1024"
    if not isinstance(size, str) or not re.fullmatch(r"\d{3,4}x\d{3,4}", size):
        raise ImageServiceError("invalid image size")
    w, h = map(int, size.split("x"))
    if not allowed_image_size("unified" if req.get("strata_resolution_mode") in ("fixed","first") else service["sizes"], w, h):
        raise ImageServiceError("size is not available for this API service")
    refs = select_references(req, service["reference_mode"])
    params = {"model": service["model"], "prompt": prompt}
    if service.get("quality", "medium") != "default":
        params["quality"] = service.get("quality", "medium")
    params["size"] = size
    if not refs:
        params["n"] = 1
    if service.get("output_format", "jpeg") != "default":
        params["output_format"] = service.get("output_format", "jpeg")
    if service["negative"] and req.get("negative_prompt"):
        params["negative_prompt"] = req["negative_prompt"]
    if service["seed"] and req.get("seed") not in ("", None):
        params["seed"] = int(req["seed"])
    if service["steps"] and req.get("steps") is not None:
        params["steps"] = int(req["steps"])
    auth = {"Authorization": "Bearer " + service["api_key"], "Accept": "application/json, image/*", "Connection": "close"}
    cancelled=getattr(on_status,"cancelled",None)
    def check_cancel():
        try:
            stopped=cancelled is not None and cancelled()
        except sqlite3.Error:
            stopped=False
        if stopped:
            raise ImageProviderError("image task stopped by user")
    def stage(value):
        if on_status is not None:
            try:
                on_status(value)
            except sqlite3.Error:
                # UI status is advisory; a transient DB lock must never abort
                # an already submitted, potentially billed HTTP operation.
                pass

    start = time.monotonic()
    route = "proxy" if service["proxy"] else "direct"
    phase, received, http_status = "connecting", 0, None
    def trace(event, *, error=None):
        _network_trace(diagnostic_id, route, event, time.monotonic()-start,
                       status=http_status, received=received, error=error)

    def network_event(event):
        nonlocal phase
        check_cancel()
        # The same session may download an image afterwards. Keep its own
        # stage and diagnostics instead of relabelling it as a generation POST.
        if phase.startswith("download_") or phase == "response_body":
            return
        if event == phase:
            return
        phase = event
        trace(event)
        stage({"connecting": "正在建立 API 连接",
               "sending": f"正在上传 {len(refs)} 张参考图" if refs else "正在发送生图请求",
               "request_sent": (
                   f"已发送 {len(refs)} 张参考图（{sum(len(raw) for raw, _, _ in refs):,} 字节），等待服务商返回生成结果"
                   if refs else "请求已发出，等待服务商返回生成结果"
               )}[event])

    def report_transfer(label):
        last = time.monotonic()
        def update(total):
            nonlocal last
            check_cancel()
            now = time.monotonic()
            if now - last >= 1:
                stage(f"{label} · {total:,} 字节")
                last = now
        return update

    check_cancel()
    stage("正在建立 API 连接")
    trace("request_start")
    url = service["base_url"] + ("/images/edits" if refs else "/images/generations")
    if service.get("supports_async") is True:
        image=_async_image(svc,service,params,refs,auth,check_cancel,stage,diagnostic_id)
        check_cancel()
        stage("正在保存图片")
        png=_png(image)
        name=None
        if getattr(svc,"root",None):
            folder=Path(svc.root)/"generated-images"
            folder.mkdir(parents=True,exist_ok=True)
            name=secrets.token_hex(16)+".png"
            (folder/name).write_bytes(png)
        return {"created":int(time.time()),"model":service["model"],"size":size,"output_format":"png",
                "data":[{"b64_json":base64.b64encode(png).decode("ascii"),"revised_prompt":prompt}],
                "strata":{"image_profile":service["id"],"provider":"api","reference_count":len(refs),
                          "seconds":round(time.monotonic()-start,2),"image_file":name,"upscale_applied":False}}
    try:
        with _cancel_session(service,network_event,cancelled) as session:
            if refs:
                upload_mode = service.get("upload_mode", "chunked")
                trace("upload_" + upload_mode)
                if upload_mode == "chunked":
                    boundary = "----MikuCamera" + str(uuid.uuid4())
                    def upload():
                        report = report_transfer("正在上传参考图请求体")
                        total = 0
                        for chunk in _multipart_chunks(params, refs, boundary):
                            yield chunk
                            total += len(chunk)
                            report(total)
                    response = session.post(url, headers={**auth, "Content-Type": f"multipart/form-data; boundary={boundary}"},
                                            data=upload(),
                                            timeout=(connect_timeout, timeout_seconds), stream=True, allow_redirects=False)
                else:
                    files = [("image[]", (f"ref-{i}.{ext}", raw, mime))
                             for i, (raw, mime, ext) in enumerate(refs)]
                    response = session.post(url, headers=auth, data=params, files=files,
                                            timeout=(connect_timeout, timeout_seconds), stream=True, allow_redirects=False)
            else:
                response = session.post(url, headers={**auth, "Content-Type":"application/json"},
                                        json=params, timeout=(connect_timeout, timeout_seconds),
                                        stream=True, allow_redirects=False)
            http_status = getattr(response, "status_code", None)
            trace("response_headers")
            phase = "response_body"
            stage(f"收到 HTTP {http_status} 响应头，正在接收响应体")
            progress = report_transfer("正在接收 API 响应体")
            try:
                if 300 <= response.status_code < 400:
                    raise ImageProviderError(
                        f"image API HTTP {response.status_code}: redirect refused; "
                        "configure the final API Base URL to avoid replaying a paid POST")
                def count_response_bytes(value):
                    nonlocal received
                    received = value
                    progress(value)
                direct_image = response.ok and getattr(response, "headers", {}).get("Content-Type", "").lower().startswith("image/")
                if direct_image:
                    image = _read_response(response, on_bytes=count_response_bytes, limit=_MAX_OUTPUT)
                    obj = None
                else:
                    obj = _read_json_response(response, on_bytes=count_response_bytes)
            finally:
                if callable(getattr(response, "close", None)):
                    response.close()
            trace("response_body_complete")
            if not response.ok:
                error_type = (RetryableImageProviderError if response.status_code in (429,500,502,503) else
                              ImageProviderTimeout if response.status_code in (408,504) else ImageProviderError)
                raise error_type(_provider_error(response, obj, secret=service["api_key"]))
            if received:
                stage(f"响应体接收完成 · {received:,} 字节")
            item = {}
            if direct_image:
                pass
            else:
                item, key, value = _image_item(obj)
                if key in ("b64_json", "base64", "b64") or value.startswith("data:image/"):
                    try:
                        if value.startswith("data:image/"):
                            if not re.match(r"data:image/(png|jpeg|webp);base64,", value):
                                raise ValueError("invalid data URL")
                            value = value.split(",", 1)[1]
                        image = base64.b64decode(re.sub(r"\s+", "", value), validate=True)
                    except (ValueError, base64.binascii.Error) as exc:
                        raise ImageProviderError("invalid base64 image response") from exc
                else:
                    uri = value
                    stage("正在下载生成图片")
                    if not _is_public_address(uri, service["proxy"]):
                        raise ImageProviderError("provider returned an unsafe image URL; use base64 response")
                    phase, received, http_status = "download_headers", 0, None
                    trace("download_start")
                    result = session.get(uri, timeout=(connect_timeout,timeout_seconds),
                                         allow_redirects=False, stream=True)
                    http_status = getattr(result, "status_code", None)
                    trace("download_headers")
                    phase = "download_body"
                    stage(f"收到图片下载响应头 · HTTP {http_status}")
                    download_progress = report_transfer("正在接收图片")
                    try:
                        if not result.ok or 300 <= result.status_code < 400:
                            raise ImageProviderError("could not download provider image")
                        chunks, total = [], 0
                        for chunk in result.iter_content(65536):
                            total += len(chunk)
                            received = total
                            download_progress(total)
                            if total > _MAX_OUTPUT:
                                raise ImageProviderError("provider image exceeds 20 MB")
                            chunks.append(chunk)
                        image = b"".join(chunks)
                    finally:
                        result.close()
                    trace("download_complete")
                    stage(f"图片接收完成 · {received:,} 字节")
    except requests.ConnectTimeout as exc:
        trace("network_error", error="ConnectTimeout")
        raise ImageProviderTimeout(
            f"API 连接建立超时：实际 {time.monotonic()-start:.1f}s，"
            f"连接上限 {connect_timeout}s，路线 {route}。"
            "请求是否到达上游未知，请先核对用量再重试。") from exc
    except requests.ReadTimeout as exc:
        elapsed = time.monotonic() - start
        trace("network_error", error="ReadTimeout")
        if phase == "connecting":
            detail = "尚未确认连接建立（DNS/TCP/TLS 或代理握手）。"
        elif phase == "sending":
            detail = "连接已建立，但尚未确认请求写入完成。"
        elif phase == "request_sent":
            detail = "本地请求写入完成，但尚未收到响应头；上游是否接收或生成完成未知。"
        elif phase == "download_headers":
            detail = "下载图片时尚未收到响应头。"
        else:
            detail = f"响应体接收中断（已收到 {received} 字节）。"
        raise ImageProviderTimeout(
            f"API 网络超时：实际 {elapsed:.1f}s，路线 {route}；"
            f"连接上限 {connect_timeout}s，读取上限 {timeout_seconds}s。{detail}"
            "上游可能仍在处理，勿盲目重试。") from exc
    except requests.RequestException as exc:
        elapsed = time.monotonic() - start
        trace("network_error", error=type(exc).__name__)
        reason = str(exc)
        if "IncompleteRead" in reason or "Connection broken" in reason:
            explanation = "响应体不完整，连接被提前关闭"
        elif "write operation timed out" in reason.lower():
            explanation = "发送请求过程中发生写入超时"
        else:
            explanation = "网络连接异常"
        error_type = ImageProviderTimeout if ("timed out" in reason.lower() or "timeout" in reason.lower()) else ImageProviderError
        raise error_type(
            f"API {explanation}：实际 {elapsed:.1f}s，路线 {route}，"
            f"已接收 {received} 字节；{type(exc).__name__}。"
            "请求是否在上游完成未知，请先核对用量。") from exc
    except ImageProviderError:
        trace("provider_error", error="ImageProviderError")
        raise
    check_cancel()
    stage("正在处理生成图片")
    png = _png(image)
    up = {"upscale_applied": False}
    stage("正在保存图片")
    original_name = None
    if getattr(svc, "root", None):
        folder = Path(svc.root) / "generated-images"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / (name := secrets.token_hex(16) + ".png")).write_bytes(png)
    else:
        name = None
    return {
        "created": int(time.time()), "model": service["model"], "size": size,
        "output_format": "png",
        "data": [{"b64_json": base64.b64encode(png).decode("ascii"),
                  "revised_prompt": item.get("revised_prompt") or prompt}],
        "strata": {"image_profile": service["id"], "provider": "api",
                   "reference_count": len(refs), "seconds": round(time.monotonic()-start,2),
                   "image_file": name, **up}
    }
