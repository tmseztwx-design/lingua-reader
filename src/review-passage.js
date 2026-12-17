export const MAX_TARGETS=20;
export const LEVELS={A1:'入门',A2:'基础',B1:'中级',B2:'中高级',C1:'高级',C2:'精通'};
export const TOPICS=['自由选题','日常生活','校园故事','科学探索','职场沟通','人文与社会','悬疑故事'];
export const wordKey=value=>String(value).toLowerCase().replace(/[’‘]/g,"'").replace(/[‐‑]/g,'-');
export const isTarget=value=>typeof value==='string'&&value.length<=64&&/^[a-z]+(?:['-][a-z]+)*$/.test(wordKey(value));
export function passageTokens(text){
  return text.split(/([\p{L}\p{N}_]+(?:[’‘'‐‑-][\p{L}\p{N}_]+)*)/gu);
}
export function validTargets(words){
  return Array.isArray(words)&&words.length>0&&words.length<=MAX_TARGETS&&words.every(isTarget)&&new Set(words.map(wordKey)).size===words.length;
}
export function checkPassage(value,words){
  const {title,paragraphs}=value||{};
  const plain=text=>typeof text==='string'&&text.trim()&&!/[<>\u0000-\u0008]|\*\*|```/.test(text);
  if(!validTargets(words)||!plain(title)||title.length>160||!Array.isArray(paragraphs)||!paragraphs.length||paragraphs.length>16||
     !paragraphs.every(plain)||paragraphs.join(' ').length>12000)return null;
  const tokens=paragraphs.flatMap(p=>passageTokens(p).filter((_,i)=>i%2));
  const used=new Set(tokens.map(wordKey));
  if(tokens.length<Math.max(20,words.length*5)||!words.every(word=>used.has(wordKey(word))))return null;
  return {title:title.trim(),paragraphs:paragraphs.map(p=>p.trim())};
}
