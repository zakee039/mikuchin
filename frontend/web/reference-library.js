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
  dialog.innerHTML='<header class="reference-heading"><strong>挑选素材</strong><div class="reference-tabs"><button class="st-btn st-btn--secondary" type="button" data-random-batch>创建批量随机任务</button><button class="st-btn st-btn--secondary" type="button" data-ref-close>关闭</button></div></header><div class="reference-tabs" role="tablist"><button type="button" class="st-btn st-btn--secondary" data-type="pose">姿势</button><button type="button" class="st-btn st-btn--secondary" data-type="costume">服装</button><button type="button" class="st-btn st-btn--secondary" data-type="portrait">人像</button></div><div class="reference-search"><div class="reference-category" data-facet="category"></div><div class="reference-category" data-facet="first"></div><div class="reference-category" data-facet="second"></div><input type="search" class="st-input" placeholder="搜索素材名称或标签…" aria-label="搜索素材"></div><p class="muted small" data-ref-message role="status"></p><div class="reference-grid"></div><div class="reference-pages"><button type="button" class="st-btn st-btn--secondary" data-prev>上一页</button><span></span><button type="button" class="st-btn st-btn--secondary" data-next>下一页</button></div><footer class="reference-heading"><span class="muted small" data-ref-count></span><div class="reference-tabs"><button type="button" class="st-btn st-btn--secondary" data-clear>清空选择</button><button type="button" class="st-btn st-btn--secondary" data-confirm-random hidden></button><button type="button" class="st-btn st-btn--primary" data-confirm>确认选择</button></div></footer>';
  document.body.append(dialog);
  const find=s=>dialog.querySelector(s), grid=find(".reference-grid"), query=find("input"), message=find("[data-ref-message]"), confirm=find("[data-confirm]");
  let kind="pose",page=1,total=0,revision=0,searchTimer,committing=false;
  let target=null, randomSnapshot=null;
  const randomButton=find("[data-confirm-random]");
  function snapshot(){
    return {category:filters.category,first:filters.first,second:filters.second,tags:[...filters.tags],q:query.value.trim().slice(0,200)};
  }
  function canRandom(){
    return typeof target?.random==="function"&&randomSnapshot&&randomSnapshot.total>0&&JSON.stringify(randomSnapshot.filters)===JSON.stringify(snapshot());
  }
  function updateRandom(){
    randomButton.hidden=true;
    confirm.disabled=committing||(selected.size?!canSelect([...selected.values()]):!canRandom());
    if(target?.random&&!selected.size&&canRandom())
      confirm.title=tr("确认当前筛选范围内随机","Confirm random selection within current filters","現在の条件でランダム選択");
    else confirm.removeAttribute("title");
  }
  const slots=()=>target?target.slots():window.MikuchinImageStudio?.referenceSlots()||0;
  const selected=new Map(), selection=window.MikuchinReferenceSelection;
  const canSelect=items=>target?items.length<=slots():window.MikuchinImageStudio.canSelectLibraryReferences(items);
  // All three libraries use the same three facet slots. Costume uses tags
  // in the last slot; filters and selected reference images are independent.
  const filters={category:"",first:"",second:"",tags:new Set()};
  const controls={}, filterOptions={category:[],first:[],second:[]};
  const labels={
    category:()=>tr("全部分类","All categories","すべての分類"),
    first:()=>kind==="costume"?tr("无","None","なし"):tr("全部一级分类","All level 1","すべての第1分類"),
    second:()=>tr("全部二级分类","All level 2","すべての第2分類")
  };
  const none=()=>tr("无","None","なし");
  const tagsLabel=()=>tr("标签","Tags","タグ");
  const svgIcon='<span class="reference-category-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 9 5-9 5-9-5 9-5Z M3 12l9 5 9-5 M3 16l9 5 9-5"/></svg></span>';
  const closeMenu=(control,focus=false)=>{
    control.menu.hidden=true;control.trigger.setAttribute("aria-expanded","false");
    if(focus)control.trigger.focus();
  };
  function closeMenus(except=null){for(const control of Object.values(controls))if(control!==except)closeMenu(control);}
  function openMenu(control){
    if(control.trigger.disabled)return;
    closeMenus(control);control.menu.hidden=false;control.trigger.setAttribute("aria-expanded","true");
    if(!(kind==="costume"&&control.key==="second"))
      (control.menu.querySelector('[aria-selected="true"]')||control.menu.firstElementChild)?.focus();
  }
  function refreshFilter(){clearTimeout(searchTimer);page=1;void search();}
  function setFilter(key,value){
    if(filters[key]===value)return;
    filters[key]=value;
    if(key==="category"){filters.first="";filters.second="";}
    else if(key==="first")filters.second="";
    // Preserve selected costume tags when other constraints change; a
    // nonmatching intersection is visible, not silently widened.
    closeMenus();refreshFilter();
  }
  function renderDropdown(control,items){
    const key=control.key,tagMode=key==="second"&&kind==="costume";
    control.menu.classList.toggle("reference-tag-menu",tagMode);
    control.trigger.setAttribute("aria-haspopup",tagMode?"dialog":"listbox");
    control.menu.setAttribute("role",tagMode?"dialog":"listbox");
    if(tagMode){renderTags(control,items);return;}
    const disabled=key!=="category"&&!items.length;
    const title=disabled?none():filters[key]||labels[key]();
    control.label.textContent=title;
    control.trigger.title=title;
    control.trigger.disabled=disabled;
    control.trigger.setAttribute("aria-label",title);
    if(disabled)closeMenu(control);
    const current=filters[key],focus=document.activeElement?.dataset?.value;
    control.menu.replaceChildren();
    for(const value of ["",...items]){
      const option=document.createElement("button");
      option.type="button";option.className="reference-category-option";option.dataset.value=value;
      option.setAttribute("role","option");option.tabIndex=-1;
      option.setAttribute("aria-selected",String(value===current));
      const text=document.createElement("span");text.textContent=value||labels[key]();
      const check=document.createElement("span");check.className="reference-category-check";check.setAttribute("aria-hidden","true");check.textContent="✓";
      option.append(text,check);
      option.onclick=()=>{closeMenu(control,true);setFilter(key,value);};
      control.menu.append(option);
    }
    if(!control.menu.hidden&&focus!==undefined)
      [...control.menu.querySelectorAll("[role=option]")].find(x=>x.dataset.value===focus)?.focus();
  }
  function renderTags(control,items){
    const selected=filters.tags;
    control.label.textContent=items.length||selected.size?tagsLabel()+(selected.size?" ("+selected.size+")":""):none();
    control.trigger.title=control.label.textContent;
    control.trigger.disabled=!items.length&&!selected.size;
    control.trigger.setAttribute("aria-label",control.label.textContent);
    if(control.trigger.disabled)closeMenu(control);
    const focus=document.activeElement?.dataset?.tagKey;
    control.menu.replaceChildren();
    const top=document.createElement("div");top.className="reference-tag-selected";
    const chips=document.createElement("div");chips.className="reference-tag-cloud";
    function chip(value,chosen,remove=false){
      const b=document.createElement("button");b.type="button";b.className="reference-tag-chip";
      b.dataset.tagKey=(remove?"remove:":"tag:")+value;b.dataset.tag=value;
      if(!remove)b.setAttribute("aria-pressed",String(chosen));
      const label=document.createElement("span");label.textContent=value;b.append(label);
      if(remove){
        const cross=document.createElement("span");cross.textContent="×";cross.className="reference-tag-remove";cross.setAttribute("aria-hidden","true");b.append(cross);
        b.setAttribute("aria-label",tr("移除 ","Remove ","削除 ")+value);
      }
      b.onclick=()=>{
        if(committing)return;
        if(selected.has(value))selected.delete(value);else selected.add(value);
        renderTags(control,filterOptions.second);refreshFilter();
      };
      return b;
    }
    for(const value of selected)chips.append(chip(value,true,true));
    if(!selected.size){
      const empty=document.createElement("span");empty.className="muted small";empty.textContent=tr("未选择标签","No tags selected","タグ未選択");chips.append(empty);
    }
    const clear=document.createElement("button");clear.type="button";clear.className="reference-tag-clear";clear.textContent=tr("清空","Clear","クリア");
    clear.disabled=!selected.size;clear.onclick=()=>{selected.clear();renderTags(control,filterOptions.second);refreshFilter();};
    top.append(chips,clear);
    const all=document.createElement("div");all.className="reference-tag-cloud reference-tag-options";
    for(const value of items)all.append(chip(value,selected.has(value)));
    if(!items.length){const empty=document.createElement("span");empty.className="muted small";empty.textContent=tr("当前范围没有可选标签","No tags in this scope","選択可能なタグがありません");all.append(empty);}
    control.menu.append(top,all);
    if(!control.menu.hidden&&focus)
      [...control.menu.querySelectorAll("[data-tag-key]")].find(x=>x.dataset.tagKey===focus)?.focus();
  }
  for(const key of ["category","first","second"]){
    const host=find('[data-facet="'+key+'"]');
    host.innerHTML='<button type="button" class="reference-category-trigger st-input" aria-expanded="false" aria-haspopup="listbox">'+(key==="category"?svgIcon:"")+'<span data-category-label></span><span class="reference-category-chevron" aria-hidden="true"></span></button><div class="reference-category-menu" hidden></div>';
    const trigger=host.querySelector("button"),menu=host.querySelector(".reference-category-menu");
    const control={key,host,trigger,menu,label:trigger.querySelector("[data-category-label]")};
    controls[key]=control;
    menu.id="reference-facet-"+key;trigger.setAttribute("aria-controls",menu.id);
    trigger.onclick=()=>menu.hidden?openMenu(control):closeMenu(control,true);
    trigger.onkeydown=e=>{if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();openMenu(control);}};
    menu.onkeydown=e=>{
      if(e.key==="Escape"){e.preventDefault();e.stopPropagation();closeMenu(control,true);return;}
      if(kind==="costume"&&key==="second")return;
      if(e.key==="Tab"){closeMenu(control);return;}
      const options=[...menu.querySelectorAll("[role=option]")],index=options.indexOf(document.activeElement);
      if(options.length&&["ArrowDown","ArrowUp","Home","End"].includes(e.key)){
        e.preventDefault();
        const next=e.key==="Home"?0:e.key==="End"?options.length-1:(index+(e.key==="ArrowDown"?1:-1)+options.length)%options.length;
        options[next]?.focus();
      }
    };
  }
  dialog.addEventListener("pointerdown",e=>{for(const control of Object.values(controls))if(!control.host.contains(e.target))closeMenu(control);});
  function updateFilters(data){
    for(const [key,values] of [["category",data.categories],["first",data.first_options],["second",data.second_options]]){
      filterOptions[key]=Array.isArray(values)?values.filter(x=>typeof x==="string"&&x):[];
      renderDropdown(controls[key],filterOptions[key]);
    }
  }
  function resetFilters(){
    filters.category=filters.first=filters.second="";filters.tags.clear();closeMenus();
    updateFilters({categories:[],first_options:[],second_options:[]});
  }
  resetFilters();

  const secure=()=>window.MikuchinSecureImages;
  function updateSelection(){
    find("[data-ref-count]").textContent=tr("已选择 "+selected.size+" 项 · 每类最多一项",selected.size+" selected · one per category",selected.size+" 件選択・各種類1件まで");
    confirm.disabled=committing||!selected.size||!canSelect([...selected.values()]);
    updateRandom();
    for(const button of grid.querySelectorAll("button[data-id]")){
      button.setAttribute("aria-pressed",String(selected.has(button.dataset.id)));
      button.disabled=committing;
    }
    find("[data-clear]").disabled=committing;
  }
  function resetGrid(){secure()?.clearWithin(grid);grid.replaceChildren();}
  async function search(){
    const ticket=++revision;
    randomSnapshot=null;updateRandom();
    const currentFilters=snapshot();
    resetGrid();
    for(const b of dialog.querySelectorAll("[data-type]"))b.setAttribute("aria-selected",String(b.dataset.type===kind));
    message.textContent="正在读取素材…";
    try{
      const params=new URLSearchParams({type:kind,q:currentFilters.q,category:filters.category,first:filters.first,second:filters.second,page:String(page)});
      if(kind==="costume")for(const tag of filters.tags)params.append("tag",tag);
      const data=await request("/search?"+params);
      if(ticket!==revision||!dialog.open)return;
      total=data.total;
      randomSnapshot={filters:currentFilters,total};
      updateFilters(data);
      grid.classList.toggle("reference-grid--miku",kind==="portrait"&&filters.category==="Miku style");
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
  for(const b of dialog.querySelectorAll("[data-type]"))b.onclick=()=>{if(kind===b.dataset.type||committing)return;kind=b.dataset.type;query.value="";resetFilters();refreshFilter();};
  query.oninput=()=>{randomSnapshot=null;updateRandom();clearTimeout(searchTimer);searchTimer=setTimeout(()=>{page=1;void search();},180);};
  find("[data-prev]").onclick=()=>{if(page>1){page--;void search();}};
  find("[data-next]").onclick=()=>{if(page*48<total){page++;void search();}};
  find("[data-clear]").onclick=()=>{selected.clear();updateSelection();};
  find("[data-ref-close]").onclick=()=>{if(!committing)dialog.close();};
  dialog.addEventListener("cancel",e=>{if(committing)e.preventDefault();});
  dialog.addEventListener("close",()=>{if(dialog.open)return;revision++;clearTimeout(searchTimer);closeMenus();resetGrid();selected.clear();});
  confirm.onclick=async()=>{
    if(committing||confirm.disabled)return;
    const useRandom=!selected.size&&canRandom();
    if(!selected.size&&!useRandom)return;
    committing=true;updateSelection();message.textContent="正在导入参考图…";
    try{
      if(useRandom)await target.random(randomSnapshot.filters,randomSnapshot.total);
      else if(target)await target.select([...selected.values()]);
      else await window.MikuchinImageStudio.selectLibraryReferences([...selected.values()]);
      dialog.close();
    }
    catch(e){message.textContent=String(e.message||e);}
    finally{committing=false;updateSelection();}
  };
  async function open(custom=null){
    if(dialog.open)return;
    target=custom;randomSnapshot=null;
    selected.clear();kind=custom?.kind||"pose";page=1;query.value="";resetFilters();
    if(custom?.filters){
      const f=custom.filters;
      filters.category=f.category||"";filters.first=f.first||"";filters.second=f.second||"";
      filters.tags=new Set(f.tags||[]);query.value=f.q||"";
    }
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
  window.MikuchinReferenceLibrary={refresh,open,async randomFeatures(){try{const data=await request("/search?type=pose&page=1");return Number(data.random_batch_features)||0;}catch{return 0;}},deactivate(){if(dialog.open&&!committing)dialog.close();}};
  if(location.hash==="#settings")void refresh();
})();
