import {checkNameCasing,standardSpellings} from './name-casing.mjs';

export const terminologyGuide={
  scope:'适用于论文与经典的中文副标题、卡片摘要、扫读提要、正文、编辑图注，以及数学笔记和资讯中的技术表述。英文原题、原表、作者引文、公式、专名和来源保持原貌。',
  terms:{
    paradigms:['online','offline','causal tracking','feed-forward','zero-shot'],
    components:['backbone','head','patch token','register token','camera token','mask','valid mask','prompt','2D box prompt','identity shortcut','projection shortcut','MoE'],
    metrics:['NFE','IoU','ATE','PnP','1-bit'],
    operations:['tracker','2D tracker','mask tracking','forward pass（或前向传播）']
  },
  capitalization:{
    reference:'先从论文原题、摘要中首次命名或项目官网核对大小写。引用其他数据集或工具时，以该数据集或工具作者的正式命名为准。新名称在本篇术语表登记准确拼写，从副标题到正文、扫读、图注和标签逐字复用。',
    notation:'保留混合大小写与版本后缀，例如 LoFT、ResNet-50、mIoU、PnP、arXiv。全大写缩写按权威来源写，如 NFE、ATE。一般组件按语境小写，如 backbone、patch token；尊重原始英文标题的大小写。引用、公式变量、代码标识、路径、原表与单位有各自的书写约定。',
    examples:standardSpellings
  },
  firstUse:'中文写清动机、因果和操作。技术词保留论文采用的英文，首次出现时用一句短中文解释它做什么或测什么。示例：causal tracking（每次只看当前及历史帧）；NFE（求解器评估模型函数的次数）。区分 NFE 与采样步数。',
  consistency:'起稿时按本文建立术语对照，从卡片到结论复用同一名称。例如始终使用 patch token；几何直觉可以解释它对应哪块图像。区分 register token 与 camera token、identity shortcut 与 projection shortcut。保留已有通行译名，如各向同性近似。根据原意区分时间因果约束与因果推断，以及网络组件与日常词义。',
  review:'发布前逐篇检查标题、摘要、正文、扫读、图注与标签。将同一概念的异名放在一起复读，确保解释读得懂、原词可检索。提交校验会返回一部分可明确识别的错译及其所在字段。'
};

// Unambiguous editorial aliases. Explanations in parentheses and quoted material may use Chinese.
const aliases=new Map([
  ['恒等捷径','identity shortcut'],
  ['二维框点名','2D box prompt'],['多档三维框重叠门槛','3D IoU 阈值'],
  ['1 位视觉前端','1-bit 视觉前端'],['二维掩码跟踪','mask tracking'],
  ['有效掩膜','valid mask'],['等方近似','各向同性近似'],['因果跟踪','causal tracking'],
  ['视频扩散骨干','视频扩散 backbone'],['跨骨干','跨 backbone']
]);

export function checkTerminology(item,previous){
  const fields=i=>i?[
    ['title',i.title],['summary',i.summary],['signal',i.signal],
    ...(i.sections||[]).map(([heading,body])=>[heading,body]),
    ...Object.entries(i.scan||{}).map(([heading,v])=>['扫读·'+heading,[v.lead,...v.points].join('\n')]),
    ...(i.media||[]).map(m=>[m.label,[m.title,m.caption,m.alt].filter(Boolean).join('\n')])
  ]:[];
  const prior=new Map(fields(previous));
  const authored=fields(item);
  const matched=new Map(aliases);
  const article=authored.map(([,value])=>value).join('\n');
  if(/\bpatch token/i.test(article))matched.set('图块向量','patch token');
  if(/\bregister token/i.test(article))matched.set('汇总槽位','register token（核对所指组件）');
  const caseFields=i=>i?[...fields(i),['tags',(i.tags||[]).join(' ')],['source',i.source],
    ['章节标题',(i.sections||[]).map(s=>s[0]).join('\n')],
    ['阶段标题',(i.stages||[]).map(s=>s.title).join('\n')]]:[];
  const priorCase=new Map(caseFields(previous));
  for(const [field,body] of caseFields(item)){
    if(!body||body===priorCase.get(field))continue;
    const issue=checkNameCasing(body,item);
    if(issue)return field+'中的专名大小写需核对：'+issue;
  }
  for(const [field,body] of authored){
    if(!body||body===prior.get(field))continue;
    const prose=body.replace(/https?:\/\/[^\s）)]+|（[^（）\n]*）|\([^()\n]*\)|“[^”\n]+”|`[^`\n]*`/g,'');
    for(const [alias,name] of matched)if(prose.includes(alias))
      return field+'中出现“'+alias+'”，请按 terminologyGuide 核查并统一为 '+name;
  }
  return null;
}
