import { el } from '../../reader/ui.mjs';

// One budget for the whole reader, including the tile being drawn. Adjacent
// tiles overlap by a pixel so fractional CSS zoom cannot expose a seam.
const side=1024, capacity=20;

function collect(view,port,density,margin,wanted) {
  const rect=view.surface.getBoundingClientRect();
  const width=Math.round(rect.width*density);
  view.width=width>view.preview.width ? width : 0;
  if (!view.width) return;
  const ratio=width/rect.width, height=width*view.natural.height/view.natural.width;
  const l=(port.left-rect.left)*ratio, t=(port.top-rect.top)*ratio;
  const r=(port.right-rect.left)*ratio, b=(port.bottom-rect.top)*ratio;
  const firstX=Math.max(0,Math.floor((l-margin)/side)*side);
  const firstY=Math.max(0,Math.floor((t-margin)/side)*side);
  for (let y=firstY;y<Math.min(height,b+margin);y+=side) {
    for (let x=firstX;x<Math.min(width,r+margin);x+=side) {
      const visible=x<r && x+side>l && y<b && y+side>t;
      const distance=(x+side/2-(l+r)/2)**2+(y+side/2-(t+b)/2)**2;
      wanted.push({view,width,height,x,y,visible,distance,native:density===devicePixelRatio,key:`${view.page.pageNumber}:${width}:${x}:${y}`});
    }
  }
}

function draw(tile) {
  const {view,width,height,x,y}=tile;
  const left=Math.max(0,x-1), top=Math.max(0,y-1);
  const right=Math.min(width,x+side+1), bottom=Math.min(Math.ceil(height),y+side+1);
  const canvas=tile.canvas=el('canvas','pdf-detail');
  if (tile.native) canvas.classList.add('native-resolution');
  canvas.width=right-left; canvas.height=bottom-top;
  Object.assign(canvas.style,{left:100*left/width+'%',top:100*top/height+'%',
    width:100*canvas.width/width+'%',height:100*canvas.height/height+'%'});
  // PDF.js records normalized bounds including graphics-state dependencies
  // on the preview pass. Skip commands that cannot affect this tile.
  const boxes=view.page.recordedBBoxes;
  const x0=left/width,y0=top/height,x1=right/width,y1=bottom/height;
  const viewport=view.page.getViewport({scale:width/view.natural.width});
  return view.page.render({canvas,viewport,transform:[1,0,0,1,-left,-top],
    operationsFilter:boxes && (i=>!boxes.isEmpty(i) && boxes.minX(i)<=x1 && boxes.maxX(i)>=x0 &&
      boxes.minY(i)<=y1 && boxes.maxY(i)>=y0)});
}

export function pdfDetail(flow,report) {
  const pages=new Set(), cache=new Map();
  let queue=[], active, frame;
  function drop(tile) {
    cache.delete(tile.key);
    tile.canvas.remove();
    tile.canvas.width=0;
  }
  function stop() {
    if (!active) return;
    active.task.cancel();
    active.canvas.width=0;
    active=undefined;
  }
  function pause() {
    cancelAnimationFrame(frame);
    frame=0;
    queue.length=0;
    stop();
  }
  function add(surface,preview,page,natural) {
    const view={surface,preview,page,natural,width:0};
    pages.add(view);
    return ()=>{
      pages.delete(view);
      if (active?.view===view) stop();
      for (const tile of cache.values()) if (tile.view===view) drop(tile);
      queue=queue.filter(tile=>tile.view!==view);
      schedule();
    };
  }
  // Only start one tile per frame. Keep previous pixels until the viewport
  // is sharp, then detach them for reuse on return to the same column.
  function schedule() {
    if (active) return;
    if (!queue[0]?.visible) {
      for (const tile of cache.values()) {
        if (tile.view.width!==tile.width && tile.canvas.parentNode) tile.canvas.remove();
      }
    }
    if (!frame && queue.length) frame=requestAnimationFrame(pump);
  }
  async function pump() {
    frame=0;
    if (!queue.length) return;
    const tile=queue.shift();
    // Attaching an existing canvas can still upload a full texture in
    // ArkWeb. Give cache hits the same frame budget as a new render.
    const cached=cache.get(tile.key);
    if (cached) {
      cached.view.surface.append(cached.canvas);
      schedule();
      return;
    }
    if (cache.size>=capacity) drop(cache.values().next().value);
    active=tile;
    try {
      tile.task=draw(tile);
      await tile.task.promise;
      if (active!==tile) return;
      tile.task=undefined;
      tile.view.surface.append(tile.canvas);
      cache.set(tile.key,tile);
    } catch (error) {
      if (active!==tile) return;
      tile.canvas.width=0;
      queue.length=0;
      report(error);
    }
    active=undefined;
    schedule();
  }
  function update() {
    if (!pages.size) return;
    const port=flow.getBoundingClientRect();
    if (!port.width || !port.height) return;
    // Keep the raster scale independent of page clipping as pages enter view.
    const density=Math.min(devicePixelRatio,3840/Math.max(port.width,port.height),Math.sqrt(6e6/(port.width*port.height)));
    const wanted=[];
    for (const view of pages) collect(view,port,density,side/3,wanted);
    wanted.sort((a,b)=>b.visible-a.visible || a.distance-b.distance);
    if (wanted.length>capacity) wanted.length=capacity;
    if (active && !wanted.some(tile=>tile.key===active.key)) stop();
    queue=[];
    for (const tile of wanted) {
      const cached=cache.get(tile.key);
      if (cached) {
        if (!cached.canvas.parentNode) queue.push(tile);
        cache.delete(tile.key); cache.set(tile.key,cached);
      } else if (active?.key!==tile.key) queue.push(tile);
    }
    schedule();
  }
  return {add,update,pause};
}
