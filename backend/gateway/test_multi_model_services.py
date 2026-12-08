"""Offline regression for multi-model services and stable legacy profile IDs."""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from backend.gateway import image_providers as providers
from backend.gateway.image_jobs import ImageJobStore
from backend.gateway.worker import ImageWorker

class MultiModelServiceTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.jobs=ImageJobStore(self.root/"images")
        self.payload={"name":"Offline","base_url":"http://127.0.0.1:1/v1",
                      "model":"old-model","api_key":"LOCAL_TEST_ONLY","concurrency":2,
                      "reference_mode":"multi","sizes":"standard"}
        self.entry=providers.save_service(self.jobs,self.payload)

    def test_legacy_profile_and_secondary_model_are_stable(self):
        original=self.entry["id"]
        p=self.payload|{"id":original,"models":["old-model","new-model","new-model"],"api_key":""}
        saved=providers.save_service(self.jobs,p)
        self.assertEqual(saved["models"],["old-model","new-model"])
        self.assertNotIn("api_key",saved)
        items=providers.catalog(self.jobs)
        self.assertEqual(len(items),2)
        primary,secondary=items
        self.assertEqual(primary["id"],original)
        self.assertEqual(secondary["service_id"],original)
        self.assertNotEqual(primary["id"],secondary["id"])
        self.assertEqual(providers.get(self.jobs,secondary["id"])["model"],"new-model")
        self.assertEqual(providers.get(self.jobs,primary["id"])["model"],"old-model")
        providers.save_service(self.jobs,p|{"models":["new-model","old-model"]})
        self.assertEqual(providers.get(self.jobs,secondary["id"])["model"],"new-model")
        self.assertEqual(providers.get(self.jobs,primary["id"])["model"],"old-model")
        providers.save_service(self.jobs,p|{"models":["new-model"]})
        self.assertIsNone(providers.get(self.jobs,primary["id"]))
        self.assertEqual(providers.get(self.jobs,secondary["id"])["model"],"new-model")
        self.assertEqual(providers.list_services(self.jobs)[0]["models"],["new-model"])

    def test_models_share_one_service_concurrency_lane(self):
        original=self.entry["id"]
        providers.save_service(self.jobs,self.payload|{"id":original,"models":["old-model","new-model"]})
        a,b=providers.catalog(self.jobs)
        worker=ImageWorker(self.root/"images")
        ar={"strata_image_profile":a["id"]};br={"strata_image_profile":b["id"]}
        self.assertEqual(worker._lane(ar),worker._lane(br))
        active={object():("job-a",worker._lane(ar))}
        self.assertTrue(worker._eligible(br,active))
        active[object()]=("job-b",worker._lane(br))
        self.assertFalse(worker._eligible(br,active))
        self.assertFalse(worker._eligible(ar,active))

    def test_timeout_override_and_invalid_models(self):
        req={"prompt":"a cat","size":"1024x1024","strata_upscale":"off","strata_image_profile":self.entry["id"]}
        self.assertEqual(self.jobs._prepare(req|{"strata_timeout_seconds":600})["strata_timeout_seconds"],600)
        for invalid in [True,29,1201,"300"]:
            with self.assertRaises(ValueError):self.jobs._prepare(req|{"strata_timeout_seconds":invalid})
        for invalid in [[],[""],[None],["x"*121],"x"]:
            with self.assertRaises(ValueError):providers.save_service(self.jobs,self.payload|{"models":invalid})

    def test_studio_unified_sizes_preserve_legacy_service_contract(self):
        req={"prompt":"test","size":"764x1254","strata_image_profile":self.entry["id"],"strata_upscale":"off"}
        with self.assertRaises(ValueError):
            self.jobs._require_provider(self.jobs._prepare(req))
        prepared=self.jobs._prepare(req|{"strata_resolution_mode":"fixed","strata_resolution_long_edge":1024})
        self.assertEqual(prepared["size"],"764x1254")
        self.assertEqual(self.jobs._require_provider(prepared)["id"],self.entry["id"])
        for bad in ("unknown",1):
            with self.assertRaises(ValueError):
                self.jobs._prepare(req|{"strata_resolution_mode":bad})
        with self.assertRaises(ValueError):
            self.jobs._prepare(req|{"strata_resolution_long_edge":999})
        saved=providers.save_service(self.jobs,{k:v for k,v in (self.payload|{"id":self.entry["id"]}).items() if k!="sizes"})
        self.assertEqual(saved["sizes"],"standard")
