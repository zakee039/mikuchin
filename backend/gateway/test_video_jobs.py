"""Offline contract tests for the user's asynchronous Videos API; no paid calls."""
import base64
import io
import json
import tempfile
import threading
import time
import unittest
import uuid
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError

from PIL import Image

try:
    from .video_jobs import VideoJobs
    from .app import GatewayServer
except ImportError:
    from video_jobs import VideoJobs
    from app import GatewayServer


def box(kind, data):
    return (8+len(data)).to_bytes(4,"big")+kind+data

# Synthetic complete container framing. Not intended to be playable.
MP4=box(b"ftyp",b"isom\x00\x00\x02\x00isom")+box(b"moov",box(b"free",b"mock"))+box(b"mdat",b"video-payload")


class MockAPI:
    def __init__(self):
        self.posts=[]
        self.gets=[]
        self.states={}
        self.submit_error=False
        self.download_error=None
        outer=self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args):
                pass

            def send(self,code,data,kind="application/json"):
                raw=json.dumps(data).encode() if isinstance(data,dict) else data
                self.send_response(code)
                self.send_header("Content-Type",kind)
                self.send_header("Content-Length",str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                if self.headers.get("Authorization")!="Bearer test-only-key" or self.path!="/v1/videos":
                    self.send(401,{})
                    return
                raw=self.rfile.read(int(self.headers["Content-Length"]))
                ctype=self.headers["Content-Type"]
                if ctype.startswith("application/json"):
                    data=json.loads(raw)
                else:
                    message=BytesParser(policy=policy.default).parsebytes(
                        ("Content-Type: "+ctype+"\r\nMIME-Version: 1.0\r\n\r\n").encode()+raw)
                    data={}
                    for part in message.iter_parts():
                        name=part.get_param("name",header="content-disposition")
                        val=part.get_payload(decode=True)
                        value=val if part.get_filename() else val.decode()
                        if name=="ref_images":
                            data.setdefault(name,[]).append(value)
                        else:
                            data[name]=value
                outer.posts.append(data)
                if outer.submit_error:
                    self.send(504,{})
                    return
                ident="vid_"+str(len(outer.posts))
                outer.states[ident]="queued"
                self.send(200,{"id":ident,"status":"queued"})

            def do_GET(self):
                outer.gets.append(self.path)
                if self.headers.get("Authorization")!="Bearer test-only-key":
                    self.send(401,{})
                    return
                if self.path=="/v1/models":
                    self.send(200,{"data":[{"id":"minimax-h3"}]})
                    return
                parts=self.path.split("/")
                ident=parts[3]
                if ident not in outer.states:
                    self.send(404,{})
                elif parts[-1]=="content":
                    if outer.download_error is not None:
                        self.send(outer.download_error,{})
                    elif outer.states[ident]=="completed":
                        outer.states[ident]="consumed"
                        self.send(200,MP4,"video/mp4")
                    else:
                        self.send(410,{})
                else:
                    self.send(200,{"id":ident,"status":outer.states[ident],"progress":43})

        self.server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True)
        self.thread.start()
        self.base=f"http://127.0.0.1:{self.server.server_port}/v1"

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)


def image():
    out=io.BytesIO()
    Image.new("RGB",(864,480),"teal").save(out,"PNG")
    return "data:image/png;base64,"+base64.b64encode(out.getvalue()).decode()


class VideoTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.mock=MockAPI()
        self.addCleanup(self.mock.close)
        self.root=Path(self.tmp.name)/"video"
        self.jobs=VideoJobs(self.root)
        self.jobs.save_service({"name":"Test API","base_url":self.mock.base,"model":"minimax-h3","api_key":"test-only-key","proxy":False})
        self.payload={"action":"submit","request_id":uuid.uuid4().hex,"prompt":"A landscape. Audio: piano","seconds":5,"size":"864x480"}

    def due(self, ident):
        with self.jobs._db() as c:
            row=c.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
            self.jobs._update(c,self.jobs._decode(row),next_at=time.time()-1)

    def test_multi_model_service_freezes_requested_model(self):
        service=self.jobs.services()[0]
        saved=self.jobs.save_service({"id":service["id"],"name":"Test API",
            "base_url":self.mock.base,"models":["minimax-h3","alternate-video"],"api_key":"","proxy":False})
        self.assertEqual(saved["models"],["minimax-h3","alternate-video"])
        req=self.payload|{"service_id":service["id"],"model":"alternate-video"}
        j=self.jobs.submit(req)
        self.assertEqual(j["model"],"alternate-video")
        self.assertEqual(self.jobs.submit(req)["id"],j["id"])
        with self.assertRaises(ValueError):
            self.jobs.submit(req|{"model":"minimax-h3"})
        with self.assertRaises(ValueError):
            self.jobs.submit(req|{"request_id":uuid.uuid4().hex,"model":"unconfigured"})
        self.jobs.tick()
        self.assertEqual(self.mock.posts[-1]["model"],"alternate-video")

    def test_r2v_ordered_refs_persist_restore_and_submit(self):
        service=self.jobs.services()[0]
        self.jobs.save_service({"id":service["id"],"name":"Test API","base_url":self.mock.base,
            "models":["minimax-h3","minimax-h3-r2v"],"api_key":"","proxy":False})
        def picture(size,color):
            buf=io.BytesIO()
            Image.new("RGB",size,color).save(buf,"PNG")
            return "data:image/png;base64,"+base64.b64encode(buf.getvalue()).decode()
        refs=[picture((640,800),"red"),picture((320,240),"blue")]
        req=self.payload|{"service_id":service["id"],"model":"minimax-h3-r2v","ref_images":refs,
            "ref_image_size":"match","prompt":"Move <Picture 1> beside <Picture 2>","audio":False}
        job=self.jobs.submit(req)
        self.assertEqual(job["ref_count"],2)
        self.assertFalse(job["has_reference"])
        self.assertFalse(job["has_last_frame"])
        self.assertEqual(self.jobs.submit(req)["id"],job["id"])
        with self.assertRaises(ValueError):
            self.jobs.submit(req|{"ref_images":refs[::-1]})
        with self.assertRaises(ValueError):
            self.jobs.media(job["id"],True,ref_index=3)
        with Image.open(self.jobs.media(job["id"],True,ref_index=1)) as im:
            self.assertEqual(im.size,(640,800))
        for delta in ({"first_frame":image()},{"ref_images":refs*5},{"model":"minimax-h3"},{"ref_images":[]},{"ref_image_size":"invalid"}):
            with self.assertRaises(ValueError):
                self.jobs.submit(req|delta|{"request_id":uuid.uuid4().hex})
        self.jobs.tick()
        sent=self.mock.posts[-1]
        self.assertEqual(sent["model"],"minimax-h3-r2v")
        self.assertEqual(sent["ref_image_size"],"match")
        self.assertEqual(sent["audio"],"false")
        self.assertNotIn("first_frame",sent)
        self.assertNotIn("last_frame",sent)
        self.assertEqual(len(sent["ref_images"]),2)
        for actual,expected in zip(sent["ref_images"],[(640,800),(320,240)]):
            with Image.open(io.BytesIO(actual)) as im:self.assertEqual(im.size,expected)

    def status(self, ident):
        return next(x for x in self.jobs.listing() if x["id"]==ident)

    def complete(self, ident):
        rid=self.status(ident)["remote_id"]
        self.mock.states[rid]="completed"
        self.due(ident)
        self.jobs.tick()
        self.assertEqual(self.status(ident)["status"],"downloading")
        self.jobs.tick()

    def test_json_and_restart_then_one_shot_download(self):
        j=self.jobs.submit(self.payload)
        ident=j["id"]
        self.assertEqual(j["status"],"queued")
        self.assertEqual(self.jobs.submit(self.payload)["id"],ident)
        self.jobs.tick()
        self.assertEqual(len(self.mock.posts),1)
        self.assertEqual(self.mock.posts[0],{"model":"minimax-h3","prompt":self.payload["prompt"],"seconds":5,"size":"864x480","audio":True})
        self.assertEqual(self.status(ident)["remote_id"],"vid_1")
        self.jobs=VideoJobs(self.root)
        self.due(ident)
        self.jobs.tick()
        self.assertEqual(self.status(ident)["progress"],43)
        self.complete(ident)
        self.assertEqual(self.status(ident)["status"],"completed")
        self.assertEqual(self.jobs.media(ident).read_bytes(),MP4)
        self.jobs=VideoJobs(self.root)
        self.jobs.tick()
        self.assertEqual(len(self.mock.posts),1)
        self.assertEqual(sum(x.endswith("/content") for x in self.mock.gets),1)
        self.assertEqual(self.jobs.media(ident).read_bytes(),MP4)
        self.assertNotIn("api_key",self.jobs.service())
        self.assertNotIn("test-only-key",json.dumps(self.jobs.listing()))
        self.jobs.action({"action":"delete","id":ident})
        self.assertFalse((self.root/(ident+".mp4")).exists())

    def test_first_and_last_frames(self):
        for tail in (False,True):
            req=self.payload|{"request_id":uuid.uuid4().hex,"first_frame":image(),"last_frame":image() if tail else None}
            j=self.jobs.submit(req)
            self.assertTrue(j["has_reference"])
            self.assertEqual(j["has_last_frame"],tail)
            self.jobs.tick()
            data=self.mock.posts[-1]
            self.assertEqual(data["model"],"minimax-h3")
            self.assertEqual(data["seconds"],"5")
            self.assertIn("first_frame",data)
            self.assertEqual("last_frame" in data,tail)
            with Image.open(io.BytesIO(data["first_frame"])) as im:
                self.assertEqual(im.size,(864,480))
            self.complete(j["id"])
            self.assertEqual(self.status(j["id"])["status"],"completed")

    def test_last_frame_only(self):
        j=self.jobs.submit(self.payload|{"last_frame":image()})
        self.assertFalse(j["has_reference"])
        self.assertTrue(j["has_last_frame"])
        self.jobs.tick()
        self.assertIn("last_frame",self.mock.posts[-1])
        self.assertNotIn("first_frame",self.mock.posts[-1])
        self.complete(j["id"])
        self.assertEqual(self.jobs.listing(completed=True)[0]["id"],j["id"])

    def test_audio_disabled_json_and_multipart(self):
        for refs in (False,True):
            payload=self.payload|{"request_id":uuid.uuid4().hex,"audio":False}
            if refs:payload["first_frame"]=image()
            j=self.jobs.submit(payload)
            self.assertFalse(j["audio"])
            self.jobs.tick()
            self.assertEqual(self.mock.posts[-1]["audio"],"false" if refs else False)
            with self.assertRaises(ValueError):
                self.jobs.submit(payload|{"audio":True})
            self.complete(j["id"])
        with self.assertRaises(ValueError):
            self.jobs.submit(self.payload|{"audio":"false"})

    def test_multiple_services_and_legacy_migration(self):
        old=self.jobs._service()
        old.pop("id")
        self.jobs.config.write_text(json.dumps(old),encoding="utf-8")
        self.assertEqual(self.jobs.services()[0]["id"],"legacy")
        a=self.jobs.submit(self.payload|{"service_id":"legacy"})
        b=self.jobs.save_service({"name":"Second","base_url":self.mock.base,"api_key":"test-only-key","model":"another"})
        self.assertEqual(len(self.jobs.services()),2)
        self.assertEqual(self.jobs.services()[0]["id"],"legacy")
        with self.assertRaises(ValueError):
            self.jobs.delete_service("legacy")
        self.jobs.tick()
        self.assertEqual(self.mock.posts[-1]["model"],"minimax-h3")
        self.complete(a["id"])
        j=self.jobs.submit(self.payload|{"request_id":uuid.uuid4().hex,"service_id":b["id"]})
        self.jobs.tick()
        self.assertEqual(self.mock.posts[-1]["model"],"another")
        self.complete(j["id"])
        self.assertEqual(len(self.jobs.listing(completed=True)),2)
        self.jobs.delete_service("legacy")
        self.assertEqual(len(self.jobs.services()),1)

    def test_task_events_edit_metadata_and_delete_record_preserves_gallery(self):
        req=self.payload|{"editor":{"prompt":"A landscape","sound":"piano","music":True}}
        j=self.jobs.submit(req);ident=j["id"]
        self.assertEqual(j["editor"],req["editor"])
        self.assertNotIn("events",j)
        self.assertEqual(len(self.jobs.detail(ident)["events"]),1)
        self.jobs.tick()
        self.assertIn("started_at",self.jobs.detail(ident))
        with self.assertRaises(ValueError):
            self.jobs.action({"action":"delete_record","id":ident})
        self.complete(ident)
        self.jobs=VideoJobs(self.root)
        result=self.jobs.detail(ident)
        self.assertIn("finished_at",result)
        self.assertGreaterEqual(len(result["events"]),5)
        self.assertEqual(result["editor"],req["editor"])
        self.assertNotIn("test-only-key",json.dumps(result))
        self.assertEqual(self.jobs.action({"action":"delete_record","id":ident}),{"deleted":True,"preserved_media":True})
        self.assertEqual(self.jobs.listing(),[])
        self.assertEqual(self.jobs.listing(completed=True)[0]["id"],ident)
        self.assertEqual(self.jobs.media(ident).read_bytes(),MP4)
        self.jobs.action({"action":"delete","id":ident})
        self.assertEqual(self.jobs.listing(completed=True),[])

    def test_legacy_log_is_not_fabricated(self):
        j=self.jobs.submit(self.payload)
        with self.jobs._db() as con:
            r=con.execute("SELECT * FROM jobs WHERE id=?",(j["id"],)).fetchone()
            old=self.jobs._decode(r);old.pop("events")
            con.execute("UPDATE jobs SET data=? WHERE id=?",(json.dumps(old),j["id"]))
        events=self.jobs.detail(j["id"])["events"]
        self.assertEqual(len(events),2)
        self.assertEqual(events[0]["at"],j["created_at"])
        self.assertEqual(events[1]["at"],j["updated_at"])

    def test_model_discovery(self):
        service=self.jobs.services()[0]
        data=self.jobs.discover_models({"id":service["id"],"base_url":self.mock.base,"api_key":"","proxy":False})
        self.assertIn("minimax-h3",[m["id"] for m in data["models"]])
        self.assertNotIn("test-only-key",json.dumps(data))

    def test_validation_and_idempotency(self):
        for edits in ({"seconds":16},{"size":"1280x720"},{"first_frame":"https://example.com/a.png"},{"seconds":True}):
            with self.assertRaises(ValueError):
                self.jobs.submit(self.payload|edits)
        self.jobs.submit(self.payload)
        with self.assertRaises(ValueError):
            self.jobs.submit(self.payload|{"prompt":"different"})
        self.assertEqual(len(self.jobs.listing()),1)
        self.assertEqual(self.mock.posts,[])

    def test_ambiguous_post_never_replayed(self):
        self.mock.submit_error=True
        j=self.jobs.submit(self.payload)
        self.jobs.tick()
        self.assertEqual(self.status(j["id"])["status"],"unknown")
        self.jobs=VideoJobs(self.root)
        self.jobs.tick()
        self.jobs.submit(self.payload)
        self.jobs.tick()
        self.assertEqual(len(self.mock.posts),1)

    def test_crash_during_submit(self):
        j=self.jobs.submit(self.payload)
        with self.jobs._db() as c:
            self.jobs._update(c,j,"submitting")
        self.jobs=VideoJobs(self.root)
        self.jobs.tick()
        self.assertEqual(self.status(j["id"])["status"],"unknown")
        self.assertEqual(self.mock.posts,[])

    def test_download_failure_and_resume_without_post(self):
        j=self.jobs.submit(self.payload)
        self.jobs.tick()
        self.mock.download_error=503
        self.complete(j["id"])
        self.assertEqual(self.status(j["id"])["status"],"downloading")
        self.mock.download_error=410
        self.due(j["id"])
        self.jobs.tick()
        self.assertEqual(self.status(j["id"])["status"],"download_failed")
        self.mock.download_error=None
        self.jobs.action({"action":"resume","id":j["id"]})
        self.jobs.tick()
        self.assertEqual(self.status(j["id"])["status"],"completed")
        self.assertEqual(len(self.mock.posts),1)

    def test_recover_complete_partial_without_consuming_again(self):
        j=self.jobs.submit(self.payload)
        ident=j["id"]
        self.jobs.tick()
        self.mock.states["vid_1"]="completed"
        self.due(ident)
        self.jobs.tick()
        with self.jobs._db() as c:
            row=c.execute("SELECT * FROM jobs WHERE id=?",(ident,)).fetchone()
            self.jobs._update(c,self.jobs._decode(row),download_expected=len(MP4),download_ready=True)
        (self.root/(ident+".part")).write_bytes(MP4)
        self.mock.states["vid_1"]="consumed"
        self.jobs=VideoJobs(self.root)
        self.jobs.tick()
        self.assertEqual(self.jobs.media(ident).read_bytes(),MP4)
        self.assertFalse(any(x.endswith("/content") for x in self.mock.gets))

    def test_only_one_remote_generation_at_a_time(self):
        j=self.jobs.submit(self.payload)
        self.jobs.submit(self.payload|{"request_id":uuid.uuid4().hex})
        self.jobs.tick()
        self.jobs.tick()
        self.assertEqual(len(self.mock.posts),1)
        self.complete(j["id"])
        self.jobs.tick()
        self.assertEqual(len(self.mock.posts),2)

    def test_draft_persists_incomplete_input_without_provider_io_and_activates_once(self):
        ident=uuid.uuid4().hex
        svc=self.jobs.services()[0]
        draft={"service_id":svc["id"],"model":"minimax-h3","mode":"frames","prompt":"","sound":"wind",
               "music":False,"audio":False,"seconds":"5","resolution_mode":"region","fixed_width":"960",
               "fixed_height":"480","width":"960","height":"480","region_long":1024,"region_which":None,
               "size":"","refs":[{"key":"first","raw":image(),"cx":.5,"cy":.5,"zoom":1,"chosen":False,
                    "intent":{"x":0,"y":0,"w":1,"h":1}}]}
        j=self.jobs.save_draft({"id":ident,"draft":draft})
        self.assertEqual(j["status"],"draft")
        self.assertNotIn("draft_payload",j)
        self.jobs.tick()
        self.assertEqual(self.mock.posts,[])
        self.jobs=VideoJobs(self.root)
        self.assertEqual(self.jobs.detail(ident)["draft_payload"],draft)
        self.assertNotIn("draft_payload",self.jobs.listing()[0])
        self.assertEqual(self.jobs.listing(completed=True),[])
        draft["prompt"]="finished"
        self.jobs.save_draft({"id":ident,"draft":draft})
        payload=self.payload|{"request_id":ident,"first_frame":image()}
        with self.assertRaises(ValueError):self.jobs.submit(payload)
        self.assertEqual(self.jobs.submit(payload|{"draft_id":ident})["status"],"queued")
        self.assertEqual(self.jobs.submit(payload|{"draft_id":ident})["id"],ident)
        self.assertEqual(len(self.jobs.listing()),1)
        with self.assertRaises(ValueError):self.jobs.save_draft({"id":ident,"draft":draft})
        self.jobs.tick()
        self.assertEqual(len(self.mock.posts),1)
        self.assertNotIn("draft_payload",self.jobs.detail(ident))
        other=uuid.uuid4().hex
        self.jobs.save_draft({"id":other,"draft":draft})
        self.jobs.action({"id":other,"action":"delete_record"})
        self.assertEqual(len(self.jobs.listing()),1)

    def test_batch_drafts_run_in_creation_order_and_continue_after_failure(self):
        svc=self.jobs.services()[0]
        base={"service_id":svc["id"],"model":"minimax-h3","mode":"text","prompt":"", "sound":"",
              "music":False,"audio":False,"seconds":"5","resolution_mode":"fixed",
              "fixed_width":"960","fixed_height":"480","width":"960","height":"480",
              "region_long":1024,"region_which":None,"size":"960x480","refs":[]}
        ids=[uuid.uuid4().hex for _ in range(4)]
        for ident,prompt in zip(ids,["first","", "third","not selected"]):
            self.jobs.save_draft({"id":ident,"draft":base|{"prompt":prompt}})
        result=self.jobs.queue_drafts(ids[:3][::-1])
        self.assertEqual(result["ids"],ids[:3])
        self.assertEqual(self.jobs.queue_drafts(ids[:3])["queued"],0)
        self.assertEqual(self.mock.posts,[])
        self.jobs=VideoJobs(self.root)
        self.jobs.tick()
        self.assertEqual(self.mock.posts,[])
        self.jobs.tick()
        self.assertEqual([p["prompt"] for p in self.mock.posts],["first"])
        self.mock.states["vid_1"]="failed"
        self.due(ids[0]);self.jobs.tick()
        self.assertEqual(self.status(ids[0])["status"],"failed")
        self.jobs.tick()
        self.assertEqual(self.status(ids[1])["status"],"failed")
        self.assertEqual(self.jobs.detail(ids[1])["draft_payload"]["prompt"],"")
        self.jobs.tick();self.jobs.tick()
        self.assertEqual([p["prompt"] for p in self.mock.posts],["first","third"])
        self.complete(ids[2])
        self.assertEqual(self.status(ids[2])["status"],"completed")
        self.assertEqual(self.status(ids[3])["status"],"draft")
        self.assertEqual(len(self.mock.posts),2)

    def test_batch_draft_region_and_reference_order(self):
        svc=self.jobs.services()[0]
        self.jobs.save_service({"id":svc["id"],"name":"Test API","base_url":self.mock.base,
            "models":["minimax-h3","minimax-h3-r2v"],"api_key":"","proxy":False})
        def ref(key,color,size):
            b=io.BytesIO();Image.new("RGB",size,color).save(b,"PNG")
            return {"key":key,"raw":"data:image/png;base64,"+base64.b64encode(b.getvalue()).decode(),
                    "cx":.5,"cy":.5,"zoom":1,"chosen":key=="r2",
                    "intent":{"x":.25,"y":.25,"w":.5,"h":.5}}
        d={"service_id":svc["id"],"model":"minimax-h3-r2v","mode":"r2v","prompt":"Move <Picture 1>",
           "sound":"wind","music":False,"audio":True,"seconds":"5","resolution_mode":"region",
           "fixed_width":"960","fixed_height":"480","width":"960","height":"480",
           "region_long":800,"region_which":"r2","size":"800x448",
           "refs":[ref("r2","red",(800,450)),ref("r1","blue",(320,240))]}
        ident=uuid.uuid4().hex
        self.jobs.save_draft({"id":ident,"draft":d})
        self.jobs.queue_drafts([ident]);self.jobs.tick();self.jobs.tick()
        sent=self.mock.posts[-1]
        self.assertEqual(sent["size"],"800x448")
        self.assertIn("Audio: wind",sent["prompt"])
        self.assertEqual(len(sent["ref_images"]),2)
        with Image.open(io.BytesIO(sent["ref_images"][0])) as im:
            self.assertGreater(im.getpixel((0,0))[0],200)
            self.assertAlmostEqual(im.width/im.height,800/448,places=2)
        with Image.open(io.BytesIO(sent["ref_images"][1])) as im:
            self.assertEqual(im.size,(320,240))
            self.assertGreater(im.getpixel((0,0))[2],200)

    def test_gateway_auth_and_remote_configuration(self):
        root=Path(self.tmp.name)/"gateway-video"
        srv=GatewayServer(("127.0.0.1",0),api_key="gateway-test",upstream_key="upstream-test",
                          upstream_host="127.0.0.1",upstream_port=1,video_root=root)
        thread=threading.Thread(target=srv.serve_forever,daemon=True)
        thread.start()
        self.addCleanup(lambda:(srv.shutdown(),srv.server_close(),thread.join(2)))
        host=f"http://127.0.0.1:{srv.server_port}"
        route="/v1/mikuchin/video-api-service"
        def call(path,body=None,auth=True,forward=False):
            h={"Authorization":"Bearer gateway-test"} if auth else {}
            if body is not None:
                h.update({"Content-Type":"application/json","Origin":host})
            if forward:
                h["X-Forwarded-For"]="198.51.100.1"
            try:
                with urlopen(Request(host+path,data=json.dumps(body).encode() if body is not None else None,headers=h),timeout=3) as r:
                    return r.status,json.loads(r.read())
            except HTTPError as e:
                return e.code,json.loads(e.read())
        self.assertEqual(call(route,auth=False)[0],401)
        conf={"name":"mock","base_url":self.mock.base,"model":"minimax-h3","api_key":"test-only-key"}
        self.assertEqual(call(route,conf,auth=False,forward=True)[0],401)
        status,result=call(route,conf,forward=True)
        self.assertEqual(status,200)
        self.assertTrue(result["service"]["has_key"])
        self.assertNotIn("api_key",result["service"])
        ident=result["service"]["id"]
        status,result=call(route,{**conf,"id":ident,"name":"remote edit","api_key":""},forward=True)
        self.assertEqual(status,200)
        self.assertEqual(result["service"]["name"],"remote edit")
        self.assertTrue(result["service"]["has_key"])
        self.assertEqual(call(route,{"action":"delete","id":ident},auth=False,forward=True)[0],401)
        self.assertEqual(call(route,{"action":"delete","id":ident},forward=True)[0],200)
        self.assertEqual(call("/v1/mikuchin/video-jobs")[1]["jobs"],[])
        self.assertEqual(call("/v1/mikuchin/video-jobs/content/"+("a"*32),auth=False)[0],401)

if __name__=="__main__":
    unittest.main()
