// Keep historical vote vectors and bookmarked filters usable after editorial renames.
const names=new Map([
  ['在线点跟踪','online 点跟踪'],['前馈重建','feed-forward 重建'],['前馈模型','feed-forward 模型'],
  ['前馈 3DGS','feed-forward 3DGS'],['前馈渲染','feed-forward 渲染'],['跨骨干','跨 backbone'],['混合专家','MoE']
]);
const oldNames=new Map([...names].map(([old,name])=>[name.toLowerCase(),old]));
export const legacyTag=tag=>oldNames.get(tag.trim().toLowerCase())||tag;
