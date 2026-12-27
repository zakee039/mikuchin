"""Mikuchin Native's persistent *online* image task queue.

Offline drafts never call providers. Only an explicit activate/retry submits a
chargeable request. Worker execution is independent of browser connections.
The Gateway never runs provider jobs. Only the separate supervised Image
Worker claims and executes jobs; uncertain jobs are never replayed on reboot.
Local GPU/4x and gallery mutation are deliberately separate future adapters.
"""
from __future__ import annotations

import base64
import contextlib
import logging
import os
import hashlib
import io
import json
import re
import secrets
import random
import math
import sqlite3
import threading
import time
from pathlib import Path

from PIL import Image, ImageOps

try:
    from . import image_providers as providers
    from . import gallery
    from . import local_images
    from . import image_batch
except ImportError:  # standalone python -m unittest discover -s backend/gateway
    import image_providers as providers
    import gallery
    import local_images
    import image_batch

JOB_ID = re.compile(r"img-[a-f0-9]{24}\Z")
CHAT_ID = re.compile(r"[a-f0-9]{32}\Z")
REF_ID = re.compile(r"[a-f0-9]{64}\Z")
SIZE = re.compile(r"\d{3,4}x\d{3,4}\Z")
MAX_PENDING = 1000
MAX_BATCH_PENDING = MAX_PENDING
FIELDS = frozenset(("prompt", "positive_prompt", "natural_prompt", "negative_prompt", "extra_prompt",
                   "size", "steps", "seed", "strata_upscale", "strata_image_profile",
                   "strata_reference_mode", "strata_reference_assets", "response_format",
                   "strata_lora_id", "strata_denoise_strength", "strata_auto_retry", "strata_retry_timeout", "strata_timeout_seconds", "strata_resolution_mode", "strata_resolution_long_edge", "strata_batch_reference_assets"))


LOG = logging.getLogger("mikuchin.image-jobs")
DB_TIMEOUT = 5.0
HEALTH_DB_TIMEOUT = 0.15


@contextlib.contextmanager
def image_db_gate(path, timeout=DB_TIMEOUT):
    """Serialize short SQLite transactions across Gateway, Worker and Supervisor.

    Separate OS-held lock file; never hold it while calling a paid provider.
    Process exit releases the lock. Never remove the lock file while running.
    """
    deadline = time.monotonic() + timeout
    lock_path = Path(path).with_name("native-image-db.lock")
    with lock_path.open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            def acquire():
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            def release():
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            def acquire():
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            def release():
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        while True:
            try:
                acquire()
                break
            except OSError:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise sqlite3.OperationalError("image database admission timeout") from None
                time.sleep(min(.01, remaining))
        try:
            yield
        finally:
            release()


class ImageJobStore:
    def __init__(self, root, *, embedded_worker=False):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "native-image-jobs.sqlite3"
        self.lock = threading.RLock()
        self.embedded_worker = embedded_worker  # unit-test-only adapter
        self.queue = None
        self.thread = None
        if embedded_worker:
            from queue import Queue
            self.queue = Queue()
        self._provider = providers.generate
        with self._db() as db:
            # SQLite WAL has repeatedly returned SQLITE_PROTOCOL on Windows.
            # A serialized rollback journal avoids the WAL shared-memory
            # locking protocol. SQLite migrates/checkpoints the old WAL itself;
            # never delete WAL/SHM files or replay jobs manually.
            if os.name == "nt":
                mode = db.execute("PRAGMA journal_mode=DELETE").fetchone()[0]
                if mode.lower() != "delete":
                    raise sqlite3.OperationalError("image database journal migration failed")
            db.executescript("""
            CREATE TABLE IF NOT EXISTS jobs(
                id TEXT PRIMARY KEY,kind TEXT NOT NULL DEFAULT 'generate',
                state TEXT NOT NULL,phase TEXT NOT NULL,request_json TEXT NOT NULL,
                result_json TEXT NOT NULL DEFAULT '{}',error TEXT NOT NULL DEFAULT '',
                profile_id TEXT NOT NULL, prompt_summary TEXT NOT NULL,
                requested_size TEXT NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,
                started_at REAL,finished_at REAL,source_id TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS jobs_created ON jobs(created DESC);
            CREATE TABLE IF NOT EXISTS job_events(
                seq INTEGER PRIMARY KEY, job_id TEXT NOT NULL,
                at REAL NOT NULL, message TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS job_events_by_job ON job_events(job_id,seq);
            CREATE TRIGGER IF NOT EXISTS job_events_create AFTER INSERT ON jobs BEGIN
                INSERT INTO job_events(job_id,at,message) VALUES(NEW.id,NEW.created,NEW.phase);
            END;
            CREATE TRIGGER IF NOT EXISTS job_events_phase AFTER UPDATE ON jobs
                WHEN OLD.phase != NEW.phase OR OLD.state != NEW.state BEGIN
                INSERT INTO job_events(job_id,at,message) VALUES(NEW.id,NEW.updated,NEW.phase);
            END;
            CREATE TRIGGER IF NOT EXISTS job_events_delete AFTER DELETE ON jobs BEGIN
                DELETE FROM job_events WHERE job_id=OLD.id;
            END;
            -- Stable idempotency keys for explicit user-initiated chat images.
            -- A browser refresh/timeout must never trigger a second paid job.
            CREATE TABLE IF NOT EXISTS chat_image_requests(
                session_id TEXT NOT NULL, request_id TEXT NOT NULL,
                job_id TEXT NOT NULL UNIQUE, created REAL NOT NULL,
                PRIMARY KEY(session_id, request_id)
            );
            CREATE INDEX IF NOT EXISTS chat_image_session
              ON chat_image_requests(session_id, created);
            CREATE TABLE IF NOT EXISTS image_batch_submissions(
                draft_id TEXT PRIMARY KEY, job_ids TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS worker_status(
                singleton INTEGER PRIMARY KEY CHECK(singleton=1),
                pid INTEGER NOT NULL, updated REAL NOT NULL
            );
            """)
            if os.name != "nt":
                db.execute("PRAGMA journal_mode=WAL")
            if "hidden" not in {r["name"] for r in db.execute("PRAGMA table_info(jobs)")}:
                db.execute("ALTER TABLE jobs ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0")
            if "stop_pending" not in {r["name"] for r in db.execute("PRAGMA table_info(jobs)")}:
                db.execute("ALTER TABLE jobs ADD COLUMN stop_pending INTEGER NOT NULL DEFAULT 0")
            db.execute("""CREATE TABLE IF NOT EXISTS job_images(
                job_id TEXT NOT NULL,image_id TEXT NOT NULL,PRIMARY KEY(job_id,image_id))""")
            db.execute("CREATE INDEX IF NOT EXISTS job_images_by_image ON job_images(image_id)")
            db.execute("""CREATE TRIGGER IF NOT EXISTS job_images_delete AFTER DELETE ON jobs BEGIN
                DELETE FROM job_images WHERE job_id=OLD.id; END""")
            db.execute("CREATE TABLE IF NOT EXISTS image_job_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
            if not db.execute("SELECT 1 FROM image_job_meta WHERE key='provenance_v1'").fetchone():
                for row in db.execute("SELECT id,result_json FROM jobs WHERE kind='generate'").fetchall():
                    self._link_result(db,row["id"],json.loads(row["result_json"]))
                for row in db.execute("SELECT source_id,result_json FROM jobs WHERE kind='upscale' ORDER BY created").fetchall():
                    self._link_variant(db,row["source_id"],json.loads(row["result_json"]).get("image_id"))
                self._sync_variant_links(db)
                db.execute("INSERT INTO image_job_meta VALUES('provenance_v1','1')")

    def worker_healthy(self, db=None, *, timeout=DB_TIMEOUT):
        if db is None:
            with self._db(timeout=timeout) as conn:
                return self.worker_healthy(conn)
        row = db.execute("SELECT updated FROM worker_status WHERE singleton=1").fetchone()
        return bool(row and time.time() - row["updated"] < 4)

    def worker_pid(self):
        with self._db() as db:
            row = db.execute("SELECT pid FROM worker_status WHERE singleton=1").fetchone()
        return row["pid"] if row else None

    def worker_last_heartbeat(self):
        with self._db() as db:
            row = db.execute("SELECT updated FROM worker_status WHERE singleton=1").fetchone()
        return row["updated"] if row else 0.0

    def activity(self, *, timeout=DB_TIMEOUT):
        """Cheap, privacy-safe snapshot for the Tauri/Gateway monitor."""
        with self._db(timeout=timeout) as db:
            counts = dict(db.execute(
                "SELECT state, COUNT(*) FROM jobs WHERE state IN ('running', 'draft') GROUP BY state"
            ).fetchall())
            first = db.execute(
                "SELECT phase FROM jobs WHERE state='running' ORDER BY created ASC LIMIT 1"
            ).fetchone()
        return {"running": counts.get("running", 0),
                "drafts": counts.get("draft", 0),
                "phase": first["phase"][:120] if first else ""}

    def heartbeat(self):
        with self._db(timeout=.5) as db:
            db.execute("""INSERT INTO worker_status(singleton,pid,updated)
                VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET
                pid=excluded.pid,updated=excluded.updated""",(os.getpid(),time.time()))

    def worker_offline(self):
        with self._db() as db:
            db.execute("DELETE FROM worker_status WHERE singleton=1")

    def fail_uncertain_on_worker_restart(self):
        """Never auto-reissue possibly billed provider requests after a crash."""
        with self._db() as db:
            db.execute("""UPDATE jobs SET state='failed',phase='独立 Worker 已重启，未自动重试',
                          error='上次 Worker 退出时任务未完成；提供商可能已经计费，请核对后手动重试',
                          finished_at=?,updated=? WHERE state IN ('running','queued','working')""",
                       (time.time(),time.time()))

            db.execute("UPDATE jobs SET stop_pending=0 WHERE stop_pending=1")
            self._purge_hidden(db)

    def take_pending(self, eligible=None):
        """Atomically claim the oldest eligible job without prematurely starting it.

        The independent Worker can skip a service whose configured API
        concurrency is full and claim another service's job instead. Eligibility
        only filters *queued* jobs; never rewrites an active request or
        automatically retries a possibly billable provider operation.
        """
        with self._db() as db:
            rows = db.execute("""SELECT id,request_json FROM jobs WHERE state='running'
                    AND phase='排队等待执行' ORDER BY created ASC LIMIT ?""",
                              (MAX_BATCH_PENDING,)).fetchall()
            for row in rows:
                request=json.loads(row["request_json"])
                if eligible is not None and not eligible(request):
                    continue
                cursor = db.execute("""UPDATE jobs SET phase='准备请求提供商',updated=?
                    WHERE id=? AND state='running' AND phase='排队等待执行'""",
                                    (time.time(),row["id"]))
                if cursor.rowcount == 1:
                    return row["id"], request
            return None

    @contextlib.contextmanager
    def _db(self, *, timeout=DB_TIMEOUT):
        deadline = time.monotonic() + timeout
        if not self.lock.acquire(timeout=timeout):
            raise sqlite3.OperationalError("image database local admission timeout")
        try:
            with image_db_gate(self.path, max(0, deadline-time.monotonic())):
                remaining = max(.001, deadline-time.monotonic())
                with contextlib.closing(sqlite3.connect(self.path, timeout=remaining)) as conn:
                    conn.row_factory = sqlite3.Row
                    conn.execute("PRAGMA busy_timeout=%d" % max(1, int(remaining*1000)))
                    try:
                        yield conn
                        conn.commit()
                    except BaseException as exc:
                        conn.rollback()
                        if isinstance(exc, sqlite3.Error):
                            LOG.warning("Image SQLite operation failed: %s (%s)",
                                        type(exc).__name__, getattr(exc, "sqlite_errorname", "unknown"))
                        raise
        finally:
            self.lock.release()

    @staticmethod
    def _public(row):
        result = dict(row)
        result["result"] = json.loads(result.pop("result_json"))
        result["request"] = json.loads(result.pop("request_json"))
        start, finish = result.get("started_at"),result.get("finished_at")
        result["elapsed_s"] = round(max(0,(finish or time.time()) - start),1) if start else None
        result["legacy_timer_unknown"] = start is None and result["state"] != "draft"
        if result["state"] == "failed":
            try:
                from .image_tool_feedback import classify_error
            except ImportError:  # standalone unittest discovery
                from image_tool_feedback import classify_error
            result["error_category"] = classify_error(result.get("error"))[0]
        return result

    @staticmethod
    def _check_id(ident):
        if not isinstance(ident,str) or not JOB_ID.fullmatch(ident):
            raise ValueError("invalid image task ID")
        return ident

    def _reference_path(self, ident):
        if not isinstance(ident,str) or not REF_ID.fullmatch(ident):
            raise ValueError("invalid image reference ID")
        file = self.root / "image-job-references" / (ident + ".bin")
        if file.is_symlink(): raise ValueError("reference symlink is not allowed")
        return file

    def reference_bytes(self, ident):
        file = self._reference_path(ident)
        if not file.is_file() or not 0 < file.stat().st_size <= 5 * 1024 * 1024:
            raise ValueError("reference image not found")
        data = file.read_bytes()
        if hashlib.sha256(data).hexdigest() != ident:
            raise ValueError("reference checksum mismatch")
        with Image.open(io.BytesIO(data)) as image:
            mime = {"PNG":"image/png","JPEG":"image/jpeg","WEBP":"image/webp"}.get(image.format)
            if mime is None: raise ValueError("invalid reference image")
        return data,mime

    def _store_ref(self, data_url):
        if not isinstance(data_url,str) or len(data_url) > 7_200_000:
            raise ValueError("reference image is too large")
        match = re.fullmatch(r"data:image/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)",data_url)
        if not match: raise ValueError("expected base64 PNG/JPEG/WebP data URL")
        try:
            raw = base64.b64decode(match.group(2),validate=True)
            if not 0 < len(raw) <= 5 * 1024 * 1024:
                raise ValueError("reference exceeds 5 MB")
            with Image.open(io.BytesIO(raw)) as image:
                if image.format != {"jpeg":"JPEG","png":"PNG","webp":"WEBP"}[match.group(1)] \
                        or image.width * image.height > 16_000_000:
                    raise ValueError("invalid image format or dimensions")
                image.verify()
        except (ValueError,OSError,base64.binascii.Error,Image.DecompressionBombError) as exc:
            raise ValueError("invalid reference image") from exc
        ident = hashlib.sha256(raw).hexdigest()
        file = self._reference_path(ident)
        file.parent.mkdir(exist_ok=True)
        if not file.exists():
            temp = file.with_suffix("." + secrets.token_hex(6) + ".tmp")
            try:
                temp.write_bytes(raw)
                temp.replace(file)
            finally: temp.unlink(missing_ok=True)
        return ident

    def _prepare(self, request):
        if not isinstance(request,dict) or set(request) - FIELDS:
            raise ValueError("invalid image request fields")
        result = {key:val for key,val in request.items() if key in FIELDS and key not in ("strata_reference_assets", "strata_batch_reference_assets")}
        for field,limit in (("prompt",16000),("positive_prompt",12000),
                            ("natural_prompt",6000),("negative_prompt",3000),("extra_prompt",3000)):
            if not isinstance(result.get(field,""),str) or len(result.get(field,"")) > limit:
                raise ValueError(field + " must be short text")
        profile = result.get("strata_image_profile","default")
        if not isinstance(profile,str) or len(profile) > 64:
            raise ValueError("invalid image profile")
        result["strata_image_profile"] = profile
        resolution_mode=result.get("strata_resolution_mode")
        if resolution_mode is not None and resolution_mode not in ("fixed","first"):
            raise ValueError("invalid image resolution mode")
        edge=result.get("strata_resolution_long_edge")
        if edge is not None and (type(edge) is not int or edge not in (672,800,1024,1248,1536)):
            raise ValueError("invalid reference long edge")
        timeout=result.get("strata_timeout_seconds")
        if timeout is not None and (type(timeout) is not int or not 30<=timeout<=1200):
            raise ValueError("API timeout must be between 30 and 1200 seconds")
        retries = result.get("strata_auto_retry", 0)
        if type(retries) is not int or retries not in (0,3,5,10,20):
            raise ValueError("invalid auto retry count")
        if type(result.get("strata_retry_timeout", False)) is not bool:
            raise ValueError("invalid retry timeout flag")
        mode = result.get("strata_upscale","auto")
        if mode not in ("off","auto","4x",None):
            raise ValueError("invalid native upscale mode")
        if mode == "4x" and not local_images.upscaler_ready(self):
            raise ValueError("native 4x upscaler is not configured")
        if result.get("strata_lora_id") not in (None,"","none"):
            ident = result["strata_lora_id"]
            if not isinstance(ident,str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}",ident):
                raise ValueError("invalid image LoRA id")
        if result.get("strata_denoise_strength") is not None:
            strength = result["strata_denoise_strength"]
            if type(strength) not in (int,float) or not 0.05 <= strength <= 1:
                raise ValueError("invalid image denoise strength")
        if result.get("strata_reference_mode", "none") not in ("none","single","multi"):
            raise ValueError("invalid image reference mode")
        if result.get("response_format", "url") not in ("url",):
            raise ValueError("only URL image results are supported")
        size = result.get("size","1024x1024")
        if not isinstance(size,str) or not SIZE.fullmatch(size):
            raise ValueError("invalid image size")
        if result.get("seed") is not None and (type(result["seed"]) is not int or not 0 <= result["seed"] <= 2**31-1):
            raise ValueError("invalid seed")
        if result.get("steps") is not None and (type(result["steps"]) is not int or not 1 <= result["steps"] <= 100):
            raise ValueError("invalid steps")
        refs = request.get("strata_reference_assets",[])
        if not isinstance(refs,list) or len(refs) > 8:
            raise ValueError("too many reference images")
        saved=[]
        for index,item in enumerate(refs):
            if not isinstance(item,dict): raise ValueError("invalid reference description")
            name=item.get("name",f"参考图 {index+1}")
            if not isinstance(name,str): raise ValueError("invalid reference name")
            ident = item.get("id")
            if ident is not None: self.reference_bytes(ident)
            else: ident=self._store_ref(item.get("data_url"))
            material_prompt=item.get("material_prompt","")
            if not isinstance(material_prompt,str) or len(material_prompt)>3000:
                raise ValueError("invalid material prompt")
            material_type=item.get("material_type","")
            if not isinstance(material_type,str) or material_type not in ("","pose","costume","portrait"):
                raise ValueError("invalid material type")
            if not material_type:
                material_type={"姿势参考":"pose","服装参考":"costume","人像参考":"portrait"}.get(material_prompt.partition("：")[0],"")
            placeholder=item.get("material_placeholder",False)
            if type(placeholder) is not bool:
                raise ValueError("invalid material placeholder")
            if placeholder:
                raw,mime=self.reference_bytes(ident)
                with Image.open(io.BytesIO(raw)) as im:
                    if mime!="image/png" or im.size!=(10,10) or im.convert("RGB").getextrema()!=((255,255),)*3:
                        raise ValueError("placeholder must be a white 10x10 PNG")
                if material_prompt or material_type:
                    raise ValueError("placeholder cannot carry material instructions")
            saved.append({"id":ident,"name":name[:120],**({"material_prompt":material_prompt} if material_prompt else {}),
                          **({"material_type":material_type} if material_type else {}),
                          **({"material_placeholder":True} if placeholder else {})})
        result["strata_reference_assets"]=saved
        if len(json.dumps(result,ensure_ascii=False)) > 44_000:
            raise ValueError("image request too large")
        batch = request.get("strata_batch_reference_assets", [])
        if not isinstance(batch, list) or len(batch) > image_batch.MAX_BATCH:
            raise ValueError("invalid batch references")
        if batch:
            cleaned = []
            for item in batch:
                if not isinstance(item, dict) or not isinstance(item.get("name"), str):
                    raise ValueError("invalid batch reference")
                ident = item.get("id")
                if not self._reference_path(ident).is_file():
                    raise ValueError("batch reference not found")
                w, h = item.get("w"), item.get("h")
                if type(w) is not int or type(h) is not int or min(w,h) < 1 or w*h > 16_000_000:
                    raise ValueError("invalid batch image dimensions")
                cleaned.append({"id":ident,"name":item["name"][:120],"w":w,"h":h})
            result["strata_batch_reference_assets"] = cleaned
        return result

    def _require_provider(self, request):
        profile=request["strata_image_profile"]
        if profile.startswith("local-"):
            return local_images.validate(self, request)
        service=providers.get(self,profile)
        if not service:
            raise ValueError("native version currently supports configured online API models only")
        if not service.get("api_key"):
            raise ValueError("image provider API key not configured")
        w,h=map(int,request["size"].split("x"))
        if not providers.allowed_image_size("unified" if request.get("strata_resolution_mode") in ("fixed","first") else service["sizes"],w,h):
            raise ValueError("resolution is unavailable for the selected API model")
        if request["strata_reference_assets"] and service["reference_mode"] == "none":
            raise ValueError("this image API does not accept reference images")
        if request.get("strata_lora_id") not in (None,"","none"):
            raise ValueError("LoRA requires a local Qwen-Image model")
        if request.get("strata_upscale") == "4x":
            max_side = int(local_images._settings(self)["upscaler"].get("max_output_side",3072))
            if max(w,h)*4 > max_side:
                raise ValueError("4x output exceeds configured size limit")
        return service

    def _insert(self,db,request,state,source_id=""):
        ident="img-"+secrets.token_hex(12)
        now=time.time()
        db.execute("""INSERT INTO jobs(id,state,phase,request_json,profile_id,prompt_summary,
                    requested_size,created,updated,started_at,source_id)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                   (ident,state,"草稿已保存" if state == "draft" else "排队等待执行",
                    json.dumps(request,ensure_ascii=False),request["strata_image_profile"],
                    " ".join((request.get("prompt") or request.get("natural_prompt") or "").split())[:180],
                    request.get("size",""),now,now,None,source_id))
        return self._public(db.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone())

    def stop(self, ident):
        ident=self._check_id(ident)
        with self.lock,self._db() as db:
            row=db.execute("SELECT * FROM jobs WHERE id=? AND kind='generate'",(ident,)).fetchone()
            if row is None: raise ValueError("image task not found")
            if row["state"]=="running":
                now=time.time()
                pending=int(row["phase"]!="排队等待执行")
                db.execute("UPDATE jobs SET state='failed',phase='已停止',error='用户主动停止；已发送的 API 请求可能仍在服务商侧执行或计费',updated=?,finished_at=?,stop_pending=? WHERE id=? AND state='running'",(now,now,pending,ident))
            return self._public(db.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone())

    def pause_all(self):
        """Atomically pause unclaimed generation tasks, leaving claimed work alone."""
        with self._db() as db:
            now=time.time()
            where="kind='generate' AND hidden=0 AND state='running'"
            paused=db.execute("""UPDATE jobs SET state='failed',phase='已暂停',
                error='用户暂停排队任务，尚未发送请求',updated=?,finished_at=?
                WHERE """+where+" AND phase='排队等待执行' AND started_at IS NULL",
                (now,now)).rowcount
            active=db.execute("SELECT COUNT(*) FROM jobs WHERE "+where).fetchone()[0]
            return {"paused":paused,"active":active}

    def retry_failed(self, ids):
        """Retry the explicit failed-task snapshot, not newly failed replacements."""
        if not isinstance(ids,list) or len(ids)>10000:
            raise ValueError("invalid retry snapshot")
        ids=list(dict.fromkeys(self._check_id(i) for i in ids))
        queued=[]
        invalid=remaining=finishing=0
        # Validate persisted requests outside the DB admission gate. Hundreds
        # of large reference files must not delay the independent Worker.
        with self._db() as db:
            if not self.embedded_worker and not self.worker_healthy(db):
                raise ValueError("独立 Image Worker 尚未就绪，无法提交收费任务")
            rows={}
            for start in range(0,len(ids),400):
                chunk=ids[start:start+400]
                marks=",".join("?" for _ in chunk)
                rows.update((r["id"],r) for r in db.execute(
                    f"""SELECT id,request_json,stop_pending FROM jobs WHERE id IN ({marks})
                        AND kind='generate' AND state='failed' AND hidden=0""",chunk))
        prepared_rows=[]
        for ident in ids:
            row=rows.get(ident)
            if row is None: continue
            if row["stop_pending"]:
                finishing+=1
                continue
            try:
                prepared=self._prepare(json.loads(row["request_json"]))
                if prepared.get("strata_batch_reference_assets") or not prepared.get("prompt","").strip():
                    raise ValueError("invalid retry request")
                self._require_provider(prepared)
            except (ValueError,OSError):
                invalid+=1
                continue
            prepared_rows.append((ident,row["request_json"],prepared))
        with self._db() as db:
            if not self.embedded_worker and not self.worker_healthy(db):
                raise ValueError("独立 Image Worker 尚未就绪，无法提交收费任务")
            capacity=max(0,MAX_PENDING-db.execute("SELECT COUNT(*) FROM jobs WHERE state='running'").fetchone()[0])
            for ident,snapshot,prepared in prepared_rows:
                row=db.execute("""SELECT request_json,stop_pending FROM jobs WHERE id=? AND kind='generate'
                    AND state='failed' AND hidden=0""",(ident,)).fetchone()
                if row is None or row["request_json"]!=snapshot: continue
                if row["stop_pending"]:
                    finishing+=1
                    continue
                if len(queued)>=capacity:
                    remaining+=1
                    continue
                created=self._insert(db,prepared,"running",source_id=ident)
                db.execute("UPDATE jobs SET hidden=1 WHERE id=? AND state='failed'",(ident,))
                queued.append((created["id"],prepared,ident))
            if queued:
                self._sync_variant_links(db)
                for start in range(0,len(queued),400):
                    self._purge_hidden(db,{item[2] for item in queued[start:start+400]})
        if self.embedded_worker:
            for ident,request,_ in queued:
                self.queue.put((ident,request))
            if queued: self._start_worker()
        return {"retried":len(queued),"remaining":remaining,"invalid":invalid,"finishing":finishing}

    def cancelled(self, ident):
        with self._db() as db:
            row=db.execute("SELECT state FROM jobs WHERE id=?",(ident,)).fetchone()
            return row is None or row["state"] != "running"

    @staticmethod
    def _valid_artifact(ident):
        return isinstance(ident,str) and gallery.IMAGE_ID.fullmatch(ident) is not None

    def _link_result(self,db,job_id,result):
        ids=list(result.get("image_ids") or [])
        ids.append(result.get("upscale_original_id"))
        file=result.get("image_file")
        if isinstance(file,str) and file.endswith(".png"): ids.append(file[:-4])
        db.executemany("""INSERT OR IGNORE INTO job_images(job_id,image_id)
            SELECT id,? FROM jobs WHERE id=? AND kind='generate'""",
            [(i,job_id) for i in set(ids) if self._valid_artifact(i)])

    def _link_variant(self,db,source,cover):
        if not self._valid_artifact(source) or not self._valid_artifact(cover): return
        db.execute("""INSERT OR IGNORE INTO job_images(job_id,image_id)
            SELECT job_id,? FROM job_images WHERE image_id=?""",(cover,source))
        db.execute("""INSERT OR IGNORE INTO job_images(job_id,image_id)
            SELECT job_id,? FROM job_images WHERE image_id=?""",(source,cover))

    def _sync_variant_links(self,db):
        for source,cover in gallery.variant_links(self):
            self._link_variant(db,source,cover)

    def _live_artifact(self,ident):
        # An unreadable file is NOT proof of deletion.
        try:
            gallery._file(self,ident).stat()
            return True
        except FileNotFoundError:
            return False
        except (OSError,gallery.GalleryError):
            return True

    def _purge_hidden(self,db,job_ids=None):
        # Only explicitly hidden terminal records can be physically removed.
        # Keep the chat request-id ledger even after job deletion.
        if job_ids is not None and not job_ids: return 0
        query="""SELECT id FROM jobs WHERE hidden=1 AND stop_pending=0
            AND kind='generate' AND state IN ('draft','success','failed')"""
        params=()
        if job_ids is not None:
            query+=" AND id IN ("+",".join("?" for _ in job_ids)+")"
            params=tuple(job_ids)
        removed=0
        for row in db.execute(query,params).fetchall():
            ident=row["id"]
            linked=[r[0] for r in db.execute("SELECT image_id FROM job_images WHERE job_id=?",(ident,))]
            if any(self._live_artifact(i) for i in linked): continue
            if linked and db.execute("""SELECT 1 FROM jobs u JOIN job_images a ON a.image_id=u.source_id
                WHERE a.job_id=? AND u.kind='upscale' AND u.state IN ('running','queued','working') LIMIT 1""",(ident,)).fetchone():
                continue
            removed+=db.execute("DELETE FROM jobs WHERE id=? AND hidden=1",(ident,)).rowcount
        return removed

    def for_image(self,image_id):
        if not self._valid_artifact(image_id): raise ValueError("invalid image ID")
        detail=gallery.detail(self,image_id)
        variants=detail.get("variants") or {}
        ids={i for i in (image_id,detail.get("id"),variants.get("original"),variants.get("upscaled")) if self._valid_artifact(i)}
        with self._db() as db:
            for i in ids: self._link_variant(db,image_id,i)
            marks=",".join("?" for _ in ids)
            row=db.execute(f"""SELECT j.* FROM jobs j JOIN job_images a ON a.job_id=j.id
                WHERE a.image_id IN ({marks}) AND j.kind='generate'
                ORDER BY j.created DESC LIMIT 1""",tuple(ids)).fetchone()
            return {"job":self._public(row) if row else None}

    def gallery_delete(self,ids=None,*,ident=None,variant=None):
        # Synchronize variant edges before the gallery operation removes them.
        with self._db() as db:
            self._sync_variant_links(db)
            result=(gallery.delete_variant(self,ident,variant) if variant is not None
                    else gallery.delete_many(self,ids))
            result["purged_jobs"]=self._purge_hidden(db)
            return result

    def _image_availability(self, job, linked=()):
        if job.get("kind") != "generate": return job
        ids = (job.get("result") or {}).get("image_ids") or []
        available, missing = [], []
        for ident in ids:
            try:
                path = gallery._file(self, ident)
                (available if path.is_file() else missing).append(ident)
            except (gallery.GalleryError, ValueError):
                missing.append(ident)
        if not available:
            available=[i for i in linked if self._live_artifact(i)]
        job["available_image_ids"] = available
        job["missing_image_ids"] = missing if not available else []
        return job

    def listing(self,ident=None,kind=None,limit=100,session_id=None):
        if kind not in (None,"generate","upscale"):
            raise ValueError("unknown image task kind")
        if session_id is not None and (not isinstance(session_id,str) or not CHAT_ID.fullmatch(session_id)):
            raise ValueError("invalid chat session ID")
        with self.lock,self._db() as db:
            if ident:
                self._check_id(ident)
                if session_id:
                    row=db.execute("""SELECT jobs.* FROM jobs JOIN chat_image_requests c
                        ON c.job_id=jobs.id WHERE jobs.id=? AND c.session_id=?""",
                        (ident,session_id)).fetchone()
                else:
                    row=db.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
                if row is not None and kind is not None and row["kind"] != kind:
                    row = None
                if row is None:
                    return {"id":ident,"state":"unknown"}
                job = self._public(row)
                events = [dict(event) for event in db.execute(
                    "SELECT at,message FROM job_events WHERE job_id=? ORDER BY seq", (ident,))]
                if not events or events[0]["at"] > row["created"]:
                    # Historical databases retained timestamps and the last phase only.
                    history = [{"at": row["created"], "message": "创建任务（旧记录）"}]
                    if row["started_at"]:
                        history.append({"at": row["started_at"], "message": "开始执行"})
                    if not events:
                        history.append({"at": row["updated"], "message": row["phase"]})
                    events = history + events
                job["events"] = events
                linked=[r[0] for r in db.execute("SELECT image_id FROM job_images WHERE job_id=?",(ident,))]
                return self._image_availability(job,linked)
            if session_id:
                rows=db.execute("""SELECT jobs.*, c.request_id FROM chat_image_requests c
                    JOIN jobs ON jobs.id=c.job_id WHERE c.session_id=?
                    ORDER BY c.created DESC LIMIT ?""",(session_id,min(max(limit,1),100))).fetchall()
            elif kind:
                cap=min(max(limit,1),1000)
                rows=db.execute("""SELECT * FROM jobs WHERE kind=? AND hidden=0 ORDER BY
                    CASE WHEN state IN ('running','queued','working','draft') THEN 0 ELSE 1 END,
                    updated DESC LIMIT ?""",(kind,cap)).fetchall()
            else:
                rows=db.execute("SELECT * FROM jobs WHERE hidden=0 ORDER BY created DESC LIMIT ?",
                                (min(max(limit,1),100),)).fetchall()
            jobs=[self._public(row) for row in rows]
            links={}
            for start in range(0,len(jobs),400):
                ids=[j["id"] for j in jobs[start:start+400]]
                marks=",".join("?" for _ in ids)
                for link in db.execute(f"SELECT job_id,image_id FROM job_images WHERE job_id IN ({marks})",ids):
                    links.setdefault(link["job_id"],[]).append(link["image_id"])
            retry_ids=[]
            if kind=="generate" and session_id is None:
                retry_ids=[r["id"] for r in db.execute("""SELECT id FROM jobs
                    WHERE kind='generate' AND state='failed' AND hidden=0
                    ORDER BY created ASC""")]
        result={"jobs":[self._image_availability(job,links.get(job["id"],())) for job in jobs]}
        if kind=="generate" and session_id is None:
            result["retry_ids"]=retry_ids
        return result

    def submit_upscale(self, image_id):
        """User-triggered offline-only 4x; never invokes an image provider."""
        with self.lock,self._db() as db:
            existing=db.execute("""SELECT * FROM jobs WHERE kind='upscale' AND source_id=?
                AND state IN ('running','success') ORDER BY created DESC LIMIT 1""",
                (image_id,)).fetchone()
            if existing is not None:
                return {**self._public(existing),"already_submitted":True}
            if not self.embedded_worker and not self.worker_healthy(db):
                raise ValueError("独立 Image Worker 尚未就绪")
            if not local_images.upscaler_ready(self):
                raise ValueError("本地 4× 超分引擎尚未配置")
            original=gallery.upscale_source(self,image_id)
            max_side=int(local_images._settings(self)["upscaler"].get("max_output_side",3072))
            if max(original["width"],original["height"])*4 > max_side:
                raise ValueError("4× 输出尺寸超出已配置的限制")
            if db.execute("SELECT COUNT(*) FROM jobs WHERE state='running'").fetchone()[0] >= MAX_PENDING:
                raise ValueError("图像任务队列已满")
            now=time.time()
            ident="img-"+secrets.token_hex(12)
            payload={"kind":"upscale","image_id":image_id}
            db.execute("""INSERT INTO jobs(id,kind,state,phase,request_json,profile_id,
                prompt_summary,requested_size,created,updated,started_at,source_id)
                VALUES(?,'upscale','running','排队等待执行',?,?,?,?,?,?,?,?)""",
                (ident,json.dumps(payload),"native-4x","仅超分",f"{original['width']}x{original['height']}",
                 now,now,now,image_id))
            created=self._public(db.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone())
        if self.embedded_worker:
            self.queue.put((ident,payload))
            self._start_worker()
        return {**created,"already_submitted":False}

    def chat_submit(self, session_id, request_id, request, *, edit_previous=False,
                    runtime_mode="exclusive"):
        """One explicit button press => one paid job at most, including retries.

        The UNIQUE ledger and job record commit in one SQLite transaction. A
        crash before HTTP reply does not create an orphaned second billable job.
        Never submits automatically when reopening a conversation.
        """
        if not isinstance(session_id,str) or not CHAT_ID.fullmatch(session_id):
            raise ValueError("invalid chat session ID")
        if not isinstance(request_id,str) or not CHAT_ID.fullmatch(request_id):
            raise ValueError("invalid chat request ID")
        if type(edit_previous) is not bool:
            raise ValueError("edit_previous must be a boolean")
        if runtime_mode not in ("exclusive","concurrent"):
            raise ValueError("invalid local image execution mode")
        with self.lock,self._db() as db:
            existing=db.execute("""SELECT job_id FROM chat_image_requests
                WHERE session_id=? AND request_id=?""",(session_id,request_id)).fetchone()
            if existing:
                row=db.execute("SELECT * FROM jobs WHERE id=?",(existing["job_id"],)).fetchone()
                if row is None:
                    return {"id":existing["job_id"],"state":"unknown","request_id":request_id,
                            "already_submitted":True}
                return {**self._public(row),"request_id":request_id,"already_submitted":True}
            if not self.embedded_worker and not self.worker_healthy(db):
                raise ValueError("独立 Image Worker 尚未就绪，无法提交图像任务")
            if db.execute("SELECT COUNT(*) FROM jobs WHERE state='running'").fetchone()[0] >= MAX_PENDING:
                raise ValueError("image request queue is full")
            source_id=""
            if edit_previous:
                if not isinstance(request,dict):
                    raise ValueError("invalid edit request")
                user_refs=request.get("strata_reference_assets") or []
                if not isinstance(user_refs,list) or len(user_refs)>7:
                    raise ValueError("invalid chat edit reference list")
                candidates=db.execute("""SELECT jobs.id,jobs.result_json FROM jobs
                    JOIN chat_image_requests c ON c.job_id=jobs.id
                    WHERE c.session_id=? AND jobs.state='success'
                    ORDER BY jobs.created DESC LIMIT 30""",(session_id,)).fetchall()
                image_file=None
                for previous in candidates:
                    output=json.loads(previous["result_json"])
                    image_file=(output.get("upscale_original_id") or "")
                    if image_file:
                        image_file += ".png"
                    else:
                        image_file=output.get("image_file")
                    if isinstance(image_file,str) and re.fullmatch(r"[a-f0-9]{32}\.png",image_file):
                        source_id=previous["id"]
                        break
                if not source_id:
                    raise ValueError("本会话尚无可编辑的已生成图片")
                profile_id=request.get("strata_image_profile","")
                if profile_id.startswith("local-"):
                    model=local_images.get(self,profile_id)
                    reference_mode="single" if model and (
                        model.get("family")=="sdxl" or model.get("llm_vision")) else "none"
                else:
                    provider=providers.get(self,profile_id)
                    reference_mode=provider.get("reference_mode","none") if provider else "none"
                if reference_mode in ("single","multi"):
                    try:
                        raw=gallery._file(self,image_file.removesuffix(".png")).read_bytes()
                    except (OSError, gallery.GalleryError) as exc:
                        raise ValueError("上张生成图已删除或不可读取，无法作为参考") from exc
                    if not 0 < len(raw) <= 5*1024*1024:
                        raise ValueError("上张图片过大，不能用作图生图参考")
                    reference="data:image/png;base64,"+base64.b64encode(raw).decode("ascii")
                    references=[{"name":"previous-chat-image.png","data_url":reference}]
                    if reference_mode=="multi":
                        references.extend(user_refs[:7])
                    request={**request,"strata_reference_assets":references}
                else:
                    # A text-only redraw is preferable to rejecting edits for
                    # an otherwise usable image API. The original prompt is
                    # recovered from this session's successful task, not
                    # invented by model heuristics or another user's image.
                    previous_request=json.loads(db.execute(
                        "SELECT request_json FROM jobs WHERE id=?",(source_id,)).fetchone()[0])
                    previous_prompt=str(previous_request.get("prompt") or "")[:7000]
                    request={**request,"strata_reference_assets":[],
                             "prompt":("重绘同一主题的图片（不支持图片参考）：\n"
                                       "原图主题及细节："+previous_prompt+"\n"
                                       "用户的新修改要求："+str(request.get("prompt") or "")[:7000])[:16000]}
            prepared=self._prepare(request)
            if prepared.get("strata_batch_reference_assets"):
                raise ValueError("batch references are only supported in Image Studio drafts")
            if prepared.get("strata_auto_retry") or prepared.get("strata_retry_timeout"):
                raise ValueError("automatic retries are only supported in Image Studio")
            if prepared["strata_image_profile"].startswith("local-"):
                # Set *after* input schema validation. Cannot be supplied by
                # Image Studio or forged through the model's function args.
                prepared["strata_chat_runtime_mode"]=runtime_mode
            if not (prepared.get("prompt") or "").strip():
                raise ValueError("image prompt is required")
            self._require_provider(prepared)
            created=self._insert(db,prepared,"running",source_id=source_id)
            db.execute("""INSERT INTO chat_image_requests(session_id,request_id,job_id,created)
                VALUES(?,?,?,?)""",(session_id,request_id,created["id"],time.time()))
        if self.embedded_worker:
            self.queue.put((created["id"],prepared))
            self._start_worker()
        return {**created,"request_id":request_id,"already_submitted":False}

    def chat_lookup(self, session_id, request_id):
        """Read-only, indexed job lookup for an idempotent model Turn.

        Unlike a paged gallery/list, this never loses a committed link as a
        session accumulates more than 100 images. It never submits work.
        """
        if not isinstance(session_id,str) or not CHAT_ID.fullmatch(session_id):
            raise ValueError("invalid chat session ID")
        if not isinstance(request_id,str) or not CHAT_ID.fullmatch(request_id):
            raise ValueError("invalid chat request ID")
        with self.lock,self._db() as db:
            row=db.execute("""SELECT jobs.* FROM jobs
                JOIN chat_image_requests c ON c.job_id=jobs.id
                WHERE c.session_id=? AND c.request_id=?""",
                (session_id,request_id)).fetchone()
            return ({**self._public(row),"request_id":request_id} if row else None)

    def chat_cancel(self, session_id, request_id):
        if not isinstance(session_id,str) or not CHAT_ID.fullmatch(session_id):
            raise ValueError("invalid chat session ID")
        if not isinstance(request_id,str) or not CHAT_ID.fullmatch(request_id):
            raise ValueError("invalid chat request ID")
        with self.lock,self._db() as db:
            row=db.execute("""SELECT jobs.* FROM jobs JOIN chat_image_requests c
                ON c.job_id=jobs.id WHERE c.session_id=? AND c.request_id=?""",
                (session_id,request_id)).fetchone()
            if not row: raise ValueError("chat image request not found")
            # Never cancel in-flight provider work: it may have been billed.
            updated=db.execute("""UPDATE jobs SET state='failed',phase='用户取消排队任务',
                error='仅取消尚未执行的生图任务',updated=?,finished_at=?
                WHERE id=? AND state='running' AND phase='排队等待执行'""",
                (time.time(),time.time(),row["id"]))
            if updated.rowcount != 1:
                raise ValueError("任务已执行或结束，无法撤回本次可能收费的请求")
            return {**self._public(db.execute("SELECT * FROM jobs WHERE id=?",
                        (row["id"],)).fetchone()),"request_id":request_id}

    def random_batch(self, library, req):
        """Freeze random combinations and submit all or none, with a stable receipt."""
        token=req.get("request_id")
        if not isinstance(token,str) or not CHAT_ID.fullmatch(token):
            raise ValueError("invalid random batch request ID")
        receipt_id="random-"+token
        def receipt(db):
            row=db.execute("SELECT job_ids FROM image_batch_submissions WHERE draft_id=?",(receipt_id,)).fetchone()
            if row:
                ids=json.loads(row["job_ids"])
                return {"ids":ids,"count":len(ids)}
        count=req.get("count")
        slots=req.get("slots")
        if type(count) is not int or not 1<=count<=MAX_BATCH_PENDING:
            raise ValueError("batch count must be between 1 and 1000")
        required={"pose","costume","portrait"}
        five=req.get("protocol")==5
        if not isinstance(slots,dict):
            raise ValueError("invalid material slots")
        if five:
            if set(slots)!=required|{"portrait2","costume2"}:
                raise ValueError("five ordered material slots are required")
        else:
            if req.get("protocol") is not None or not required<=set(slots) or set(slots)-required-{"portrait2"}:
                raise ValueError("invalid legacy material slots")
            if slots.get("portrait2") is not None and (not isinstance(slots["portrait2"],dict)
                    or set(slots["portrait2"]) not in ({"id"},{"data_url"})):
                raise ValueError("second portrait must be a selected or uploaded image")
        with self._db() as db:
            existing=receipt(db)
            if existing:return existing
            if not self.embedded_worker and not self.worker_healthy(db):
                raise ValueError("Image Worker is not ready")
            if db.execute("SELECT COUNT(*) FROM jobs WHERE state='running'").fetchone()[0]+count>MAX_BATCH_PENDING:
                raise ValueError("image request queue is full")
        base=self._prepare(req.get("request"))
        if base.get("strata_reference_assets") or base.get("strata_batch_reference_assets") or not base.get("prompt","").strip():
            raise ValueError("random batch requires its own prompt and three material slots")
        base["strata_reference_mode"]="multi"
        service=self._require_provider(base)
        if base["strata_image_profile"].startswith("local-") or service.get("reference_mode")!="multi":
            raise ValueError("random batch requires a model accepting three reference images or more")
        dual=slots.get("portrait2") is not None
        if five:
            kinds=("pose","portrait","costume","portrait2","costume2")
            prefixes=("图1姿势参考","图2人像1参考","图3衣服1参考","图4人像2参考","图5衣服2参考")
        else:
            kinds=("pose","costume","portrait","portrait2") if dual else ("pose","costume","portrait")
            prefixes=("姿势参考","服装参考","人像1参考","人像2参考") if dual else ("姿势参考","服装参考","人像参考")
        def category(kind):
            return {"portrait2":"portrait","costume2":"costume"}.get(kind,kind)
        cached={}
        prepared=[]
        with library.lock:
            pools=[]
            for kind in kinds:
                slot=slots[kind]
                material_kind=category(kind)
                if five and isinstance(slot,dict) and set(slot)=={"empty"} and slot["empty"] is True:
                    blank=io.BytesIO()
                    Image.new("RGB",(10,10),"white").save(blank,format="PNG")
                    ident=self._store_ref("data:image/png;base64,"+base64.b64encode(blank.getvalue()).decode("ascii"))
                    cached[(kind,"blank")]=({"id":ident,"name":"空白占位图","material_prompt":"","material_type":"","material_placeholder":True},10,10)
                    pool=["blank"]
                elif slot is None:
                    pool=library.random_pool(material_kind)
                    if not pool:raise ValueError("素材库缺少 "+kind+" 素材")
                elif (five or kind in ("pose","costume")) and isinstance(slot,dict) and set(slot)=={"filters"}:
                    pool=library.random_pool(material_kind,slot["filters"])
                    if not pool:raise ValueError("当前"+{"pose":"姿势","costume":"服装","portrait":"人像"}[material_kind]+"筛选范围没有匹配素材")
                elif isinstance(slot,dict) and set(slot)=={"id"}:
                    ident=slot["id"]
                    if not isinstance(ident,str) or not CHAT_ID.fullmatch(ident) or library.entry(ident)["type"]!=material_kind:
                        raise ValueError("incorrect material category")
                    pool=[ident]
                elif material_kind=="portrait" and isinstance(slot,dict) and set(slot)=={"data_url"}:
                    ident=self._store_ref(slot["data_url"])
                    raw,_=self.reference_bytes(ident)
                    normalized=image_batch.normalize(raw)
                    if not normalized:raise ValueError("invalid uploaded portrait")
                    data,w,h=normalized
                    asset=self._store_ref("data:image/png;base64,"+base64.b64encode(data).decode("ascii"))
                    name="上传人像"+("2" if kind=="portrait2" else "1" if dual else "")
                    hint=(prefixes[kinds.index(kind)]+"：上传人像") if five else (("人像2参考：第4张参考图" if kind=="portrait2" else "人像1参考：第3张参考图") if dual else "")
                    cached[(kind,"upload")]=({"id":asset,"name":name,"material_prompt":hint,"material_type":"portrait"},w,h)
                    pool=["upload"]
                else:raise ValueError("invalid material slot")
                pools.append(pool)
            def asset(kind,ident,prefix):
                key=(kind,ident)
                if key not in cached:
                    entry=library.entry(ident)
                    raw,_=library.image(ident)
                    normalized=image_batch.normalize(raw)
                    if not normalized:raise ValueError("素材不可解码："+entry["name"])
                    data,w,h=normalized
                    ref=self._store_ref("data:image/png;base64,"+base64.b64encode(data).decode("ascii"))
                    material_kind=category(kind)
                    description=entry["prompt"]
                    if not five and dual and material_kind=="portrait":
                        description=("第4张参考图" if kind=="portrait2" else "第3张参考图")+("；"+description if description else "")
                    cached[key]=({"id":ref,"name":entry["name"][:120],"material_type":material_kind,
                                  "material_prompt":prefix+"："+(description or entry["name"]) if five or description else ""},w,h)
                return cached[key]
            total=math.prod(map(len,pools))
            rng=random.SystemRandom()
            # Sample unique combinations first; repeat only when the pool is exhausted.
            indices=[]
            while len(indices)<count:
                indices.extend(rng.sample(range(total),min(total,count-len(indices))))
            for index in indices:
                chosen=[]
                for pool in reversed(pools):
                    index,j=divmod(index,len(pool))
                    chosen.append(pool[j])
                items=[asset(k,i,p) for k,i,p in zip(kinds,reversed(chosen),prefixes)]
                refs=[x[0] for x in items]
                prompt="\n".join(x["material_prompt"] for x in refs if x["material_prompt"])
                request={**base,"strata_reference_assets":refs,
                         "prompt":"\n\n".join(x for x in (base["prompt"],prompt) if x)}
                if request.get("strata_resolution_mode")=="first":
                    edge=request.get("strata_resolution_long_edge")
                    if edge is None:raise ValueError("missing long edge")
                    first=next((x for k,x in zip(kinds,items) if not (five and isinstance(slots[k],dict) and slots[k].get("empty") is True)),None)
                    request["size"]=image_batch.first_size(first[1],first[2],edge) if first else f"{edge}x{edge}"
                request=self._prepare(request)
                if min(map(int,request["size"].split("x")))<256:
                    raise ValueError("random material aspect ratio exceeds resolution range")
                self._require_provider(request)
                prepared.append(request)
        with self._db() as db:
            existing=receipt(db)
            if existing:return existing
            if not self.embedded_worker and not self.worker_healthy(db):
                raise ValueError("Image Worker is not ready")
            if db.execute("SELECT COUNT(*) FROM jobs WHERE state='running'").fetchone()[0]+count>MAX_BATCH_PENDING:
                raise ValueError("image request queue is full")
            ids=[self._insert(db,r,"running")["id"] for r in prepared]
            db.execute("INSERT INTO image_batch_submissions VALUES (?,?)",(receipt_id,json.dumps(ids)))
        if self.embedded_worker:
            for ident,request in zip(ids,prepared):self.queue.put((ident,request))
            self._start_worker()
        return {"ids":ids,"count":len(ids)}

    def activate_batch(self, ident):
        """Expand one durable draft atomically. A repeated ID cannot bill twice."""
        ident = self._check_id(ident)
        with self._db() as db:
            receipt = db.execute("SELECT job_ids FROM image_batch_submissions WHERE draft_id=?", (ident,)).fetchone()
            if receipt:
                ids = json.loads(receipt["job_ids"])
                return {"ids":ids,"count":len(ids)}
            row = db.execute("SELECT * FROM jobs WHERE id=? AND state='draft' AND kind='generate'", (ident,)).fetchone()
            if not row:
                raise ValueError("batch draft not found")
            snapshot = row["request_json"]
        base = self._prepare(json.loads(snapshot))
        batch = base.pop("strata_batch_reference_assets", [])
        if not batch or not base.get("prompt","").strip():
            raise ValueError("batch references and image prompt are required")
        fixed = base["strata_reference_assets"]
        if len(fixed) >= 8:
            raise ValueError("reserve one reference slot for each batch image")
        prepared = []
        for asset in batch:
            raw, _ = self.reference_bytes(asset["id"])
            with Image.open(io.BytesIO(raw)) as image:
                w,h = ImageOps.exif_transpose(image).size
            request = {**base, "strata_reference_assets": fixed + [{"id":asset["id"],"name":asset["name"]}]}
            if not fixed and request.get("strata_resolution_mode") == "first":
                edge=request.get("strata_resolution_long_edge")
                if edge is None:
                    raise ValueError("first-image batch requires a long edge")
                request["size"] = image_batch.first_size(w,h,edge)
            if min(map(int,request["size"].split("x"))) < 256:
                raise ValueError("batch image aspect ratio exceeds resolution range")
            # Validate all before writing or activating any task.
            service = self._require_provider(request)
            if not request["strata_image_profile"].startswith("local-") and service["reference_mode"] != "multi" and len(fixed):
                raise ValueError("selected API only supports one reference image")
            prepared.append(request)
        with self._db() as db:
            receipt = db.execute("SELECT job_ids FROM image_batch_submissions WHERE draft_id=?", (ident,)).fetchone()
            if receipt:
                ids = json.loads(receipt["job_ids"])
                return {"ids":ids,"count":len(ids)}
            row = db.execute("SELECT state,request_json FROM jobs WHERE id=?", (ident,)).fetchone()
            if not row or row["state"] != "draft" or row["request_json"] != snapshot:
                raise ValueError("batch draft changed; submit again")
            if not self.embedded_worker and not self.worker_healthy(db):
                raise ValueError("Image Worker is not ready")
            count = db.execute("SELECT COUNT(*) FROM jobs WHERE state='running'").fetchone()[0]
            if count + len(prepared) > MAX_BATCH_PENDING:
                raise ValueError("image request queue is full")
            first = prepared[0]
            db.execute("""UPDATE jobs SET state='running',phase='排队等待执行',
                request_json=?,requested_size=?,updated=?,started_at=NULL,finished_at=NULL WHERE id=?""",
                (json.dumps(first,ensure_ascii=False),first["size"],time.time(),ident))
            ids = [ident]
            for request in prepared[1:]:
                ids.append(self._insert(db,request,"running")["id"])
            db.execute("INSERT INTO image_batch_submissions VALUES (?,?)", (ident,json.dumps(ids)))
        if self.embedded_worker:
            for job_id, request in zip(ids,prepared):
                self.queue.put((job_id,request))
            self._start_worker()
        return {"ids":ids,"count":len(ids)}

    def submit(self,req):
        if not isinstance(req,dict): raise ValueError("expected image task object")
        action=req.get("action")
        if action == "stop": return self.stop(req.get("id"))
        if action == "pause_all": return self.pause_all()
        if action == "retry_failed": return self.retry_failed(req.get("ids"))
        if action == "activate_batch": return self.activate_batch(req.get("id"))
        with self.lock:
            if action in ("draft","save_draft"):
                if action == "draft" and req.get("id"):
                    ident=self._check_id(req["id"])
                    with self._db() as db:
                        row=db.execute("SELECT * FROM jobs WHERE id=? AND state='draft'",(ident,)).fetchone()
                        if not row: raise ValueError("draft not found")
                        db.execute("UPDATE jobs SET updated=? WHERE id=?",(time.time(),ident))
                        return self._public(db.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone())
                with self._db() as db:
                    source=None
                    if action == "draft" and req.get("copy_id"):
                        source_id=self._check_id(req["copy_id"])
                        source=db.execute("SELECT * FROM jobs WHERE id=? AND kind='generate'",(source_id,)).fetchone()
                        if not source: raise ValueError("source task not found")
                        original=json.loads(source["request_json"])
                    else:
                        original=req.get("request")
                    prepared=self._prepare(original)
                    if action == "save_draft":
                        ident=self._check_id(req.get("id"))
                        update=db.execute("""UPDATE jobs SET request_json=?,profile_id=?,requested_size=?,
                             prompt_summary=?,updated=? WHERE id=? AND state='draft'""",
                             (json.dumps(prepared,ensure_ascii=False),prepared["strata_image_profile"],
                              prepared.get("size",""),prepared.get("prompt","")[:180],time.time(),ident))
                        if update.rowcount != 1: raise ValueError("draft was already submitted")
                        return self._public(db.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone())
                    created=self._insert(db,prepared,"draft")
                    if source is not None and source["state"]=="failed":
                        self._replace_failed(db,source["id"],created)
                    return created
            if action in ("activate","retry",None):
                with self._db() as db:
                    if not self.embedded_worker and not self.worker_healthy(db):
                        raise ValueError("独立 Image Worker 尚未就绪，无法提交收费任务")
                    count=db.execute("SELECT COUNT(*) FROM jobs WHERE state='running'").fetchone()[0]
                    if count >= MAX_PENDING: raise ValueError("image request queue is full")
                    original_id=None
                    if action in ("activate","retry"):
                        original_id=self._check_id(req.get("id"))
                        row=db.execute("SELECT * FROM jobs WHERE id=?",(original_id,)).fetchone()
                        if not row: raise ValueError("source task not found")
                        if action == "activate" and row["state"] != "draft":
                            raise ValueError("only a draft can be activated")
                        if action == "retry" and (row["state"] not in ("failed","success") or
                                                  (row["state"]=="failed" and row["hidden"])):
                            raise ValueError("only completed, unreplaced tasks can be retried")
                        if action == "retry" and row["stop_pending"]:
                            raise ValueError("stopped provider request is still finishing; retry after it ends")
                        prepared=self._prepare(json.loads(row["request_json"]))
                    else:
                        prepared=self._prepare(req.get("request"))
                    if prepared.get("strata_batch_reference_assets"):
                        raise ValueError("use batch activation for a batch draft")
                    if not (prepared.get("prompt") or "").strip():
                        raise ValueError("image prompt is required")
                    self._require_provider(prepared)
                    if action == "activate":
                        now=time.time()
                        db.execute("""UPDATE jobs SET state='running',phase='排队等待执行',updated=?,
                                    started_at=NULL,finished_at=NULL WHERE id=? AND state='draft'""",
                                   (now,original_id))
                        created=self._public(db.execute("SELECT * FROM jobs WHERE id=?",(original_id,)).fetchone())
                    else:
                        created=self._insert(db,prepared,"running",source_id=original_id or "")
                        if action == "retry" and row["state"] == "failed":
                            self._replace_failed(db,original_id,created)
                if self.embedded_worker:
                    self.queue.put((created["id"],prepared))
                    self._start_worker()
                return created
            raise ValueError("unsupported native image task action")

    def _replace_failed(self,db,ident,created):
        # New task and removal commit together. Retain provenance if an
        # artifact survives, or if a stopped provider is still winding down.
        db.execute("UPDATE jobs SET hidden=1 WHERE id=? AND state='failed'",(ident,))
        self._sync_variant_links(db)
        self._purge_hidden(db,{ident})
        created["deleted_original_id"]=ident

    def _begin_execution(self,ident,phase):
        """The clock begins only when the Worker actually calls the provider.

        The submission timestamp and the worker claim are not execution time;
        waiting for another queued job must never inflate image latency.
        """
        now=time.time()
        with self.lock,self._db() as db:
            db.execute("""UPDATE jobs SET started_at=COALESCE(started_at,?),
                updated=?,phase=? WHERE id=? AND state='running'""",
                (now,now,str(phase)[:200],ident))

    def delete(self,ident=None,clear=False):
        with self.lock,self._db() as db:
            self._sync_variant_links(db)
            if clear:
                cur=db.execute("""UPDATE jobs SET hidden=1 WHERE kind='generate' AND hidden=0
                    AND state IN ('success','failed')""")
            else:
                ident=self._check_id(ident)
                cur=db.execute("""UPDATE jobs SET hidden=1 WHERE id=? AND kind='generate'
                    AND hidden=0 AND state IN ('draft','success','failed')""",(ident,))
            hidden=cur.rowcount
            return {"deleted":hidden,"purged":self._purge_hidden(db)}

    def _start_worker(self):
        if not self.embedded_worker:
            raise RuntimeError("Gateway must not execute image provider calls")
        if self.thread is None or not self.thread.is_alive():
            self.thread=threading.Thread(target=self._work,daemon=True,name="mikuchin-native-image-worker")
            self.thread.start()

    def _work(self):
        while True:
            ident,request=self.queue.get()
            try:
                self.execute_claimed(ident,request)
            finally:
                self.queue.task_done()

    def execute_claimed(self, ident, request):
            if request.get("kind") == "upscale":
                return self._execute_upscale(ident,request)
            try:
                if self.cancelled(ident): return
                refs=[]
                first_valid=next((i for i,item in enumerate(request.get("strata_reference_assets",[])) if not item.get("material_placeholder")),None)
                for index,item in enumerate(request.get("strata_reference_assets",[])):
                    raw,mime=self.reference_bytes(item["id"])
                    if index==first_valid and request.get("strata_resolution_mode")=="first":
                        # Crop only a temporary inference copy, preserving the original draft asset.
                        w,h=map(int,request["size"].split("x"))
                        with Image.open(io.BytesIO(raw)) as im:
                            cropped=ImageOps.fit(ImageOps.exif_transpose(im).convert("RGB"),(w,h),method=Image.Resampling.LANCZOS,centering=(.5,.5))
                            out=io.BytesIO()
                            cropped.save(out,"JPEG",quality=94)
                            raw,mime=out.getvalue(),"image/jpeg"
                    refs.append("data:"+mime+";base64,"+base64.b64encode(raw).decode("ascii"))
                payload={key:val for key,val in request.items() if key not in ("strata_reference_assets","strata_auto_retry","strata_retry_timeout","extra_prompt")}
                payload["strata_reference_images"]=refs
                def status(phase):
                    # Local GPU requests may wait for the shared GPU lease or
                    # LLM unload. Only start the timer at actual inference.
                    if phase in ("Local Qwen-Image inference", "Local SDXL inference",
                                 "Real-ESRGAN 4x upscale"):
                        self._begin_execution(ident,phase)
                    with self.lock,self._db() as db:
                        db.execute("UPDATE jobs SET phase=?,updated=? WHERE id=? AND state='running'",
                                   (str(phase)[:200],time.time(),ident))
                status.cancelled=lambda: self.cancelled(ident)
                local = request["strata_image_profile"].startswith("local-")
                if not local:
                    self._begin_execution(ident,"调用图像 API")
                retries = request.get("strata_auto_retry", 0)
                retry_count = 0
                while True:
                    if self.cancelled(ident): return
                    # Default unknown and legacy providers to the paid policy.
                    service_before=providers.get(self,request["strata_image_profile"]) if not local else None
                    free_before=bool(service_before and service_before.get("billing_mode")=="free")
                    try:
                        if local:
                            response=local_images.generate(self,payload,on_status=status,diagnostic_id=ident)
                        else:
                            response=self._provider(self,payload,on_status=status,diagnostic_id=ident)
                        break
                    except (providers.ImageProviderError, providers.ImageServiceError,
                            local_images.LocalImageError, ValueError, OSError) as exc:
                        service_after=providers.get(self,request["strata_image_profile"]) if free_before else None
                        free=bool(free_before and service_after and service_after.get("billing_mode")=="free"
                                  and service_before.get("base_url")==service_after.get("base_url")
                                  and service_before.get("model")==service_after.get("model"))
                        retryable = (isinstance(exc, local_images.LocalImageError) if local else
                                     free or isinstance(exc, providers.RetryableImageProviderError) or
                                     (request.get("strata_retry_timeout", False) and isinstance(exc, providers.ImageProviderTimeout)))
                        if self.cancelled(ident): return
                        if not retryable or retry_count >= retries:
                            raise
                        retry_count += 1
                        delay = min(30, 2 ** min(retry_count, 5))
                        with self.lock,self._db() as db:
                            db.execute("UPDATE jobs SET result_json=?,phase=?,updated=? WHERE id=? AND state='running'",
                                       (json.dumps({"retry_count":retry_count}),
                                        f"自动重试 {retry_count}/{retries}，{delay} 秒后执行",time.time(),ident))
                        for _ in range(delay):
                            if self.cancelled(ident): return
                            time.sleep(1)
                        status(f"自动重试 {retry_count}/{retries}：开始执行")
                extra=response.get("strata") or {}
                name=extra.get("image_file")
                if not isinstance(name,str) or not re.fullmatch(r"[a-f0-9]{32}\.png",name):
                    raise ValueError("provider image was not saved in native storage")
                result={"image_ids":[name.removesuffix(".png")],"image_file":name,
                        "model":response.get("model"),"size":response.get("size"),
                        "seconds":extra.get("seconds"),"provider":"local" if local else "api"}
                if retry_count:
                    result["retry_count"] = retry_count
                with self._db() as db:
                    self._link_result(db,ident,result)
                    chat=db.execute("""SELECT c.session_id,j.source_id FROM chat_image_requests c
                        JOIN jobs j ON j.id=c.job_id WHERE c.job_id=?""",(ident,)).fetchone()
                if chat and chat["source_id"]:
                    result["edited_previous"]=True
                try:
                    status("正在登记画廊图片")
                    gallery.register(self,name,source="chat" if chat else "studio",
                                     session_id=chat["session_id"] if chat else "",
                                     provider=result["provider"],model=response.get("model", ""),
                                     prompt=request.get("prompt", ""))
                except Exception as exc:
                    # The provider has already returned and the PNG exists.
                    # Never label this as a failed generation and invite a
                    # potentially billable retry just because indexing failed.
                    result["gallery_warning"] = "画廊索引暂不可用，请使用画廊刷新恢复"
                    result["gallery_error_type"] = type(exc).__name__
                if local:
                    # Native Qwen already ran ESRGAN within the *same* GPU
                    # handoff and returned only the processed bytes in memory.
                    # Indexing is performed here, after the model reload; it
                    # must never cause a second unload/reload cycle.
                    enhanced = response.get("upscaled_png")
                    if enhanced is not None:
                        try:
                            cover = gallery.attach_upscaled(self, name.removesuffix(".png"), enhanced)
                            result["image_ids"] = [cover]
                            result["image_file"] = cover + ".png"
                            w, h = map(int, request["size"].split("x"))
                            result["size"] = f"{w*4}x{h*4}"
                            result["upscale_applied"] = True
                            result["upscale_original_id"] = name.removesuffix(".png")
                            result["upscale_seconds"] = response.get("upscale_seconds")
                        except Exception as exc:
                            result["upscale_applied"] = False
                            result["upscale_warning"] = type(exc).__name__
                    elif response.get("upscale_warning"):
                        result["upscale_applied"] = False
                        result["upscale_warning"] = response["upscale_warning"]
                    result["gpu_handoffs"] = response.get("gpu_handoffs",1)
                elif not self.cancelled(ident) and local_images.should_upscale(self, request):
                    try:
                        status("Running Real-ESRGAN 4x")
                        original = gallery._file(self, name.removesuffix(".png")).read_bytes()
                        enhanced = local_images.upscale(self, original, on_status=status)
                        cover = gallery.attach_upscaled(self, name.removesuffix(".png"), enhanced)
                        result["image_ids"] = [cover]
                        result["image_file"] = cover + ".png"
                        result["size"] = f"{int(request['size'].split('x')[0])*4}x{int(request['size'].split('x')[1])*4}"
                        result["upscale_applied"] = True
                        result["upscale_original_id"] = name.removesuffix(".png")
                    except Exception as exc:
                        # The original can already have been charged for or
                        # generated successfully. Never suggest replaying it.
                        result["upscale_applied"] = False
                        result["upscale_warning"] = type(exc).__name__
                with self.lock,self._db() as db:
                    self._link_result(db,ident,result)
                    db.execute("""UPDATE jobs SET state='success',phase='生成完成',result_json=?,
                                  updated=?,finished_at=? WHERE id=? AND state='running'""",
                               (json.dumps(result),time.time(),time.time(),ident))
            except Exception as exc:
                # API adapter already redacts credentials. Keep its diagnostic
                # intact rather than clipping the upstream tool call or prompt.
                if isinstance(exc, providers.ImageProviderError):
                    detail = providers._safe_error_text(str(exc))
                else:
                    detail = re.sub(r"(?:https?://|socks5h?://)[^\s'\")]+", "[private endpoint]", str(exc))
                    detail = providers._safe_error_text(detail)
                message=("ImageProviderError" if isinstance(exc, providers.ImageProviderError) else type(exc).__name__)+": "+detail
                with self.lock,self._db() as db:
                    db.execute("""UPDATE jobs SET state='failed',phase='任务失败',error=?,
                                  updated=?,finished_at=? WHERE id=? AND state='running'""",
                               (message,time.time(),time.time(),ident))
            finally:
                try:
                    with self._db() as db:
                        db.execute("UPDATE jobs SET stop_pending=0 WHERE id=? AND stop_pending=1",(ident,))
                        self._purge_hidden(db,{ident})
                except (OSError,sqlite3.Error):
                    LOG.exception("deferred image task cleanup")

    def _execute_upscale(self, ident, request):
        try:
            original=gallery.upscale_source(self,request["image_id"])
            raw=gallery._file(self,original["id"]).read_bytes()
            if not 0 < len(raw) <= 20 * 1024 * 1024:
                raise ValueError("超分原图为空或过大")
            def status(phase):
                if phase == "Real-ESRGAN 4x upscale":
                    self._begin_execution(ident,phase)
                with self.lock,self._db() as db:
                    db.execute("UPDATE jobs SET phase=?,updated=? WHERE id=? AND state='running'",
                               (str(phase)[:200],time.time(),ident))
            status("等待 GPU 空闲并释放 LLM")
            output=local_images.upscale(self,raw,on_status=status)
            cover=gallery.attach_upscaled(self,original["id"],output)
            result={"image_id":cover,"source_id":original["id"],
                    "image_file":cover+".png","upscale_applied":True}
            with self.lock,self._db() as db:
                self._link_variant(db,original["id"],cover)
                db.execute("""UPDATE jobs SET state='success',phase='4× 超分完成',
                    result_json=?,updated=?,finished_at=? WHERE id=?""",
                    (json.dumps(result),time.time(),time.time(),ident))
        except Exception as exc:
            # Offline-only operation: never re-run the original generation.
            with self.lock,self._db() as db:
                db.execute("""UPDATE jobs SET state='failed',phase='4× 超分失败',
                    error=?,updated=?,finished_at=? WHERE id=?""",
                    (type(exc).__name__+": "+str(exc)[:160],time.time(),time.time(),ident))
