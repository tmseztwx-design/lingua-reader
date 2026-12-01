import {parseLayoutJson} from './layout-json.js';
import {fail} from './common.js';
import {boxRoles,READING_LAYOUT_VERSION} from '../src/reading-semantics.js';
import {cleanHeadingText} from '../src/reading-cleanup.js';

const key=value=>String(value||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const text=value=>typeof value==='string'?value.replace(/\s+/g,' ').trim():'';
export function validateLayoutPlan(answer){
  const value=parseLayoutJson(answer);
  if(!value||!['opening','continuation','unknown','blank'].includes(value.pageRole)||!Array.isArray(value.headings)||!Array.isArray(value.boxes)||value.headings.length>40||value.boxes.length>30)fail('原页结构清单不完整，暂不标记排版完成。',502);
  const chapter=value.chapter&&{label:text(value.chapter.label),title:text(value.chapter.title)};
  if(value.pageRole==='opening'&&(!chapter?.title||chapter.title.length>250))fail('章首页没有确认主标题，需重新核对原图。',502);
  if(chapter&&(chapter.title.length>250||chapter.label.length>100))fail('章节标识异常。',502);
  const headings=value.headings.map(heading=>{
    if(!heading||!text(heading.text)||text(heading.text).length>250||![1,2,3].includes(heading.level))fail('小节标题清单异常。',502);
    return {text:cleanHeadingText(text(heading.text)),level:heading.level};
  });
  const ids=new Set();
  const boxes=value.boxes.map(box=>{
    if(!box||typeof box.id!=='string'||!/^[\w-]{1,48}$/.test(box.id)||ids.has(box.id)||!boxRoles.has(box.role)||!text(box.start)||!text(box.end)||text(box.start).length>300||text(box.end).length>300)structureError('结构清单的内容框缺少可验证的边界或类型。','box-inventory');
    ids.add(box.id);return {id:box.id,role:box.role,start:text(box.start),end:text(box.end)};
  });
  return {version:READING_LAYOUT_VERSION,pageRole:value.pageRole,chapter:chapter||null,headings,boxes};
}

export const LEGACY_BOX_INVENTORY_ERROR='内容框的边界没有识别完整。';
export const LEGACY_BOX_ERROR='原图内容框未完整还原，已有正文仍保留。';
export const BOX_RECHECK_ERROR='内容框的起止原文无法唯一定位。请重新确认原图是否真的有框，并核对框内首尾文字。';

export const LEGACY_BOX_PROOF_ERROR='已单独复核内容框，但框的边界仍无法与正文对齐。原图及识别稿已保留。';
export const BOX_PROOF_ERROR='原图框注未能与完整阅读块对应。原图、识别稿和译文已保留。';

export function verifyBoxInventory(answer,plan,blocks){
  const reply=parseLayoutJson(answer);
  const boxBlockRanges=new Map();
  if(!Array.isArray(reply?.boxes)||reply.boxes.length>30)fail('独立框注复核未完整返回，已有内容已保留。',502);
  const boxes=reply.boxes.map(box=>{
    if(box?.firstBlock===undefined&&box?.lastBlock===undefined)return box;
    const {id,role}=box;
    const ordinal=value=>typeof value==='string'&&/^\d+$/.test(value)?Number(value):value;
    const firstBlock=ordinal(box.firstBlock),lastBlock=ordinal(box.lastBlock);
    if(!Number.isInteger(firstBlock)||!Number.isInteger(lastBlock)||firstBlock<1||lastBlock<firstBlock||lastBlock>blocks.length){
      structureError(BOX_PROOF_ERROR,'box');
    }
    boxBlockRanges.set(id,{from:firstBlock-1,to:lastBlock-1});
    // Save reusable text anchors from the verified source blocks. Exact block
    // references resolve repeated phrases on this pass without changing text.
    const start=text(blocks[firstBlock-1].text).split(' ').slice(0,8).join(' ').slice(0,300);
    const end=text(blocks[lastBlock-1].text).split(' ').slice(-8).join(' ').slice(-300);
    return {id,role,start,end};
  });
  return {inventory:validateLayoutPlan(JSON.stringify({...plan,boxes})),boxBlockRanges};
}
const boxExcluded=new Set(['title','header','footer','footnote']);

function structureError(message,layoutIssue){
  throw Object.assign(new Error(message),{status:502,layoutIssue});
}

// Anchors are transcribed separately from the final blocks. Match complete
// words, even across an OCR line split, and prefer the actual block boundary.
function locateAnchors(tokens,anchor,edge){
  const words=key(anchor).split(' ').filter(Boolean);
  if(!words.length)return [];
  const matches=[];
  for(let i=0;i<=tokens.length-words.length;i++){
    if(!words.every((word,offset)=>tokens[i+offset].word===word))continue;
    const first=tokens[i],last=tokens[i+words.length-1];
    if((edge==='start'?first.offset:last.remaining)>2)continue;
    matches.push({from:first.block,to:last.block,index:i,end:i+words.length-1,
      prefix:first.offset,suffix:last.remaining});
    if(matches.length>32)return [];
  }
  return matches;
}

function boxTokens(blocks){
  return blocks.flatMap((block,index)=>{
    const words=key(block.text).split(' ').filter(Boolean);
    return words.map((word,offset)=>({word,block:index,offset,remaining:words.length-offset-1}));
  });
}
function boxRange(blocks,tokens,box,occupied){
  const starts=locateAnchors(tokens,box.start,'start');
  const ends=locateAnchors(tokens,box.end,'end');
  const ranges=new Map();
  for(const start of starts)for(const end of ends){
    if(start.index>end.index||start.end>end.end)continue;
    const from=start.from,to=end.to;
    if(blocks.slice(from,to+1).some((block,index)=>boxExcluded.has(block.kind)||occupied.has(from+index)))continue;
    const score=start.prefix+end.suffix,key=from+':'+to;
    if(!ranges.has(key)||score<ranges.get(key).score)ranges.set(key,{from,to,score});
  }
  const [best,other]=[...ranges.values()].sort((a,b)=>a.score-b.score);
  return best&&best.score!==other?.score ? best : null;
}

// Enforce observed image structure instead of trusting optional AI formatting.
// Never borrow a title from a neighboring page. A plan is bound to one source file.
export function applyLayoutPlan(input,plan,boxBlockRanges){
  if(!plan)return input;
  const blocks=input.map(block=>({...block}));
  const numberedBlocks=boxBlockRanges?.size?blocks.slice():null;
  const matches=(value,needle)=>key(value)===key(needle);
  let next=blocks.reduce((max,b)=>Math.max(max,(b.sourceIndex??0)+1),0);
  const chapter=plan.chapter;
  if(chapter?.title){
    const chapterParts=new Set();
    const targets=[chapter.title,chapter.label,[chapter.label,chapter.title].filter(Boolean).join(' ')].filter(Boolean).map(key);
    for(let start=0;start<Math.min(6,blocks.length);start++)for(let width=1;width<=3&&start+width<=Math.min(6,blocks.length);width++){
      if(targets.includes(key(blocks.slice(start,start+width).map(block=>block.text).join(' '))))for(let n=start;n<start+width;n++)chapterParts.add(n);
    }
    const titleIndex=blocks.findIndex(block=>matches(cleanHeadingText(block.text),chapter.title));
    const labelIndex=chapter.label?blocks.findIndex(block=>key(block.text)===key(chapter.label)):-1;
    if(plan.pageRole==='opening'){
      // These exact labels come from the current image analysis, even if OCR
      // missed white lettering over a photograph. Preserve known translations.
      const title={...(blocks[titleIndex]||{sourceIndex:next++}),kind:'title',titleRole:'opening',text:chapter.title,...(key(blocks[titleIndex]?.text)!==key(chapter.title)?{translation:'',translationChecked:false}:{})};
      const label=chapter.label?{...(blocks[labelIndex]||{sourceIndex:next++}),kind:'title',titleRole:'opening',text:chapter.label}:null;
      const keep=blocks.filter((block,index)=>!chapterParts.has(index)&&index!==titleIndex&&index!==labelIndex&&key(block.text)!==key([chapter.label,chapter.title].filter(Boolean).join(' ')));
      blocks.splice(0,blocks.length,...[label,title].filter(Boolean),...keep);
    }else if(plan.pageRole==='continuation'){
      for(const [index,block] of blocks.slice(0,6).entries()){
        if(chapterParts.has(index)||matches(cleanHeadingText(block.text),chapter.title)||(chapter.label&&key(block.text)===key(chapter.label))||key(block.text)===key([chapter.label,chapter.title].filter(Boolean).join(' '))){
          block.kind='header';block.titleRole='running';delete block.groupId;delete block.boxRole;
        }
      }
    }
  }
  for(const heading of plan.headings){
    const exact=blocks.filter(block=>matches(cleanHeadingText(block.text),heading.text));
    // OCR may have lost a section number next to an icon.
    const normalized=heading.text.replace(/^\d+(?:\.\d+)*[.)]?\s+/,'');
    const candidates=exact.length?exact:blocks.filter(block=>key(cleanHeadingText(block.text))===key(normalized));
    if(candidates.length!==1)structureError('已识别的小节标题未完整落实到正文，继续核对原图。','heading');
    const block=candidates[0];block.kind='heading';block.level=heading.level;block.text=heading.text;
  }
  // Flattening a box silently is a failed review, not a completed page.
  for(const block of blocks){delete block.groupId;delete block.boxRole;}
  const occupied=new Set();
  const tokens=plan.boxes.length?boxTokens(blocks):[];
  for(const box of plan.boxes){
    const numberedRange=boxBlockRanges?.get(box.id);
    let range;
    if(numberedRange){
      const original=numberedBlocks.slice(numberedRange.from,numberedRange.to+1);
      const from=blocks.indexOf(original[0]);
      const to=from+original.length-1;
      const valid=from>=0&&original.every((block,index)=>
        blocks[from+index]===block&&!boxExcluded.has(block.kind)&&!occupied.has(from+index));
      if(!valid)structureError(BOX_PROOF_ERROR,'box');
      range={from,to};
    }else{
      range=boxRange(blocks,tokens,box,occupied);
      if(!range)structureError(BOX_RECHECK_ERROR,'box');
    }
    for(let n=range.from;n<=range.to;n++){
      occupied.add(n);blocks[n].groupId=box.id;blocks[n].boxRole=box.role;
    }
  }
  return blocks;
}
