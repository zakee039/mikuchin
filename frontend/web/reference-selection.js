"use strict";
(() => {
  const types=["pose","costume","portrait"];
  function typeOf(item){
    const explicit=item?.materialType||item?.material_type||item?.type;
    if(types.includes(explicit))return explicit;
    const prompt=item?.materialPrompt||item?.material_prompt||"";
    return ({"姿势参考":"pose","服装参考":"costume","人像参考":"portrait"})[prompt.split("：",1)[0]]||"";
  }
  function toggle(selected,item,single=false){
    if(selected.some(x=>x.id===item.id))return selected.filter(x=>x.id!==item.id);
    const type=typeOf(item);
    return [...selected.filter(x=>!single&&(!type||typeOf(x)!==type)),item];
  }
  function merge(existing,incoming){
    const next=existing.slice();
    for(const item of incoming){
      const type=typeOf(item);
      const index=type?next.findIndex(x=>typeOf(x)===type):-1;
      if(index<0){next.push(item);continue;}
      // Keep the original slot/order, including first-reference resolution.
      next.splice(index,1,item);
      for(let i=next.length-1;i>index;i--)if(typeOf(next[i])===type)next.splice(i,1);
    }
    return next;
  }
  const api=Object.freeze({typeOf,toggle,merge});
  if(typeof window!=="undefined")window.MikuchinReferenceSelection=api;
  if(typeof module!=="undefined"&&module.exports)module.exports=api;
})();
