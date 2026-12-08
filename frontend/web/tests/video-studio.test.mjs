import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";

const js=readFileSync(new URL("../video-studio.js",import.meta.url),"utf8");
const html=readFileSync(new URL("../index.html",import.meta.url),"utf8");
const gallery=readFileSync(new URL("../gallery.js",import.meta.url),"utf8");
const refs=readFileSync(new URL("../reference-library.js",import.meta.url),"utf8");
function section(a,b){const x=js.indexOf(a),y=js.indexOf(b,x);assert.ok(x>=0&&y>x);return js.slice(x,y);}
test("video parameters use three aligned rows, independent service and model, optional frames",()=>{
  const start=html.indexOf('video-parameters video-main-row'),end=html.indexOf('id="video-frame-grid"',start);
  const row=html.slice(start,end);
  for(const field of ["video-service","video-model","video-mode","video-seconds","video-audio-enabled","video-audio-edit","video-resolution-mode","video-fixed-width","video-fixed-height"])assert.ok(row.includes('id="'+field+'"'));
  assert.match(js,/mode==="frames"&&!first&&!last/);
  assert.match(js,/if\(firstRaw\)payload\.first_frame=firstRaw/);
  assert.match(js,/if\(lastRaw\)payload\.last_frame=lastRaw/);
  assert.match(js,/service_id:service.id,model:model.value/);
});
test("crop rectangle remains in bounds and preserves exact output aspect",()=>{
  const ctx={};vm.createContext(ctx);
  vm.runInContext(section("  function cropRect(","  function drawCrop("),ctx);
  for(const [w,h] of [[1086,1448],[1920,1080],[1024,1024]])for(const size of [{w:864,h:480},{w:480,h:864},{w:1024,h:1024}])for(const zoom of [1,2,5])for(const xy of [-1,.5,2]){
    const f={img:{naturalWidth:w,naturalHeight:h},zoom,cx:xy,cy:xy};
    const r=ctx.cropRect(f,size);
    assert.ok(Math.abs(r.w/r.h-size.w/size.h)<1e-9);
    assert.ok(r.x>=-1e-7&&r.y>=-1e-7&&r.x+r.w<=w+1e-7&&r.y+r.h<=h+1e-7);
  }
});
test("frame export uses crop source coordinates and exact target canvas pixels",()=>{
  let args,canvas;
  const ctx={node(){return canvas={getContext(){return {drawImage(...p){args=p;}};},toDataURL(){return "data:image/jpeg;base64,mock";}};}};
  vm.createContext(ctx);vm.runInContext(section("  function cropRect(","  function drawCrop(")+section("  function exportFrame(","  const id=()=>"),ctx);
  const image={naturalWidth:800,naturalHeight:1200},f={img:image,zoom:2,cx:.5,cy:.5};
  const size={w:864,h:480};
  assert.equal(ctx.exportFrame(f,size),"data:image/jpeg;base64,mock");
  assert.equal(canvas.width,864);assert.equal(canvas.height,480);
  assert.equal(args[0],image);assert.deepEqual(args.slice(5),[0,0,864,480]);
  assert.ok(Math.abs(args[3]/args[4]-864/480)<1e-9);
});
test("shared picker and fixed video gallery are routed separately from images",()=>{
  assert.match(refs,/async function open\(custom=null\)/);
  assert.match(refs,/if\(target\)await target.select/);
  assert.match(html,/data-category="video" aria-pressed="false"/);
  assert.match(gallery,/videoApi\+"\?completed=1"/);
  assert.match(gallery,/if\(category==="video"\)\{videoMode\(\);await loadVideos\(\);return;\}/);
  assert.match(gallery,/action:"delete",id:item.id/);
});
test("multiple service configuration discovers models without submitting a video",()=>{
  assert.match(js,/action:"discover"/);
  assert.match(js,/data.services\|\|\[\]/);
  assert.match(js,/action:"delete",id:item.id/);
  assert.match(html,/id="video-api-discover"/);
});

test("discovered video models appear in an actual select and populate the editable ID",()=>{
  assert.match(html,/<select[^>]+id="video-api-models"[^>]+hidden/);
  assert.doesNotMatch(html,/<datalist id="video-api-models"/);
  assert.match(js,/dl.hidden=!models.length/);
  assert.match(js,/get\("video-api-models"\)\.onchange=.*selectedOptions/);
  assert.match(html,/<select[^>]+id="video-api-models"[^>]+multiple/);
});

test("custom resolution rounds to nearest multiple of 32 and rejects out-of-limit sizes",()=>{
  const ctx={};vm.createContext(ctx);
  vm.runInContext(section("  function alignedSize(","  function regionFrame("),ctx);
  for(const [w,h,expected] of [[1000,721,"992x736"],[1501,800,"1504x800"],[16,48,"32x64"],[4096,1024,"4096x1024"]])assert.equal(ctx.alignedSize(w,h).value,expected);
  for(const [w,h] of [[0,720],[-1,720],[5000,720],[4096,4096],[NaN,720]])assert.equal(ctx.alignedSize(w,h),null);
  for(const long of [800,1024,1248]){
    for(const rect of [{w:1000,h:721},{w:721,h:1000},{w:100,h:100},{w:1,h:10000}]){
      const size=ctx.sizeForRegion(rect,long);
      assert.equal(Math.max(size.w,size.h),long);assert.equal(size.w%32,0);assert.equal(size.h%32,0);
      assert.equal(size.w>=size.h,rect.w>=rect.h);
    }
  }
});
test("free crop snaps around original center, preserves aspect and stays within image",()=>{
  const ctx={};vm.createContext(ctx);
  vm.runInContext(section("  function alignedSize(","  function regionFrame(")+section("  function fitRegion(","  function drawCrop("),ctx);
  for(const rect of [{x:30,y:20,w:312,h:489},{x:0,y:0,w:1234,h:1000},{x:1023,y:832,w:211,h:168},{x:400,y:100,w:7,h:800}]){
    for(const long of [800,1024,1248]){
      const size=ctx.sizeForRegion(rect,long),f={img:{naturalWidth:1234,naturalHeight:1000},regionActive:true,intent:rect};
      const r=ctx.cropRect(f,size);
      assert.ok(Math.abs(r.x+r.w/2-rect.x-rect.w/2)<1e-7);
      assert.ok(Math.abs(r.y+r.h/2-rect.y-rect.h/2)<1e-7);
      assert.ok(Math.abs(r.w/r.h-size.w/size.h)<1e-9);
      assert.ok(r.x>=-1e-7&&r.y>=-1e-7&&r.x+r.w<=1234+1e-7&&r.y+r.h<=1000+1e-7);
      assert.ok(r.w<=rect.w+1e-7&&r.h<=rect.h+1e-7);
    }
  }
});
test("video preset list and API modal use compact, independent controls",()=>{
  for(const dim of ["width","height"]){
    const presets=html.match(new RegExp('<select[^>]+id="video-fixed-'+dim+'"[^>]*>([\\s\\S]*?)</select>'))[1];
    assert.deepEqual([...presets.matchAll(/value="([^"]+)"/g)].map(m=>m[1]),["416","480","544","608","672","832","960","1088","1216","1344"]);
  }
  assert.match(html,/id="video-resolution-mode"/);
  assert.match(js,/f\?\.regionChosen&&visibleFrames\(\)\.includes\(regionWhich\)/);
  assert.match(js,/f\.regionChosen=true;regionWhich=which/);
  assert.match(html,/id="video-audio-enabled"><option value="off" selected/);
  assert.match(html,/id="video-audio-dialog"/);
  assert.match(html,/id="video-clear"/);
  assert.doesNotMatch(html,/id="video-region-source"|id="video-size"/);
  assert.doesNotMatch(js,/slider\.type="range"/);
  assert.match(html,/<dialog[^>]+id="video-api-dialog"/);
  assert.match(html,/<form id="video-api-form" class="mk-api-form">/);
  assert.match(js,/settingsDialog\.showModal\(\)/);
  assert.match(js,/settingsDialog\.addEventListener\("close"/);
  assert.match(js,/syncRegionSource\(\);formChanged\(\);redrawFrames\(\)/);
  assert.match(js,/f\.regionActive=resolutionMode==="region"&&regionFrame\(\)===f/);
});

test("video cards reuse image task layout, show playable preview and independent log",()=>{
  assert.match(js,/img-job-item video-job-item/);
  assert.match(js,/video-job-output/);
  assert.match(js,/b.onclick=\(\)=>void openMedia\(j\)/);
  assert.match(js,/taskAction\("编辑",\(\)=>void editTask\(jobs\.find\(x=>x\.id===j\.id\)\|\|j\)\)/);
  assert.match(js,/taskAction\("日志",\(\)=>openLog\(j\)\)/);
  assert.match(js,/action\(j,"delete_record"\)/);
  assert.match(html,/<dialog id="video-job-log"/);
});
test("task editing restores cropped frames and does not submit generation",()=>{
  const edit=section("  async function editTask(","  async function renderLog(");
  assert.match(edit,/fetchFrame\(j,"first"\)/);
  assert.match(edit,/fetchFrame\(j,"last"\)/);
  assert.match(edit,/j.editor\?\.prompt\|\|j.prompt/);
  assert.doesNotMatch(edit,/action:"submit"/);
  assert.match(edit,/initialRevision!==formRevision/);
});
test("video task filters share image task tabs and retain failed/unknown grouping",()=>{
  assert.match(html,/class="mk-category-tabs" id="video-job-tabs"/);
  const tabs=html.slice(html.indexOf('id="video-job-tabs"'),html.indexOf('id="video-task-list"'));
  assert.deepEqual([...tabs.matchAll(/data-filter="([^"]+)"/g)].map(x=>x[1]),["all","active","failed","completed","draft"]);
  assert.doesNotMatch(html,/id="video-filter"/);
  assert.match(js,/taskFilter=button.dataset.filter/);
  assert.match(js,/filter==="failed"&&!active.has\(j.status\)&&!\["completed","draft"\].includes\(j.status\)/);
});

test("region long edge selector lives in the main dimensions and tracks crop orientation",()=>{
  assert.match(html,/<select[^>]*id="video-region-width"/);
  assert.match(html,/<select[^>]*id="video-region-height"/);
  assert.match(js,/dim===longDim/);
  assert.match(js,/\[672,800,1024,1248,1536\]/);
  assert.doesNotMatch(js,/f\.tier/);
  const ctx={};vm.createContext(ctx);
  vm.runInContext(section("  function alignedSize(","  function regionFrame("),ctx);
  assert.equal(ctx.sizeForRegion({w:300,h:500},1536).value,"928x1536");
  assert.equal(ctx.sizeForRegion({w:500,h:300},672).value,"672x416");
});

test("R2V has ordered multi-image mode and no frame aliases",()=>{
  assert.match(html,/<option value="r2v">多图参考/);
  assert.match(html,/id="video-r2v-files"[^>]*multiple/);
  assert.equal([...html.matchAll(/id="video-r[1-9]-wrap"/g)].length,9);
  assert.match(js,/payload\.ref_images=r2vOrder\.map/);
  assert.match(js,/payload\.ref_image_size="match"/);
  assert.match(js,/j\.ref_count\|\|0/);
  assert.match(js,/if\(isR2v\(\)!==\(mode==="r2v"\)/);
});

test("R2V split layout exposes only first canvas, ordering and deletion controls",()=>{
  assert.match(html,/id="video-r2v-main-preview"/);
  assert.match(html,/id="video-r2v-grid"/);
  assert.doesNotMatch(html,/<option value="image">图生视频/);
  assert.match(js,/r2vOrder\.slice\(0,1\)/);
  assert.match(js,/r2vOrder=\[k,\.\.\.r2vOrder\.filter/);
  assert.match(js,/frames\[k\]\.regionChosen=false/);
  assert.match(js,/frames\[r2vOrder\[0\]\]===f/);
  assert.match(js,/btn\("删除",/);
});

test("video reference thumbnails open the shared viewer at the current ordered index",()=>{
  assert.match(js,/node\("button","video-r2v-thumb img-ref-open"\)/);
  assert.match(js,/MikuchinImageStudio\.showReferenceImages\(/);
  assert.match(js,/objectUrl:frames\[key\]\.img\.src/);
  assert.match(js,/r2vOrder\.indexOf\(k\)/);
});

test("first thumbnail preview is independent of disabled move-first control",()=>{
  assert.match(js,/tile\.querySelectorAll\("\.img-ref-buttons button"\)/);
  assert.doesNotMatch(js,/tile\.querySelectorAll\("button"\)/);
});
test("video draft save and activation are separate and drafts are excluded from failures",()=>{
  assert.match(html,/id="video-save-draft"/);
  assert.match(html,/data-filter="draft"/);
  assert.match(js,/action:"save_draft",id:ident,draft:snapshot/);
  assert.match(js,/if\(draftId===requestId\)payload\.draft_id=draftId/);
  assert.match(js,/draft_payload/);
  assert.match(js,/filter==="draft"&&j.status==="draft"/);
  assert.match(js,/!\["completed","draft"\].includes\(j.status\)/);
});

test("batch draft submission is explicit and freezes selected ids",()=>{
  assert.match(html,/id="video-queue-drafts"/);
  assert.match(js,/const ids=jobs.filter\(j=>j.status==="draft"\).map/);
  assert.match(js,/confirm\("按创建时间从早到晚提交 /);
  assert.match(js,/request\(api,\{action:"queue_drafts",ids\}\)/);
});
