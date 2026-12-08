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
            con.execute("CREATE TABLE IF NOT EXISTS draft_payloads(id TEXT PRIMARY KEY, data TEXT NOT NULL)")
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
        return {k:v for k,v in s.items() if k not in ("api_key","revision")} | {"models":image_providers.service_models(s) if s else [],"has_key":bool(s.get("api_key"))}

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
            models=image_providers.validate_models(request)
            s=self._connection(request,prev)|{"id":ident or uuid.uuid4().hex,"name":_text(request.get("name"),80,"service name"),"model":models[0],"models":models,"revision":uuid.uuid4().hex}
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
        return {k:v for k,v in job.items() if k not in ("revision","next_at","attempts","fingerprint","download_expected","download_ready","events","record_hidden","draft_payload")}

    def listing(self, completed=False):
        with self._db() as con:
            rows=con.execute("SELECT * FROM jobs WHERE status='completed' ORDER BY created DESC" if completed else "SELECT * FROM jobs ORDER BY created DESC")
            out=[]
            for row in rows:
                job=self._decode(row)
                if not completed and job.get("record_hidden"):
                    continue
                if not completed and len(out)>=100 and job["status"] not in ACTIVE|{"draft"}:
                    continue
                out.append(self._public(job))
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
            result=self._public(job)|{"events":events}
            if job["status"]=="draft" or job.get("batch_draft"):
                payload=con.execute("SELECT data FROM draft_payloads WHERE id=?",(ident,)).fetchone()
                if not payload:
                    raise ValueError("Draft data missing")
                result["draft_payload"]=json.loads(payload["data"])
            return result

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
                if size is not None and im.size!=size:
                    raise ValueError("Frame dimensions must match selected video resolution")
                out = io.BytesIO()
                im.save(out,"JPEG",quality=92)
                return out.getvalue()
        except (OSError, Image.DecompressionBombError) as exc:
            raise ValueError("Invalid reference image") from exc

    def save_draft(self,req):
        ident=validate_id(req.get("id"))
        payload=req.get("draft")
        if not isinstance(payload,dict):
            raise ValueError("Invalid draft")
        allowed={"service_id","model","mode","prompt","sound","music","audio","seconds","resolution_mode","fixed_width","fixed_height","width","height","region_long","region_which","size","refs"}
        if set(payload)-allowed:
            raise ValueError("Invalid draft fields")
        for key,limit in (("prompt",6000),("sound",1000),("service_id",120),("model",120),("seconds",12),("fixed_width",12),("fixed_height",12),("width",12),("height",12),("size",20)):
            if not isinstance(payload.get(key),str) or len(payload[key])>limit:
                raise ValueError("Invalid draft "+key)
        if payload.get("mode") not in ("text","frames","r2v") or payload.get("resolution_mode") not in ("fixed","custom","region"):
            raise ValueError("Invalid draft mode")
        if type(payload.get("audio")) is not bool or type(payload.get("music")) is not bool:
            raise ValueError("Invalid draft audio")
        if payload.get("region_long") not in (672,800,1024,1248,1536):
            raise ValueError("Invalid draft long edge")
        refs=payload.get("refs")
        keys={"first","last",*(f"r{i}" for i in range(1,10))}
        if not isinstance(refs,list) or len(refs)>11:
            raise ValueError("Invalid draft references")
        seen=set()
        for item in refs:
            if not isinstance(item,dict) or item.get("key") not in keys or item["key"] in seen:
                raise ValueError("Invalid draft reference slot")
            seen.add(item["key"])
            if not isinstance(item.get("raw"),str) or len(item["raw"])>750000:
                raise ValueError("Invalid draft reference data")
            # Validate reference data before saving; never perform provider I/O.
            self._ref(item["raw"],None)
            for k in ("cx","cy","zoom"):
                if type(item.get(k)) not in (int,float) or not 0<=item[k]<=5:
                    raise ValueError("Invalid draft crop")
            intent=item.get("intent")
            if not isinstance(intent,dict) or set(intent)!={"x","y","w","h"} or any(type(v) not in (int,float) or not 0<=v<=1 for v in intent.values()):
                raise ValueError("Invalid draft crop rectangle")
            if type(item.get("chosen")) is not bool:
                raise ValueError("Invalid draft crop state")
        if sum(len(x["raw"]) for x in refs)>7_000_000:
            raise ValueError("Draft references too large")
        if payload.get("region_which") is not None and payload["region_which"] not in seen:
            raise ValueError("Invalid draft crop source")
        now=time.time()
        with self._db() as con:
            row=con.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
            old=self._decode(row) if row else None
            if old and old["status"]!="draft":
                raise ValueError("Task is no longer a draft")
            if not old and con.execute("SELECT count(*) FROM jobs WHERE status='draft'").fetchone()[0]>=100:
                raise ValueError("At most 100 video drafts")
            job={"id":ident,"status":"draft","created_at":old["created_at"] if old else now,"updated_at":now,
                 "prompt":payload["prompt"],"model":payload["model"],"service_id":payload["service_id"],
                 "seconds":payload["seconds"],"size":payload["size"] or "未确定","audio":payload["audio"],
                 "has_reference":"first" in seen,"has_last_frame":"last" in seen,
                 "ref_count":sum(k.startswith("r") for k in seen),"error":"",
                 "events":old.get("events",[]) if old else [{"at":now,"message":"草稿已保存（未提交供应商）"}]}
            con.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,status=excluded.status,next_at=excluded.next_at,data=excluded.data",
                        (ident,job["created_at"],now,"draft",0,json.dumps(job,ensure_ascii=False)))
            con.execute("INSERT INTO draft_payloads VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",(ident,json.dumps(payload,ensure_ascii=False)))
        return self._public(job)

    def queue_drafts(self, ids):
        """Reserve saved drafts atomically; prepare and submit in the durable worker."""
        if not isinstance(ids,list) or len(ids)>100 or any(not isinstance(x,str) or not ID.fullmatch(x) for x in ids):
            raise ValueError("Invalid draft selection")
        wanted=set(ids)
        with self._db() as con:
            rows=[r for r in con.execute("SELECT * FROM jobs WHERE status='draft' ORDER BY created,id") if r["id"] in wanted]
            active_count=con.execute("SELECT count(*) FROM jobs WHERE status IN ('queued','submitting','polling','downloading')").fetchone()[0]
            if active_count+len(rows)>120:
                raise ValueError("视频队列过长，请先等待部分任务结束")
            ids=[]
            for row in rows:
                job=self._decode(row)
                svc=self._service(job.get("service_id")) if job.get("service_id") else {}
                self._update(con,job,"queued",batch_draft=True,revision=svc.get("revision",""),
                             next_at=time.time(),error="",remote_id=None,progress=None)
                self._event(job,"草稿加入顺序提交队列；尚未发送供应商")
                self._update(con,job)
                ids.append(job["id"])
        if ids:self.wake.set()
        return {"queued":len(ids),"ids":ids}

    @staticmethod
    def _draft_size(d):
        def align(v):return max(32,int(float(v)/32+.5)*32)
        mode=d["resolution_mode"]
        if mode=="region":
            item=next((x for x in d["refs"] if x["key"]==d["region_which"] and x["chosen"]),None)
            if not item:raise ValueError("未完成有效框选")
            with Image.open(io.BytesIO(base64.b64decode(item["raw"].split(",",1)[1]))) as im:
                iw,ih=ImageOps.exif_transpose(im).size
            r=item["intent"];rw,rh=r["w"]*iw,r["h"]*ih
            if rw<=0 or rh<=0:raise ValueError("无效裁剪框")
            edge=d["region_long"]
            w,h=(edge,align(edge*rh/rw)) if rw>=rh else (align(edge*rw/rh),edge)
        else:
            prefix="fixed_" if mode=="fixed" else ""
            x,y=float(d[prefix+"width"]),float(d[prefix+"height"])
            if not 0<x<=4096 or not 0<y<=4096:raise ValueError("无效视频分辨率")
            w,h=align(x),align(y)
        if mode=="region" and re.fullmatch(r"\d{2,4}x\d{2,4}",d["size"]):
            saved=tuple(map(int,d["size"].split("x")))
            if max(saved)==d["region_long"] and all(n>=32 and n%32==0 for n in saved) and abs(saved[0]-w)<=32 and abs(saved[1]-h)<=32:
                w,h=saved
        if max(w,h)>4096 or w*h>9_000_000:raise ValueError("视频分辨率超出限制")
        return w,h

    @staticmethod
    def _draft_image(item,size,region=False,full=False):
        with Image.open(io.BytesIO(base64.b64decode(item["raw"].split(",",1)[1]))) as source:
            im=ImageOps.exif_transpose(source).convert("RGB")
            iw,ih=im.size;w,h=size;ratio=w/h
            if full:crop=im
            else:
                if region:
                    r=item["intent"];cx=(r["x"]+r["w"]/2)*iw;cy=(r["y"]+r["h"]/2)*ih
                    cw=min(r["w"]*iw,r["h"]*ih*ratio,2*min(cx,iw-cx),2*min(cy,ih-cy)*ratio)
                    ch=cw/ratio
                else:
                    cw=min(iw,ih*ratio)/max(1,item["zoom"]);ch=cw/ratio
                    cx=max(cw/2,min(iw-cw/2,item["cx"]*iw));cy=max(ch/2,min(ih-ch/2,item["cy"]*ih))
                if cw<=0 or ch<=0:raise ValueError("无效裁剪范围")
                bounds=(cx-cw/2,cy-ch/2,cx+cw/2,cy+ch/2)
                target=(max(1,round(cw)),max(1,round(ch))) if region and item["key"].startswith("r") else (w,h)
                crop=im.resize(target,Image.Resampling.LANCZOS,box=bounds)
            if item["key"].startswith("r"):crop.thumbnail((2048,2048),Image.Resampling.LANCZOS)
            for quality in (94,82,68,55):
                out=io.BytesIO();crop.save(out,"JPEG",quality=quality)
                raw="data:image/jpeg;base64,"+base64.b64encode(out.getvalue()).decode("ascii")
                if len(raw)<=(750000 if item["key"].startswith("r") else 3500000):return raw
            raise ValueError("裁剪后的参考图文件过大")

    def _prepare_batch_draft(self,job):
        with self._db() as con:
            row=con.execute("SELECT data FROM draft_payloads WHERE id=?",(job["id"],)).fetchone()
        if not row:raise ValueError("草稿数据丢失")
        d=json.loads(row["data"])
        if not d["prompt"].strip():raise ValueError("草稿缺少画面描述")
        if not job.get("revision") or self._service(d["service_id"]).get("revision")!=job["revision"]:
            raise ValueError("草稿的视频服务不可用或配置已改变")
        size=self._draft_size(d)
        audio=d["audio"];sound=d["sound"].strip()
        if audio and not d["music"]:
            sound="\n".join(filter(None,(sound,"Natural scene-appropriate sound only; no background music.\nnon_diegetic_music: N/A")))
        prompt=d["prompt"].strip()+("\n\nAudio: "+sound if audio and sound else "")
        payload={"request_id":job["id"],"draft_id":job["id"],"service_id":d["service_id"],"model":d["model"],
                 "prompt":prompt,"audio":audio,"seconds":int(d["seconds"]),"size":f"{size[0]}x{size[1]}",
                 "editor":{"prompt":d["prompt"].strip(),"sound":d["sound"].strip(),"music":d["music"]}}
        refs=d["refs"];mode=d["mode"]
        if mode=="frames":
            frames=[x for x in refs if x["key"] in ("first","last")]
            if not frames:raise ValueError("首尾帧草稿缺少参考帧")
            if d["resolution_mode"]=="region" and d["region_which"] not in [x["key"] for x in frames]:raise ValueError("首尾帧尚未框选")
            for item in frames:
                payload["first_frame" if item["key"]=="first" else "last_frame"]=self._draft_image(item,size,region=d["resolution_mode"]=="region" and d["region_which"]==item["key"])
        elif mode=="r2v":
            frames=[x for x in refs if x["key"].startswith("r")]
            if not frames:raise ValueError("多图参考草稿缺少参考图")
            if d["resolution_mode"]=="region" and d["region_which"]!=frames[0]["key"]:raise ValueError("多图参考首图尚未框选")
            payload["ref_images"]=[self._draft_image(x,size,region=d["resolution_mode"]=="region" and i==0,
                                  full=not(d["resolution_mode"]=="region" and i==0)) for i,x in enumerate(frames)]
            payload["ref_image_size"]="match"
        elif d["resolution_mode"]=="region":raise ValueError("文生视频不能使用框选模式")
        self.submit(payload,_batch=True)

    def submit(self, req, *, _batch=False):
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
        raw_refs=req.get("ref_images",[])
        if not isinstance(raw_refs,list) or len(raw_refs)>9 or any(not isinstance(x,str) for x in raw_refs):
            raise ValueError("R2V requires at most 9 reference images")
        if raw_refs and (first is not None or last is not None):
            raise ValueError("R2V references and first/last frames are mutually exclusive")
        if sum(map(len,raw_refs))>7_000_000:
            raise ValueError("Combined reference payload too large")
        ref_size=req.get("ref_image_size","match")
        if ref_size not in ("match","max"):
            raise ValueError("Invalid reference image size strategy")
        refs=[self._ref(x,None) for x in raw_refs]
        ref, tail = self._ref(first,(w,h)), self._ref(last,(w,h))
        fingerprint = hashlib.sha256(json.dumps([prompt,seconds,size,req.get("service_id"),hashlib.sha256(ref or b"").hexdigest(),hashlib.sha256(tail or b"").hexdigest()]+([] if audio else [False])+([req["model"]] if "model" in req else [])+([ref_size,[hashlib.sha256(r).hexdigest() for r in refs]] if refs else []),ensure_ascii=False).encode()).hexdigest()
        with self._db() as con:
            old = con.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
            old_draft=None
            if _batch and not old:raise ValueError("Scheduled draft missing")
            if old:
                job = self._decode(old)
                if job["status"]=="draft" or (_batch and job["status"]=="queued" and job.get("batch_draft")):
                    if req.get("draft_id")!=ident:
                        raise ValueError("Explicit draft activation required")
                    old_draft=job
                elif job.get("batch_draft"):
                    raise ValueError("草稿已加入顺序队列")
                elif job["fingerprint"] != fingerprint:
                    raise ValueError("Request ID was already used for a different task")
                else:
                    return self._public(job)
            s = self._service(req.get("service_id"))
            if not s.get("api_key"):
                raise ValueError("请先配置视频 API 服务")
            selected_model=req.get("model",s["model"])
            if selected_model not in image_providers.service_models(s):
                raise ValueError("Selected video model is not configured for this service")
            r2v=selected_model in ("minimax-h3-r2v","minimax-h3-r2v-base")
            if bool(refs)!=r2v:
                raise ValueError("R2V model requires 1–9 references; use a frame model for other modes")
            if not _batch and con.execute("SELECT count(*) FROM jobs WHERE status IN ('queued','submitting','polling','downloading')").fetchone()[0] >= 20:
                raise ValueError("At most 20 active video tasks")
            if ref:
                (self.root / (ident+".jpg")).write_bytes(ref)
            if tail:
                (self.root / (ident+"-last.jpg")).write_bytes(tail)
            for index,data in enumerate(refs,1):
                (self.root/(ident+f"-ref-{index}.jpg")).write_bytes(data)
            now = time.time()
            job = {"id":ident,"prompt":prompt,"seconds":seconds,"size":size,"audio":audio,"has_reference":bool(ref),"has_last_frame":bool(tail),
                   "status":"queued","remote_id":None,"progress":None,"error":"","model":selected_model,
                   "service_id":s["id"],"revision":s["revision"],"created_at":now,"updated_at":now,"next_at":now,
                   "attempts":0,"fingerprint":fingerprint}
            if refs:
                job.update(ref_count=len(refs),ref_image_size=ref_size)
            editor=req.get("editor")
            if isinstance(editor,dict):
                ep,es,em=editor.get("prompt"),editor.get("sound"),editor.get("music")
                if isinstance(ep,str) and len(ep)<=6000 and isinstance(es,str) and len(es)<=1000 and type(em) is bool:
                    job["editor"]={"prompt":ep,"sound":es,"music":em}
            if old_draft:
                job["created_at"]=old_draft["created_at"]
                job["events"]=old_draft.get("events",[])
            self._event(job,"任务已保存，等待执行",now)
            con.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,status=excluded.status,next_at=excluded.next_at,data=excluded.data",
                        (ident,job["created_at"],now,"queued",now,json.dumps(job,ensure_ascii=False)))
            if old_draft:
                con.execute("DELETE FROM draft_payloads WHERE id=?",(ident,))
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
                if job["status"] not in TERMINAL and job["status"]!="draft":
                    raise ValueError("Cannot delete active video task")
                con.execute("DELETE FROM jobs WHERE id=?",(ident,))
                con.execute("DELETE FROM draft_payloads WHERE id=?",(ident,))
                for ext in (".jpg","-last.jpg",".mp4",".part",*(f"-ref-{i}.jpg" for i in range(1,10))):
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

    def media(self, ident, reference=False, last=False, ref_index=None):
        ident = validate_id(ident)
        with self._db() as con:
            row = con.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
            if not row:
                raise ValueError("Video task not found")
            job = self._decode(row)
            if ref_index is not None:
                if type(ref_index) is not int or not 1<=ref_index<=job.get("ref_count",0):
                    raise ValueError("Video reference not available")
                path=self.root/(ident+f"-ref-{ref_index}.jpg")
            else:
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
                row=con.execute("SELECT * FROM jobs WHERE status='queued' AND next_at<=? ORDER BY created,id LIMIT 1",(time.time(),)).fetchone()
            if not row:
                return
            job = self._decode(row)
            prepare=job if job.get("batch_draft") else None
            svc = self._service(revision=job["revision"]) if job["revision"] else {}
            if not prepare and svc.get("revision") != job["revision"]:
                self._update(con,job,"failed",error="Video service changed")
                return
            state = job["status"]
            if state == "queued" and not prepare:
                self._update(con,job,"submitting")
        if prepare:
            try:
                self._prepare_batch_draft(prepare)
            except Exception as exc:
                with self._db() as con:
                    row=con.execute("SELECT * FROM jobs WHERE id=?",(prepare["id"],)).fetchone()
                    if row:
                        current=self._decode(row)
                        if current["status"]=="queued" and current.get("batch_draft"):
                            self._update(con,current,"failed",error="草稿准备失败（"+type(exc).__name__+"）：请检查提示词、分辨率、参考图及服务设置；已跳过，继续后续任务。")
                LOG.warning("Video draft preparation failed: %s",type(exc).__name__)
            return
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
        params={"model":job["model"],"prompt":job["prompt"],"seconds":job["seconds"],"size":job["size"],"audio":job.get("audio", True)}
        kwargs={"json":params}
        if job.get("ref_count"):
            params["ref_image_size"]=job.get("ref_image_size","match")
            # Repeated multipart ref_images parts retain reference order.
            fields=[(k,(None,str(v).lower() if type(v) is bool else str(v))) for k,v in params.items()]
            for i in range(1,job["ref_count"]+1):
                fields.append(("ref_images",(f"reference-{i}.jpg",(self.root/(job["id"]+f"-ref-{i}.jpg")).read_bytes(),"image/jpeg")))
            kwargs={"files":fields}
        elif job["has_reference"] or job.get("has_last_frame"):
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
