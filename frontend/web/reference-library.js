"use strict";
(() => {
  const get=id=>document.getElementById(id), api="v1/mikuchin/reference-library";
  const local=location.protocol==="http:" && ["localhost","127.0.0.1","[::1]"].includes(location.hostname);
  const install=get("reference-library-install"), upload=get("reference-library-import"), file=get("reference-library-file");
  const status=get("reference-library-status");
  const proxy=get("reference-library-proxy"), proxyUrl=get("reference-library-proxy-url");
  const proxySettings=get("reference-library-proxy-settings"), proxyAddress=get("reference-library-proxy-address");
  proxy.checked=store.get("reference-download-proxy",false)===true;
  proxyUrl.value=store.get("reference-download-proxy-url","socks5h://127.0.0.1:7897");
  proxy.onchange=()=>{store.set("reference-download-proxy",proxy.checked);proxyAddress.hidden=!proxy.checked;};
  proxyUrl.onchange=()=>store.set("reference-download-proxy-url",proxyUrl.value.trim());
  let installing=false, state=null, pollTimer=null, refreshInFlight=null, statusRevision=0;
  const tr=(zh,en,ja)=>document.documentElement.lang==="en-US"?en:document.documentElement.lang==="ja-JP"?ja:zh;
  const format=n=>n>=1073741824?(n/1073741824).toFixed(2)+" GB":(n/1048576).toFixed(1)+" MB";
  async function request(path="",options={}){
    const r=await fetch(api+path,{headers:headers(),cache:"no-store",
      ...(!options.method&&typeof AbortSignal.timeout==="function"?{signal:AbortSignal.timeout(12000)}:{}),...options});
    const data=await r.json();
    if(!r.ok)throw Error(data.error?.message||"HTTP "+r.status);
    return data;
  }
  const isActive=s=>s?.active===true||["checking","downloading","incremental","uploading","importing"].includes(s?.progress?.phase);
  function renderStatus(){
    const active=isActive(state);
    install.textContent=state?.progress?.phase==="failed"?tr("重试","Retry","再試行"):state?.needs_repair?tr("补全素材库","Complete library","素材庫を補完"):state?.installed?tr("更新素材库","Update library","素材庫を更新"):tr("一键下载","Download","ダウンロード");
    install.disabled=upload.disabled=!local||installing||Boolean(active)||!state;
    proxySettings.hidden=!local||state?.proxy_supported!==true;
    proxyAddress.hidden=!proxy.checked;
    proxy.disabled=proxyUrl.disabled=!local||installing||Boolean(active);
    if(!state){status.textContent=tr("素材库状态暂不可用","Reference library unavailable","素材庫の状態を取得できません");return;}
    let text=state.installed?tr("已安装","Installed","インストール済み")+" · "+state.count+" · "+format(state.bytes)+" · "+(state.commit?.slice(0,12)||"ZIP"):
      tr("未安装 · 不影响普通生图","Not installed · image generation remains available","未インストール・通常の画像生成は利用可能");
    if(active){const p=state.progress;const phases={checking:"检查版本",downloading:"下载 ZIP",incremental:"增量更新",uploading:"上传",importing:"导入与验证"};
      text+=" · "+(phases[p.phase]||p.phase)+(p.received?" "+format(p.received):"")+(p.total?" / "+format(p.total):"")+(p.bytes_per_second?" · "+format(p.bytes_per_second)+"/s":"")+(p.files_total?" · "+p.files_done+"/"+p.files_total+" 个文件":"")+(p.reused!==undefined?" · 复用 "+p.reused+" 个文件":"");}
    else if(state.progress?.phase==="failed")text+=" · 下载或导入失败："+(state.progress.error||"请重试")+"（已校验的增量文件或完整 ZIP 可复用）";
    else if(state.progress?.phase==="unchanged")text+=" · 已是最新版本";
    if(state.custom_count)text+=" · Miku style "+state.custom_count+" 张";
    if(state.needs_repair&&!active)text+=" · "+tr("旧版导入索引需要补全","Library repair available","素材庫の補完が必要");
    if(!local)text+=" · "+tr("仅本机可安装或更新","Install/update from localhost only","インストール・更新はローカルのみ");
    status.textContent=text;
  }
  function schedulePoll(){
    clearTimeout(pollTimer);pollTimer=null;
    if(installing||isActive(state))pollTimer=setTimeout(()=>void refresh(),1500);
  }
  async function refresh(){
    if(refreshInFlight)return refreshInFlight;
    const revision=statusRevision;
    refreshInFlight=(async()=>{
      try{
        const before=isActive(state);
        const next=await request();
        if(revision!==statusRevision)return;
        state=next;
        if(before&&!isActive(state)){
          if(state.progress?.phase==="done"||state.progress?.phase==="unchanged")
            toast("success",state.progress.phase==="unchanged"?"已是最新版本":"素材库已就绪");
          else if(state.progress?.phase==="failed")
            toast("error","素材安装失败",state.progress.error||"请重试",6500);
        }
      }catch{
        // Keep polling a known active operation across temporary disconnects.
        if(revision===statusRevision&&!isActive(state))state=null;
      }finally{renderStatus();schedulePoll();}
    })();
    try{await refreshInFlight;}finally{refreshInFlight=null;}
  }
  async function installArchive(archive){
    if(!local||installing)return;
    const useProxy=!archive&&state?.proxy_supported===true&&proxy.checked;
    if(useProxy&&!proxyUrl.value.trim()){toast("warn","请填写代理地址");proxyUrl.focus();return;}
    if(useProxy)store.set("reference-download-proxy-url",proxyUrl.value.trim());
    installing=true;renderStatus();schedulePoll();
    try{
      const result=await request(archive?"/import":"/install",{method:"POST",
        headers:{...headers(),"Content-Type":archive?"application/zip":useProxy?"application/json":"application/octet-stream"},
        body:archive||(useProxy?JSON.stringify({proxy_url:proxyUrl.value.trim()}):null)});
      statusRevision++;
      state=result;
      if(archive)toast("success","素材库已就绪");
      else if(!isActive(result)&&result.progress?.phase==="done")toast("success","素材库已就绪");
      else if(!isActive(result)&&result.progress?.phase==="unchanged")toast("success","已是最新版本");
    }catch(e){toast("error","素材安装失败",String(e.message||e),6500);}
    finally{installing=false;await refresh();schedulePoll();}
  }
  install.onclick=()=>void installArchive(null);
  upload.onclick=()=>{if(local&&!installing)file.click();};
  file.onchange=()=>{const archive=file.files?.[0];file.value="";if(archive)void installArchive(archive);};

  const dialog=document.createElement("dialog");
  dialog.className="reference-library-dialog";
  dialog.innerHTML='<header class="reference-heading"><strong>挑选素材</strong><div class="reference-tabs"><button class="st-btn st-btn--secondary" type="button" data-random-batch>创建批量随机任务</button><button class="st-btn st-btn--secondary" type="button" data-ref-close>关闭</button></div></header><div class="reference-tabs" role="tablist"><button type="button" class="st-btn st-btn--secondary" data-type="pose">姿势</button><button type="button" class="st-btn st-btn--secondary" data-type="costume">服装</button><button type="button" class="st-btn st-btn--secondary" data-type="portrait">人像</button></div><div class="reference-search"><input type="search" class="st-input" placeholder="搜索素材名称或标签…" aria-label="搜索素材"><div class="reference-category"><button type="button" class="reference-category-trigger st-input" aria-label="分类：全部分类" aria-haspopup="listbox" aria-expanded="false" aria-controls="reference-category-menu"><span class="reference-category-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 9 5-9 5-9-5 9-5Z M3 12l9 5 9-5 M3 16l9 5 9-5"/></svg></span><span data-category-label>全部分类</span><span class="reference-category-chevron" aria-hidden="true"></span></button><div class="reference-category-menu" id="reference-category-menu" role="listbox" aria-label="素材分类" hidden></div></div></div><p class="muted small" data-ref-message role="status"></p><div class="reference-grid"></div><div class="reference-pages"><button type="button" class="st-btn st-btn--secondary" data-prev>上一页</button><span></span><button type="button" class="st-btn st-btn--secondary" data-next>下一页</button></div><footer class="reference-heading"><span class="muted small" data-ref-count></span><div class="reference-tabs"><button type="button" class="st-btn st-btn--secondary" data-clear>清空选择</button><button type="button" class="st-btn st-btn--primary" data-confirm>确认选择</button></div></footer>';
  document.body.append(dialog);
  const find=s=>dialog.querySelector(s), grid=find(".reference-grid"), query=find("input"), category=find(".reference-category"), message=find("[data-ref-message]"), confirm=find("[data-confirm]");
  let kind="pose",page=1,total=0,revision=0,searchTimer,committing=false;
  let target=null;
  const slots=()=>target?target.slots():window.MikuchinImageStudio?.referenceSlots()||0;
  const selected=new Map(), selection=window.MikuchinReferenceSelection;
  const canSelect=items=>target?items.length<=slots():window.MikuchinImageStudio.canSelectLibraryReferences(items);
  const categoryTrigger=find(".reference-category-trigger"), categoryMenu=find(".reference-category-menu");
  let categoryValue="", categoryOptions=[""];
  function closeCategory(restoreFocus=false){
    categoryMenu.hidden=true;categoryTrigger.setAttribute("aria-expanded","false");
    if(restoreFocus)categoryTrigger.focus();
  }
  function setCategory(value){
    categoryValue=categoryOptions.includes(value)?value:"";
    const label=categoryValue||"全部分类";
    find("[data-category-label]").textContent=label;
    categoryTrigger.setAttribute("aria-label","分类："+label);
    for(const option of categoryMenu.querySelectorAll("[role=option]"))
      option.setAttribute("aria-selected",String(option.dataset.value===categoryValue));
  }
  function setCategoryOptions(values){
    closeCategory();
    categoryOptions=["",...values.filter(x=>typeof x==="string"&&x)];
    categoryMenu.replaceChildren();
    for(const value of categoryOptions){
      const option=document.createElement("button");
      option.type="button";option.className="reference-category-option";option.dataset.value=value;
      option.setAttribute("role","option");option.tabIndex=-1;
      const label=document.createElement("span");label.textContent=value||"全部分类";
      const check=document.createElement("span");check.className="reference-category-check";check.setAttribute("aria-hidden","true");check.textContent="✓";
      option.append(label,check);
      option.onclick=()=>{setCategory(value);closeCategory(true);page=1;void search();};
      categoryMenu.append(option);
    }
    setCategory(categoryValue);
  }
  function openCategory(){
    if(!categoryMenu.hidden)return;
    categoryMenu.hidden=false;categoryTrigger.setAttribute("aria-expanded","true");
    (categoryMenu.querySelector('[aria-selected="true"]')||categoryMenu.firstElementChild)?.focus();
  }
  categoryTrigger.onclick=()=>categoryMenu.hidden?openCategory():closeCategory(true);
  categoryTrigger.onkeydown=e=>{if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();openCategory();}};
  categoryMenu.onkeydown=e=>{
    const options=[...categoryMenu.querySelectorAll("[role=option]")], index=options.indexOf(document.activeElement);
    if(e.key==="Escape"){e.preventDefault();e.stopPropagation();closeCategory(true);return;}
    if(e.key==="Tab"){closeCategory(true);return;}
    if(["ArrowDown","ArrowUp","Home","End"].includes(e.key)){
      e.preventDefault();
      const next=e.key==="Home"?0:e.key==="End"?options.length-1:(index+(e.key==="ArrowDown"?1:-1)+options.length)%options.length;
      options[next]?.focus();
    }
  };
  dialog.addEventListener("pointerdown",e=>{if(!category.contains(e.target))closeCategory();});
  setCategoryOptions([]);

  const secure=()=>window.MikuchinSecureImages;
  function updateSelection(){
    find("[data-ref-count]").textContent=tr("已选择 "+selected.size+" 项 · 每类最多一项",selected.size+" selected · one per category",selected.size+" 件選択・各種類1件まで");
    confirm.disabled=committing||!selected.size||!canSelect([...selected.values()]);
    for(const button of grid.querySelectorAll("button[data-id]")){
      button.setAttribute("aria-pressed",String(selected.has(button.dataset.id)));
      button.disabled=committing;
    }
    find("[data-clear]").disabled=committing;
  }
  function resetGrid(){secure()?.clearWithin(grid);grid.replaceChildren();}
  async function search(){
    const ticket=++revision;
    resetGrid();
    for(const b of dialog.querySelectorAll("[data-type]"))b.setAttribute("aria-selected",String(b.dataset.type===kind));
    message.textContent="正在读取素材…";
    try{
      const data=await request("/search?"+new URLSearchParams({type:kind,q:query.value,category:categoryValue,page:String(page)}));
      if(ticket!==revision||!dialog.open)return;
      total=data.total;
      setCategoryOptions(data.categories);
      grid.classList.toggle("reference-grid--miku",kind==="portrait"&&categoryValue==="Miku style");
      for(const item of data.items){
        const button=document.createElement("button");button.type="button";button.className="reference-card";button.dataset.id=item.id;
        const image=document.createElement("img");image.alt=item.name;image.loading="lazy";
        const label=document.createElement("span");label.textContent=item.name;label.title=item.name;
        const cat=document.createElement("small");cat.textContent=item.category;
        const tile=document.createElement("div");tile.className="reference-tile";
        const preview=document.createElement("button");preview.type="button";preview.className="st-btn st-btn--secondary reference-preview";preview.textContent="预览";
        preview.onclick=()=>window.MikuchinImageStudio.showReferenceImages(data.items.map(x=>({libraryId:x.id,name:x.name})),data.items.indexOf(item));
        button.append(image,label,cat);tile.append(button,preview);grid.append(tile);
        secure()?.observe(image,api+"/thumb/"+item.id);
        button.onclick=()=>{
          if(committing)return;
          const next=selection.toggle([...selected.values()],item,!!target?.single);
          if(!canSelect(next)){message.textContent=tr("当前模型的参考图数量已达上限。","Reference limit reached for this model.","参照画像の上限に達しました。");return;}
          selected.clear();
          for(const entry of next)selected.set(entry.id,entry);
          updateSelection();
        };
      }
      message.textContent=total?"共 "+total+" 条":"没有匹配的本地素材。请在设置安装素材库或修改筛选条件。";
      find(".reference-pages span").textContent=page+" / "+Math.max(1,Math.ceil(total/48));
      find("[data-prev]").disabled=page<=1;find("[data-next]").disabled=page*48>=total;
      updateSelection();
    }catch(e){if(ticket===revision)message.textContent="无法读取素材："+String(e.message||e);}
  }
  for(const b of dialog.querySelectorAll("[data-type]"))b.onclick=()=>{kind=b.dataset.type;page=1;setCategoryOptions([]);void search();};
  query.oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{page=1;void search();},180);};
  find("[data-prev]").onclick=()=>{if(page>1){page--;void search();}};
  find("[data-next]").onclick=()=>{if(page*48<total){page++;void search();}};
  find("[data-clear]").onclick=()=>{selected.clear();updateSelection();};
  find("[data-ref-close]").onclick=()=>{if(!committing)dialog.close();};
  dialog.addEventListener("cancel",e=>{if(committing)e.preventDefault();});
  dialog.addEventListener("close",()=>{revision++;clearTimeout(searchTimer);closeCategory();resetGrid();selected.clear();});
  confirm.onclick=async()=>{
    if(committing||!selected.size)return;
    committing=true;updateSelection();message.textContent="正在导入参考图…";
    try{if(target)await target.select([...selected.values()]);else await window.MikuchinImageStudio.selectLibraryReferences([...selected.values()]);dialog.close();}
    catch(e){message.textContent=String(e.message||e);}
    finally{committing=false;updateSelection();}
  };
  async function open(custom=null){
    if(dialog.open)return;
    target=custom;
    selected.clear();kind=custom?.kind||"pose";page=1;query.value="";setCategoryOptions([]);
    find("[data-random-batch]").hidden=!!custom;
    for(const b of dialog.querySelectorAll("[data-type]"))b.hidden=!!custom?.kind&&b.dataset.type!==custom.kind;
    dialog.showModal();updateSelection();await search();
  }
  find("[data-random-batch]").onclick=()=>{
    if(committing||target)return;
    dialog.close();
    window.MikuchinRandomBatch?.open();
  };
  get("img-pick-reference").onclick=()=>void open();
  window.MikuchinReferenceLibrary={refresh,open,deactivate(){if(dialog.open&&!committing)dialog.close();}};
  if(location.hash==="#settings")void refresh();
})();
