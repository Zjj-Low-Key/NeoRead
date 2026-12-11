const within=(v,limit)=>typeof v==='string' && v.trim().length>0 && v.length<=limit;
const isHttps=value=>{
  if(!within(value,1800))return false;
  try{return new URL(value).protocol==='https:'}catch{return false}
};
function validMedia(m){
  if(!m||!['figure','table'].includes(m.type)||typeof m.section!=='string')return false;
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
export function checkItem(item){
  if(!item||!['math','classic'].includes(item.kind))return '未知内容类型';
  if(!within(item.id,96)||!/^[a-z0-9][a-z0-9.-]*$/.test(item.id))return '无效 ID';
  if(item.kind==='classic'){
    if (item.media != null && !(Array.isArray(item.media) && item.media.every(validMedia))) return '引用的图表数据格式无效';
    return null;
  }
  for(const [key,limit] of Object.entries({title:260,en:600,summary:1200,source:180,published:90,url:1800})){
    if(!within(item[key],limit))return '无效字段 '+key;
  }
  try{if(new URL(item.url).protocol!=='https:')return '来源需要 HTTPS'}catch{return '无效来源地址'}
  if(!Array.isArray(item.tags)||!item.tags.length||item.tags.length>8||item.tags.some(t=>!within(t,64)))return '标签格式错误';
  return null;
}
