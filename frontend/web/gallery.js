// Mikuchin unified image gallery — index-backed, no direct filesystem access.
"use strict";
(() => {
  const $g = id => document.getElementById(id);
  const api = "v1/mikuchin/gallery";
  const secure = window.MikuchinSecureImages;
  const translate = value => window.MikuchinI18n?.translate(value) || value;
  const limit = 60;
  let page=1,pageSize=14,resizeTimer=null,pageIntent=0;
  const cards=new Map();
  let items = [], total = 0, loading = false, multi = false;
  let category="all", tags=[], pendingReset=false, listRequest=null;
  let tagDialog=null;
  let videoItems=[],videoRevision=0;
  const videoApi="v1/mikuchin/video-jobs";
  function videoMode(){
    const on=category==="video";
    $g("gallery-grid").hidden=on;
    $g("gallery-video-grid").hidden=!on;
    $g("gallery-show-nsfw").closest("label").hidden=on;
    $g("gallery-select-mode").hidden=on;
    $g("gallery-new-tag").hidden=on;
    if(on){multi=false;selected.clear();$g("gallery-selection-bar").hidden=true;}
    return on;
  }
  function renderVideos(){
    const host=$g("gallery-video-grid");
    secure.clearWithin(host);host.replaceChildren();
    total=videoItems.length;
    page=Math.min(page,Math.max(1,Math.ceil(total/pageSize)));
    $g("gallery-empty").textContent="暂无视频记录";$g("gallery-empty").hidden=!!total;
    $g("gallery-count").textContent=total+" 个视频";
    for(const item of videoItems.slice((page-1)*pageSize,page*pageSize)){
      const card=make("article","video-gallery-card"),open=make("button","gallery-card");
      open.type="button";open.setAttribute("aria-label","播放视频");
      const frame=make("div","gallery-card-media");
      if(item.has_reference||item.has_last_frame||item.ref_count){
        const img=make("img");img.alt="参考帧";
        frame.append(img);secure.observe(img,videoApi+"/"+(item.ref_count?"ref-1":item.has_reference?"reference":"last-frame")+"/"+item.id);
      }
      frame.append(make("span","video-gallery-play","▶"));
      const meta=make("div","gallery-card-meta");
      meta.append(make("strong","",item.model||"视频"),make("span","",item.seconds+" 秒 · "+item.size));
      open.append(frame,meta);open.onclick=()=>void window.MikuchinVideoStudio?.openMedia(item);
      const actions=make("div","video-task-actions"),del=make("button","st-btn st-btn--secondary","删除");del.type="button";
      del.onclick=async()=>{
        if(!confirm("删除此视频及对应任务记录？"))return;
        try{
          const r=await fetch(videoApi,{method:"POST",headers:headers(true),body:JSON.stringify({action:"delete",id:item.id})});
          if(!r.ok)throw Error((await r.json()).error?.message||"HTTP "+r.status);
          await loadVideos();
        }catch(e){toast("error","视频删除失败",e.message);}
      };
      actions.append(del);card.append(open,actions);host.append(card);
    }
    renderPages();updateTagArrows();
  }
  async function loadVideos(){
    const rev=++videoRevision;
    try{
      const r=await fetch(videoApi+"?completed=1",{headers:headers(),cache:"no-store"});
      if(!r.ok)throw Error("HTTP "+r.status);
      const data=await r.json();
      if(rev!==videoRevision||category!=="video")return;
      videoItems=data.jobs||[];
      if($g("gallery-order").value==="oldest")videoItems.reverse();
      pageSize=calculatePageSize();renderVideos();
    }catch(e){if(rev===videoRevision&&category==="video")toast("error","视频加载失败",e.message);}
  }
  function chooseCategory(value) {
    if(category===value)return;
    category=value; pageIntent++;page=1; videoRevision++;fetchVersion++;listRequest?.abort();listRequest=null;loading=false;
    if(lightbox!==-1)close();
    renderTags();videoMode();
    if(category==="video"){void loadVideos();return;}
    $g("gallery-empty").textContent="暂无生图记录";void load(true);
  }
  function renderTags() {
    const host=$g("gallery-custom-tags");if(!host)return;
    const existing=Array.from(host.children);
    if(existing.length!==tags.length||tags.some((t,i)=>existing[i]?.dataset.category!==t.id||existing[i]?.textContent!==t.name)){
      host.replaceChildren();
      for(const tag of tags){
        const tab=make("button","gallery-custom-tag",tag.name);
        tab.type="button";tab.dataset.category=tag.id;tab.title="双击重命名，右键删除";
        tab.addEventListener("dblclick",event=>{event.preventDefault();renameTag(tag,tab);});
        tab.addEventListener("contextmenu",event=>{event.preventDefault();void deleteTag(tag);});
        let timer=null, start=null, held=false;
        const clear=()=>{clearTimeout(timer);timer=null;start=null;};
        tab.addEventListener("pointerdown",event=>{
          if(event.pointerType!=="touch")return;
          held=false;start=[event.clientX,event.clientY];
          timer=setTimeout(()=>{held=true;clear();openTagMenu(tag,tab);},550);
        });
        tab.addEventListener("pointermove",event=>{if(start&&Math.hypot(event.clientX-start[0],event.clientY-start[1])>10)clear();});
        for(const name of ["pointerup","pointercancel","pointerleave"])tab.addEventListener(name,clear);
        tab.addEventListener("click",event=>{if(held){event.stopPropagation();held=false;}});
        host.append(tab);
      }
    }
    for(const button of $g("gallery-tags").querySelectorAll("[data-category]"))
      button.setAttribute("aria-pressed",String(button.dataset.category===category));
    updateTagArrows();
  }
  async function mutateTag(body) {
    const answer=await request(body);
    tags=answer.tags||[];
    if(category!=="all"&&category!=="favorites"&&category!=="video"&&!tags.some(t=>t.id===category))category="all";
    renderTags();
    return answer;
  }
  async function addTag() {
    const name=prompt("新增标签名称");if(name===null||!name.trim())return;
    try {const answer=await mutateTag({action:"tag_create",name:name.trim()});chooseCategory(answer.tag_id);}
    catch(error){toast("error","新增标签失败",String(error.message||error));}
  }
  function renameTag(tag,tab) {
    const input=make("input","gallery-tag-name-input");input.value=tag.name;input.maxLength=40;
    tab.replaceWith(input);input.focus();input.select();
    let done=false;
    const finish=async(save)=>{
      if(done)return;done=true;const name=input.value.trim();input.replaceWith(tab);
      if(!save||!name||name===tag.name)return;
      try{await mutateTag({action:"tag_rename",tag_id:tag.id,name});}
      catch(error){toast("error","重命名失败",String(error.message||error));}
    };
    input.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key==="Escape"){event.preventDefault();void finish(event.key==="Enter");}});
    input.addEventListener("blur",()=>void finish(true));
  }
  async function deleteTag(tag) {
    if(!confirm("删除标签「"+tag.name+"」？图片文件、收藏和其他标签不受影响。"))return;
    try {const previous=category;await mutateTag({action:"tag_delete",tag_id:tag.id});if(previous!==category)await load(true);}
    catch(error){toast("error","删除标签失败",String(error.message||error));}
  }
  function openTagMenu(tag,tab) {
    document.querySelector(".gallery-tag-context")?.remove();
    const menu=make("div","gallery-tag-context"),rect=tab.getBoundingClientRect();
    menu.style.left=Math.max(8,Math.min(rect.left,window.innerWidth-150))+"px";
    menu.style.top=Math.min(rect.bottom+5,window.innerHeight-100)+"px";
    const rename=make("button","","重命名"),remove=make("button","","删除标签");
    rename.type=remove.type="button";menu.append(rename,remove);document.body.append(menu);
    const close=()=>{menu.remove();document.removeEventListener("pointerdown",outside,true);};
    const outside=event=>{if(!menu.contains(event.target))close();};
    rename.onclick=()=>{close();renameTag(tag,tab);};remove.onclick=()=>{close();void deleteTag(tag);};
    document.addEventListener("pointerdown",outside,true);
  }
  function updateOrganization(updated) {
    const index=new Map((updated||[]).map(item=>[item.id,item]));
    for(const item of items)if(index.has(item.id))Object.assign(item,index.get(item.id));
  }
  async function markFavorite(ids,flag) {
    if(!ids.length)return;
    try{
      for(let i=0;i<ids.length;i+=150){
        const answer=await request({action:"favorite",ids:ids.slice(i,i+150),favorite:flag});
        updateOrganization(answer.updated);
      }
      if(category==="favorites"&&!flag){await load(true);}
      else{render();if(lightbox!==-1)showViewer();}
    }catch(error){toast("error","收藏操作失败",String(error.message||error));}
  }
  function positionFavorite() {
    const star=$g("gallery-favorite-star"),wrap=$g("gallery-viewer-wrap"),item=items[lightbox];
    if(!star||!wrap||!item)return;
    const full=$g("gallery-full"),rect=wrap.getBoundingClientRect();
    const w=full.naturalWidth||item.width,h=full.naturalHeight||item.height;
    if(!w||!h||!rect.width||!rect.height)return;
    const fit=Math.min(rect.width/w,rect.height/h);
    const right=Math.min(rect.width,rect.width/2+w*fit*zoom/2+panX);
    const top=Math.max(0,rect.height/2-h*fit*zoom/2+panY);
    const header=$g("gallery-viewer").querySelector(".gallery-viewer-top")?.getBoundingClientRect();
    star.style.right=Math.max(8,rect.width-right+10)+"px";
    star.style.top=Math.max(10,top+10,(header?.bottom||0)-rect.top+6)+"px";
  }
  async function openTagDialog(ids,single) {
    if(!ids.length)return;
    const dialog=$g("gallery-tag-dialog");
    if(dialog.open)return;
    $g("gallery-tag-create-row").hidden=true;
    $g("gallery-tag-create-name").value="";
    // Native dialog remains within the fullscreen element while viewing.
    (lightbox===-1?$g("view-gallery"):$g("gallery-viewer")).append(dialog);
    const item=single?items.find(x=>x.id===ids[0]):null;
    const options=$g("gallery-tag-options");options.replaceChildren();
    for(const tag of tags){
      const label=make("label","gallery-tag-choice"),input=make("input","");
      input.type="checkbox";input.value=tag.id;input.checked=!!item?.tags?.includes(tag.id);
      label.append(input,make("span","",tag.name));options.append(label);
    }
    dialog.returnValue="cancel";
    tagDialog={ids:[...ids],single};
    dialog.showModal();
  }
  async function createDialogTag() {
    const field=$g("gallery-tag-create-name"),button=$g("gallery-tag-create-save");
    const name=field.value.trim();
    if(!name||button.disabled)return;
    button.disabled=true;
    try{
      const answer=await mutateTag({action:"tag_create",name});
      const tag=tags.find(t=>t.id===answer.tag_id);
      if(tag&&$g("gallery-tag-dialog").open){
        const label=make("label","gallery-tag-choice"),input=make("input","");
        input.type="checkbox";input.value=tag.id;input.checked=true;
        label.append(input,make("span","",tag.name));
        $g("gallery-tag-options").append(label);
      }
      field.value="";$g("gallery-tag-create-row").hidden=true;
    }catch(e){toast("error","新增标签失败",String(e.message||e));}
    finally{button.disabled=false;}
  }
  let generationJob=null, generationRequest=0;
  function closeGenerationInfo(){
    const dialog=$g("gallery-generation-dialog");
    if(dialog.open)dialog.close();
  }
  function renderGenerationInfo(job,item){
    const host=$g("gallery-generation-content");
    host.replaceChildren();
    if(!job){host.append(make("p","","此图片没有可恢复的原始生图任务。旧版本已经删除的记录无法找回。"));return;}
    const req=job.request||{},res=job.result||{};
    const params=make("div","gallery-generation-params");
    const field=(label,value,full=false)=>{
      if(value==null||value==="")return;
      const row=make("div","gallery-generation-field"+(full?" gallery-generation-field--full":""));
      row.append(make("span","",label),make("span","",String(value)));params.append(row);
    };
    field("模型",res.model||item.model||job.profile_id);
    field("生图服务",req.strata_image_profile||job.profile_id);
    field("请求分辨率",req.size||job.requested_size);
    field("实际分辨率",res.size||[item.width,item.height].filter(Boolean).join("×"));
    field("步数",req.steps);field("Seed",req.seed);field("LoRA",req.strata_lora_id);
    field("重绘强度",req.strata_denoise_strength);field("超分",req.strata_upscale);
    field("自动重试",req.strata_auto_retry??0);field("超时也重试",req.strata_retry_timeout?"是":"否");
    field("耗时",job.elapsed_s==null?null:job.elapsed_s+" 秒");
    field("生成时间",job.created?new Date(job.created*1000).toLocaleString():null);
    field("自然语言",req.natural_prompt,true);
    field("额外提示词",req.extra_prompt,true);
    field("实际 Prompt",req.prompt,true);
    if(req.positive_prompt!==req.prompt)field("Positive Prompt",req.positive_prompt,true);
    field("Negative Prompt",req.negative_prompt,true);
    host.append(params);
    if(job.hidden)host.append(make("span","muted small","原任务已从任务列表隐藏，生图信息仍保留。"));
    const refs=req.strata_reference_assets||[];
    host.append(make("strong","","参考图（"+refs.length+"）"));
    if(!refs.length){host.append(make("span","muted small","无参考图"));return;}
    const grid=make("div","gallery-generation-refs");
    const showRefs=()=>{
      grid.replaceChildren();
      for(const [index,asset] of refs.entries()){
        const tile=make("button","gallery-generation-ref");
        tile.type="button";tile.title="查看参考图";
        tile.setAttribute("aria-label","查看参考图 "+(index+1));
        tile.onclick=()=>window.MikuchinImageStudio.showReferenceImages(refs,index);
        const image=make("img","");image.alt=asset.name||"参考图";tile.append(image,make("div","",asset.name||"参考图"));
        grid.append(tile);
        void secure.load(image,"v1/mikuchin/image-job-reference/"+asset.id).catch(()=>{image.alt="参考图不可用";});
      }
    };
    host.append(grid);
    if(masked(item)&&!revealed){
      const button=make("button","st-btn st-btn--secondary","显示参考图");button.type="button";button.onclick=showRefs;grid.append(button);
    }else showRefs();
  }
  async function openGenerationInfo(){
    const item=items[lightbox],dialog=$g("gallery-generation-dialog");
    if(!item||dialog.open)return;
    const seq=++generationRequest;generationJob=null;
    const host=$g("gallery-generation-content");
    secure.clearWithin(host);host.replaceChildren(make("p","","正在读取生图信息…"));
    $g("gallery-generation-edit").disabled=$g("gallery-generation-retry").disabled=true;
    dialog.showModal();
    try{
      const response=await fetch("v1/mikuchin/image-jobs?image_id="+encodeURIComponent(item.id),{headers:headers(),cache:"no-store"});
      const data=await response.json();
      if(!response.ok)throw Error(data.error?.message||"HTTP "+response.status);
      if(seq!==generationRequest||!dialog.open)return;
      generationJob=data.job||null;
      renderGenerationInfo(generationJob,item);
      $g("gallery-generation-edit").disabled=!generationJob||generationJob.state==="running";
      $g("gallery-generation-retry").disabled=!generationJob||!["success","failed"].includes(generationJob.state);
    }catch(e){
      if(seq===generationRequest&&dialog.open)host.replaceChildren(make("p","","读取失败："+String(e.message||e)));
    }
  }
  $g("gallery-generation-info").addEventListener("click",()=>void openGenerationInfo());
  $g("gallery-generation-close").addEventListener("click",closeGenerationInfo);
  $g("gallery-generation-dialog").addEventListener("close",()=>{
    generationRequest++;generationJob=null;
    secure.clearWithin($g("gallery-generation-content"));
    $g("gallery-generation-content").replaceChildren();
  });
  $g("gallery-generation-edit").addEventListener("click",async()=>{
    const job=generationJob,button=$g("gallery-generation-edit");
    if(!job||button.disabled)return;
    button.disabled=true;
    try{
      if(await window.MikuchinImageStudio?.editFromGallery(job)){
        closeGenerationInfo();close();
        $g("tab-btn-images").click();
      }
    }finally{button.disabled=false;}
  });
  $g("gallery-generation-retry").addEventListener("click",async()=>{
    const job=generationJob,button=$g("gallery-generation-retry");
    if(!job||button.disabled||!confirm("按原始参数和参考图重新提交生图任务？API 服务可能再次计费。"))return;
    button.disabled=true;
    try{await window.MikuchinImageStudio?.retryFromGallery(job);}
    finally{button.disabled=false;}
  });
  async function finishTagDialog() {
    const dialog=$g("gallery-tag-dialog"),ctx=tagDialog;tagDialog=null;
    if(!ctx||dialog.returnValue!=="confirm")return;
    const tag_ids=Array.from($g("gallery-tag-options").querySelectorAll("input:checked"),input=>input.value);
    try{
      for(let i=0;i<ctx.ids.length;i+=150){
        const answer=await request({action:ctx.single?"tags_set":"tags_add",ids:ctx.ids.slice(i,i+150),tag_ids});
        updateOrganization(answer.updated);
      }
      if(ctx.single&&category!=="all"&&category!=="favorites"&&!tag_ids.includes(category)){await load(true);}
      else{render();if(lightbox!==-1)showViewer();}
      toast("success","标签已保存");
    }catch(error){toast("error","标签操作失败",String(error.message||error));}
  }
  let selected = new Set(), lightbox = -1, revealed = false;
  let visibleNsfw = false, fetchVersion = 0;
  let variant = "upscaled", zoom = 1, panX = 0, panY = 0;
  const fingers = new Map();
  const upscaleJobs = new Map();
  let pinch = null, dragStart = null, lastTap = null, chromeVisible = true;
  const appliedUpscales = new Set();
  let pollingUpscales = false, tapTimer = null;
  let expectedFullSrc = "", preloadTimer = null;
  const neighborPreloads = new Map();

  function fullSrc(item, selectedVariant = "upscaled") {
    if (!item) return "";
    const pair = Boolean(item.variants?.original && item.variants?.upscaled);
    const imageId = pair && selectedVariant === "original" ? item.variants.original : item.id;
    return "v1/images/files/" + imageId + ".png";
  }

  // Only the two immediate neighbors receive full-resolution preloads. Never
  // compete with the foreground image fetch, and bound decoded-image memory.
  function prefetchNeighbors() {
    if (preloadTimer != null) clearTimeout(preloadTimer);
    preloadTimer = setTimeout(() => {
      preloadTimer = null;
      if (lightbox < 0 || lightbox >= items.length) return;
      const urls = new Set();
      for (const offset of [-1, 1]) {
        const index = (lightbox + offset + items.length) % items.length;
        if (index === lightbox) continue;
        const url = fullSrc(items[index]);
        if (url) urls.add(url);
      }
      for (const [url] of neighborPreloads) {
        if (!urls.has(url)) neighborPreloads.delete(url);
      }
      for (const url of urls) {
        if (neighborPreloads.has(url)) continue;
        neighborPreloads.set(url, true);
        void secure.prefetch(url).catch(() => neighborPreloads.delete(url));
      }
      // Warm the next metadata page before the user reaches its boundary.
      if (items.length < total && lightbox >= items.length - 3 && !loading) {
        void load(false);
      }
    }, 160);
  }

  const sourceLabel = value => ({
    studio:"生图",chat:"聊天",local:"本地",api:"API"
  })[value] || value || "—";
  const dateLabel = seconds => {
    const n = Number(seconds);
    if (!Number.isFinite(n) || !n) return "—";
    try {return new Date(n * 1000).toLocaleString(document.documentElement.lang || "zh-CN", {
      year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"
    });} catch {return "—";}
  };
  async function request(body) {
    const options = {headers:headers(Boolean(body)),cache:"no-store"};
    if (body) {options.method="POST";options.body=JSON.stringify(body);}
    const response = await fetch(api,options);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(result.error?.message || "HTTP " + response.status);
    return result;
  }
  const masked = item => Boolean(item?.nsfw && !visibleNsfw);
  function make(tag, cls, value) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (value != null) node.textContent = value;
    return node;
  }
  function setSelectionUI() {
    $g("gallery-selection-bar").hidden = !multi;
    $g("gallery-select-mode").hidden = multi;
    $g("gallery-select-mode").textContent = "选择";
    $g("gallery-batch-tags").disabled = !selected.size;
    $g("gallery-batch-favorite").disabled = !selected.size;
    $g("gallery-batch-favorite").textContent=category==="favorites"?"取消收藏所选":"收藏所选";
    $g("gallery-selected-count").textContent = "已选择 " + selected.size + " 张";
    $g("gallery-delete-selected").disabled = !selected.size;
    $g("gallery-batch-nsfw").disabled = !selected.size;
    $g("gallery-delete-selected").textContent = selected.size ? "删除所选 (" + selected.size + ")" : "删除所选";
  }
  function updateTagArrows(){
    const strip=$g("gallery-tags"),prev=$g("gallery-tags-prev"),next=$g("gallery-tags-next");
    if(!strip||!prev||!next)return;
    const overflow=strip.scrollWidth>strip.clientWidth+2;
    // Reserve both arrows together so their appearance cannot oscillate.
    prev.hidden=next.hidden=!overflow;
    prev.disabled=strip.scrollLeft<=1;
    next.disabled=strip.scrollLeft+strip.clientWidth>=strip.scrollWidth-2;
  }
  function fitGalleryPage(width,height,gap,min,meta,forcedColumns=0){
    const cols=forcedColumns||Math.max(1,Math.floor((width+gap)/(min+gap)));
    const cardWidth=(width-gap*(cols-1))/cols;
    const rowHeight=cardWidth+meta+1; // square media inside a 1px border
    return Math.min(120,cols*Math.max(1,Math.floor((height+gap+Math.min(24,rowHeight*0.12))/(rowHeight+gap))));
  }
  function calculatePageSize(){
    const grid=$g(category==="video"?"gallery-video-grid":"gallery-grid"),view=$g("view-gallery"),panel=grid.closest(".gallery-panel");
    if(view.hidden||!grid.clientWidth)return pageSize;
    const style=getComputedStyle(grid),gap=parseFloat(style.columnGap)||0;
    const panelStyle=getComputedStyle(panel);
    // Measure the viewport and fixed layout chrome, not the previous category's cards.
    const toolbar=panel.querySelector(".gallery-toolbar"),selection=$g("gallery-selection-bar");
    const footer=panel.querySelector(".gallery-footer");
    const px=(element,property)=>parseFloat(getComputedStyle(element)[property])||0;
    const outer=element=>element.offsetHeight+px(element,"marginTop")+px(element,"marginBottom");
    const available=view.clientHeight-px(panel,"marginTop")-px(panel,"marginBottom")
      -px(panel,"paddingTop")-px(panel,"paddingBottom")-px(panel,"borderTopWidth")-px(panel,"borderBottomWidth")
      -outer(toolbar)-(selection.hidden?0:outer(selection))-outer(footer);
    const meta=parseFloat(style.getPropertyValue("--gallery-meta-height"))||54;
    return fitGalleryPage(grid.clientWidth,available,gap,innerWidth<=760?125:168,meta,innerWidth<=400?2:0);
  }
  function pageNumbers(current,count){
    const nums=new Set([1,count]);
    if(current<=3){for(let n=1;n<=Math.min(3,count);n++)nums.add(n);}
    else if(current>=count-2){for(let n=Math.max(1,count-2);n<=count;n++)nums.add(n);}
    else for(let n=current-1;n<=Math.min(count,current+2);n++)nums.add(n);
    const result=[];let previous=0;
    for(const n of [...nums].sort((a,b)=>a-b)){
      if(previous&&n>previous+1)result.push("…");
      result.push(n);previous=n;
    }
    return result;
  }
  function renderPages(){
    const host=$g("gallery-pages");if(!host)return;
    const count=Math.max(1,Math.ceil(total/pageSize));
    host.replaceChildren();
    if(!total)return;
    const button=(label,target,current=false)=>{
      const b=make("button","",label);b.type="button";
      if(current)b.setAttribute("aria-current","page");
      b.disabled=target<1||target>count;
      b.onclick=()=>void goPage(target);host.append(b);
    };
    if(page>1)button("« 上一页",page-1);
    for(const n of pageNumbers(page,count)){
      if(typeof n==="number")button(String(n),n,n===page);
      else host.append(make("span","",n));
    }
    if(page<count)button("下一页 »",page+1);
  }
  async function goPage(target){
    const count=Math.max(1,Math.ceil(total/pageSize));
    if(target<1||target>count)return;
    if(category==="video"){page=target;renderVideos();return;}
    const intent=++pageIntent;page=target;render();
    // Metadata is small; sequential batches preserve the global viewer index.
    while(intent===pageIntent&&!$g("view-gallery").hidden&&items.length<Math.min(total,page*pageSize)){
      if(loading){await new Promise(r=>setTimeout(r,50));continue;}
      const before=items.length;await load(false);
      if(items.length<=before)break;
    }
    if(intent===pageIntent)render();
  }
  function render() {
    if(category==="video"){renderVideos();return;}
    const grid=$g("gallery-grid");
    $g("gallery-count").textContent=total+" 张";
    $g("gallery-empty").hidden=Boolean(total||loading);
    $g("gallery-more").hidden=true;
    page=Math.min(page,Math.max(1,Math.ceil(total/pageSize)));
    const start=(page-1)*pageSize,end=Math.min(items.length,start+pageSize);
    const wanted=new Set();
    for(let index=start;index<end;index++){
      const item=items[index];if(!item)continue;
      wanted.add(item.id);
      let card=cards.get(item.id);
      if(!card){
        card=make("button","gallery-card");card.type="button";card.dataset.galleryId=item.id;
        const frame=make("div","gallery-card-media"),img=make("img","");
        img.decoding="async";frame.append(img);card.append(frame,make("div","gallery-card-meta"));
        secure.observe(img,api + "/thumb/" + item.id);
        card.addEventListener("click",()=>multi?toggle(item.id):open(items.findIndex(x=>x.id===item.id)));
        cards.set(item.id,card);
      }
      const active=selected.has(item.id),frame=card.firstElementChild,img=frame.firstElementChild,desc=card.lastElementChild;
      card.className="gallery-card"+(active?" gallery-selected":"")+(multi?" is-selecting":"");
      card.setAttribute("aria-label","查看生成图片 "+(item.model||item.id));
      card.setAttribute("aria-pressed",String(multi&&active));
      img.className=masked(item)?"gallery-blurred":"";
      img.alt=item.model||"生成图片";
      // Keep the img and its Blob URL; only replace overlay and metadata.
      while(frame.children.length>1)frame.lastElementChild.remove();
      if(item.nsfw&&masked(item)){const shade=make("div","gallery-spoiler");shade.append(make("span","","NSFW · 已隐藏"));frame.append(shade);}
      if(multi)frame.append(make("span","gallery-select-mark",active?"✓":""));
      if((item.variant_count||1)>1){const badge=make("span","gallery-pair-badge",String(item.variant_count));badge.title="原图和 4× 超分图";frame.append(badge);}
      frame.append(make("span","gallery-source-label",sourceLabel(item.source)));
      if(item.favorite)frame.append(make("span","gallery-card-favorite","★"));
      desc.replaceChildren(make("strong","",item.model||"历史生成图片"),make("span","",dateLabel(item.created)+" · "+item.width+"×"+item.height));
      const at=grid.children[index-start];
      if(at!==card)grid.insertBefore(card,at||null);
    }
    for(const [id,card] of cards){
      if(!wanted.has(id)){secure.clearWithin(card);card.remove();cards.delete(id);}
    }
    setSelectionUI();renderPages();updateTagArrows();
  }
  function toggle(id) {
    if (selected.has(id)) selected.delete(id); else selected.add(id);
    render();
  }
  async function load(reset = true) {
    if(category==="video"){videoMode();await loadVideos();return;}
    if (loading && !reset)return;
    if(reset && listRequest)listRequest.abort();
    loading=true;
    const version=++fetchVersion;
    const request=new AbortController();listRequest=request;
    const timer=setTimeout(()=>request.abort(),15000);
    if (reset && lightbox !== -1) close();
    const previousLength = reset ? 0 : items.length;
    $g("gallery-empty").hidden=true;
    $g("gallery-more").disabled=true;
    try {
      const query = new URLSearchParams({
        category,
        order:$g("gallery-order").value,
        limit:String(limit),offset:String(reset?0:items.length)
      });
      const response = await fetch(api+"?"+query.toString(),
        {headers:headers(),cache:"no-store",signal:request.signal});
      const answer = await response.json().catch(() => ({}));
      if (!response.ok) throw Error(answer.error?.message || "HTTP "+response.status);
      if (fetchVersion !== version || request.signal.aborted) return;
      if(reset){items=[];selected.clear();if(lightbox===-1)pageSize=calculatePageSize();}
      const wasWaitingForPage = lightbox >= items.length && lightbox !== -1;
      total=answer.total || 0;
      tags=Array.isArray(answer.tags)?answer.tags:[];renderTags();
      items.push(...(Array.isArray(answer.items)?answer.items:[]));
      // A newly requested page belongs behind the overlay. Avoid rebuilding
      // the entire thumbnail grid on the critical swipe-to-paint path.
      if (lightbox === -1) render();
      else {
        $g("gallery-count").textContent = total + " 张";
        $g("gallery-more").hidden = true;
      }
      if (wasWaitingForPage && lightbox < items.length) showViewer();
      else if (!wasWaitingForPage && lightbox >= 0 && items.length > previousLength) prefetchNeighbors();
      else if (wasWaitingForPage && items.length === previousLength) {
        $g("gallery-image-loading").textContent="暂时无法加载下一页，请向左滑返回";
      }
    } catch(e) {
      if(fetchVersion!==version)return;
      toast("error","画廊加载失败",request.signal.aborted?"请求超时，请重试":String(e.message||e),6000);
      if (!items.length) $g("gallery-empty").textContent = "画廊加载失败，请检查服务连接";
      $g("gallery-empty").hidden=Boolean(items.length);
      if (lightbox >= items.length && lightbox !== -1) {
        $g("gallery-image-loading").textContent="加载失败，请返回上一张重试";
      }
    } finally {
      clearTimeout(timer);
      if(fetchVersion!==version)return;
      listRequest=null;loading=false;
      $g("gallery-more").disabled=false;
      $g("gallery-more").hidden = true;
      // Rapid gestures may have queued an index beyond one page. Keep
      // fetching in the background rather than blocking those gestures.
      if (lightbox >= items.length && lightbox < total && items.length > previousLength) {
        setTimeout(() => {if (lightbox >= items.length && !loading) void load(false);},0);
      }
    }
  }
  function open(index) {
    if (!items[index]) return;
    lightbox=index;revealed=false;variant="upscaled";
    resetZoom();chromeVisible=true;setChrome(true);
    $g("gallery-viewer").hidden=false;
    showViewer();
    void checkUpscaleJobs();
    // Viewing follows the phone's current orientation; no automatic rotation.
    $g("gallery-close").focus();
  }
  function close() {
    if (lightbox === -1) return;
    closeGenerationInfo();
    const id=items[lightbox]?.id;
    page=Math.floor(lightbox/pageSize)+1;
    lightbox=-1;revealed=false;
    expectedFullSrc="";
    if (preloadTimer != null) {clearTimeout(preloadTimer);preloadTimer=null;}
    neighborPreloads.clear();
    $g("gallery-viewer").hidden=true;
    resetZoom();
    if (document.fullscreenElement===$g("gallery-viewer"))
      void document.exitFullscreen().catch(() => {});
    secure.release($g("gallery-full"));
    $g("gallery-preview").hidden=true;
    secure.release($g("gallery-preview"));
    $g("gallery-image-loading").hidden=true;
    render();
    const from=$g("gallery-grid").querySelector('[data-gallery-id="'+id+'"]');
    from?.focus({preventScroll:true});
    if(items.length<Math.min(total,page*pageSize))void goPage(page);
  }
  function showViewer() {
    if (lightbox === -1) return;
    const item=items[lightbox];
    $g("gallery-position").textContent=(lightbox+1)+" / "+total;
    if (!item) {
      const star=$g("gallery-favorite-star");if(star)star.hidden=true;
      // The user has already navigated to a not-yet-fetched page. Paint its
      // place immediately; network metadata and pixels arrive independently.
      expectedFullSrc="";
      $g("gallery-full").classList.add("gallery-full-loading");
      secure.release($g("gallery-full"));
      $g("gallery-preview").hidden=true;
      secure.release($g("gallery-preview"));
      $g("gallery-image-loading").textContent="正在获取下一张…";
      $g("gallery-image-loading").hidden=false;
      $g("gallery-viewer-spoiler").hidden=true;
      $g("gallery-variant-picker").hidden=true;
      $g("gallery-create-upscale").hidden=true;
      $g("gallery-delete-original").hidden=true;
      $g("gallery-delete-upscaled").hidden=true;
      $g("gallery-details").textContent="正在加载图片信息…";
      $g("gallery-prompt").textContent="";
      return;
    }
    const pair=Boolean(item.variants?.original && item.variants?.upscaled);
    const star=$g("gallery-favorite-star");
    if(star){star.hidden=false;star.textContent=item.favorite?"★":"☆";star.setAttribute("aria-pressed",String(!!item.favorite));star.setAttribute("aria-label",item.favorite?"取消收藏":"收藏");star.title=item.favorite?"取消收藏":"收藏";positionFavorite();}
    if (!pair) variant="original";
    const nextSrc=fullSrc(item,variant);
    const full=$g("gallery-full"),preview=$g("gallery-preview");
    if (secure.path(full)!==nextSrc) {
      resetZoom();
      full.classList.add("gallery-full-loading");
      preview.hidden=false;
      void secure.load(preview,api+"/thumb/"+item.id).catch(() => {});
      expectedFullSrc=nextSrc;
      // Assign the requested full image *after* displaying its lightweight
      // preview, never wait for the file before updating the viewer state.
      void secure.load(full,nextSrc).then(accepted => {
        if (accepted && expectedFullSrc===nextSrc && full.complete && full.naturalWidth)
          finishFullImage();
      }).catch(() => {
        if (expectedFullSrc===nextSrc)
          $g("gallery-image-loading").textContent="图片加载失败，请检查鉴权";
      });
    }
    const hide=masked(item) && !revealed;
    $g("gallery-full").classList.toggle("gallery-blurred",hide);
    preview.classList.toggle("gallery-blurred",hide);
    $g("gallery-viewer-spoiler").hidden=!hide;
    if (full.complete && full.naturalWidth>0) finishFullImage();
    else {
      $g("gallery-image-loading").textContent="高清图片加载中…";
      $g("gallery-image-loading").hidden=false;
    }
    $g("gallery-mark-nsfw").textContent=item.nsfw?"取消 NSFW 标记":"标记为 NSFW";
    $g("gallery-variant-picker").hidden=!pair;
    $g("gallery-create-upscale").hidden=pair;
    $g("gallery-show-original").classList.toggle("active",variant==="original");
    $g("gallery-show-upscaled").classList.toggle("active",variant==="upscaled");
    $g("gallery-show-original").setAttribute("aria-pressed",String(variant==="original"));
    $g("gallery-show-upscaled").setAttribute("aria-pressed",String(variant==="upscaled"));
    const job=upscaleJobs.get(item.id);
    const pending=job && ["queued","working","running"].includes(job.state);
    const action=$g("gallery-create-upscale");
    action.hidden=pair || (typeof health!=="undefined" && health.native_upscaler_ready === false);
    action.disabled=!!pending;
    action.textContent=pending ? "4× 超分执行中…" : "生成 4× 图";
    $g("gallery-delete-original").hidden=!pair;
    $g("gallery-delete-upscaled").hidden=!pair;
    $g("gallery-details").textContent=[
      dateLabel(item.created),sourceLabel(item.source),
      item.provider?sourceLabel(item.provider):"",
      item.model,item.width+"×"+item.height,
      (item.variant_count || 1)>1?"原图 + 4× 超分":""
    ].filter(Boolean).join(" · ");
    $g("gallery-prompt").textContent=item.prompt || "";
  }
  function finishFullImage() {
    const full=$g("gallery-full");
    if (lightbox<0 || secure.path(full)!==expectedFullSrc || !full.naturalWidth) return;
    full.classList.remove("gallery-full-loading");
    $g("gallery-preview").hidden=true;
    $g("gallery-image-loading").hidden=true;
    clampPan();applyZoom();
    prefetchNeighbors();
  }
  function shift(delta) {
    if (lightbox === -1 || !items.length) return;
    const next=lightbox+delta;
    if (next>=total) lightbox=0;
    else if (next<0) lightbox=total-1;
    else lightbox=next;
    revealed=false;variant="upscaled";resetZoom();
    showViewer();
    if (lightbox>=items.length) {
      if (!loading) void load(false);
    }
  }
  function setChrome(visible) {
    chromeVisible=visible;
    $g("gallery-viewer").classList.toggle("gallery-chrome-hidden",!visible);
  }
  function applyZoom() {
    $g("gallery-full").style.transform=`translate(${panX}px, ${panY}px) scale(${zoom})`;
    $g("gallery-viewer-wrap").classList.toggle("is-zoomed",zoom>1.01);
    if(typeof positionFavorite==="function")positionFavorite();
  }
  function clampPan() {
    const img=$g("gallery-full"), rect=$g("gallery-viewer-wrap").getBoundingClientRect();
    if (!img.naturalWidth || !img.naturalHeight || !rect.width || !rect.height) return;
    const fit=Math.min(rect.width/img.naturalWidth,rect.height/img.naturalHeight);
    const maxX=Math.max(0,(img.naturalWidth*fit*zoom-rect.width)/2);
    const maxY=Math.max(0,(img.naturalHeight*fit*zoom-rect.height)/2);
    panX=Math.min(maxX,Math.max(-maxX,panX));
    panY=Math.min(maxY,Math.max(-maxY,panY));
  }
  function resetZoom() {
    zoom=1;panX=0;panY=0;pinch=null;dragStart=null;lastTap=null;
    if(tapTimer){clearTimeout(tapTimer);tapTimer=null;}
    fingers.clear();applyZoom();
  }
  function setZoom(level,x,y) {
    const next=Math.min(4,Math.max(1,level));
    const rect=$g("gallery-viewer-wrap").getBoundingClientRect();
    const cx=x-(rect.left+rect.width/2),cy=y-(rect.top+rect.height/2);
    panX=cx-(cx-panX)*next/zoom;
    panY=cy-(cy-panY)*next/zoom;
    zoom=next;
    if (zoom<=1.01) {zoom=1;panX=0;panY=0;}
    clampPan();applyZoom();
  }
  async function requestFullscreen() {
    const viewer=$g("gallery-viewer");
    try {
      if (!document.fullscreenElement && viewer.requestFullscreen) await viewer.requestFullscreen();
    } catch (_error) {
      // Unsupported browsers keep using the fixed viewer in the current orientation.
    }
  }
  async function updateUpscaledItem(sourceId) {
    if (appliedUpscales.has(sourceId)) return;
    const response=await fetch(api+"/item?id="+encodeURIComponent(sourceId),
      {headers:headers(),cache:"no-store"});
    if (!response.ok) throw Error("无法读取超分结果");
    const fresh=await response.json();
    appliedUpscales.add(sourceId);
    const index=items.findIndex(item=>item.id===sourceId||item.variants?.original===sourceId);
    if (index!==-1) {
      items[index]=fresh;
      render();
      if (lightbox===index) {variant="upscaled";showViewer();}
    }
  }
  async function checkUpscaleJobs() {
    if (lightbox===-1||pollingUpscales) return;
    pollingUpscales=true;
    try {
      const response=await fetch("v1/mikuchin/image-jobs", {headers:headers(),cache:"no-store"});
      if (!response.ok) return;
      const data=await response.json();
      for (const job of data.jobs||[]) {
        if (job.kind!=="upscale") continue;
        upscaleJobs.set(job.source_id,job);
        if (["done","success"].includes(job.state) && !appliedUpscales.has(job.source_id)) {
          try {await updateUpscaledItem(job.source_id);}catch(_error){}
        }
      }
      if (lightbox!==-1) showViewer();
    } catch (_error) { /* The desktop worker keeps running while the browser is offline. */ }
    finally {pollingUpscales=false;}
  }
  async function createUpscale() {
    const item=items[lightbox];
    if (!item || item.variants?.upscaled) return;
    const button=$g("gallery-create-upscale");
    button.disabled=true;
    try {
      const response=await fetch("v1/mikuchin/image-jobs",{
        method:"POST",headers:headers(true),cache:"no-store",
        body:JSON.stringify({kind:"upscale",image_id:item.id})});
      const job=await response.json().catch(()=>({}));
      if (!response.ok) throw Error(job.error?.message || "HTTP "+response.status);
      upscaleJobs.set(item.id,job);
      toast("success","已提交 4x 任务","桌面端会独立完成；可关闭浏览器或继续浏览图片。",5000);
    } catch (error) {
      toast("error","无法提交 4x 任务",String(error.message||error),6000);
    } finally {if(lightbox!==-1)showViewer();}
  }
  async function mutateNsfw() {
    const item=items[lightbox];
    if (!item) return;
    try {
      const result=await request({action:"nsfw",id:item.id,nsfw:!item.nsfw});
      item.nsfw=result.nsfw;
      revealed=false;
      render();
      showViewer();
    } catch(e) {toast("error","NSFW 标记失败",String(e.message||e));}
  }
  async function markSelectedNsfw() {
    const ids=[...selected];
    if (!ids.length) return;
    if (!confirm("将选中的 "+ids.length+" 组作品标记为 NSFW？原图和 4× 图片将同时生效。")) return;
    try {
      let updated=0;
      for(let i=0;i<ids.length;i+=150){
        const answer=await request({action:"nsfw_many",ids:ids.slice(i,i+150),nsfw:true});
        const changed=new Set(answer.updated || []);
        for (const item of items) if(changed.has(item.id)) item.nsfw=true;
        updated+=changed.size;
      }
      render();
      toast("success","已标记 NSFW","共 "+updated+" 组作品");
    } catch(e) {
      await load(true);
      toast("error","批量标记失败",String(e.message||e),6000);
    }
  }

  async function deleteSingleVariant(variant) {
    const item=items[lightbox];
    if(!item?.variants?.original || !item?.variants?.upscaled) return;
    const original=variant==="original";
    const name=original?"原图":"4× 超分图";
    if(!confirm("只删除这组作品的"+name+"？\n另一份图片将保留。"
      +(original?"":"\n聊天记录如果引用了 4× 图片，删除后该引用将失效。")
      +"\n此操作不可撤销。"))return;
    try {
      const result=await request({action:"delete_variant",id:item.id,variant});
      const remaining=result.remaining;
      const cleanup=[];
      for(const id of result.deleted||[]){
        cleanup.push(secure.forget("v1/images/files/"+id+".png"),secure.forget(api+"/thumb/"+id));
        neighborPreloads.delete("v1/images/files/"+id+".png");
      }
      await Promise.all(cleanup);
      await load(true);
      const found=items.findIndex(entry=>entry.id===remaining);
      if(found!==-1) open(found);
      toast("success","已删除"+name,"保留了另一份图片");
    }catch(e){
      toast("error","删除"+name+"失败",String(e.message||e),6000);
    }
  }

  async function deleteImages(ids) {
    const n=ids.length;
    if (!n) return;
    if (!confirm("永久删除选中的 "+n+" 组作品？\n每组的原图与 4× 超分图将一起删除，聊天记录中引用的图片也可能失效。此操作不可撤销。")) return;
    try {
      const viewing=lightbox!==-1 && ids.length===1 ? items[lightbox]?.id : null;
      const deleted=new Set();
      let removed=0,groups=0,failed=0;
      for(let i=0;i<ids.length;i+=150){
        const result=await request({action:"delete",ids:ids.slice(i,i+150)});
        for(const id of result.deleted||[])deleted.add(id);
        removed+=(result.deleted?.length||0);
        groups+=(result.deleted_groups||0);
        failed+=(result.failed?.length||0);
      }
      if (failed) toast("warn","部分图片未删除","已删除 "+removed+" 个文件，失败 "+failed+" 个",5000);
      else toast("success","删除完成","已删除 "+groups+" 组作品，共 "+removed+" 个文件");
      // Keep unrelated warm blobs and in-flight neighbor requests intact.
      for(const id of deleted){
        const url="v1/images/files/"+id+".png";
        secure.forget(url);
        secure.forget(api+"/thumb/"+id);
        neighborPreloads.delete(url);
      }
      selected.clear();
      if(viewing && deleted.has(viewing)){
        // Keep the fullscreen DOM and position. Removing index i makes the
        // following artwork occupy i; if it was the last, use the previous.
        const index=items.findIndex(item=>item.id===viewing);
        const current=items[lightbox]?.id;
        items=items.filter(item=>item.id!==viewing);
        total=Math.max(0,total-1);
        if(!total){close();return;}
        if(current&&current!==viewing&&items.some(item=>item.id===current))
          lightbox=items.findIndex(item=>item.id===current);
        else lightbox=Math.min(Math.max(index,0),total-1);
        // Rebuild the hidden grid only on close, not on the switch path.
        revealed=false;variant="upscaled";resetZoom();showViewer();
        $g("gallery-count").textContent=total+" 张";
        $g("gallery-more").hidden=true;
        if(lightbox>=items.length)await load(false);
      }else if(!viewing || failed){
        if(lightbox!==-1)close();
        await load(true);
      }
    } catch(e) {toast("error","删除失败",String(e.message||e),6000);}
  }
  $g("gallery-select-mode").addEventListener("click",() => {
    multi=!multi;selected.clear();
    if (lightbox!==-1) close();
    render();
  });
  $g("gallery-select-all").addEventListener("click",()=> {
    for (const item of items.slice((page-1)*pageSize,page*pageSize)) selected.add(item.id);
    render();
  });
  $g("gallery-select-none").addEventListener("click",()=> {selected.clear();render();});
  $g("gallery-delete-selected").addEventListener("click",()=>deleteImages([...selected]));
  $g("gallery-batch-nsfw").addEventListener("click",markSelectedNsfw);
  $g("gallery-selection-done").addEventListener("click",()=>{multi=false;selected.clear();render();});
  $g("gallery-tags").addEventListener("click",event=>{const button=event.target.closest("[data-category]");if(button)chooseCategory(button.dataset.category);});
  $g("gallery-new-tag").addEventListener("click",()=>void addTag());
  $g("gallery-batch-tags").addEventListener("click",()=>void openTagDialog([...selected],false));
  $g("gallery-batch-favorite").addEventListener("click",()=>void markFavorite([...selected],category!=="favorites"));
  $g("gallery-viewer-tags").addEventListener("click",()=>{const item=items[lightbox];if(item)void openTagDialog([item.id],true);});
  $g("gallery-favorite-star").addEventListener("click",()=>{const item=items[lightbox];if(item)void markFavorite([item.id],!item.favorite);});
  $g("gallery-tag-dialog").addEventListener("close",()=>void finishTagDialog());
  $g("gallery-tag-create").addEventListener("click",()=>{
    $g("gallery-tag-create-row").hidden=false;$g("gallery-tag-create-name").focus();
  });
  $g("gallery-tag-create-save").addEventListener("click",()=>void createDialogTag());
  $g("gallery-tag-create-name").addEventListener("keydown",event=>{
    if(event.key==="Enter"){event.preventDefault();void createDialogTag();}
  });
  $g("gallery-order").addEventListener("change",()=>{pageIntent++;page=1;void load(true);});
  $g("gallery-show-nsfw").addEventListener("change",e=> {
    visibleNsfw=e.target.checked;render();if(lightbox!==-1)showViewer();
  });
  $g("gallery-tags-prev").onclick=()=>$g("gallery-tags").scrollBy({left:-180,behavior:"smooth"});
  $g("gallery-tags-next").onclick=()=>$g("gallery-tags").scrollBy({left:180,behavior:"smooth"});
  $g("gallery-tags").addEventListener("scroll",updateTagArrows,{passive:true});
  $g("gallery-more").addEventListener("click",()=>load(false));
  $g("gallery-close").addEventListener("click",close);
  $g("gallery-viewer-download").addEventListener("click",async()=>{
    const item=items[lightbox];
    if(!item)return;
    const path=fullSrc(item,variant);
    try{
      const blob=await secure.prefetch(path);
      if(lightbox<0 || fullSrc(items[lightbox],variant)!==path)return;
      const url=URL.createObjectURL(blob),anchor=document.createElement("a");
      anchor.href=url;anchor.download=path.split("/").pop();
      document.body.appendChild(anchor);anchor.click();anchor.remove();
      setTimeout(()=>URL.revokeObjectURL(url),5000);
    }catch(error){toast("error","无法下载图片",String(error),4500);}
  });
  $g("gallery-create-upscale").addEventListener("click",()=>void createUpscale());
  $g("gallery-show-original").addEventListener("click",()=>{variant="original";showViewer();});
  $g("gallery-show-upscaled").addEventListener("click",()=>{variant="upscaled";showViewer();});
  $g("gallery-fullscreen").addEventListener("click",()=>void requestFullscreen());
  $g("gallery-prev").addEventListener("click",()=>shift(-1));
  $g("gallery-next").addEventListener("click",()=>shift(1));
  $g("gallery-mark-nsfw").addEventListener("click",mutateNsfw);
  $g("gallery-reveal").addEventListener("click",()=>{revealed=true;showViewer();});
  $g("gallery-delete-original").addEventListener("click",()=>deleteSingleVariant("original"));
  $g("gallery-delete-upscaled").addEventListener("click",()=>deleteSingleVariant("upscaled"));
  $g("gallery-viewer-delete").addEventListener("click",()=> {
    const item=items[lightbox];
    if(item) void deleteImages([item.id]);
  });
  $g("gallery-viewer").addEventListener("click",e=>{
    if(e.target===$g("gallery-viewer")||e.target===$g("gallery-viewer-stage"))
      setChrome(!chromeVisible);
  });
  document.addEventListener("keydown",e=>{
    if (lightbox===-1 || $g("gallery-tag-dialog")?.open || $g("gallery-generation-dialog")?.open) return;
    if(e.key==="Escape"){e.preventDefault();close();}
    else if(e.key==="ArrowLeft"){e.preventDefault();void shift(-1);}
    else if(e.key==="ArrowRight"){e.preventDefault();void shift(1);}
  });
  const wrap=$g("gallery-viewer-wrap");
  const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
  const middle=(a,b)=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2});
  wrap.addEventListener("pointerdown",e=>{
    // The NSFW cover is a visual shield, not a gesture blocker. Only its
    // explicit Reveal button should consume taps; swiping the covered image
    // must navigate without revealing the current or neighboring artworks.
    if (e.target.closest("button")) return;
    e.preventDefault();
    wrap.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId,{x:e.clientX,y:e.clientY});
    if (fingers.size===1) {
      dragStart={x:e.clientX,y:e.clientY,panX,panY,started:Date.now(),moved:false};
      pinch=null;
    } else if(fingers.size===2){
      const [a,b]=[...fingers.values()];
      pinch={initialDistance:Math.max(1,distance(a,b)),initialScale:zoom,lastMid:middle(a,b)};
      dragStart=null;
      if(tapTimer){clearTimeout(tapTimer);tapTimer=null;}
    }
  });
  wrap.addEventListener("pointermove",e=>{
    if(!fingers.has(e.pointerId))return;
    e.preventDefault();
    fingers.set(e.pointerId,{x:e.clientX,y:e.clientY});
    if(fingers.size>=2 && pinch){
      const [a,b]=[...fingers.values()],mid=middle(a,b);
      setZoom(pinch.initialScale*distance(a,b)/pinch.initialDistance,mid.x,mid.y);
      panX+=mid.x-pinch.lastMid.x;panY+=mid.y-pinch.lastMid.y;
      pinch.lastMid=mid;clampPan();applyZoom();
    } else if(fingers.size===1 && dragStart){
      const dx=e.clientX-dragStart.x,dy=e.clientY-dragStart.y;
      if(Math.abs(dx)>9||Math.abs(dy)>9)dragStart.moved=true;
      if(zoom>1.01){panX=dragStart.panX+dx;panY=dragStart.panY+dy;clampPan();applyZoom();}
    }
  });
  const endPointer=e=>{
    if(!fingers.has(e.pointerId))return;
    const start=dragStart;
    fingers.delete(e.pointerId);
    if(pinch){
      if(fingers.size<2){pinch=null;dragStart=null;}
      return;
    }
    if(start && fingers.size===0){
      const dx=e.clientX-start.x,dy=e.clientY-start.y;
      if(zoom<=1.01 && Math.abs(dx)>65 && Math.abs(dx)>Math.abs(dy)*1.2){
        lastTap=null;
        void shift(dx>0?-1:1);
      }else if(!start.moved && Date.now()-start.started<500){
        const now=Date.now();
        if(lastTap && now-lastTap.time<310 &&
            Math.hypot(e.clientX-lastTap.x,e.clientY-lastTap.y)<36){
          if(tapTimer){clearTimeout(tapTimer);tapTimer=null;}
          setZoom(zoom>1.01?1:2.2,e.clientX,e.clientY);
          lastTap=null;
        }else{
          lastTap={time:now,x:e.clientX,y:e.clientY};
          if(tapTimer)clearTimeout(tapTimer);
          tapTimer=setTimeout(()=>{tapTimer=null;setChrome(!chromeVisible);},320);
        }
      }
    }
    dragStart=null;
  };
  wrap.addEventListener("pointerup",endPointer);
  wrap.addEventListener("pointercancel",endPointer);
  wrap.addEventListener("wheel",e=>{
    if(lightbox===-1)return;
    e.preventDefault();
    setZoom(zoom*(e.deltaY<0?1.2:1/1.2),e.clientX,e.clientY);
  },{passive:false});
  $g("gallery-full").addEventListener("load",finishFullImage);
  $g("gallery-full").addEventListener("error",()=>{
    if (lightbox===-1 || $g("gallery-full").getAttribute("src")!==expectedFullSrc) return;
    $g("gallery-image-loading").textContent="高清图加载失败，显示预览图";
    $g("gallery-image-loading").hidden=false;
  });
  window.addEventListener("resize",()=>{
    if(lightbox!==-1){clampPan();applyZoom();return;}
    clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{
      if($g("view-gallery").hidden)return;
      const anchor=(page-1)*pageSize,next=calculatePageSize();
      if(next!==pageSize){pageSize=next;void goPage(Math.floor(anchor/pageSize)+1);}
      updateTagArrows();
    },120);
  });
  setInterval(()=>{if(lightbox!==-1)void checkUpscaleJobs();},2300);
  window.MikuchinGallery={refresh:async()=>{
    videoMode();
    await load(true);
    if(category==="video")return;
    if(items.length<Math.min(total,page*pageSize))await goPage(page);
  },deactivate(){
    videoRevision++;window.MikuchinVideoStudio?.closePlayer();
    pageIntent++;fetchVersion++;listRequest?.abort();listRequest=null;loading=false;
    if(lightbox!==-1)close();
  }};
  if(location.hash==="#gallery")void window.MikuchinGallery.refresh();
})();
