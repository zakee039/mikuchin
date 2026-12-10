import assert from "node:assert/strict";
import {test} from "node:test";
import selection from "../reference-selection.js";
const {typeOf,toggle,merge}=selection;
const pose={id:"p",type:"pose"}, pose2={id:"p2",type:"pose"}, costume={id:"c",type:"costume"}, portrait={id:"face",type:"portrait"};

test("same-category latest click replaces previous across picker pages",()=>{
  let selected=toggle([],pose);
  selected=toggle(selected,costume);
  selected=toggle(selected,pose2);
  assert.deepEqual(selected,[costume,pose2]);
  selected=toggle(selected,portrait);
  assert.deepEqual(selected,[costume,pose2,portrait]);
  assert.deepEqual(toggle(selected,pose2),[costume,portrait]);
  assert.deepEqual(toggle([pose],pose2,true),[pose2]);
});
test("replacement is capacity-neutral at full capacity and preserves first slot and uploads",()=>{
  const manual={id:"upload",name:"portrait.png"}, old={id:"old",materialType:"pose",materialPrompt:"姿势参考：old"};
  const previous=[old,manual,costume,portrait,...Array.from({length:4},(_,i)=>({id:"upload"+i}))];
  const incoming={id:"new",materialType:"pose",materialPrompt:"姿势参考：new"};
  const next=merge(previous,[incoming]);
  assert.equal(next.length,8);
  assert.equal(next[0],incoming);
  assert.equal(next[1],manual);
  assert.ok(!next.some(x=>x.materialPrompt==="姿势参考：old"));
  assert.deepEqual(previous.slice(0,2),[old,manual]);
});
test("legacy typed prompts are recognized; untyped files never guessed from names",()=>{
  assert.equal(typeOf({material_prompt:"服装参考：old"}),"costume");
  assert.equal(typeOf({materialPrompt:"人像参考：old"}),"portrait");
  assert.equal(typeOf({name:"姿势参考.png"}),"");
  assert.equal(typeOf({material_type:"portrait"}),"portrait");
  const old=[{id:"1",material_prompt:"姿势参考：1"},{id:"2",material_prompt:"姿势参考：2"},costume];
  assert.deepEqual(merge(old,[pose2]),[pose2,costume]);
});
