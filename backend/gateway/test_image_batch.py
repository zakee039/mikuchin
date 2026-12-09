"""Offline, isolated batch reference contracts; no provider execution."""
import base64
import io
import json
import tempfile
import unittest
import zipfile
import tarfile
import struct
import zlib
import shutil
import subprocess
from pathlib import Path
from unittest.mock import patch
from PIL import Image
from backend.gateway import image_batch, image_providers
from backend.gateway.image_jobs import ImageJobStore

def png(w=64,h=64,color=(10,20,30)):
    data=io.BytesIO()
    Image.new("RGB",(w,h),color).save(data,"PNG")
    return data.getvalue()

def archive(entries):
    stream=io.BytesIO()
    with zipfile.ZipFile(stream,"w",zipfile.ZIP_DEFLATED) as z:
        for name,data in entries:
            z.writestr(name,data)
    return stream.getvalue()

class ImageBatchTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.jobs=ImageJobStore(self.temp.name)
        self.service=image_providers.save_service(self.jobs,{
            "name":"offline batch","base_url":"http://127.0.0.1:19999/v1",
            "model":"fake-image","api_key":"LOCAL_TEST_SECRET","sizes":"standard",
            "reference_mode":"multi"})
        self.req={"prompt":"test","size":"1024x1024","strata_resolution_mode":"fixed",
                  "strata_image_profile":self.service["id"],"strata_reference_mode":"multi"}
    def imported(self,entries):
        raw=archive(entries)
        return image_batch.import_zip(self.jobs,io.BytesIO(raw),len(raw))
    def draft(self,assets,**extra):
        return self.jobs.submit({"action":"draft","request":{
            **self.req,**extra,"strata_batch_reference_assets":assets}})
    def test_121_images_atomic_and_idempotent(self):
        entries=[(f"nested/{i:03d}.png",png(color=(i,20,30))) for i in range(121)]
        entries += [("broken.png",b"broken"),("note.txt",b"note"),("__MACOSX/foo.png",png())]
        imported=self.imported(entries)
        self.assertEqual(imported["count"],121)
        fixed=self.jobs._store_ref("data:image/png;base64,"+base64.b64encode(png()).decode())
        draft=self.draft(imported["assets"],strata_reference_assets=[{"id":fixed,"name":"fixed.png"}])
        self.assertEqual(len(draft["request"]["strata_batch_reference_assets"]),121)
        self.jobs.heartbeat()
        first=self.jobs.submit({"action":"activate_batch","id":draft["id"]})
        self.assertEqual(first["count"],121)
        self.assertEqual(first["ids"][0],draft["id"])
        self.assertEqual(first,self.jobs.submit({"action":"activate_batch","id":draft["id"]}))
        self.assertEqual(self.jobs.activity()["running"],121)
        for i,ident in enumerate(first["ids"]):
            request=self.jobs.listing(ident)["request"]
            self.assertNotIn("strata_batch_reference_assets",request)
            self.assertEqual([r["id"] for r in request["strata_reference_assets"]],[fixed,imported["assets"][i]["id"]])
        reopened=ImageJobStore(self.temp.name)
        self.assertEqual(first,reopened.submit({"action":"activate_batch","id":draft["id"]}))
    def test_batch_only_first_image_resolution_is_per_task(self):
        imported=self.imported([("wide.png",png(80,60)),("tall.png",png(60,80))])
        draft=self.draft(imported["assets"],strata_resolution_mode="first",strata_resolution_long_edge=1024)
        self.jobs.heartbeat()
        receipt=self.jobs.activate_batch(draft["id"])
        self.assertEqual([self.jobs.listing(x)["request"]["size"] for x in receipt["ids"]],["1024x768","768x1024"])
    def test_bad_item_rejects_entire_batch_and_preserves_draft(self):
        imported=self.imported([("valid.png",png()),("extreme.png",png(1000,10))])
        draft=self.draft(imported["assets"],strata_resolution_mode="first",strata_resolution_long_edge=1024)
        self.jobs.heartbeat()
        with self.assertRaises(ValueError):
            self.jobs.activate_batch(draft["id"])
        self.assertEqual(self.jobs.activity()["running"],0)
        self.assertEqual(self.jobs.listing(draft["id"])["state"],"draft")
        with self.assertRaises(ValueError):
            self.jobs.submit({"action":"activate","id":draft["id"]})
    def test_single_reference_provider_rejects_fixed_plus_batch(self):
        imported=self.imported([("x.png",png())])
        draft=self.draft(imported["assets"],strata_reference_assets=[{"id":imported["assets"][0]["id"]}])
        self.jobs.heartbeat()
        with patch.object(self.jobs,"_require_provider",return_value={"reference_mode":"single"}):
            with self.assertRaises(ValueError):
                self.jobs.activate_batch(draft["id"])
        self.assertEqual(self.jobs.activity()["running"],0)
    def test_bad_zip_no_images_and_path_traversal_not_extracted(self):
        with self.assertRaises(zipfile.BadZipFile):
            image_batch.import_zip(self.jobs,io.BytesIO(b"bad"),3)
        with self.assertRaises(ValueError):
            self.imported([("../escape.png",png()),("x.png",b"bad")])
        self.assertEqual(self.jobs.activity()["running"],0)

    def test_detect_content_and_normalize_png(self):
        jpg=io.BytesIO()
        Image.new("RGB",(64,48),"red").save(jpg,"JPEG")
        gif=io.BytesIO()
        Image.new("RGBA",(32,32),(0,0,0,0)).save(gif,"GIF")
        bmp=io.BytesIO()
        Image.new("RGB",(24,20),"green").save(bmp,"BMP")
        tiff=io.BytesIO()
        Image.new("RGB",(32,20),"blue").save(tiff,"TIFF")
        imported=self.imported([("foo.jfif",jpg.getvalue()),("foo.jtif",jpg.getvalue()),("no-extension",bmp.getvalue()),
                                ("renamed.bin",gif.getvalue()),("photo.tiff",tiff.getvalue()),("not-image.jpg",b"bad")])
        self.assertEqual(imported["count"],5)
        self.assertEqual(imported["skipped"],1)
        for item in imported["assets"]:
            raw,mime=self.jobs.reference_bytes(item["id"])
            self.assertEqual(mime,"image/png")
            with Image.open(io.BytesIO(raw)) as im:
                self.assertEqual(im.size,(item["w"],item["h"]))
        with Image.open(io.BytesIO(self.jobs.reference_bytes(imported["assets"][3]["id"])[0])) as im:
            self.assertEqual(im.getpixel((0,0))[3],0)
    def test_tar_gz_and_link_safety(self):
        data=png()
        buf=io.BytesIO()
        with tarfile.open(fileobj=buf,mode="w:gz") as t:
            member=tarfile.TarInfo("nested/photo.unknown")
            member.size=len(data)
            t.addfile(member,io.BytesIO(data))
            link=tarfile.TarInfo("evil.png");link.type=tarfile.SYMTYPE;link.linkname="../private"
            t.addfile(link)
        raw=buf.getvalue()
        result=image_batch.import_archive(self.jobs,io.BytesIO(raw),len(raw))
        self.assertEqual(result["count"],1)
        self.assertEqual(result["skipped"],1)
    def test_7z_and_rar_actual_archive(self):
        exe=shutil.which("7z") or shutil.which("7zz") or shutil.which("7za")
        if not exe: self.skipTest("7-Zip not installed")
        path=Path(self.temp.name)
        data=png()
        (path/"photo.jtif").write_bytes(data)
        subprocess.run([exe,"a","-t7z",str(path/"test.7z"),"photo.jtif"],cwd=path,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        raw=(path/"test.7z").read_bytes()
        self.assertEqual(image_batch.import_archive(self.jobs,io.BytesIO(raw),len(raw))["count"],1)
        # Minimal RAR 4 stored-file fixture: CRC32-low16 header checksums.
        def hdr(t,flags,body):
            rest=struct.pack("<BHH",t,flags,len(body)+7)+body
            return struct.pack("<H",zlib.crc32(rest)&0xffff)+rest
        name=b"photo.jfif"
        body=struct.pack("<IIBIIBBHI",len(data),len(data),2,zlib.crc32(data),0,20,0x30,len(name),0x20)+name
        rar=bytes.fromhex("526172211a0700")+hdr(0x73,0,bytes(6))+hdr(0x74,0x8000,body)+data+hdr(0x7b,0,b"")
        self.assertEqual(image_batch.import_archive(self.jobs,io.BytesIO(rar),len(rar))["count"],1)
