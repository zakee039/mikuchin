import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const js=readFileSync(new URL("../image-random-batch.js",import.meta.url),"utf8");
const picker=readFileSync(new URL("../reference-library.js",import.meta.url),"utf8");
test("random batch entry and independent five-slot modal",()=>{
  assert.match(picker,/data-random-batch/);
  assert.match(picker,/dialog\.close\(\);\s*window\.MikuchinRandomBatch/);
  assert.match(js,/kinds=\["pose","portrait","costume","portrait2","costume2"\]/);
  assert.match(js,/random-slot-label">随机/);
  assert.match(js,/setSlot\(kind,blank\(\)\)/);
  assert.match(js,/isPortrait\(kind\)\?'<button/);
  assert.match(js,/class="st-btn st-btn--primary" data-create/);
  assert.match(js,/img-unified-parameters/);
});
test("submission uses immutable token snapshot, five slots, and a single POST",()=>{
  assert.match(js,/pending=\{action:"random_batch",protocol:5,request_id:token\(\)/);
  assert.match(js,/JSON\.stringify\(pending\)/);
  assert.match(js,/if\(!pending\)/);
  assert.match(js,/m\.billing_mode!=="free"&&!confirm/);
  assert.match(js,/slots:Object\.fromEntries\(kinds\.map/);
  assert.match(js,/strata_auto_retry:Number/);
});

test("filtered random confirms the current full results and two portrait uploads are independent",()=>{
  assert.match(picker,/!selected.size&&canRandom\(\)/);
  assert.match(js,/slots\[k\]\?\.empty\?\{empty:true\}/);
  assert.match(js,/field\("prompt"\)\.value=defaultPrompt/);
  assert.match(picker,/target.random\(randomSnapshot.filters,randomSnapshot.total\)/);
  assert.match(js,/slots\[k\]\?\.filters\?\{filters:slots\[k\]\.filters\}/);
  assert.match(js,/data-upload="portrait"/);
  assert.match(js,/data-upload="portrait2"/);
  assert.match(js,/random-batch-top/);
  assert.match(js,/uploading.size>0/);
});
