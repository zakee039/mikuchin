"""Optional, data-only adapter for the Anhao reference gallery archive."""
from __future__ import annotations

import hashlib
import http.client
import io
import json
import logging
import re
import shutil
import stat
import threading
import time
import urllib.request
import uuid
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor, as_completed
from types import SimpleNamespace
from contextlib import contextmanager
from functools import partial
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit, quote

SOURCE = "anhao/ai-pose-gallery-zh"
API = "https://api.github.com/repos/" + SOURCE + "/commits/main"
ARCHIVE = "https://codeload.github.com/" + SOURCE + "/zip/"
GITHUB_TREE = "https://api.github.com/repos/" + SOURCE + "/git/trees/"
GITHUB_RAW = "https://raw.githubusercontent.com/" + SOURCE + "/"
LOG = logging.getLogger("mikuchin.gateway")
MAX_ARCHIVE = 16 * 1024**3
MAX_IMAGE = 32 * 1024**2
DATASETS = {"pose": "pose-zh.json", "costume": "costume-zh.json", "portrait": "portrait-zh.json"}
EXTS = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
SHA = re.compile(r"^[0-9a-f]{40}$")
IMPORT_REVISION = 2
BUILTIN_MIKU_DIR = Path(__file__).resolve().parents[2] / "assets" / "miku-style"
MIKU_PORTRAITS = (
    ("miku-blue.png", "初音未来（标准·蓝）", "Hatsune Miku, turquoise blue twin tails, blue eyes, black and magenta headset"),
    ("miku-green.png", "初音未来（标准·绿）", "Hatsune Miku, mint green twin tails, green eyes, black and magenta headset"),
    ("snow-miku.png", "雪未来（Snow Miku）", "Snow Miku, icy pale blue twin tails, blue eyes, snowflake hair accessory"),
    ("sakura-miku.png", "樱花未来（Sakura Miku）", "Sakura Miku, pastel pink twin tails, pink eyes, cherry blossom hair ornaments"),
)


def _open(url):
    # No user-controlled network address, no redirects to another host.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            raise ValueError("Unexpected upstream redirect")
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect()).open(
        urllib.request.Request(url, headers={"User-Agent": "Mikuchin-Reference/1",
                                             "Accept-Encoding": "identity"}), timeout=90)


def validate_proxy(value):
    if not isinstance(value, str) or len(value) > 512:
        raise ValueError("无效的代理地址")
    value = value.strip()
    if not value:
        return ""
    try:
        parsed = urlsplit(value)
        if (parsed.scheme not in ("http", "https", "socks5", "socks5h")
                or not parsed.hostname or not parsed.port
                or parsed.username is not None or parsed.password is not None
                or parsed.path not in ("", "/") or parsed.query or parsed.fragment
                or any(c.isspace() for c in value)):
            raise ValueError()
    except ValueError:
        raise ValueError("请输入有效的 HTTP / SOCKS5 代理地址（含端口，不含账号密码）") from None
    return value.rstrip("/")


@contextmanager
def _proxy_open(url, *, proxy_url):
    # Explicit per-request routing, isolated from system proxy settings.
    # The fixed GitHub URLs still use TLS verification and reject redirects.
    import requests
    import urllib3
    try:
        with requests.Session() as session:
            session.trust_env = False
            session.proxies = {"http": proxy_url, "https": proxy_url}
            with session.get(url, headers={"User-Agent": "Mikuchin-Reference/1",
                                           "Accept-Encoding": "identity"},
                             timeout=(15, 90), stream=True, allow_redirects=False) as response:
                if response.status_code != 200:
                    raise OSError("GitHub returned HTTP " + str(response.status_code))
                response.raw.decode_content = True
                yield response.raw
    except (requests.RequestException, urllib3.exceptions.HTTPError) as exc:
        raise OSError("代理连接或读取失败：" + type(exc).__name__) from None


def _json_from_github(url, limit, opener=None):
    for attempt in range(3):
        try:
            with (opener or _open)(url) as response:
                return json.loads(response.read(limit))
        except (OSError, http.client.HTTPException, ValueError):
            if attempt == 2:
                raise
            time.sleep(1 + attempt * 2)


def _copy(src, dst, maximum, expected=None, progress=None):
    total = 0
    while expected is None or total < expected:
        data = src.read(min(1024**2, expected-total) if expected is not None else 1024**2)
        if not data:
            break
        total += len(data)
        if total > maximum:
            raise ValueError("Resource exceeds size limit")
        dst.write(data)
        if progress:
            progress(total)
    if expected is not None and total != expected:
        raise ValueError("Incomplete archive")
    return total


def _path(value, folder):
    if not isinstance(value, str) or "\\" in value or ":" in value:
        return None
    p = PurePosixPath(value)
    if p.is_absolute() or ".." in p.parts or not p.parts or p.parts[0] != folder:
        return None
    if p.suffix.lower() not in EXTS or any(not re.fullmatch(r"[A-Za-z0-9_.-]+", x) for x in p.parts):
        return None
    return p.as_posix()


def _download_archive(commit, destination, opener, progress):
    """Download one pinned archive; retain only a complete, readable ZIP."""
    if destination.is_file() and zipfile.is_zipfile(destination):
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    part = destination.with_suffix(".part")
    try:
        with opener(ARCHIVE + commit) as response, part.open("wb") as out:
            headers = getattr(response, "headers", {})
            total = int(headers.get("Content-Length") or 0)
            if total < 0 or total > MAX_ARCHIVE:
                raise ValueError("Archive exceeds size limit")
            started = time.monotonic()
            progress("downloading", 0, total)
            def report(n):
                elapsed = max(time.monotonic() - started, .001)
                progress("downloading", n, total, bytes_per_second=round(n/elapsed))
            _copy(response, out, MAX_ARCHIVE, total or None, report)
        if not zipfile.is_zipfile(part):
            raise zipfile.BadZipFile("Incomplete ZIP archive")
        part.replace(destination)
    finally:
        part.unlink(missing_ok=True)


def _git_blob_matches(path, info):
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size != info.file_size:
            return False
        digest = hashlib.sha1(("blob %d\0" % info.file_size).encode("ascii"))
        with path.open("rb") as f:
            for block in iter(lambda: f.read(1024**2), b""):
                digest.update(block)
        return digest.hexdigest() == info.sha
    except OSError:
        return False


class IncrementalSnapshot:
    """Read the new commit tree and reuse verified installed or cached blobs."""
    def __init__(self, commit, tree_sha, old, cache, opener, progress):
        if not SHA.fullmatch(commit) or not SHA.fullmatch(tree_sha):
            raise ValueError("Invalid GitHub revision")
        self.commit, self.old, self.cache = commit, old, cache
        self.opener, self.progress = opener, progress
        self.members, self.ready = {}, {}
        self.cache.mkdir(parents=True, exist_ok=True)
        tree = _json_from_github(GITHUB_TREE + tree_sha + "?recursive=1", 32*1024**2, opener)
        if tree.get("sha") != tree_sha or tree.get("truncated") or not isinstance(tree.get("tree"), list):
            raise ValueError("Incomplete GitHub tree")
        for item in tree["tree"]:
            path = item.get("path", "")
            if not isinstance(path,str):
                continue
            parts = PurePosixPath(path).parts
            if (not parts or parts[0] not in ("data","img","thumbs")
                    or item.get("type") != "blob" or item.get("mode") not in ("100644","100755")
                    or "\\" in path or ":" in path or PurePosixPath(path).is_absolute() or ".." in parts
                    or not SHA.fullmatch(str(item.get("sha","")))
                    or type(item.get("size")) is not int or not 0 <= item["size"] <= MAX_IMAGE):
                continue
            self.members[path] = SimpleNamespace(filename="ai-pose-gallery-zh-"+commit+"/"+path,
                file_size=item["size"], sha=item["sha"], path=path, external_attr=0, is_dir=lambda:False)

    def infolist(self):
        return list(self.members.values())

    def _cached(self, info):
        old = self.old / info.path
        cache = self.cache / hashlib.sha256(info.path.encode("utf-8")).hexdigest()
        for path in (old,cache):
            if _git_blob_matches(path,info):
                return path
        return None

    def _fetch(self, info):
        cached = self._cached(info)
        if cached is not None:
            return cached
        dest = self.cache / hashlib.sha256(info.path.encode("utf-8")).hexdigest()
        part = dest.with_suffix(".part")
        for attempt in range(3):
            try:
                with self.opener(GITHUB_RAW+self.commit+"/"+quote(info.path,safe="/")) as response, part.open("wb") as out:
                    _copy(response,out,info.file_size,info.file_size)
                    if response.read(1):
                        raise ValueError("Git blob length mismatch")
                if not _git_blob_matches(part,info):
                    raise ValueError("Git blob checksum mismatch")
                part.replace(dest)
                return dest
            except (OSError,ValueError,http.client.HTTPException):
                part.unlink(missing_ok=True)
                if attempt == 2:
                    raise
                time.sleep(1+2*attempt)

    def read(self, info):
        path = self._fetch(info)
        self.ready[info.path] = path
        return path.read_bytes()

    def open(self, info):
        path = self.ready.get(info.path)
        if path is None:
            path = self._fetch(info)
        return path.open("rb")

    def prepare(self, infos):
        missing = []
        for info in infos:
            path = self._cached(info)
            if path is None:
                missing.append(info)
            else:
                self.ready[info.path] = path
        received = done = 0
        total = sum(info.file_size for info in missing)
        reused = len(infos)-len(missing)
        self.progress("incremental",0,total,files_done=0,files_total=len(missing),reused=reused)
        with ThreadPoolExecutor(max_workers=8) as pool:
            futures = {pool.submit(self._fetch,info):info for info in missing}
            try:
                for future in as_completed(futures):
                    info = futures[future]
                    self.ready[info.path] = future.result()
                    received += info.file_size
                    done += 1
                    self.progress("incremental",received,total,files_done=done,files_total=len(missing),reused=reused)
            except BaseException:
                for future in futures:
                    future.cancel()
                raise
        self.progress("importing",received,total,files_done=done,files_total=len(missing),reused=reused)


class ReferenceLibrary:
    def __init__(self, root):
        self.root = Path(root)
        self.lock = threading.RLock()
        self.install_lock = threading.Lock()
        self.progress = {}
        self._catalog = None
        self._local_catalog = {}
        self._facet_catalog = None

    def _local_items(self):
        """Bundled portraits, with legacy local files as fallback."""
        from PIL import Image
        folder = self.root.parent / "miku-style"
        items = {}
        for filename, name, prompt in MIKU_PORTRAITS:
            builtin = BUILTIN_MIKU_DIR / filename
            path = builtin if builtin.is_file() and not BUILTIN_MIKU_DIR.is_symlink() and not builtin.is_symlink() else folder / filename
            try:
                if path.parent.is_symlink() or path.is_symlink() or not path.is_file():
                    self._local_catalog.pop(filename, None)
                    continue
                st = path.stat()
                if not 0 < st.st_size <= MAX_IMAGE:
                    self._local_catalog.pop(filename, None)
                    continue
                signature = (str(path), st.st_size, st.st_mtime_ns, st.st_ctime_ns)
                cached = self._local_catalog.get(filename)
                if cached is None or cached[0] != signature:
                    self._local_catalog.pop(filename, None)
                    raw = path.read_bytes()
                    if len(raw) > MAX_IMAGE:
                        continue
                    with Image.open(io.BytesIO(raw)) as image:
                        if image.format != "PNG" or image.width * image.height > 16_000_000:
                            continue
                        image.verify()
                    with Image.open(io.BytesIO(raw)) as image:
                        image.thumbnail((240, 320), Image.Resampling.LANCZOS)
                        out = io.BytesIO()
                        image.convert("RGB").save(out, "WEBP", quality=85)
                    ident = hashlib.sha256(b"miku-style:" + filename.encode("ascii") + b":" + raw).hexdigest()[:32]
                    entry = {"id": ident, "type": "portrait", "name": name,
                             "category": "Miku style", "prompt": prompt,
                             "search": name + " Miku style " + prompt}
                    cached = (signature, entry, raw, out.getvalue())
                    self._local_catalog[filename] = cached
                items[cached[1]["id"]] = cached
            except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
                self._local_catalog.pop(filename, None)
        return items

    def entry(self, ident):
        with self.lock:
            _, _, items = self._current()
            if ident in items:
                return items[ident]
            local = self._local_items().get(ident)
            if local is None:
                raise ValueError("Reference unavailable")
            return local[1]

    def _current(self):
        try:
            generation = (self.root / "current").read_text(encoding="ascii").strip()
            if not re.fullmatch(r"[a-f0-9]{32}", generation):
                raise ValueError("Invalid generation")
            folder = self.root / generation
            if folder.is_symlink():
                raise ValueError("Invalid generation")
            if self._catalog is None or self._catalog[0] != generation:
                data = json.loads((folder / "index.json").read_text(encoding="utf-8"))
                if data.get("schema") != 1:
                    raise ValueError("Unsupported index")
                self._catalog = (generation, data, {x["id"]: x for x in data["items"]})
            return folder, self._catalog[1], self._catalog[2]
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return None, {}, {}

    def status(self):
        with self.lock:
            _, data, _ = self._current()
            return {"installed": bool(data), "commit": data.get("commit"),
                    "count": len(data.get("items", [])), "bytes": data.get("bytes", 0),
                    "skipped": data.get("skipped", 0), "source": SOURCE,
                    "custom_count": len(self._local_items()),
                    "needs_repair": bool(data) and data.get("import_revision", 1) < IMPORT_REVISION,
                    "progress": dict(self.progress), "active": self.install_lock.locked(),
                    "proxy_supported": True}

    def random_pool(self, kind, filters=None):
        """Use the same full, unpaginated intersection as the picker."""
        if kind not in DATASETS:
            raise ValueError("invalid random material category")
        if filters is None:
            filters = {}
        if not isinstance(filters,dict) or set(filters)-{"category","first","second","tags","q"}:
            raise ValueError("invalid random material filters")
        category,first,second,q = (filters.get(k,"") for k in ("category","first","second","q"))
        tags=filters.get("tags",[])
        if (any(not isinstance(v,str) or len(v)>limit for v,limit in
                ((category,100),(first,240),(second,240),(q,200)))
                or not isinstance(tags,list) or len(tags)>100
                or any(not isinstance(t,str) or not t or len(t)>240 for t in tags)
                or (kind!="costume" and tags) or (kind=="costume" and second)):
            raise ValueError("invalid random material filters")
        with self.lock:
            matches,_ = self._matching(kind,q,category,first,second,tags)
            return list(dict.fromkeys(x["id"] for x in matches))

    def _facets(self, folder):
        """Read retained source metadata once per immutable installed generation.

        Join only to the verified catalog by kind and original image path. Old
        indexes keep their original IDs; no image reads or index rewrite.
        """
        if folder is None:
            return {}
        if self._facet_catalog is not None and self._facet_catalog[0] == folder:
            return self._facet_catalog[1]
        result = {}
        sources = list(DATASETS.items()) + [("costume", "costume-shisei-zh.json")]
        for kind, filename in sources:
            path = folder / "data" / filename
            try:
                if path.is_symlink() or path.parent.is_symlink() or path.stat().st_size > 32*1024**2:
                    continue
                rows = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(rows, list) or len(rows) > 20000:
                    continue
            except (OSError, ValueError, TypeError):
                continue
            def clean(value):
                return value.strip()[:240] if isinstance(value,str) else ""
            for row in rows:
                if not isinstance(row,dict):
                    continue
                tags = row.get("标签")
                tags = sorted({clean(t) for t in tags if clean(t)}) if isinstance(tags,list) else []
                if kind == "pose":
                    first, second = [clean(row.get("分类"))], [clean(row.get("角度"))]
                elif kind == "portrait":
                    first, second = [clean(row.get("发长"))], [clean(row.get("发型名称"))]
                elif filename == "costume-shisei-zh.json":
                    # Only expose dynasty and remaining original tags. The
                    # deeper per-costume views remain searchable, not a fourth facet.
                    dynasties = {"商","周","秦","汉","魏晋","隋","唐","五代","宋","辽","金","元","明","清","民国"}
                    first = [t for t in tags if t in dynasties]
                    second = [t for t in tags if t not in dynasties]
                else:
                    first = second = tags
                facet = (tuple(t for t in first if t), tuple(t for t in second if t))
                views = row.get("views") if filename == "costume-shisei-zh.json" else None
                paths = [v.get("原图") for v in views if isinstance(v,dict)] if isinstance(views,list) and views else [row.get("原图")]
                for raw in paths:
                    image = _path(raw,"img")
                    if image:
                        result[(kind,image)] = facet
        self._facet_catalog = (folder,result)
        return result

    def _matching(self, kind, query, category, first, second, tags):
        folder, data, _ = self._current()
        q = query.casefold().split()
        safe = [x for x in data.get("items", []) if x["type"] == kind]
        if kind == "portrait":
            safe += [x[1] for x in self._local_items().values()]
        facets = self._facets(folder)
        cats = sorted({x["category"] for x in safe})
        if "Miku style" in cats:
            cats.remove("Miku style")
            cats.insert(0, "Miku style")
        def values(item):
            return facets.get((kind,item.get("image")), ((),()))
        category_pool = [x for x in safe if not category or x["category"] == category]
        first_options = sorted({v for x in category_pool for v in values(x)[0]})
        first_pool = [x for x in category_pool if not first or first in values(x)[0]]
        # Do not make tags depend on the currently chosen tags: users can
        # remove an incompatible tag or deliberately get an empty result.
        second_options = sorted({v for x in first_pool for v in values(x)[1]})
        matches = [x for x in first_pool
                   if (not second or second in values(x)[1])
                   and all(t in values(x)[1] for t in tags)
                   and all(w in x["search"].casefold() for w in q)]
        return matches, {"categories":cats,"first_options":first_options,"second_options":second_options}

    def search(self, kind, query, category, page, first="", second="", tags=()):
        with self.lock:
            matches,options=self._matching(kind,query,category,first,second,tags)
            return {"total":len(matches), **options, "page":page, "random_batch_features":3,
                    "items":[{k:x[k] for k in ("id","name","category","prompt","type")}
                             for x in matches[(page-1)*48:page*48]]}

    def image(self, ident, thumbnail=False):
        with self.lock:
            folder, _, items = self._current()
            item = items.get(ident)
            if not item:
                local = self._local_items().get(ident)
                if local is None:
                    raise ValueError("Reference unavailable")
                return (local[3], "image/webp") if thumbnail else (local[2], "image/png")
            p = folder / item["thumb" if thumbnail else "image"]
            if p.is_symlink() or not p.is_file() or p.stat().st_size > MAX_IMAGE:
                raise ValueError("Reference unavailable")
            return p.read_bytes(), EXTS[p.suffix.lower()]

    def _phase(self, phase, received=0, total=0, **details):
        with self.lock:
            self.progress = {"phase": phase, "received": received, "total": total, **details}

    def start_install(self, on_done, proxy_url=""):
        proxy_url = validate_proxy(proxy_url)
        if not self.install_lock.acquire(blocking=False):
            raise ValueError("Reference installation already running")
        self._phase("checking")
        def run():
            try:
                self.install(_claimed=True, proxy_url=proxy_url)
            except Exception:
                LOG.exception("Reference download/install failed")
            finally:
                on_done()
        try:
            threading.Thread(target=run, name="reference-install", daemon=True).start()
        except BaseException:
            self._phase("failed", error="无法启动素材下载任务")
            self.install_lock.release()
            raise

    def install(self, stream=None, size=None, _claimed=False, proxy_url=""):
        proxy_url = validate_proxy(proxy_url)
        if not _claimed and not self.install_lock.acquire(blocking=False):
            raise ValueError("Reference installation already running")
        temporary = None
        final = "idle"
        try:
            self.root.mkdir(parents=True, exist_ok=True)
            temporary = self.root / (".import-" + uuid.uuid4().hex)
            temporary.mkdir()
            archive = temporary / "source.zip"
            commit = None
            snapshot = None
            if stream is None:
                opener = partial(_proxy_open, proxy_url=proxy_url) if proxy_url else _open
                self._phase("checking")
                revision = _json_from_github(API, 2*1024**2, opener)
                commit = revision["sha"]
                if not isinstance(commit, str) or not SHA.fullmatch(commit):
                    raise ValueError("Invalid upstream commit")
                status = self.status()
                if status["commit"] == commit and not status["needs_repair"]:
                    final = "unchanged"
                    return {**self.status(), "unchanged": True}
                with self.lock:
                    old_folder, _, _ = self._current()
                if old_folder is not None:
                    tree_sha = revision["commit"]["tree"]["sha"]
                    snapshot = IncrementalSnapshot(commit,tree_sha,old_folder,
                        self.root/"incremental"/commit,opener,self._phase)
                else:
                    archive = self.root / "archives" / (commit + ".zip")
                    _download_archive(commit, archive, opener, self._phase)
            else:
                if not isinstance(size, int) or not 0 < size <= MAX_ARCHIVE:
                    raise ValueError("Invalid archive size")
                self._phase("uploading", 0, size)
                with archive.open("wb") as out:
                    _copy(stream, out, MAX_ARCHIVE, size, lambda n: self._phase("uploading", n, size))
            self._phase("importing")
            new = temporary / "data"
            new.mkdir()
            if snapshot is not None:
                manifest = self._convert(snapshot,new,commit)
            else:
                try:
                    with zipfile.ZipFile(archive) as z:
                        manifest = self._convert(z, new, commit)
                except (zipfile.BadZipFile, ValueError):
                    archive.unlink(missing_ok=True)
                    raise
            (new / "index.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
            generation = uuid.uuid4().hex
            with self.lock:
                old, _, _ = self._current()
                new.replace(self.root / generation)
                pointer = temporary / "current"
                pointer.write_text(generation, encoding="ascii")
                pointer.replace(self.root / "current")
                self._catalog = None
                if old:
                    shutil.rmtree(old, ignore_errors=True)
            if snapshot is not None:
                shutil.rmtree(snapshot.cache,ignore_errors=True)
            elif stream is None:
                archive.unlink(missing_ok=True)
            final = "done"
            return self.status()
        except Exception as exc:
            final = "failed"
            error = (str(exc) if isinstance(exc, ValueError) else
                     "代理连接或读取失败，请检查代理地址和节点" if proxy_url and isinstance(exc, (OSError, http.client.HTTPException)) else
                     "网络连接或读取失败" if isinstance(exc, (TimeoutError, urllib.error.URLError, http.client.HTTPException)) else
                     "ZIP 文件不完整或损坏" if isinstance(exc, zipfile.BadZipFile) else
                     type(exc).__name__)
            self._phase("failed", error=error[:300])
            raise
        finally:
            if temporary is not None:
                shutil.rmtree(temporary, ignore_errors=True)
            if final != "failed":
                self._phase(final)
            self.install_lock.release()

    def _convert(self, z, target, commit):
        members = {}
        roots = set()
        for info in z.infolist():
            p = PurePosixPath(info.filename)
            if (p.is_absolute() or ".." in p.parts or "\\" in info.filename or ":" in info.filename
                    or stat.S_ISLNK(info.external_attr >> 16)):
                raise ValueError("Unsafe ZIP entry")
            if info.is_dir():
                continue
            if len(p.parts) < 2:
                raise ValueError("Expected GitHub archive root")
            roots.add(p.parts[0])
            relative = "/".join(p.parts[1:])
            if relative in members:
                raise ValueError("Duplicate ZIP entry")
            members[relative] = info
        if len(roots) != 1 or len(members) > 50000:
            raise ValueError("Unsupported archive structure")
        if commit is not None and roots != {"ai-pose-gallery-zh-" + commit}:
            raise ValueError("Archive revision does not match requested commit")
        if commit is None:
            suffix = next(iter(roots)).rsplit("-", 1)[-1]
            if SHA.fullmatch(suffix):
                commit = suffix
        rows, copied, used, skipped = [], set(), set(), 0
        size = 0
        datasets = list(DATASETS.items())
        if "data/costume-shisei-zh.json" in members:
            datasets.append(("costume", "costume-shisei-zh.json"))
        for kind, name in datasets:
            meta = members.get("data/" + name)
            if not meta or meta.file_size > 32*1024**2:
                raise ValueError("Missing or invalid dataset: " + name)
            raw_meta = z.read(meta)
            items = json.loads(raw_meta)
            meta_path = target/"data"/name
            meta_path.parent.mkdir(parents=True,exist_ok=True)
            meta_path.write_bytes(raw_meta)
            if not isinstance(items, list) or not items or len(items) > 20000:
                raise ValueError("Unsupported dataset: " + name)
            if name == "costume-shisei-zh.json":
                # Each original costume can have several real views, each
                # with its own image. Flatten into selectable reference rows.
                expanded = []
                for row in items:
                    if not isinstance(row, dict):
                        raise ValueError("Invalid costume entry")
                    views = row.get("views")
                    if isinstance(views, list) and views:
                        for view in views:
                            if not isinstance(view, dict):
                                raise ValueError("Invalid costume view")
                            angle = str(view.get("label") or view.get("id") or "")
                            expanded.append({**row, **view,
                                             "id": str(row.get("id")) + ":" + str(view.get("id")),
                                             "服装名称": str(row.get("服装名称") or "") + " · " + angle,
                                             "角度": angle,
                                             "检索": str(row.get("检索") or "") + " " + angle})
                    else:
                        expanded.append(row)
                items = expanded
            for row in items:
                if not isinstance(row, dict):
                    raise ValueError("Invalid catalog entry")
                title = str(row.get("姿势名称") or row.get("服装名称") or row.get("标题") or "")
                cat = str(row.get("体系") or row.get("分类") or row.get("分区") or "")
                search = str(row.get("检索") or title + " " + cat)
                # Categories are metadata, not file-validity checks.
                # Online-only assets are not mirrored.
                img = _path(row.get("原图"), "img")
                thumb = _path(row.get("缩略图"), "thumbs") or img
                if not img or img not in members or not title:
                    skipped += 1
                    continue
                if thumb not in members:
                    thumb = img
                # IDs are assigned from verified image bytes below, identically
                # for ZIP and incremental imports.
                source_id = str(row.get("id"))
                for path in (img, thumb):
                    if path in copied:
                        continue
                    info = members[path]
                    if not 0 < info.file_size <= MAX_IMAGE:
                        raise ValueError("Invalid image size")
                    size += info.file_size
                    if size > MAX_ARCHIVE:
                        raise ValueError("Expanded resources too large")
                    copied.add(path)
                descriptor = " ".join(str(row.get(k) or "") for k in
                                      ("姿势名称","角度","服装名称","关键词","标题","发长","发型名称"))
                rows.append({"source_id":source_id,"type":kind,"name":title[:240],"category":cat[:100],
                             "image":img,"thumb":thumb,"prompt":descriptor.strip()[:1000],
                             "search":search[:3000]})
        if not rows or any(not any(x["type"] == k for x in rows) for k in DATASETS):
            raise ValueError("No usable records for one or more datasets")
        if isinstance(z,IncrementalSnapshot):
            z.prepare([members[path] for path in sorted(copied)])
        from PIL import Image
        invalid = set()
        crcs = {}
        for path in sorted(copied):
            info = members[path]
            dest = target / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, dest.open("wb") as dst:
                _copy(src, dst, MAX_IMAGE, info.file_size)
            try:
                with Image.open(dest) as picture:
                    if picture.width * picture.height > 16_000_000 or Image.MIME.get(picture.format) != EXTS[dest.suffix.lower()]:
                        raise ValueError("Invalid imported image: " + path)
                    picture.verify()
                crc = 0
                with dest.open("rb") as f:
                    for block in iter(lambda:f.read(1024**2),b""):
                        crc = zlib.crc32(block,crc)
                crcs[path] = crc
            except (ValueError, OSError, Image.DecompressionBombError, SyntaxError):
                invalid.add(path)
                dest.unlink(missing_ok=True)
                size -= info.file_size
                LOG.warning("Skipping invalid reference image: %s", path)
        if invalid:
            valid_rows = []
            for row in rows:
                if row["image"] in invalid:
                    skipped += 1
                    continue
                if row["thumb"] in invalid:
                    row["thumb"] = row["image"]
                valid_rows.append(row)
            rows = valid_rows
        if not rows or any(not any(x["type"] == k for x in rows) for k in DATASETS):
            raise ValueError("No usable records for one or more datasets")
        for row in rows:
            ident = hashlib.sha256((row["type"]+":"+row.pop("source_id")+":"+str(crcs[row["image"]])+":"+str(crcs[row["thumb"]])).encode()).hexdigest()[:32]
            if ident in used:
                raise ValueError("Duplicate reference ID")
            used.add(ident)
            row["id"] = ident
        return {"schema":1,"import_revision":IMPORT_REVISION,"commit":commit,"items":rows,"bytes":size,"skipped":skipped}
