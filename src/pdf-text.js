// A digital text layer is a draft. The rendered image remains the review source.
export function extractPdfText(items){
  if(!Array.isArray(items)||items.length>30000)return [];
  const lines=[];let line='',previous=null,total=0;
  function flush(){if(line.trim())lines.push(line.trim());line='';previous=null;}
  for(const item of items){
    if(typeof item.str!=='string')continue;
    const text=item.str.normalize('NFKC').replace(/[\u0000-\u001f]/g,' ');
    if((total+=text.length)>48000)return [];
    const x=item.transform?.[4],y=item.transform?.[5],h=Math.max(5,Math.abs(item.height)||10);
    if(previous){
      if(Math.abs(y-previous.y)>.5*h||x<previous.x-h||x-previous.right>4*h)flush();
      else if(x-previous.right>.12*h&&!/\s$/.test(line))line+=' ';
    }
    line+=text;previous={x,y,right:x+(item.width||0)};
    if(item.hasEOL)flush();
  }
  flush();
  const text=lines.join(' ');
  if(lines.length>500||(text.match(/[a-z]{2,}/ig)||[]).length<5||/[\ufffd\ue000-\uf8ff]/.test(text))return [];
  return lines;
}
export async function pageDraft(page){
  let timer;
  try{
    const content=await Promise.race([page.getTextContent(),new Promise(resolve=>{timer=setTimeout(resolve,3500);})]);
    return extractPdfText(content?.items);
  }catch{return [];}finally{clearTimeout(timer);}
}
