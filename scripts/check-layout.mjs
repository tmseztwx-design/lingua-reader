import {readFile} from 'node:fs/promises';
import {arrangeReadingPage} from '../src/document-layout.js';
const {cases}=JSON.parse(await readFile(process.argv[2],'utf8'));
let failures=0;
for(const item of cases){
  try{
    const view=arrangeReadingPage(item.paragraphs);
    const seen=new Set();
    function collect(block){
      if(block.items)return block.items.forEach(collect);
      for(const part of block.parts||[block])seen.add(part.sourceIndex);
    }
    [...view.content,...view.notes,...view.marginalia].forEach(collect);
    const missing=item.paragraphs.filter((p,i)=>/[\p{L}\p{N}]/u.test(p.text)&&!seen.has(i));
    if(!seen.size||missing.length)throw Error('缺少正文或原始段落');
  }catch(error){failures++;console.error(item.file_id,error.message);}
}
console.log({total:cases.length,failures});if(failures)process.exitCode=1;
