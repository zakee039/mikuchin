import base64
import io
import json
import tempfile
import unittest
from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from PIL import Image
from backend.gateway import image_providers as p
from backend.gateway.test_image_network_stages import running

class AsyncImageTest(unittest.TestCase):
    def test_submit_poll_download_without_replaying_post(self):
        buf=io.BytesIO()
        Image.new("RGB",(24,16),"red").save(buf,format="PNG")
        png=buf.getvalue()
        events=[]
        bodies=[]
        remote="imgjob_offline"
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args): pass
            def reply(self,status,body,kind="application/json"):
                if isinstance(body,dict):body=json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type",kind)
                self.send_header("Content-Length",str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def do_POST(self):
                events.append(("POST",self.path))
                bodies.append((self.headers["Content-Type"],self.rfile.read(int(self.headers["Content-Length"]))))
                self.reply(202,{"id":remote,"status":"queued"})
            def do_GET(self):
                events.append(("GET",self.path))
                if self.path.endswith("/content"):
                    self.reply(200,png,"image/png")
                elif events.count(("GET",self.path))==1:
                    self.reply(503,{"error":{"message":"temporary"}})
                else:
                    self.reply(200,{"id":remote,"status":"completed"})
        for count in (0,1,5,8):
            events.clear();bodies.clear()
            with tempfile.TemporaryDirectory() as temp, running(ThreadingHTTPServer(("127.0.0.1",0),Handler)) as port:
                store=SimpleNamespace(root=Path(temp))
                service=dict(id="api-compat-test",name="test",api_key="OFFLINE_SECRET",base_url=f"http://127.0.0.1:{port}/v1",model="fake",sizes="standard",reference_mode="multi",negative=False,seed=False,steps=False,proxy=False,connect_timeout_seconds=2,timeout_seconds=10,supports_async=True)
                req=dict(prompt="offline prompt",size="1024x1024")
                refs=[]
                for i in range(count):
                    image=io.BytesIO()
                    Image.new("RGB",(10,10),(i*20,40,60)).save(image,format="PNG")
                    refs.append(image.getvalue())
                if refs:req["strata_reference_images"]=["data:image/png;base64,"+base64.b64encode(raw).decode() for raw in refs]
                with patch.object(p,"get",return_value=service),patch.object(p.time,"sleep"):
                    result=p.generate(store,req,diagnostic_id="img-"+("a"*24))
                self.assertEqual([x for x in events if x[0]=="POST"],[("POST","/v1/images/jobs")])
                self.assertEqual(events[-1],("GET","/v1/images/jobs/"+remote+"/content"))
                self.assertTrue(base64.b64decode(result["data"][0]["b64_json"]).startswith(b"\x89PNG"))
                self.assertEqual(json.loads((store.root/"async-remote"/("img-"+("a"*24)+".json")).read_text())["remote_id"],remote)
                content_type,body=bodies[0]
                if refs:
                    message=BytesParser(policy=default).parsebytes(
                        ("Content-Type: "+content_type+"\r\nMIME-Version: 1.0\r\n\r\n").encode()+body)
                    files=[part for part in message.iter_parts() if part.get_param("name",header="content-disposition")=="image"]
                    self.assertEqual(len(files),count)
                    self.assertEqual([part.get_payload(decode=True) for part in files],refs)
                    self.assertEqual([part.get_filename() for part in files],[f"ref-{i}.png" for i in range(count)])
                else:self.assertEqual(json.loads(body)["response_format"],"url")
                with patch.object(p,"get",return_value=service):
                    with self.assertRaisesRegex(p.ImageServiceError,"at most 8"):
                        p.generate(store,dict(req,strata_reference_images=["data:image/png;base64,"+base64.b64encode(png).decode()]*9))
                self.assertEqual([x for x in events if x[0]=="POST"],[("POST","/v1/images/jobs")])

    def test_free_retry_resumes_known_id_or_replaces_terminal_failure(self):
        buf=io.BytesIO()
        Image.new("RGB",(24,16),"red").save(buf,format="PNG")
        png=buf.getvalue()
        for failure in ("query_error","failed","missing","submit_error"):
            with self.subTest(failure=failure):
                posts=[]
                queries=[]
                class Handler(BaseHTTPRequestHandler):
                    def log_message(self,*args): pass
                    def reply(self,status,body,kind="application/json"):
                        if isinstance(body,dict):body=json.dumps(body).encode()
                        self.send_response(status)
                        self.send_header("Content-Type",kind)
                        self.send_header("Content-Length",str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                    def do_POST(self):
                        self.rfile.read(int(self.headers["Content-Length"]))
                        posts.append(self.path)
                        if failure=="submit_error" and len(posts)==1:
                            self.reply(400,{"error":{"message":"offline error"}})
                        else:
                            self.reply(202,{"id":"imgjob_"+str(len(posts)),"status":"queued"})
                    def do_GET(self):
                        if self.path.endswith("/content"):
                            self.reply(200,png,"image/png")
                            return
                        queries.append(self.path)
                        remote=self.path.rsplit("/",1)[-1]
                        if len(queries)==1 and failure=="query_error":
                            self.reply(403,{"error":{"message":"temporary query error"}})
                        elif len(queries)==1 and failure=="failed":
                            self.reply(200,{"id":remote,"status":"failed","error":{"message":"failed"}})
                        elif len(queries)==1 and failure=="missing":
                            self.reply(404,{"error":{"message":"not found"}})
                        else:
                            self.reply(200,{"id":remote,"status":"completed"})
                with tempfile.TemporaryDirectory() as temp, running(ThreadingHTTPServer(("127.0.0.1",0),Handler)) as port:
                    store=SimpleNamespace(root=Path(temp))
                    service=dict(id="api-compat-test",name="test",api_key="OFFLINE_SECRET",
                        base_url=f"http://127.0.0.1:{port}/v1",model="fake",sizes="standard",
                        reference_mode="multi",negative=False,seed=False,steps=False,proxy=False,
                        connect_timeout_seconds=2,timeout_seconds=10,supports_async=True,billing_mode="free")
                    req=dict(prompt="offline",size="1024x1024")
                    job="img-"+("b"*24)
                    with patch.object(p,"get",return_value=service),patch.object(p.time,"sleep"):
                        with self.assertRaises(p.ImageProviderError):
                            p.generate(store,req,diagnostic_id=job)
                        result=p.generate(store,req,diagnostic_id=job)
                    self.assertTrue(base64.b64decode(result["data"][0]["b64_json"]).startswith(b"\x89PNG"))
                    self.assertEqual(len(posts),1 if failure=="query_error" else 2)
                    if failure=="query_error":
                        self.assertEqual(queries[0],queries[1])
