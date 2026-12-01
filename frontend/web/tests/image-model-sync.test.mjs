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
