// Recognizable names with distinctive spellings. Short homographs are checked only in context.
export const standardSpellings=[
  'arXiv','NeurIPS','GitHub','PyTorch','OpenCV','ResNet','ImageNet','Hypersim','nuScenes',
  'ARKitScenes','ScanNet','TAP-Vid','TAPVid-3D','VimoTracker','PokeVIO','VBench',
  'DINOv3','MonoManiac','WildTrack3D','AnyContrast','SADrift','GeoCompass','ActRefiner',
  'OctGrow','Program2Video','HanToken','EgoRecall','EgoMax3D','MimicPhys','RoomActor',
  'LoopMap','Degrade3D','BeyondContact','SimNet','CODaC','WaDi','MoE','IoU','mIoU',
  'PnP','RANSAC','DiT','NFE','AbsRel','nDCG'
];
const lookup=new Map(standardSpellings.map(name=>[name.toLowerCase(),name]));
const word=/[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*/g;
const protectedText=/```[\s\S]*?```|`[^`\n]*`|https?:\/\/[^\s)）<>]+|\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|“[^”\n]*”/g;

export function checkNameCasing(text,item){
  const originalTitle=item.en||'';
  const ownPaper=originalTitle==='Looped Foundation Transformer for Video Geometry';
  const titleNames=new Map();
  if(['paper','classic'].includes(item.kind)){
    for(const [token] of originalTitle.matchAll(word)){
      if(/[a-z][A-Z]/.test(token))titleNames.set(token.toLowerCase(),token);
    }
  }
  for(const [token] of text.replace(protectedText,' ').matchAll(word)){
    // Match a hyphenated dataset in full, then examine components of compound names such as ResNet-50.
    const parts=(lookup.has(token.toLowerCase())||titleNames.has(token.toLowerCase()))?[token]:token.split('-');
    for(const part of parts){
      let expected=lookup.get(part.toLowerCase())||titleNames.get(part.toLowerCase());
      if(ownPaper && part.toLowerCase()==='loft')expected='LoFT';
      if(expected && part!==expected)return '“'+part+'”应写作“'+expected+'”';
    }
  }
  return null;
}
