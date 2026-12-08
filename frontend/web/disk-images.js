"use strict";
// Client-only, best-effort cache. Never persist an Authorization header or URL key.
(() => {
  const DEFAULTS={enabled:true,thumbMB:256,fullMB:4096};
  const PREF="mikuchin.image-disk-cache.v1", DB="mikuchin-image-cache-v1", MIB=1048576;
  const supported=typeof indexedDB!=="undefined"&&typeof TextEncoder==="function";
  const clamp=(v,fallback)=>Number.isFinite(Number(v))&&v!==""&&v!=null?Math.max(0,Math.min(32768,Math.floor(Number(v)))):fallback;
  function normalize(p={}){return {enabled:p.enabled!==false,thumbMB:clamp(p.thumbMB,256),fullMB:clamp(p.fullMB,4096)};}
  function readPrefs(){try{return normalize(JSON.parse(localStorage.getItem(PREF)||"{}"));}catch{return {...DEFAULTS};}}
  let prefs=readPrefs(),opening=null,generation=0,authTicket=null,lastError="";
  const listeners=new Set();
  const channel=typeof BroadcastChannel==="function"?new BroadcastChannel(DB):null;
  const request=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  function open(){
    if(!supported)return Promise.reject(Error("Disk cache unavailable"));
    if(!opening)opening=new Promise((resolve,reject)=>{
      const r=indexedDB.open(DB,1);
      r.onupgradeneeded=()=>{
        const db=r.result;
        const meta=db.createObjectStore("meta",{keyPath:"key"});
        meta.createIndex("lru",["kind","at"]);
        meta.createIndex("path","path");
        db.createObjectStore("blobs");
        db.createObjectStore("totals");
      };
      r.onsuccess=()=>{const db=r.result;db.onversionchange=()=>{db.close();opening=null;};resolve(db);};
      r.onerror=()=>reject(r.error);
      r.onblocked=()=>reject(Error("Cache database blocked"));
    }).catch(e=>{opening=null;throw e;});
    return opening;
  }
  async function transaction(mode,work){
    const db=await open(),tx=db.transaction(["meta","blobs","totals"],mode);
    const done=new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=tx.onerror=()=>reject(tx.error||Error("Cache transaction failed"));});
    // Register rejection handling immediately, even if an individual request fails.
    done.catch(()=>{});
    const meta=tx.objectStore("meta"),blobs=tx.objectStore("blobs"),totals=tx.objectStore("totals");
    try{const result=await work(meta,blobs,totals);await done;return result;}
    catch(e){try{tx.abort();}catch{}await done.catch(()=>{});throw e;}
  }
  async function adjust(totals,kind,bytes,count){
    const value=await request(totals.get(kind))||{bytes:0,count:0};
    value.bytes=Math.max(0,value.bytes+bytes);value.count=Math.max(0,value.count+count);
    await request(totals.put(value,kind));return value;
  }
  async function remove(meta,blobs,totals,entry){
    await request(meta.delete(entry.key));await request(blobs.delete(entry.key));
    return adjust(totals,entry.kind,-entry.size,-1);
  }
  function budget(kind){return (kind==="thumb"?prefs.thumbMB:prefs.fullMB)*MIB;}
  async function trim(meta,blobs,totals,kind){
    let total=await request(totals.get(kind))||{bytes:0,count:0};
    while(total.bytes>budget(kind)){
      const range=IDBKeyRange.bound([kind,0],[kind,Number.MAX_SAFE_INTEGER]);
      const cursor=await request(meta.index("lru").openCursor(range));
      if(!cursor)break;
      total=await remove(meta,blobs,totals,cursor.value);
    }
  }
  function report(e){lastError=e?.name==="QuotaExceededError"?"浏览器存储空间不足":"磁盘缓存暂不可用";notify();}
  function notify(){for(const fn of listeners)fn();}
  function valid(blob){return blob instanceof Blob&&/^image\/(png|jpeg|webp)$/.test(blob.type)&&blob.size<=40*MIB;}
  function kindFor(path){return path.includes("/thumb/")?"thumb":"full";}
  function eligible(path){return /^v1\/(?:images\/files\/[a-f0-9]{32}\.png|mikuchin\/gallery\/thumb\/[a-f0-9]{32}|mikuchin\/reference-library\/(?:thumb|image)\/[a-f0-9]{32})$/.test(path);}
  // FIPS 180-4 SHA-256, used only for local cache identity when Web Crypto
  // is unavailable on ordinary HTTP. This does not encrypt HTTP or image data.
  function sha256Fallback(input){
    const k=[
      0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    const h=new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
    const padded=new Uint8Array(Math.ceil((input.length+9)/64)*64);
    padded.set(input);padded[input.length]=0x80;
    const view=new DataView(padded.buffer),bits=input.length*8;
    view.setUint32(padded.length-8,Math.floor(bits/0x100000000));
    view.setUint32(padded.length-4,bits>>>0);
    const w=new Uint32Array(64),r=(x,n)=>(x>>>n)|(x<<(32-n));
    for(let offset=0;offset<padded.length;offset+=64){
      for(let i=0;i<16;i++)w[i]=view.getUint32(offset+i*4);
      for(let i=16;i<64;i++){
        const x=w[i-15],y=w[i-2];
        w[i]=w[i-16]+(r(x,7)^r(x,18)^(x>>>3))+w[i-7]+(r(y,17)^r(y,19)^(y>>>10));
      }
      let [a,b,c,d,e,f,g,z]=h;
      for(let i=0;i<64;i++){
        const t1=(z+(r(e,6)^r(e,11)^r(e,25))+((e&f)^(~e&g))+k[i]+w[i])>>>0;
        const t2=((r(a,2)^r(a,13)^r(a,22))+((a&b)^(a&c)^(b&c)))>>>0;
        z=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0;
      }
      [a,b,c,d,e,f,g,z].forEach((v,i)=>{h[i]+=v;});
    }
    return Array.from(h,v=>v.toString(16).padStart(8,"0")).join("");
  }
  async function identity(auth){
    const token=auth.Authorization||auth.authorization||"";
    if(!token)return null;
    const input=new TextEncoder().encode(token);
    // Same digest and key format as the native implementation.
    if(typeof crypto!=="undefined"&&crypto.subtle){
      const bytes=await crypto.subtle.digest("SHA-256",input);
      return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
    }
    return sha256Fallback(input);
  }
  async function authenticated(auth,scope){
    if(authTicket?.scope===scope&&Date.now()-authTicket.at<60000)return authTicket.promise;
    const ticket={scope,at:Date.now(),promise:null};
    ticket.promise=(async()=>{
      const c=new AbortController(),timer=setTimeout(()=>c.abort(),5000);
      try{const r=await fetch("health",{headers:auth,cache:"no-store",credentials:"same-origin",signal:c.signal});return r.ok;}
      catch{return false;}finally{clearTimeout(timer);}
    })();
    authTicket=ticket;
    const ok=await ticket.promise;
    if(!ok&&authTicket===ticket)authTicket=null;
    return ok;
  }
  async function read(path,auth,version=generation){
    if(!supported||!prefs.enabled||!eligible(path)||!budget(kindFor(path)))return null;
    try{
      const scope=await identity(auth);if(!scope||version!==generation)return null;
      const key=scope+":"+path;
      // Check server auth before using persistent private data; never serve offline.
      const entry=await transaction("readonly",(meta)=>request(meta.get(key)));
      if(!entry||!await authenticated(auth,scope)||version!==generation||!prefs.enabled)return null;
      return await transaction("readwrite",async(meta,blobs)=>{
        const current=await request(meta.get(key));if(!current||version!==generation||!prefs.enabled)return null;
        const blob=await request(blobs.get(key));if(!valid(blob))return null;
        current.at=Date.now();await request(meta.put(current));return blob;
      });
    }catch(e){report(e);return null;}
  }
  async function write(path,auth,blob,version=generation,isCurrent=()=>true){
    if(!supported||!prefs.enabled||!eligible(path)||!valid(blob)||blob.size>budget(kindFor(path)))return;
    try{
      const scope=await identity(auth);if(!scope||version!==generation||!isCurrent()||!prefs.enabled)return;
      const kind=kindFor(path),key=scope+":"+path;
      await transaction("readwrite",async(meta,blobs,totals)=>{
        if(version!==generation||!isCurrent()||!prefs.enabled||blob.size>budget(kind))return;
        const old=await request(meta.get(key));
        // Evict before storing large blobs to reduce quota failures.
        if(old)await remove(meta,blobs,totals,old);
        await adjust(totals,kind,blob.size,1);
        await request(meta.put({key,path,kind,size:blob.size,at:Date.now()}));
        await trim(meta,blobs,totals,kind);
        if(await request(meta.get(key)))await request(blobs.put(blob,key));
      });
      lastError="";notify();
    }catch(e){report(e);}
  }
  async function forget(path,broadcast=true){
    if(!eligible(path))return;
    if(broadcast)channel?.postMessage({type:"forget",path});
    if(!supported)return;
    try{await transaction("readwrite",async(meta,blobs,totals)=>{
      for(const entry of await request(meta.index("path").getAll(path)))await remove(meta,blobs,totals,entry);
    });notify();}catch(e){report(e);}
  }
  async function clear(broadcast=true){
    generation++;authTicket=null;
    if(broadcast)channel?.postMessage({type:"clear"});
    if(!supported)return;
    try{await transaction("readwrite",async(meta,blobs,totals)=>{
      await Promise.all([request(meta.clear()),request(blobs.clear()),request(totals.clear())]);
    });lastError="";notify();}catch(e){report(e);}
  }
  async function configure(next,broadcast=true){
    prefs=normalize(next);generation++;
    if(broadcast){try{localStorage.setItem(PREF,JSON.stringify(prefs));}catch{}channel?.postMessage({type:"prefs",prefs});}
    if(!prefs.enabled){await clear(false);return;}
    if(!supported)return;
    try{await transaction("readwrite",async(meta,blobs,totals)=>{
      await trim(meta,blobs,totals,"thumb");await trim(meta,blobs,totals,"full");
    });lastError="";notify();}catch(e){report(e);}
  }
  async function stats(){
    const empty={thumb:{bytes:0,count:0},full:{bytes:0,count:0}};
    if(!supported)return {...empty,supported:false,error:"当前浏览器不支持磁盘缓存"};
    try{
      const result=await transaction("readonly",async(_m,_b,t)=>({
        thumb:await request(t.get("thumb"))||empty.thumb,full:await request(t.get("full"))||empty.full
      }));
      return {...result,supported:true,error:lastError};
    }catch{return {...empty,supported:true,error:"磁盘缓存暂不可用"};}
  }
  if(channel)channel.onmessage=e=>{
    const m=e.data||{};
    if(m.type==="forget"&&eligible(m.path)){window.MikuchinSecureImages?.forget(m.path,false);void forget(m.path,false);}
    if(m.type==="clear"){window.MikuchinSecureImages?.clearCache();void clear(false);}
    if(m.type==="prefs")void configure(m.prefs,false);
  };
  window.MikuchinDiskImages=Object.freeze({read,write,forget,clear,configure,stats,
    prefs:()=>({...prefs}),version:()=>generation,subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);}});
})();
