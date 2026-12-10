import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const js=readFileSync(new URL("../image-random-batch.js",import.meta.url),"utf8");
const picker=readFileSync(new URL("../reference-library.js",import.meta.url),"utf8");
test("random batch entry and independent three-slot modal",()=>{
  assert.match(picker,/data-random-batch/);
  assert.match(picker,/dialog\.close\(\);\s*window\.MikuchinRandomBatch/);
  assert.match(js,/kinds=\["pose","costume","portrait"\]/);
  assert.match(js,/random-slot-label">随机/);
  assert.match(js,/setSlot\(kind,null\)/);
  assert.match(js,/kind==="portrait"\?'<button/);
  assert.match(js,/class="st-btn st-btn--primary" data-create/);
  assert.match(js,/img-unified-parameters/);
});
test("submission uses immutable token snapshot, three slots, and a single POST",()=>{
  assert.match(js,/pending=\{action:"random_batch",request_id:token\(\)/);
  assert.match(js,/JSON\.stringify\(pending\)/);
  assert.match(js,/if\(!pending\)/);
  assert.match(js,/m\.billing_mode!=="free"&&!confirm/);
  assert.match(js,/slots:Object\.fromEntries\(kinds\.map/);
  assert.match(js,/strata_auto_retry:Number/);
});
