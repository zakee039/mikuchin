"""Native image jobs: no network or paid generation is ever performed."""
import base64
import io
import sqlite3
import tempfile
import threading
import time
import unittest
import json
from unittest import mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from PIL import Image

from backend.gateway.image_jobs import ImageJobStore
from backend.gateway import image_providers
from backend.gateway import gallery


def image_bytes():
    out = io.BytesIO()
    Image.new("RGB", (20, 12), "white").save(out, "PNG")
    return out.getvalue()


class ImageTaskTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.jobs = ImageJobStore(self.root, embedded_worker=True)
        self.service = image_providers.save_service(self.jobs, {
            "name": "Offline test profile", "base_url": "http://127.0.0.1:19999/v1",
            "model": "fake-image", "api_key": "LOCAL_TEST_SECRET", "sizes": "standard",
            "reference_mode": "multi",
        })
        self.profile = self.service["id"]
        self.request = {"prompt": "Draw a square", "size": "1536x1536",
                        "strata_image_profile": self.profile, "strata_upscale": "off",
                        "strata_reference_assets": []}
        self.calls = []

        def fake_provider(svc, request, *, on_status, diagnostic_id, **_kwargs):
            self.calls.append((diagnostic_id, request))
            on_status("测试生成中")
            folder = self.root / "generated-images"
            folder.mkdir(exist_ok=True)
            name = "a" * 32 + ".png"
            (folder / name).write_bytes(image_bytes())
            return {"model": "fake-image", "size": request["size"],
                    "strata": {"image_file": name, "seconds": .01}}
        self.jobs._provider = fake_provider

    def tearDown(self):
        self.jobs.queue.join()
        self.temp.cleanup()

    def test_first_image_center_crop_preserves_original_and_material_binding(self):
        out=io.BytesIO()
        im=Image.new("RGB",(300,200),"blue")
        im.paste("red",(0,0,10,200))
        im.paste("green",(290,0,300,200))
        im.save(out,"PNG")
        raw=out.getvalue()
        source={**self.request,"size":"1024x672","strata_resolution_mode":"first","strata_resolution_long_edge":1024,
                "strata_reference_assets":[{"name":"pose.png","material_prompt":"pose: sitting",
                "data_url":"data:image/png;base64,"+base64.b64encode(raw).decode()}]}
        draft=self.jobs.submit({"action":"draft","request":source})
        saved=draft["request"]["strata_reference_assets"][0]
        self.assertEqual(saved["material_prompt"],"pose: sitting")
        self.assertEqual(self.jobs.reference_bytes(saved["id"])[0],raw)
        self.jobs.submit({"action":"activate","id":draft["id"]})
        self.jobs.queue.join()
        self.assertEqual(self.jobs.listing(draft["id"])["state"],"success")
        sent=self.calls[-1][1]["strata_reference_images"][0]
        with Image.open(io.BytesIO(base64.b64decode(sent.split(",",1)[1]))) as cropped:
            self.assertEqual(cropped.size,(1024,672))
            self.assertGreater(cropped.getpixel((512,336))[2],200)
        self.assertEqual(self.jobs.reference_bytes(saved["id"])[0],raw)

    def test_deleted_image_remains_successful_history(self):
        created=self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        job=self.jobs.listing(created["id"])
        ids=job["result"]["image_ids"]
        self.assertEqual(job["available_image_ids"],ids)
        gallery.delete_many(self.jobs,ids)
        job=self.jobs.listing(created["id"])
        self.assertEqual(job["state"],"success")
        self.assertEqual(job["result"]["image_ids"],ids)
        self.assertEqual(job["available_image_ids"],[])
        self.assertEqual(job["missing_image_ids"],ids)
        self.assertEqual(self.jobs.listing(kind="generate")["jobs"][0]["missing_image_ids"],ids)

    def test_gallery_provenance_survives_hide_and_variant_deletion(self):
        created=self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        job=self.jobs.listing(created["id"])
        image_id=job["result"]["image_ids"][0]
        self.assertEqual(self.jobs.for_image(image_id)["job"]["id"],created["id"])
        out=io.BytesIO()
        Image.new("RGB",(80,48),"white").save(out,format="PNG")
        cover=gallery.attach_upscaled(self.jobs,image_id,out.getvalue())
        self.assertEqual(self.jobs.for_image(cover)["job"]["id"],created["id"])
        self.assertEqual(self.jobs.delete(created["id"])["purged"],0)
        self.assertEqual(self.jobs.listing(kind="generate")["jobs"],[])
        self.assertTrue(self.jobs.for_image(cover)["job"]["hidden"])
        self.assertEqual(self.jobs.gallery_delete(ident=cover,variant="original")["purged_jobs"],0)
        self.assertEqual(self.jobs.for_image(cover)["job"]["request"],job["request"])
        self.assertEqual(self.jobs.gallery_delete([cover])["purged_jobs"],1)
        self.assertEqual(self.jobs.listing(created["id"])["state"],"unknown")
        with self.jobs._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM job_images").fetchone()[0],0)
            self.assertEqual(db.execute("SELECT count(*) FROM job_events").fetchone()[0],0)

    def test_gallery_delete_first_and_list_cap_does_not_evict(self):
        created=self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        ident=created["id"]
        job=self.jobs.listing(ident)
        image_id=job["result"]["image_ids"][0]
        with self.jobs._db() as db:
            for _ in range(1001):
                self.jobs._insert(db,job["request"],"draft")
        self.assertEqual(len(self.jobs.listing(kind="generate",limit=1000)["jobs"]),1000)
        self.assertEqual(self.jobs.for_image(image_id)["job"]["id"],ident)
        with self.jobs._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM jobs").fetchone()[0],1002)
        self.assertEqual(self.jobs.gallery_delete([image_id])["purged_jobs"],0)
        self.assertEqual(self.jobs.listing(ident)["state"],"success")
        self.assertEqual(self.jobs.delete(ident)["purged"],1)
        self.assertEqual(self.jobs.listing(ident)["state"],"unknown")

    def test_clear_completed_retains_images_and_retry_hidden_source(self):
        created=self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        ident=created["id"]
        image_id=self.jobs.listing(ident)["result"]["image_ids"][0]
        self.assertEqual(self.jobs.delete(clear=True)["purged"],0)
        hidden=self.jobs.for_image(image_id)["job"]
        self.assertTrue(hidden["hidden"])
        copy=self.jobs.submit({"action":"draft","copy_id":ident})
        self.assertEqual(copy["request"],hidden["request"])
        newer=self.jobs.submit({"action":"retry","id":ident})
        self.jobs.queue.join()
        self.assertNotEqual(newer["id"],ident)
        self.assertTrue(self.jobs.listing(ident)["hidden"])

    def test_failed_edit_and_retry_replace_only_after_success(self):
        provider=self.jobs._provider
        self.jobs._provider=mock.Mock(side_effect=image_providers.ImageProviderError("offline"))
        failed=self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        ident=failed["id"]
        self.assertEqual(self.jobs.listing(ident)["state"],"failed")
        with mock.patch.object(self.jobs,"_insert",side_effect=ValueError("insert failed")):
            with self.assertRaisesRegex(ValueError,"insert failed"):
                self.jobs.submit({"action":"draft","copy_id":ident})
        self.assertEqual(self.jobs.listing(ident)["state"],"failed")
        calls=self.jobs._provider.call_count
        draft=self.jobs.submit({"action":"draft","copy_id":ident})
        self.assertNotEqual(draft["id"],ident)
        self.assertEqual(draft["deleted_original_id"],ident)
        self.assertEqual(draft["state"],"draft")
        self.assertEqual(self.jobs.listing(ident)["state"],"unknown")
        self.assertEqual(draft["request"],self.jobs.listing(draft["id"])["request"])
        self.assertEqual(self.jobs._provider.call_count,calls)
        failed2=self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        self.jobs._provider=provider
        newer=self.jobs.submit({"action":"retry","id":failed2["id"]})
        self.jobs.queue.join()
        self.assertEqual(newer["deleted_original_id"],failed2["id"])
        self.assertEqual(self.jobs.listing(failed2["id"])["state"],"unknown")
        self.assertEqual(self.jobs.listing(newer["id"])["state"],"success")
        copy=self.jobs.submit({"action":"draft","copy_id":newer["id"]})
        self.assertNotIn("deleted_original_id",copy)
        self.assertEqual(self.jobs.listing(newer["id"])["state"],"success")

    def test_failed_edit_retains_surviving_gallery_provenance(self):
        created=self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        ident=created["id"]
        image=self.jobs.listing(ident)["result"]["image_ids"][0]
        with self.jobs._db() as db:
            db.execute("UPDATE jobs SET state='failed' WHERE id=?",(ident,))
        copy=self.jobs.submit({"action":"draft","copy_id":ident})
        self.assertEqual(copy["deleted_original_id"],ident)
        self.assertTrue(self.jobs.for_image(image)["job"]["hidden"])
        self.assertNotIn(ident,[j["id"] for j in self.jobs.listing()["jobs"]])
        self.assertEqual(self.jobs.gallery_delete([image])["purged_jobs"],1)

    def test_auto_retry_success_and_timeout_opt_in(self):
        for exc, timeout, retries, expected_calls, expected_state in [
            (image_providers.RetryableImageProviderError("429"), False, 3, 2, "success"),
            (image_providers.ImageProviderTimeout("timeout"), False, 3, 1, "failed"),
            (image_providers.ImageProviderTimeout("timeout"), True, 3, 2, "success"),
            (image_providers.ImageProviderError("uncertain connection"), True, 3, 1, "failed"),
            (image_providers.RetryableImageProviderError("429"), False, 0, 1, "failed"),
        ]:
            with self.subTest(exc=type(exc).__name__, timeout=timeout, retries=retries):
                self.calls.clear()
                original = self.jobs._provider
                fn = mock.Mock(side_effect=[exc, original(self.jobs, self.request,
                    on_status=lambda _: None, diagnostic_id="offline")])
                self.jobs._provider = fn
                try:
                    with mock.patch("backend.gateway.image_jobs.time.sleep"):
                        created = self.jobs.submit({"request": dict(self.request,
                            strata_auto_retry=retries, strata_retry_timeout=timeout)})
                        self.jobs.queue.join()
                    done = self.jobs.listing(created["id"])
                    self.assertEqual(done["state"], expected_state)
                    self.assertEqual(fn.call_count, expected_calls)
                    self.assertEqual(done["result"].get("retry_count", 0), expected_calls-1)
                finally:
                    self.jobs._provider = original

    def test_stop_queued_and_active_prevents_retry(self):
        store=ImageJobStore(self.root)
        with mock.patch.object(store,"worker_healthy",return_value=True):
            queued=store.submit({"request":self.request})
            store.stop(queued["id"])
            self.assertIsNone(store.take_pending())
            self.assertEqual(store.listing(queued["id"])["phase"],"已停止")
            started=store.submit({"request":dict(self.request,strata_auto_retry=3)})
        def provider(*args,**kwargs):
            store.stop(started["id"])
            raise image_providers.RetryableImageProviderError("429")
        store._provider=mock.Mock(side_effect=provider)
        store.execute_claimed(*store.take_pending())
        self.assertEqual(store._provider.call_count,1)
        finished=store.listing(started["id"])
        self.assertEqual(finished["state"],"failed")
        self.assertEqual(finished["phase"],"已停止")
        self.assertTrue(any(e["message"]=="已停止" for e in finished["events"]))

    def test_gallery_organization_survives_4x_promotion_and_tag_delete(self):
        created=self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        ident=self.jobs.listing(created["id"])["result"]["image_ids"][0]
        a=gallery.organize(self.jobs,{"action":"tag_create","name":"test-tag-a"})["tag_id"]
        b=gallery.organize(self.jobs,{"action":"tag_create","name":"test-tag-b"})["tag_id"]
        gallery.organize(self.jobs,{"action":"tags_set","id":ident,"tag_ids":[a]})
        gallery.organize(self.jobs,{"action":"tags_add","ids":[ident],"tag_ids":[b]})
        gallery.organize(self.jobs,{"action":"favorite","id":ident,"favorite":True})
        gallery.organize(self.jobs,{"action":"tag_rename","tag_id":a,"name":"renamed"})
        self.assertEqual(gallery.listing(self.jobs,category=a)["total"],1)
        self.assertEqual(gallery.listing(self.jobs,category="favorites")["total"],1)
        out=io.BytesIO()
        Image.new("RGB",(80,48),"white").save(out,"PNG")
        cover=gallery.attach_upscaled(self.jobs,ident,out.getvalue())
        self.assertEqual(set(gallery.detail(self.jobs,cover)["tags"]),{a,b})
        self.assertTrue(gallery.detail(self.jobs,ident)["favorite"])
        gallery.delete_variant(self.jobs,cover,"upscaled")
        gallery.organize(self.jobs,{"action":"tag_delete","tag_id":a})
        remaining=gallery.detail(self.jobs,ident)
        self.assertEqual(remaining["tags"],[b])
        self.assertTrue(remaining["favorite"])
        self.assertEqual(gallery.listing(self.jobs)["total"],1)
        self.assertTrue((self.root/"generated-images"/(ident+".png")).exists())

    def test_job_listing_1000_and_active_priority(self):
        with self.jobs._db() as db:
            active=self.jobs._insert(db,self.request,"running")
            for i in range(1002):
                row=self.jobs._insert(db,self.request,"failed")
        result=self.jobs.listing(kind="generate",limit=1000)["jobs"]
        self.assertEqual(len(result),1000)
        self.assertIn(active["id"],[x["id"] for x in result])

    def test_material_type_persists_and_old_prompt_migrates(self):
        import base64,io
        from PIL import Image
        out=io.BytesIO()
        Image.new("RGB",(32,32),"blue").save(out,"PNG")
        data="data:image/png;base64,"+base64.b64encode(out.getvalue()).decode("ascii")
        assets=[{"name":"new","material_type":"portrait","data_url":data},
                {"name":"old","material_prompt":"姿势参考：站姿","data_url":data},
                {"name":"manual","data_url":data}]
        job=self.jobs.submit({"action":"draft","request":dict(self.request,strata_reference_assets=assets)})
        saved=self.jobs.listing(job["id"])["request"]["strata_reference_assets"]
        self.assertEqual(saved[0]["material_type"],"portrait")
        self.assertEqual(saved[1]["material_type"],"pose")
        self.assertNotIn("material_type",saved[2])
        self.assertEqual(len(saved),3)
        with self.assertRaisesRegex(ValueError,"material type"):
            self.jobs.submit({"action":"draft","request":dict(self.request,strata_reference_assets=[{**assets[0],"material_type":"other"}])})

    def test_billing_policy_default_preserve_and_validate(self):
        self.assertEqual(self.service["billing_mode"],"paid")
        payload={**self.service,"api_key":"","billing_mode":"free"}
        saved=image_providers.save_service(self.jobs,payload)
        self.assertEqual(saved["billing_mode"],"free")
        self.assertNotIn("api_key",saved)
        self.assertEqual(image_providers.get(self.jobs,self.profile)["billing_mode"],"free")
        payload.pop("billing_mode")
        self.assertEqual(image_providers.save_service(self.jobs,payload)["billing_mode"],"free")
        with self.assertRaisesRegex(ValueError,"billing_mode"):
            image_providers.save_service(self.jobs,{**payload,"billing_mode":"unknown"})
        with image_providers._LOCK:
            raw=image_providers._read(self.jobs)
            raw[0].pop("billing_mode")
            image_providers._write(self.jobs,raw)
        self.assertEqual(image_providers.list_services(self.jobs)[0]["billing_mode"],"paid")

    def test_free_provider_retries_all_request_errors_with_budget(self):
        image_providers.save_service(self.jobs,{**self.service,"api_key":"","billing_mode":"free"})
        for error in (image_providers.ImageProviderError("uncertain async submission"),
                      image_providers.ImageProviderTimeout("timeout"),
                      image_providers.ImageServiceError("bad request"),
                      ValueError("invalid provider response"),OSError("network failure")):
            with self.subTest(error=type(error).__name__):
                fn=mock.Mock(side_effect=error)
                self.jobs._provider=fn
                with mock.patch("backend.gateway.image_jobs.time.sleep"):
                    created=self.jobs.submit({"request":dict(self.request,strata_auto_retry=3,
                                                            strata_retry_timeout=False)})
                    self.jobs.queue.join()
                self.assertEqual(fn.call_count,4)
                job=self.jobs.listing(created["id"])
                self.assertEqual(job["state"],"failed")
                self.assertEqual(job["result"]["retry_count"],3)
        fn=mock.Mock(side_effect=image_providers.ImageProviderError("uncertain"))
        self.jobs._provider=fn
        self.jobs.submit({"request":dict(self.request,strata_auto_retry=0)})
        self.jobs.queue.join()
        self.assertEqual(fn.call_count,1)

    def test_free_provider_user_stop_does_not_retry(self):
        image_providers.save_service(self.jobs,{**self.service,"api_key":"","billing_mode":"free"})
        store=ImageJobStore(self.root)
        with mock.patch.object(store,"worker_healthy",return_value=True):
            job=store.submit({"request":dict(self.request,strata_auto_retry=3)})
        def failed(*args,**kwargs):
            store.stop(job["id"])
            raise image_providers.ImageProviderError("uncertain")
        store._provider=mock.Mock(side_effect=failed)
        store.execute_claimed(*store.take_pending())
        self.assertEqual(store._provider.call_count,1)
        self.assertEqual(store.listing(job["id"])["phase"],"已停止")

    def test_auto_retry_limit(self):
        fn = mock.Mock(side_effect=image_providers.RetryableImageProviderError("429"))
        self.jobs._provider = fn
        with mock.patch("backend.gateway.image_jobs.time.sleep"):
            created = self.jobs.submit({"request": dict(self.request, strata_auto_retry=3)})
            self.jobs.queue.join()
        done = self.jobs.listing(created["id"])
        self.assertEqual(fn.call_count, 4)
        self.assertEqual(done["state"], "failed")
        self.assertEqual(done["result"]["retry_count"], 3)

    def test_queue_and_worker_claim_do_not_start_execution_clock(self):
        # The browser may submit before an older paid job releases a slot.
        # Neither HTTP submission nor the Worker claiming it counts as model time.
        store=ImageJobStore(self.root)
        with mock.patch.object(store,"worker_healthy",return_value=True):
            created=store.submit({"request":self.request,
                "client_started_at":time.time()-180})
        self.assertIsNone(created["started_at"])
        self.assertIsNone(created["elapsed_s"])
        claimed=store.take_pending()
        self.assertEqual(claimed[0],created["id"])
        self.assertIsNone(store.listing(created["id"])["started_at"])
        store._provider=self.jobs._provider
        store.execute_claimed(*claimed)
        finished=store.listing(created["id"])
        self.assertEqual(finished["state"],"success")
        events = ImageJobStore(self.root).listing(created["id"])["events"]
        self.assertEqual([e["message"] for e in events], ["排队等待执行", "准备请求提供商",
            "调用图像 API", "测试生成中", "正在登记画廊图片", "生成完成"])
        self.assertNotIn("events", store.listing()["jobs"][0])
        self.assertEqual(store.listing(created["id"], session_id="0"*32)["state"], "unknown")
        store.delete(created["id"])
        with store._db() as db:
            self.assertGreater(db.execute("SELECT count(*) FROM job_events").fetchone()[0], 0)
        store.gallery_delete(finished["result"]["image_ids"])
        with store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM job_events").fetchone()[0], 0)
        self.assertIsNotNone(finished["started_at"])
        self.assertLess(time.time()-finished["started_at"],5)
        self.assertLess(finished["elapsed_s"],5)
        self.assertEqual(len(self.calls),1)

    def test_gallery_manual_upscale_is_single_offline_job_and_keeps_original(self):
        created=self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        self.assertEqual(self.jobs.listing(created["id"])["state"],"success")
        def fake_upscale(_store,raw,*,on_status=None):
            if on_status: on_status("Real-ESRGAN 4x upscale")
            image=Image.open(io.BytesIO(raw))
            out=io.BytesIO()
            image.resize((image.width*4,image.height*4)).save(out,"PNG")
            return out.getvalue()
        with (mock.patch("backend.gateway.image_jobs.local_images.upscaler_ready",return_value=True),
              mock.patch("backend.gateway.image_jobs.local_images._settings",
                         return_value={"upscaler":{"max_output_side":3072}}),
              mock.patch("backend.gateway.image_jobs.local_images.upscale",
                         side_effect=fake_upscale) as upscale):
            submitted=self.jobs.submit_upscale("a"*32)
            self.jobs.queue.join()
            repeated=self.jobs.submit_upscale("a"*32)
            self.assertTrue(repeated["already_submitted"])
            self.assertEqual(repeated["id"],submitted["id"])
            upscale.assert_called_once()
        record=self.jobs.listing(submitted["id"])
        self.assertEqual(record["kind"],"upscale")
        self.assertEqual(record["state"],"success")
        self.assertIsNotNone(record["started_at"])
        self.assertEqual(record["source_id"],"a"*32)
        self.assertEqual(self.jobs.listing(kind="upscale")["jobs"][0]["id"],submitted["id"])
        self.assertEqual(len(self.calls),1,"4x must not call the image provider again")
        group=gallery.detail(self.jobs,"a"*32)
        self.assertEqual(group["variants"]["original"],"a"*32)
        self.assertEqual(group["variant_count"],2)
        self.assertEqual(group["width"],80)
        self.assertEqual(group["height"],48)

    def test_gallery_manual_upscale_requires_config_and_size_limit(self):
        self.jobs.submit({"request":self.request})
        self.jobs.queue.join()
        with self.assertRaises(ValueError):
            self.jobs.submit_upscale("../bad")
        with mock.patch("backend.gateway.image_jobs.local_images.upscaler_ready",return_value=False):
            with self.assertRaisesRegex(ValueError,"尚未配置"):
                self.jobs.submit_upscale("a"*32)
        with (mock.patch("backend.gateway.image_jobs.local_images.upscaler_ready",return_value=True),
              mock.patch("backend.gateway.image_jobs.local_images._settings",
                         return_value={"upscaler":{"max_output_side":40}})):
            with self.assertRaisesRegex(ValueError,"输出尺寸"):
                self.jobs.submit_upscale("a"*32)
        self.assertEqual(self.jobs.listing(kind="upscale")["jobs"],[])
        self.assertEqual(len(self.calls),1)

    def test_chat_image_idempotency_survives_restart_without_paid_replay(self):
        """A lost HTTP response cannot create a second chargeable request."""
        session="a"*32
        request_id="b"*32
        # Disable the embedded worker: this is a pure SQLite/protocol test.
        store=ImageJobStore(self.root)
        with mock.patch.object(store,"worker_healthy",return_value=True):
            first=store.chat_submit(session,request_id,self.request)
            retry=store.chat_submit(session,request_id,{**self.request,
                                                       "prompt":"DIFFERENT PROMPT"})
        self.assertFalse(first["already_submitted"])
        self.assertTrue(retry["already_submitted"])
        self.assertEqual(first["id"],retry["id"])
        self.assertEqual(retry["request"]["prompt"],self.request["prompt"])
        self.assertEqual(len(store.listing(session_id=session)["jobs"]),1)
        self.assertEqual(store.listing(session_id="c"*32)["jobs"],[])
        self.assertEqual(self.calls,[])
        reopened=ImageJobStore(self.root)
        reopened.fail_uncertain_on_worker_restart()
        again=reopened.chat_submit(session,request_id,self.request)
        self.assertTrue(again["already_submitted"])
        self.assertEqual(again["id"],first["id"])
        self.assertEqual(again["state"],"failed")
        self.assertEqual(self.calls,[])

    def test_chat_image_success_is_indexed_as_chat_and_linked_to_session(self):
        session="1"*32
        submitted=self.jobs.chat_submit(session,"2"*32,self.request)
        self.jobs.queue.join()
        job=self.jobs.listing(submitted["id"],session_id=session)
        self.assertEqual(job["state"],"success")
        self.assertEqual(len(self.calls),1)
        images=gallery.listing(self.jobs,source="chat")
        entries=images["items"]
        record=next(x for x in entries if x["id"]=="a"*32)
        self.assertEqual(record["source"],"chat")
        self.assertEqual(record["session_id"],session)
        self.assertEqual(self.jobs.listing(session_id="3"*32)["jobs"],[])

    def test_chat_edit_uses_only_last_successful_same_session_image(self):
        first=self.jobs.chat_submit("1"*32,"2"*32,self.request)
        self.jobs.queue.join()
        with self.assertRaisesRegex(ValueError,"尚无可编辑"):
            self.jobs.chat_submit("3"*32,"4"*32,{**self.request,"prompt":"Edit eyes"},
                                  edit_previous=True)
        edited=self.jobs.chat_submit("1"*32,"5"*32,{**self.request,"prompt":"Edit eyes"},
                                    edit_previous=True)
        self.assertEqual(edited["source_id"],first["id"])
        self.assertEqual(len(edited["request"]["strata_reference_assets"]),1)
        image_id=edited["request"]["strata_reference_assets"][0]["id"]
        self.assertEqual(self.jobs.reference_bytes(image_id)[0],image_bytes())
        self.jobs.queue.join()
        self.assertEqual(self.jobs.listing(edited["id"])["state"],"success")
        self.assertTrue(self.jobs.listing(edited["id"])["result"]["edited_previous"])
        again=self.jobs.chat_submit("1"*32,"5"*32,self.request,edit_previous=False)
        self.assertTrue(again["already_submitted"])
        self.assertEqual(again["id"],edited["id"])
        # A chat edit can merge the server-owned previous picture with an
        # explicitly attached user reference when the provider supports it.
        merged=self.jobs.chat_submit("1"*32,"6"*32,{
            **self.request,"strata_reference_assets":[{"id":image_id}]},
            edit_previous=True)
        self.assertEqual(merged["source_id"],edited["id"])
        self.assertEqual(len(merged["request"]["strata_reference_assets"]),2)
        with self.assertRaisesRegex(ValueError,"boolean"):
            self.jobs.chat_submit("1"*32,"7"*32,self.request,edit_previous="true")

    def test_chat_edit_deleted_previous_image_fails_without_submitting(self):
        first=self.jobs.chat_submit("1"*32,"2"*32,self.request)
        self.jobs.queue.join()
        (self.root/"generated-images"/("a"*32+".png")).unlink()
        with self.assertRaisesRegex(ValueError,"已删除或不可读取"):
            self.jobs.chat_submit("1"*32,"3"*32,{**self.request,"prompt":"edit"},
                                  edit_previous=True)
        self.assertEqual(len(self.jobs.listing(session_id="1"*32)["jobs"]),1)
        self.assertEqual(len(self.calls),1)

    def test_chat_cancel_only_before_worker_claim_and_no_resubmit(self):
        store=ImageJobStore(self.root)
        with mock.patch.object(store,"worker_healthy",return_value=True):
            first=store.chat_submit("a"*32,"d"*32,self.request)
        canceled=store.chat_cancel("a"*32,"d"*32)
        self.assertEqual(canceled["state"],"failed")
        self.assertIn("取消",canceled["phase"])
        with self.assertRaises(ValueError):
            store.chat_cancel("a"*32,"d"*32)
        again=store.chat_submit("a"*32,"d"*32,self.request)
        self.assertTrue(again["already_submitted"])
        self.assertEqual(again["id"],first["id"])
        self.assertEqual(again["state"],"failed")
        with mock.patch.object(store,"worker_healthy",return_value=True):
            second=store.chat_submit("a"*32,"e"*32,self.request)
        with store._db() as db:
            db.execute("UPDATE jobs SET phase='准备请求提供商' WHERE id=?",
                       (second["id"],))
        with self.assertRaisesRegex(ValueError,"无法撤回"):
            store.chat_cancel("a"*32,"e"*32)
        with self.assertRaises(ValueError):
            store.chat_submit("../invalid", "f"*32, self.request)
        self.assertEqual(self.calls,[])

    def test_draft_never_calls_a_paid_provider(self):
        draft = self.jobs.submit({"action": "draft", "request": self.request})
        self.assertEqual(draft["state"], "draft")
        self.assertEqual(self.calls, [])
        saved = self.jobs.submit({"action": "save_draft", "id": draft["id"],
                                  "request": {**self.request,"prompt":"Updated offline"}})
        self.assertEqual(saved["id"], draft["id"])
        self.assertEqual(saved["request"]["prompt"], "Updated offline")
        self.assertEqual(self.calls, [])
        copy = self.jobs.submit({"action": "draft", "copy_id": draft["id"]})
        self.assertNotEqual(copy["id"], draft["id"])
        self.assertEqual(self.calls, [])
        self.assertEqual(len(self.jobs.listing()["jobs"]), 2)

    def test_activation_runs_only_once_and_keeps_success_record(self):
        draft = self.jobs.submit({"action":"draft","request":self.request})
        active = self.jobs.submit({"action":"activate","id":draft["id"]})
        self.assertEqual(active["id"],draft["id"])
        with self.assertRaises(ValueError):
            self.jobs.submit({"action":"activate","id":draft["id"]})
        self.jobs.queue.join()
        done=self.jobs.listing(draft["id"])
        self.assertEqual(done["state"],"success")
        self.assertEqual(done["result"]["image_ids"],["a"*32])
        self.assertEqual(len(self.calls),1)
        newer=self.jobs.submit({"action":"retry","id":draft["id"]})
        self.jobs.queue.join()
        self.assertEqual(self.jobs.listing(draft["id"])["state"],"success")
        self.assertNotIn("deleted_original_id",newer)
        self.assertEqual(self.jobs.listing(newer["id"])["state"],"success")

    def test_failed_retry_atomically_replaces_old_record_and_preserves_reference(self):
        raw=image_bytes()
        self.jobs._provider = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("fake failure"))
        source={**self.request,"strata_reference_assets":[{
            "name":"example.png","data_url":"data:image/png;base64,"+base64.b64encode(raw).decode()}]}
        draft=self.jobs.submit({"action":"draft","request":source})
        ident=draft["request"]["strata_reference_assets"][0]["id"]
        self.assertEqual(self.jobs.reference_bytes(ident)[0],raw)
        self.jobs.submit({"action":"activate","id":draft["id"]})
        self.jobs.queue.join()
        self.assertEqual(self.jobs.listing(draft["id"])["state"],"failed")
        # A bad provider configuration must not destroy the failed source.
        with self.assertRaises(ValueError):
            self.jobs._prepare({**self.request,"steps":-1})
        self.assertEqual(self.jobs.listing(draft["id"])["state"],"failed")

        def accept(svc,request,**_kwargs):
            self.assertEqual(len(request["strata_reference_images"]),1)
            self.assertTrue(request["strata_reference_images"][0].startswith("data:image/png;base64,"))
            folder=self.root/"generated-images"
            folder.mkdir(exist_ok=True)
            (folder/("b"*32+".png")).write_bytes(raw)
            return {"strata":{"image_file":"b"*32+".png"},"size":"1536x1536"}
        self.jobs._provider=accept
        updated=self.jobs.submit({"action":"retry","id":draft["id"]})
        self.assertEqual(updated["deleted_original_id"],draft["id"])
        self.assertEqual(self.jobs.listing(draft["id"])["state"],"unknown")
        self.assertEqual(self.jobs.reference_bytes(ident)[0],raw)
        self.jobs.queue.join()
        self.assertEqual(self.jobs.listing(updated["id"])["state"],"success")

    def test_restart_marks_uncertain_running_job_failed_without_replaying(self):
        draft=self.jobs.submit({"action":"draft","request":self.request})
        with self.jobs._db() as db:
            db.execute("UPDATE jobs SET state='running' WHERE id=?",(draft["id"],))
        reopened=ImageJobStore(self.root)
        reopened.fail_uncertain_on_worker_restart()
        self.assertEqual(reopened.listing(draft["id"])["state"],"failed")
        self.assertIn("可能已经计费",reopened.listing(draft["id"])["error"])
        self.assertEqual(self.calls,[])
        self.assertIsNone(reopened.queue)

    def test_gallery_index_error_does_not_mislabel_a_paid_success_as_failed(self):
        with mock.patch.object(gallery,"register",side_effect=OSError("gallery unavailable")):
            task=self.jobs.submit({"request":self.request})
            self.jobs.queue.join()
        record=self.jobs.listing(task["id"])
        self.assertEqual(record["state"],"success")
        self.assertIn("gallery_warning",record["result"])
        self.assertEqual(record["result"]["gallery_error_type"],"OSError")
        self.assertTrue((self.root/"generated-images"/("a"*32+".png")).is_file())

    def test_validation_and_credential_privacy(self):
        self.assertNotIn("LOCAL_TEST_SECRET",str(image_providers.list_services(self.jobs)))
        self.assertTrue(self.service["has_key"])
        for change in ({"size":"1536x1536","strata_image_profile":"unknown"},
                       {"size":"1232x1024"}, {"strata_upscale":"4x"},
                       {"seed":True}, {"strata_reference_assets":[{"id":"bad"}]}):
            with self.subTest(change=change),self.assertRaises(ValueError):
                self.jobs.submit({"action":"draft","request":{**self.request,**change}}) if \
                    change.keys() & {"strata_upscale","seed","strata_reference_assets"} else \
                    self.jobs.submit({"request":{**self.request,**change}})
        self.assertEqual(self.calls,[])

    def test_real_http_adapter_against_local_fake_provider_and_gallery(self):
        """Exercises actual HTTP and PNG parsing; never contacts a public provider."""
        png=image_bytes()
        received=[]
        class FakeImageAPI(BaseHTTPRequestHandler):
            def log_message(self,*_args): pass
            def do_POST(self):
                size=int(self.headers["Content-Length"])
                received.append((self.path,self.headers.get("Authorization"),
                                 json.loads(self.rfile.read(size))))
                body=json.dumps({"data":[{"b64_json":base64.b64encode(png).decode()}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type","application/json")
                self.send_header("Content-Length",str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        server=ThreadingHTTPServer(("127.0.0.1",0),FakeImageAPI)
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            live=image_providers.save_service(self.jobs, {
                "name":"Private fake local image API","model":"fake-image",
                "base_url":f"http://127.0.0.1:{server.server_address[1]}/v1",
                "api_key":"OFFLINE_ONLY_KEY","sizes":"standard"})
            self.jobs._provider=image_providers.generate
            created=self.jobs.submit({"request":{**self.request,
                                  "strata_image_profile":live["id"]}})
            self.jobs.queue.join()
            completed=self.jobs.listing(created["id"])
            self.assertEqual(completed["state"],"success",completed["error"])
            self.assertEqual(len(received),1)
            endpoint,authorization,request=received[0]
            self.assertEqual(endpoint,"/v1/images/generations")
            self.assertEqual(authorization,"Bearer OFFLINE_ONLY_KEY")
            self.assertEqual(request["size"],"1536x1536")
            image_id=completed["result"]["image_ids"][0]
            indexed=gallery.detail(self.jobs,image_id)
            self.assertEqual(indexed["provider"],"api")
            self.assertEqual((indexed["width"],indexed["height"]),(20,12))
            self.assertTrue(gallery.thumbnail(self.jobs,image_id).startswith(b"\xff\xd8"))
            self.assertEqual(gallery.listing(self.jobs)["total"],1)
            gallery.set_nsfw(self.jobs,image_id,True)
            self.assertTrue(gallery.detail(self.jobs,image_id)["nsfw"])
            self.assertEqual(self.jobs.delete(created["id"])["deleted"],1)
            self.assertEqual(gallery.listing(self.jobs)["total"],1,
                             "deleting job metadata must not delete generated artwork")
            gallery.delete_many(self.jobs,[image_id])
            self.assertEqual(gallery.listing(self.jobs)["total"],0)
            self.assertFalse((self.root/"generated-images"/(image_id+".png")).exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
