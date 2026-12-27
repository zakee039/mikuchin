"""Random material batch: real isolated library and database; never run providers."""
import base64
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
from PIL import Image
from backend.gateway import reference_library as refs, image_providers
from backend.gateway.image_jobs import ImageJobStore

def png(w,h,color):
    out=io.BytesIO()
    Image.new("RGB",(w,h),color).save(out,"PNG")
    return out.getvalue()

def fixture():
    out=io.BytesIO()
    root="ai-pose-gallery-zh-"+("a"*40)+"/"
    with zipfile.ZipFile(out,"w") as z:
        for index,(kind,name) in enumerate(refs.DATASETS.items()):
            rows=[]
            for i in range(2):
                path=f"img/{kind}-{i}.png"
                thumb=f"thumbs/{kind}-{i}.png"
                row={"id":str(i),"原图":path,"缩略图":thumb,"分类":"普通","标题":kind+str(i),"检索":kind}
                if kind=="pose":row.update({"姿势名称":"站姿"+str(i),"体系":"全身单人・标准系","角度":["正面","俯视"][i]})
                if kind=="costume":row.update({"服装名称":"外套"+str(i),"标签":["大衣","包"] if i==0 else ["大衣","白色"]})
                rows.append(row)
                raw=png(64 if i==0 else 96,64,(20+index*60,20+i*60,50))
                z.writestr(root+path,raw)
                z.writestr(root+thumb,raw)
            z.writestr(root+"data/"+name,json.dumps(rows,ensure_ascii=False))
    return out.getvalue()

class RandomBatchTest(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root=Path(temp.name)
        p=patch.object(refs,"BUILTIN_MIKU_DIR",root/"builtin")
        p.start();self.addCleanup(p.stop)
        self.lib=refs.ReferenceLibrary(root/"reference")
        raw=fixture()
        self.lib.install(io.BytesIO(raw),len(raw))
        self.jobs=ImageJobStore(root/"images")
        self.service=image_providers.save_service(self.jobs,{"name":"offline","base_url":"http://127.0.0.1:1/v1","model":"fake","api_key":"LOCAL_TEST_SECRET","reference_mode":"multi","supports_async":True,"billing_mode":"free"})
        self.jobs._provider=lambda *args,**kw:self.fail("provider must never be called")
        p=patch.object(self.jobs,"worker_healthy",return_value=True)
        p.start();self.addCleanup(p.stop)
        self.req={"action":"random_batch","request_id":"a"*32,"count":8,"slots":{"pose":None,"costume":None,"portrait":None},
                  "request":{"prompt":"example","size":"1024x1024","strata_image_profile":self.service["id"],"strata_resolution_mode":"fixed","strata_auto_retry":3}}
    def test_unique_freeze_and_idempotent(self):
        result=self.jobs.random_batch(self.lib,self.req)
        self.assertEqual(result["count"],8)
        jobs=[self.jobs.listing(i)["request"] for i in result["ids"]]
        combos={tuple(x["id"] for x in j["strata_reference_assets"]) for j in jobs}
        self.assertEqual(len(combos),8)
        for job in jobs:
            self.assertEqual(len(job["strata_reference_assets"]),3)
            self.assertEqual([r["material_type"] for r in job["strata_reference_assets"]],["pose","costume","portrait"])
            self.assertEqual(job["strata_auto_retry"],3)
            self.assertTrue(job["prompt"].startswith("example"))
            for r in job["strata_reference_assets"]:
                self.assertEqual(self.jobs.reference_bytes(r["id"])[1],"image/png")
                if r.get("material_prompt"):self.assertIn(r["material_prompt"],job["prompt"])
        self.assertEqual(self.jobs.random_batch(self.lib,self.req),result)
        self.assertEqual(self.jobs.activity()["running"],8)
        self.assertEqual(self.jobs.pause_all()["paused"],8)
        self.assertEqual(self.jobs.retry_failed(result["ids"])["retried"],8)
        rows=self.jobs.listing(kind="generate",limit=20)["jobs"]
        self.assertEqual({tuple(x["id"] for x in j["request"]["strata_reference_assets"]) for j in rows},combos)
    def test_fixed_pose_uploaded_portrait_first_resolution(self):
        pose=self.lib.random_pool("pose")[0]
        self.req["slots"]={"pose":{"id":pose},"costume":None,"portrait":{"data_url":"data:image/png;base64,"+base64.b64encode(png(80,100,(1,2,3))).decode()}}
        self.req["request"].update(strata_resolution_mode="first",strata_resolution_long_edge=1024)
        result=self.jobs.random_batch(self.lib,self.req)
        rows=[self.jobs.listing(i)["request"] for i in result["ids"]]
        self.assertEqual(len({r["strata_reference_assets"][0]["id"] for r in rows}),1)
        self.assertEqual(len({r["strata_reference_assets"][2]["id"] for r in rows}),1)
        self.assertTrue(all(r["strata_reference_assets"][2]["name"]=="上传人像" for r in rows))
        self.assertEqual(len({r["size"] for r in rows}),1)
    def test_filtered_pools_and_two_fixed_portraits(self):
        portraits=self.lib.random_pool("portrait")
        self.req["slots"]={"pose":{"filters":{"category":"全身单人・标准系","first":"普通","second":"俯视"}},
                           "costume":{"filters":{"first":"大衣","tags":["包"]}},
                           "portrait":{"id":portraits[0]},"portrait2":{"id":portraits[1]}}
        result=self.jobs.random_batch(self.lib,self.req)
        for ident in result["ids"]:
            r=self.jobs.listing(ident)["request"]
            assets=r["strata_reference_assets"]
            self.assertEqual([x["name"] for x in assets[:2]],["站姿1","外套0"])
            self.assertEqual([x["material_type"] for x in assets],["pose","costume","portrait","portrait"])
            self.assertNotEqual(assets[2]["id"],assets[3]["id"])
            self.assertIn("人像1参考：第3张参考图",r["prompt"])
            self.assertIn("人像2参考：第4张参考图",r["prompt"])
        self.assertEqual(self.jobs.random_batch(self.lib,self.req),result)
    def test_dual_upload_and_mixed_reference(self):
        def uploaded(color):
            return {"data_url":"data:image/png;base64,"+base64.b64encode(png(80,100,color)).decode()}
        self.req["count"]=1
        self.req["slots"].update(portrait=uploaded((1,2,3)),portrait2=uploaded((3,2,1)))
        result=self.jobs.random_batch(self.lib,self.req)
        assets=self.jobs.listing(result["ids"][0])["request"]["strata_reference_assets"]
        self.assertEqual([x["name"] for x in assets[2:]],["上传人像1","上传人像2"])
        self.assertNotEqual(assets[2]["id"],assets[3]["id"])
        self.req["request_id"]="b"*32
        self.req["slots"]["portrait"]={"id":self.lib.random_pool("portrait")[0]}
        result=self.jobs.random_batch(self.lib,self.req)
        r=self.jobs.listing(result["ids"][0])["request"]
        self.assertEqual(len(r["strata_reference_assets"]),4)
        self.assertEqual(r["strata_reference_assets"][3]["id"],assets[3]["id"])
        self.assertIn("人像2参考：第4张参考图",r["prompt"])
    def test_empty_filtered_pool_never_falls_back(self):
        self.req["slots"]["pose"]={"filters":{"category":"nonexistent"}}
        with self.assertRaisesRegex(ValueError,"没有匹配素材"):
            self.jobs.random_batch(self.lib,self.req)
        self.assertEqual(self.jobs.activity()["running"],0)
        self.req["slots"]["pose"]={"filters":{"tags":["大衣"]}}
        with self.assertRaisesRegex(ValueError,"invalid random material filters"):
            self.jobs.random_batch(self.lib,self.req)
        self.assertEqual(self.jobs.activity()["running"],0)
    def test_five_order_filtered_blank_and_retry(self):
        portrait=self.lib.random_pool("portrait")[0]
        self.req.update(protocol=5,count=2,slots={"pose":{"empty":True},"portrait":{"id":portrait},
            "costume":{"filters":{"first":"大衣","tags":["包"]}},"portrait2":{"empty":True},"costume2":{"empty":True}})
        self.req["request"].update(strata_resolution_mode="first",strata_resolution_long_edge=1024)
        result=self.jobs.random_batch(self.lib,self.req)
        for ident in result["ids"]:
            r=self.jobs.listing(ident)["request"];a=r["strata_reference_assets"]
            self.assertEqual(len(a),5)
            self.assertEqual([i for i,x in enumerate(a) if x.get("material_placeholder")],[0,3,4])
            self.assertEqual(a[0]["id"],a[3]["id"]);self.assertEqual(a[3]["id"],a[4]["id"])
            for i in [0,3,4]:
                raw,mime=self.jobs.reference_bytes(a[i]["id"])
                self.assertEqual(mime,"image/png")
                with Image.open(io.BytesIO(raw)) as im:
                    self.assertEqual(im.size,(10,10));self.assertEqual(im.mode,"RGB")
                    self.assertEqual(im.getextrema(),((255,255),)*3)
                self.assertNotIn("material_prompt",a[i])
            self.assertEqual(a[2]["name"],"外套0")
            self.assertIn("图2人像1参考",r["prompt"])
            self.assertIn("图3衣服1参考",r["prompt"])
            self.assertNotIn("图1姿势参考",r["prompt"])
            self.assertNotIn("图4人像2参考",r["prompt"])
            self.assertEqual(r["size"],"1024x1024")
        self.assertEqual(self.jobs.random_batch(self.lib,self.req),result)
        self.jobs.pause_all();retried=self.jobs.retry_failed(result["ids"])
        self.assertEqual(retried["retried"],2)
        for row in self.jobs.listing(kind="generate",limit=20)["jobs"]:
            self.assertEqual([i for i,x in enumerate(row["request"]["strata_reference_assets"]) if x.get("material_placeholder")],[0,3,4])
    def test_five_all_blank_square_and_second_costume(self):
        self.req.update(protocol=5,count=1,slots={k:{"empty":True} for k in ("pose","portrait","costume","portrait2","costume2")})
        self.req["request"].update(strata_resolution_mode="first",strata_resolution_long_edge=1536)
        result=self.jobs.random_batch(self.lib,self.req)
        r=self.jobs.listing(result["ids"][0])["request"]
        self.assertEqual(r["size"],"1536x1536")
        self.assertEqual(r["prompt"],"example")
        self.assertEqual(len(r["strata_reference_assets"]),5)
        self.assertTrue(all(x.get("material_placeholder") for x in r["strata_reference_assets"]))
        self.req["request_id"]="c"*32
        self.req["slots"]["costume2"]={"filters":{"tags":["白色"]}}
        result=self.jobs.random_batch(self.lib,self.req)
        r=self.jobs.listing(result["ids"][0])["request"]
        self.assertEqual(r["strata_reference_assets"][4]["name"],"外套1")
        self.assertIn("图5衣服2参考",r["prompt"])
        self.assertEqual(r["size"],"1536x1024")
    def test_five_dual_upload_order_and_payload(self):
        def upload(color):
            return {"data_url":"data:image/png;base64,"+base64.b64encode(png(80,100,color)).decode()}
        self.req.update(protocol=5,count=1,slots={"pose":{"empty":True},"portrait":upload((1,2,3)),
          "costume":{"empty":True},"portrait2":upload((3,2,1)),"costume2":{"empty":True}})
        self.req["request"].update(strata_resolution_mode="first",strata_resolution_long_edge=1024,strata_auto_retry=0)
        result=self.jobs.random_batch(self.lib,self.req);ident=result["ids"][0]
        r=self.jobs.listing(ident)["request"];a=r["strata_reference_assets"]
        self.assertEqual([x["name"] for x in a],["空白占位图","上传人像1","空白占位图","上传人像2","空白占位图"])
        self.assertNotEqual(a[1]["id"],a[3]["id"])
        self.assertEqual(r["size"],"832x1024")
        captured=[]
        def provider(store,payload,**kwargs):
            captured.extend(payload["strata_reference_images"])
            raise ValueError("synthetic offline stop")
        self.jobs._provider=provider
        self.jobs.execute_claimed(ident,r)
        self.assertEqual(len(captured),5)
        for i in [0,2,4]:
            self.assertTrue(captured[i].startswith("data:image/png;base64,"))
            with Image.open(io.BytesIO(base64.b64decode(captured[i].split(",",1)[1]))) as im:
                self.assertEqual(im.size,(10,10));self.assertEqual(im.getextrema(),((255,255),)*3)
        self.assertTrue(captured[1].startswith("data:image/jpeg;base64,"))
        self.assertTrue(captured[3].startswith("data:image/png;base64,"))
    def test_invalid_slot_or_capacity_no_partial_commit(self):
        self.req["slots"]["pose"]={"id":self.lib.random_pool("costume")[0]}
        with self.assertRaisesRegex(ValueError,"category"):
            self.jobs.random_batch(self.lib,self.req)
        self.assertEqual(self.jobs.activity()["running"],0)
        self.req["slots"]["pose"]=None
        with patch("backend.gateway.image_jobs.MAX_BATCH_PENDING",7):
            with self.assertRaisesRegex(ValueError,"between"):
                self.jobs.random_batch(self.lib,self.req)
        self.assertEqual(self.jobs.activity()["running"],0)
    def test_empty_pool_or_single_reference_model(self):
        with patch.object(self.lib,"random_pool",return_value=[]):
            with self.assertRaisesRegex(ValueError,"pose"):
                self.jobs.random_batch(self.lib,self.req)
        image_providers.save_service(self.jobs,{**self.service,"reference_mode":"single","api_key":""})
        with self.assertRaisesRegex(ValueError,"three reference"):
            self.jobs.random_batch(self.lib,self.req)
        self.assertEqual(self.jobs.activity()["running"],0)
