import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";
const source=readFileSync(new URL("../image-studio.js",import.meta.url),"utf8");
const html=readFileSync(new URL("../index.html",import.meta.url),"utf8");

test("queue controls are real buttons and use complete server snapshot",()=>{
  for(const id of ["img-job-pause-all","img-job-retry-failed"]) {
    assert.match(html,new RegExp('<button[^>]*id="'+id+'"'));
    assert.ok(source.includes('get("'+id+'").addEventListener("click"'));
  }
  assert.match(source,/allRetryIds=Array\.isArray\(data\.retry_ids\)/);
  assert.match(source,/const ids=allRetryIds\.slice\(\)/);
  assert.match(source,/jobCommand\(pause\?\{action\}:\{action,ids\}\)/);
  assert.match(source,/job\.phase==="已暂停"/);
});
test("bulk operations use one command and report partial capacity without replay",async()=>{
  const commands=[],toasts=[],buttons={},records=new Map([["one",{kind:"generate",state:"running"}]]);
  const c={taskRecords:records,activeJob:j=>j.state==="running",
    get:id=>buttons[id]??=( {disabled:false}),tr:zh=>zh,confirm:()=>true,
    jobCommand:async body=>{commands.push(JSON.parse(JSON.stringify(body)));return body.action==="pause_all"?{paused:1,active:0}:{retried:2,remaining:1,invalid:0,finishing:0};},
    jobListRequest:null,jobListLoading:false,refreshImageJobs:async()=>{},
    toast:(...args)=>toasts.push(args)};
  vm.createContext(c);
  vm.runInContext(source.slice(source.indexOf("  let allRetryIds="),source.indexOf("  const taskPageSize=")),c);
  vm.runInContext('allRetryIds=["id1","id2","id3"];',c);
  await c.bulkJobAction("retry_failed");
  assert.deepEqual(commands,[{action:"retry_failed",ids:["id1","id2","id3"]}]);
  assert.equal(toasts[0][0],"warn");
  await c.bulkJobAction("pause_all");
  assert.deepEqual(commands[1],{action:"pause_all"});
});
