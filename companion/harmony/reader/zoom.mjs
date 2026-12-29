import { button, el } from '../../reader/ui.mjs';

// Map the current page's reading line, not a percentage of the whole
// document: unmounted pages still have estimated heights on both sides.
export function linkedScrollTop(source,target,index,line) {
  function boundary({port,stack,zoom},i) {
    if (!i) return 0;
    const end=port.scrollHeight-port.clientHeight;
    if (i===stack.children.length) return end;
    return Math.max(0,Math.min(end,stack.children[i].offsetTop*zoom.scale-port.clientHeight*line));
  }
  const start=boundary(source,index), end=boundary(source,index+1);
  const from=boundary(target,index), to=boundary(target,index+1);
  if (source.port.scrollTop<=0) return 0;
  if (source.port.scrollTop>=source.port.scrollHeight-source.port.clientHeight) return target.port.scrollHeight-target.port.clientHeight;
  const progress=end>start ? Math.min(1,Math.max(0,(source.port.scrollTop-start)/(end-start))) : 0;
  return from+(to-from)*progress;
}

export function middleScrollSpeed(distance) {
  return Math.sign(distance)*Math.min(2,Math.max(0,Math.abs(distance)-8)/100);
}

export function middleScroll(panes,ink) {
  let session, frame, origin, port, dismissClick=false;
  function stop() {
    if (!session) return;
    session.abort();
    cancelAnimationFrame(frame);
    frame=0;
    origin.remove();
    panes.classList.remove('middle-scrolling');
    session=origin=port=undefined;
  }
  function scrollPane(event) {
    if (event.target.closest('button,a,input,textarea,select,label,summary,[contenteditable],[role=button],[role=link],[role=textbox],[role=dialog]')) return;
    const flow=event.target.closest('.flow');
    if (flow && (flow.scrollHeight>flow.clientHeight || flow.scrollWidth>flow.clientWidth)) return flow;
  }
  function start(event) {
    dismissClick=false;
    if (session) {
      if (event.pointerType==='mouse' && scrollPane(event)) {
        event.preventDefault();
        dismissClick=event.button===0;
      }
      stop();
      return;
    }
    if (event.button!==1 || event.defaultPrevented || event.pointerType!=='mouse' || !ink.acceptTouch() || panes.querySelector('.pinching')) return;
    const flow=scrollPane(event);
    if (!flow) return;
    event.preventDefault();
    port=flow;
    const {clientX:x,clientY:y}=event;
    origin=el('div','middle-origin');
    origin.setAttribute('aria-hidden','true');
    origin.style.left=x+'px'; origin.style.top=y+'px';
    panes.append(origin);
    panes.classList.add('middle-scrolling');
    let vx=0,vy=0,dx=0,dy=0,last;
    function tick(now) {
      const elapsed=Math.min(50,Math.max(0,now-last));
      last=now;
      dx+=vx*elapsed; dy+=vy*elapsed;
      if (Math.abs(dx)>=1 || Math.abs(dy)>=1) {
        flow.scrollBy({left:Math.trunc(dx),top:Math.trunc(dy),behavior:'instant'});
        dx%=1; dy%=1;
      }
      frame=requestAnimationFrame(tick);
    }
    session=new AbortController();
    const options={capture:true,signal:session.signal};
    window.addEventListener('pointermove',move=>{
      if (move.pointerType!=='mouse') return;
      vx=flow.scrollWidth>flow.clientWidth ? middleScrollSpeed(move.clientX-x) : 0;
      vy=flow.scrollHeight>flow.clientHeight ? middleScrollSpeed(move.clientY-y) : 0;
      if (!vx && !vy) { cancelAnimationFrame(frame); frame=0; }
      else if (!frame) { last=performance.now(); frame=requestAnimationFrame(tick); }
    },options);
    window.addEventListener('pointerdown',press=>{
      if (!panes.contains(press.target)) stop();
    },options);
    window.addEventListener('keydown',e=>{
      if (e.key==='Escape') { e.preventDefault(); stop(); }
    },options);
    window.addEventListener('wheel',stop,{...options,passive:true});
    window.addEventListener('blur',stop,{signal:session.signal});
  }
  function click(event) {
    // A primary click that ends auto-scroll must not also center a sentence.
    if (dismissClick && event.detail) {
      dismissClick=false;
      event.stopPropagation();
    }
  }
  const auxiliary=e=>{ if (e.button===1 && scrollPane(e)) e.preventDefault(); };
  panes.addEventListener('pointerdown',start);
  panes.addEventListener('click',click,true);
  panes.addEventListener('auxclick',auxiliary);
  return {stop,get port(){return port;},dispose(){
    stop();
    panes.removeEventListener('pointerdown',start);
    panes.removeEventListener('click',click,true);
    panes.removeEventListener('auxclick',auxiliary);
  }};
}

const limit=value=>Math.max(.6,Math.min(4,value));
const snap=value=>Math.abs(value-1)<.025 ? 1 : value;
function measure([a,b],rect) {
  return { x:(a.clientX+b.clientX)/2-rect.left, y:(a.clientY+b.clientY)/2-rect.top,
    distance:Math.max(1,Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)) };
}

// Distances are in pane lengths. One doubling counts like a one-pane pan.
function duration(dx,dy,ratio) {
  const travel=Math.hypot(dx,dy,Math.log2(ratio));
  return Math.round(190+190*Math.sqrt(Math.min(2.4,travel)));
}

// The layout stays put. Move the same point in the painted stack from the
// old pane coordinates to the new ones, including when a pinch takes over.
function transform(scale,next,point,dx,dy) {
  const base=Math.min(1,scale);
  const x=(dx+point.x*(scale-next))/base;
  const y=(dy+point.y*(scale-next))/base;
  return `translate3d(${x}px,${y}px,0) scale(${next/base})`;
}

// ArkWeb pre-rasterizes scale keyframes at their largest size. Use the
// shared animation timeline for easing, but sample zoom like a live pinch.
function glide(stack,ms,scale,next,point,dx,dy,height) {
  const far=Math.abs(dy)>height*2.4;
  const frames=far ? [{opacity:1},{opacity:0,offset:.4},{opacity:1}] : [];
  const animation=stack.animate(frames,{duration:ms,easing:'cubic-bezier(.33,0,.25,1)',fill:'forwards'});
  function advance() {
    const t=animation.effect.getComputedTiming().progress;
    if (t==null) return;
    let p=t, drift=0;
    if (far) {
      p=t<.4 ? 0 : 1;
      drift=Math.sign(dy)*height*.09*(t-p)/(p ? .6 : .4);
    }
    stack.style.transform=transform(scale,scale*(next/scale)**p,point,dx*p,dy*p+drift);
    if (t<1) requestAnimationFrame(advance);
  }
  requestAnimationFrame(advance);
  return animation;
}
export function paperZoom(flow,stack,ink,detail) {
  let scale=1, pinch, pan, frame, inset=0, centered=false, motion, wheelTimer;
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const reset=button('100%',()=>{
    const x=flow.clientWidth/2, y=flow.clientHeight/2;
    interrupt();
    commit(1,anchor(x,y),x,y,false,duration(0,0,scale));
  },{style:'zoom-reset'});
  reset.hidden=true;
  reset.title='恢复适宽';
  reset.setAttribute('aria-label','恢复适宽');
  function anchor(x,y) {
    const margin=Math.max(0,flow.clientWidth*(1-scale)/2);
    return {x:(flow.scrollLeft+x-margin)/scale,y:(flow.scrollTop+y)/scale};
  }
  function settled() {
    motion=undefined;
    flow.classList.remove('gliding');
    flow.dispatchEvent(new Event('scroll'));
  }
  function interrupt() {
    if (pinch?.input==='wheel') finish();
    if (!motion) return;
    // Keep the point under the finger stable when a pan or pinch takes over.
    const box=stack.getBoundingClientRect(), view=flow.getBoundingClientRect();
    const shown=limit(box.width/stack.offsetWidth);
    const point={x:(view.left-box.left)/shown,y:(view.top-box.top)/shown};
    motion.cancel();
    commit(shown,point,0,0,centered);
  }
  flow.addEventListener('pointerdown',interrupt,{capture:true});
  // Some keyboards send pinch as Ctrl+wheel rather than a native axis.
  flow.addEventListener('wheel',event=>{
    if (!event.ctrlKey) { interrupt(); return; }
    event.preventDefault();
    if (pinch?.input!=='wheel' && !startPinch(event.clientX,event.clientY,'wheel')) return;
    const unit=event.deltaMode===1 ? 16 : event.deltaMode===2 ? flow.clientHeight : 1;
    scalePinch(pinch.next/scale*Math.exp(-event.deltaY*unit*.01));
    clearTimeout(wheelTimer);
    wheelTimer=setTimeout(()=>finish(),120);
  },{passive:false});
  function commit(next,point,x,y,focus=false,ms=0) {
    const width=flow.clientWidth, height=flow.clientHeight;
    if (ms>0 && !reduced.matches) {
      const margin=Math.max(0,width*(1-scale)/2);
      const left=Math.max(0,Math.min(width*(next-1),point.x*next-x));
      const dx=point.x*next-left+Math.max(0,width*(1-next)/2)-margin+flow.scrollLeft-point.x*scale;
      let dy=y+flow.scrollTop-point.y*scale;
      if (!focus) {
        // Reset can land at either edge of a document without focus padding.
        const end=Math.max(0,(stack.offsetHeight-2*inset)*next-height);
        const top=(point.y-inset)*next-y;
        dy+=top-Math.max(0,Math.min(end,top));
      }
      if (next!==scale || Math.abs(dx)+Math.abs(dy)>1) {
        detail?.pause();
        flow.classList.add('gliding');
        const animation=glide(stack,ms,scale,next,point,dx,dy,height);
        motion=animation;
        animation.onfinish=()=>{
          if (motion!==animation) return;
          animation.cancel();
          commit(next,point,x,y,focus);
        };
        return;
      }
    }
    // Adding padding moves every page. Only do that at the document edges.
    centered=focus;
    const contentHeight=stack.offsetHeight-2*inset;
    const target=point.y-inset;
    const half=height/(2*next);
    const padding=focus && Math.min(target,contentHeight-target)<half ? half : 0;
    const shift=padding-inset;
    if (shift) {
      inset=padding;
      stack.style.paddingBlock=inset ? inset+'px' : '';
    }
    // A transform extends native scroll bounds without resizing text and
    // ink on every page. Only shrinking below fit needs smaller layout bounds.
    scale=next;
    stack.style.zoom=scale<1 ? scale : '';
    stack.style.transform=scale>1 ? `scale(${scale})` : '';
    const label=Math.round(scale*100)+'%';
    if (reset.textContent!==label) reset.textContent=label;
    reset.hidden=scale===1;
    // With a composited transform, scrollTo can still see the smaller
    // overflow of the last preview frame. Reserve the new bounds until
    // native scrolling takes over, without resizing any page.
    if (scale>1) {
      stack.style.marginRight=width*(scale-1)+'px';
      stack.style.marginBottom=(contentHeight+2*inset)*(scale-1)+'px';
    }
    flow.scrollTo({left:point.x*scale-x,top:(point.y+shift)*scale-y,behavior:'instant'});
    stack.style.marginRight=stack.style.marginBottom='';
    settled();
  }
  function planCenter(rect,maxWidth) {
    const view=flow.getBoundingClientRect();
    let next=scale;
    if (maxWidth && rect.width>0) {
      const fit=limit(scale*Math.min(flow.clientWidth-32,maxWidth)/rect.width);
      if (Math.abs(fit-scale)>scale*.05 || rect.width>flow.clientWidth-8) next=snap(fit);
    }
    const x=flow.clientWidth/2;
    const height=flow.clientHeight;
    const half=Math.min(rect.height/2,height*scale/(2*next));
    const fromX=rect.left-view.left+rect.width/2, fromY=rect.top-view.top+half;
    const point=anchor(fromX,fromY);
    return {
      ms:duration((fromX-x)/flow.clientWidth,(fromY-height/2)/height,scale/next),
      run:ms=>commit(next,point,x,height/2,true,ms),
    };
  }
  function preview() {
    frame=0;
    const {start,last,next,point}=pinch;
    stack.style.transform=transform(scale,next,point,last.x-start.x,last.y-start.y);
  }
  function startPinch(x,y,input='trackpad') {
    if (!ink.acceptTouch() || pan || (pinch && pinch.input!=='wheel')) return false;
    interrupt();
    const rect=flow.getBoundingClientRect();
    setup(rect,{x:x-rect.left,y:y-rect.top},input);
    return true;
  }
  function setup(rect,start,input) {
    detail?.pause();
    const point=anchor(start.x,start.y);
    pinch={rect,start,point,last:start,next:scale,input};
    flow.classList.add('pinching');
  }
  function scalePinch(ratio) {
    if (!pinch || !(ratio>0)) return;
    pinch.next=limit(scale*ratio);
    if (!frame) frame=requestAnimationFrame(preview);
  }
  function endPinch(cancel) {
    if (pinch?.input==='trackpad') finish(cancel);
  }
  function finish(cancel=false) {
    clearTimeout(wheelTimer);
    pan=undefined;
    if (!pinch) return;
    cancelAnimationFrame(frame); frame=0;
    const {next,last,point}=pinch;
    pinch=undefined;
    flow.classList.remove('pinching');
    if (!cancel) commit(snap(next),point,last.x,last.y);
    else {
      stack.style.transform=scale>1 ? `scale(${scale})` : '';
      settled();
    }
  }
  function begin(event) {
    const touches=Array.from(event.touches).filter(t=>flow.contains(t.target));
    const wasPinching=!!pinch;
    finish();
    if (!ink.acceptTouch()) return;
    if (touches.length===2) {
      if (event.cancelable) event.preventDefault();
      const rect=flow.getBoundingClientRect();
      setup(rect,measure(touches,rect),'touch');
    } else if (touches.length===1 && (wasPinching || flow.closest('.writing'))) {
      const {clientX:x,clientY:y}=touches[0];
      pan={x,y};
    }
  }
  flow.addEventListener('touchstart',begin,{passive:false});
  flow.addEventListener('touchend',begin);
  flow.addEventListener('touchcancel',()=>finish(true));
  flow.addEventListener('touchmove',event=>{
    if (!pan && !pinch) return;
    if (!ink.acceptTouch()) { finish(true); return; }
    if (event.cancelable) event.preventDefault();
    if (pinch) {
      const touches=Array.from(event.touches).filter(t=>flow.contains(t.target));
      if (touches.length!==2) return;
      pinch.last=measure(touches,pinch.rect);
      scalePinch(pinch.last.distance/pinch.start.distance);
    } else {
      const touch=Array.from(event.touches).find(t=>flow.contains(t.target));
      if (!touch) return;
      const {clientX:x,clientY:y}=touch;
      flow.scrollBy(pan.x-x,pan.y-y);
      pan.x=x; pan.y=y;
    }
  },{passive:false});
  function cancel() {
    if (motion) {
      motion.cancel();
      stack.style.transform=scale>1 ? `scale(${scale})` : '';
      motion=undefined;
    }
    flow.classList.remove('gliding');
    finish(true);
    centered=false;
    inset=0;
    stack.style.paddingBlock='';
  }
  return {reset,planCenter,cancel,interrupt,startPinch,scalePinch,endPinch,
    get scale(){return scale;},get moving(){return !!pinch || !!motion;},get centered(){return centered;}};
}
