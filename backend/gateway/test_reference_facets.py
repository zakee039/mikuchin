"""Real ZIP metadata, old-index compatibility, and facet intersection."""
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
from PIL import Image
from backend.gateway import reference_library as refs

def fixture(commit="a"*40):
    out=io.BytesIO()
    root="ai-pose-gallery-zh-"+commit+"/"
    specs={
        "pose-zh.json":[
            {"id":"p0","体系":"全身单人・标准系","分类":"站姿","姿势名称":"站姿 A","角度":"正面"},
            {"id":"p1","体系":"全身单人・标准系","分类":"站姿","姿势名称":"站姿 B","角度":"俯视"},
            {"id":"p2","体系":"全身单人・标准系","分类":"坐姿","姿势名称":"坐姿","角度":"正面"},
            {"id":"p3","体系":"上半身单人","分类":"可爱系","姿势名称":"微笑","角度":"仰视"}],
        "costume-zh.json":[
            {"id":"c0","分类":"春季穿搭","服装名称":"春季白裙","标签":["包","白色","半身裙"]},
            {"id":"c1","分类":"冬季穿搭","服装名称":"冬季大衣 A","标签":["大衣","包","手套","黑色"]},
            {"id":"c2","分类":"冬季穿搭","服装名称":"冬季大衣 B","标签":["大衣","包"]},
            {"id":"c3","分类":"冬季穿搭","服装名称":"冬季连衣裙","标签":["连衣裙","包","手套"]},
            {"id":"c4","分类":"春季穿搭","服装名称":"春季针织","标签":["包","手套","针织"]}],
        "portrait-zh.json":[
            {"id":"f0","分区":"正脸参考","发长":"短发","发型名称":"标准基础款","标题":"短发基础"},
            {"id":"f1","分区":"正脸参考","发长":"短发","发型名称":"波波头","标题":"短发波波头"},
            {"id":"f2","分区":"造型氛围","发长":"中发","发型名称":"自然微卷","标题":"中发微卷"}],
        "costume-shisei-zh.json":[
            {"id":"h0","分类":"中国历代","服装名称":"唐代女装","标签":["唐","女装"],"views":[{"id":"front","label":"正面"},{"id":"back","label":"背面"}]},
            {"id":"h1","分类":"中国历代","服装名称":"唐代男装","标签":["唐","男装"],"views":[{"id":"front","label":"正面"}]},
            {"id":"h2","分类":"中国历代","服装名称":"宋代婚服","标签":["宋","女装","婚服"],"views":[{"id":"front","label":"正面"}]}]}
    with zipfile.ZipFile(out,"w") as z:
        index=0
        def picture(row,ident):
            nonlocal index
            index+=1
            img=io.BytesIO()
            Image.new("RGB",(48,64),(index,100,130)).save(img,"PNG")
            row["原图"]="img/"+ident+".png"
            row["缩略图"]="thumbs/"+ident+".png"
            z.writestr(root+row["原图"],img.getvalue())
            z.writestr(root+row["缩略图"],img.getvalue())
        for filename,rows in specs.items():
            for row in rows:
                picture(row,row["id"])
                row["检索"]=" ".join(str(x) for x in row.values())
                for view in row.get("views",[]):
                    picture(view,row["id"]+"-"+view["id"])
            z.writestr(root+"data/"+filename,json.dumps(rows,ensure_ascii=False))
    return out.getvalue()

class FacetTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        patcher=patch.object(refs,"BUILTIN_MIKU_DIR",root/"builtin")
        patcher.start();self.addCleanup(patcher.stop)
        self.lib=refs.ReferenceLibrary(root/"reference")
        raw=fixture()
        self.lib.install(io.BytesIO(raw),len(raw))
    def search(self,kind,category="",first="",second="",tags=(),query="",page=1):
        return self.lib.search(kind,query,category,page,first,second,tags)
    def test_pose_three_facets_and_search(self):
        data=self.search("pose")
        self.assertEqual(data["total"],4)
        self.assertEqual(set(data["first_options"]),{"站姿","坐姿","可爱系"})
        self.assertEqual(set(data["second_options"]),{"正面","俯视","仰视"})
        data=self.search("pose","全身单人・标准系","站姿")
        self.assertEqual(set(data["second_options"]),{"正面","俯视"})
        data=self.search("pose","全身单人・标准系","站姿","俯视")
        self.assertEqual([x["name"] for x in data["items"]],["站姿 B"])
        self.assertEqual(self.search("pose","全身单人・标准系","站姿","俯视",query="wrong")["total"],0)
    def test_costume_tags_independent_intersection(self):
        self.assertEqual(self.search("costume",tags=["包","手套"])["total"],3)
        self.assertEqual(self.search("costume","春季穿搭",tags=["包","手套"])["total"],1)
        result=self.search("costume","冬季穿搭","大衣",tags=["包","手套"])
        self.assertEqual([x["name"] for x in result["items"]],["冬季大衣 A"])
        self.assertIn("手套",result["second_options"])
        self.assertIn("包",result["second_options"])
        self.assertEqual(self.search("costume","冬季穿搭","大衣",tags=["白色"])["total"],0)
        self.assertEqual(self.search("costume",tags=["包","手套"],page=2)["items"],[])
    def test_historical_two_levels_and_all_views(self):
        data=self.search("costume","中国历代","唐",tags=["女装"])
        self.assertEqual(set(data["first_options"]),{"唐","宋"})
        self.assertEqual(set(data["second_options"]),{"男装","女装"})
        self.assertEqual(data["total"],2)
        self.assertTrue(all("唐代女装" in x["name"] for x in data["items"]))
        self.assertNotIn("背面",data["second_options"])
    def test_portrait_and_no_subclass(self):
        data=self.search("portrait","正脸参考","短发","波波头")
        self.assertEqual(data["total"],1)
        self.assertEqual(data["items"][0]["name"],"短发波波头")
        folder=self.lib.root.parent/"miku-style";folder.mkdir()
        filename=refs.MIKU_PORTRAITS[0][0]
        Image.new("RGB",(48,64),"teal").save(folder/filename)
        data=self.search("portrait","Miku style")
        self.assertEqual(data["total"],1)
        self.assertEqual(data["first_options"],[])
        self.assertEqual(data["second_options"],[])
    def test_readonly_generation_cache_and_reinstall(self):
        folder,_,_=self.lib._current()
        index=folder/"index.json";before=index.read_bytes()
        old=self.search("pose")["items"][0]["id"]
        self.search("pose","全身单人・标准系","站姿","正面")
        self.assertEqual(index.read_bytes(),before)
        self.assertEqual(self.search("pose")["items"][0]["id"],old)
        cached=self.lib._facet_catalog
        self.search("costume")
        self.assertIs(self.lib._facet_catalog,cached)
        raw=fixture("b"*40)
        self.lib.install(io.BytesIO(raw),len(raw))
        self.assertEqual(self.search("costume","冬季穿搭","大衣",tags=["包","手套"])["total"],1)
        self.assertIsNot(self.lib._facet_catalog,cached)
