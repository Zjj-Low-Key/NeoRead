import { el } from '../../reader/ui.mjs';

// Render at screen density, but allocate only the visible rectangle plus a
// small panning margin. Never allocate a 4x full-page bitmap on the tablet.
function region(rect, port, previewWidth) {
  const left=Math.max(0,port.left-rect.left), top=Math.max(0,port.top-rect.top);
  const right=Math.min(rect.width,port.right-rect.left), bottom=Math.min(rect.height,port.bottom-rect.top);
  if (left>=right || top>=bottom) return;
  const w=right-left, h=bottom-top;
  // Reserve two pixels for rounding the crop outwards at both edges.
  const density=Math.min(devicePixelRatio,4094/Math.max(w,h),Math.sqrt(8e6/(w*h)));
  const width=Math.floor(rect.width*density);
  if (width<=previewWidth) return;
  const ratio=width/rect.width;
  return {width, height:rect.height*ratio, x:Math.floor(left*ratio), y:Math.floor(top*ratio),
    right:Math.ceil(right*ratio), bottom:Math.ceil(bottom*ratio)};
}

function covers(tile, view) {
  return tile && tile.width===view.width && tile.x<=view.x && tile.y<=view.y &&
    tile.right>=view.right && tile.bottom>=view.bottom;
}

export function pdfDetail(surface, preview, page, natural) {
  let current, pending;
  function cancel() {
    pending?.task.cancel();
    pending=undefined;
  }
  function clear() {
    cancel();
    if (!current) return;
    current.canvas.remove();
    current.canvas.width=0;
    current=undefined;
  }
  async function update(port) {
    const view=region(surface.getBoundingClientRect(),port,preview.width);
    if (!view) { clear(); return; }
    if (covers(pending,view)) return;
    cancel();
    if (covers(current,view)) return;
    const {width,height}=view;
    const padX=Math.min(96,Math.floor((4096-view.right+view.x)/2));
    const padY=Math.min(96,Math.floor((4096-view.bottom+view.y)/2));
    const x=Math.max(0,view.x-padX), y=Math.max(0,view.y-padY);
    const right=Math.min(width,view.right+padX), bottom=Math.min(Math.ceil(height),view.bottom+padY);
    const canvas=el('canvas','pdf-detail');
    canvas.width=right-x; canvas.height=bottom-y;
    canvas.style.left=`${100*x/width}%`; canvas.style.top=`${100*y/height}%`;
    canvas.style.width=`${100*canvas.width/width}%`; canvas.style.height=`${100*canvas.height/height}%`;
    const viewport=page.getViewport({scale:width/natural.width});
    const task=page.render({canvas,viewport,transform:[1,0,0,1,-x,-y]});
    pending={width,x,y,right,bottom,task};
    try {
      await task.promise;
    } catch (error) {
      if (pending?.task===task) {
        pending=undefined;
        throw error;
      }
      return;
    }
    if (pending?.task!==task) return;
    // Swap only after the new pixels are ready; keep text and ink intact.
    pending=undefined;
    clear();
    surface.append(canvas);
    current={width,x,y,right,bottom,canvas};
  }
  return {update,clear};
}
