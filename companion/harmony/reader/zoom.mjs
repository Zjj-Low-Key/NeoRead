import { button } from '../../reader/ui.mjs';

const limit=value=>Math.max(.6,Math.min(4,value));
function measure([a,b],rect) {
  return { x:(a.clientX+b.clientX)/2-rect.left, y:(a.clientY+b.clientY)/2-rect.top,
    distance:Math.max(1,Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)) };
}

// Keep layout, PDF page virtualization, and ink rasters stable during a pinch.
// Preview with a single composited transform and commit CSS zoom on release.
export function paperZoom(flow,stack,ink) {
  let scale=1, pinch, pan, frame, inset=0;
  const reset=button('100%',()=>{
    const x=flow.clientWidth/2, y=flow.clientHeight/2;
    commit(1,anchor(x,y),x,y);
  },{style:'zoom-reset'});
  reset.hidden=true;
  reset.title='恢复适宽';
  reset.setAttribute('aria-label','恢复适宽');
  function anchor(x,y) {
    const margin=Math.max(0,flow.clientWidth*(1-scale)/2);
    return {x:(flow.scrollLeft+x-margin)/scale,y:(flow.scrollTop+y)/scale};
  }
  function commit(value,point,x,y,focus=false,behavior='instant') {
    const next=Math.abs(value-1)<.025 ? 1 : value;
    // Leave room to center even the first and last sentence. Offsets in the
    // stack (including page navigation) include this temporary padding.
    const padding=focus ? flow.clientHeight/(2*next) : 0;
    const shift=padding-inset;
    if (shift) {
      inset=padding;
      stack.style.paddingBlock=inset ? inset+'px' : '';
      if (next===scale && behavior==='smooth') flow.scrollTop+=shift*scale;
    }
    if (next!==scale) behavior='instant';
    scale=next;
    stack.style.zoom=scale;
    reset.textContent=Math.round(scale*100)+'%';
    reset.hidden=scale===1;
    flow.scrollTo({left:point.x*scale-x,top:(point.y+shift)*scale-y,behavior});
    flow.dispatchEvent(new Event('scroll'));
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
  function finish(cancel=false) {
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
      const rect=flow.getBoundingClientRect(), start=measure(touches,rect);
      const point=anchor(start.x,start.y);
      pinch={rect,start,point,last:start,next:scale};
      stack.style.transformOrigin=`${point.x}px ${point.y}px`;
      stack.style.willChange='transform';
      flow.classList.add('pinching');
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
      pinch.next=limit(scale*pinch.last.distance/pinch.start.distance);
      if (!frame) frame=requestAnimationFrame(preview);
    } else {
      const touch=Array.from(event.touches).find(t=>flow.contains(t.target));
      if (!touch) return;
      const {clientX:x,clientY:y}=touch;
      flow.scrollBy(pan.x-x,pan.y-y);
      pan.x=x; pan.y=y;
    }
  },{passive:false});
  function cancel() {
    finish(true);
    inset=0;
    stack.style.paddingBlock='';
  }
  return {reset,center,cancel,get scale(){return scale;},get pinching(){return !!pinch;},get centered(){return inset>0;}};
}
