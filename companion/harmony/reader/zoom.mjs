import { button } from '../../reader/ui.mjs';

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

function glide(dx,dy,ratio,height) {
  const transform=(x,y,s)=>`translate3d(${x}px,${y}px,0) scale(${s})`;
  const start=transform(dx,dy,ratio);
  if (Math.abs(dy)>height*2.4) {
    // Don't rush through unloaded pages. Leave the old page in place at
    // frame zero, then change position only at the transparent midpoint.
    const drift=Math.sign(dy)*height*.09;
    return [
      {transform:start,opacity:1},
      {transform:transform(dx,dy-drift,ratio),opacity:0,offset:.4},
      {transform:transform(0,drift,1),opacity:0,offset:.4},
      {transform:'none',opacity:1},
    ];
  }
  if (ratio===1) return [{transform:start},{transform:'none'}];
  // Equal fractional changes in magnification feel even. Let the compositor
  // interpolate the samples, keeping the target on a straight path.
  return Array.from({length:13},(_,i)=>{
    const t=1-i/12;
    return {transform:transform(dx*t,dy*t,ratio**t)};
  });
}

// Keep layout, PDF page virtualization, and ink rasters stable during a pinch.
// Preview with a single composited transform and commit CSS zoom on release.
export function paperZoom(flow,stack,ink,detail) {
  let scale=1, pinch, pan, frame, inset=0, motion, wheelTimer;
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
    stack.style.transformOrigin='';
    flow.classList.remove('gliding');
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
  function commit(next,point,x,y,focus=false,ms=0) {
    const animate=ms>0 && !reduced.matches;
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
      if (ratio!==1 || Math.abs(dx)+Math.abs(dy)>1/scale) {
        const frames=glide(dx,dy,ratio,flow.clientHeight/scale);
        // The final layout is measurable now, before the inverse transform.
        // Render that target once, never the transient sizes in between.
        if (ratio<=1) detail?.update(false);
        else detail?.pause();
        flow.classList.add('gliding');
        stack.style.transformOrigin=`${point.x}px ${point.y+shift}px`;
        const animation=stack.animate(frames,{duration:ms,easing:'cubic-bezier(.33,0,.25,1)'});
        motion={width:after.width,animation};
        animation.onfinish=()=>{ if (motion?.animation===animation) settled(); };
        return;
      }
    }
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
    detail?.pause();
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
    if (!cancel) commit(snap(next),point,last.x,last.y);
    else settled();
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
    flow.classList.remove('gliding');
    stack.style.transformOrigin='';
    finish(true);
    inset=0;
    stack.style.paddingBlock='';
  }
  return {reset,planCenter,cancel,interrupt,startPinch,scalePinch,endPinch,
    get scale(){return scale;},get moving(){return !!pinch || !!motion;},get centered(){return inset>0;}};
}
