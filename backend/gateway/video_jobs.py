"""Single OpenAI-compatible asynchronous video provider, independent of image jobs.

One durable queue per Gateway. Submission is never automatically retried.
Known provider IDs survive restarts; only status/content GETs are retried.
"""
from __future__ import annotations
import base64
import contextlib
import hashlib
import io
import json
import logging
import os
import re
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import quote, urlsplit

from PIL import Image, ImageOps
try:
    from . import image_providers
except ImportError:
    import image_providers

LOG = logging.getLogger("mikuchin.video")
ID = re.compile(r"^[a-f0-9]{32}$")
REMOTE_ID = re.compile(r"^[A-Za-z0-9_-]{1,200}$")
ACTIVE = {"queued", "submitting", "polling", "downloading"}
MAX_VIDEO = 128 * 1024 * 1024
MAX_REF = 4 * 1024 * 1024
MAX_JSON = 1024 * 1024
TERMINAL = {"completed", "failed", "unknown", "download_failed", "poll_failed"}

def validate_id(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise ValueError("Invalid video task ID")
    return value

def _text(v, limit, label):
    if not isinstance(v, str) or not 1 <= len(v.strip()) <= limit:
        raise ValueError("Invalid " + label)
    return v.strip()

def _atomic_json(path, value):
    tmp = path.with_name("." + path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        with tmp.open("x", encoding="utf-8") as f:
            json.dump(value, f, ensure_ascii=False)
        if os.name != "nt":
            os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)

def _json(response):
    raw = bytearray()
    for chunk in response.iter_content(65536):
        raw.extend(chunk)
        if len(raw) > MAX_JSON:
            raise ValueError("Provider JSON too large")
    result = json.loads(raw)
    if not isinstance(result, dict):
        raise ValueError("Provider response must be an object")
    return result

class VideoJobs:
    def __init__(self, root, *, start=False, admission=None):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = self.root / "video-jobs.sqlite3"
        self.config = self.root / "service.json"
        self.lock = threading.RLock()
        self.stop = threading.Event()
        self.wake = threading.Event()
        self.admission = admission
        self.thread = None
        with self._db() as con:
            con.execute("CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, created REAL, updated REAL, status TEXT, next_at REAL, data TEXT)")
            con.execute("CREATE INDEX IF NOT EXISTS video_due ON jobs(status,next_at)")
            # Crash during POST has an ambiguous outcome; never resubmit.
            for row in con.execute("SELECT * FROM jobs WHERE status='submitting'").fetchall():
                job = self._decode(row)
                self._update(con, job, "unknown", error="提交时服务中断，可能已计费。请在供应商后台确认，不会自动重试。")
        if start:
            self.thread = threading.Thread(target=self._loop, name="video-api-worker", daemon=True)
            self.thread.start()

    @contextlib.contextmanager
    def _db(self):
        with self.lock, contextlib.closing(sqlite3.connect(self.db, timeout=5)) as con:
            con.row_factory = sqlite3.Row
            with con:
                yield con

    def close(self):
        self.stop.set()
        self.wake.set()
        if self.thread:
            self.thread.join(timeout=2)

    def _services(self):
        if not self.config.exists():
            return []
        data=json.loads(self.config.read_text(encoding="utf-8"))
        if isinstance(data.get("services"),list):
            return data["services"]
        return [dict(data,id="legacy")] if data.get("revision") else []

    def _service(self, ident=None, revision=None):
        entries=self._services()
        if revision:
            return next((s for s in entries if s.get("revision")==revision),{})
        return next((s for s in entries if s.get("id")==ident),{}) if ident else (entries[0] if entries else {})

    @staticmethod
    def _public_service(s):
        return {k:v for k,v in s.items() if k not in ("api_key","revision")} | {"has_key":bool(s.get("api_key"))}

    def service(self):
        with self.lock:
            return self._public_service(self._service())

    def services(self):
        with self.lock:
            return [self._public_service(s) for s in self._services()]

    def _connection(self,request,prev):
        base=image_providers._url(request.get("base_url"))
        if urlsplit(base).path.rstrip("/").endswith("/videos"):
            raise ValueError("Base URL should end before /videos")
        key=request.get("api_key","")
        if not isinstance(key,str) or len(key)>2048 or "\r" in key or "\n" in key:
            raise ValueError("Invalid API key")
        if not key and base==prev.get("base_url"):
            key=prev.get("api_key","")
        if not key:
            raise ValueError("Enter API key")
        proxy=request.get("proxy") is True
        return {"base_url":base,"api_key":key,"proxy":proxy,"proxy_url":image_providers._url(request.get("proxy_url"),proxy=True) if proxy else ""}

    def _in_use(self,con,revision):
        return any(self._decode(r).get("revision")==revision for r in con.execute("SELECT * FROM jobs WHERE status IN ('queued','submitting','polling','downloading','poll_failed','download_failed')"))

    def save_service(self, request):
        if not isinstance(request,dict):
            raise ValueError("Invalid video service")
        with self._db() as con:
            entries=self._services()
            ident=request.get("id")
            prev=self._service(ident) if ident else {}
            if ident and not prev:
                raise ValueError("Video service not found")
            if not ident and len(entries)>=30:
                raise ValueError("At most 30 video services")
            if prev and self._in_use(con,prev["revision"]):
                raise ValueError("Complete or remove recoverable tasks before editing this service")
            s=self._connection(request,prev)|{"id":ident or uuid.uuid4().hex,"name":_text(request.get("name"),80,"service name"),"model":_text(request.get("model"),120,"model"),"revision":uuid.uuid4().hex}
            _atomic_json(self.config,{"services":[x for x in entries if x.get("id")!=s["id"]]+[s]})
            return self._public_service(s)

    def delete_service(self,ident):
        with self._db() as con:
            prev=self._service(ident)
            if not prev or not ident:
                raise ValueError("Video service not found")
            if self._in_use(con,prev["revision"]):
                raise ValueError("Service still has active or recoverable tasks")
            _atomic_json(self.config,{"services":[s for s in self._services() if s["id"]!=ident]})
        return {"deleted":True}

    def discover_models(self,request):
        with self.lock:
            ident=request.get("id")
            prev=self._service(ident) if ident else {}
            if ident and not prev:
                raise ValueError("Video service not found")
            conn=self._connection(request,prev)
        try:
            return image_providers.discover_models(self,conn)
        except Exception as exc:
            raise ValueError("Model discovery failed: "+type(exc).__name__) from None

    def _decode(self, row):
        return json.loads(row["data"])

    @staticmethod
    def _event(job, message, at=None):
        events=job.setdefault("events",[])
        events.append({"at":time.time() if at is None else at,"message":message})
        del events[:-300]

    def _update(self, con, job, status=None, **fields):
        old_status=job["status"]
        old_error=job.get("error","")
        old_progress=job.get("progress")
        old_remote=job.get("remote_id")
        old_attempts=job.get("attempts",0)
        now=time.time()
        if status:
            job["status"]=status
        job.update(fields)
        if old_status!=job["status"]:
            messages={"submitting":"正在提交供应商任务","polling":"远端任务已接收，等待生成","downloading":"远端已完成，正在下载成片","completed":"成片已保存","failed":"生成失败","unknown":"提交结果不确定","poll_failed":"状态查询失败","download_failed":"成片下载失败"}
            self._event(job,messages.get(job["status"],job["status"]),now)
            if job["status"]=="submitting":
                job.setdefault("started_at",now)
            if job["status"] in TERMINAL:
                job["finished_at"]=now
            elif job["status"] in ACTIVE:
                job.pop("finished_at",None)
        if job.get("remote_id") and job["remote_id"]!=old_remote:
            self._event(job,"远端任务 ID："+job["remote_id"],now)
        if job.get("progress") is not None and job["progress"]!=old_progress:
            self._event(job,"供应商进度："+str(job["progress"])+"%",now)
        if job.get("error") and (job["error"]!=old_error or job.get("attempts",0)!=old_attempts):
            self._event(job,job["error"],now)
        if job["status"]=="completed" and old_status!="completed":
            self._event(job,"本地文件："+str(job.get("bytes",0))+" 字节",now)
        job["updated_at"]=now
        con.execute("UPDATE jobs SET updated=?,status=?,next_at=?,data=? WHERE id=?",
                    (now,job["status"],job.get("next_at",0),json.dumps(job,ensure_ascii=False),job["id"]))

    @staticmethod
    def _public(job):
        return {k:v for k,v in job.items() if k not in ("revision","next_at","attempts","fingerprint","download_expected","download_ready","events","record_hidden")}

    def listing(self, completed=False):
        with self._db() as con:
            rows=con.execute("SELECT * FROM jobs WHERE status='completed' ORDER BY created DESC" if completed else "SELECT * FROM jobs ORDER BY created DESC")
            out=[]
            for row in rows:
                job=self._decode(row)
                if not completed and job.get("record_hidden"):
                    continue
                out.append(self._public(job))
                if not completed and len(out)>=100:
                    break
            return out

    def detail(self, ident):
        ident=validate_id(ident)
        with self._db() as con:
            row=con.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
            if not row:
                raise ValueError("Video task not found")
            job=self._decode(row)
            events=job.get("events",[])
            if not events:
                events=[{"at":job["created_at"],"message":"历史任务已创建（旧版未记录详细日志）"},{"at":job["updated_at"],"message":"最后保存状态："+job["status"]}]
                if job.get("error"):
                    events.append({"at":job["updated_at"],"message":job["error"]})
            return self._public(job)|{"events":events}

    def _ref(self, raw, size):
        if raw is None:
            return None
        if not isinstance(raw, str) or len(raw) > MAX_REF * 4 // 3 + 100:
            raise ValueError("Reference image exceeds 4 MiB")
        m = re.fullmatch(r"data:image/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)", raw)
        if not m:
            raise ValueError("Reference must be PNG, JPEG or WebP")
        data = base64.b64decode(m.group(1), validate=True)
        if len(data) > MAX_REF:
            raise ValueError("Reference image exceeds 4 MiB")
        try:
            with Image.open(io.BytesIO(data)) as im:
                if im.format not in ("PNG","JPEG","WEBP") or im.width * im.height > 16_000_000:
                    raise ValueError("Unsupported reference image")
                im = ImageOps.exif_transpose(im).convert("RGB")
                # Preserve the frame's composition and aspect ratio.
                if im.size!=size:
                    raise ValueError("Frame dimensions must match selected video resolution")
                out = io.BytesIO()
                im.save(out,"JPEG",quality=92)
                return out.getvalue()
        except (OSError, Image.DecompressionBombError) as exc:
            raise ValueError("Invalid reference image") from exc

    def submit(self, req):
        ident = validate_id(req.get("request_id"))
        prompt = _text(req.get("prompt"), 6000, "prompt")
        audio = req.get("audio", True)
        if type(audio) is not bool:
            raise ValueError("audio must be boolean")
        seconds = req.get("seconds")
        if type(seconds) is not int or not 1 <= seconds <= 15:
            raise ValueError("Video duration must be 1–15 seconds")
        size = req.get("size")
        if not isinstance(size,str) or not re.fullmatch(r"\d{2,4}x\d{2,4}",size):
            raise ValueError("Invalid size")
        w,h = map(int,size.split("x"))
        if not 32 <= w <= 4096 or not 32 <= h <= 4096 or w%32 or h%32 or w*h > 9_000_000:
            raise ValueError("宽高须为32的倍数，每边32–4096，总像素不超过900万")
        first, last = req.get("first_frame"), req.get("last_frame")
        if any(x is not None and not isinstance(x,str) for x in (first,last)):
            raise ValueError("Invalid frame")
        if sum(len(x or "") for x in (first,last)) > 7_000_000:
            raise ValueError("Combined frame payload too large")
        ref, tail = self._ref(first,(w,h)), self._ref(last,(w,h))
        fingerprint = hashlib.sha256(json.dumps([prompt,seconds,size,req.get("service_id"),hashlib.sha256(ref or b"").hexdigest(),hashlib.sha256(tail or b"").hexdigest()]+([] if audio else [False]),ensure_ascii=False).encode()).hexdigest()
        with self._db() as con:
            old = con.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
            if old:
                job = self._decode(old)
                if job["fingerprint"] != fingerprint:
                    raise ValueError("Request ID was already used for a different task")
                return self._public(job)
            s = self._service(req.get("service_id"))
            if not s.get("api_key"):
                raise ValueError("请先配置视频 API 服务")
            if con.execute("SELECT count(*) FROM jobs WHERE status IN ('queued','submitting','polling','downloading')").fetchone()[0] >= 20:
                raise ValueError("At most 20 active video tasks")
            if ref:
                (self.root / (ident+".jpg")).write_bytes(ref)
            if tail:
                (self.root / (ident+"-last.jpg")).write_bytes(tail)
            now = time.time()
            job = {"id":ident,"prompt":prompt,"seconds":seconds,"size":size,"audio":audio,"has_reference":bool(ref),"has_last_frame":bool(tail),
                   "status":"queued","remote_id":None,"progress":None,"error":"","model":s["model"],
                   "service_id":s["id"],"revision":s["revision"],"created_at":now,"updated_at":now,"next_at":now,
                   "attempts":0,"fingerprint":fingerprint}
            editor=req.get("editor")
            if isinstance(editor,dict):
                ep,es,em=editor.get("prompt"),editor.get("sound"),editor.get("music")
                if isinstance(ep,str) and len(ep)<=6000 and isinstance(es,str) and len(es)<=1000 and type(em) is bool:
                    job["editor"]={"prompt":ep,"sound":es,"music":em}
            self._event(job,"任务已保存，等待执行",now)
            con.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?)",(ident,now,now,"queued",now,json.dumps(job,ensure_ascii=False)))
        self.wake.set()
        return self._public(job)

    def action(self, req):
        ident = validate_id(req.get("id"))
        with self._db() as con:
            row = con.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
            if not row:
                raise ValueError("Video task not found")
            job = self._decode(row)
            action = req.get("action")
            if action == "delete_record" and job["status"]=="completed":
                self._update(con,job,record_hidden=True)
                return {"deleted":True,"preserved_media":True}
            if action in ("delete","delete_record"):
                if job["status"] not in TERMINAL:
                    raise ValueError("Cannot delete active video task")
                con.execute("DELETE FROM jobs WHERE id=?",(ident,))
                for ext in (".jpg","-last.jpg",".mp4",".part"):
                    (self.root/(ident+ext)).unlink(missing_ok=True)
                return {"deleted":True}
            if action == "resume" and job["status"] in ("poll_failed","download_failed") and job["remote_id"]:
                if job["revision"] != self._service(revision=job["revision"]).get("revision"):
                    raise ValueError("Original video service configuration changed")
                self._update(con,job,"polling" if job["status"]=="poll_failed" else "downloading",error="",attempts=0,next_at=time.time())
            else:
                raise ValueError("Task cannot be resumed; new paid submission is never automatic")
        self.wake.set()
        return self._public(job)

    def media(self, ident, reference=False, last=False):
        ident = validate_id(ident)
        with self._db() as con:
            row = con.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
            if not row:
                raise ValueError("Video task not found")
            job = self._decode(row)
            if not (job.get("has_last_frame") if last else job["has_reference"] if reference else job["status"]=="completed"):
                raise ValueError("Video resource not available")
            path = self.root/(ident+("-last.jpg" if last else ".jpg" if reference else ".mp4"))
            if not path.is_file() or path.is_symlink():
                raise ValueError("Video resource not found")
            return path

    def _loop(self):
        while not self.stop.is_set():
            try:
                self.tick()
            except Exception as exc:
                LOG.warning("Video worker tick failed: %s",type(exc).__name__)
            self.wake.wait(2)
            self.wake.clear()

    def tick(self):
        # The Supervisor's admission lease prevents a normal reload during a
        # submit or download; persisted remote IDs handle interrupted GETs.
        srv = self.admission
        if srv:
            with srv.admission_lock:
                if srv.admission_draining:
                    return
                srv.active_posts += 1
        try:
            self._tick()
        finally:
            if srv:
                with srv.admission_lock:
                    srv.active_posts -= 1

    def _tick(self):
        with self._db() as con:
            # First release runs one remote generation at a time. Queue other
            # submissions locally so a slow request cannot delay completed downloads.
            row = con.execute("SELECT * FROM jobs WHERE status IN ('polling','downloading') AND next_at<=? ORDER BY CASE status WHEN 'downloading' THEN 0 ELSE 1 END,next_at,created LIMIT 1",(time.time(),)).fetchone()
            if row is None and not con.execute("SELECT 1 FROM jobs WHERE status IN ('submitting','polling','downloading') LIMIT 1").fetchone():
                row=con.execute("SELECT * FROM jobs WHERE status='queued' AND next_at<=? ORDER BY created LIMIT 1",(time.time(),)).fetchone()
            if not row:
                return
            job = self._decode(row)
            svc = self._service(revision=job["revision"])
            if svc.get("revision") != job["revision"]:
                self._update(con,job,"failed",error="Video service changed")
                return
            state = job["status"]
            if state == "queued":
                self._update(con,job,"submitting")
        try:
            with image_providers._session(svc) as session:
                if state == "queued":
                    self._submit_remote(session,svc,job)
                elif state == "polling":
                    self._poll(session,svc,job)
                else:
                    self._download(session,svc,job)
        except Exception as exc:
            # Never expose keys, provider URLs, request bodies or raw errors.
            with self._db() as con:
                if state=="queued" and not job.get("remote_id"):
                    self._update(con,job,"unknown",error="提交结果不确定；请在供应商后台确认。不会自动重新提交。")
                else:
                    if state=="queued":
                        state="polling"
                    count=job.get("attempts",0)+1
                    self._update(con,job,state if count<8 else ("poll_failed" if state=="polling" else "download_failed"),
                                 attempts=count,next_at=time.time()+min(120,5*2**min(count,5)),
                                 error="状态查询或下载失败（"+type(exc).__name__+"），不会重新生成。")
            LOG.warning("Video %s failed: %s",state,type(exc).__name__)

    @staticmethod
    def _headers(svc):
        return {"Authorization":"Bearer "+svc["api_key"]}

    def _submit_remote(self, session, svc, job):
        url=svc["base_url"].rstrip("/")+"/videos"
        params={"model":svc["model"],"prompt":job["prompt"],"seconds":job["seconds"],"size":job["size"],"audio":job.get("audio", True)}
        kwargs={"json":params}
        if job["has_reference"] or job.get("has_last_frame"):
            fields={k:(None,str(v).lower() if type(v) is bool else str(v)) for k,v in params.items()}
            if job["has_reference"]:
                fields["first_frame"]=("first.jpg",(self.root/(job["id"]+".jpg")).read_bytes(),"image/jpeg")
            if job.get("has_last_frame"):
                fields["last_frame"]=("last.jpg",(self.root/(job["id"]+"-last.jpg")).read_bytes(),"image/jpeg")
            kwargs={"files":fields}
        with session.post(url,**kwargs,headers=self._headers(svc),timeout=(15,25),stream=True,allow_redirects=False) as r:
            if r.status_code in (400,401,403,404,422):
                with self._db() as con:
                    self._update(con,job,"failed",error="供应商拒绝请求：HTTP "+str(r.status_code))
                return
            if not 200<=r.status_code<300:
                raise ValueError("Ambiguous submit response")
            data=_json(r)
        rid=data.get("id")
        if not isinstance(rid,str) or not REMOTE_ID.fullmatch(rid):
            raise ValueError("Provider did not return valid ID")
        # Persist the returned ID before doing any other network operation.
        with self._db() as con:
            self._update(con,job,"polling",remote_id=rid,next_at=time.time(),attempts=0,error="")
            self._apply_status(con,job,data)

    def _apply_status(self, con, job, data):
        status=str(data.get("status","")).lower()
        progress=data.get("progress")
        progress=max(0,min(100,progress)) if type(progress) in (int,float) and 0<=progress<=100 else None
        if status=="completed":
            self._update(con,job,"downloading",progress=100,attempts=0,error="",next_at=time.time())
        elif status in ("failed","cancelled","canceled","expired"):
            self._update(con,job,"failed",error="供应商任务状态："+status)
        elif status in ("queued","in_progress","processing","pending","running"):
            self._update(con,job,"polling",progress=progress,attempts=0,error="",next_at=time.time()+8)
        else:
            self._update(con,job,"poll_failed",error="不支持的供应商状态；可恢复查询，不会重新提交")

    def _poll(self, session, svc, job):
        url=svc["base_url"].rstrip("/")+"/videos/"+quote(job["remote_id"],safe="")
        with session.get(url,headers=self._headers(svc),timeout=(15,30),stream=True,allow_redirects=False) as r:
            if not 200<=r.status_code<300:
                raise ValueError("Provider poll failed")
            data=_json(r)
        if data.get("id") not in (None,job["remote_id"]):
            raise ValueError("Provider ID mismatch")
        with self._db() as con:
            self._apply_status(con,job,data)

    @staticmethod
    def _valid_mp4(path):
        """Check bounded ISO-BMFF top-level boxes and complete file framing.
        This is a container integrity check, not a codec/decode test.
        """
        if not path.is_file() or path.is_symlink():
            return False
        length=path.stat().st_size
        if not 24<=length<=MAX_VIDEO:
            return False
        seen=set()
        with path.open("rb") as f:
            offset=0
            while offset<length:
                f.seek(offset)
                raw=f.read(8)
                if len(raw)!=8:
                    return False
                size=int.from_bytes(raw[:4],"big")
                kind=raw[4:]
                header=8
                if size==1:
                    ext=f.read(8)
                    if len(ext)!=8:
                        return False
                    size=int.from_bytes(ext,"big")
                    header=16
                elif size==0:
                    size=length-offset
                if size<header or offset+size>length:
                    return False
                if offset==0 and kind!=b"ftyp":
                    return False
                seen.add(kind)
                offset+=size
        return {b"ftyp",b"moov",b"mdat"}<=seen

    def _commit_video(self, job, path):
        with self._db() as con:
            self._update(con,job,"completed",progress=100,bytes=path.stat().st_size,error="",attempts=0)

    def _download(self, session, svc, job):
        url=svc["base_url"].rstrip("/")+"/videos/"+quote(job["remote_id"],safe="")+"/content"
        path=self.root/(job["id"]+".mp4")
        part=self.root/(job["id"]+".part")
        # A crash after the atomic rename must not fetch the completed file again.
        if self._valid_mp4(path):
            self._commit_video(job,path)
            return
        # Recover a completed temporary file after a crash or rename failure.
        expected=job.get("download_expected")
        if part.is_file() and (job.get("download_ready") or (type(expected) is int and part.stat().st_size==expected)) and self._valid_mp4(part):
            os.replace(part,path)
            self._commit_video(job,path)
            return
        with session.get(url,headers=self._headers(svc)|{"Accept-Encoding":"identity"},timeout=(20,60),stream=True,allow_redirects=False) as r:
            if r.status_code in (404,410):
                with self._db() as con:
                    self._update(con,job,"download_failed",error="成片已过期、被取走或不存在。不会重新生成。")
                return
            if r.status_code!=200:
                raise ValueError("Provider content download failed")
            length=r.headers.get("Content-Length","")
            expected=int(length) if length.isdigit() else None
            if expected is not None and not 24<=expected<=MAX_VIDEO:
                raise ValueError("Invalid video content size")
            with self._db() as con:
                self._update(con,job,download_expected=expected,download_ready=False)
            count=0
            with part.open("wb") as f:
                for chunk in r.iter_content(256*1024):
                    count+=len(chunk)
                    if count>MAX_VIDEO:
                        raise ValueError("Video exceeds local limit")
                    f.write(chunk)
                f.flush()
                os.fsync(f.fileno())
            if expected is not None and count!=expected:
                raise ValueError("Incomplete video download")
            if not self._valid_mp4(part):
                raise ValueError("Invalid or incomplete MP4 video")
            # Persist completion before rename; a consumed remote URL must not
            # be required just because the local rename was interrupted.
            with self._db() as con:
                self._update(con,job,download_ready=True)
            os.replace(part,path)
            self._commit_video(job,path)
