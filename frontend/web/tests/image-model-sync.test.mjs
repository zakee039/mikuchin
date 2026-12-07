import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";

const studio=readFileSync(new URL("../image-studio.js",import.meta.url),"utf8");
const dropdown=readFileSync(new URL("../dropdown.js",import.meta.url),"utf8");

test("programmatic model restoration updates native selection and label without firing change",()=>{
  const events=[];
  const select={value:"bottom",dispatchEvent(e){events.push(e.type);}};
  const ctx={current:"bottom",get:()=>select,Event,updateSubmitControls:()=>events.push("controls")};
  vm.createContext(ctx);
  const start=studio.indexOf("  function syncSelect(select)");
  const end=studio.indexOf("  function updateSubmitControls()",start);
  assert.ok(start>=0 && end>start);
  vm.runInContext(studio.slice(start,end),ctx);
  ctx.setCurrentModel("middle");
  assert.equal(ctx.current,"middle");
  assert.equal(select.value,"middle");
  assert.deepEqual(events,["mikuchin-select-sync","controls"]);
  assert.match(dropdown,/addEventListener\('mikuchin-select-sync',sync\)/);
});

test("catalog refresh, manual selection, reset and task restore share one selection setter",()=>{
  for(const expression of ["setCurrentModel(next.id)","setCurrentModel(id)","setCurrentModel(first.id)","setCurrentModel(target.id)"])
    assert.ok(studio.includes(expression),expression);
  assert.match(studio,/strata_image_profile: current/);
  assert.match(studio,/get\("img-model"\)\.value !== current/);
  assert.match(dropdown,/o\.value===option\.value&&!o\.disabled/);
});

test("only SDXL uses separate prompts; hidden prompts cannot affect Qwen or API requests",()=>{
  const values={"img-positive":"old positive","img-negative":"old negative","img-natural":"current visible description","img-steps":"8","img-upscale":"off","img-auto-retry":"0","img-seed":""};
  let selected={family:"sdxl"};
  const ctx={model:()=>selected,get:id=>({value:values[id]||"",checked:false}),currentSize:()=>({size:"1024x1024"}),defaultSteps:()=>8,current:"test",referenceMode:()=>"none",activeReferences:()=>[],chosenLora:"none"};
  vm.createContext(ctx);
  const predicate=studio.match(/  const usesPromptPair = .*?;/)[0];
  const body=studio.slice(studio.indexOf("  function formRequest()"),studio.indexOf("  async function jobCommand("));
  vm.runInContext(predicate+"\n"+body,ctx);
  assert.equal(ctx.formRequest().prompt,"old positive");
  assert.equal(ctx.formRequest().negative_prompt,"old negative");
  for(const family of ["api","qwen_turbo"]){
    selected={family};
    const r=ctx.formRequest();
    assert.equal(r.prompt,"current visible description");
    assert.equal(r.positive_prompt,"");
    assert.equal(r.negative_prompt,"");
  }
  assert.match(studio,/get\("img-prompt-pair"\)\.hidden = !showPair/);
  assert.match(dropdown,/#img-auto-retry,#img-standard-size/);
  assert.doesNotMatch(dropdown,/arrow\.textContent/);
});
