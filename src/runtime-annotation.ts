import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';

/** Added by the host to every activated HTML view, including older note builds. */
export const RUNTIME_NOTE_ANNOTATION_HELPER = `<script data-dsh-workbench-annotation>
(() => {
  const parentWindow = globalThis.parent;
  const url = new URL(globalThis.location.href);
  const token = url.searchParams.get('token');
  const targetOrigin = url.searchParams.get('origin') || '*';
  if (!parentWindow || !token) return;
  const within = (r, s) => r.right > s.left && r.left < s.right && r.bottom > s.top && r.top < s.bottom;
  const box = r => ({x:r.left,y:r.top,width:r.width,height:r.height});
  const visible = r => r.width > 0 && r.height > 0 && within(r,{left:0,top:0,right:innerWidth,bottom:innerHeight});
  const excluded = element => element.closest('script,style,noscript,input,textarea,select,[type=password],[aria-hidden=true],[hidden]');
  const shown = element => { const style=getComputedStyle(element); return style.display!=='none' && style.visibility!=='hidden' && Number(style.opacity)!==0; };
  const post = payload => parentWindow.postMessage({bridge:'dsh-workbench-iframe',version:${IFRAME_BRIDGE_VERSION},kind:'annotation',token,...payload},targetOrigin);
  const cap=(value,max)=>typeof value==='string'&&value?value.slice(0,max):undefined;
  // Auto-generated ids (react-aria, React useId, long digit runs) change on every
  // remount; trusting them attaches anchors to whatever element gets the id next.
  const unstableId=id=>!id||/^(react-aria|radix|headlessui|ember|mui-|ck-)/i.test(id)||id.charAt(0)===':'||/\d{6,}/.test(id);
  const elementIdOf=element=>{let node=element;while(node&&node.nodeType===1){if(typeof node.id==='string'&&!unstableId(node.id))return cap(node.id,200);node=node.parentElement;}return undefined;};
  // Apps commonly emit data-*-id attributes (data-card-id, data-task-id); they are
  // stable business identity we can harvest without any note cooperation.
  const dataIdOf=element=>{let node=element;while(node&&node.nodeType===1){
    const attrs=node.attributes||[];
    for(let i=0;i<attrs.length;i++){const attr=attrs[i];const name=attr&&attr.name;
      if(name&&/^data-[a-z0-9-]+-id$/.test(name)&&name.indexOf('data-worka-')!==0&&name!=='data-note-id'&&attr.value)
        return {attr:name,value:cap(attr.value,200)};}
    node=node.parentElement;}return undefined;};
  const structuralPath=element=>{
    try{
      const parts=[];let node=element;
      while(node&&(node.nodeType===1||node.tagName)){
        const tag=(node.tagName||'').toLowerCase();if(!tag)break;
        let segment=tag;const parent=node.parentElement;
        if(parent){let same=0,index=0;for(const sibling of parent.children||[]){if(sibling.tagName===node.tagName){same++;if(sibling===node)index=same;}}
          if(same>1)segment+=':nth-of-type('+index+')';}
        parts.unshift(segment);
        if(node===document.body||parts.join(' > ').length>200)break;
        node=parent;
      }
      while(parts.length>1&&parts.join(' > ').length>200)parts.shift();
      return cap(parts.join(' > '),200);
    }catch(e){return undefined;}
  };
  const pageHint=()=>{
    try{
      const root=document.documentElement;const pairs=[];
      if(root&&root.attributes)for(const attr of root.attributes){
        if(attr.name&&attr.name.indexOf('data-worka-view-')===0){pairs.push(attr.name.slice(16)+'='+attr.value);if(pairs.join(';').length>200)break;}
      }
      if(pairs.length)return cap(pairs.join(';'),200);
      const tab=document.querySelector('[role=tab][aria-selected=true]')||document.querySelector('nav .active')||document.querySelector('.active');
      const text=tab&&tab.textContent?tab.textContent.trim():'';
      if(text)return cap(text,50);
    }catch(e){}
    return undefined;
  };
  const semantic=element=>{
    if(!element)return undefined;
    const result={};
    const match=element.closest?.('[data-worka-anchor],[data-worka-item]');
    if(match){const anchorId=cap(match.dataset?.workaAnchor,200),itemId=cap(match.dataset?.workaItem,200);
      if(anchorId)result.anchorId=anchorId;if(itemId)result.itemId=itemId;}
    if(!result.anchorId&&!result.itemId){
      // Fiber key harvest: list rows already carry key={item.id} on the React
      // fiber tree. Older note builds lack __workaAnchor, so stay optional.
      try{
        const worka=globalThis.__workaAnchor;
        const hit=worka&&typeof worka.identify==='function'?worka.identify(element):undefined;
        if(hit&&typeof hit.key==='string'&&hit.key&&hit.element&&hit.element.nodeType===1){
          result.itemKey=cap(String(hit.key),200);
          const listPath=hit.element.parentElement?structuralPath(hit.element.parentElement):undefined;
          if(listPath)result.listPath=listPath;
        }
      }catch(e){}
    }
    const dataId=dataIdOf(element);if(dataId){result.dataAttr=dataId.attr;if(dataId.value)result.dataValue=dataId.value;}
    const id=elementIdOf(element);if(id)result.elementId=id;
    const path=structuralPath(element);if(path)result.structuralPath=path;
    if(element.tagName==='IFRAME'){try{const frameUrl=new URL(element.getAttribute('src')||'',location.href);result.frameRoute=cap(frameUrl.pathname+frameUrl.search,200);}catch(e){}}
    const hint=pageHint();if(hint)result.pageHint=hint;
    return Object.keys(result).length?result:undefined;
  };
  const loadedFrames=new WeakMap();
  const frameReady=frame=>{
    const src=frame.getAttribute?.('src')||'';
    if(!src)return false;
    if(loadedFrames.get(frame)===src)return true;
    try{
      const doc=frame.contentDocument;
      if(doc&&doc.readyState==='complete'&&frame.contentWindow?.location?.href!=='about:blank'){
        loadedFrames.set(frame,src);return true;
      }
    }catch(e){}
    return false;
  };
  const blockOf=element=>{
    let node=element;
    while(node&&node.nodeType===1&&node!==document.body){
      let match=!!node.id;
      try{match=match||!!node.matches?.('iframe,section,article,li,tr,figure,[role=listitem],[role=article],[role=tabpanel],[data-worka-item],[data-worka-anchor],[data-candidate-id]');}catch(e){}
      if(match){
        const rect=node.getBoundingClientRect?.();
        let inline=false;try{inline=getComputedStyle(node).display==='inline';}catch(e){}
        if(!(inline&&rect&&rect.width<24&&rect.height<24))return node;
      }
      node=node.parentElement;
    }
    return null;
  };
  async function probe(message) {
    // Point snapping is on the release path. Resolve its block immediately;
    // the separately scheduled region probe collects text afterwards.
    if(Array.isArray(message.rects)&&message.rects.length===0&&message.point){
      let hit=null;try{hit=document.elementFromPoint?.(message.point.x,message.point.y)||null;}catch(e){}
      if(hit?.tagName==='IFRAME')loadedFrames.set(hit,hit.getAttribute?.('src')||'');
      const anchor=semantic(hit),blockElement=hit?blockOf(hit):null,blockSemantic=blockElement?semantic(blockElement):undefined;
      post({action:'probe-result',requestId:message.requestId,frameGeneration:message.frameGeneration,
        viewport:{width:innerWidth,height:innerHeight},scroll:{x:scrollX,y:scrollY},capabilities:{text:true,semantic:true,image:false},
        ...(anchor?{semantic:anchor}:{}),...(blockElement?{block:{rect:box(blockElement.getBoundingClientRect()),...(blockSemantic?{semantic:blockSemantic}:{})}}:{}),
        capture:'partial',missing:['visible-text','image']});
      return;
    }
    const rects=Array.isArray(message.rects) ? message.rects.slice(0,32).map(r=>({left:r.x,top:r.y,right:r.x+r.width,bottom:r.y+r.height})) : [];
    const point=message.point;
    if (!rects.length && point) rects.push({left:point.x-3,top:point.y-3,right:point.x+3,bottom:point.y+3});
    const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    const parts=[]; let total=0, truncated=false, anchor, first, examined=0, scanned=0, yielded=performance.now();
    const pause=async()=>{if(performance.now()-yielded>8){await new Promise(resolve=>setTimeout(resolve,0));yielded=performance.now();}};
    while(walker.nextNode() && examined++<1800) {
      await pause();
      if(Date.now()>message.deadlineAt){truncated=true;break;}
      const node=walker.currentNode, parent=node.parentElement, source=node.textContent||'';
      if (!parent || excluded(parent) || !shown(parent) || !source) continue;
      const range=document.createRange(); range.selectNodeContents(node);
      if (![...range.getClientRects()].some(r=>visible(r)&&rects.some(s=>within(r,s)))) continue;
      let value='';
      for(let start=0;start<source.length;start+=64){
        await pause();
        const end=Math.min(source.length,start+64);scanned+=end-start;
        if(scanned>50000||Date.now()>message.deadlineAt){truncated=true;break;}
        range.setStart(node,start);range.setEnd(node,end);
        if(![...range.getClientRects()].some(r=>visible(r)&&rects.some(s=>within(r,s))))continue;
        for(let offset=start;offset<end;offset++){
          await pause();range.setStart(node,offset);range.setEnd(node,offset+1);
          const hit=[...range.getClientRects()].some(r=>visible(r)&&rects.some(s=>{
            if(!within(r,s))return false;
            const x=(Math.max(r.left,s.left)+Math.min(r.right,s.right))/2, y=(Math.max(r.top,s.top)+Math.min(r.bottom,s.bottom))/2;
            const top=document.elementFromPoint(x,y);return !!top&&(top===parent||parent.contains(top));
          }));
          if(hit)value+=source[offset];
          if(total+value.length>=16384){truncated=true;break;}
        }
        if(truncated)break;
      }
      if(value){if(!first)first=parent;parts.push(value);total+=value.length;}
      if(truncated)break;
    }
    if(examined>=1800)truncated=true;
    // Route and anchor by the actual marked element, including a nested iframe.
    // Its cross-origin document remains inaccessible; only the iframe identity is observed here.
    let hit=null;
    try {
      const center=point || (rects.length ? {x:(Math.min(...rects.map(r=>r.left))+Math.max(...rects.map(r=>r.right)))/2,y:(Math.min(...rects.map(r=>r.top))+Math.max(...rects.map(r=>r.bottom)))/2} : null);
      if(center)hit=document.elementFromPoint?.(center.x,center.y)||null;
    } catch(e) {}
    if(hit?.tagName==='IFRAME')loadedFrames.set(hit,hit.getAttribute?.('src')||'');
    anchor=semantic(hit||first);
    let blockSource=hit||first;
    const blockElement=blockSource?blockOf(blockSource):null;
    const blockSemantic=blockElement?semantic(blockElement):undefined;
    const exact=parts.join('').slice(0,16384);
    post({action:'probe-result',requestId:message.requestId,frameGeneration:message.frameGeneration,
      viewport:{width:innerWidth,height:innerHeight},scroll:{x:scrollX,y:scrollY},
      capabilities:{text:true,semantic:true,image:false},
      ...(anchor?{semantic:anchor}:{}),
      ...(blockElement?{block:{rect:box(blockElement.getBoundingClientRect()),...(blockSemantic?{semantic:blockSemantic}:{})}}:{}),
      ...(exact?{text:{exact,method:'region-intersection',truncated}}:{}),
      capture:exact&&!truncated?'complete':'partial',missing:[...(exact?[]:['visible-text']),...(truncated?['text-truncated']:[]),'image']});
  }
  const betterScore=(a,b)=>{for(let i=0;i<a.length;i++)if(a[i]!==b[i])return a[i]>b[i];return false;};
  const queryMatch=(selector,path)=>{
    try{
      if(!path){
        const first=document.querySelector?.(selector)||null;
        if(!first||shown(first))return first;
      }
      const all=typeof document.querySelectorAll==='function'?[...document.querySelectorAll(selector)]:[];
      if(all.length<=1)return all[0]||document.querySelector?.(selector)||null;
      if(!path)return all.find(shown)||all[0]||null;
      const target=path.split(' > ');
      let best=null,bestScore=null;
      for(const el of all){
        const cand=(structuralPath(el)||'').split(' > ').filter(Boolean),limit=Math.min(cand.length,target.length);
        let exact=0,tag=0,same=0,tail=0;
        for(let i=0;i<limit;i++){
          if(cand[i]===target[i]){if(exact===i)exact++;tag++;same++;}
          else if(cand[i].split(':')[0]===target[i].split(':')[0])tag++;
          else break;
        }
        while(tail<limit&&cand[cand.length-1-tail]===target[target.length-1-tail])tail++;
        const score=[exact,tag,same,tail,shown(el)?1:0,-Math.abs(cand.length-target.length)];
        if(!bestScore||betterScore(score,bestScore)){best=el;bestScore=score;}
      }
      return best;
    }catch(e){return null;}
  };
  const semanticElement=identity=>{
    if(!identity)return null;
    let element=null;
    const selector=identity.anchorId?'[data-worka-anchor="'+CSS.escape(identity.anchorId)+'"]':identity.itemId?'[data-worka-item="'+CSS.escape(identity.itemId)+'"]':'';
    if(selector)element=queryMatch(selector,identity.structuralPath);
    if(!element&&identity.dataValue&&typeof identity.dataAttr==='string'&&/^data-[a-z0-9-]+$/.test(identity.dataAttr)){
      element=queryMatch('['+identity.dataAttr+'="'+CSS.escape(identity.dataValue)+'"]',identity.structuralPath);
    }
    if(!element&&identity.itemKey&&identity.listPath){
      try{
        const container=document.querySelector(identity.listPath);
        const worka=globalThis.__workaAnchor;
        if(container&&worka&&typeof worka.findByKey==='function')element=worka.findByKey(container,identity.itemKey)||null;
      }catch(e){}
    }
    // A strong identity that is absent means the item is not rendered (e.g. a
    // virtualized row). Positional fallbacks would silently match the wrong
    // element there, so they are only allowed when no strong identity exists.
    const strong=selector||identity.dataValue||identity.itemKey;
    if(!strong){
      if(!element&&identity.elementId&&!unstableId(identity.elementId))element=queryMatch('#'+CSS.escape(identity.elementId),identity.structuralPath);
      if(!element&&identity.structuralPath){try{element=document.querySelector(identity.structuralPath);}catch(e){}}
    }
    if(identity.frameRoute){
      const frame=element?.tagName==='IFRAME'?element:element?.querySelector?.('iframe')||null;
      return frame&&shown(frame)&&frameReady(frame)?frame:null;
    }
    return element||null;
  };
  const findTextRange=(root,exact)=>{
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);let seen=0;
    while(walker.nextNode()&&seen++<1800){const node=walker.currentNode,parent=node.parentElement;
      if(!parent||excluded(parent)||!shown(parent))continue;
      const start=node.textContent?.indexOf(exact)??-1;if(start<0)continue;
      const range=document.createRange();range.setStart(node,start);range.setEnd(node,start+exact.length);
      return range;}
    return null;
  };
  const locateTarget=anchor=>{
    const element=semanticElement(anchor.semantic);
    const hasSemantic=anchor.semantic&&Object.keys(anchor.semantic).length>0;
    if(hasSemantic&&!element)return null;
    const exact=anchor.text?.exact;
    if(typeof exact==='string'&&exact.length>0&&exact.length<=2048){
      const range=findTextRange(element||document.body,exact);
      if(range){const holder=range.commonAncestorContainer;
        return{element:holder?.parentElement||holder||element,confidence:element?'exact':'fallback'};}
    }
    if(element)return{element,confidence:'exact'};
    return null;
  };
  function resolveOne(anchor) {
    const element=semanticElement(anchor.semantic);
    const hasSemantic=anchor.semantic&&Object.keys(anchor.semantic).length>0;
    if(hasSemantic&&!element)return {commentId:anchor.commentId,rects:[],confidence:'missing'};
    const exact=anchor.text?.exact;
    if(typeof exact==='string'&&exact.length>0&&exact.length<=2048){
      // A semantic block can span the whole note. Prefer the quoted text within
      // that block so the marker stays beside the selected words, not the scrollbar.
      const walker=document.createTreeWalker(element||document.body,NodeFilter.SHOW_TEXT);let seen=0;
      while(walker.nextNode()&&seen++<1800){const node=walker.currentNode,parent=node.parentElement;
        if(!parent||excluded(parent)||!shown(parent))continue;
        const start=node.textContent?.indexOf(exact)??-1;if(start<0)continue;
        const range=document.createRange();range.setStart(node,start);range.setEnd(node,start+exact.length);
        const rects=[...range.getClientRects()].filter(visible).slice(0,8).map(box);
        if(rects.length)return {commentId:anchor.commentId,rects,confidence:element?'exact':'fallback'};
      }
    }
    if(element) {
      const rects=[...element.getClientRects()].filter(visible).slice(0,8).map(box);
      if(rects.length){
        const n=anchor.normalizedRect,b=rects[0];
        if(n&&b&&n.width>=0&&n.height>=0&&n.width<=1&&n.height<=1){
          const x=Math.min(1,Math.max(0,n.x)),y=Math.min(1,Math.max(0,n.y));
          return {commentId:anchor.commentId,rects:[{x:b.x+x*b.width,y:b.y+y*b.height,width:Math.min(1-x,Math.max(0,n.width))*b.width,height:Math.min(1-y,Math.max(0,n.height))*b.height}],confidence:'exact'};
        }
        return {commentId:anchor.commentId,rects,confidence:'exact'};
      }
    }
    return {commentId:anchor.commentId,rects:[],confidence:'missing'};
  }
  const flash=element=>{
    try{
      if(!document.getElementById('worka-anchor-flash-style')){
        const style=document.createElement('style');style.id='worka-anchor-flash-style';
        style.textContent='.worka-anchor-flash{outline:2px solid #7c6cf0;outline-offset:2px;border-radius:4px;animation:worka-anchor-flash-pulse 1.2s ease-out;}@keyframes worka-anchor-flash-pulse{0%{outline-color:#7c6cf0;box-shadow:0 0 0 4px rgba(124,108,240,.35);}100%{outline-color:rgba(124,108,240,0);box-shadow:none;}}@media (prefers-reduced-motion: reduce){.worka-anchor-flash{animation:none;}}';
        (document.head||document.documentElement||document.body).appendChild(style);}
      let reduced=false;try{reduced=!!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;}catch(e){}
      element.classList?.add?.('worka-anchor-flash');
      setTimeout(()=>{try{element.classList?.remove?.('worka-anchor-flash');}catch(e){}},reduced?2000:1200);
    }catch(e){}
  };
  const isActiveToggle=node=>{try{return node.getAttribute?.('aria-selected')==='true'||!!node.classList?.contains?.('active');}catch(e){return false;}};
  const pageCandidates=()=>{
    const list=[];
    try{
      const nodes=document.querySelectorAll('[role=tab],nav button,nav a,header button,[aria-selected]');
      for(const node of nodes){
        if(list.length>=12)break;
        if(node.closest?.('input,textarea,select,[contenteditable]'))continue;
        if(node.disabled||node.getAttribute?.('aria-disabled')==='true')continue;
        if(!shown(node))continue;
        const rect=node.getBoundingClientRect?.();if(rect&&!(rect.width>0&&rect.height>0))continue;
        list.push(node);
      }
    }catch(e){}
    return list;
  };
  let cancelReveal;
  function reveal(message) {
    cancelReveal?.();
    let cancelled=false;
    cancelReveal=()=>{cancelled=true;};
    const anchor=message.anchor||{};
    const reply=(found,pageChanged,confidence,rects)=>{if(cancelled)return;post({action:'reveal-result',requestId:message.requestId,frameGeneration:message.frameGeneration,
      result:{commentId:anchor.commentId,found,pageChanged,confidence,rects}});};
    const settle=(element,confidence,pageChanged)=>{
      if(cancelled)return;
      try{element.scrollIntoView?.({block:'center',inline:'nearest'});}catch(e){}
      flash(element);
      requestAnimationFrame(()=>{
        let rects=[];
        try{rects=[...element.getClientRects()].filter(visible).slice(0,8).map(box);}catch(e){}
        reply(true,pageChanged,confidence,rects);
      });
    };
    const first=locateTarget(anchor);
    if(first){settle(first.element,first.confidence,false);return;}
    const startedAt=Date.now();const candidates=pageCandidates();
    const hardDeadline=Math.min(typeof message.deadlineAt==='number'?message.deadlineAt-150:startedAt+2800,startedAt+2800);
    const active=candidates.find(isActiveToggle);
    let index=0,switched=false,done=false;
    const restorePoints=[];
    const restore=()=>{
      if(switched&&active){try{active.click();}catch(e){}}
      for(const point of restorePoints){try{point.el.scrollTop=point.top;}catch(e){}}
      if(!done){done=true;reply(false,false,'missing',[]);}
    };
    // Virtualized lists unmount offscreen rows, so identity lookups fail while the
    // target is scrolled out. Scan scrollable containers, re-locating per step.
    let boxes=null,bi=0;
    const offsets=new Map();
    const collect=()=>{
      const list=[];
      try{
        const root=document.scrollingElement||document.documentElement;
        if(root&&root.scrollHeight>root.clientHeight+40)list.push(root);
        const all=document.querySelectorAll('*');
        for(let i=0;i<all.length&&list.length<8;i++){const el=all[i];if(el===root)continue;
          try{if(el.scrollHeight>el.clientHeight+40){const style=getComputedStyle(el);if(style&&(style.overflowY==='auto'||style.overflowY==='scroll'))list.push(el);}}catch(e){}
        }
      }catch(e){}
      return list;
    };
    const scan=()=>{
      if(done||cancelled)return;
      if(Date.now()>hardDeadline){restore();return;}
      if(!boxes)boxes=collect();
      if(bi>=boxes.length){restore();return;}
      const el=boxes[bi];
      if(!offsets.has(el)){restorePoints.push({el,top:el.scrollTop});offsets.set(el,0);}
      el.scrollTop=offsets.get(el);
      requestAnimationFrame(()=>requestAnimationFrame(()=>{
        if(done||cancelled)return;
        const hit=locateTarget(anchor);
        if(hit){done=true;settle(hit.element,hit.confidence,true);return;}
        offsets.set(el,offsets.get(el)+Math.max(80,(el.clientHeight||200)*0.85));
        if(offsets.get(el)>=el.scrollHeight)bi++;
        scan();
      }));
    };
    const step=()=>{
      if(done||cancelled)return;
      if(Date.now()>hardDeadline||index>=candidates.length){scan();return;}
      const candidate=candidates[index++];
      if(candidate===active){step();return;}
      try{candidate.click();switched=true;}catch(e){step();return;}
      requestAnimationFrame(()=>requestAnimationFrame(()=>{
        if(done||cancelled)return;
        const hit=locateTarget(anchor);
        if(hit){done=true;settle(hit.element,hit.confidence,true);}
        else step();
      }));
    };
    step();
  }
  // Anchors seen by the latest resolve stay tracked; scroll frames re-resolve
  // and push them so the host positions markers without a request round trip.
  let tracked=new Map(),trackedGeneration='',lastPushed=new Map();
  const sameRects=(a,b)=>{
    if(a.length!==b.length)return false;
    for(let i=0;i<a.length;i++){
      const r=a[i],s=b[i];
      if(r.x!==s.x||r.y!==s.y||r.width!==s.width||r.height!==s.height)return false;
    }
    return true;
  };
  const sameResult=(a,b)=>!!a&&!!b&&a.confidence===b.confidence&&sameRects(a.rects,b.rects);
  globalThis.addEventListener('message',event=>{
    const m=event.data;
    if(event.source!==parentWindow||(targetOrigin!=='*'&&event.origin!==targetOrigin)||m?.bridge!=='dsh-workbench-parent'||m.version!==${IFRAME_BRIDGE_VERSION}||m.token!==token)return;
    if(m.kind==='notification'&&m.method==='ui.surfaceActive'&&m.params?.active===false){cancelReveal?.();return;}
    if(m.kind!=='annotation')return;
    if(typeof m.requestId!=='string'||m.requestId.length>200||typeof m.frameGeneration!=='string'||m.frameGeneration.length>200||Date.now()>m.deadlineAt)return;
    if(m.action==='probe')probe(m);
    else if(m.action==='resolve'&&Array.isArray(m.anchors)){
      for(const anchor of m.anchors.slice(0,50))if(anchor&&typeof anchor.commentId==='string')tracked.set(anchor.commentId,anchor);
      if(tracked.size>150){
        tracked=new Map([...tracked].slice(-150));
        for(const key of lastPushed.keys())if(!tracked.has(key))lastPushed.delete(key);
      }
      trackedGeneration=m.frameGeneration;
      const results=m.anchors.slice(0,50).map(resolveOne);
      for(const res of results)lastPushed.set(res.commentId,res);
      post({action:'resolve-result',requestId:m.requestId,frameGeneration:m.frameGeneration,results});
    }
    else if(m.action==='reveal'&&m.anchor&&typeof m.anchor.commentId==='string'&&m.anchor.commentId.length<=200)reveal(m);
  });
  const editable=target=>target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])');
  let rightPointer;
  const gesture=(phase,event)=>post({action:'gesture',phase,capturedAt:Date.now()-Math.max(0,typeof event.timeStamp==='number'&&event.timeStamp<=performance.now()?performance.now()-event.timeStamp:0),point:{x:event.clientX||0,y:event.clientY||0}});
  globalThis.addEventListener('pointerdown',event=>{
    cancelReveal?.();
    if(event.button===0){post({action:'outside-press'});return;}
    if(event.button!==2||event.defaultPrevented||event.shiftKey||editable(event.target))return;
    event.preventDefault();rightPointer=event.pointerId;
    event.target?.setPointerCapture?.(event.pointerId);gesture('start',event);
  });
  globalThis.addEventListener('pointermove',event=>{
    if(rightPointer!==event.pointerId)return;
    if(!(event.buttons&2)){rightPointer=undefined;gesture('cancel',event);return;}
    gesture('move',event);
  });
  globalThis.addEventListener('pointerup',event=>{
    if(rightPointer!==event.pointerId||event.button!==2)return;
    rightPointer=undefined;gesture('end',event);
  });
  globalThis.addEventListener('pointercancel',event=>{
    if(rightPointer!==event.pointerId)return;rightPointer=undefined;gesture('cancel',event);
  });
  globalThis.addEventListener('keydown',event=>{if(event.key==='Escape'&&rightPointer!==undefined){rightPointer=undefined;gesture('cancel',{});event.preventDefault();}});
  globalThis.addEventListener('blur',()=>{if(rightPointer!==undefined){rightPointer=undefined;gesture('cancel',{});}});
  globalThis.addEventListener('contextmenu',event=>{
    if(!event.defaultPrevented&&!event.shiftKey&&!editable(event.target))event.preventDefault();
  });
  let pending=false,forceChange=false;
  const scheduleChange=force=>{if(force)forceChange=true;if(pending)return;pending=true;requestAnimationFrame(()=>{pending=false;
    const forced=forceChange;forceChange=false;
    if(forced){
      post({action:'content-change',viewport:{width:innerWidth,height:innerHeight},scroll:{x:scrollX,y:scrollY}});
      if(tracked.size){
        const results=[...tracked.values()].map(resolveOne);
        for(const res of results)lastPushed.set(res.commentId,res);
        post({action:'anchors-moved',frameGeneration:trackedGeneration,results});
      }
      return;
    }
    if(!tracked.size){post({action:'content-change',viewport:{width:innerWidth,height:innerHeight},scroll:{x:scrollX,y:scrollY}});return;}
    const results=[];
    let moved=false;
    for(const anchor of tracked.values()){
      const res=resolveOne(anchor);
      results.push(res);
      if(!sameResult(lastPushed.get(res.commentId),res)){
        lastPushed.set(res.commentId,res);
        moved=true;
      }
    }
    if(moved)post({action:'anchors-moved',frameGeneration:trackedGeneration,results});
  });};
  const change=()=>scheduleChange(true);
  globalThis.addEventListener('scroll',change,true);
  globalThis.addEventListener('resize',change);
  (typeof document!=='undefined'&&typeof document?.addEventListener==='function'?document:globalThis).addEventListener('load',event=>{
    const target=event?.target;
    if(target?.tagName==='IFRAME')loadedFrames.set(target,target.getAttribute?.('src')||'');
    scheduleChange(false);
  },true);
  const observedAttrs=['class','style','hidden','open','id','src','data-worka-anchor','data-worka-item'];
  const isHelperNode=node=>Boolean(node&&(node.id==='worka-anchor-flash-style'||node.tagName==='SCRIPT'||node.parentElement?.id==='worka-anchor-flash-style'));
  const relevantMutation=r=>{
    if(!r||isHelperNode(r.target))return false;
    if(r.type==='attributes')return !r.attributeName||observedAttrs.includes(r.attributeName);
    if(r.type==='childList'){
      const nodes=[...(r.addedNodes||[]),...(r.removedNodes||[])];
      return !nodes.length||nodes.some(n=>!isHelperNode(n));
    }
    return true;
  };
  try{
    if(typeof MutationObserver==='function'&&document?.documentElement){
      new MutationObserver(records=>{
        if(tracked.size&&(!Array.isArray(records)||records.some(relevantMutation)))scheduleChange(false);
      }).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:observedAttrs});
    }
  }catch(e){}
})();
</script>`;
