"use strict";
(() => {
  const kinds=["pose","portrait","costume","portrait2","costume2"], names=["姿势","人像1","衣服1","人像2","衣服2"];
  const defaultPrompt="真实照片风格，人物均为成年，严格按照图1的姿势，图2的人像与图3的衣服匹配，图4的人像与图5的衣服匹配。当对应发送的图片是空白png时，忽视对应图像的指令。若图4和图5均为空白，则仅生成单人主体。";
  const blank=()=>({empty:true});
  const tr=(zh,en,ja)=>document.documentElement.lang==="en-US"?en:document.documentElement.lang==="ja-JP"?ja:zh;
  const dialog=document.createElement("dialog");
  dialog.className="reference-library-dialog random-batch-dialog";
  dialog.innerHTML=`<header class="reference-heading"><strong>创建批量随机任务</strong><button type="button" class="st-btn st-btn--secondary" data-close>关闭</button></header>
    <form class="img-form" data-form>
      <div class="random-batch-top">
        <label class="st-field random-batch-prompt">自然语言<textarea class="st-input img-prompt" data-prompt rows="5" maxlength="6000" required></textarea></label>
        <div class="img-reference random-batch-submit">
          <label class="st-field">批次数量<input class="st-input" type="number" data-count min="1" max="1000" value="30" required></label>
          <div class="random-batch-warning muted small" data-warning data-i18n-ignore></div>
          <p class="muted small" data-error role="status" data-i18n-ignore></p>
          <button type="submit" class="st-btn st-btn--primary" data-create data-i18n-ignore>创建 30 项任务</button>
        </div>
      </div>
      <div class="img-row img-unified-parameters">
        <label class="st-field img-model-field">生图服务<select class="st-input" data-service></select></label>
        <label class="st-field img-model-field">选择模型<select class="st-input" data-model></select></label>
        <label class="st-field img-dimension-field">超时（秒）<input class="st-input" data-timeout type="number" min="30" max="1200" value="300" required></label>
        <label class="st-field img-dimension-field">超分<select class="st-input" data-upscale><option value="off">关闭</option><option value="4x">4×</option></select></label>
        <label class="st-field">分辨率模式<select class="st-input" data-mode><option value="fixed">固定</option><option value="first">首图</option></select></label>
        <label class="st-field img-dimension-field"><span data-width-label>长</span><select class="st-input" data-width></select></label>
        <label class="st-field img-dimension-field">高<select class="st-input" data-height></select></label>
        <div class="st-field img-retry-field"><span class="img-retry-heading">自动重试<label class="img-retry-timeout"><input type="checkbox" data-retry-timeout>超时也重试</label></span><select class="st-input" data-retry><option value="0">关</option><option value="3">3次</option><option value="5">5次</option><option value="10">10次</option><option value="20">20次</option></select></div>
      </div>
      <p class="muted small" data-dimension-hint hidden></p>
      <div class="img-reference img-reference-fixed random-batch-references"><div class="img-reference-head"><strong>参考图</strong></div><div class="random-slot-grid"></div></div>
    </form>
    <input type="file" data-upload="portrait" accept="image/*" hidden>
    <input type="file" data-upload="portrait2" accept="image/*" hidden>`;
  document.body.append(dialog);
  const find=s=>dialog.querySelector(s), field=n=>find("[data-"+n+"]");
  const slots={}, cards={}, uploadEpoch={portrait:0,portrait2:0}, uploading=new Set();
  const isPortrait=kind=>kind==="portrait"||kind==="portrait2";
  const categoryOf=kind=>isPortrait(kind)?"portrait":kind==="costume2"?"costume":kind;
  let models=[], base={}, submitting=false, pending=null, selectedService="", selectedModel="";
  let fixedWidth=1024,fixedHeight=1024, advanced=false, checkingFeatures=false, openEpoch=0;
  const sizes=window.MikuchinImageSizes;
  const model=()=>models.find(m=>m.id===field("model").value);
  function options(el,items,value){
    el.replaceChildren(...items.map(([v,label])=>new Option(label,v)));
    if(items.some(([v])=>String(v)===String(value)))el.value=String(value);
    el.dispatchEvent(new Event("mikuchin-select-sync"));
  }
  function chooseDimensions(){
    const m=model(), first=field("mode").value==="first";
    const sides=sizes.fixedSidesFor(m);
    options(field("width"),(first?sizes.longEdges:sides).map(v=>[v,String(v)]),first?(base.strata_resolution_long_edge||1024):fixedWidth);
    options(field("height"),sides.map(v=>[v,String(v)]),fixedHeight);
    field("height").disabled=first||submitting||!!pending;
    field("width-label").textContent=first?tr("长边","Long edge","長辺"):tr("长","Width","幅");
    field("dimension-hint").hidden=!first;
    field("dimension-hint").textContent=tr("按首张非空白参考图比例计算尺寸；全部空白时使用方形。","Use the first nonblank reference aspect ratio, or square if all blank.","最初の空白でない参照画像の比率を使用し、全て空白なら正方形です。");
  }
  function chooseModel(preferred,keepTimeout=false){
    const list=models.filter(m=>m.service_id===field("service").value);
    options(field("model"),list.map(m=>[m.id,m.model||m.name]),preferred);
    const m=model();
    if(!keepTimeout)field("timeout").value=m?.timeout_seconds||300;
    chooseDimensions();update();
  }
  function setSlot(kind,item){
    if(slots[kind]?.objectUrl)URL.revokeObjectURL(slots[kind].objectUrl);
    slots[kind]=item;
    const card=cards[kind], image=card.querySelector("img"), label=card.querySelector(".random-slot-label");
    window.MikuchinSecureImages?.clearWithin(card);
    image.removeAttribute("src");
    const hasImage=!!(item?.id||item?.objectUrl);
    image.hidden=!hasImage;label.hidden=hasImage;
    card.querySelector("[data-clear-slot]").hidden=!!item?.empty;
    if(item?.objectUrl)image.src=item.objectUrl;
    else if(item?.id)window.MikuchinSecureImages?.observe(image,"v1/mikuchin/reference-library/thumb/"+item.id);
    image.alt=item?.name||"";
    label.replaceChildren();
    const title=document.createElement("span");
    const f=item?.filters;
    title.textContent=f?[f.category||tr("全部","All","すべて"),f.first,f.second,...(f.tags||[]),f.q].filter(Boolean).join("-"):
      item?.empty?tr("空白","Blank","空白"):tr("随机","Random","ランダム");
    label.append(title);
    if(f){
      const count=document.createElement("small");
      count.textContent=tr("随机 · "+item.total+" 条","Random · "+item.total+" materials","ランダム · "+item.total+" 件");
      label.append(count);
    }
    card.querySelector(".random-slot-pick").title=item?.name||label.textContent;
    update();
  }
  function pick(kind){
    if(submitting||pending||checkingFeatures||!advanced)return;
    const materialKind=categoryOf(kind);
    void window.MikuchinReferenceLibrary.open({kind:materialKind,single:true,slots:()=>1,filters:slots[kind]?.filters,
      ...(advanced?{random:async(filters,total)=>{
        const hasFilters=!!(filters.category||filters.first||filters.second||filters.q||filters.tags?.length);
        setSlot(kind,hasFilters?{filters,total}:null);
      }}:{}),
      select:async items=>{
        if(items.length!==1||items[0].type!==materialKind)throw Error("Invalid material");
        if(isPortrait(kind)){uploadEpoch[kind]++;uploading.delete(kind);}
        setSlot(kind,items[0]);
      }});
  }
  for(const [i,kind] of kinds.entries()){
    const card=document.createElement("div");card.className="random-slot";
    card.innerHTML=`<div class="random-slot-frame"><button type="button" class="random-slot-pick"><img alt="" hidden><span class="random-slot-label">随机</span></button><button type="button" class="random-slot-clear" data-clear-slot aria-label="清除素材" hidden>×</button></div><div class="random-slot-caption">${names[i]}${isPortrait(kind)?'<button type="button" class="random-portrait-upload">上传图片</button>':""}</div>`;
    find(".random-slot-grid").append(card);cards[kind]=card;
    card.querySelector(".random-slot-pick").onclick=()=>pick(kind);
    card.querySelector("[data-clear-slot]").onclick=()=>{if(!submitting&&!pending){
      if(isPortrait(kind)){uploadEpoch[kind]++;uploading.delete(kind);}
      setSlot(kind,blank());
    }};
    if(isPortrait(kind)){
      const input=find('[data-upload="'+kind+'"]');
      card.querySelector(".random-portrait-upload").onclick=()=>{if(!submitting&&!pending&&!checkingFeatures&&advanced)input.click();};
      input.onchange=()=>void uploadPortrait(kind,input);
    }
  }
  async function uploadPortrait(kind,input){
    const file=input.files?.[0];input.value="";
    if(!file||submitting||pending||checkingFeatures||!advanced)return;
    const epoch=++uploadEpoch[kind];uploading.add(kind);update();
    try{
      // Decode locally and constrain the JSON body to the existing reference limit.
      const bitmap=await createImageBitmap(file);
      try{
        const canvas=document.createElement("canvas"),scale=Math.min(1,2048/Math.max(bitmap.width,bitmap.height));
        canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
        canvas.getContext("2d").drawImage(bitmap,0,0,canvas.width,canvas.height);
        // Two data URLs plus metadata must stay under the Gateway's 8 MiB body limit.
        const limit=3700000;
        let data=canvas.toDataURL("image/png");
        for(const quality of [.9,.8,.7,.6]){if(data.length<=limit)break;data=canvas.toDataURL("image/jpeg",quality);}
        if(data.length>limit){
          const reduced=document.createElement("canvas");
          reduced.width=Math.max(1,Math.round(canvas.width*.7));reduced.height=Math.max(1,Math.round(canvas.height*.7));
          reduced.getContext("2d").drawImage(canvas,0,0,reduced.width,reduced.height);
          data=reduced.toDataURL("image/jpeg",.7);
        }
        if(data.length>limit)throw Error(tr("图片过大","Image too large","画像が大きすぎます"));
        if(!dialog.open||submitting||pending||epoch!==uploadEpoch[kind])return;
        setSlot(kind,{name:file.name,data_url:data,objectUrl:URL.createObjectURL(file)});
      }finally{bitmap.close();}
    }catch(e){if(epoch===uploadEpoch[kind])field("error").textContent=String(e.message||e);}
    finally{if(epoch===uploadEpoch[kind]){uploading.delete(kind);update();}}
  }
  function update(){
    const m=model(),n=Number(field("count").value),valid=Number.isInteger(n)&&n>=1&&n<=1000;
    field("warning").textContent=m?.billing_mode==="free"?
      tr("非计费型 API · 请留意服务器算力","Non-billed API · server capacity applies","非課金 API・サーバー負荷に注意"):
      tr("警告！这可能会带来高额的 API 费用","Warning: this may incur high API charges","警告：高額な API 料金が発生する可能性があります");
    field("create").textContent=pending?tr("确认重试提交","Retry submission","送信を再試行"):
      tr("创建 "+(valid?n:0)+" 项任务","Create "+(valid?n:0)+" tasks",(valid?n:0)+" 件のタスクを作成");
    for(const k of kinds){
      cards[k].querySelector(".random-slot-pick").disabled=checkingFeatures||!advanced||submitting||!!pending;
      const upload=cards[k].querySelector(".random-portrait-upload");
      if(upload)upload.disabled=checkingFeatures||!advanced||submitting||!!pending;
    }
    field("create").disabled=submitting||checkingFeatures||!advanced||uploading.size>0||(!pending&&(!m||m.reference_mode!=="multi"||!valid||!field("prompt").value.trim()));
    if(!m&&!pending)field("error").textContent=tr("需要支持多图参考的生图模型","A multi-reference image model is required","複数画像参照対応モデルが必要です");
  }
  function lock(value){
    for(const el of field("form").querySelectorAll("input,select,textarea,button"))if(el!==field("create"))el.disabled=value;
    field("close").disabled=value;
    if(!value)field("height").disabled=field("mode").value==="first";
    update();
  }
  field("service").onchange=()=>chooseModel("");
  field("model").onchange=()=>{field("timeout").value=model()?.timeout_seconds||300;chooseDimensions();update();};
  field("mode").onchange=()=>{chooseDimensions();update();};
  field("width").onchange=()=>{if(field("mode").value==="fixed")fixedWidth=Number(field("width").value);else base.strata_resolution_long_edge=Number(field("width").value);};
  field("height").onchange=()=>{fixedHeight=Number(field("height").value);};
  field("count").oninput=field("prompt").oninput=update;
  field("close").onclick=()=>{if(!submitting&&!pending)dialog.close();};
  dialog.addEventListener("cancel",e=>{if(submitting||pending)e.preventDefault();});
  function token(){return Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join("");}
  field("form").onsubmit=async e=>{
    e.preventDefault();if(submitting||checkingFeatures||!advanced||uploading.size)return;
    if(!pending){
      if(!field("form").reportValidity())return;
      const m=model(),count=Number(field("count").value),prompt=field("prompt").value.trim();
      if(!m||m.reference_mode!=="multi"||!prompt||!Number.isInteger(count)||count<1||count>1000)return;
      const mode=field("mode").value,edge=Number(field("width").value);
      const size=mode==="first"?"1024x1024":sizes.studioDimensions(m,"fixed",field("width").value,field("height").value)?.size;
      if(!size)return;
      if(m.billing_mode!=="free"&&!confirm(tr("确认创建 "+count+" 项任务？可能产生 API 费用。","Create "+count+" tasks? API charges may apply.",""+count+" 件のタスクを作成しますか？API 料金が発生する可能性があります。")))return;
      pending={action:"random_batch",protocol:5,request_id:token(),count,slots:Object.fromEntries(kinds.map(k=>[k,slots[k]?.empty?{empty:true}:slots[k]?.data_url?{data_url:slots[k].data_url}:slots[k]?.id?{id:slots[k].id}:slots[k]?.filters?{filters:slots[k].filters}:null])),
        request:{prompt,natural_prompt:prompt,size,strata_image_profile:m.id,strata_reference_mode:"multi",response_format:"url",
          strata_resolution_mode:mode,strata_resolution_long_edge:mode==="first"?edge:1024,strata_timeout_seconds:Number(field("timeout").value),
          strata_upscale:field("upscale").value,strata_auto_retry:Number(field("retry").value),strata_retry_timeout:field("retry-timeout").checked}};
    }
    submitting=true;lock(true);field("error").textContent=tr("正在抽取素材并创建任务…","Selecting materials and creating tasks…","素材を抽出してタスクを作成中…");
    try{
      const response=await fetch("v1/mikuchin/image-jobs",{method:"POST",headers:headers(true),body:JSON.stringify(pending),cache:"no-store"});
      const data=await response.json();
      if(!response.ok){if(response.status===400)pending=null;throw Error(data.error?.message||"HTTP "+response.status);}
      if(data.count!==pending.count)throw Error("Invalid batch receipt");
      const n=data.count;pending=null;submitting=false;lock(false);dialog.close();
      toast("success",tr("已创建 "+n+" 项任务","Created "+n+" tasks",n+" 件のタスクを作成"));
      void window.MikuchinImageStudio.refreshJobs();
    }catch(err){field("error").textContent=String(err.message||err)+(pending?tr("；提交结果未知，请使用同一请求重试。","; retry the same request to recover its receipt.","；同一リクエストを再試行してください。"):"");}
    finally{submitting=false;lock(!!pending);}
  };
  dialog.addEventListener("close",()=>{if(dialog.open)return;if(!pending){
    openEpoch++;checkingFeatures=false;
    for(const k of ["portrait","portrait2"])uploadEpoch[k]++;
    uploading.clear();
    for(const k of kinds)setSlot(k,null);
  }});
  async function open(){
    if(dialog.open)return;
    const epoch=++openEpoch;checkingFeatures=true;advanced=false;
    const defaults=window.MikuchinImageStudio.randomBatchDefaults();
    base=defaults.request;
    models=defaults.models.filter(m=>m.family==="api"&&m.available&&m.reference_mode==="multi");
    const target=models.find(m=>m.id===base.strata_image_profile)||models[0];
    const groups=new Map(models.map(m=>[m.service_id,m.service_name]));
    field("prompt").value=defaultPrompt;
    field("mode").value=base.strata_resolution_mode||"fixed";
    const [w,h]=base.size.split("x").map(Number);fixedWidth=w;fixedHeight=h;
    field("retry").value=String(base.strata_auto_retry||0);field("retry-timeout").checked=!!base.strata_retry_timeout;
    field("upscale").value=base.strata_upscale==="4x"?"4x":"off";
    field("timeout").value=base.strata_timeout_seconds||target?.timeout_seconds||300;
    field("error").textContent="";
    options(field("service"),[...groups],target?.service_id);chooseModel(target?.id,true);
    for(const k of kinds)setSlot(k,k==="portrait2"||k==="costume2"?blank():null);
    dialog.showModal();update();
    const version=await window.MikuchinReferenceLibrary.randomFeatures();
    if(epoch!==openEpoch||!dialog.open)return;
    checkingFeatures=false;advanced=version>=3;
    if(!advanced)field("error").textContent=tr("后端暂未支持五图批量协议，重载后可用。","Five-image batches require a backend reload.","5枚画像の一括生成にはバックエンドの再読み込みが必要です。");
    update();
  }
  window.MikuchinRandomBatch={open};
})();
