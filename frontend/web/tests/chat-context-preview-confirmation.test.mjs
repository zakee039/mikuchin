import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {readFileSync} from "node:fs";
const app=readFileSync(new URL("../app.js",import.meta.url),"utf8");
const html=readFileSync(new URL("../index.html",import.meta.url),"utf8");
const service=readFileSync(new URL("../image-api-settings.js",import.meta.url),"utf8");
const viewer=readFileSync(new URL("../chat-image-viewer.js",import.meta.url),"utf8");
const viewerCss=readFileSync(new URL("../chat-image-viewer.css",import.meta.url),"utf8");

test("stateless and ordinary modes both preserve this session's complete history",()=>{
 const a=app.slice(app.indexOf("async function streamInto("),app.indexOf("// ------------------------------------------------------------------ tools"));
 const b=app.slice(app.indexOf("async function submitModelToolTurn("),app.indexOf("function confirmNativePaidImage("));
 assert.match(a,/const assembledMessages=history/);
 assert.match(b,/const context=history/);
 assert.match(b,/const roleSystem=stateless \? null/);
 assert.doesNotMatch(a,/filter\(x=>x\.role==="user"\)\.at\(-1\)/);
 assert.doesNotMatch(b,/history\.filter\(x => x\.role === "user"\)\.at\(-1\)/);
});
test("Miku follow-up retains prior user subject plus actual image tool prompt",()=>{
 const part=app.slice(app.indexOf("function apiMessages()"),app.indexOf("function setBusy("));
 const messages=[
   {role:"user",text:"生成一张初音未来的真人图"},
   {role:"assistant",text:"这张初音未来真人图已经生成",reasoning:"",
    tools:[{id:"call_abc",name:"generate_image",round:1,at:0,state:"done",
      arguments:{prompt:"Hatsune Miku, realistic turquoise twin-tails"},
      result:"Image generation succeeded. Image is available in conversation."}]},
   {role:"user",text:"再生成一张二次元的"},
   {role:"assistant",text:"",tools:null}
 ];
 const context={messages,busy:{msg:messages[3]},userText:m=>m.text};
 vm.runInNewContext(part,context);
 const sent=context.apiMessages();
 assert.deepEqual(Array.from(sent.map(m=>m.role)),["user","assistant","tool","assistant","user"]);
 assert.match(sent[0].content,/初音未来/);
 assert.match(sent[1].tool_calls[0].function.arguments,/Hatsune Miku/);
 assert.equal(sent.at(-1).content,"再生成一张二次元的");
});
test("online API form has OFF-by-default chat-only confirmation",()=>{
 assert.match(html,/id="mk-api-chat-confirm"/);
 assert.match(html,/仅在聊天中模型调用此 API 生图时生效/);
 assert.match(service,/chat_confirm_each_call: get\("mk-api-chat-confirm"\)\.checked/);
 assert.match(service,/item\?\.chat_confirm_each_call === true/);
});
test("chat preview offers download and close only, no gallery operations",()=>{
 const section=html.slice(html.indexOf('id="chat-image-viewer"'),
                          html.indexOf('id="toasts"'));
 const actions=Array.from(section.matchAll(/<button\b/g));
 assert.equal(actions.length,2);
 assert.match(section,/id="chat-image-viewer-download"/);
 assert.match(section,/id="chat-image-viewer-close"/);
 assert.doesNotMatch(section,/删除|编辑|前一张|后一张|放大|超分/);
 assert.match(viewer,/MikuchinSecureImages/);
 assert.match(viewer,/secure\.load\(img,path\)/);
 assert.match(viewer,/secure\.prefetch\(path\)/);
 assert.match(viewer,/URL\.revokeObjectURL/);
 assert.match(viewerCss,/chat-image-viewer\[hidden\]/);
 const render=app.slice(app.indexOf("function answerHtml("),app.indexOf("function onTool("));
 assert.match(render,/data-native-image-preview/);
 assert.doesNotMatch(render,/data-native-image-download/);
});

test("native completed history has structured result, original prompt and no private image filename",()=>{
 const part=app.slice(app.indexOf("function apiMessages()"),app.indexOf("function setBusy("));
 const turn="b".repeat(32), image="c".repeat(32)+".png";
 const tool={id:"call_native",name:"generate_image",native_turn_id:turn,
   round:1,at:0,state:"done",image_file:image,arguments:{prompt:"Miku in a blue coat",use_character_reference:true},result:"Done"};
 const messages=[{role:"user",text:"draw Miku"},{role:"assistant",text:"Done!",tools:[tool]},
   {role:"user",text:"another one"}];
 const context={messages,busy:null,userText:m=>m.text};
 vm.runInNewContext(part,context);
 const sent=context.apiMessages(), result=JSON.parse(sent.find(m=>m.role==="tool").content);
 assert.equal(result.status,"succeeded");
 assert.equal(result.prompt,"Miku in a blue coat");
 assert.equal(result.image_available_in_history,true);
 assert.equal(result.use_character_reference,true);
 assert.equal(sent.find(m=>m.role==="assistant").tool_calls[0].id,"call_native");
 assert.ok(!JSON.stringify(sent).includes(image));
 assert.equal(tool.result,"Done");
});

test("pending background image is not a completed tool exchange and is not duplicated after delivery",()=>{
 const part=app.slice(app.indexOf("function apiMessages()"),app.indexOf("function setBusy("));
 const turn="b".repeat(32),image="c".repeat(32)+".png";
 const tool={id:"call_native",name:"edit_image",native_turn_id:turn,round:null,
   state:"running",arguments:{instruction:"shorter hair"},result:"Working"};
 const parent={role:"assistant",text:"Working",native_tool_state:"running",tools:[tool]};
 const messages=[{role:"user",text:"edit it"},parent,{role:"user",text:"wait"}];
 const context={messages,busy:null,userText:m=>m.text};
 vm.runInNewContext(part,context);
 let sent=context.apiMessages();
 assert.equal(sent.filter(m=>m.role==="tool").length,0);
 assert.match(sent[1].content,/"status":"pending"/);
 assert.match(sent[1].content,/shorter hair/);
 parent.native_tool_state="vision_done";
 tool.state="done";tool.image_file=image;
 messages.push({role:"assistant",text:"Finished",native_completion_of:turn,tools:[{...tool,round:1,at:0}]});
 sent=context.apiMessages();
 assert.equal(sent.filter(m=>m.role==="tool").length,1);
 assert.doesNotMatch(sent[1].content,/Historical image task status/);
 const result=JSON.parse(sent.find(m=>m.role==="tool").content);
 assert.equal(result.instruction,"shorter hair");
 assert.equal(result.edited_previous,true);
});

test("unknown, failed and MCP history do not become successful native images",()=>{
 const part=app.slice(app.indexOf("function apiMessages()"),app.indexOf("function setBusy("));
 const context={messages:[],busy:null,userText:m=>m.text};
 vm.runInNewContext(part,context);
 const ordinary={name:"generate_image",state:"done",result:"MCP result"};
 assert.equal(context.nativeImageHistoryResult(ordinary),ordinary.result);
 for(const [tool,status] of [
   [{native_turn_id:"a".repeat(32),name:"edit_image",state:"error",image_file:"b".repeat(32)+".png",result:"failed"},"failed"],
   [{native_turn_id:"a".repeat(32),name:"generate_image",state:"done",result:"missing image"},"unknown"]
 ]) {
   const result=JSON.parse(context.nativeImageHistoryResult(tool));
   assert.equal(result.status,status);
   assert.equal(result.image_available_in_history,false);
   assert.doesNotMatch(JSON.stringify(result),/missing image/);
 }
});

test("queue, visual failure and error UI prose stay out of subsequent model history",()=>{
 const part=app.slice(app.indexOf("function apiMessages()"),app.indexOf("function setBusy("));
 const turn="a".repeat(32), other="b".repeat(32), third="c".repeat(32), img="d".repeat(32)+".png";
 const queue="哎呀，看来xx的生图任务又在排队了呢，xx别急。";
 const vision="图片已生成，但视觉理解暂未完成。";
 const fail="抱歉，图片服务出现网络错误，请重试。";
 const gen={id:"call_1",native_turn_id:turn,name:"generate_image",state:"done",
    image_file:img,round:null,arguments:{prompt:"a girl in a blue coat"},result:vision};
 const messages=[
   {role:"user",text:"画一个穿蓝色外套的女孩"},
   {role:"assistant",native_turn_id:turn,native_tool_state:"vision_failed",text:queue,tools:[gen]},
   {role:"assistant",native_completion_of:turn,text:vision,tools:[{...gen,round:1}]},
   {role:"user",text:"再来一张"},
   {role:"assistant",native_tool_state:"running",text:queue,tools:[{id:"call_2",native_turn_id:other,name:"generate_image",state:"running",arguments:{prompt:"a girl beside a lake"},result:queue}]},
   {role:"assistant",native_tool_state:"image_failed",text:fail,tools:[{id:"call_3",native_turn_id:third,name:"edit_image",state:"error",arguments:{instruction:"shorter hair"},error_category:"timeout",result:fail}]},
   {role:"assistant",native_completion_of:third,text:fail},
   {role:"assistant",native_tool_state:"text_done",text:"也可以考虑暖色背景"},
   {role:"user",text:"那试试"}
 ];
 const context={messages,busy:null,userText:m=>m.text};
 vm.runInNewContext(part,context);
 const sent=context.apiMessages(), serialized=JSON.stringify(sent);
 for(const prose of [queue,vision,fail])assert.ok(!serialized.includes(prose));
 assert.ok(serialized.includes("也可以考虑暖色背景"));
 assert.ok(serialized.includes("a girl in a blue coat"));
 assert.ok(serialized.includes("a girl beside a lake"));
 assert.ok(serialized.includes("shorter hair"));
 assert.equal(sent.filter(m=>m.role==="tool").length,1);
 const result=JSON.parse(sent.find(m=>m.role==="tool").content);
 assert.equal(result.status,"succeeded");
 assert.equal(result.visual_feedback_status,"failed");
 assert.ok(sent.some(m=>m.content?.includes?.('"status":"pending"')));
 assert.ok(sent.some(m=>m.content?.includes?.('"error_category":"timeout"')));
 assert.equal(messages[1].text,queue);
 assert.equal(messages[2].text,vision);
});
