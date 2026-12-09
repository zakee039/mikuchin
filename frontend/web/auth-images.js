// Private image fetcher for the native Gateway. Never put Bearer keys in URLs,
// query strings, <img src>, redirects or persistent browser caches. Image bytes may
// be stored in the opt-in identity-scoped IndexedDB cache.
"use strict";
(() => {
  const allowed = /^(?:v1\/images\/files\/[a-f0-9]{32}\.png|v1\/mikuchin\/gallery\/thumb\/[a-f0-9]{32}|v1\/mikuchin\/image-job-reference\/(?:thumb\/)?[a-f0-9]{64}|v1\/mikuchin\/reference-library\/(?:thumb|image)\/[a-f0-9]{32}|v1\/mikuchin\/video-jobs\/(?:reference|last-frame|ref-[1-9])\/[a-f0-9]{32})$/;
  const active = new WeakMap();
  const attached = new Set();
  const cache = new Map();
  const pending = new Map();
  const observed = new Map();
  let thumbnailInflight=0;
  function drainThumbnails(){
    for(const [img,record] of observed){
      if(thumbnailInflight>=3)break;
      if(!record.visible || record.loading || record.ready || !img.isConnected || img.closest("[hidden]"))continue;
      record.loading=true;
      thumbnailInflight++;
      load(img,record.resource).then(ok=>{
        if(ok && observed.get(img)===record){
          record.ready=true;
          record.onVisible?.();
        }
      }).catch(()=>{img.alt="缩略图加载失败";}).finally(()=>{
        record.loading=false;
        thumbnailInflight--;
        // Do not immediately retry a failed request in a loop.
        if(!record.ready)record.visible=false;
        drainThumbnails();
      });
    }
  }
  const observer = typeof IntersectionObserver==="function" ? new IntersectionObserver(entries=>{
    for(const entry of entries){
      const record=observed.get(entry.target);
      if(record)record.visible=entry.isIntersecting;
    }
    drainThumbnails();
  },{rootMargin:"120px"}) : null;
  const pools={thumb:{bytes:0,cap:128*1024*1024,count:5000},full:{bytes:0,cap:256*1024*1024,count:50}};
  const poolFor=path=>path.includes("/thumb/")?"thumb":"full";
  let authorization = null, epoch = 0;


  function requirePath(path) {
    if (typeof path !== "string" || !allowed.test(path))
      throw Error("Private image path is invalid");
    return path;
  }
  function clearCache(releaseVisible = false) {
    epoch++;
    cache.clear();pending.clear();for(const pool of Object.values(pools))pool.bytes=0;
    if (releaseVisible) {
      for(const img of [...observed.keys()]) unobserve(img);
      for (const img of [...attached]) release(img);
    }
  }
  function authorizedHeaders() {
    const result = headers();
    const next = result.Authorization || result.authorization || "";
    if (authorization !== null && next !== authorization) clearCache(true);
    authorization = next;
    return result;
  }
  async function getBlob(path) {
    requirePath(path);
    const auth = authorizedHeaders();
    const requestEpoch=epoch;
    if (cache.has(path)) {
      const entry = cache.get(path);
      cache.delete(path);cache.set(path,entry);
      return entry.blob;
    }
    if (pending.has(path)) return pending.get(path);
    const controller=typeof AbortController==="function"?new AbortController():null;
    const timer=controller && typeof setTimeout==="function"?setTimeout(()=>controller.abort(),path.includes("/thumb/")?20000:90000):null;
    const work = (async () => {
      const disk=typeof window!=="undefined"?window.MikuchinDiskImages:null;
      const version=disk?.version();
      let blob=disk?await disk.read(path,auth,version):null;
      if(disk&&(requestEpoch!==epoch||pending.get(path)!==work))throw Error("Image request invalidated");
      if(!blob){
        const response = await fetch(path,{headers:auth,cache:"no-store",credentials:"same-origin",...(controller?{signal:controller.signal}:{})});
        if (!response.ok) throw Error("Private image HTTP " + response.status);
        const length = Number(response.headers.get("Content-Length"));
        if (length > 40 * 1024 * 1024) throw Error("Image exceeds memory limit");
        blob = await response.blob();
        if (requestEpoch !== epoch || pending.get(path)!==work) throw Error("Image request invalidated");
        if (!/^image\/(?:png|jpeg|webp)$/.test(blob.type) || blob.size > 40*1024*1024)
          throw Error("Unexpected private image response");
        if(disk)await disk.write(path,auth,blob,version,()=>requestEpoch===epoch&&pending.get(path)===work);
      }
      if (requestEpoch !== epoch || pending.get(path)!==work) throw Error("Image request invalidated");
      const kind=poolFor(path),pool=pools[kind];
      if(blob.size<=pool.cap){
        cache.set(path,{blob,size:blob.size,kind});pool.bytes+=blob.size;
        let count=0;for(const entry of cache.values())if(entry.kind===kind)count++;
        for(const [key,entry] of cache){
          if(pool.bytes<=pool.cap&&count<=pool.count)break;
          if(entry.kind!==kind)continue;
          cache.delete(key);pool.bytes-=entry.size;count--;
        }
      }
      return blob;
    })().finally(() => {if(timer!==null)clearTimeout(timer);if (pending.get(path)===work) pending.delete(path);});
    pending.set(path,work);
    return work;
  }
  function release(img) {
    const previous = active.get(img);
    if (previous?.blobUrl) URL.revokeObjectURL(previous.blobUrl);
    if (previous) {
      active.delete(img);
      attached.delete(img);
      img.removeAttribute("src");
    }
  }
  function path(img) {return active.get(img)?.path || "";}
  async function load(img,resource) {
    requirePath(resource);
    authorizedHeaders();
    const previous = active.get(img);
    if (previous?.path === resource) return previous.promise;
    release(img);
    const state = {path:resource,blobUrl:"",promise:null};
    active.set(img,state);
    attached.add(img);
    state.promise = getBlob(resource).then(blob => {
      if (active.get(img) !== state) return false;
      state.blobUrl=URL.createObjectURL(blob);
      img.src=state.blobUrl;
      return true;
    }).catch(error => {
      if (active.get(img) === state) release(img);
      throw error;
    });
    return state.promise;
  }
  function unobserve(img){observer?.unobserve(img);observed.delete(img);}
  function observe(img,resource,onVisible){
    requirePath(resource);
    unobserve(img);
    if(!observer){void load(img,resource).then(ok=>{if(ok)onVisible?.();}).catch(()=>{img.alt="缩略图加载失败";});return;}
    observed.set(img,{resource,onVisible,loading:false,ready:false,visible:false});
    observer.observe(img);
  }
  function clearWithin(root) {
    if (!root) return;
    for (const img of root.querySelectorAll("img")) {unobserve(img);release(img);}
  }
  function forget(path,broadcast=true) {
    const entry=cache.get(path);
    if (entry) {cache.delete(path);pools[entry.kind].bytes-=entry.size;}
    pending.delete(path);
    const cleanup=broadcast?window.MikuchinDiskImages?.forget(path):null;
    for (const [img,record] of observed) if(record.resource===path)unobserve(img);
    for (const img of [...attached]) if (active.get(img)?.path===path) release(img);
    return cleanup;
  }
  const api=Object.freeze({load,observe,release,clearWithin,clearCache,forget,prefetch:getBlob,path});
  if (typeof window !== "undefined") window.MikuchinSecureImages=api;
  if (typeof module !== "undefined" && module.exports) module.exports=api;
})();
