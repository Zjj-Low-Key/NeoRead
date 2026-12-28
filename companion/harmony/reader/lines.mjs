// Work in viewport pixels: page-normalized x/y use different scales. Keep
// separate runs across a column gutter even if their baselines coincide.
export function lineRects(rects, maxGapInHeights=.8) {
  const lines=[];
  for (const r of rects) {
    if (r.right<=r.left || r.bottom<=r.top) continue;
    const height=r.bottom-r.top;
    const line=lines.findLast(l=>{
      const overlap=Math.min(l.bottom,r.bottom)-Math.max(l.top,r.top);
      const gap=Math.max(l.left-r.right,r.left-l.right);
      return overlap>=.5*Math.min(l.height,height) && gap<=maxGapInHeights*Math.max(l.height,height);
    });
    if (line) {
      line.left=Math.min(line.left,r.left); line.right=Math.max(line.right,r.right);
      line.top=Math.min(line.top,r.top); line.bottom=Math.max(line.bottom,r.bottom);
      line.height=line.bottom-line.top;
    } else lines.push({left:r.left,right:r.right,top:r.top,bottom:r.bottom,height});
  }
  // Meet halfway in the leading, without filling the unused end of a line.
  for (let i=1;i<lines.length;i++) {
    const a=lines[i-1], b=lines[i], gap=b.top-a.bottom;
    if (gap>0 && gap<.45*Math.min(a.height,b.height) && a.left<b.right && a.right>b.left) {
      a.bottom=b.top=(a.bottom+b.top)/2;
    }
  }
  return lines;
}
