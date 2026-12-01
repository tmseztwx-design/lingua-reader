export const LEGACY_LAYOUT_FORMAT_ERROR='原页审校的排版格式不完整，已保留识别稿。';

export function layoutFormatError(){
  throw Object.assign(new Error('模型没有返回完整的排版数据，原图与识别稿已保留。'),{
    status:502,layoutIssue:'format'
  });
}

// Only repair separators and escaping. Never close an incomplete response or
// guess field values, since that could drop the end of a page.
function normalizeJsonSyntax(text){
  const fragments=[];
  let quoted=false,escaped=false;
  for(let i=0;i<text.length;i++){
    const char=text[i];
    if(quoted){
      if(escaped){
        escaped=false;
      }else if(char==='\\'){
        escaped=true;
      }else if(char==='"'){
        quoted=false;
      }else if(char<' '){
        fragments.push(JSON.stringify(char).slice(1,-1));
        continue;
      }
    }else if(char==='"'){
      quoted=true;
    }else if(char===','){
      let next=i+1;
      while(next<text.length&&/[ \t\r\n]/.test(text[next]))next++;
      let previous=i-1;
      while(previous>=0&&/[ \t\r\n]/.test(text[previous]))previous--;
      if((text[next]===']'||text[next]==='}')&&previous>=0&&!'[{: ,'.includes(text[previous]))continue;
    }
    fragments.push(char);
  }
  return fragments.join('');
}

export function parseLayoutJson(answer){
  if(typeof answer!=='string'||answer.length>512*1024)layoutFormatError();
  const text=answer.trim();
  const fence=/^(?:[^\r\n\[\]{}\x60]{0,160}\r?\n)?\x60{3}(?:json)?[ \t]*([\s\S]*?)\x60{3}$/i.exec(text);
  const payload=fence?fence[1].trim():text;
  try{return JSON.parse(payload);}
  catch{
    try{return JSON.parse(normalizeJsonSyntax(payload));}
    catch{layoutFormatError();}
  }
}
