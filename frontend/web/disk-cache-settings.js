"use strict";
(() => {
  const disk=window.MikuchinDiskImages;
  const $=id=>document.getElementById(id);
  const enabled=$("disk-cache-enabled"),thumb=$("disk-cache-thumb"),full=$("disk-cache-full"),clear=$("disk-cache-clear"),status=$("disk-cache-status");
  let changing=false,scheduled=null;
  function sync(){const p=disk.prefs();enabled.checked=p.enabled;thumb.value=p.thumbMB;full.value=p.fullMB;thumb.disabled=full.disabled=!p.enabled;}
  const mb=n=>(n/1048576).toFixed(2);
  async function refresh(){
    const s=await disk.stats();
    status.textContent=s.error||("缩略图 "+mb(s.thumb.bytes)+" MB · "+s.thumb.count+" 张　｜　图片 "+mb(s.full.bytes)+" MB · "+s.full.count+" 张");
    clear.disabled=changing||!s.supported;
  }
  function schedule(){clearTimeout(scheduled);scheduled=setTimeout(()=>void refresh(),250);}
  async function save(){
    if(changing)return;
    changing=true;clear.disabled=true;
    const previous=disk.prefs();
    try{
      await disk.configure({enabled:enabled.checked,thumbMB:thumb.value===""?previous.thumbMB:thumb.value,fullMB:full.value===""?previous.fullMB:full.value});
      sync();await refresh();
    }finally{changing=false;void refresh();}
  }
  enabled.onchange=thumb.onchange=full.onchange=()=>void save();
  clear.onclick=async()=>{
    if(changing||!confirm("清理此浏览器的图片缓存？不会删除服务器图片。"))return;
    changing=true;clear.disabled=true;
    try{window.MikuchinSecureImages.clearCache();await disk.clear();await refresh();}
    finally{changing=false;void refresh();}
  };
  disk.subscribe(schedule);sync();void refresh();
  document.getElementById("tab-btn-settings").addEventListener("click",()=>{sync();void refresh();});
})();
