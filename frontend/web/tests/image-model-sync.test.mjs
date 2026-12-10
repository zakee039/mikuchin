import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";
import materialSelection from "../reference-selection.js";

const studio=readFileSync(new URL("../image-studio.js",import.meta.url),"utf8");
const dropdown=readFileSync(new URL("../dropdown.js",import.meta.url),"utf8");

test("programmatic model restoration updates native selection and label without firing change",()=>{
  const events=[];
  const make=()=>({value:"",options:[],dispatchEvent(e){events.push(e.type);},replaceChildren(...options){this.options=options;}});
  const service=make(),select=make(),catalog=[
    {id:"bottom",family:"api",service_id:"one",service_name:"One",model:"first",available:true},
    {id:"middle",family:"api",service_id:"two",service_name:"Two",model:"second",available:true},
    {id:"third",family:"api",service_id:"two",service_name:"Two",model:"third",available:true}
  ];
  const ctx={current:"bottom",catalog,model(){return catalog.find(m=>m.id===ctx.current);},get:id=>id==="img-service"?service:select,Event,Option:class{constructor(textContent,value){this.textContent=textContent;this.value=value;}},updateSubmitControls:()=>events.push("controls")};
  vm.createContext(ctx);
  const start=studio.indexOf("  function syncSelect(select)");
  const end=studio.indexOf("  function updateSubmitControls()",start);
  assert.ok(start>=0 && end>start);
  vm.runInContext(studio.slice(start,end),ctx);
  ctx.setCurrentModel("middle");
  assert.equal(ctx.current,"middle");
  assert.equal(service.value,"two");
  assert.equal(select.value,"middle");
  assert.deepEqual(Array.from(select.options,o=>o.value),["middle","third"]);
  assert.deepEqual(events,["mikuchin-select-sync","mikuchin-select-sync","controls"]);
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
  const ctx={model:()=>selected,get:id=>({value:values[id]||"",checked:false}),draftSize:()=>({size:"1024x1024"}),defaultSteps:()=>8,current:"test",referenceMode:()=>"none",activeReferences:()=>[],chosenLora:"none"};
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

test("material text is derived from the currently used references, not an editable extra text area",()=>{
  const values={"img-natural":"scene","img-resolution-mode":"fixed","img-resolution-long-edge":"1024","img-upscale":"off"};
  let refs=[{assetId:"one",name:"pose",materialPrompt:"姿势参考：坐姿"},{assetId:"two",name:"clothes",materialPrompt:"服装参考：蓝色"}];
  const ctx={materialSelection,model:()=>({family:"api"}),get:id=>({value:values[id]||"",checked:false}),draftSize:()=>({size:"1024x1024"}),defaultSteps:()=>8,current:"test",referenceMode:()=>"multi",activeReferences:()=>refs,chosenLora:"none"};
  vm.createContext(ctx);
  vm.runInContext(studio.match(/  const usesPromptPair = .*?;/)[0]+"\n"+studio.slice(studio.indexOf("  function formRequest()"),studio.indexOf("  async function jobCommand(")),ctx);
  assert.equal(ctx.formRequest().prompt,"scene\n\n姿势参考：坐姿\n服装参考：蓝色");
  assert.equal(ctx.formRequest().strata_reference_assets[1].material_prompt,"服装参考：蓝色");
  refs=refs.slice(1);
  assert.equal(ctx.formRequest().prompt,"scene\n\n服装参考：蓝色");
  refs=[];
  assert.equal(ctx.formRequest().prompt,"scene");
});
