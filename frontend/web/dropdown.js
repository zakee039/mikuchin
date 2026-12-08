/* Native <select> remains the canonical form value; the menu is a custom, keyboard-accessible overlay. */
"use strict";
(() => {
  const targets='#card-list,#global-default-role,#model-select,#chat-model-select,#img-model,#img-lora,#img-height,#img-width,#img-upscale,#img-auto-retry,#img-standard-size,#video-model,#video-mode,#video-size,.source-kind';
  const widgets=new WeakMap();
  let opened=null;
  const close=()=>{if(opened){opened.menu.remove();opened.button.setAttribute('aria-expanded','false');opened=null;}};
  function make(select) {
    if(widgets.has(select)||!select.isConnected)return;
    const wrap=document.createElement('span');wrap.className='mk-dropdown';
    if(select.id==='chat-model-select')wrap.classList.add('mk-dropdown--chat-model');
    select.parentNode.insertBefore(wrap,select);
    wrap.appendChild(select);select.classList.add('mk-native-select');select.tabIndex=-1;
    const button=document.createElement('button');button.type='button';button.className='mk-dropdown-button';
    button.setAttribute('aria-haspopup','listbox');button.setAttribute('aria-expanded','false');
    const label=document.createElement('span');label.className='mk-dropdown-label';
    const arrow=document.createElement('span');arrow.className='mk-dropdown-arrow';arrow.setAttribute('aria-hidden','true');
    button.append(label,arrow);wrap.appendChild(button);
    function sync(){
      const opt=select.selectedOptions[0];
      const text=opt?.textContent||'—';
      if(label.textContent!==text)label.textContent=text;
      button.disabled=select.disabled;wrap.hidden=select.hidden;
      button.title=select.title||text;
      button.setAttribute('aria-label',select.getAttribute('aria-label')||text);
      if(opened?.button===button)close();
    }
    function show(){
      if(button.disabled)return;
      if(opened?.button===button){close();return;}close();
      const menu=document.createElement('div');menu.className='mk-dropdown-menu';menu.setAttribute('role','listbox');
      const options=[...select.options];
      let lastGroup=null;
      options.forEach((option,index)=>{
        const group=option.parentElement?.tagName==='OPTGROUP'?option.parentElement:null;
        if(group&&group!==lastGroup){
          const heading=document.createElement('div');heading.className='mk-dropdown-group';heading.textContent=group.label;heading.setAttribute('role','presentation');menu.append(heading);
        }
        lastGroup=group;
        const item=document.createElement('button');item.type='button';item.className='mk-dropdown-item';
        item.setAttribute('role','option');item.setAttribute('aria-selected',String(index===select.selectedIndex));
        item.disabled=option.disabled;item.textContent=option.textContent;
        if(index===select.selectedIndex)item.classList.add('selected');
        item.onclick=()=>{
          // A catalog refresh can reorder the options while the menu is open.
          // Resolve the stable value, never the old positional index.
          const live=[...select.options].find(o=>o.value===option.value&&!o.disabled);
          if(!live||select.disabled){close();return;}
          select.value=live.value;
          select.dispatchEvent(new Event('change',{bubbles:true}));
          sync();close();button.focus();
        };
        menu.appendChild(item);
      });
      document.body.append(menu);
      if(select.id==='chat-model-select')menu.classList.add('mk-dropdown-menu--chat-model');
      const rect=button.getBoundingClientRect();const height=Math.min(300,Math.max(80,window.innerHeight-16));
      const below=window.innerHeight-rect.bottom>=Math.min(250,options.length*38+12);
      const top=below?rect.bottom+4:Math.max(8,rect.top-Math.min(menu.scrollHeight,height)-4);
      menu.style.minWidth=Math.min(rect.width,window.innerWidth-16)+'px';menu.style.maxWidth='min(360px,calc(100vw - 16px))';
      const menuWidth=menu.getBoundingClientRect().width;
      menu.style.left=Math.max(8,Math.min(rect.left,window.innerWidth-menuWidth-8))+'px';
      menu.style.top=top+'px';
      opened={menu,button};button.setAttribute('aria-expanded','true');
      menu.addEventListener('keydown',e=>{
        if(e.key==='Escape'){e.preventDefault();close();button.focus();return;}
        if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key))return;
        const items=[...menu.querySelectorAll('.mk-dropdown-item:not([disabled])')];
        if(!items.length)return;
        e.preventDefault();
        const index=items.indexOf(document.activeElement);
        const target=e.key==='Home'?0:e.key==='End'?items.length-1:(index+(e.key==='ArrowDown'?1:items.length-1)+items.length)%items.length;
        items[target]?.focus();
      });
      menu.querySelector('.selected')?.scrollIntoView({block:'nearest'});
    }
    button.onclick=show;
    button.onkeydown=e=>{
      if(e.key==='Escape'){close();return;}
      if(e.key==='ArrowDown'||e.key==='ArrowUp'||e.key==='Enter'||e.key===' '){
        if(opened?.button!==button)show();
        if(!opened||opened.button!==button)return;
        const items=[...opened.menu.querySelectorAll('.mk-dropdown-item:not([disabled])')];
        const now=items.indexOf(document.activeElement);
        if(e.key==='ArrowDown'||e.key==='ArrowUp')items[(now+(e.key==='ArrowDown'?1:items.length-1)+items.length)%items.length]?.focus();
        else if(now>=0)items[now].click();
        e.preventDefault();
      }
    };
    select.addEventListener('change',sync);
    select.addEventListener('mikuchin-select-sync',sync);
    new MutationObserver(sync).observe(select,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','hidden','label','selected']});
    widgets.set(select,{sync,button});sync();
  }
  document.addEventListener('click',e=>{if(opened&&!opened.menu.contains(e.target)&&!opened.button.contains(e.target))close();},true);
  document.addEventListener('keydown',e=>{if(e.key==='Escape')close();});
  document.addEventListener('scroll',close,true);
  document.addEventListener('mikuchin-language-changed',()=>{close();document.querySelectorAll(targets).forEach(el=>widgets.get(el)?.sync());});
  function scan(root=document){if(root.matches?.(targets))make(root);root.querySelectorAll?.(targets).forEach(make);}
  scan();new MutationObserver(list=>list.forEach(rec=>rec.addedNodes.forEach(n=>{if(n.nodeType===1)scan(n);}))).observe(document.body,{childList:true,subtree:true});
})();
