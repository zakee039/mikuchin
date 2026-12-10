import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const source=readFileSync(new URL("../image-api-settings.js",import.meta.url),"utf8");
const html=readFileSync(new URL("../index.html",import.meta.url),"utf8");
test("billing type is independent of async and defaults to paid",()=>{
  assert.match(html,/name="mk-api-billing" value="paid" checked/);
  assert.match(html,/name="mk-api-billing" value="free"/);
  assert.match(source,/item\?\.billing_mode === "free" \? "free" : "paid"/);
  assert.match(source,/billing_mode: document\.querySelector\(/);
  assert.match(source,/supports_async: get\("mk-api-async"\)\.checked/);
});
