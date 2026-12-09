"use strict";
(() => {
  const get=id=>document.getElementById(id), api="v1/mikuchin/video-jobs", config="v1/mikuchin/video-api-service";
  const active=new Set(["queued","submitting","polling","downloading"]);
  const labels={draft:"草稿",queued:"排队中",submitting:"提交中",polling:"生成中",downloading:"下载中",completed:"成功",failed:"失败",unknown:"结果待确认",poll_failed:"查询失败",download_failed:"下载失败"};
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
  const model=get("video-model"),serviceSelect=get("video-service");
  const settingsDialog=get("video-api-dialog");
  let resolutionMode="fixed",formRevision=0;
  let batchBusy=false;
  let draftId=null,draftReady=false,draftTimer=null,draftWrites=Promise.resolve(),draftEpoch=0,draftInitialized=false,draftDirty=false;
  const draftKey="video-current-draft";
  function rememberDraft(value){draftId=value;store.set(draftKey,value||"");}
  function meaningfulDraft(){return !!(get("video-prompt").value.trim()||get("video-audio").value.trim()||Object.values(frames).some(Boolean));}
  function cancelDraftTimer(){if(draftTimer!==null){clearTimeout(draftTimer);draftTimer=null;}}
  function scheduleDraft(){
    if(!draftReady||editBusy||submitting||batchBusy||!meaningfulDraft()&&!draftId)return;
    cancelDraftTimer();
    draftTimer=setTimeout(()=>{draftTimer=null;void saveDraft();},800);
  }
  function rawDraftFrame(f){
    if(f.draftRaw)return f.draftRaw;
    const c=node("canvas"),w=f.img.naturalWidth,h=f.img.naturalHeight;
    let scale=Math.min(1,2048/Math.max(w,h));
    for(let i=0;i<12;i++){
      c.width=Math.max(1,Math.round(w*scale));c.height=Math.max(1,Math.round(h*scale));
      c.getContext("2d").drawImage(f.img,0,0,c.width,c.height);
      const raw=c.toDataURL("image/jpeg",i===0?.9:.78);
      if(raw.length<=600000)return f.draftRaw=raw;
      scale*=.8;
    }
    throw Error("草稿参考图过大");
  }
  function draftSnapshot(){
    const refs=["first","last",...r2vOrder].filter(k=>frames[k]).map(key=>{
      const f=frames[key],w=f.img.naturalWidth,h=f.img.naturalHeight,r=f.intent;
      return {key,raw:rawDraftFrame(f),cx:f.cx,cy:f.cy,zoom:f.zoom,chosen:f.regionChosen,
        intent:{x:Math.max(0,Math.min(1,r.x/w)),y:Math.max(0,Math.min(1,r.y/h)),w:Math.max(0,Math.min(1,r.w/w)),h:Math.max(0,Math.min(1,r.h/h))}};
    });
    return {service_id:serviceSelect.value,model:model.value,mode:get("video-mode").value,
      prompt:get("video-prompt").value,sound:get("video-audio").value,music:get("video-music").checked,audio:audioEnabled(),
      seconds:get("video-seconds").value,resolution_mode:resolutionMode,fixed_width:get("video-fixed-width").value,
      fixed_height:get("video-fixed-height").value,width:get("video-width").value,height:get("video-height").value,
      region_long:regionLong,region_which:regionWhich,size:currentSize()?.value||"",refs};
  }
  function saveDraft(force=false){
    cancelDraftTimer();
    if(!draftReady||submitting||editBusy||pendingId||(!force&&!draftDirty)||(!meaningfulDraft()&&!draftId))return draftWrites;
    if(r2vLoading){scheduleDraft();return draftWrites;}
    if(!draftId)rememberDraft(id());
    const ident=draftId,epoch=draftEpoch,revision=formRevision;
    let snapshot;
    try{snapshot=draftSnapshot();}catch(e){get("video-submit-status").textContent="草稿保存失败："+e.message;return draftWrites;}
    draftWrites=draftWrites.catch(()=>{}).then(async()=>{
      try{
        const data=await request(api,{action:"save_draft",id:ident,draft:snapshot});
        if(data.job){listSeq++;fetching=false;jobs=[data.job,...jobs.filter(j=>j.id!==ident)];render();}
        if(epoch===draftEpoch&&revision===formRevision){draftDirty=false;if(!submitting)get("video-submit-status").textContent="草稿已保存";}
      }catch(e){if(epoch===draftEpoch&&!submitting)get("video-submit-status").textContent="草稿保存失败："+e.message;}
    });
    return draftWrites;
  }
  get("video-save-draft").onclick=()=>void saveDraft(true);
  let regionWhich=null,regionLong=1024,clearEpoch=0,r2vLoading=false;
  const r2vKeys=Array.from({length:9},(_,i)=>"r"+(i+1));
  let r2vOrder=[];
  for(const k of r2vKeys){frames[k]=null;refSeq[k]=0;}
  const isR2v=()=>["minimax-h3-r2v","minimax-h3-r2v-base"].includes(model.value);
  function updateModeOptions(){
    const el=get("video-mode"),r2v=isR2v();
    for(const option of el.options)option.disabled=r2v?option.value!=="r2v":option.value==="r2v";
    if(el.selectedOptions[0]?.disabled)el.value=r2v?"r2v":"text";
    sync(el);
  }
  function renderR2v(){
    const grid=get("video-r2v-grid"),main=get("video-r2v-main-preview"),first=r2vOrder[0];
    get("video-r2v-heading").textContent=resolutionMode==="region"?"视频分辨率选择":"参考图预览";
    // Keep the canvas and pointer listeners intact when changing thumbnail order.
    for(const k of r2vKeys){
      const preview=get("video-"+k+"-preview"),storage=get("video-"+k+"-wrap");
      if(k!==first&&preview.parentNode!==storage)storage.append(preview);
    }
    if(first){const preview=get("video-"+first+"-preview");if(preview.parentNode!==main)main.replaceChildren(preview);}
    else if(!main.querySelector("p"))main.replaceChildren(node("p","muted small","请上传参考图"));
    grid.replaceChildren();
    r2vOrder.forEach((k,i)=>{
      const f=frames[k];if(!f)return;
      const tile=node("div","img-ref-tile video-r2v-tile");
      const img=node("img");img.src=f.img.src;img.alt="Picture "+(i+1);
      const preview=node("button","video-r2v-thumb img-ref-open");preview.type="button";
      preview.title="查看参考图";preview.setAttribute("aria-label","查看参考图 "+(i+1));
      preview.append(img);
      preview.onclick=()=>window.MikuchinImageStudio.showReferenceImages(
        r2vOrder.map((key,index)=>({name:"Picture "+(index+1),objectUrl:frames[key].img.src})),r2vOrder.indexOf(k));
      const badge=node("span","img-ref-count",String(i+1));
      const actions=node("div","img-ref-buttons");
      const move=btn(i?"置首":"首图",()=>{
        if(submitting||editBusy||r2vLoading||k===r2vOrder[0])return;
        r2vOrder=[k,...r2vOrder.filter(x=>x!==k)];
        regionWhich=null;frames[k].regionChosen=false;frames[k].redraw=true;renderR2v();dimensionsChanged();
      });move.disabled=i===0||submitting||editBusy||r2vLoading;
      const remove=btn("删除",()=>{if(!submitting&&!editBusy&&!r2vLoading)clearFrame(k);});
      remove.disabled=submitting||editBusy||r2vLoading;
      actions.append(move,remove);tile.append(preview,badge,actions);grid.append(tile);
    });
    get("video-r2v-count").textContent=r2vOrder.length+"/9";
  }
  const modelsOf=s=>Array.isArray(s?.models)&&s.models.length?s.models:[s?.model].filter(Boolean);
  const sync=el=>el.dispatchEvent(new Event("mikuchin-select-sync"));
  get("video-resolution-mode").onchange=()=>{
    resolutionMode=get("video-resolution-mode").value;
    if(resolutionMode==="region"){
      regionWhich=null;for(const f of Object.values(frames))if(f){f.regionChosen=false;f.redraw=true;}
      if(get("video-mode").value==="text"){get("video-mode").value="frames";sync(get("video-mode"));modeChanged();return;}
    }
    dimensionsChanged();
  };
  function alignedSize(w,h){
    if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)return null;
    w=Math.max(32,Math.round(w/32)*32);h=Math.max(32,Math.round(h/32)*32);
    if(w>4096||h>4096||w*h>9000000)return null;
    return {w,h,value:w+"x"+h};
  }
  function sizeForRegion(rect,long){
    if(!rect||rect.w<=0||rect.h<=0||![672,800,1024,1248,1536].includes(long))return null;
    return rect.w>=rect.h?alignedSize(long,long*rect.h/rect.w):alignedSize(long*rect.w/rect.h,long);
  }
  function regionFrame(){return regionWhich?frames[regionWhich]:null;}
  function visibleFrames(){
    const mode=get("video-mode").value;
    if(mode==="r2v")return r2vOrder.slice(0,1).filter(k=>frames[k]);
    return ["first","last"].filter(which=>mode!=="text"&&(which==="first"||mode==="frames")&&frames[which]);
  }
  function syncRegionSource(){
    const available=visibleFrames();
    if(get("video-mode").value==="r2v"){
      const first=available[0];regionWhich=first&&frames[first].regionChosen?first:null;return;
    }
    if(!available.includes(regionWhich))regionWhich=available.find(which=>frames[which].regionChosen)||null;
  }
  function currentSize(){
    if(resolutionMode==="region"){
      const f=regionFrame();
      return f?.regionChosen&&visibleFrames().includes(regionWhich)?sizeForRegion(f.intent,regionLong):null;
    }
    if(resolutionMode==="custom")return alignedSize(Number(get("video-width").value),Number(get("video-height").value));
    return alignedSize(Number(get("video-fixed-width").value),Number(get("video-fixed-height").value));
  }
  function audioEnabled(){return get("video-audio-enabled").value==="on";}
  function audioControls(){
    const enabled=audioEnabled();
    get("video-audio-edit").disabled=!enabled||submitting||editBusy;
    get("video-audio-edit").textContent=get("video-audio").value.trim()||get("video-music").checked?"已设置 · 编辑":"编辑";
  }
  for(const id of ["video-audio-enabled","video-music","video-audio"])get(id).addEventListener(id==="video-audio"?"input":"change",()=>{audioControls();formChanged();state();});
  get("video-audio-edit").onclick=()=>get("video-audio-dialog").showModal();
  function state(){
    const mode=get("video-mode").value,size=currentSize();
    service=services.find(s=>s.id===serviceSelect.value)||{};
    const busy=submitting||editBusy||r2vLoading||batchBusy;
    get("video-queue-drafts").disabled=busy||!jobs.some(j=>j.status==="draft");
    for(const el of form.querySelectorAll("input,textarea,select,.video-crop-tools button,#video-reference-clear,#video-last-clear"))el.disabled=busy;
    const f=regionFrame(),longDim=f?.intent?.w>=f?.intent?.h?"width":"height";
    for(const [dim,key] of [["width","w"],["height","h"]]){
      const select=get("video-region-"+dim),adjustable=resolutionMode==="region"&&!!size&&dim===longDim;
      const entries=adjustable?[672,800,1024,1248,1536].map(v=>({value:String(v),label:String(v)})):[{value:size?String(size[key]):"",label:size?String(size[key]):"—"}];
      if(select.options.length!==entries.length||entries.some((o,i)=>select.options[i].value!==o.value||select.options[i].textContent!==o.label))
        select.replaceChildren(...entries.map(o=>new Option(o.label,o.value)));
      select.value=adjustable?String(regionLong):entries[0].value;
      select.disabled=busy||!adjustable;
      select.classList.toggle("computed-dimension",resolutionMode==="region"&&!adjustable);
      sync(select);
    }
    get("video-model").disabled=busy||!modelsOf(service).length;
    get("video-submit").disabled=busy||(isR2v()!==(mode==="r2v"))||!service.has_key||!modelsOf(service).includes(model.value)||!size||(mode==="frames"&&!frames.first&&!frames.last)||(mode==="r2v"&&!r2vOrder.length);
    get("video-clear").disabled=busy;get("video-pick-reference").disabled=busy;
    get("video-save-draft").disabled=busy||(!meaningfulDraft()&&!draftId);
    get("video-r2v-files").disabled=busy||r2vOrder.length>=9;
    for(const k of r2vKeys)get("video-"+k+"-clear").disabled=busy;
    for(const [i,tile] of [...get("video-r2v-grid").children].entries()){const buttons=tile.querySelectorAll(".img-ref-buttons button");if(buttons.length){buttons[0].disabled=busy||i===0;buttons[1].disabled=busy;}}
    const hint=get("video-resolution-hint");hint.hidden=!!size;
    hint.textContent=resolutionMode==="region"?"请上传参考图并拖出有效裁剪框。":"请输入有效长宽（32 倍对齐，每边不超过 4096，总像素不超过 900 万）";
    audioControls();
  }
  function setModels(preferred){
    const s=services.find(x=>x.id===serviceSelect.value);
    const ids=modelsOf(s);
    model.replaceChildren(...ids.map(v=>new Option(v,v)));
    if(ids.includes(preferred))model.value=preferred;
    sync(model);updateModeOptions();
  }
  function setServices(data){
    const previousService=serviceSelect.value,previousModel=model.value,previousMode=get("video-mode").value;
    const selected=previousService||store.get("video-service-id",""),chosen=previousModel||store.get("video-model-id","");
    services=data.services||[];
    serviceSelect.replaceChildren(...services.map(item=>new Option(item.name,item.id)));
    if(!services.length)serviceSelect.append(new Option("尚未配置视频 API",""));
    if(services.some(x=>x.id===selected))serviceSelect.value=selected;
    sync(serviceSelect);setModels(chosen);
    if(previousService!==serviceSelect.value||previousModel!==model.value||previousMode!==get("video-mode").value)modeChanged();else state();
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
      info.append(node("strong","",item.name),node("span","muted small",modelsOf(item).join(" · ")+(item.proxy?" · 代理":" · 直连")));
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
    get("video-api-model").value=modelsOf(s).join(", ");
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
  const configPayload=()=>({id:editing,name:get("video-api-name").value,base_url:get("video-api-base").value,models:splitModelIds(get("video-api-model").value),model:splitModelIds(get("video-api-model").value)[0]||"",api_key:get("video-api-key").value,proxy:get("video-api-proxy").checked,proxy_url:get("video-api-proxy-url").value});
  const splitModelIds=value=>[...new Set(value.split(/[,，\n]/).map(x=>x.trim()).filter(Boolean))];
  get("video-api-models").onchange=()=>{get("video-api-model").value=[...get("video-api-models").selectedOptions].map(o=>o.value).join(", ");};
  get("video-api-model").onchange=()=>{
    const dl=get("video-api-models"),ids=splitModelIds(get("video-api-model").value);
    if(dl.hidden)return;
    for(const v of ids)if(![...dl.options].some(o=>o.value===v))dl.add(new Option(v,v));
    for(const o of dl.options)o.selected=ids.includes(o.value);sync(dl);
  };
  for(const field of ["video-api-base","video-api-key","video-api-proxy","video-api-proxy-url"])get(field).addEventListener("input",()=>{settingSeq++;get("video-api-models").hidden=true;get("video-api-models").replaceChildren();get("video-api-discover").disabled=false;});
  get("video-api-discover").onclick=async()=>{
    const b=get("video-api-discover"),seq=++settingSeq;b.disabled=true;get("video-api-status").textContent="正在获取模型…";
    try{
      const data=await request(config,{...configPayload(),action:"discover"});
      if(seq!==settingSeq)return;
      const models=data.models||[],dl=get("video-api-models");dl.replaceChildren();
      for(const m of models)dl.add(new Option(m.id,m.id));
      for(const v of splitModelIds(get("video-api-model").value))if(![...dl.options].some(o=>o.value===v))dl.add(new Option(v,v));
      dl.hidden=!models.length;
      const chosen=splitModelIds(get("video-api-model").value);for(const o of dl.options)o.selected=chosen.includes(o.value);
      sync(dl);
      get("video-api-status").textContent=models.length?"已获取 "+models.length+" 个模型，点击勾选多个模型或手动填写 ID（逗号分隔）":"未返回模型，请手动填写 ID";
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
  function formChanged(){
    formRevision++;
    if(pendingId&&pendingId===draftId){draftEpoch++;rememberDraft(null);}
    pendingId=null;get("video-submit-status").textContent="等待生成";if(draftReady&&!editBusy&&!submitting){draftDirty=true;scheduleDraft();}
    get("video-save-draft").disabled=submitting||editBusy||r2vLoading||batchBusy||(!meaningfulDraft()&&!draftId);
  }
  serviceSelect.onchange=()=>{store.set("video-service-id",serviceSelect.value);setModels("");store.set("video-model-id",model.value);modeChanged();};
  model.onchange=()=>{store.set("video-model-id",model.value);updateModeOptions();modeChanged();};
  for(const id of ["video-prompt","video-seconds"])get(id).addEventListener("input",formChanged);
  function redrawFrames(){for(const which of visibleFrames())drawCrop(which);get("video-r2v-heading").textContent=resolutionMode==="region"?"视频分辨率选择":"参考图预览";state();}
  function dimensionsChanged(){
    sync(get("video-resolution-mode"));
    for(const dim of ["width","height"]){
      get("video-fixed-"+dim).hidden=resolutionMode!=="fixed";sync(get("video-fixed-"+dim));
      get("video-"+dim).hidden=resolutionMode!=="custom";
      get("video-region-"+dim).hidden=resolutionMode!=="region";
    }
    syncRegionSource();formChanged();redrawFrames();
  }
  get("video-fixed-width").onchange=get("video-fixed-height").onchange=dimensionsChanged;
  get("video-region-width").onchange=get("video-region-height").onchange=e=>{
    if(![672,800,1024,1248,1536].includes(Number(e.target.value)))return;
    regionLong=Number(e.target.value);dimensionsChanged();
  };
  for(const dim of ["width","height"]){
    const input=get("video-"+dim);input.oninput=dimensionsChanged;
    input.onblur=()=>{const size=currentSize();if(size&&resolutionMode==="custom"){get("video-width").value=size.w;get("video-height").value=size.h;dimensionsChanged();}};
  }
  function modeChanged(){
    const mode=get("video-mode").value;
    get("video-frame-grid").hidden=mode==="text"||mode==="r2v";
    get("video-r2v-wrap").hidden=mode!=="r2v";renderR2v();
    get("video-reference-wrap").hidden=mode==="text"||mode==="r2v";
    get("video-last-wrap").hidden=mode!=="frames";
    syncRegionSource();dimensionsChanged();
  }
  get("video-mode").onchange=modeChanged;
  get("video-clear").onclick=async()=>{
    if(submitting||editBusy||r2vLoading)return;
    const saving=saveDraft();editBusy=true;state();await saving;draftReady=false;draftDirty=false;draftEpoch++;rememberDraft(null);pendingId=null;
    editSeq++;clearEpoch++;clearFrame("first");clearFrame("last");for(const k of r2vKeys)clearFrame(k);regionWhich=null;regionLong=1024;
    get("video-prompt").value="";get("video-audio").value="";get("video-music").checked=false;
    get("video-audio-enabled").value="off";sync(get("video-audio-enabled"));
    get("video-mode").value=isR2v()?"r2v":"text";sync(get("video-mode"));get("video-seconds").value="5";
    resolutionMode="fixed";get("video-resolution-mode").value="fixed";
    for(const [dim,value] of [["width","960"],["height","480"]]){get("video-fixed-"+dim).value=value;get("video-"+dim).value=value;}
    audioControls();modeChanged();draftReady=true;editBusy=false;state();
  };
  const frameIds=which=>r2vKeys.includes(which)?["video-r2v-files","video-"+which+"-preview","video-"+which+"-clear"]:which==="first"?["video-reference","video-reference-preview","video-reference-clear"]:["video-last","video-last-preview","video-last-clear"];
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
    const f=frames[which];if(!f)return;
    f.regionActive=resolutionMode==="region"&&regionFrame()===f;
    const size=currentSize()||(f.drawing?sizeForRegion(f.drawing,regionLong):null);
    f.reselect.hidden=resolutionMode!=="region";f.reselect.parentNode.closest(".video-crop-tools").hidden=resolutionMode!=="region";
    const multi=r2vKeys.includes(which);
    f.canvas.classList.toggle("video-free-crop",resolutionMode==="region"&&(f.regionActive||!currentSize()||multi));
    if(!size||(multi&&!f.regionActive&&!f.drawing)){f.canvas.getContext("2d").drawImage(f.img,0,0,f.canvas.width,f.canvas.height);f.info.textContent="";return;}
    const canvas=f.canvas,im=f.img,r=f.drawing||cropRect(f,size),ctx=canvas.getContext("2d");
    const sx=canvas.width/im.naturalWidth,sy=canvas.height/im.naturalHeight,x=r.x*sx,y=r.y*sy,w=r.w*sx,h=r.h*sy;
    ctx.drawImage(im,0,0,canvas.width,canvas.height);
    ctx.fillStyle="rgba(0,0,0,.52)";ctx.fillRect(0,0,canvas.width,y);ctx.fillRect(0,y,x,h);ctx.fillRect(x+w,y,canvas.width-x-w,h);ctx.fillRect(0,y+h,canvas.width,canvas.height-y-h);
    ctx.strokeStyle="#39C5BB";ctx.lineWidth=2;ctx.strokeRect(x,y,w,h);
    ctx.strokeStyle="rgba(255,255,255,.7)";ctx.lineWidth=1;ctx.beginPath();
    for(const n of [1/3,2/3]){ctx.moveTo(x+w*n,y);ctx.lineTo(x+w*n,y+h);ctx.moveTo(x,y+h*n);ctx.lineTo(x+w,y+h*n);}ctx.stroke();
    f.info.textContent=size.w+" × "+size.h;
    if(f.regionActive){ctx.fillStyle="#39C5BB";for(const px of [x,x+w])for(const py of [y,y+h])ctx.fillRect(px-3,py-3,6,6);}

  }
  async function setFrame(which,raw){
    const seq=++refSeq[which],ids=frameIds(which),im=new Image();
    im.src=raw;await im.decode();
    if(seq!==refSeq[which])return;
    if(im.naturalWidth*im.naturalHeight>16000000)throw Error("图片像素过大");
    const host=get(ids[1]),canvas=node("canvas"),scale=Math.min(1,720/im.naturalWidth,380/im.naturalHeight);
    canvas.width=Math.max(1,Math.round(im.naturalWidth*scale));canvas.height=Math.max(1,Math.round(im.naturalHeight*scale));
    canvas.tabIndex=0;canvas.setAttribute("aria-label","裁剪框，方向键移动，滚轮缩放");
    const tools=node("div","video-crop-tools"),info=node("span","muted small");
    const W=im.naturalWidth,H=im.naturalHeight;
    const f={img:im,canvas,info,zoom:1,cx:.5,cy:.5,intent:{x:0,y:0,w:W,h:H},regionActive:false,regionChosen:false,redraw:true,drawing:null};frames[which]=f;
    if(r2vKeys.includes(which)&&!r2vOrder.includes(which))r2vOrder.push(which);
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
    canvas.onwheel=e=>{
      if(submitting||editBusy||r2vLoading||(r2vKeys.includes(which)&&!f.regionActive))return;e.preventDefault();
      if(f.regionActive){scaleIntent(Math.exp(e.deltaY*.0015));changed();}
      else changeZoom(f.zoom*Math.exp(-e.deltaY*.0015));
    };
    let drag=null;
    canvas.onpointerdown=e=>{
      if(submitting||editBusy||r2vLoading||(r2vKeys.includes(which)&&r2vOrder[0]!==which)||e.button!==0||(resolutionMode!=="region"&&(!currentSize()||r2vKeys.includes(which))))return;
      canvas.setPointerCapture(e.pointerId);
      const p=point(e);
      if(resolutionMode==="region"&&(!currentSize()||f.redraw||f.regionActive||r2vKeys.includes(which))){
        if(!f.regionActive){regionWhich=which;f.regionActive=true;f.regionChosen=false;f.redraw=true;state();}
        const r=cropRect(f,currentSize()||sizeForRegion(f.intent,regionLong));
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
      if(!drag||submitting||editBusy||r2vLoading)return;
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
      if(drag.kind==="draw"&&f.drawing?.w>=4&&f.drawing?.h>=4){f.intent=f.drawing;f.regionChosen=true;regionWhich=which;}
      drag=null;f.drawing=null;changed();
    };
    canvas.onpointercancel=()=>{drag=null;f.drawing=null;redrawFrames();};
    canvas.onkeydown=e=>{
      if(submitting||editBusy||r2vLoading||(r2vKeys.includes(which)&&!f.regionActive))return;
      const d={ArrowLeft:[-.015,0],ArrowRight:[.015,0],ArrowUp:[0,-.015],ArrowDown:[0,.015]}[e.key];
      if(!d)return;e.preventDefault();
      if(f.regionActive)moveIntent(f.intent,d[0]*W,d[1]*H);else{f.cx+=d[0];f.cy+=d[1];}
      changed();
    };
    f.reselect=btn("重新框选",()=>{if(submitting)return;f.redraw=true;f.reselect.setAttribute("aria-pressed","true");canvas.focus();});
    f.reselect.hidden=true;f.reselect.setAttribute("aria-pressed","false");
    tools.append(f.reselect);
    host.replaceChildren(canvas,tools);host.hidden=false;get(ids[2]).hidden=false;
    renderR2v();syncRegionSource();changed();
  }
  function clearFrame(which){
    const wasFirst=r2vOrder[0]===which;refSeq[which]++;frames[which]=null;r2vOrder=r2vOrder.filter(k=>k!==which);
    if(wasFirst){regionWhich=null;const next=frames[r2vOrder[0]];if(next){next.regionChosen=false;next.redraw=true;}}
    renderR2v();const ids=frameIds(which);get(ids[0]).value="";get(ids[1]).replaceChildren();get(ids[1]).hidden=true;get(ids[2]).hidden=true;syncRegionSource();formChanged();redrawFrames();
  }
  const readFile=f=>new Promise((resolve,reject)=>{const rd=new FileReader();rd.onload=()=>resolve(rd.result);rd.onerror=reject;rd.readAsDataURL(f);});
  for(const which of ["first","last"]){
    const ids=frameIds(which);
    get(ids[2]).onclick=()=>clearFrame(which);
    get(ids[0]).onchange=async()=>{
      const file=get(ids[0]).files[0];if(!file)return;const seq=++refSeq[which];
      try{if(file.size>12*1024*1024||!["image/png","image/jpeg","image/webp"].includes(file.type))throw Error("请选择 12 MiB 以内的图片");const raw=await readFile(file);if(seq===refSeq[which])await setFrame(which,raw);}
      catch(e){toast("error","参考图读取失败",e.message);}
      finally{get(ids[0]).value="";}
    };
  }
  for(const k of r2vKeys)get(frameIds(k)[2]).onclick=()=>clearFrame(k);
  async function addR2v(readers){
    if(r2vLoading||submitting)return;
    if(readers.length>9-r2vOrder.length)throw Error("最多九张参考图");
    r2vLoading=true;state();const epoch=clearEpoch;
    try{
      for(const reader of readers){
        const raw=await reader();
        if(epoch!==clearEpoch)return;
        const slot=r2vKeys.find(k=>!frames[k]);
        if(!slot)throw Error("参考图已满");
        await setFrame(slot,raw);
      }
    }finally{r2vLoading=false;renderR2v();state();}
  }
  get("video-r2v-files").onchange=async e=>{
    const files=[...e.target.files];e.target.value="";
    try{
      await addR2v(files.map(file=>async()=>{
        if(file.size>12*1024*1024||!["image/png","image/jpeg","image/webp"].includes(file.type))throw Error("请选择 12 MiB 以内的图片");
        return readFile(file);
      }));
    }catch(e){toast("error","参考图读取失败",e.message);}
  };
  async function selectLibrary(items){
    if(get("video-mode").value==="r2v"){
      return addR2v(items.map(item=>async()=>{
        const r=await fetch("v1/mikuchin/reference-library/image/"+item.id,{headers:headers(),cache:"no-store"});
        if(!r.ok)throw Error("素材读取失败：HTTP "+r.status);
        return readFile(await r.blob());
      }));
    }
    const epoch=clearEpoch;
    if(get("video-mode").value==="text"){get("video-mode").value="frames";modeChanged();}
    const which=get("video-mode").value==="frames"?(!frames.first?"first":!frames.last?"last":null):"first";
    if(!which)throw Error("首尾帧已满，请先移除一张");
    let targets=which==="first"&&get("video-mode").value==="frames"&&!frames.last?["first","last"]:[which];
    for(let i=0;i<items.length;i++){
      const r=await fetch("v1/mikuchin/reference-library/image/"+items[i].id,{headers:headers(),cache:"no-store"});
      if(!r.ok)throw Error("素材读取失败：HTTP "+r.status);
      const raw=await readFile(await r.blob());
      if(epoch!==clearEpoch)return;
      await setFrame(targets[i],raw);
    }
  }
  get("video-pick-reference").onclick=()=>window.MikuchinReferenceLibrary.open({slots:()=>get("video-mode").value==="r2v"?9-r2vOrder.length:get("video-mode").value==="frames"?Number(!frames.first)+Number(!frames.last):1,select:selectLibrary});
  function exportFrame(f,size){
    if(!f)return null;
    const r=cropRect(f,size),c=node("canvas");c.width=size.w;c.height=size.h;
    c.getContext("2d").drawImage(f.img,r.x,r.y,r.w,r.h,0,0,size.w,size.h);
    let raw=c.toDataURL("image/jpeg",.94);
    if(raw.length>3500000)raw=c.toDataURL("image/jpeg",.82);
    if(raw.length>3500000)raw=c.toDataURL("image/jpeg",.68);
    return raw;
  }
  function exportR2v(f,size){
    const crop=resolutionMode==="region"&&frames[r2vOrder[0]]===f&&f.regionActive?cropRect(f,size):{x:0,y:0,w:f.img.naturalWidth,h:f.img.naturalHeight};
    const c=node("canvas");
    let scale=Math.min(1,2048/Math.max(crop.w,crop.h));
    for(let i=0;i<8;i++){
      c.width=Math.max(1,Math.round(crop.w*scale));c.height=Math.max(1,Math.round(crop.h*scale));
      c.getContext("2d").drawImage(f.img,crop.x,crop.y,crop.w,crop.h,0,0,c.width,c.height);
      const raw=c.toDataURL("image/jpeg",i===0?.88:.75);
      if(raw.length<=750000)return raw;
      scale*=.8;
    }
    throw Error("参考图文件过大");
  }
  const id=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,"0")).join("");
  form.onsubmit=async e=>{
    e.preventDefault();if(submitting||editBusy||r2vLoading||batchBusy||!service.has_key||!modelsOf(service).includes(model.value))return;
    const mode=get("video-mode").value, first=mode==="frames"?frames.first:null, last=mode==="frames"?frames.last:null;
    if(isR2v()!==(mode==="r2v")||(mode==="frames"&&!first&&!last)||(mode==="r2v"&&!r2vOrder.length))return;
    const size=currentSize();if(!size)return;
    const firstRaw=exportFrame(first,size),lastRaw=exportFrame(last,size);
    if((firstRaw?.length||0)+(lastRaw?.length||0)>7000000){get("video-submit-status").textContent="裁剪后的帧文件过大";return;}
    const audio=audioEnabled();
    const sound=audio?[get("video-audio").value.trim(),get("video-music").checked?"":"Natural scene-appropriate sound only; no background music.\nnon_diegetic_music: N/A"].filter(Boolean).join("\n"):"";
    const prompt=[get("video-prompt").value.trim(),sound?"Audio: "+sound:""].filter(Boolean).join("\n\n");
    if(!get("video-prompt").value.trim()||prompt.length>6000){get("video-submit-status").textContent="请输入画面描述，合计提示词最多 6000 字符";return;}
    const requestId=pendingId||draftId||id();pendingId=requestId;
    const payload={action:"submit",request_id:requestId,service_id:service.id,model:model.value,prompt,audio,seconds:Number(get("video-seconds").value),size:size.value,editor:{prompt:get("video-prompt").value.trim(),sound:get("video-audio").value.trim(),music:get("video-music").checked}};
    if(firstRaw)payload.first_frame=firstRaw;
    if(lastRaw)payload.last_frame=lastRaw;
    if(mode==="r2v"){
      try{payload.ref_images=r2vOrder.map(k=>exportR2v(frames[k],size));payload.ref_image_size="match";}
      catch(e){get("video-submit-status").textContent=e.message;return;}
    }
    if(draftId===requestId)payload.draft_id=draftId;
    cancelDraftTimer();submitting=true;state();get("video-submit-status").textContent="正在保存任务…";
    await draftWrites;
    try{
      const data=await request(api,payload);
      pendingId=null;draftDirty=false;draftEpoch++;rememberDraft(null);get("video-submit-status").textContent="任务已保存 · 后台生成";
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
    const r=await fetch(api+"/"+(which==="first"?"reference":which==="last"?"last-frame":which)+"/"+j.id,{headers:headers(),cache:"no-store"});
    if(!r.ok)throw Error("参考帧读取失败：HTTP "+r.status);
    const raw=await readFile(await r.blob());
    const im=new Image();im.src=raw;await im.decode();return raw;
  }
  async function restoreDraft(j){
    const {job}=await request(api+"?id="+encodeURIComponent(j.id));
    const d=job.draft_payload;if(!d)throw Error("草稿数据不可用");
    clearFrame("first");clearFrame("last");for(const k of r2vKeys)clearFrame(k);
    const svc=services.find(s=>s.id===d.service_id&&modelsOf(s).includes(d.model));
    if(svc){serviceSelect.value=svc.id;sync(serviceSelect);setModels(d.model);}
    else toast("warn","原视频模型已不可用","请重新选择服务及模型，草稿内容仍会保留。");
    get("video-mode").value=d.mode;sync(get("video-mode"));
    get("video-prompt").value=d.prompt;get("video-audio").value=d.sound;get("video-music").checked=d.music;
    get("video-audio-enabled").value=d.audio?"on":"off";sync(get("video-audio-enabled"));
    get("video-seconds").value=d.seconds;
    resolutionMode=d.resolution_mode;get("video-resolution-mode").value=resolutionMode;
    for(const [field,value] of [["fixed-width",d.fixed_width],["fixed-height",d.fixed_height],["width",d.width],["height",d.height]]){
      get("video-"+field).value=value;sync(get("video-"+field));
    }
    regionLong=d.region_long;modeChanged();
    for(const item of d.refs){
      await setFrame(item.key,item.raw);
      const f=frames[item.key];if(!f)continue;
      f.draftRaw=item.raw;f.cx=item.cx;f.cy=item.cy;f.zoom=item.zoom;f.regionChosen=item.chosen;f.redraw=!item.chosen;
      const w=f.img.naturalWidth,h=f.img.naturalHeight,r=item.intent;
      f.intent={x:r.x*w,y:r.y*h,w:r.w*w,h:r.h*h};
    }
    regionWhich=d.region_which;renderR2v();syncRegionSource();redrawFrames();
    pendingId=null;draftDirty=false;rememberDraft(j.id);get("video-submit-status").textContent="已恢复草稿";
  }
  async function editTask(j){
    if(submitting||editBusy||batchBusy||active.has(j.status)&&j.batch_draft)return;
    const saving=saveDraft();editBusy=true;const seq=++editSeq,revision=formRevision;state();await saving;
    try{
      await refreshService();
      if(seq!==editSeq||!visible)return;
      const initialRevision=formRevision;
      if(j.status==="draft"||(j.status==="failed"&&j.batch_draft)){await restoreDraft(j);if(j.status!=="draft"){rememberDraft(null);draftDirty=true;}form.scrollIntoView({block:"start",behavior:"smooth"});return;}
      const svc=services.find(s=>s.id===j.service_id&&modelsOf(s).includes(j.model));
      if(!svc)throw Error("原视频模型已不可用，请先配置相应服务");
      const refs=await Promise.all([j.has_reference?fetchFrame(j,"first"):null,j.has_last_frame?fetchFrame(j,"last"):null]);
      const multi=await Promise.all(Array.from({length:j.ref_count||0},(_,i)=>fetchFrame(j,"ref-"+(i+1))));
      if(seq!==editSeq||!visible)return;
      if(initialRevision!==formRevision)throw Error("恢复任务期间参数已变更，请重新点击编辑");
      draftEpoch++;rememberDraft(null);clearFrame("first");clearFrame("last");for(const k of r2vKeys)clearFrame(k);
      serviceSelect.value=svc.id;sync(serviceSelect);setModels(j.model);
      get("video-mode").value=j.ref_count?"r2v":j.has_last_frame||j.has_reference?"frames":"text";syncSelect(get("video-mode"));
      get("video-seconds").value=String(j.seconds);
      get("video-prompt").value=j.editor?.prompt||j.prompt;
      get("video-audio").value=j.editor?.sound||"";
      get("video-audio-enabled").value=j.audio!==false?"on":"off";sync(get("video-audio-enabled"));
      get("video-music").checked=j.editor?j.editor.music:true;
      audioControls();
      const [w,h]=j.size.split("x");
      const fixed=[...get("video-fixed-width").options].some(o=>o.value===w)&&[...get("video-fixed-height").options].some(o=>o.value===h);
      resolutionMode=fixed?"fixed":"custom";get("video-resolution-mode").value=resolutionMode;
      if(fixed){get("video-fixed-width").value=w;get("video-fixed-height").value=h;}
      else{get("video-width").value=w;get("video-height").value=h;}
      modeChanged();
      if(refs[0])await setFrame("first",refs[0]);
      if(refs[1])await setFrame("last",refs[1]);
      for(let i=0;i<multi.length;i++)await setFrame(r2vKeys[i],multi[i]);
      formChanged();redrawFrames();
      get("video-submit-status").textContent="已恢复任务参数，编辑后可手动生成";
      form.scrollIntoView({block:"start",behavior:"smooth"});
      toast("success","已恢复视频任务参数",j.editor?"原记录保留，未提交生成":"历史提示词按原文恢复，已关闭自动追加音乐限制");
    }catch(e){toast("error","编辑视频任务失败",e.message);}
    finally{editBusy=false;state();if(j.status!=="draft"){draftDirty=true;scheduleDraft();}}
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
    if(j.status==="draft")return "未提交";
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
    get("video-queue-drafts").disabled=batchBusy||submitting||editBusy||r2vLoading||!jobs.some(j=>j.status==="draft");
    const filter=taskFilter;
    const shown=jobs.filter(j=>filter==="all"||(filter==="active"&&active.has(j.status))||(filter==="completed"&&j.status==="completed")||(filter==="draft"&&j.status==="draft")||(filter==="failed"&&!active.has(j.status)&&!["completed","draft"].includes(j.status)));
    get("video-task-count").textContent=jobs.length+" 条任务 · "+jobs.filter(j=>active.has(j.status)).length+" 进行中";
    const keep=new Set(jobs.map(j=>j.id));
    for(const [ident,row] of taskRows)if(!keep.has(ident)){
      previewObserver?.unobserve(row);window.MikuchinSecureImages.clearWithin(row);row.remove();taskRows.delete(ident);
      previewQueue.delete(ident);previewPending.delete(ident);if(posters.has(ident)){URL.revokeObjectURL(posters.get(ident));posters.delete(ident);}
    }
    if(!shown.length){list.replaceChildren(node("p","muted small","暂无视频任务"));return;}
    const rows=[];
    for(const j of shown){
      const row=rowFor(j);row.dataset.state=j.status==="draft"?"draft":j.status==="completed"?"success":active.has(j.status)?"running":"failed";
      const [badge,meta,timer]=row.querySelector(".img-job-top").children;
      badge.textContent=labels[j.status]||j.status;
      const kind=j.ref_count?"多图参考 ("+j.ref_count+")":j.has_last_frame?(j.has_reference?"首尾帧":"仅尾帧"):j.has_reference?"图生视频":"文生视频";
      meta.textContent=[new Date(j.created_at*1000).toLocaleString(),j.model,kind,j.seconds+" 秒",j.size].join(" · ");
      timer.textContent=elapsed(j);timer.classList.toggle("img-job-timer-legacy",!j.started_at);
      const prompt=row.querySelector(".img-job-prompt");prompt.textContent=j.prompt;prompt.title=j.prompt;
      const phase=row.querySelector(".img-job-phase");phase.textContent=labels[j.status]+(typeof j.progress==="number"&&active.has(j.status)?" · "+j.progress+"%":"");
      const error=row.querySelector("details");error.hidden=!j.error;
      error.querySelector(".img-job-error-text").textContent=j.error||"";
      const ops=row.querySelector(".img-job-ops");
      if(ops.dataset.status!==j.status){
        ops.dataset.status=j.status;ops.replaceChildren();
        if(!j.batch_draft||!active.has(j.status))ops.append(taskAction("编辑",()=>void editTask(jobs.find(x=>x.id===j.id)||j)));
        ops.append(taskAction("日志",()=>openLog(j)));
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
          else if(j.has_reference||j.has_last_frame||j.ref_count){img.hidden=false;window.MikuchinSecureImages.observe(img,api+"/"+(j.ref_count?"ref-1":j.has_reference?"reference":"last-frame")+"/"+j.id);}
          b.append(img,node("span","video-job-play-icon","▶"),node("span","video-job-duration",j.seconds+"s"));
          b.onclick=()=>void openMedia(j);output.append(b);
          previewObserver?.observe(row);
        }else output.textContent=j.status==="draft"?"未提交":active.has(j.status)?"生成中":"尚无视频";
      }
      rows.push(row);
    }
    // Retain existing DOM nodes on status polling instead of rebuilding thumbnails.
    for(let i=0;i<rows.length;i++)if(list.children[i]!==rows[i])list.insertBefore(rows[i],list.children[i]||null);
    while(list.children.length>rows.length)list.lastElementChild.remove();
    if(logDialog.open)void renderLog();
  }
  async function action(j,action){
    try{if(action==="delete_record"&&j.id===draftId){cancelDraftTimer();await draftWrites;draftEpoch++;draftDirty=false;rememberDraft(null);pendingId=null;}await request(api,{action,id:j.id});if(action==="delete_record"){listSeq++;fetching=false;jobs=jobs.filter(x=>x.id!==j.id);render();}await refreshJobs();}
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
    if(window.MikuchinAndroid?.saveVideo){window.MikuchinAndroid.saveVideo(mediaId);return;}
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
  get("video-queue-drafts").onclick=async()=>{
    if(batchBusy||submitting||editBusy||r2vLoading)return;
    const saving=saveDraft();batchBusy=true;state();
    try{
      await saving;
      if(draftDirty&&meaningfulDraft())throw Error("当前草稿尚未成功保存，请先保存再提交。");
      listSeq++;fetching=false;
      const data=await request(api);jobs=data.jobs||[];render();
      const ids=jobs.filter(j=>j.status==="draft").map(j=>j.id),count=ids.length;
      if(!count)return;
      if(!confirm("按创建时间从早到晚提交 "+count+" 条草稿？将逐条调用视频 API，可能产生费用；失败会跳过，不会自动重新提交。"))return;
      const result=await request(api,{action:"queue_drafts",ids});
      if(result.ids?.includes(draftId)){
        cancelDraftTimer();draftEpoch++;draftDirty=false;rememberDraft(null);pendingId=null;
        batchBusy=false;draftReady=false;await get("video-clear").onclick();draftReady=true;batchBusy=true;
      }
      listSeq++;fetching=false;await refreshJobs();
      toast("success","已加入视频队列",result.queued+" 条草稿将按顺序执行，单条失败不影响后续任务。");
    }catch(e){toast("error","草稿提交失败",e.message);}
    finally{batchBusy=false;state();}
  };
  get("video-refresh").onclick=()=>void refreshJobs();
  get("video-open-settings").onclick=()=>{showTab("settings");get("video-api-settings").scrollIntoView({block:"nearest"});};
  async function refresh(){
    visible=true;await Promise.all([refreshService(),refreshJobs()]);
    if(!draftInitialized){
      draftInitialized=true;
      const saved=store.get(draftKey,null),j=jobs.find(x=>x.status==="draft"&&(saved===null||x.id===saved));
      if(j&&!meaningfulDraft()){
        editBusy=true;state();
        try{await restoreDraft(j);}catch(e){get("video-submit-status").textContent="恢复草稿失败："+e.message;}
        finally{editBusy=false;}
      }
      draftReady=true;state();
    }
    if(visible&&!timer)timer=setInterval(()=>void refreshJobs(),3000);
  }
  function deactivate(){
    if(draftTimer!==null)void saveDraft();visible=false;editSeq++;previewQueue.clear();if(timer){clearInterval(timer);timer=null;}if(dialog.open)dialog.close();if(logDialog.open)logDialog.close();if(get("video-audio-dialog").open)get("video-audio-dialog").close();
  }
  window.MikuchinVideoStudio={refresh,refreshSettings,deactivate,openMedia,closeMedia,closePlayer:()=>{if(dialog.open)dialog.close();}};
  modeChanged();
  if(!get("view-video").hidden)void refresh();
  if(!get("view-settings").hidden)void refreshSettings();
})();
