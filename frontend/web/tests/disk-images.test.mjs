import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createHash,webcrypto} from "node:crypto";
import {createContext,runInContext} from "node:vm";
const source=readFileSync(new URL("../disk-images.js",import.meta.url),"utf8");
const functions=source.slice(source.indexOf("  function sha256Fallback("),source.indexOf("  async function authenticated("));
function context(crypto){
  const ctx=createContext({crypto,TextEncoder});
  runInContext(functions,ctx);
  return ctx;
}
test("HTTP SHA-256 fallback agrees with native SHA-256 across padding boundaries and UTF-8",async()=>{
  const plain=context(undefined),secure=context(webcrypto);
  const inputs=["","abc","Bearer test","Bearer 中文🔑",...Array.from({length:130},(_,i)=>"a".repeat(i)),"a".repeat(10000)];
  for(const str of inputs){
    const expected=createHash("sha256").update(str).digest("hex");
    assert.equal(plain.sha256Fallback(new TextEncoder().encode(str)),expected);
    if(str){
      assert.equal(await plain.identity({Authorization:str}),expected);
      assert.equal(await secure.identity({Authorization:str}),expected);
    }
  }
  assert.equal(await plain.identity({}),null);
  assert.notEqual(await plain.identity({Authorization:"Bearer a"}),await plain.identity({Authorization:"Bearer b"}));
});
