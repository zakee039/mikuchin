"use strict";
(() => {
  const get=id=>document.getElementById(id), api="v1/mikuchin/video-jobs", config="v1/mikuchin/video-api-service";
  const active=new Set(["queued","submitting","polling","downloading"]);
  const labels={queued:"排队中",submitting:"提交中",polling:"生成中",downloading:"下载中",completed:"成功",failed:"失败",unknown:"结果待确认",poll_failed:"查询失败",download_failed:"下载失败"};
  const form=get("video-form"), settings=get("video-api-form"), list=get("video-task-list"), dialog=get("video-player-dialog"), player=get("video-player");
  let service={}, jobs=[], timer=null, pendingId=null, frames={first:null,last:null}, refSeq={first:0,last:0}, submitting=false, fetching=false, visible=false, settingSeq=0, mediaUrl=null, mediaAbort=null, mediaSeq=0, mediaId=null;
  function node(tag,cls,txt){const el=document.createElement(tag);if(cls)el.className=cls;if(txt!==undefined)el.textContent=txt;return el;}
  function btn(label,fn){const b=node("button","st-btn st-btn--secondary",label);b.type="button";b.onclick=fn;return b;}
  async function request(path,body){
    const opts={headers:headers(body!==undefined),cache:"no-store"};
    if(body!==undefined){opts.method="POST";opts.body=JSON.stringify(body);}
    const r=await fetch(path,opts);let data;
    try{data=await r.json();}catch{data={};}
    if(!r.ok)throw Error(data.error?.message||"HTTP "+r.status);
    return data;
  }
  let services=[],editing=null;
  const model=get("video-model");
  const settingsDialog=get("video-api-dialog");
  let resolutionMode="fixed",formRevision=0;
  const resolutionButtons=[...form.querySelectorAll("[data-video-resolution]")];
  function setResolutionMode(mode){
    if(submitting||!["fixed","custom","region"].includes(mode))return;
    if(mode==="region"&&get("video-mode").value==="text")return;
    resolutionMode=mode;
    dimensionsChanged();
  }
  for(const button of resolutionButtons)button.onclick=()=>setResolutionMode(button.dataset.videoResolution);
  function alignedSize(w,h){
    if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)return null;
    w=Math.max(32,Math.round(w/32)*32);h=Math.max(32,Math.round(h/32)*32);
    if(w>4096||h>4096||w*h>9000000)return null;
    return {w,h,value:w+"x"+h};
  }
  function sizeForRegion(rect,long){
    if(!rect||rect.w<=0||rect.h<=0||![800,1024,1248].includes(long))return null;
    return rect.w>=rect.h?alignedSize(long,long*rect.h/rect.w):alignedSize(long*rect.w/rect.h,long);
  }
  function regionFrame(){return frames[get("video-region-source").value];}
  function visibleFrames(){
    const mode=get("video-mode").value;
    return ["first","last"].filter(which=>mode!=="text"&&(which==="first"||mode==="frames")&&frames[which]);
  }
  function syncRegionSource(){
    const el=get("video-region-source"),prev=el.value,available=visibleFrames();
    el.replaceChildren();
    if(!available.length)el.append(new Option("请上传参考图",""));
    for(const which of available)el.append(new Option(which==="first"?"首帧":"尾帧",which));
    if(available.includes(prev))el.value=prev;
    el.disabled=submitting||available.length<2;
  }
  function currentSize(){
    const mode=resolutionMode;
    if(mode==="region"){
      const f=regionFrame();
      return f?sizeForRegion(f.intent,Number(get("video-region-long").value)):null;
    }
    if(mode==="custom")return alignedSize(Number(get("video-width").value),Number(get("video-height").value));
    const [w,h]=get("video-size").value.split("x").map(Number);
    return alignedSize(w,h);
  }
  function audioControls(){
    const enabled=get("video-audio-enabled").checked;
    get("video-audio-description").hidden=!enabled;
    get("video-music-wrap").hidden=!enabled;
  }
  for(const id of ["video-audio-enabled","video-music"])get(id).addEventListener("change",()=>{audioControls();formChanged();});
  audioControls();
  function state(){
    const mode=get("video-mode").value;
    const size=currentSize();
    get("video-resolved-size").value=size?size.w+" × "+size.h:"—";
    for(const b of resolutionButtons){b.setAttribute("aria-pressed",String(b.dataset.videoResolution===resolutionMode));b.disabled=submitting||(b.dataset.videoResolution==="region"&&mode==="text");}
    get("video-custom-result").textContent=size?"实际提交："+size.w+" × "+size.h+"（32 倍对齐）":"请输入有效宽高（对齐后每边不超过 4096，总像素不超过 900 万）";
    get("video-region-result").textContent=size?"实际提交："+size.w+" × "+size.h+" · 在基准图上拖出范围，框内平移、滚轮缩放，松开后自动吸附。":"请先上传首帧或尾帧；纯文生视频请选其他分辨率。";
    service=services.find(s=>s.id===model.value)||{};
    get("video-submit").disabled=submitting||editBusy||!service.has_key||!currentSize()||(mode==="image"&&!frames.first)||(mode==="frames"&&!frames.first&&!frames.last);
    for(const el of form.querySelectorAll("input,textarea,select,.video-crop-tools button,#video-reference-clear,#video-last-clear"))el.disabled=submitting;
    get("video-pick-reference").disabled=submitting;
    get("video-region-source").disabled=submitting||visibleFrames().length<2;
  }
  function setServices(data){
    const selected=model.value||store.get("video-service-id","");
    services=data.services||[];
    model.replaceChildren();
    if(!services.length)model.append(new Option("尚未配置视频 API",""));
    for(const item of services)model.append(new Option(item.name+" · "+item.model,item.id));
    if(services.some(x=>x.id===selected))model.value=selected;
    model.dispatchEvent(new Event("mikuchin-select-sync"));
    state();
  }
  async function refreshService(){
    try{setServices(await request(config));}
    catch(e){get("video-submit-status").textContent=e.message;}
  }
  function proxyControls(){get("video-api-proxy-wrap").hidden=!get("video-api-proxy").checked;}
  function renderServices(){
    const host=get("video-api-list");host.replaceChildren();
    if(!services.length)host.append(node("p","muted small","暂无 API 服务"));
    for(const item of services){
      const row=node("div","mk-api-item"),info=node("div","mk-api-item-info");
      info.append(node("strong","",item.name),node("span","muted small",item.model+(item.proxy?" · 代理":" · 直连")));
      const edit=btn("编辑",()=>openSettings(item)),del=btn("删除",async()=>{
        if(!confirm("删除视频 API 服务？"))return;
        try{await request(config,{action:"delete",id:item.id});await refreshSettings();}catch(e){toast("error","删除失败",e.message);}
      });
      row.append(info,edit,del);host.append(row);
    }
  }
  function openSettings(s={}){
    editing=s.id||null;get("video-api-title").textContent=editing?"编辑 API 服务":"添加 API 服务";
    if(!settingsDialog.open)settingsDialog.showModal();
    get("video-api-name").value=s.name||"";
    get("video-api-base").value=s.base_url||"";
    get("video-api-model").value=s.model||"";
    get("video-api-key").value="";
    get("video-api-proxy").checked=!!s.proxy;
    get("video-api-proxy-url").value=s.proxy_url||"";
    get("video-api-models").replaceChildren();get("video-api-models").hidden=true;settingSeq++;
    get("video-api-discover").disabled=false;
    get("video-api-status").textContent=s.has_key?"已配置密钥":"";
    proxyControls();get("video-api-name").focus();
  }
  async function refreshSettings(){
    try{setServices(await request(config));renderServices();}
    catch(e){get("video-api-list").textContent=e.message;}
  }
  get("video-api-add").onclick=()=>openSettings();
  function closeSettings(){if(!get("video-api-save").disabled)settingsDialog.close();}
  get("video-api-cancel").onclick=get("video-api-close").onclick=closeSettings;
  settingsDialog.addEventListener("cancel",e=>{if(get("video-api-save").disabled)e.preventDefault();});
  settingsDialog.addEventListener("close",()=>{settingSeq++;get("video-api-key").value="";editing=null;});
  get("video-api-proxy").onchange=proxyControls;
  const configPayload=()=>({id:editing,name:get("video-api-name").value,base_url:get("video-api-base").value,model:get("video-api-model").value,api_key:get("video-api-key").value,proxy:get("video-api-proxy").checked,proxy_url:get("video-api-proxy-url").value});
  get("video-api-models").onchange=()=>{const value=get("video-api-models").value;if(value)get("video-api-model").value=value;};
  for(const field of ["video-api-base","video-api-key","video-api-proxy","video-api-proxy-url"])get(field).addEventListener("input",()=>{settingSeq++;get("video-api-models").hidden=true;get("video-api-models").replaceChildren();get("video-api-discover").disabled=false;});
  get("video-api-discover").onclick=async()=>{
    const b=get("video-api-discover"),seq=++settingSeq;b.disabled=true;get("video-api-status").textContent="正在获取模型…";
    try{
      const data=await request(config,{...configPayload(),action:"discover"});
      if(seq!==settingSeq)return;
      const models=data.models||[],dl=get("video-api-models");dl.replaceChildren();
      dl.add(new Option("选择探测到的模型…",""));
      for(const m of models)dl.add(new Option(m.id,m.id));
      dl.hidden=!models.length;
      const current=get("video-api-model").value;
      if(models.some(m=>m.id===current))dl.value=current;
      get("video-api-status").textContent=models.length?"已获取 "+models.length+" 个模型，请选择或手动填写 ID":"未返回模型，请手动填写 ID";
    }catch(e){if(seq===settingSeq)get("video-api-status").textContent=e.message;}
    finally{if(seq===settingSeq)b.disabled=false;}
  };
  settings.onsubmit=async e=>{
    e.preventDefault();
    const b=get("video-api-save");b.disabled=true;
    try{
      const data=await request(config,configPayload());
      setServices(data);renderServices();settingsDialog.close();get("video-api-key").value="";
      toast("success","视频服务已保存");
    }catch(e){get("video-api-status").textContent=e.message;}
    finally{b.disabled=false;}
  };
  function formChanged(){formRevision++;pendingId=null;get("video-submit-status").textContent="等待生成";}
  model.onchange=()=>{store.set("video-service-id",model.value);formChanged();state();};
  for(const id of ["video-prompt","video-audio","video-seconds"])get(id).addEventListener("input",formChanged);
  function redrawFrames(){for(const which of visibleFrames())drawCrop(which);state();}
  function dimensionsChanged(){
    const mode=resolutionMode;
    get("video-fixed-control").hidden=mode!=="fixed";
    get("video-resolved-size").hidden=mode==="fixed";
    get("video-custom").hidden=mode!=="custom";
    get("video-region").hidden=mode!=="region";
    syncRegionSource();formChanged();redrawFrames();
  }
  get("video-size").onchange=dimensionsChanged;
  get("video-width").oninput=get("video-height").oninput=dimensionsChanged;
  get("video-region-source").onchange=get("video-region-long").onchange=()=>{formChanged();redrawFrames();};
  function modeChanged(){
    const mode=get("video-mode").value;
    get("video-frame-grid").hidden=mode==="text";
    get("video-reference-wrap").hidden=mode==="text";
    get("video-last-wrap").hidden=mode!=="frames";
    syncRegionSource();
    if(mode==="text"&&resolutionMode==="region")resolutionMode="fixed";
    dimensionsChanged();
  }
  get("video-mode").onchange=modeChanged;
  const frameIds=which=>which==="first"?["video-reference","video-reference-preview","video-reference-clear"]:["video-last","video-last-preview","video-last-clear"];
  function fitRegion(rect,width,height,size){
    const ratio=size.w/size.h;
    const cx=rect.x+rect.w/2,cy=rect.y+rect.h/2;
    const w=Math.min(rect.w,rect.h*ratio,2*Math.min(cx,width-cx),2*Math.min(cy,height-cy)*ratio);
    const h=w/ratio;
    return {x:cx-w/2,y:cy-h/2,w,h};
  }
  function cropRect(f,size){
    if(f.intent&&f.regionActive)return fitRegion(f.intent,f.img.naturalWidth,f.img.naturalHeight,size);
    const w=f.img.naturalWidth,h=f.img.naturalHeight,r=size.w/size.h;
    const cw=Math.min(w,h*r)/f.zoom,ch=cw/r;
    f.cx=Math.max(cw/(2*w),Math.min(1-cw/(2*w),f.cx));
    f.cy=Math.max(ch/(2*h),Math.min(1-ch/(2*h),f.cy));
    return {x:f.cx*w-cw/2,y:f.cy*h-ch/2,w:cw,h:ch};
  }
  function drawCrop(which){
    const f=frames[which],size=currentSize();if(!f)return;
    f.regionActive=resolutionMode==="region"&&regionFrame()===f;
    if(f.regionActive&&!f.regionInitialized){f.regionInitialized=true;f.redraw=true;f.reselect.setAttribute("aria-pressed","true");}
    f.reselect.hidden=!f.regionActive;
    f.canvas.classList.toggle("video-free-crop",f.regionActive);
    if(!size){f.canvas.getContext("2d").drawImage(f.img,0,0,f.canvas.width,f.canvas.height);f.info.textContent="请选择有效分辨率";return;}
    const canvas=f.canvas,im=f.img,r=f.drawing||cropRect(f,size),ctx=canvas.getContext("2d");
    const sx=canvas.width/im.naturalWidth,sy=canvas.height/im.naturalHeight,x=r.x*sx,y=r.y*sy,w=r.w*sx,h=r.h*sy;
    ctx.drawImage(im,0,0,canvas.width,canvas.height);
    ctx.fillStyle="rgba(0,0,0,.52)";ctx.fillRect(0,0,canvas.width,y);ctx.fillRect(0,y,x,h);ctx.fillRect(x+w,y,canvas.width-x-w,h);ctx.fillRect(0,y+h,canvas.width,canvas.height-y-h);
    ctx.strokeStyle="#39C5BB";ctx.lineWidth=2;ctx.strokeRect(x,y,w,h);
    ctx.strokeStyle="rgba(255,255,255,.7)";ctx.lineWidth=1;ctx.beginPath();
    for(const n of [1/3,2/3]){ctx.moveTo(x+w*n,y);ctx.lineTo(x+w*n,y+h);ctx.moveTo(x,y+h*n);ctx.lineTo(x+w,y+h*n);}ctx.stroke();
    f.info.textContent=size.w+" × "+size.h;
    if(f.regionActive){ctx.fillStyle="#39C5BB";for(const px of [x,x+w])for(const py of [y,y+h])ctx.fillRect(px-3,py-3,6,6);}
    f.slider.value=f.regionActive?Math.min(5,Math.max(1,Math.min(im.naturalWidth/f.intent.w,im.naturalHeight/f.intent.h))):f.zoom;
  }
  async function setFrame(which,raw){
    const seq=++refSeq[which],ids=frameIds(which),im=new Image();
    im.src=raw;await im.decode();
    if(seq!==refSeq[which])return;
    if(im.naturalWidth*im.naturalHeight>16000000)throw Error("图片像素过大");
    const host=get(ids[1]),canvas=node("canvas"),scale=Math.min(1,720/im.naturalWidth,380/im.naturalHeight);
    canvas.width=Math.max(1,Math.round(im.naturalWidth*scale));canvas.height=Math.max(1,Math.round(im.naturalHeight*scale));
    canvas.tabIndex=0;canvas.setAttribute("aria-label","裁剪框，方向键移动，滑块缩放");
    const tools=node("div","video-crop-tools"),slider=node("input"),info=node("span","muted small");
    slider.type="range";slider.min=1;slider.max=5;slider.step=.025;slider.value=1;slider.setAttribute("aria-label","裁剪缩放");
    const W=im.naturalWidth,H=im.naturalHeight;
    const f={img:im,canvas,slider,info,zoom:1,cx:.5,cy:.5,intent:{x:0,y:0,w:W,h:H},regionActive:false,redraw:false,drawing:null};frames[which]=f;
    const bound=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));
    const point=e=>{const rect=canvas.getBoundingClientRect();return {x:bound((e.clientX-rect.left)/rect.width*W,0,W),y:bound((e.clientY-rect.top)/rect.height*H,0,H)};};
    const moveIntent=(base,dx,dy)=>{f.intent={...base,x:bound(base.x+dx,0,W-base.w),y:bound(base.y+dy,0,H-base.h)};};
    const changed=()=>{formChanged();redrawFrames();};
    const scaleIntent=factor=>{
      const r=f.intent,cx=r.x+r.w/2,cy=r.y+r.h/2;
      const limit=Math.min(2*Math.min(cx,W-cx)/r.w,2*Math.min(cy,H-cy)/r.h);
      const k=Math.min(limit,Math.max(Math.min(1,8/Math.min(r.w,r.h)),factor));
      if(k>0)f.intent={x:cx-r.w*k/2,y:cy-r.h*k/2,w:r.w*k,h:r.h*k};
    };
    const changeZoom=z=>{
      if(submitting)return;
      if(f.regionActive){const current=Math.min(W/f.intent.w,H/f.intent.h);scaleIntent(current/z);}
      else f.zoom=bound(z,1,5);
      changed();
    };
    slider.oninput=()=>changeZoom(Number(slider.value));
    canvas.onwheel=e=>{
      if(submitting)return;e.preventDefault();
      if(f.regionActive){scaleIntent(Math.exp(e.deltaY*.0015));changed();}
      else changeZoom(f.zoom*Math.exp(-e.deltaY*.0015));
    };
    let drag=null;
    canvas.onpointerdown=e=>{
      if(submitting||e.button!==0||!currentSize())return;
      canvas.setPointerCapture(e.pointerId);
      const p=point(e);
      if(f.regionActive){
        const r=cropRect(f,currentSize());
        const css=canvas.getBoundingClientRect(),tx=12/css.width*W,ty=12/css.height*H;
        const corners=[[r.x,r.y,r.x+r.w,r.y+r.h],[r.x+r.w,r.y,r.x,r.y+r.h],[r.x,r.y+r.h,r.x+r.w,r.y],[r.x+r.w,r.y+r.h,r.x,r.y]];
        const corner=!f.redraw&&corners.find(c=>Math.abs(p.x-c[0])<=tx&&Math.abs(p.y-c[1])<=ty);
        if(corner||f.redraw||p.x<r.x||p.x>r.x+r.w||p.y<r.y||p.y>r.y+r.h){
          drag={kind:"draw",anchor:corner?{x:corner[2],y:corner[3]}:p};
          f.redraw=false;f.reselect.setAttribute("aria-pressed","false");
        }else drag={kind:"move",p,base:{...f.intent}};
      }else drag={kind:"fixed",p,cx:f.cx,cy:f.cy};
    };
    canvas.onpointermove=e=>{
      if(!drag||submitting)return;
      const p=point(e);
      if(drag.kind==="draw"){
        const a=drag.anchor;
        f.drawing={x:Math.min(a.x,p.x),y:Math.min(a.y,p.y),w:Math.abs(p.x-a.x),h:Math.abs(p.y-a.y)};
        drawCrop(which);
      }else if(drag.kind==="move"){moveIntent(drag.base,p.x-drag.p.x,p.y-drag.p.y);changed();}
      else{f.cx=drag.cx+(p.x-drag.p.x)/W;f.cy=drag.cy+(p.y-drag.p.y)/H;changed();}
    };
    canvas.onpointerup=()=>{
      if(!drag)return;
      if(drag.kind==="draw"&&f.drawing?.w>=4&&f.drawing?.h>=4)f.intent=f.drawing;
      drag=null;f.drawing=null;changed();
    };
    canvas.onpointercancel=()=>{drag=null;f.drawing=null;redrawFrames();};
    canvas.onkeydown=e=>{
      if(submitting)return;
      const d={ArrowLeft:[-.015,0],ArrowRight:[.015,0],ArrowUp:[0,-.015],ArrowDown:[0,.015]}[e.key];
      if(!d)return;e.preventDefault();
      if(f.regionActive)moveIntent(f.intent,d[0]*W,d[1]*H);else{f.cx+=d[0];f.cy+=d[1];}
      changed();
    };
    f.reselect=btn("重新框选",()=>{if(submitting)return;f.redraw=!f.redraw;f.reselect.setAttribute("aria-pressed",String(f.redraw));canvas.focus();});
    f.reselect.hidden=true;f.reselect.setAttribute("aria-pressed","false");
    tools.append(slider,info,f.reselect,btn("重置",()=>{if(submitting)return;f.zoom=1;f.cx=f.cy=.5;f.intent={x:0,y:0,w:W,h:H};f.redraw=false;f.reselect.setAttribute("aria-pressed","false");changed();}));
    host.replaceChildren(canvas,tools);host.hidden=false;get(ids[2]).hidden=false;
    syncRegionSource();changed();
  }
  function clearFrame(which){
    refSeq[which]++;frames[which]=null;const ids=frameIds(which);get(ids[0]).value="";get(ids[1]).replaceChildren();get(ids[1]).hidden=true;get(ids[2]).hidden=true;syncRegionSource();formChanged();redrawFrames();
  }
  const readFile=f=>new Promise((resolve,reject)=>{const rd=new FileReader();rd.onload=()=>resolve(rd.result);rd.onerror=reject;rd.readAsDataURL(f);});
  for(const which of ["first","last"]){
    const ids=frameIds(which);
    get(ids[2]).onclick=()=>clearFrame(which);
    get(ids[0]).onchange=async()=>{
      const file=get(ids[0]).files[0];if(!file)return;
      try{if(file.size>12*1024*1024||!["image/png","image/jpeg","image/webp"].includes(file.type))throw Error("请选择 12 MiB 以内的图片");await setFrame(which,await readFile(file));}
      catch(e){toast("error","参考图读取失败",e.message);}
      finally{get(ids[0]).value="";}
    };
  }
  async function selectLibrary(items){
    if(get("video-mode").value==="text"){get("video-mode").value="image";modeChanged();}
    const which=get("video-mode").value==="frames"?(!frames.first?"first":!frames.last?"last":null):"first";
    if(!which)throw Error("首尾帧已满，请先移除一张");
    let targets=which==="first"&&get("video-mode").value==="frames"&&!frames.last?["first","last"]:[which];
    for(let i=0;i<items.length;i++){
      const r=await fetch("v1/mikuchin/reference-library/image/"+items[i].id,{headers:headers(),cache:"no-store"});
      if(!r.ok)throw Error("素材读取失败：HTTP "+r.status);
      await setFrame(targets[i],await readFile(await r.blob()));
    }
  }
  get("video-pick-reference").onclick=()=>window.MikuchinReferenceLibrary.open({slots:()=>get("video-mode").value==="frames"?Number(!frames.first)+Number(!frames.last):1,select:selectLibrary});
  function exportFrame(f,size){
    if(!f)return null;
    const r=cropRect(f,size),c=node("canvas");c.width=size.w;c.height=size.h;
    c.getContext("2d").drawImage(f.img,r.x,r.y,r.w,r.h,0,0,size.w,size.h);
    let raw=c.toDataURL("image/jpeg",.94);
    if(raw.length>3500000)raw=c.toDataURL("image/jpeg",.82);
    if(raw.length>3500000)raw=c.toDataURL("image/jpeg",.68);
    return raw;
  }
  const id=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,"0")).join("");
  form.onsubmit=async e=>{
    e.preventDefault();if(submitting||editBusy||!service.has_key)return;
    const mode=get("video-mode").value, first=mode==="text"?null:frames.first, last=mode==="frames"?frames.last:null;
    if((mode==="image"&&!first)||(mode==="frames"&&!first&&!last))return;
    const size=currentSize();if(!size)return;
    const firstRaw=exportFrame(first,size),lastRaw=exportFrame(last,size);
    if((firstRaw?.length||0)+(lastRaw?.length||0)>7000000){get("video-submit-status").textContent="裁剪后的帧文件过大";return;}
    const audio=get("video-audio-enabled").checked;
    const sound=audio?[get("video-audio").value.trim(),get("video-music").checked?"":"Natural scene-appropriate sound only; no background music.\nnon_diegetic_music: N/A"].filter(Boolean).join("\n"):"";
    const prompt=[get("video-prompt").value.trim(),sound?"Audio: "+sound:""].filter(Boolean).join("\n\n");
    if(!get("video-prompt").value.trim()||prompt.length>6000){get("video-submit-status").textContent="请输入画面描述，合计提示词最多 6000 字符";return;}
    const requestId=pendingId||id();pendingId=requestId;
    const payload={action:"submit",request_id:requestId,service_id:service.id,prompt,audio,seconds:Number(get("video-seconds").value),size:size.value,editor:{prompt:get("video-prompt").value.trim(),sound:get("video-audio").value.trim(),music:get("video-music").checked}};
    if(firstRaw)payload.first_frame=firstRaw;
    if(lastRaw)payload.last_frame=lastRaw;
    submitting=true;state();get("video-submit-status").textContent="正在保存任务…";
    try{
      const data=await request(api,payload);
      pendingId=null;get("video-submit-status").textContent="任务已保存 · 后台生成";
      if(data.job){jobs=[data.job,...jobs.filter(j=>j.id!==data.job.id)];render();}
      await refreshJobs();
    }catch(e){get("video-submit-status").textContent="提交未确认："+e.message+"。检查任务列表；不修改参数时再次点击会使用同一任务 ID。";}
    finally{submitting=false;state();}
  };
  const taskRows=new Map(), posters=new Map(), previewPending=new Set();
  let editSeq=0,editBusy=false,logSeq=0,logJob=null,previewBusy=false,listSeq=0;
  const logDialog=get("video-job-log");
  const taskAction=(label,handler)=>{const b=node("button","img-job-action",label);b.type="button";b.onclick=handler;return b;};
  const syncSelect=el=>el.dispatchEvent(new Event("mikuchin-select-sync"));
  async function fetchFrame(j,which){
    const r=await fetch(api+"/"+(which==="first"?"reference":"last-frame")+"/"+j.id,{headers:headers(),cache:"no-store"});
    if(!r.ok)throw Error("参考帧读取失败：HTTP "+r.status);
    const raw=await readFile(await r.blob());
    const im=new Image();im.src=raw;await im.decode();return raw;
  }
  async function editTask(j){
    if(submitting||editBusy)return;
    editBusy=true;const seq=++editSeq,revision=formRevision;state();
    try{
      await refreshService();
      const svc=services.find(s=>s.id===j.service_id&&s.model===j.model);
      if(!svc)throw Error("原视频模型已不可用，请先配置相应服务");
      const refs=await Promise.all([j.has_reference?fetchFrame(j,"first"):null,j.has_last_frame?fetchFrame(j,"last"):null]);
      if(seq!==editSeq||!visible)return;
      if(revision!==formRevision)throw Error("恢复任务期间参数已变更，请重新点击编辑");
      clearFrame("first");clearFrame("last");
      model.value=svc.id;syncSelect(model);
      get("video-mode").value=j.has_last_frame?"frames":j.has_reference?"image":"text";syncSelect(get("video-mode"));
      get("video-seconds").value=String(j.seconds);
      get("video-prompt").value=j.editor?.prompt||j.prompt;
      get("video-audio").value=j.editor?.sound||"";
      get("video-audio-enabled").checked=j.audio!==false;
      get("video-music").checked=j.editor?j.editor.music:true;
      audioControls();
      const fixed=[...get("video-size").options].some(o=>o.value===j.size);
      resolutionMode=fixed?"fixed":"custom";
      if(fixed){get("video-size").value=j.size;syncSelect(get("video-size"));}
      else{const [w,h]=j.size.split("x");get("video-width").value=w;get("video-height").value=h;}
      modeChanged();
      if(refs[0])await setFrame("first",refs[0]);
      if(refs[1])await setFrame("last",refs[1]);
      formChanged();redrawFrames();
      get("video-submit-status").textContent="已恢复任务参数，编辑后可手动生成";
      form.scrollIntoView({block:"start",behavior:"smooth"});
      toast("success","已恢复视频任务参数",j.editor?"原记录保留，未提交生成":"历史提示词按原文恢复，已关闭自动追加音乐限制");
    }catch(e){toast("error","编辑视频任务失败",e.message);}
    finally{editBusy=false;state();}
  }
  async function renderLog(){
    if(!logJob||!logDialog.open)return;
    const seq=++logSeq,ident=logJob;
    try{
      const {job}=await request(api+"?id="+encodeURIComponent(ident));
      if(seq!==logSeq||!logDialog.open||ident!==logJob)return;
      logDialog.querySelector("pre").textContent=(job.events||[]).map(e=>new Date(e.at*1000).toLocaleString()+"  "+e.message).join("\n")||"尚无日志";
    }catch(e){if(seq===logSeq&&logDialog.open)logDialog.querySelector("pre").textContent="读取任务日志失败："+e.message;}
  }
  function openLog(j){
    logJob=j.id;logDialog.querySelector("p").textContent=j.id;
    logDialog.querySelector("pre").textContent="正在读取日志…";
    logDialog.showModal();void renderLog();
  }
  logDialog.addEventListener("close",()=>{logJob=null;logSeq++;});
  function elapsed(j){
    if(!Number.isFinite(j.started_at))return active.has(j.status)&&j.status==="queued"?"排队中":"未记录执行耗时";
    const secs=Math.max(0,Math.floor((j.finished_at||Date.now()/1000)-j.started_at));
    return (active.has(j.status)?"已运行 ":"耗时 ")+Math.floor(secs/60)+":"+String(secs%60).padStart(2,"0");
  }
  function rowFor(j){
    if(taskRows.has(j.id))return taskRows.get(j.id);
    const row=node("article","img-job-item video-job-item");row.dataset.jobId=j.id;
    const info=node("div","img-job-info"),top=node("div","img-job-top");
    top.append(node("span","img-job-state"),node("span","img-job-meta"),node("span","img-job-timer"));
    const error=node("details","img-job-error-details");error.hidden=true;
    error.append(node("summary","img-job-error-toggle","查看错误详情"),node("div","img-job-error-text"));
    info.append(top,node("div","img-job-prompt"),node("div","img-job-phase"),error,node("div","img-job-ops"));
    row.append(info,node("div","img-job-output video-job-output","尚无视频"));
    taskRows.set(j.id,row);return row;
  }
  function posterFor(id,url){
    const old=posters.get(id);
    if(old&&old!==url)URL.revokeObjectURL(old);
    posters.set(id,url);
    const target=taskRows.get(id)?.querySelector(".video-job-output img");
    if(target){window.MikuchinSecureImages.clearWithin(target.parentElement);target.src=url;target.hidden=false;}
  }
  async function videoPoster(blob){
    const v=node("video"),url=URL.createObjectURL(blob);v.muted=true;v.playsInline=true;v.preload="auto";
    try{
      const ready=new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error("封面解码超时")),7000);
        v.onloadeddata=()=>{clearTimeout(timer);resolve();};
        v.onerror=()=>{clearTimeout(timer);reject(Error("封面解码失败"));};
      });
      v.src=url;await ready;
      if(!v.videoWidth||!v.videoHeight)throw Error("无视频画面");
      const c=node("canvas"),scale=Math.min(1,320/Math.max(v.videoWidth,v.videoHeight));
      c.width=Math.max(1,Math.round(v.videoWidth*scale));c.height=Math.max(1,Math.round(v.videoHeight*scale));
      c.getContext("2d").drawImage(v,0,0,c.width,c.height);
      return await new Promise((resolve,reject)=>c.toBlob(b=>b?resolve(b):reject(Error("封面生成失败")),"image/jpeg",.82));
    }finally{v.pause();v.removeAttribute("src");v.load();URL.revokeObjectURL(url);}
  }
  const previewQueue=new Map();
  async function drainPreviews(){
    if(previewBusy||!visible)return;
    previewBusy=true;
    try{
      while(visible&&previewQueue.size){
        const [ident,j]=previewQueue.entries().next().value;previewQueue.delete(ident);
        if(posters.has(ident)||previewPending.has(ident)||!taskRows.get(ident)?.isConnected)continue;
        previewPending.add(ident);
        try{
          const r=await fetch(api+"/content/"+ident,{headers:headers(),cache:"no-store"});
          if(!r.ok)throw Error("视频读取失败");
          const blob=await r.blob();
          if(!visible||blob.size>12*1048576)continue;
          const poster=await videoPoster(blob);
          if(visible&&taskRows.has(ident))posterFor(ident,URL.createObjectURL(poster));
        }catch{} // A missing/unsupported poster must never prevent playback.
      }
    }finally{previewBusy=false;}
  }
  const previewObserver=typeof IntersectionObserver==="function"?new IntersectionObserver(entries=>{
    for(const entry of entries){
      if(!entry.isIntersecting)continue;
      const j=jobs.find(x=>x.id===entry.target.dataset.jobId);
      if(j?.status==="completed"&&j.bytes>0&&j.bytes<=12*1048576&&!posters.has(j.id)&&!previewPending.has(j.id)){
        previewQueue.set(j.id,j);previewObserver.unobserve(entry.target);
      }
    }
    void drainPreviews();
  },{rootMargin:"0px"}):null;
  let taskFilter="all";
  function render(){
    const filter=taskFilter;
    const shown=jobs.filter(j=>filter==="all"||(filter==="active"&&active.has(j.status))||(filter==="completed"&&j.status==="completed")||(filter==="failed"&&!active.has(j.status)&&j.status!=="completed"));
    get("video-task-count").textContent=jobs.length+" 条任务 · "+jobs.filter(j=>active.has(j.status)).length+" 进行中";
    const keep=new Set(jobs.map(j=>j.id));
    for(const [ident,row] of taskRows)if(!keep.has(ident)){
      previewObserver?.unobserve(row);window.MikuchinSecureImages.clearWithin(row);row.remove();taskRows.delete(ident);
      previewQueue.delete(ident);previewPending.delete(ident);if(posters.has(ident)){URL.revokeObjectURL(posters.get(ident));posters.delete(ident);}
    }
    if(!shown.length){list.replaceChildren(node("p","muted small","暂无视频任务"));return;}
    const rows=[];
    for(const j of shown){
      const row=rowFor(j);row.dataset.state=j.status==="completed"?"success":active.has(j.status)?"running":"failed";
      const [badge,meta,timer]=row.querySelector(".img-job-top").children;
      badge.textContent=labels[j.status]||j.status;
      const kind=j.has_last_frame?(j.has_reference?"首尾帧":"仅尾帧"):j.has_reference?"图生视频":"文生视频";
      meta.textContent=[new Date(j.created_at*1000).toLocaleString(),j.model,kind,j.seconds+" 秒",j.size].join(" · ");
      timer.textContent=elapsed(j);timer.classList.toggle("img-job-timer-legacy",!j.started_at);
      const prompt=row.querySelector(".img-job-prompt");prompt.textContent=j.prompt;prompt.title=j.prompt;
      const phase=row.querySelector(".img-job-phase");phase.textContent=labels[j.status]+(typeof j.progress==="number"&&active.has(j.status)?" · "+j.progress+"%":"");
      const error=row.querySelector("details");error.hidden=!j.error;
      error.querySelector(".img-job-error-text").textContent=j.error||"";
      const ops=row.querySelector(".img-job-ops");
      if(ops.dataset.status!==j.status){
        ops.dataset.status=j.status;ops.replaceChildren(taskAction("编辑",()=>void editTask(j)),taskAction("日志",()=>openLog(j)));
        if(["poll_failed","download_failed"].includes(j.status))ops.append(taskAction("恢复查询 / 下载",()=>void action(j,"resume")));
        if(!active.has(j.status))ops.append(taskAction("删除记录",()=>{if(confirm(j.status==="completed"?"从视频任务列表移除记录？画廊成片将保留。":"删除该任务记录及其参考帧？"))void action(j,"delete_record");}));
      }
      const output=row.querySelector(".img-job-output");
      if(output.dataset.status!==j.status){
        output.dataset.status=j.status;window.MikuchinSecureImages.clearWithin(output);output.replaceChildren();
        if(j.status==="completed"){
          const b=node("button","video-job-play");b.type="button";b.setAttribute("aria-label","播放当前视频");b.title="播放视频";
          const img=node("img");img.alt="视频预览";img.hidden=true;
          if(posters.has(j.id)){img.src=posters.get(j.id);img.hidden=false;}
          else if(j.has_reference||j.has_last_frame){img.hidden=false;window.MikuchinSecureImages.observe(img,api+"/"+(j.has_reference?"reference":"last-frame")+"/"+j.id);}
          b.append(img,node("span","video-job-play-icon","▶"),node("span","video-job-duration",j.seconds+"s"));
          b.onclick=()=>void openMedia(j);output.append(b);
          previewObserver?.observe(row);
        }else output.textContent=active.has(j.status)?"生成中":"尚无视频";
      }
      rows.push(row);
    }
    // Retain existing DOM nodes on status polling instead of rebuilding thumbnails.
    for(let i=0;i<rows.length;i++)if(list.children[i]!==rows[i])list.insertBefore(rows[i],list.children[i]||null);
    while(list.children.length>rows.length)list.lastElementChild.remove();
    if(logDialog.open)void renderLog();
  }
  async function action(j,action){
    try{await request(api,{action,id:j.id});if(action==="delete_record"){listSeq++;fetching=false;jobs=jobs.filter(x=>x.id!==j.id);render();}await refreshJobs();}
    catch(e){toast("error","视频任务操作失败",e.message);}
  }
  async function refreshJobs(){
    if(fetching)return;fetching=true;const seq=++listSeq;
    try{
      const data=await request(api);if(seq!==listSeq)return;
      jobs=data.jobs||[];render();
    }catch(e){get("video-task-count").textContent="读取任务失败："+e.message;}
    finally{if(seq===listSeq)fetching=false;}
  }
  function closeMedia(){
    mediaSeq++;mediaAbort?.abort();mediaAbort=null;player.pause();player.removeAttribute("src");player.load();player.hidden=true;
    if(mediaUrl)URL.revokeObjectURL(mediaUrl);mediaUrl=null;mediaId=null;get("video-download").disabled=true;
  }
  async function openMedia(j){
    closeMedia();const seq=mediaSeq;mediaId=j.id;
    if(!dialog.open)dialog.showModal();
    const status=get("video-player-status");status.textContent="正在读取本地视频…";
    const ctrl=new AbortController();mediaAbort=ctrl;
    try{
      const r=await fetch(api+"/content/"+j.id,{headers:headers(),cache:"no-store",signal:ctrl.signal});
      if(!r.ok)throw Error("HTTP "+r.status);
      const blob=await r.blob();if(seq!==mediaSeq||!dialog.open)return;
      if(blob.type!=="video/mp4"||!blob.size)throw Error("无效视频文件");
      mediaUrl=URL.createObjectURL(blob);player.src=mediaUrl;player.hidden=false;get("video-download").disabled=false;
      status.textContent=(blob.size/1048576).toFixed(2)+" MiB · "+j.size+" · "+j.seconds+" 秒";
      void player.play().catch(()=>{});
      if(!posters.has(j.id))void videoPoster(blob).then(p=>{if(taskRows.has(j.id))posterFor(j.id,URL.createObjectURL(p));}).catch(()=>{});
    }catch(e){if(seq===mediaSeq&&e.name!=="AbortError")status.textContent="视频加载失败："+e.message;}
  }
  get("video-player-close").onclick=()=>dialog.close();
  dialog.addEventListener("close",closeMedia);
  get("video-download").onclick=()=>{
    if(!mediaUrl||!mediaId)return;
    const a=node("a");a.href=mediaUrl;a.download="Mikuchin-"+mediaId+".mp4";document.body.append(a);a.click();a.remove();
  };
  get("video-job-tabs").addEventListener("click",e=>{
    const button=e.target.closest("button[data-filter]");
    if(!button||!get("video-job-tabs").contains(button))return;
    taskFilter=button.dataset.filter;
    for(const tab of get("video-job-tabs").querySelectorAll("button[data-filter]"))
      tab.setAttribute("aria-pressed",String(tab===button));
    render();
  });
  get("video-refresh").onclick=()=>void refreshJobs();
  get("video-open-settings").onclick=()=>{showTab("settings");get("video-api-settings").scrollIntoView({block:"nearest"});};
  async function refresh(){
    visible=true;await Promise.all([refreshService(),refreshJobs()]);
    if(visible&&!timer)timer=setInterval(()=>void refreshJobs(),3000);
  }
  function deactivate(){
    visible=false;editSeq++;previewQueue.clear();if(timer){clearInterval(timer);timer=null;}if(dialog.open)dialog.close();if(logDialog.open)logDialog.close();
  }
  window.MikuchinVideoStudio={refresh,refreshSettings,deactivate,openMedia,closeMedia,closePlayer:()=>{if(dialog.open)dialog.close();}};
  modeChanged();
  if(!get("view-video").hidden)void refresh();
  if(!get("view-settings").hidden)void refreshSettings();
})();
