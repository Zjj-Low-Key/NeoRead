import { button } from '../../reader/ui.mjs';

const limit=value=>Math.max(.6,Math.min(4,value));
function measure([a,b],rect) {
  return { x:(a.clientX+b.clientX)/2-rect.left, y:(a.clientY+b.clientY)/2-rect.top,
    distance:Math.max(1,Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)) };
}

// Keep layout, PDF page virtualization, and ink rasters stable during a pinch.
// Preview with a single composited transform and commit CSS zoom on release.
export function paperZoom(flow,stack,ink) {
  let scale=1, pinch, pan, frame, inset=0, motion, wheelTimer;
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const reset=button('100%',()=>{
    const x=flow.clientWidth/2, y=flow.clientHeight/2;
    interrupt();
    commit(1,anchor(x,y),x,y,false,'smooth');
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
    stack.style.transformOrigin='';
    flow.dispatchEvent(new Event('scroll'));
  }
  function interrupt() {
    if (pinch?.input==='wheel') finish();
    if (!motion) return;
    // Keep the point under the finger stable when a pan or pinch takes over.
    const box=stack.getBoundingClientRect(), view=flow.getBoundingClientRect();
    const shown=scale*box.width/motion.width;
    const point={x:(view.left-box.left)/shown,y:(view.top-box.top)/shown};
    motion.animation.cancel();
    commit(shown,point,0,0,inset>0);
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
  function commit(value,point,x,y,focus=false,behavior='instant') {
    const next=Math.abs(value-1)<.025 ? 1 : value;
    const animate=behavior==='smooth' && !reduced.matches;
    const before=animate && stack.getBoundingClientRect();
    const ratio=scale/next;
    // Leave room to center even the first and last sentence. Offsets in the
    // stack (including page navigation) include this temporary padding.
    const padding=focus ? flow.clientHeight/(2*next) : 0;
    const shift=padding-inset;
    if (shift) {
      inset=padding;
      stack.style.paddingBlock=inset ? inset+'px' : '';
    }
    scale=next;
    stack.style.zoom=scale;
    reset.textContent=Math.round(scale*100)+'%';
    reset.hidden=scale===1;
    flow.scrollTo({left:point.x*scale-x,top:(point.y+shift)*scale-y,behavior:'instant'});
    if (animate) {
      // Lay out the final zoom once. Invert the move in stack-local units
      // (CSS zoom also scales translations), then glide to the sharp layout.
      const after=stack.getBoundingClientRect();
      const dx=(before.left-after.left)/scale+point.x*(ratio-1);
      const dy=(before.top-after.top)/scale+point.y*(ratio-1)-shift;
      const span=flow.clientHeight/scale;
      if (ratio!==1 || Math.abs(dx)+Math.abs(dy)>1/scale) {
        const distance=Math.abs(dy)>span*2 ? Math.sign(dy)*span : dy;
        stack.style.transformOrigin=`${point.x}px ${point.y+shift}px`;
        const animation=stack.animate([
          {transform:`translate3d(${dx}px,${distance}px,0) scale(${ratio})`},
          {transform:'none'},
        ],{duration:240,easing:'cubic-bezier(.333,1,.667,1)'});
        motion={width:after.width,animation};
        animation.onfinish=()=>{ if (motion?.animation===animation) settled(); };
        return;
      }
    }
    settled();
  }
  function center(rect,behavior,maxWidth) {
    const view=flow.getBoundingClientRect();
    let next=scale;
    if (maxWidth && rect.width>0) {
      const fit=limit(scale*Math.min(flow.clientWidth-32,maxWidth)/rect.width);
      if (Math.abs(fit-scale)>scale*.05 || rect.width>flow.clientWidth-8) next=fit;
    }
    const point=anchor(rect.left-view.left+rect.width/2,rect.top-view.top);
    const y=Math.max(0,(flow.clientHeight-rect.height*next/scale)/2);
    commit(next,point,flow.clientWidth/2,y,true,behavior);
  }
  function preview() {
    frame=0;
    const {start,last,next}=pinch;
    stack.style.transform=`translate3d(${(last.x-start.x)/scale}px,${(last.y-start.y)/scale}px,0) scale(${next/scale})`;
  }
  function startPinch(x,y,input='trackpad') {
    if (!ink.acceptTouch() || pan || (pinch && pinch.input!=='wheel')) return false;
    interrupt();
    const rect=flow.getBoundingClientRect();
    setup(rect,{x:x-rect.left,y:y-rect.top},input);
    return true;
  }
  function setup(rect,start,input) {
    const point=anchor(start.x,start.y);
    pinch={rect,start,point,last:start,next:scale,input};
    stack.style.transformOrigin=`${point.x}px ${point.y}px`;
    stack.style.willChange='transform';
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
    stack.style.transform=stack.style.transformOrigin=stack.style.willChange='';
    if (!cancel) commit(next,point,last.x,last.y);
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
    motion?.animation.cancel();
    motion=undefined;
    stack.style.transformOrigin='';
    finish(true);
    inset=0;
    stack.style.paddingBlock='';
  }
  return {reset,center,cancel,interrupt,startPinch,scalePinch,endPinch,
    get scale(){return scale;},get moving(){return !!pinch || !!motion;},get centered(){return inset>0;}};
}
