"""Offline queue-control regressions: never call a paid provider."""
import json
import tempfile
import unittest
from unittest.mock import patch
from backend.gateway import image_providers
from backend.gateway.image_jobs import ImageJobStore, MAX_PENDING


class ImageQueueControlsTest(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.jobs=ImageJobStore(tmp.name)
        profile=image_providers.save_service(self.jobs, {
            "name":"offline queue","base_url":"http://127.0.0.1:19999/v1",
            "model":"fake-image","api_key":"LOCAL_TEST_SECRET",
            "sizes":"standard","reference_mode":"multi"})
        self.req={"prompt":"test","size":"1024x1024","strata_image_profile":profile["id"],
                  "strata_upscale":"off"}
        self.ready=patch.object(self.jobs,"worker_healthy",return_value=True)
        self.ready.start()
        self.addCleanup(self.ready.stop)
        self.jobs._provider=lambda *a,**kw: self.fail("unexpected provider execution")

    def seed(self,state,n=1):
        with self.jobs._db() as db:
            return [self.jobs._insert(db,self.req,state)["id"] for _ in range(n)]

    def test_retry_above_legacy_80(self):
        self.seed("running",88)
        failed=self.seed("failed")[0]
        created=self.jobs.submit({"action":"retry","id":failed})
        self.assertEqual(created["deleted_original_id"],failed)
        self.assertEqual(self.jobs.activity()["running"],89)
        self.assertEqual(MAX_PENDING,1000)

    def test_pause_queue_protects_claimed_and_draft(self):
        active=self.seed("running")[0]
        self.assertEqual(self.jobs.take_pending()[0],active)
        pending=self.seed("running",5)
        draft=self.seed("draft")[0]
        self.seed("success")
        self.assertEqual(self.jobs.submit({"action":"pause_all"}),{"paused":5,"active":1})
        self.assertIsNone(self.jobs.take_pending())
        self.assertEqual(self.jobs.listing(active)["state"],"running")
        self.assertEqual(self.jobs.listing(draft)["state"],"draft")
        for ident in pending:
            row=self.jobs.listing(ident)
            self.assertEqual((row["state"],row["phase"]),("failed","已暂停"))
        self.assertEqual(self.jobs.pause_all()["paused"],0)

    def test_snapshot_includes_paused_and_off_page_and_is_idempotent(self):
        failed=self.seed("failed",3)
        paused=self.seed("running",3)
        self.jobs.pause_all()
        listing=self.jobs.listing(kind="generate",limit=1)
        ids=listing["retry_ids"]
        self.assertEqual(set(ids),set(failed+paused))
        self.assertEqual(len(listing["jobs"]),1)
        result=self.jobs.submit({"action":"retry_failed","ids":ids+[ids[0]]})
        self.assertEqual(result,{"retried":6,"remaining":0,"invalid":0,"finishing":0})
        self.assertEqual(self.jobs.activity()["running"],6)
        self.assertEqual(self.jobs.retry_failed(ids)["retried"],0)
        self.assertEqual(self.jobs.activity()["running"],6)

    def test_capacity_and_invalid_and_still_finishing_preserved(self):
        self.seed("running",997)
        ids=self.seed("failed",6)
        with self.jobs._db() as db:
            db.execute("UPDATE jobs SET stop_pending=1 WHERE id=?",(ids[0],))
            db.execute("UPDATE jobs SET request_json=? WHERE id=?",(json.dumps({**self.req,"size":"bad"}),ids[1]))
        result=self.jobs.retry_failed(ids)
        self.assertEqual(result,{"retried":3,"remaining":1,"invalid":1,"finishing":1})
        self.assertEqual(self.jobs.activity()["running"],1000)
        self.assertEqual(set(self.jobs.listing(kind="generate",limit=1)["retry_ids"]),{ids[0],ids[1],ids[-1]})
        with self.assertRaisesRegex(ValueError,"queue is full"):
            self.jobs.submit({"action":"retry","id":ids[-1]})
        with self.jobs._db() as db:
            db.execute("UPDATE jobs SET state='success' WHERE id IN (SELECT id FROM jobs WHERE state='running' LIMIT 1)")
        self.assertEqual(self.jobs.retry_failed(ids)["retried"],1)

    def test_individual_retry_never_replays_still_finishing(self):
        failed=self.seed("failed")[0]
        with self.jobs._db() as db:
            db.execute("UPDATE jobs SET stop_pending=1 WHERE id=?",(failed,))
        with self.assertRaisesRegex(ValueError,"still finishing"):
            self.jobs.submit({"action":"retry","id":failed})
        self.assertEqual(self.jobs.listing(failed)["state"],"failed")

    def test_worker_not_ready_does_not_replace_source(self):
        failed=self.seed("failed")[0]
        with patch.object(self.jobs,"worker_healthy",return_value=False):
            with self.assertRaises(ValueError):
                self.jobs.retry_failed([failed])
        self.assertEqual(self.jobs.listing(failed)["state"],"failed")

    def test_visible_chat_failed_record_included(self):
        failed=self.seed("failed")[0]
        with self.jobs._db() as db:
            db.execute("INSERT INTO chat_image_requests VALUES(?,?,?,?)",("a"*32,"b"*32,failed,1))
        self.assertIn(failed,self.jobs.listing(kind="generate",limit=1)["retry_ids"])
        self.assertEqual(self.jobs.retry_failed([failed])["retried"],1)
