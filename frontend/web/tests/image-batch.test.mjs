import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";
const source=readFileSync(new URL("../image-studio.js",import.meta.url),"utf8");
const html=readFileSync(new URL("../index.html",import.meta.url),"utf8");
const css=readFileSync(new URL("../app.css",import.meta.url),"utf8");
test("batch panel has one toggle and fixed/batch desktop panels stretch equally",()=>{
  assert.equal((html.match(/id="img-batch-toggle"/g)||[]).length,1);
  assert.match(css,/\.img-reference-pair\{[^}]*align-items:stretch/);
  assert.match(source,/移除压缩包/);
  assert.match(source,/上传压缩包/);
  assert.match(source,/batchAssets\.slice\(0,batchAssets\.length>10\?9:10\)/);
  assert.match(source,/showReferenceImages\(shown,i\)/);
});
test("batch submit uses a single durable draft activation rather than a client loop",()=>{
  assert.match(source,/strata_batch_reference_assets:batchAssets\.slice\(\)/);
  assert.match(source,/action:"activate_batch",id:pendingBatchId/);
  assert.match(source,/pendingBatchId=currentDraftId/);
  assert.match(source,/batchAssets=Array\.isArray\(req\.strata_batch_reference_assets\)/);
});
test("model capacity and batch-only aspect ratios are checked before submission",()=>{
  const code=source.slice(source.indexOf("  function batchWarning()"),source.indexOf("  function renderBatch()"));
  let mode="multi";
  const ctx={batchAssets:[{w:80,h:60}],references:[],referenceMode:()=>mode,
    tr:(zh)=>zh,get:()=>({value:"fixed"}),model:()=>({family:"api"}),
    imageSizes:{studioDimensions:()=>({size:"1024x1024"})},fixedWidth:1024,fixedHeight:1024};
  vm.createContext(ctx);vm.runInContext(code,ctx);
  assert.equal(ctx.batchWarning(),"");
  mode="single";assert.equal(ctx.batchWarning(),"");
  ctx.references=[{}];assert.ok(ctx.batchWarning());
  mode="multi";ctx.references=Array(8).fill({});assert.ok(ctx.batchWarning());
  ctx.references=[];mode="none";assert.ok(ctx.batchWarning());
});
