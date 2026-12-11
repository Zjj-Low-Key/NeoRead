import {paperSections} from './paper-standard.mjs';
import {mathSections} from './editor.mjs';
const within=(v,limit)=>typeof v==='string' && v.trim().length>0 && v.length<=limit;
const minimum={math:[9,1800],classic:[9,2400]};
const isHttps=value=>{
  if(!within(value,1800))return false;
  try{return new URL(value).protocol==='https:'}catch{return false}
};
function validMedia(m){
  if(!m||!['figure','table'].includes(m.type)||!paperSections.includes(m.section))return false;
  if(!within(m.label,150)||!within(m.caption,1400)||!isHttps(m.source))return false;
  if(m.afterParagraph!==undefined&&!(Number.isInteger(m.afterParagraph)&&m.afterParagraph>=1))return false;
  if(m.src && !(isHttps(m.src)||/^\/paper-media\/[a-zA-Z0-9./_-]+$/.test(m.src)&&!m.src.includes('..')))return false;
  if(m.pdfUrl && !(isHttps(m.pdfUrl)&&Number.isInteger(m.pdfPage)&&m.pdfPage>=1))return false;
  if(m.headers && !(Array.isArray(m.headers)&&m.headers.every(h=>within(h,500))))return false;
  if(m.rows){
    if(!Array.isArray(m.rows)||!m.rows.length||m.rows.length>200)return false;
    const cell=c=>typeof c==='string'?c.length<=2000:c&&typeof c.text==='string'&&c.text.length<=2000&&
      ['colSpan','rowSpan'].every(key=>c[key]===undefined||Number.isInteger(c[key])&&c[key]>0&&c[key]<=200);
    if(!m.rows.every(row=>Array.isArray(row)&&row.length>0&&row.length<=120&&row.every(cell)))return false;
  }
  return !!(m.src||m.rows||m.pdfUrl);
}
export function checkItem(item, customMath=false){
  if(!item||!Object.hasOwn(minimum,item.kind))return '未知内容类型';
  if(!within(item.id,96)||!/^[a-z0-9][a-z0-9.-]*$/.test(item.id))return '无效 ID';
  for(const [key,limit] of Object.entries({title:260,en:600,summary:1200,source:180,published:90,url:1800})){
    if(!within(item[key],limit))return '无效字段 '+key;
  }
  try{if(new URL(item.url).protocol!=='https:')return '来源需要 HTTPS'}catch{return '无效来源地址'}
  if(!Array.isArray(item.tags)||!item.tags.length||item.tags.length>8||item.tags.some(t=>!within(t,64)))return '标签格式错误';
  if(item.kind==='classic'){
    if(item.media!==undefined&&!(Array.isArray(item.media)&&item.media.length<=32&&item.media.every(validMedia)))return '原文图表字段无效';
    if(!within(item.authors,1300))return '缺少论文作者';
    for(const key of ['code','project'])if(item[key] && !(within(item[key],1800)&&/^https:\/\//.test(item[key])))return '无效外部链接';
    if(!Array.isArray(item.sections)||item.sections.length!==paperSections.length||!paperSections.every((s,j)=>item.sections[j]?.[0]===s))return '请使用 paperSections 中九个标准章节及顺序';
  }
  const [minSections,minLength]=minimum[item.kind];
  if(!Array.isArray(item.sections)||item.sections.length<(customMath && item.kind==='math'?1:minSections)||item.sections.length>18||item.sections.some(s=>!Array.isArray(s)||s.length!==2||!within(s[0],165)||!within(s[1],9000)))return '章节数量或格式不符合详细笔记要求';
  if(item.sections.reduce((n,s)=>n+s[1].trim().length,0)<minLength)return '正文过短，请补充可核查的推导、实证或应用细节';
  if(item.stages!==undefined&&!(Array.isArray(item.stages)&&item.stages.length>=3&&item.stages.length<=4&&item.stages.every((v,j)=>v&&within(v.title,120)&&Number.isInteger(v.start)&&v.start<item.sections.length&&(j===0?v.start===0:v.start>item.stages[j-1].start))))return '数学阶段分组无效';
  return null;
}
export function checkNarrative(item){
  if(item.kind!=='classic')return null;
  const problem=item.sections[1][1];
  const labels=['任务目标','现有方法的问题与原因分析','本文的对应解决思路'];
  const openings=[...problem.matchAll(/^\*\*(任务目标|现有方法的问题与原因分析|本文的对应解决思路)\*\*[：:][ \t]*(.*)$/gm)];
  if(/^\s*#{1,6}\s/m.test(problem)||openings.length!==labels.length||openings[0]?.index!==0||
    openings.some((match,index)=>match[1]!==labels[index]||!match[2].trim()))
    return '问题定义需按 narrativeGuide.problem 依次使用三个加粗行内提示，各自紧接正文';
  const rules=[
    {index:2,count:4},
    {index:6,count:3,roles:['机制追问','跨任务迁移','复现与工程']},
    {index:7,count:3,roles:['贡献','适用与边界','速读指路']}
  ];
  for(const {index,count,roles} of rules){
    const [heading,body]=item.sections[index];
    const parts=body.split(/^### +([^\n]+)\s*$/gm);
    const blocks=[];
    for(let j=1;j<parts.length;j+=2)blocks.push({title:parts[j].trim(),text:parts[j+1].trim()});
    if(blocks.length!==count||blocks.some((b,j)=>!b.text||(roles&&!b.title.startsWith(roles[j]))))
      return heading+'需按 narrativeGuide 提供 '+count+' 个有正文的三级小标题'+(roles?'，依次为'+roles.join('、'):'');
  }
  return null;
}

export function checkLearningSteps(item, customMath=false) {
  const titles = item.kind === 'math' ? (customMath ? item.sections.map(([name])=>name).filter(name=>/^(逐步推导|手算例题)/.test(name)) : ['逐步推导', '手算例题']) : ['数学基础'];
  if (item.kind === 'math' && !customMath && !mathSections.every((title, i) => item.sections[i]?.[0] === title))
    return '数学知识请按规定顺序填写九个章节';
  for (const title of titles) {
    const text = item.sections.find(([name]) => name === title)?.[1] ?? '';
    const blocks = text.split(/^### Step (\d+)[^\n]*\n/gm);
    if (blocks.length < 7 || blocks.some((block, i) => i > 0 && (i % 2 ? Number(block) !== (i + 1) / 2 : !block.trim())) || !/\$[^$]+\$/.test(text))
      return `${title}需要至少三个编号连续的推导步骤、公式和具体说明`;
  }
  return null;
}
