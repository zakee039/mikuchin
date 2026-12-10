"""Data-only ZIP import and authenticated reference snapshot contracts."""
import io
import hashlib
import json
import tempfile
import unittest
import zipfile
import threading
import http.client
import time
from pathlib import Path
from unittest.mock import patch
from PIL import Image

try:
    from . import reference_library as refmod
    from .reference_library import ReferenceLibrary, DATASETS
    from .app import GatewayServer, REFERENCE_LIBRARY
    from .image_jobs import ImageJobStore
except ImportError:
    import reference_library as refmod
    from reference_library import ReferenceLibrary, DATASETS
    from app import GatewayServer, REFERENCE_LIBRARY
    from image_jobs import ImageJobStore


def fixture(color="white", commit="a"*40, bad=False, broken=False):
    data=io.BytesIO()
    image=io.BytesIO()
    Image.new("RGB",(12,16),color).save(image,"PNG")
    root="ai-pose-gallery-zh-"+commit+"/"
    with zipfile.ZipFile(data,"w") as z:
        for kind,name in DATASETS.items():
            path=f"img/{kind}.png"
            row={"id":"01","原图":path,"缩略图":f"thumbs/{kind}.png",
                 "分类":"普通","标题":kind,"检索":kind+" searchable"}
            if kind=="pose":
                row["姿势名称"]="站姿"
                row["体系"]="全身单人・标准系"
            if kind=="costume":
                row["服装名称"]="外套"
            if not broken or kind!="portrait":
                z.writestr(root+"data/"+name,json.dumps([row],ensure_ascii=False))
            z.writestr(root+path,image.getvalue())
            z.writestr(root+f"thumbs/{kind}.png",image.getvalue())
        if bad:
            z.writestr(root+"../../escape.txt","bad")
        z.writestr(root+"src/ignored.js","not extracted")
    return data.getvalue()


class ReferenceTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.root=Path(self.temp.name)
        builtin=patch.object(refmod,"BUILTIN_MIKU_DIR",self.root/"builtin")
        builtin.start()
        self.addCleanup(builtin.stop)
        self.lib=ReferenceLibrary(self.root/"reference")
    def tearDown(self):
        self.temp.cleanup()
    def install(self,archive):
        return self.lib.install(io.BytesIO(archive),len(archive))
    def test_optional_and_search(self):
        self.assertFalse(self.lib.status()["installed"])
        self.assertEqual(self.lib.search("pose","","",1)["total"],0)
        self.install(fixture())
        self.assertEqual(self.lib.status()["count"],3)
        self.assertEqual(self.lib.status()["commit"],"a"*40)
        items=self.lib.search("pose","searchable","",1)["items"]
        self.assertEqual(len(items),1)
        self.assertEqual(items[0]["name"],"站姿")
        raw,mime=self.lib.image(items[0]["id"],True)
        self.assertEqual(mime,"image/png")
        self.assertTrue(raw.startswith(b"\x89PNG"))
        self.assertFalse(any(self.root.rglob("ignored.js")))
    def test_local_portraits_independent_of_upstream(self):
        folder=self.root/"miku-style"
        folder.mkdir()
        for filename,_,_ in refmod.MIKU_PORTRAITS:
            Image.new("RGB",(768,1024),"teal").save(folder/filename)
        self.assertFalse(self.lib.status()["installed"])
        self.assertEqual(self.lib.status()["custom_count"],4)
        data=self.lib.search("portrait","","Miku style",1)
        self.assertEqual(data["total"],4)
        self.assertEqual(data["categories"],["Miku style"])
        self.assertEqual(self.lib.search("portrait","Snow Miku","Miku style",1)["total"],1)
        self.assertEqual(self.lib.search("pose","","Miku style",1)["total"],0)
        ident=data["items"][0]["id"]
        raw,mime=self.lib.image(ident)
        self.assertEqual(mime,"image/png")
        thumb,mime=self.lib.image(ident,True)
        self.assertEqual(mime,"image/webp")
        with Image.open(io.BytesIO(thumb)) as im:
            self.assertEqual(im.size,(240,320))
        self.install(fixture())
        self.install(fixture(color="blue",commit="b"*40))
        self.assertEqual(self.lib.search("portrait","","",1)["total"],5)
        self.assertEqual(self.lib.image(ident)[0],raw)
        self.assertEqual(self.lib.entry(ident)["category"],"Miku style")
        (folder/refmod.MIKU_PORTRAITS[0][0]).write_bytes(b"invalid image")
        self.assertEqual(self.lib.status()["custom_count"],3)
        with self.assertRaises(ValueError):
            self.lib.image(ident)
    def test_bundled_portraits_precede_legacy_files(self):
        folder=refmod.BUILTIN_MIKU_DIR
        folder.mkdir()
        legacy=self.root/"miku-style"
        legacy.mkdir()
        for filename,_,_ in refmod.MIKU_PORTRAITS:
            Image.new("RGB",(48,60),"teal").save(folder/filename)
            Image.new("RGB",(48,60),"red").save(legacy/filename)
        self.assertEqual(self.lib.status()["custom_count"],4)
        for item in self.lib.search("portrait","","Miku style",1)["items"]:
            raw,_=self.lib.image(item["id"])
            with Image.open(io.BytesIO(raw)) as im:
                self.assertEqual(im.getpixel((0,0)),(0,128,128))
            for term in ("outfit","collared top","tie","scarf"):
                self.assertNotIn(term,item["prompt"])
    def test_failed_update_preserves_library(self):
        self.install(fixture())
        previous=self.lib.status()["commit"]
        for archive in (fixture(bad=True),fixture(broken=True)):
            with self.assertRaises(ValueError):
                self.install(archive)
            self.assertEqual(self.lib.status()["commit"],previous)
            self.assertEqual(self.lib.status()["count"],3)
        self.assertFalse(any(self.root.rglob("escape.txt")))
        self.assertFalse(any(self.root.glob("reference/.import-*")))
    def test_same_commit_repair_preserves_existing_assets(self):
        commit="a"*40
        self.install(fixture(commit=commit))
        old,data,_=self.lib._current()
        old_id=self.lib.search("pose","","",1)["items"][0]["id"]
        data.pop("import_revision")
        (old/"index.json").write_text(json.dumps(data),encoding="utf-8")
        self.lib=ReferenceLibrary(self.lib.root)
        self.assertTrue(self.lib.status()["needs_repair"])
        with zipfile.ZipFile(io.BytesIO(fixture(commit=commit))) as z:
            blobs={x.filename.split("/",1)[1]:z.read(x) for x in z.infolist()}
        rows=json.loads(blobs["data/costume-zh.json"])
        rows.append({"id":"02","服装名称":"棉质睡衣","分类":"内衣・睡衣",
                     "原图":"img/pajamas.png","缩略图":"thumbs/pajamas.png"})
        blobs["data/costume-zh.json"]=json.dumps(rows,ensure_ascii=False).encode()
        blobs["img/pajamas.png"]=blobs["img/costume.png"]
        blobs["thumbs/pajamas.png"]=blobs["thumbs/costume.png"]
        tree_sha="c"*40
        tree={"sha":tree_sha,"truncated":False,"tree":[{"path":path,"type":"blob","mode":"100644","size":len(raw),
            "sha":hashlib.sha1(("blob %d\0"%len(raw)).encode()+raw).hexdigest()} for path,raw in blobs.items()]}
        calls=[]
        def response(url):
            calls.append(url)
            if url==refmod.API:
                return io.BytesIO(json.dumps({"sha":commit,"commit":{"tree":{"sha":tree_sha}}}).encode())
            if url.startswith(refmod.GITHUB_TREE):
                return io.BytesIO(json.dumps(tree).encode())
            return io.BytesIO(blobs[url.split(commit+"/",1)[1]])
        with patch.object(refmod,"_open",side_effect=response):
            self.lib.install()
            self.assertFalse(self.lib.status()["needs_repair"])
            self.assertEqual(self.lib.status()["count"],4)
            self.assertEqual(self.lib.status()["skipped"],0)
            self.assertEqual(self.lib.search("costume","","内衣・睡衣",1)["total"],1)
            self.assertEqual(self.lib.search("pose","","",1)["items"][0]["id"],old_id)
            self.assertEqual(set(calls),{refmod.API,refmod.GITHUB_TREE+tree_sha+"?recursive=1",
                refmod.GITHUB_RAW+commit+"/data/costume-zh.json",refmod.GITHUB_RAW+commit+"/img/pajamas.png",
                refmod.GITHUB_RAW+commit+"/thumbs/pajamas.png"})
            calls.clear()
            self.lib.install()
            self.assertEqual(calls,[refmod.API])
            self.assertEqual(self.lib.status()["progress"]["phase"],"unchanged")
    def test_update_replaces_images_and_cache_id(self):
        self.install(fixture())
        old=self.lib.search("pose","","",1)["items"][0]["id"]
        self.install(fixture(color="red",commit="b"*40))
        new=self.lib.search("pose","","",1)["items"][0]["id"]
        self.assertNotEqual(old,new)
        with self.assertRaises(ValueError):
            self.lib.image(old)
        self.assertEqual(self.lib.status()["commit"],"b"*40)
    def test_archive_download_and_retry(self):
        commit = "d"*40
        archive = fixture(commit=commit)
        revision = json.dumps({"sha":commit}).encode()
        calls = []
        fail = True
        class Stream(io.BytesIO):
            def __init__(self, content, size):
                super().__init__(content)
                self.headers = {"Content-Length": str(size)}
        def response(url):
            calls.append(url)
            if url == refmod.API:
                return Stream(revision,len(revision))
            self.assertEqual(url,refmod.ARCHIVE+commit)
            return Stream(archive[:30] if fail else archive,len(archive))
        with patch.object(refmod,"_open",side_effect=response):
            with self.assertRaises(ValueError):
                self.lib.install()
            self.assertFalse(self.lib.status()["active"])
            self.assertEqual(self.lib.status()["progress"]["phase"],"failed")
            self.assertFalse(list((self.lib.root/"archives").glob("*")))
            fail = False
            # Switching to a proxy must route both metadata and the ZIP.
            proxy = "socks5h://127.0.0.1:7897"
            with patch.object(refmod,"_proxy_open",side_effect=lambda url,proxy_url: response(url)) as proxied:
                with patch.object(self.lib,"_convert",side_effect=OSError("transient disk error")):
                    with self.assertRaises(OSError):
                        self.lib.install(proxy_url=proxy)
                saved = self.lib.root/"archives"/(commit+".zip")
                self.assertTrue(saved.is_file())
                self.assertEqual([c.args[0] for c in proxied.call_args_list],[refmod.API,refmod.ARCHIVE+commit])
                self.assertTrue(all(c.kwargs["proxy_url"]==proxy for c in proxied.call_args_list))
                proxied.reset_mock()
                self.lib = ReferenceLibrary(self.lib.root)
                self.lib.install(proxy_url=proxy)
                self.assertEqual([c.args[0] for c in proxied.call_args_list],[refmod.API])
                self.assertEqual(self.lib.status()["count"],3)
                self.assertEqual(self.lib.status()["commit"],commit)
                self.assertFalse(saved.exists())
                proxied.reset_mock()
                self.lib.install(proxy_url=proxy)
                self.assertEqual([c.args[0] for c in proxied.call_args_list],[refmod.API])
                self.assertEqual(self.lib.status()["progress"]["phase"],"unchanged")
        self.assertEqual(calls.count(refmod.ARCHIVE+commit),2)
    def test_chunked_archive_download(self):
        commit="e"*40
        calls=[]
        def response(url):
            calls.append(url)
            return io.BytesIO(json.dumps({"sha":commit}).encode() if url==refmod.API else fixture(commit=commit))
        with patch.object(refmod,"_open",side_effect=response):
            self.lib.install()
        self.assertEqual(calls,[refmod.API,refmod.ARCHIVE+commit])
        self.assertEqual(self.lib.status()["count"],3)
    def test_archive_wrong_revision(self):
        with patch.object(refmod,"_open",side_effect=lambda url: io.BytesIO(json.dumps({"sha":"f"*40}).encode() if url==refmod.API else fixture(commit="e"*40))):
            with self.assertRaises(ValueError):
                self.lib.install()
        self.assertFalse(self.lib.status()["installed"])
        self.assertFalse(self.lib.status()["active"])

    def test_incremental_reuses_and_removes(self):
        self.install(fixture())
        before={k:self.lib.search(k,"","",1)["items"][0]["id"] for k in DATASETS}
        old,_,_=self.lib._current()
        commit="b"*40
        tree_sha="c"*40
        with zipfile.ZipFile(io.BytesIO(fixture(color="red",commit=commit))) as z:
            blobs={x.filename.split("/",1)[1]:z.read(x) for x in z.infolist()}
        # Keep costume and portrait unchanged, change only pose image and
        # metadata, and delete the pose thumbnail; import must fall back to image.
        for path in ("img/costume.png","thumbs/costume.png","img/portrait.png","thumbs/portrait.png"):
            blobs[path]=(old/path).read_bytes()
        del blobs["thumbs/pose.png"]
        rows=json.loads(blobs["data/pose-zh.json"])
        rows[0]["姿势名称"]="新站姿"
        blobs["data/pose-zh.json"]=json.dumps(rows,ensure_ascii=False).encode()
        tree={"sha":tree_sha,"truncated":False,"tree":[{"path":path,"type":"blob","mode":"100644","size":len(raw),
            "sha":hashlib.sha1(("blob %d\0"%len(raw)).encode()+raw).hexdigest()} for path,raw in blobs.items()]}
        calls=[]
        fail={"img/pose.png"}
        def response(url):
            calls.append(url)
            if url==refmod.API:
                return io.BytesIO(json.dumps({"sha":commit,"commit":{"tree":{"sha":tree_sha}}}).encode())
            if url==refmod.GITHUB_TREE+tree_sha+"?recursive=1":
                return io.BytesIO(json.dumps(tree).encode())
            self.assertTrue(url.startswith(refmod.GITHUB_RAW+commit+"/"),url)
            path=url[len(refmod.GITHUB_RAW+commit+"/"):]
            if path in fail:
                raise OSError("network unavailable")
            return io.BytesIO(blobs[path])
        with patch.object(refmod,"_proxy_open",side_effect=lambda url,proxy_url:response(url)),patch.object(refmod.time,"sleep"):
            with self.assertRaises(OSError):
                self.lib.install(proxy_url="socks5h://127.0.0.1:7897")
            self.assertEqual(self.lib.status()["commit"],"a"*40)
            self.assertTrue(old.is_dir())
            self.assertFalse(self.lib.status()["active"])
            self.assertEqual(self.lib.search("pose","","",1)["items"][0]["id"],before["pose"])
            fail.clear()
            calls.clear()
            self.lib=ReferenceLibrary(self.lib.root)
            self.lib.install(proxy_url="socks5h://127.0.0.1:7897")
            self.assertEqual(calls,[refmod.API,refmod.GITHUB_TREE+tree_sha+"?recursive=1",refmod.GITHUB_RAW+commit+"/img/pose.png"])
            self.assertEqual(self.lib.status()["commit"],commit)
            folder,_,_=self.lib._current()
            self.assertFalse(old.exists())
            self.assertFalse((folder/"thumbs/pose.png").exists())
            pose=self.lib.search("pose","","",1)["items"][0]
            self.assertEqual(pose["name"],"新站姿")
            self.assertNotEqual(pose["id"],before["pose"])
            self.assertEqual(self.lib.image(pose["id"],True),self.lib.image(pose["id"]))
            for kind in ("costume","portrait"):
                self.assertEqual(self.lib.search(kind,"","",1)["items"][0]["id"],before[kind])
            self.assertFalse((self.lib.root/"incremental"/commit).exists())
    def test_proxy_validation(self):
        for url in ("http://127.0.0.1:7890","socks5h://127.0.0.1:7897","https://proxy.example:443","socks5://[::1]:1080"):
            self.assertEqual(refmod.validate_proxy(url),url)
        for url in ("ftp://127.0.0.1:21","http://localhost","http://a:b@localhost:7890","http://localhost:7890/path","http://localhost:99999","http://localhost:7890?x=y",None):
            with self.assertRaises(ValueError):
                refmod.validate_proxy(url)
    def test_http_local_install_and_snapshot(self):
        images=ImageJobStore(self.root/"images")
        gateway=GatewayServer(("127.0.0.1",0),api_key="test-ref",upstream_key="test-engine",upstream_host="127.0.0.1",upstream_port=1,image_jobs=images)
        thread=threading.Thread(target=gateway.serve_forever,daemon=True)
        thread.start()
        def req(method,path,body=None,origin=None,auth=True,extra=None):
            conn=http.client.HTTPConnection("127.0.0.1",gateway.server_port,timeout=5)
            headers={"Authorization":"Bearer test-ref"} if auth else {}
            if origin:headers["Origin"]=origin
            headers.update(extra or {})
            try:
                conn.request(method,REFERENCE_LIBRARY+path,body=body,headers=headers)
                r=conn.getresponse()
                return r.status,r.read()
            finally:conn.close()
        try:
            self.assertEqual(req("GET","",auth=False)[0],401)
            custom=self.root/"miku-style"
            custom.mkdir()
            Image.new("RGB",(48,64),"teal").save(custom/"miku-blue.png")
            self.assertEqual(req("GET","/search?type=portrait&category=Miku+style",auth=False)[0],401)
            local_item=json.loads(req("GET","/search?type=portrait&category=Miku+style")[1])["items"][0]
            self.assertEqual(req("GET","/image/"+local_item["id"],auth=False)[0],401)
            self.assertEqual(req("GET","/thumb/"+local_item["id"])[0],200)
            code,raw=req("POST","/select",json.dumps({"ids":[local_item["id"]]}))
            self.assertEqual(code,200,raw)
            local_asset=json.loads(raw)["assets"][0]
            self.assertIn("Hatsune Miku",local_asset["prompt"])
            local_blob=images.reference_bytes(local_asset["id"])[0]
            self.assertEqual(req("POST","/import",fixture())[0],403)
            origin=f"http://127.0.0.1:{gateway.server_port}"
            self.assertEqual(req("POST","/import",fixture(),origin=origin,extra={"X-Forwarded-For":"1.2.3.4"})[0],403)
            code,raw=req("POST","/import",fixture(),origin=origin)
            self.assertEqual(code,200,raw)
            from urllib.parse import urlencode
            url="/search?"+urlencode({"type":"pose","category":"全身单人・标准系","first":"普通"})
            code,raw=req("GET",url)
            self.assertEqual(code,200,raw)
            self.assertEqual(json.loads(raw)["total"],1)
            self.assertEqual(req("GET",url+"&tag=x")[0],400)
            self.assertEqual(req("GET","/search?type=costume&second=x")[0],400)
            self.assertEqual(req("GET","/search?type=costume&tag=x&tag=y")[0],200)

            started, release = threading.Event(),threading.Event()
            def slow_install(*args,**kwargs):
                started.set()
                release.wait(3)
                gateway.reference_library._phase("failed",error="test interruption")
                gateway.reference_library.install_lock.release()
            with patch.object(gateway.reference_library,"install",side_effect=slow_install):
                try:
                    proxy_options=json.dumps({"proxy_url":"socks5h://127.0.0.1:7897"})
                    self.assertEqual(req("POST","/install",proxy_options)[0],403)
                    self.assertEqual(req("POST","/install",json.dumps({"proxy_url":"invalid"}),origin=origin)[0],400)
                    self.assertEqual(req("POST","/install",proxy_options,origin=origin)[0],202)
                    self.assertTrue(started.wait(1))
                    self.assertTrue(json.loads(req("GET","")[1])["active"])
                    self.assertEqual(req("POST","/install",b"",origin=origin)[0],409)
                    self.assertGreaterEqual(gateway.active_posts,1)
                finally:
                    release.set()
                    for _ in range(50):
                        if not gateway.active_posts: break
                        time.sleep(.02)
                self.assertEqual(gateway.active_posts,0)
                self.assertFalse(json.loads(req("GET","")[1])["active"])
                self.assertEqual(json.loads(req("GET","")[1])["progress"]["phase"],"failed")
            data=json.loads(req("GET","/search?type=pose")[1])
            item=data["items"][0]
            self.assertEqual(req("GET","/thumb/"+item["id"])[0],200)
            code,raw=req("POST","/select",json.dumps({"ids":[item["id"]]}))
            self.assertEqual(code,200,raw)
            asset=json.loads(raw)["assets"][0]
            blob,mime=images.reference_bytes(asset["id"])
            self.assertEqual(mime,"image/jpeg")
            # A later update no longer exposes the original catalog item, but
            # its task reference bytes remain independently retrievable.
            self.assertEqual(req("POST","/import",fixture("blue","c"*40),origin=origin)[0],200)
            self.assertEqual(images.reference_bytes(local_asset["id"])[0],local_blob)
            self.assertEqual(req("GET","/image/"+local_item["id"])[0],200)
            self.assertEqual(images.reference_bytes(asset["id"])[0],blob)
            prepared=images._prepare({"prompt":"main\n\nextra","natural_prompt":"main","extra_prompt":"extra",
                                      "strata_reference_assets":[{"id":asset["id"]}]})
            self.assertEqual(prepared["extra_prompt"],"extra")
        finally:
            gateway.shutdown()
            gateway.server_close()
            thread.join(timeout=3)

if __name__=="__main__":
    unittest.main()
