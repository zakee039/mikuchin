/* Native <select> remains the canonical form value; the menu is a custom, keyboard-accessible overlay. */
"use strict";
(() => {
  const targets='#card-list,#global-default-role,#model-select,#chat-model-select,#img-model,#img-lora,#img-height,#img-width,#img-resolution-mode,#img-upscale,#img-auto-retry,#img-standard-size,#img-service,#img-standard-width,#img-standard-height,#video-service,#video-model,#video-mode,#video-resolution-mode,#video-fixed-width,#video-fixed-height,#video-region-width,#video-region-height,#video-audio-enabled,#mk-api-model-list,#video-api-models,.source-kind';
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
      const text=select.multiple?'已选择 '+select.selectedOptions.length+' 个模型':opt?.textContent||'—';
      if(label.textContent!==text)label.textContent=text;
      button.disabled=select.disabled;wrap.hidden=select.hidden;
      button.title=select.title||text;
      button.setAttribute('aria-label',select.getAttribute('aria-label')||text);
      if(opened?.button===button){
        if(button.disabled||wrap.hidden||!wrap.isConnected){close();return;}
        const items=[...opened.menu.querySelectorAll('.mk-dropdown-item')];
        const options=[...select.options];
        // A real catalog change invalidates the menu; unrelated value/label
        // syncs and status polling must not dismiss it.
        if(items.length!==options.length||items.some((item,i)=>item.dataset.value!==options[i].value||item.dataset.label!==options[i].textContent)){close();return;}
        for(let i=0;i<items.length;i++){
          const selected=options[i].selected;
          items[i].disabled=options[i].disabled;
          items[i].setAttribute('aria-selected',String(selected));
          items[i].classList.toggle('selected',selected);
        }
      }
    }
    function show(){
      if(button.disabled)return;
      if(opened?.button===button){close();return;}close();
      const menu=document.createElement('div');menu.className='mk-dropdown-menu';menu.setAttribute('role','listbox');
      if(select.multiple)menu.setAttribute('aria-multiselectable','true');
      const options=[...select.options];
      let lastGroup=null;
      options.forEach((option,index)=>{
        const group=option.parentElement?.tagName==='OPTGROUP'?option.parentElement:null;
        if(group&&group!==lastGroup){
          const heading=document.createElement('div');heading.className='mk-dropdown-group';heading.textContent=group.label;heading.setAttribute('role','presentation');menu.append(heading);
        }
        lastGroup=group;
        const item=document.createElement('button');item.type='button';item.className='mk-dropdown-item';
        item.setAttribute('role','option');item.setAttribute('aria-selected',String(option.selected));
        item.disabled=option.disabled;item.dataset.value=option.value;item.dataset.label=option.textContent;item.textContent=option.textContent;
        if(option.selected)item.classList.add('selected');
        if(select.multiple){const check=document.createElement('span');check.className='mk-dropdown-check';check.textContent='✔';check.setAttribute('aria-hidden','true');item.append(check);}
        item.onclick=()=>{
          // A catalog refresh can reorder the options while the menu is open.
          // Resolve the stable value, never the old positional index.
          const live=[...select.options].find(o=>o.value===option.value&&!o.disabled);
          if(!live||select.disabled){close();return;}
          if(select.multiple)live.selected=!live.selected;
          else select.value=live.value;
          select.dispatchEvent(new Event('change',{bubbles:true}));
          sync();
          if(!select.multiple){close();button.focus({preventScroll:true});}
        };
        menu.appendChild(item);
      });
      (select.closest('dialog[open]')||document.body).append(menu);
      if(select.id==='chat-model-select')menu.classList.add('mk-dropdown-menu--chat-model');
      const rect=button.getBoundingClientRect();
      const spaceBelow=window.innerHeight-rect.bottom-12,spaceAbove=rect.top-12;
      const below=spaceBelow>=Math.min(300,menu.scrollHeight)||spaceBelow>=spaceAbove;
      const height=Math.max(40,Math.min(300,below?spaceBelow:spaceAbove));
      menu.style.maxHeight=height+'px';
      const top=below?rect.bottom+4:Math.max(8,rect.top-Math.min(menu.scrollHeight,height)-4);
      menu.style.minWidth=Math.min(rect.width,window.innerWidth-16)+'px';menu.style.maxWidth='min(360px,calc(100vw - 16px))';
      const menuWidth=menu.getBoundingClientRect().width;
      menu.style.left=Math.max(8,Math.min(rect.left,window.innerWidth-menuWidth-8))+'px';
      menu.style.top=top+'px';
      opened={menu,button};button.setAttribute('aria-expanded','true');
      menu.addEventListener('keydown',e=>{
        if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();button.focus({preventScroll:true});return;}
        if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key))return;
        const items=[...menu.querySelectorAll('.mk-dropdown-item:not([disabled])')];
        if(!items.length)return;
        e.preventDefault();
        const index=items.indexOf(document.activeElement);
        const target=e.key==='Home'?0:e.key==='End'?items.length-1:(index+(e.key==='ArrowDown'?1:items.length-1)+items.length)%items.length;
        items[target]?.focus();
      });
      const selected=menu.querySelector('.selected');if(selected)menu.scrollTop=Math.max(0,selected.offsetTop-menu.clientHeight/2);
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
  document.addEventListener('pointerdown',e=>{if(opened&&!opened.menu.contains(e.target)&&!opened.button.contains(e.target))close();},true);
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&opened){e.preventDefault();e.stopPropagation();const b=opened.button;close();b.focus({preventScroll:true});}},true);
  document.addEventListener('close',e=>{if(opened&&e.target.contains(opened.button))close();},true);
  document.addEventListener('scroll',e=>{if(opened&&!opened.menu.contains(e.target))close();},true);
  window.addEventListener('resize',close);
  document.addEventListener('mikuchin-language-changed',()=>{close();document.querySelectorAll(targets).forEach(el=>widgets.get(el)?.sync());});
  function scan(root=document){if(root.matches?.(targets))make(root);root.querySelectorAll?.(targets).forEach(make);}
  scan();new MutationObserver(list=>list.forEach(rec=>rec.addedNodes.forEach(n=>{if(n.nodeType===1)scan(n);}))).observe(document.body,{childList:true,subtree:true});
})();
