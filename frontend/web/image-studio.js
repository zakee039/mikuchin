// The Images page is a separate creative workspace. No selected image profile,
// natural-language prompt, or reference picture is sent to the Chat tool.
"use strict";
(() => {
  const get = (id) => document.getElementById(id);
  const imageSizes = window.MikuchinImageSizes;
  const materialSelection = window.MikuchinReferenceSelection;
  const fields = ["positive", "negative", "width", "height", "standard_size", "custom_width", "custom_height", "upscale", "steps", "seed", "auto_retry", "extra_prompt", "timeout_seconds"];
  const ids = Object.fromEntries(fields.map(k => [k, `img-${k.replaceAll("_", "-")}`]));
  const standardPicker = get("img-standard-size");
  for (const item of imageSizes.standard)
    standardPicker.add(new Option(`${item.size.replace("x", "×")} · ${item.ratio} · ${item.note}`, item.size));
  let fixedWidth="1024",fixedHeight="1024";
  function firstDimensions(){return references.length?references[0]?.dimensions:batchAssets[0];}
  function currentSize(){
    return imageSizes.studioDimensions(model(),get("img-resolution-mode").value,fixedWidth,fixedHeight,
      firstDimensions(),Number(get("img-resolution-long-edge").value));
  }
  function draftSize(){return currentSize()||imageSizes.studioDimensions(model(),"fixed",fixedWidth,fixedHeight)||{width:1024,height:1024,size:"1024x1024"};}
  function syncDimensions(){
    const selected=model(),mode=get("img-resolution-mode").value,source=firstDimensions();
    const max=selected?.family==="api"?4096:Math.min(2048,Number(selected?.max_side||1024));
    const size=currentSize(),longSide=source&&source.w>=source.h?"width":"height",busy=working||importingReferences;
    for(const [dim,fixed] of [["width",fixedWidth],["height",fixedHeight]]){
      const select=get("img-"+dim);
      let entries;
      if(mode==="fixed"){
        const sides=imageSizes.fixedSidesFor(selected);
        entries=sides.map(n=>{const actual=imageSizes.actualSide(n,selected);return {value:String(n),label:actual===n?String(n):n+" → "+actual,disabled:actual>max};});
        updateOptions(select,entries);select.value=fixed;select.disabled=busy;
      }else if(source&&dim===longSide){
        entries=imageSizes.longEdges.map(n=>({value:String(n),label:String(n),disabled:!imageSizes.studioDimensions(selected,"first",fixedWidth,fixedHeight,source,n)}));
        updateOptions(select,entries);select.value=get("img-resolution-long-edge").value;select.disabled=busy;
      }else{
        updateOptions(select,[{value:size?String(size[dim]):"",label:size?String(size[dim]):"—"}]);select.disabled=true;
      }
      select.classList.toggle("computed-dimension",mode==="first"&&(!source||dim!==longSide));
      syncSelect(select);
    }
    syncSelect(get("img-resolution-mode"));
    const hint=get("img-resolution-hint");hint.hidden=!!size;
    hint.textContent=mode==="first"&&!source?"请上传第一张参考图以计算分辨率。":"当前尺寸超出模型范围，请选择其他档位。";
    updateSubmitControls();
  }
  function inspectFirstImage(){
    const item=references[0];if(!item||item.dimensions||item.readingDimensions)return;
    item.readingDimensions=true;
    const im=new Image();im.src=item.objectUrl;
    im.decode().then(()=>{
      item.dimensions={w:im.naturalWidth,h:im.naturalHeight};
      if(references[0]===item){syncDimensions();if(get("img-resolution-mode").value==="first")saveDraft();}
    }).catch(()=>{if(references[0]===item)syncDimensions();}).finally(()=>{item.readingDimensions=false;});
  }
  const language = () => document.documentElement.lang || "zh-CN";
  const tr = (zh, en, ja) => language() === "en-US" ? en : language() === "ja-JP" ? ja : zh;
  const draftKey = "image-drafts-v2";
  const drafts = store.get(draftKey, {}) || {};
  let catalog = [];
  let loraCatalog = [];
  let chosenLora = store.get("image-lora", "none") || "none";
  let current = store.get("image-profile", "default");
  let sourceModel = null; // non-destructive adaptation suggestion when first switching
  let references = []; // Ordered uploads and server-backed reference assets.
  let batchAssets = []; // Server-owned, content-addressed ZIP entries; never load the whole batch.
  let pendingBatchId = null;
  let reference = null; // First item for optional vision-to-prompt conversion.
  let working = false;
  let importingReferences = false;
  const taskRecords = new Map();
  const taskRows = new Map();
  const taskNsfw = new Map();
  const taskNsfwPending = new Set();
  let jobListLoading = false, jobListRequest = null, modelListRequest = null;
  let openedTaskImage = "";
  let openedTaskRevealed = false;
  let restoredImageJobs = false;
  let draftReady = false, suspendDraft = false, initialDraftRestored = false;
  let currentDraftId = null, draftTimer = null;
  let provisionalDraftId = null, formRevision = 0;
  let draftWrites = Promise.resolve();
  const activeDraftKey = "mikuchin-image-active-draft-v1";

  const model = () => catalog.find(m => m.id === current);
  const usesPromptPair = (m) => m?.family === "sdxl";
  // The native select is authoritative; updating .value does not trigger
  // a DOM mutation or change event. Notify the display only (no draft save).
  function syncSelect(select) {
    select.dispatchEvent(new Event("mikuchin-select-sync"));
  }
  const groupId=m=>m?.service_id||(m?.family==="api"?m.id:"local");
  const groupName=m=>m?.service_name||(m?.family==="api"?m.name:"本地模型");
  function updateOptions(select,entries){
    const old=[...select.options],same=old.length===entries.length&&entries.every((e,i)=>old[i].value===e.value&&old[i].textContent===e.label&&old[i].disabled===!!e.disabled);
    if(!same)select.replaceChildren(...entries.map(e=>{const o=new Option(e.label,e.value);o.disabled=!!e.disabled;return o;}));
  }
  function setCurrentModel(id) {
    current = id;
    const selected=model(),service=get("img-service"),select=get("img-model");
    const groups=new Map();
    for(const m of catalog){
      const key=groupId(m),previous=groups.get(key);
      groups.set(key,{value:key,label:groupName(m),disabled:!(m.available||previous&&!previous.disabled)});
    }
    updateOptions(service,[...groups.values()]);
    service.value=groupId(selected)||"";
    updateOptions(select,catalog.filter(m=>groupId(m)===service.value).map(m=>({value:m.id,label:m.family==="api"?(m.model||m.name):m.name,disabled:!m.available})));
    select.value=id;
    syncSelect(service);syncSelect(select);
    updateSubmitControls();
  }
  function updateSubmitControls() {
    const busy = working || importingReferences;
    const warning = batchWarning();
    get("img-go").disabled = busy || (!pendingBatchId && (!catalog.find(item => item.id === current)?.available || !currentSize() || !!warning));
    get("img-go").textContent = pendingBatchId?tr("核对批次","Check batch","バッチを確認"):tr("生成","Generate","生成") + (batchAssets.length ? " ("+batchAssets.length+")" : "");
    get("img-batch-toggle").disabled=busy||!!pendingBatchId;
    get("img-batch-file").disabled=busy;
    get("img-batch-warning").hidden=!warning;
    get("img-batch-warning").textContent=warning;
    get("img-ref-file").disabled = busy;
    get("img-pick-reference").disabled = busy;
    get("img-service").disabled=busy||!catalog.some(m=>m.available);
    get("img-model").disabled=busy||!catalog.some(m=>m.available&&groupId(m)===get("img-service").value);
    syncSelect(get("img-service"));syncSelect(get("img-model"));
  }
  const defaultSteps = (m) => Number(m?.steps || (m?.family === "sdxl" ? 28 : 8));
  function refreshLoras() {
    const select = get("img-lora");
    const supported = model()?.family === "qwen_turbo";
    select.replaceChildren(new Option(tr("无", "None", "なし"), "none"));
    for (const item of loraCatalog) {
      if (item.family !== "qwen_turbo") continue;
      const opt = new Option(item.name + (item.available ? "" : " · 文件缺失"), item.id);
      opt.disabled = !item.available || !supported;
      select.add(opt);
    }
    if (!supported || !loraCatalog.some(l => l.id === chosenLora && l.available)) chosenLora = "none";
    select.value = chosenLora;
    select.disabled = !supported;
    syncSelect(select);
    store.set("image-lora", chosenLora);
  }
  const pickFields = () => ({...Object.fromEntries(fields.map(k => [k, get(ids[k]).value])),width:fixedWidth,height:fixedHeight,resolution_mode:get("img-resolution-mode").value,resolution_long_edge:get("img-resolution-long-edge").value,retry_timeout:get("img-retry-timeout").checked});
  const cleanDraft = d => Object.fromEntries([...fields,"resolution_mode","resolution_long_edge"].map(k => [k, typeof d?.[k] === "string" ? d[k] : ""]));
  function saveDraft() {
    if (!current||suspendDraft||working||pendingBatchId) return;
    drafts[current] = pickFields();
    store.set(draftKey, drafts);
    store.set("image-profile", current);
    if (draftReady) {
      initialDraftRestored = true;
      formRevision++;
      scheduleDraftSave();
    }
  }
  function loadDraft(id, origin = null, originName = null) {
    const selected = catalog.find(x => x.id === id);
    const existing = drafts[id];
    const inherited = origin ? cleanDraft(origin) : {};
    const values = existing ? cleanDraft(existing) : {
      positive: inherited.positive || "", negative: inherited.negative || "",
      height: inherited.height || "1024", width: inherited.width || "1024",
      standard_size: inherited.standard_size || "", custom_width: inherited.custom_width || "",
      custom_height: inherited.custom_height || "",
      upscale: inherited.upscale === "4x" ? "4x" : "off",
      timeout_seconds: String(selected?.timeout_seconds||300),
      steps: String(defaultSteps(selected)), seed: inherited.seed || "", auto_retry: inherited.auto_retry || "0",
      extra_prompt: inherited.extra_prompt || "",
    };
    const oldSize=imageSizes.dimensions(selected,{width:values.width,height:values.height,standard:values.standard_size,customWidth:values.custom_width,customHeight:values.custom_height});
    const max=selected?.family==="api"?4096:Math.min(2048,Number(selected?.max_side||1024));
    function validFixed(v){const sides=imageSizes.fixedSidesFor(selected).filter(n=>imageSizes.actualSide(n,selected)<=max);const n=Number(v);return String(sides.reduce((a,b)=>Math.abs(b-n)<Math.abs(a-n)?b:a,sides[0]||960));}
    fixedWidth=validFixed(values.resolution_mode?values.width:oldSize.width);
    fixedHeight=validFixed(values.resolution_mode?values.height:oldSize.height);
    get("img-resolution-mode").value=(values.resolution_mode||inherited.resolution_mode)==="first"?"first":"fixed";
    const tier=Number(values.resolution_long_edge||inherited.resolution_long_edge);
    get("img-resolution-long-edge").value=String(imageSizes.longEdges.includes(tier)?tier:1024);
    values.width=fixedWidth;values.height=fixedHeight;
    values.upscale=values.upscale==="4x"?"4x":"off";
    if(!Number.isInteger(Number(values.timeout_seconds))||Number(values.timeout_seconds)<30||Number(values.timeout_seconds)>1200)
      values.timeout_seconds=String(selected?.timeout_seconds||300);
    if (!values.steps) values.steps = String(defaultSteps(selected));
    if (!["0","3","5","10","20"].includes(values.auto_retry)) values.auto_retry = "0";
    for (const k of fields) get(ids[k]).value = values[k];
    if(values.extra_prompt?.trim()){
      const main=get(usesPromptPair(selected)?"img-positive":"img-natural");
      if(!main.value.includes(values.extra_prompt.trim()))main.value=[main.value.trim(),values.extra_prompt.trim()].filter(Boolean).join("\n\n");
      get("img-extra-prompt").value="";
      if(existing){existing.extra_prompt="";existing.positive=get("img-positive").value;store.set(draftKey,drafts);}
      store.set("image-natural",get("img-natural").value);
    }
    syncSelect(get("img-auto-retry"));
    get("img-retry-timeout").checked = Boolean(existing?.retry_timeout ?? origin?.retry_timeout);
    get("img-retry-timeout").disabled = values.auto_retry === "0";
    syncDimensions();
    syncSelect(get("img-upscale"));
    // If a new model had no draft, keep the current positive/negative verbatim
    // until the user explicitly requests re-adaptation.
    sourceModel = (origin && (origin.positive || origin.negative)) ?
      originName || "前一个模型" : null;
    const note = get("img-adapt-note");
    const adapt = get("img-adapt");
    note.hidden = adapt.hidden = !sourceModel || !usesPromptPair(selected);
    if (sourceModel) note.textContent = tr(
      `已保留来自 ${sourceModel} 的 Prompt；可以直接生成，也可以点击「适配当前模型」。旧模型草稿不受影响。`,
      `Prompts retained from ${sourceModel}. You can generate as-is or adapt them to this model. The original draft is intact.`,
      `${sourceModel} のプロンプトを保持しています。そのまま生成するか、このモデル用に最適化できます。元の下書きは変更しません。`);

    const showPair = usesPromptPair(selected);
    get("img-prompt-pair").hidden = !showPair;
    get("img-negative-hint").hidden = true;
    get("img-negative").disabled = !showPair;
    get("img-positive").disabled = !showPair;
    get("img-parse").hidden = !showPair;
    syncSelect(get("img-standard-size"));
    const isApi = selected?.family === "api";
    get("img-upscale").disabled = false;
    get("img-timeout-seconds").disabled=!isApi;
    for(const field of document.querySelectorAll(".img-local-parameter"))field.hidden=isApi;
    get("img-steps").disabled=isApi&&!selected.supports_steps;
    get("img-seed").disabled=isApi&&!selected.seed;
    refreshLoras();
    refreshReferenceHint();
  }
  function selectModel(id) {
    if (id === current) {setCurrentModel(id);return;}
    if (working||importingReferences||!catalog.some(item => item.id === id && item.available)) {
      setCurrentModel(current);
      return;
    }
    const old=pickFields(),oldName=model()?.name||"前一个模型";
    saveDraft();
    const target=catalog.find(m=>m.id===id);
    suspendDraft=true;
    try{
      const inherited=cleanDraft(old);
      const previous=drafts[id]||{};
      drafts[id]={...previous,...inherited,steps:String(defaultSteps(target)),timeout_seconds:String(target.timeout_seconds||300),retry_timeout:old.retry_timeout};
      setCurrentModel(id);
      loadDraft(id,old,oldName);
    }finally{suspendDraft=false;}
    formRevision++;
    saveDraft();
  }
  async function refresh() {
    const select = get("img-model");
    restoredImageJobs = true;
    void refreshImageJobs();
    modelListRequest?.abort();
    const request=new AbortController();modelListRequest=request;
    const timer=setTimeout(()=>request.abort(),15000);
    try {
      const r = await fetch("v1/mikuchin/image-models", {headers: headers(), cache: "no-store",signal:request.signal});
      if (!r.ok) throw Error(`HTTP ${r.status}`);
      const data = await r.json();
      if(request.signal.aborted || modelListRequest!==request)return;
      if (!Array.isArray(data.models) || !data.models.length) throw Error("No image models configured");
      const prior=current,old=catalog.length?pickFields():drafts[current]||null;
      if(old){drafts[prior]=old;store.set(draftKey,drafts);}
      catalog = data.models;
      loraCatalog = Array.isArray(data.loras) ? data.loras : [];
      const next = catalog.find(m => m.id === current && m.available) || catalog.find(m => m.available);
      if (!next) {
        setCurrentModel(catalog.find(m=>m.id===current)?.id||catalog[0].id);
        get("img-hint").textContent = "未发现可用生图模型";
        return;
      }
      suspendDraft=true;
      try{
        if(prior!==next.id&&old){drafts[next.id]={...old,steps:String(defaultSteps(next)),timeout_seconds:String(next.timeout_seconds||300)};}
        setCurrentModel(next.id);
        loadDraft(current);
      }finally{suspendDraft=false;}
      draftReady = true;
      void tryRestoreDraft();
      if (!working) get("img-hint").textContent = model()?.family === "api" ? "API 服务已就绪" : "每次仅生成一张图片；生成图像与聊天请求会相互等待。";
    } catch (e) {
      if(modelListRequest===request){
        console.warn("Image model list:", e);
        get("img-hint").textContent = "无法读取生图模型，请检查连接后重试";
      }
    }finally{clearTimeout(timer);if(modelListRequest===request)modelListRequest=null;}
  }

  const referenceMode = () => model()?.reference_mode || "none";
  const activeReferences = () => referenceMode() === "multi" ? references :
    ["single", "img2img", "qwen_edit"].includes(referenceMode()) ? references.slice(0, 1) : [];
  function batchWarning(){
    if(!batchAssets.length)return "";
    const mode=referenceMode();
    if(mode==="none" || (mode!=="multi" && references.length) || references.length>=8)
      return tr("当前模型没有足够的参考图名额，请调整固定参考图或模型。","Not enough reference slots. Change the fixed references or model.","参照画像の枠が不足しています。固定参照画像またはモデルを変更してください。");
    if(!references.length && get("img-resolution-mode").value==="first" &&
        batchAssets.some(asset=>!imageSizes.studioDimensions(model(),"first",fixedWidth,fixedHeight,asset,Number(get("img-resolution-long-edge").value))))
      return tr("部分批量图片比例超出当前分辨率范围，请调整长边或使用固定分辨率。","Some batch images are outside the resolution range. Change the long edge or use fixed size.","一部の画像の比率が解像度範囲外です。長辺または固定解像度を設定してください。");
    return "";
  }
  function renderBatch(){
    const host=get("img-batch-preview"),secure=window.MikuchinSecureImages;
    secure.clearWithin(host);host.replaceChildren();
    get("img-batch-toggle").textContent=batchAssets.length?
      tr("移除压缩包","Remove archive","圧縮ファイルを削除"):tr("上传压缩包","Upload archive","圧縮ファイルをアップロード");
    get("img-batch-count").textContent=tr("共有："+batchAssets.length+" 张合规图片",batchAssets.length+" valid images","有効画像："+batchAssets.length+" 枚");
    if(!batchAssets.length){
      const empty=document.createElement("div");empty.className="img-batch-empty";empty.dataset.i18nIgnore="";
      empty.textContent=tr("尚未上传压缩包","No archive imported","圧縮ファイル未アップロード");host.append(empty);return;
    }
    const shown=batchAssets.slice(0,batchAssets.length>10?9:10);
    for(const [i,asset] of shown.entries()){
      const button=document.createElement("button");button.type="button";button.title=asset.name;button.dataset.i18nIgnore="";
      const image=document.createElement("img");image.alt=asset.name;button.append(image);host.append(button);
      button.onclick=()=>showReferenceImages(shown,i);
      void secure.load(image,"v1/mikuchin/image-job-reference/thumb/"+asset.id).catch(()=>{});
    }
    if(shown.length<batchAssets.length){
      const more=document.createElement("span");more.className="img-batch-overflow";more.textContent="…";host.append(more);
    }
  }
  function renderReferences() {
    const container = get("img-ref-preview");
    container.replaceChildren();
    container.hidden = references.length === 0;
    get("img-ref-clear").hidden = references.length === 0;
    const allowed = activeReferences().length;
    references.forEach((item, index) => {
      const tile = document.createElement("div");
      tile.className = "img-ref-tile" + (index >= allowed ? " inactive" : "");
      const image = document.createElement("img");
      image.src = item.objectUrl; image.alt = item.name;
      const preview = document.createElement("button");
      preview.type="button";preview.className="img-ref-open";preview.title="查看参考图";
      preview.setAttribute("aria-label","查看参考图 "+(index+1));
      preview.append(image);
      preview.onclick=()=>showReferenceImages(references.map(ref=>({name:ref.name,objectUrl:ref.objectUrl})),index);

      const badge = document.createElement("span");
      badge.className = "img-ref-count"; badge.textContent = String(index + 1);
      const name = document.createElement("span");
      name.className = "img-ref-name"; name.textContent = item.name;
      if(item.materialPrompt){name.title=item.materialPrompt;tile.title=item.materialPrompt;}
      const buttons = document.createElement("div");
      buttons.className = "img-ref-buttons";
      const move = document.createElement("button");
      move.type = "button"; move.textContent = index ? "置首" : "首图";
      move.disabled = index === 0;
      move.onclick = () => {
        references.splice(index, 1); references.unshift(item);
        reference = references[0]; refreshReferenceHint(); saveDraft();
      };
      const remove = document.createElement("button");
      remove.type = "button"; remove.textContent = "移除";
      remove.onclick = () => {
        URL.revokeObjectURL(item.objectUrl);
        references.splice(index, 1);
        reference = references[0] || null;
        refreshReferenceHint(); saveDraft();
      };
      buttons.append(move, remove); tile.append(preview, badge, name, buttons); container.append(tile);
    });
  }
  function refreshReferenceHint() {
    const hint = get("img-ref-hint"), btn = get("img-ref-convert");
    const allowed = activeReferences().length;
    hint.textContent = references.length ?
      `已上传 ${references.length} 张 · 当前使用 ${allowed} 张` : "";
    btn.hidden = !reference || allowed > 0 || !health.images;
    btn.disabled = working;
    renderReferences();
    inspectFirstImage();syncDimensions();
  }

  get("img-service").onchange=e=>{
    const first=catalog.find(m=>groupId(m)===e.target.value&&m.available);
    if(first)selectModel(first.id);else setCurrentModel(current);
  };
  get("img-model").onchange=e=>selectModel(e.target.value);
  get("img-resolution-mode").onchange=()=>{inspectFirstImage();syncDimensions();saveDraft();};
  for(const dim of ["width","height"]){
    get("img-"+dim).onchange=e=>{
      if(get("img-resolution-mode").value==="fixed"){if(dim==="width")fixedWidth=e.target.value;else fixedHeight=e.target.value;}
      else get("img-resolution-long-edge").value=e.target.value;
      syncDimensions();saveDraft();
    };
  }
  get("img-lora").onchange = e => {
    chosenLora = e.target.value;
    store.set("image-lora", chosenLora);
    saveDraft();
  };
  for (const k of fields) {
    get(ids[k]).addEventListener("input", saveDraft);
    get(ids[k]).addEventListener("change", saveDraft);
  }
  get("img-auto-retry").addEventListener("change", () => { get("img-retry-timeout").disabled = get("img-auto-retry").value === "0"; });
  get("img-retry-timeout").addEventListener("change", saveDraft);
  for (const dim of ["width","height"]) {
    const input = get(`img-custom-${dim}`);
    const snap = () => {
      const corrected = String(imageSizes.nearest16(input.value));
      if (input.value !== corrected) {input.value = corrected; saveDraft();}
    };
    input.addEventListener("change", snap);
    input.addEventListener("blur", snap);
  }
  get("img-natural").value = store.get("image-natural", "");
  get("img-natural").addEventListener("input", () => {
    store.set("image-natural", get("img-natural").value); saveDraft();
  });

  async function importReferences(picked) {
    for (const file of picked.slice(0, Math.max(0, 8 - references.length))) {
      if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 5 * 1024 * 1024 || file.size < 1) {
        toast("warn", "不支持的参考图", "仅支持小于 5 MB 的 PNG、JPEG 或 WebP。", 4800);
        continue;
      }
      try {
        // Browser-previewable files can still have invalid PNG CRCs,
        // contradictory extension/MIME metadata or truncated ancillary
        // chunks that Pillow's strict verify() rejects. Decode and
        // re-encode only the reference, never overwrite the user's file.
        const normalized=await window.MikuchinReferenceNormalizer.normalize(file);
        const url = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(Error("无法读取图片"));
          reader.readAsDataURL(normalized);
        });
        references.push({url, name: file.name, objectUrl: URL.createObjectURL(normalized)});
      } catch(err) { toast("error", "参考图自动修复失败", String(err.message || err)); }
    }
    reference = references[0] || null;
    refreshReferenceHint(); saveDraft();
  }
  get("img-batch-toggle").onclick=()=>{
    if(working||importingReferences||pendingBatchId)return;
    if(batchAssets.length){batchAssets=[];renderBatch();refreshReferenceHint();saveDraft();}
    else get("img-batch-file").click();
  };
  get("img-batch-file").onchange=async e=>{
    const file=e.target.files?.[0];e.target.value="";
    if(!file||working||importingReferences)return;
    if(!/\.(zip|7z|rar|tar|tgz|tbz2|txz|gz|bz2|xz)$/i.test(file.name)||file.size<1||file.size>1024*1024*1024){
      toast("warn",tr("请选择不超过 1 GiB 的 ZIP、7Z、RAR 或 TAR 压缩包","Choose a ZIP, 7Z, RAR or TAR archive up to 1 GiB","1 GiB 以下の ZIP・7Z・RAR・TAR を選択してください"));return;
    }
    importingReferences=true;updateSubmitControls();
    get("img-batch-count").textContent=tr("正在上传并解码…","Uploading and decoding…","アップロード・デコード中…");
    try{
      const response=await fetch("v1/mikuchin/image-batch-import",{method:"POST",headers:{...headers(),"Content-Type":"application/octet-stream"},body:file,cache:"no-store"});
      const data=await response.json();
      if(!response.ok||!Array.isArray(data.assets)||!data.assets.length)throw Error(data.error?.message||"ZIP import failed");
      batchAssets=data.assets;saveDraft();
    }catch(error){
      toast("error",tr("压缩包导入失败","Archive import failed","圧縮ファイルのインポートに失敗"),String(error.message||error));
    }finally{importingReferences=false;renderBatch();refreshReferenceHint();}
  };
  document.addEventListener("mikuchin-language-changed",()=>{if(!importingReferences)renderBatch();updateSubmitControls();});
  get("img-ref-file").onchange = async e => {
    const picked = Array.from(e.target.files || []);
    e.target.value = "";
    if (!picked.length || working || importingReferences) return;
    importingReferences = true;
    updateSubmitControls();
    try {
      get("img-ref-hint").textContent = "正在处理参考图…";
      await importReferences(picked);
    } finally {
      importingReferences = false;
      syncDimensions();
    }
  };
  get("img-ref-clear").onclick = () => {
    for (const item of references) URL.revokeObjectURL(item.objectUrl);
    references = []; reference = null; refreshReferenceHint(); saveDraft();
  };

  get("img-clear").onclick = () => {
    if(working||importingReferences)return;
    suspendDraft=true;
    try{
      for(const key of Object.keys(drafts))delete drafts[key];
      store.set(draftKey,{});
      get("img-natural").value="";get("img-extra-prompt").value="";store.set("image-natural","");
      resetReferenceObjects();
      batchAssets=[];renderBatch();
      chosenLora="none";store.set("image-lora","none");
      const first=catalog.find(item=>item.available);
      if(first)setCurrentModel(first.id);
      sourceModel=null;loadDraft(current);
      get("img-adapt-note").hidden=get("img-adapt").hidden=true;
    }finally{suspendDraft=false;}
    saveDraft();
    get("img-hint").textContent="输入描述后可以生成新图片。";
    get("img-natural").focus();
  };

  function parseJSON(text) {
    const raw = String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1] : raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1);
    let obj;
    try { obj = JSON.parse(candidate); } catch (e) {throw Error("模型没有返回有效的 Prompt JSON，请重试。");}
    if (!obj || typeof obj.positive !== "string" || typeof obj.negative !== "string" || !obj.positive.trim()) {
      throw Error("模型返回的 Positive/Negative Prompt 不完整，请重试。");
    }
    return {positive: obj.positive.trim().slice(0, 12000), negative: obj.negative.trim().slice(0, 3000)};
  }
  async function askCurrentLLM(content, {tokens = 1000} = {}) {
    const r = await fetch("v1/chat/completions", {
      method: "POST", headers: headers(true),
      body: JSON.stringify({model: health.model || "current", stream: false,
        mikuchin_stateless: true, strata_image_tool: false, strata_mcp: false,
        max_tokens: tokens, reasoning_effort: "none", temperature: 0.25,
        messages: [{role: "user", content}], tool_choice: "none"}),
    });
    const response = await r.json();
    if (!r.ok) throw Error(response.error?.message || `HTTP ${r.status}`);
    const result = response.choices?.[0]?.message?.content;
    const text = typeof result === "string" ? result :
      Array.isArray(result) ? result.filter(p => p.type === "text").map(p => p.text).join("\n") : "";
    if (!text) throw Error("当前大模型没有返回文本；请确认模型已启动且可回答。");
    return text;
  }
  const currentDescription = () => model()?.family === "sdxl" ?
    (current === "animagine-xl-4-opt" ? "Animagine XL anime booru-style English tags" :
      "SDXL Base English descriptive phrases") : "Qwen Image Turbo natural English description";
  async function rewrite({adapt = false} = {}) {
    const natural = get("img-natural").value.trim();
    const previous = pickFields();
    if (!natural && !previous.positive) {toast("warn", "需要描述", "请填写自然语言或 Positive Prompt。");return;}
    if ((previous.positive.trim() || previous.negative.trim()) &&
        !window.confirm("解析会覆盖当前模型的 Positive / Negative Prompt。继续吗？")) return;
    const target = current;
    get("img-parse").disabled = get("img-adapt").disabled = true;
    get("img-hint").textContent = "正在调用当前大模型解析 Prompt…";
    try {
      const instructions = `You are a text-to-image prompt editor. Convert the user's creative intent into excellent ENGLISH prompts for ${currentDescription()}. Preserve explicit subjects, identities, scene, composition, style and constraints; do not add unrelated details. Output ONLY valid JSON of the form {"positive":"...", "negative":"..."}. Both values must be strings; negative should be concise. Do not explain.\nNatural request:\n${natural || '(no extra natural-language request)'}\nExisting positive:\n${previous.positive}\nExisting negative:\n${previous.negative}`;
      const pair = parseJSON(await askCurrentLLM(instructions));
      if (current !== target) {toast("info", "解析已完成", "已切换模型；旧模型草稿未被更改。");return;}
      get("img-positive").value = pair.positive;
      get("img-negative").value = pair.negative;
      sourceModel = null;
      get("img-adapt-note").hidden = get("img-adapt").hidden = true;
      saveDraft();
      toast("success", "Prompt 已解析", "已填入英文 Positive 和 Negative Prompt。", 3800);
      get("img-hint").textContent = "解析完成，可编辑 Prompt 后生成。";
    } catch (e) {toast("error", "解析失败", String(e.message || e), 6500);}
    finally {get("img-parse").disabled = get("img-adapt").disabled = false;}
  }
  get("img-parse").onclick = () => rewrite();
  get("img-adapt").onclick = () => rewrite({adapt: true});

  get("img-ref-convert").onclick = async () => {
    if (!reference || !health.images) return;
    const target = current;
    const img = reference.url;
    get("img-ref-convert").disabled = true;
    get("img-hint").textContent = "正在用当前大模型识别参考图…";
    try {
      const content = [{type: "text", text: `Describe the attached reference image as an ENGLISH positive image-generation prompt for ${currentDescription()}. Mention its visible subjects, colors, composition and style accurately. Do not invent identities or unrelated elements. Output one concise English prompt only, not Markdown or JSON.`},
        {type: "image_url", image_url: {url: img}}];
      const result = (await askCurrentLLM(content, {tokens: 420})).trim();
      if (target !== current || reference?.url !== img) {toast("info", "参考图解析完成", "当前模型或图片已经改变，未自动写入草稿。");return;}
      if (!result || result.length > 2500) throw Error("视觉模型返回了无效的图片描述。");
      const promptField = get(usesPromptPair(model()) ? "img-positive" : "img-natural");
      promptField.value = [promptField.value.trim(), result].filter(Boolean).join(", ");
      if (promptField.id === "img-natural") store.set("image-natural", promptField.value);
      saveDraft();
      toast("success", "已转换参考图", "已追加到当前可见提示词，原图仍保留。", 4200);
      get("img-hint").textContent = "参考图描述已追加至当前提示词。";
    } catch (e) {toast("error", "参考图转换失败", String(e.message || e), 7500);}
    finally {get("img-ref-convert").disabled = false;}
  };

  function formatDuration(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(seconds / 60), s = seconds % 60;
    return (m >= 60 ? String(Math.floor(m / 60)).padStart(2, "0") + ":" : "") +
      String(m % 60).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }
  function taskElapsed(job, now = Date.now()) {
    if (!Number.isFinite(job.started_at) || job.state === "draft") return "";
    // started_at is assigned by the Worker when generation actually starts;
    // time spent queued or preparing a draft must not be counted.
    const end = activeJob(job) ? now :
      Number.isFinite(job.finished_at) ? job.finished_at * 1000 : now;
    const duration = formatDuration(end - job.started_at * 1000);
    return duration.split(":").length === 2 ? "00:" + duration : duration;
  }
  function tickTaskTimers(now = Date.now()) {
    // This clock runs independently of polling/network response latency.
    // Update ONLY timer text; leave thumbnails, inputs and focus untouched.
    for (const [id, row] of taskRows) {
      if (!row.isConnected) continue;
      const job = taskRecords.get(id);
      if (!job || !activeJob(job)) continue;
      const clock = row.querySelector(".img-job-timer");
      if (clock && Number.isFinite(job.started_at) && job.phase !== "排队等待执行")
        clock.textContent = "已运行 " + taskElapsed(job, now);
      if (job.phase?.includes("等待服务商返回生成结果") && Number.isFinite(job.updated)) {
        row.querySelector(".img-job-phase").textContent =
          job.phase + " · 已等待 " + formatDuration(Math.max(0, now - job.updated * 1000));
      }
    }
  }
  // One server-side task equals one compact row; images appear only at right.
  // Task records remain in SQLite even after this tab or device disconnects.
  const activeJob = job => ["running", "submitting"].includes(job.state);
  const validImageId = id => /^[a-f0-9]{32}$/.test(id || "");

  function formRequest() {
    const selected = model();
    const positive = usesPromptPair(selected) ? get("img-positive").value : "";
    const natural = get("img-natural").value;
    const materialPrompt=activeReferences().map(item=>item.materialPrompt||"").filter(Boolean).join("\n");
    const request = {
      prompt: [positive.trim() || natural.trim(), get("img-extra-prompt").value.trim(),materialPrompt].filter(Boolean).join("\n\n"),
      extra_prompt: get("img-extra-prompt").value,
      positive_prompt: positive,
      natural_prompt: natural,
      negative_prompt: usesPromptPair(selected) ? get("img-negative").value : "",
      size: draftSize().size,
      strata_resolution_mode:get("img-resolution-mode").value,
      strata_resolution_long_edge:Number(get("img-resolution-long-edge").value),
      ...(selected?.family==="api"?{}:{steps:Number(get("img-steps").value)||defaultSteps(selected)}),
      strata_upscale: get("img-upscale").value,
      ...(selected?.family==="api"?{strata_timeout_seconds:Number(get("img-timeout-seconds").value)||Number(selected.timeout_seconds||300)}:{}),
      ...(Number(get("img-auto-retry").value) > 0 ? {
        strata_auto_retry: Number(get("img-auto-retry").value),
        strata_retry_timeout: get("img-retry-timeout").checked
      } : {}),
      strata_image_profile: current,
      strata_reference_mode: referenceMode(),
      response_format:"url",
      strata_reference_assets: activeReferences().map(item => ({
        ...(item.assetId?{id:item.assetId}:{data_url:item.url}),name:item.name,material_prompt:item.materialPrompt||"",
        ...(materialSelection.typeOf(item)?{material_type:materialSelection.typeOf(item)}:{}),
        ...(item.materialPlaceholder?{material_placeholder:true}:{})
      })),
    };
    if (chosenLora !== "none" && selected?.family === "qwen_turbo")
      request.strata_lora_id = chosenLora;
    if (selected?.family!=="api" && get("img-seed").value !== "") request.seed = Number(get("img-seed").value);
    if (referenceMode() === "img2img") request.strata_denoise_strength = 0.65;
    return request;
  }

  async function jobCommand(body) {
    const response = await fetch("v1/mikuchin/image-jobs", {
      method:"POST", headers:headers(true), body:JSON.stringify(body), cache:"no-store"});
    const data = await response.json();
    if (!response.ok) {const err=Error(data.error?.message || `HTTP ${response.status}`);err.status=response.status;throw err;}
    return data;
  }

  function scheduleDraftSave() {
    // Show a new draft immediately, before its debounced disk write finishes.
    if (!currentDraftId && !provisionalDraftId) {
      provisionalDraftId = "pending-draft-" + Date.now();
      const now = Date.now()/1000;
      taskRecords.set(provisionalDraftId, {id:provisionalDraftId,kind:"generate",
        state:"draft",phase:"正在保存草稿…",created:now,updated:now,
        prompt_summary:formRequest().prompt.slice(0,180),
        profile_id:current,requested_size:draftSize().size});
      renderTaskRows();
    }
    if (draftTimer !== null) clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      draftTimer = null;
      void flushDraftSave().catch(() => {});
    }, 280);
  }

  async function flushDraftSave() {
    if (draftTimer !== null) {clearTimeout(draftTimer);draftTimer=null;}
    if (!draftReady || suspendDraft) return draftWrites;
    const snapshot = {...formRequest(),...(batchAssets.length?{strata_batch_reference_assets:batchAssets.slice()}:{})};
    const capturedRefs = references.slice();
    draftWrites = draftWrites.catch(() => {}).then(async () => {
      const ident = currentDraftId;
      const saved = await jobCommand(ident ?
        {action:"save_draft",id:ident,request:snapshot} : {action:"draft",request:snapshot});
      if (currentDraftId === ident) {
        currentDraftId = saved.id;
        store.set(activeDraftKey, saved.id);
      }
      if (provisionalDraftId) {
        taskRecords.delete(provisionalDraftId);
        taskRows.delete(provisionalDraftId);
        provisionalDraftId=null;
      }
      const ids = saved.request?.strata_reference_assets || [];
      for (let i=0;i<capturedRefs.length;i++) {
        if (references.includes(capturedRefs[i]) && ids[i]?.id)
          capturedRefs[i].assetId = ids[i].id;
      }
      taskRecords.set(saved.id,saved);
      renderTaskRows();
      return saved;
    });
    try {return await draftWrites;}
    catch (err) {
      get("img-hint").textContent = "草稿保存失败：" + String(err.message || err);
      toast("error","草稿未保存到桌面",String(err.message || err));
      throw err;
    }
  }

  function resetReferenceObjects() {
    for (const item of references) if (item.objectUrl) URL.revokeObjectURL(item.objectUrl);
    references = [];
    reference = null;
  }

  async function referenceFromAsset(asset) {
    const response = await fetch("v1/mikuchin/image-job-reference/" +
      encodeURIComponent(asset.id), {headers:headers(),cache:"no-store"});
    if (!response.ok) throw Error("参考图不可用：" + asset.name);
    const blob = await response.blob();
    const url = await new Promise((resolve,reject) => {
      const reader = new FileReader();
      reader.onload=()=>resolve(String(reader.result));
      reader.onerror=()=>reject(Error("参考图读取失败"));
      reader.readAsDataURL(blob);
    });
    const materialPrompt=asset.material_prompt|| (asset.prompt?(({pose:"姿势参考",costume:"服装参考",portrait:"人像参考"}[asset.type]||"素材参考")+"："+asset.prompt):"");
    return {assetId:asset.id,name:asset.name,url,objectUrl:URL.createObjectURL(blob),materialPrompt,
      materialType:materialSelection.typeOf({...asset,materialPrompt}),materialPlaceholder:asset.material_placeholder===true};
  }

  async function loadTaskForm(job, restoreFromServer=true) {
    const req = job.request || {};
    const revisionAtStart = formRevision;
    // Fetch every reference before replacing the current form. A failed asset
    // must not silently produce a partial draft that can be submitted.
    const fetched = await Promise.allSettled((req.strata_reference_assets || []).map(referenceFromAsset));
    const loaded = fetched.filter(item => item.status === "fulfilled").map(item => item.value);
    const failure = fetched.find(item => item.status === "rejected");
    if (failure) {
      for (const item of loaded) URL.revokeObjectURL(item.objectUrl);
      throw failure.reason;
    }
    if (formRevision !== revisionAtStart) {
      for (const item of loaded) URL.revokeObjectURL(item.objectUrl);
      if (restoreFromServer) throw Error("恢复任务期间表单内容发生变化，请重新点击编辑");
      return;
    }
    suspendDraft=true;
    try {
      const originalTarget=catalog.find(x=>x.id===req.strata_image_profile&&x.available);
      const target=originalTarget||catalog.find(x=>x.id===current&&x.available)||catalog.find(x=>x.available);
      if(!target)throw Error("暂无可用生图服务，请先配置服务");
      if(!originalTarget)toast("warn","原服务或模型不可用","已恢复草稿内容，请确认新服务和模型后再生成。");
      setCurrentModel(target.id);
      const match = /^(\d+)x(\d+)$/.exec(req.size || "");
      drafts[current] = {
        positive:req.positive_prompt ?? req.prompt ?? "", negative:req.negative_prompt || "",
        extra_prompt:"",
        width:match?.[1] || "1024", height:match?.[2] || "1024",
        resolution_mode:req.strata_resolution_mode||"fixed",resolution_long_edge:String(req.strata_resolution_long_edge||1024),
        standard_size:imageSizes.isStandard(req.size) ? req.size : "1024x1024",
        custom_width:match?.[1] || "1024", custom_height:match?.[2] || "1024",
        upscale:req.strata_upscale || "off",steps:String(req.steps ?? defaultSteps(model())),
        seed:req.seed == null ? "" : String(req.seed),
        auto_retry:String(req.strata_auto_retry || 0), retry_timeout:Boolean(req.strata_retry_timeout),
        timeout_seconds:String(req.strata_timeout_seconds||target.timeout_seconds||300),
      };
      chosenLora=req.strata_lora_id || "none";
      loadDraft(current);
      get("img-natural").value=usesPromptPair(target) ? (req.natural_prompt || "") : (req.extra_prompt!==undefined ? (req.natural_prompt ?? "") : (req.natural_prompt || req.prompt || req.positive_prompt || ""));
      if(req.extra_prompt?.trim()){
        const main=get(usesPromptPair(target)?"img-positive":"img-natural");
        main.value=[main.value.trim(),req.extra_prompt.trim()].filter(Boolean).join("\n\n");
      }
      store.set("image-natural",get("img-natural").value);
      resetReferenceObjects();
      references=loaded;
      batchAssets=Array.isArray(req.strata_batch_reference_assets)?req.strata_batch_reference_assets:[];renderBatch();
      reference=references[0] || null;
      refreshReferenceHint();
      store.set(draftKey,drafts);
      store.set("image-profile",current);
      store.set("image-lora",chosenLora);
      currentDraftId=job.id;
      provisionalDraftId=null;
      store.set(activeDraftKey,job.id);
      initialDraftRestored=true;
    } catch (error) {
      for (const item of loaded) URL.revokeObjectURL(item.objectUrl);
      throw error;
    } finally {suspendDraft=false;}
    if (restoreFromServer) {
      get("img-form").scrollIntoView({behavior:"smooth",block:"start"});
      get(usesPromptPair(model()) ? "img-positive" : "img-natural").focus();
    }
  }

  async function tryRestoreDraft() {
    if (initialDraftRestored || !draftReady || !restoredImageJobs || !taskRecords.size) return;
    initialDraftRestored=true;
    const savedId=store.get(activeDraftKey, "");
    const draftsOnly=[...taskRecords.values()].filter(t => t.kind==="generate" && t.state==="draft");
    draftsOnly.sort((a,b)=>(b.updated||0)-(a.updated||0));
    const latest=draftsOnly.find(t=>t.id===savedId) || draftsOnly[0];
    if (!latest) return;
    try {await loadTaskForm(latest,false);}
    catch (error) {get("img-hint").textContent = "恢复草稿失败："+String(error.message||error);}
  }

  function part(tag, cls, value = "") {
    const node = document.createElement(tag);
    node.className = cls;
    node.textContent = value;
    return node;
  }
  function rowFor(job) {
    if (taskRows.has(job.id)) return taskRows.get(job.id);
    const row = part("article", "img-job-item");
    row.dataset.jobId = job.id;
    const info = part("div", "img-job-info");
    const top = part("div", "img-job-top");
    top.append(part("span", "img-job-state"), part("span", "img-job-meta"),
      part("span", "img-job-timer"));
    const errorDetails = part("details", "img-job-error-details");
    errorDetails.hidden = true;
    const errorSummary = part("summary", "img-job-error-toggle", "查看错误详情");
    errorDetails.append(errorSummary, part("div", "img-job-error-text"));
    info.append(top, part("div", "img-job-prompt"), part("div", "img-job-phase"),
      errorDetails, part("div", "img-job-reference-actions"), part("div", "img-job-ops"));
    row.append(info, part("div", "img-job-output", "尚无图片"));
    taskRows.set(job.id, row);
    return row;
  }
  function inspectNsfw(imageId) {
    if (taskNsfw.has(imageId) || taskNsfwPending.has(imageId)) return;
    taskNsfwPending.add(imageId);
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),12000);
    fetch("v1/mikuchin/gallery/item?id=" + encodeURIComponent(imageId),
      {headers: headers(), cache:"no-store",signal:controller.signal}).then(async response => {
      if (!response.ok) throw Error("gallery metadata unavailable");
      const item = await response.json();
      taskNsfw.set(imageId, Boolean(item.nsfw));
      if (!get("img-job-viewer").hidden && openedTaskImage === imageId) {
        const hide = Boolean(item.nsfw) && !get("gallery-show-nsfw").checked && !openedTaskRevealed;
        get("img-job-viewer-image").classList.toggle("img-job-nsfw", hide);
        get("img-job-viewer-spoiler").hidden = !hide;
      }
      renderTaskRows();
    }).catch(() => { /* Unknown NSFW status: cover until metadata is available. */ })
      .finally(() => {clearTimeout(timer);taskNsfwPending.delete(imageId);});
  }
  const imageViewer=get("img-job-viewer");
  const viewerImage=get("img-job-viewer-image");
  let referenceViewer=null,viewerSequence=0,viewerReturnFocus=null;
  function openSharedViewer(label){
    if(!imageViewer.open){
      viewerReturnFocus=document.activeElement;
      imageViewer.hidden=false;imageViewer.showModal();
    }
    imageViewer.setAttribute("aria-label",label);
    get("img-job-viewer-close").focus({preventScroll:true});
  }
  function referencePath(asset){
    if(/^[a-f0-9]{32}$/.test(asset?.libraryId||""))return "v1/mikuchin/reference-library/image/"+asset.libraryId;
    return /^[a-f0-9]{64}$/.test(asset?.id||"")?"v1/mikuchin/image-job-reference/"+asset.id:null;
  }
  function showReferenceImages(assets,index=0){
    if(!Array.isArray(assets)||!assets.length)return;
    if(imageViewer.open)closeTaskImage();
    referenceViewer={assets:assets.slice(),index:Math.max(0,Math.min(assets.length-1,index))};
    openedTaskImage="";openedTaskRevealed=false;
    get("img-job-viewer-spoiler").hidden=true;
    viewerImage.classList.remove("img-job-nsfw");
    openSharedViewer("查看参考图");
    renderReferenceImage();
  }
  function renderReferenceImage(){
    if(!referenceViewer)return;
    const {assets,index}=referenceViewer,asset=assets[index],seq=++viewerSequence;
    const status=get("img-job-viewer-status"),caption=get("img-job-viewer-caption");
    window.MikuchinSecureImages.release(viewerImage);viewerImage.removeAttribute("src");
    viewerImage.alt=asset.name||"参考图";
    caption.hidden=false;caption.textContent=(index+1)+" / "+assets.length+" · "+viewerImage.alt;
    const prev=get("img-job-viewer-prev"),next=get("img-job-viewer-next");
    prev.hidden=next.hidden=assets.length<2;prev.disabled=index===0;next.disabled=index===assets.length-1;
    status.hidden=false;status.textContent="正在加载参考图…";
    const current=()=>seq===viewerSequence&&referenceViewer&&imageViewer.open;
    if(typeof asset.objectUrl==="string"&&(asset.objectUrl.startsWith("blob:")||/^data:image\/(?:png|jpeg|webp);base64,/i.test(asset.objectUrl))){
      viewerImage.src=asset.objectUrl;status.hidden=true;return;
    }
    const path=referencePath(asset);
    if(!path){status.textContent="参考图不可用";return;}
    void window.MikuchinSecureImages.load(viewerImage,path).then(ok=>{
      if(current()&&ok)status.hidden=true;
    }).catch(()=>{if(current())status.textContent="参考图加载失败，可能已删除或连接异常";});
  }
  function shiftReference(delta){
    if(!referenceViewer)return;
    const next=referenceViewer.index+delta;
    if(next<0||next>=referenceViewer.assets.length)return;
    referenceViewer.index=next;renderReferenceImage();
  }
  get("img-job-viewer-prev").onclick=()=>shiftReference(-1);
  get("img-job-viewer-next").onclick=()=>shiftReference(1);
  function showTaskImage(imageId) {
    if (!validImageId(imageId)) return;
    if([...taskRecords.values()].some(job=>job.missing_image_ids?.includes(imageId))){toast("info","图片已删除");return;}
    if(imageViewer.open)closeTaskImage();
    referenceViewer=null;
    openedTaskImage = imageId;
    openedTaskRevealed = false;
    const img = get("img-job-viewer-image");
    void window.MikuchinSecureImages.load(img,"v1/images/files/" + imageId + ".png")
      .catch(() => {
        if(openedTaskImage!==imageId)return;
        closeTaskImage();
        void refreshImageJobs();
        toast("error","图片无法查看","图片可能已删除，或服务暂时不可用",5000);
      });
    const unmasked = taskNsfw.has(imageId) &&
      (!taskNsfw.get(imageId) || get("gallery-show-nsfw").checked);
    img.classList.toggle("img-job-nsfw", !unmasked);
    get("img-job-viewer-spoiler").hidden = unmasked;
    openSharedViewer("查看生成图片");
    inspectNsfw(imageId);
  }
  function resetSharedViewer(){
    viewerSequence++;
    referenceViewer=null;
    window.MikuchinSecureImages.release(viewerImage);viewerImage.removeAttribute("src");
    viewerImage.classList.remove("img-job-nsfw");
    for(const id of ["img-job-viewer-caption","img-job-viewer-prev","img-job-viewer-next","img-job-viewer-status","img-job-viewer-spoiler"])get(id).hidden=true;
    imageViewer.hidden=true;openedTaskImage="";openedTaskRevealed=false;
    const focus=viewerReturnFocus;viewerReturnFocus=null;
    if(focus?.isConnected)focus.focus({preventScroll:true});
  }
  function closeTaskImage(){
    if(imageViewer.open)imageViewer.close();
    resetSharedViewer();
  }
  imageViewer.addEventListener("close",()=>{if(!imageViewer.open&&!imageViewer.hidden)resetSharedViewer();});
  imageViewer.addEventListener("cancel",event=>{event.preventDefault();closeTaskImage();});
  get("img-job-viewer-close").addEventListener("click", closeTaskImage);
  imageViewer.addEventListener("click", event => {
    if (event.target===imageViewer) closeTaskImage();
  });
  get("img-job-viewer-reveal").addEventListener("click", () => {
    openedTaskRevealed = true;
    get("img-job-viewer-spoiler").hidden = true;
    viewerImage.classList.remove("img-job-nsfw");
  });
  imageViewer.addEventListener("keydown",event=>{
    if(event.key==="Escape"){event.preventDefault();event.stopPropagation();closeTaskImage();}
    else if(referenceViewer&&["ArrowLeft","ArrowRight"].includes(event.key)){
      event.preventDefault();event.stopPropagation();shiftReference(event.key==="ArrowLeft"?-1:1);
    }
  });

  function taskAction(label, handler) {
    const button = part("button", "img-job-action", label);
    button.type = "button";
    button.addEventListener("click", handler);
    return button;
  }

  function applyTaskReplacement(created){
    // Discard a poll that may have captured the pre-replacement list.
    const request=jobListRequest;jobListRequest=null;jobListLoading=false;request?.abort();
    if(created.deleted_original_id){
      const id=created.deleted_original_id;
      taskRecords.delete(id);
      window.MikuchinSecureImages.clearWithin(taskRows.get(id));
      taskRows.delete(id);
    }
    taskRecords.set(created.id,created);
    renderTaskRows();
  }

  async function editTask(job) {
    // Draft keeps its ID and moves to top; all other statuses create a new draft.
    try {
      if (draftTimer !== null) await flushDraftSave();
      else await draftWrites;
      const copy = await jobCommand(job.state === "draft" ?
        {action:"draft",id:job.id} : {action:"draft",copy_id:job.id});
      applyTaskReplacement(copy);
      await loadTaskForm(copy);
      if(copy.deleted_original_id)toast("success","已创建新草稿","原失败任务已从列表移除。");
      void refreshImageJobs();
      if (copy.legacy_incomplete)
        toast("warn","历史任务参数不完整","此旧任务没有完整参数与参考图，仅复制了可恢复的信息。",7500);
      return true;
    } catch (error) {toast("error","编辑任务失败",String(error.message||error),7500);return false;}
  }

  async function retryTask(job) {
    // A new running task; only a failed source is removed after server success.
    try {
      const created = await jobCommand({action:"retry",id:job.id});
      applyTaskReplacement(created);
      toast("success","新任务已提交",created.deleted_original_id ?
        "原失败任务已从列表移除。" : "原成功任务保持不变。",4200);
      void refreshImageJobs();
    } catch (error) {toast("error","重试未提交",String(error.message||error),8500);}
  }

  function taskErrorText(value) {
    return String(value || "");
  }

  async function copyTaskError(message) {
    message = taskErrorText(message);
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(message);
      else {
        const input = document.createElement("textarea");
        input.value = message;
        input.style.position = "fixed";
        input.style.opacity = "0";
        document.body.append(input);
        input.select();
        const copied = document.execCommand("copy");
        input.remove();
        if (!copied) throw Error("copy unavailable");
      }
      toast("success", "已复制错误信息");
    } catch { toast("warn", "复制失败", "请长按任务错误文字手动复制。"); }
  }

  async function changeTaskRecords(action, id = null) {
    const payload = action === "delete" ? {action,id} : {action};
    const res = await fetch("v1/mikuchin/image-jobs", {
      method:"POST",headers:headers(true),body:JSON.stringify(payload)});
    const data = await res.json();
    if (!res.ok) throw Error(data.error?.message || `HTTP ${res.status}`);
    if (action === "delete" && id) {
      taskRecords.delete(id);
      taskRows.delete(id);
    } else if (action === "clear_completed") {
      for (const [jobId, job] of taskRecords) {
        if (job.kind === "generate" && ["success","failed"].includes(job.state)) {
          taskRecords.delete(jobId);
          taskRows.delete(jobId);
        }
      }
    }
    renderTaskRows();
    await refreshImageJobs();
    return data.deleted || 0;
  }

  const logDialog = get("img-job-log");
  let logRequest;
  async function renderTaskLog(id) {
    logRequest?.abort();
    const request = new AbortController();
    logRequest = request;
    const body = logDialog.querySelector("pre");
    try {
      const res = await fetch("v1/mikuchin/image-jobs?id=" + encodeURIComponent(id),
        {headers:headers(), cache:"no-store", signal:request.signal});
      if (!res.ok) throw Error("HTTP " + res.status);
      const job = await res.json();
      if (request.signal.aborted) return;
      if (job.state === "unknown") throw Error("记录不存在");
      const lines = (job.events || []).map(event =>
        new Date(event.at * 1000).toLocaleTimeString(language(), {hour12:false}) + "  " + event.message);
      if (job.error) lines.push(taskErrorText(job.error));
      for (const warning of [job.result?.gallery_warning, job.result?.upscale_warning])
        if (warning) lines.push(warning);
      body.textContent = lines.join("\n") || job.phase || "尚无日志";
      logDialog.dataset.updated = String(job.updated);
    } catch (error) {
      if (!request.signal.aborted) body.textContent = "读取任务日志失败：" + error.message;
    } finally {
      if (logRequest === request) logRequest = null;
    }
  }
  function openTaskLog(id) {
    logDialog.dataset.jobId = id;
    delete logDialog.dataset.updated;
    logDialog.querySelector("p").textContent = id;
    logDialog.querySelector("pre").textContent = "正在读取日志…";
    logDialog.showModal();
    void renderTaskLog(id);
  }
  logDialog.addEventListener("close", () => logRequest?.abort());

  function updateTaskActions(row, job) {
    const actions = row.querySelector(".img-job-ops");
    const actionState=job.state+":"+Number(!!job.stop_pending);
    if (actions.dataset.state === actionState) return;
    actions.dataset.state = actionState;
    actions.replaceChildren();
    // Edit is always shown. Draft edits touch the same task; other edits copy.
    actions.append(taskAction("编辑", () => void editTask(job)));
    if (["success", "failed"].includes(job.state)) {
      const retry=taskAction("重试",async()=>{retry.disabled=true;try{await retryTask(job);}finally{retry.disabled=!!job.stop_pending;}});
      retry.disabled=!!job.stop_pending;
      actions.append(retry);
    }
    if (job.state === "failed" && job.error)
      actions.append(taskAction("复制错误", () => void copyTaskError(job.error)));
    if (!job.id.startsWith("pending-"))
      actions.append(taskAction("日志", () => openTaskLog(job.id)));
    if (activeJob(job)) {
      if(job.state==="running"&&!job.id.startsWith("pending-")){
        const stop=taskAction("−",async()=>{
          if(!confirm("停止此任务及后续自动重试？已发送的 API 请求可能仍会生成或计费。"))return;
          stop.disabled=true;
          try {
            const updated=await jobCommand({action:"stop",id:job.id});
            taskRecords.set(updated.id,updated);renderTaskRows();
            toast("success","已提交停止任务");
            void refreshImageJobs();
          } catch(error){stop.disabled=false;toast("error","停止失败",String(error.message||error));}
        });
        stop.className="img-job-action img-job-stop";stop.title="停止任务";stop.setAttribute("aria-label","停止任务");
        actions.append(stop);
      }
      return;
    }
    actions.append(taskAction("删除记录", async () => {
      if (!confirm("从任务列表隐藏这条记录？只要生成图片仍存在，画廊中的生图信息就会保留。")) return;
      try {
        await changeTaskRecords("delete", job.id);
        if (currentDraftId === job.id) { currentDraftId=null;store.set(activeDraftKey,""); }
        toast("success", "任务已从列表移除");
      } catch (error) {toast("error", "删除任务失败", String(error.message || error));}
    }));
  }

  let taskFilter="all", taskPage=1;
  let allRetryIds=[], bulkJobBusy=false;
  function syncBulkJobButtons(){
    get("img-job-pause-all").disabled=bulkJobBusy||![...taskRecords.values()].some(j=>j.kind==="generate"&&activeJob(j));
    get("img-job-retry-failed").disabled=bulkJobBusy||!allRetryIds.length;
  }
  async function bulkJobAction(action){
    if(bulkJobBusy)return;
    const pause=action==="pause_all";
    if(!pause&&!allRetryIds.length)return;
    if(!confirm(pause?
      tr("暂停所有尚未执行的图像任务？已开始的请求继续完成。","Pause all queued image tasks? Started requests will finish.","未実行の画像タスクを一時停止しますか？開始済みのリクエストは完了します。"):
      tr("重试全部失败及暂停的图像任务？这可能产生 API 费用。","Retry all failed and paused image tasks? API charges may apply.","失敗・一時停止した画像タスクを再試行しますか？API 料金が発生する場合があります。")))return;
    const ids=allRetryIds.slice();
    bulkJobBusy=true;syncBulkJobButtons();
    try{
      const data=await jobCommand(pause?{action}:{action,ids});
      const old=jobListRequest;jobListRequest=null;jobListLoading=false;old?.abort();
      await refreshImageJobs();
      if(pause){
        toast("success",tr("已暂停排队任务","Queued tasks paused","待機中のタスクを一時停止"),
          tr("暂停 "+data.paused+" 项，"+data.active+" 项已开始的任务继续执行。",data.paused+" paused; "+data.active+" already started.",data.paused+" 件を停止、"+data.active+" 件は続行。"));
      }else{
        const rest=data.remaining+data.invalid+data.finishing;
        toast(rest?"warn":"success",tr("批量重试","Retry failed tasks","失敗タスクを再試行"),
          tr("已提交 "+data.retried+" 项；队列满 "+data.remaining+" 项，参数异常 "+data.invalid+" 项，尚未停止 "+data.finishing+" 项。",
             "Submitted "+data.retried+"; queue full "+data.remaining+"; invalid "+data.invalid+"; still stopping "+data.finishing+".",
             data.retried+" 件送信；満杯 "+data.remaining+"、無効 "+data.invalid+"、停止待ち "+data.finishing+"。"),8500);
      }
    }catch(error){toast("error",tr("批量操作失败","Batch action failed","一括操作に失敗"),String(error.message||error));}
    finally{bulkJobBusy=false;syncBulkJobButtons();}
  }
  const taskPageSize=50;
  function renderTaskPages(count) {
    const bar=get("img-job-pages"), last=Math.max(1,Math.ceil(count/taskPageSize));
    taskPage=Math.min(taskPage,last);
    bar.hidden=last===1;
    bar.replaceChildren();
    if(last===1) return;
    const add=(label,page,disabled=false,current=false)=>{
      const button=part("button","img-job-page-button",String(label));
      button.type="button";button.disabled=disabled;
      if(current) button.setAttribute("aria-current","page");
      button.addEventListener("click",()=>{taskPage=page;renderTaskRows();get("img-job-heading").scrollIntoView({block:"start",behavior:"instant"});});
      bar.append(button);
    };
    add("‹",taskPage-1,taskPage===1);
    let prev=0;
    for(const page of [...new Set([1,taskPage-2,taskPage-1,taskPage,taskPage+1,taskPage+2,last])].filter(p=>p>=1&&p<=last).sort((a,b)=>a-b)){
      if(page-prev>1)bar.append(part("span","muted","…"));
      add(page,page,false,page===taskPage);prev=page;
    }
    add("›",taskPage+1,taskPage===last);
  }

  function renderTaskRows() {
    const container = get("img-job-list");
    const allEntries = [...taskRecords.values()]
      .filter(job => job.kind === "generate")
      .sort((a,b) => (b.updated || 0) - (a.updated || 0));
    // No queued/working job may vanish merely because newer requests completed.
    const entries = allEntries;
    const activeCount = entries.filter(activeJob).length;
    syncBulkJobButtons();
    get("img-job-count").textContent = `${entries.length}/1000 条 · ${activeCount} 项进行中`;
    const filtered=entries.filter(job=>taskFilter==="all" || (taskFilter==="running"?activeJob(job):job.state===taskFilter));
    renderTaskPages(filtered.length);
    const visible=filtered.slice((taskPage-1)*taskPageSize,taskPage*taskPageSize);
    if (!visible.length) {
      container.replaceChildren(part("p", "muted small",
        entries.length ? "当前分类没有图像任务" : "暂无任务，点击上方「生成」开始"));
      return;
    }
    const rows = [];
    const stateLabel = {draft:"草稿",running:"进行中",success:"成功",
      failed:"失败",submitting:"进行中"};
    for (const job of visible) {
      const row = rowFor(job);
      row.dataset.state = job.state;
      const [state, meta, timer] = row.querySelector(".img-job-top").children;
      state.textContent = job.phase==="已暂停" ? tr("已暂停","Paused","一時停止") : job.phase==="已停止" ? "已停止" : stateLabel[job.state] || job.state;
      const created = job.created ? new Date(job.created*1000).toLocaleString(language(),
        {month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"}) : "";
      meta.textContent = [created, job.result?.model ||
        catalog.find(m => m.id === job.profile_id)?.name || job.profile_id || "生图任务",
      job.result?.size || job.requested_size,
      job.request?.strata_auto_retry ? `重试 ${job.result?.retry_count || 0}/${job.request.strata_auto_retry}` : ""].filter(Boolean).join(" · ");
      timer.hidden = job.state === "draft" || job.state === "submitting";
      const executing = Number.isFinite(job.started_at) && job.phase !== "排队等待执行";
      timer.classList.toggle("img-job-timer-legacy", !executing);
      timer.textContent = executing ?
        (activeJob(job) ? "已运行 " : "耗时 ") + taskElapsed(job) :
        activeJob(job) ? "排队中" : "未记录执行耗时";
      const prompt = row.querySelector(".img-job-prompt");
      prompt.textContent = job.prompt_summary || "历史图像任务";
      const phase = row.querySelector(".img-job-phase");
      const step = Number.isInteger(job.step) && job.steps ?
        ` · ${job.step}/${job.steps} 步` : "";
      const errorDetails = row.querySelector(".img-job-error-details");
      const failed = job.state === "failed";
      phase.hidden = failed;
      errorDetails.hidden = !failed;
      if (failed) {
        const detail = taskErrorText(job.error || "任务失败");
        const code = detail.match(/HTTP\s+\d{3}/i)?.[0];
        const label = job.phase==="已停止"?"已停止":window.MikuchinNativeToolClient.errorLabel(detail,job.error_category);
        errorDetails.querySelector("summary").textContent = `${label}${code ? " · " + code : ""} · 错误详情`;
        const body = errorDetails.querySelector(".img-job-error-text");
        if (body.textContent !== detail) body.textContent = detail;
        phase.textContent = "";
        phase.removeAttribute("title");
      } else {
        errorDetails.open = false;
        const message = [job.phase || "等待桌面端处理", step,
          job.result?.upscale_error ? " · 超分提示：" + job.result.upscale_error : ""].join("");
        phase.textContent = message;
        phase.title = message;
      }
      const refActions=row.querySelector(".img-job-reference-actions");
      const refs=job.request?.strata_reference_assets||[];
      const refKey=JSON.stringify(refs.map(ref=>[ref.id,ref.name]));
      if(refActions.dataset.refs!==refKey){
        refActions.dataset.refs=refKey;
        refActions.replaceChildren();
        if(refs.length)refActions.append(taskAction("参考图（"+refs.length+"）",()=>showReferenceImages(refs)));
      }
      refActions.hidden=!refs.length;
      updateTaskActions(row, job);
      const output = row.querySelector(".img-job-output");
      const ids = (job.available_image_ids ?? job.result?.image_ids ?? []).filter(validImageId);
      const missing = (job.missing_image_ids || []).length > 0;
      const imageId = ids[0];
      if (imageId && output.dataset.imageId !== imageId) {
        output.dataset.imageId = imageId;
        const button = part("button", "", "");
        button.type = "button";
        button.setAttribute("aria-label", "查看当前任务生成图片");
        const thumbnail = document.createElement("img");
        window.MikuchinSecureImages.observe(thumbnail,"v1/mikuchin/gallery/thumb/" + imageId,
          ()=>inspectNsfw(imageId));
        thumbnail.className = "img-job-nsfw";
        thumbnail.alt = "生成图片缩略图";
        thumbnail.loading = "lazy";
        button.append(thumbnail);
        button.onclick = () => showTaskImage(imageId);
        window.MikuchinSecureImages.clearWithin(output);
        output.replaceChildren(button);
        if (ids.length > 1) output.append(part("span", "img-job-output-count", "+"+(ids.length-1)));
      } else if (!imageId && output.dataset.imageId) {
        delete output.dataset.imageId;
        window.MikuchinSecureImages.clearWithin(output);
        output.textContent = missing ? "图片已删除" : "尚无图片";
      } else if (!imageId) {
        output.textContent = missing ? "图片已删除" : job.state === "draft" ? "草稿" : activeJob(job) ? "生成中…" : "无产图";
      }
      if (imageId) {
        // Fail closed until metadata arrives; never expose an NSFW thumbnail
        // because a job completed before the gallery metadata was fetched.
        const isSafe = taskNsfw.has(imageId) &&
          (!taskNsfw.get(imageId) || get("gallery-show-nsfw").checked);
        output.querySelector("img")?.classList.toggle("img-job-nsfw", !isSafe);
      }
      rows.push(row);
    }
    // Preserve the exact row nodes during polling: reattaching image nodes
    // on every tick can restart downloads or interrupt a thumbnail tap.
    if (container.children.length !== rows.length ||
        rows.some((row,index) => container.children[index] !== row)) {
      // Preserve viewport and nested scroll offsets when a retried row moves.
      const offsets = [];
      for (let el = container; el; el = el.parentElement)
        offsets.push([el, el.scrollLeft, el.scrollTop]);
      const x = window.scrollX, y = window.scrollY;
      container.replaceChildren(...rows);
      for (const [el,left,top] of offsets) { el.scrollLeft = left; el.scrollTop = top; }
      window.scrollTo({left:x,top:y,behavior:"instant"});
    }
  }

  async function refreshImageJobs() {
    if (jobListLoading) return;
    jobListLoading = true;
    const request=new AbortController();jobListRequest=request;
    const timer=setTimeout(()=>request.abort(),15000);
    try {
      const res = await fetch("v1/mikuchin/image-jobs?kind=generate&limit=1000", {headers:headers(),cache:"no-store",signal:request.signal});
      if (!res.ok) throw Error("HTTP " + res.status);
      const data = await res.json();
      if(request.signal.aborted || jobListRequest!==request)return;
      allRetryIds=Array.isArray(data.retry_ids)?data.retry_ids:[];
      const serverIds = new Set();
      for (const job of data.jobs || []) {
        if (job.kind !== "generate") continue;
        serverIds.add(job.id);
        taskRecords.set(job.id, job);
      }
      for (const id of taskRecords.keys()) {
        if (!id.startsWith("pending-") && !serverIds.has(id)) {
          taskRecords.delete(id);
          window.MikuchinSecureImages.clearWithin(taskRows.get(id));
          taskRows.delete(id);
        }
      }
      renderTaskRows();
      if (logDialog.open && !logRequest) {
        const id = logDialog.dataset.jobId;
        if (String(taskRecords.get(id)?.updated) !== logDialog.dataset.updated)
          void renderTaskLog(id);
      }
      tickTaskTimers();
      void tryRestoreDraft();
    } catch (_error) {
      if (jobListRequest===request && !taskRecords.size) get("img-job-list").textContent =
        "无法读取任务列表；服务恢复后会自动重试";
    } finally {clearTimeout(timer);if(jobListRequest===request){jobListRequest=null;jobListLoading=false;}}
  }
  get("img-job-pause-all").addEventListener("click",()=>void bulkJobAction("pause_all"));
  get("img-job-retry-failed").addEventListener("click",()=>void bulkJobAction("retry_failed"));
  get("img-job-refresh").addEventListener("click", () => void refreshImageJobs());
  get("img-job-tabs").addEventListener("click", event=>{
    const button=event.target.closest("[data-filter]");if(!button)return;
    taskFilter=button.dataset.filter;taskPage=1;
    for(const tab of get("img-job-tabs").querySelectorAll("[data-filter]"))tab.setAttribute("aria-pressed",String(tab===button));
    renderTaskRows();
  });
  get("img-job-clear").addEventListener("click", async () => {
    const ended = [...taskRecords.values()].filter(j => j.kind === "generate" &&
      ["success","failed"].includes(j.state));
    if (!ended.length) {toast("info", "没有已结束的任务记录");return;}
    if (!confirm("隐藏所有已结束的生图任务？仍有图片的任务参数和参考图继续保留，画廊不受影响。")) return;
    const button = get("img-job-clear");
    button.disabled = true;
    try {
      const count = await changeTaskRecords("clear_completed");
      toast("success", "记录已清理", `清理了 ${count} 条记录，图片仍在画廊中。`);
    } catch (error) {toast("error", "清理任务失败", String(error.message || error));}
    finally {button.disabled = false;}
  });
  setInterval(() => {
    if (!get("view-images").hidden) void refreshImageJobs();
  }, 1800);
  // Foreground display clock: never couple elapsed time to API status polling.
  setInterval(tickTaskTimers, 1000);

  get("img-form").onsubmit = async ev => {
    ev.preventDefault();
    if (working || importingReferences) return;
    if(!pendingBatchId){
    if (!model()?.available || get("img-model").value !== current) {
      toast("warn", "生图模型未就绪", "请选择一个可用的生图服务后再提交。");
      return;
    }
    const timeout=Number(get("img-timeout-seconds").value);
    if(model()?.family==="api"&&(!Number.isInteger(timeout)||timeout<30||timeout>1200)){
      toast("warn","超时设置错误","请输入 30–1200 秒。");return;
    }
    if(!currentSize()){toast("warn","分辨率未就绪","请上传首图或选择有效的尺寸。");return;}
    if(batchWarning()){toast("warn",batchWarning());return;}
    const prompt = formRequest().prompt;
    if (!prompt) {
      toast("warn", "没有生图描述", "请先填写 Positive Prompt 或自然语言描述。");
      return;
    }

    const steps = Number(get("img-steps").value);
    if (model()?.family!=="api" && (!Number.isInteger(steps) || steps < 1 || steps > 100)) {
      toast("warn", "步数错误", "步数必须在 1～100 之间。");
      return;
    }
    }
    working = true;
    updateSubmitControls();
    get("img-task-error").hidden = true;
    get("img-hint").textContent = "正在保存完整参数与参考图…";
    try {
      // Convert the current form into its server-owned draft snapshot first.
      // Activation preserves the very same ID, preventing an extra record.
      if(pendingBatchId){
        // On an ambiguous network failure, recover the same receipt instead of
        // saving a new draft or creating another paid batch.
        const receipt=await jobCommand({action:"activate_batch",id:pendingBatchId});
        pendingBatchId=null;
        get("img-hint").textContent=tr("已提交 "+receipt.count+" 个任务","Submitted "+receipt.count+" tasks",receipt.count+" 件のタスクを送信");
      }else{
        await flushDraftSave();
        if (!currentDraftId) throw Error("草稿尚未保存到桌面");
        if(batchAssets.length){
          pendingBatchId=currentDraftId;
          const receipt=await jobCommand({action:"activate_batch",id:pendingBatchId});
          pendingBatchId=null;
          get("img-hint").textContent=tr("已提交 "+receipt.count+" 个任务","Submitted "+receipt.count+" tasks",receipt.count+" 件のタスクを送信");
        }else{
          const created=await jobCommand({action:"activate",id:currentDraftId});
          taskRecords.set(created.id,created);
        }
      }
      currentDraftId=null;
      store.set(activeDraftKey,"");
      renderTaskRows();
      if(!batchAssets.length)get("img-hint").textContent = "任务已提交到桌面后台；关闭浏览器不影响执行";
      void refreshImageJobs();
    } catch(error) {
      // A 4xx is a definite rejection; allow correcting and resaving the draft.
      if(error.status>=400&&error.status<500)pendingBatchId=null;
      const message=String(error.message || error);
      get("img-hint").textContent = pendingBatchId?
        tr("提交结果未知；点击核对批次将确认原批次，不会创建重复任务","Submission uncertain; Check batch confirms the original batch without duplication","送信結果が不明です。バッチを確認して重複を防ぎます。"):
        "任务提交失败，草稿仍保留";
      get("img-task-error").textContent = message;
      get("img-task-error").hidden = false;
      toast("error", "提交失败", message, 8500);
    } finally {
      working = false;
      updateSubmitControls();
      refreshReferenceHint();
    }
  };
  window.MikuchinImageStudio = {refresh, parseJSON,showReferenceImages,
    randomBatchDefaults(){const r=formRequest(); const {strata_reference_assets,...request}=r;request.prompt=[r.positive_prompt.trim()||r.natural_prompt.trim(),r.extra_prompt.trim()].filter(Boolean).join('\n\n');return {request,models:catalog.map(x=>({...x}))};},
    refreshJobs:refreshImageJobs,
    referenceSlots(){
      const mode=referenceMode();
      return Math.max(0,(mode==="multi"?8:["single","img2img","qwen_edit"].includes(mode)?1:0)-references.length);
    },
    canSelectLibraryReferences(items){
      if(!Array.isArray(items))return false;
      if(!items.length)return true;
      const mode=referenceMode(),limit=mode==="multi"?8:["single","img2img","qwen_edit"].includes(mode)?1:0;
      return materialSelection.merge(references,items).length<=limit;
    },
    async selectLibraryReferences(items){
      if(!Array.isArray(items)||!items.length||working||importingReferences||!this.canSelectLibraryReferences(items))
        throw Error("当前模型的参考图数量不足，请调整模型或移除已有参考图。");
      const ids=items.map(item=>item.id);
      importingReferences=true;
      updateSubmitControls();
      const selectedModel=current;
      const selectedRevision=formRevision;
      let loaded=[];
      try {
        const response=await fetch("v1/mikuchin/reference-library/select",{method:"POST",headers:headers(true),body:JSON.stringify({ids})});
        const data=await response.json();
        if(!response.ok || data.assets?.length!==ids.length)throw Error(data.error?.message || "素材导入失败");
        const results=await Promise.allSettled(data.assets.map(referenceFromAsset));
        loaded=results.filter(x=>x.status==="fulfilled").map(x=>x.value);
        if(loaded.length!==ids.length || current!==selectedModel || formRevision!==selectedRevision || !this.canSelectLibraryReferences(loaded))throw Error("草稿已改变或参考图读取失败，请重新选择。");
        const next=materialSelection.merge(references,loaded);
        const total=next.map(x=>x.materialPrompt||"").filter(Boolean).join("\n");
        if(total.length>3000)throw Error("素材提示词总长度超出限制，请减少素材。");
        for(const old of references)if(!next.includes(old)&&old.objectUrl)URL.revokeObjectURL(old.objectUrl);
        for(const item of loaded)if(!next.includes(item)&&item.objectUrl)URL.revokeObjectURL(item.objectUrl);
        references=next;
        loaded=[];
        reference=references[0]||null;
        refreshReferenceHint();
        saveDraft();
      } finally {
        for(const item of loaded)URL.revokeObjectURL(item.objectUrl);
        importingReferences=false;
        syncDimensions();
      }
    },
    deactivate(){
      const request=jobListRequest;jobListRequest=null;jobListLoading=false;request?.abort();
      modelListRequest?.abort();modelListRequest=null;
      if(logDialog.open)logDialog.close();
      if(!get("img-job-viewer").hidden)closeTaskImage();
    },
    async editFromGallery(job){
      initialDraftRestored=true;
      if(!catalog.length)await refresh();
      return await editTask(job);
    },
    retryFromGallery:retryTask
  };
  renderBatch();
  if (location.hash === "#images") void refresh();
})();
