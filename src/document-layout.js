import {cleanReadingParagraphs,cleanHeadingText} from './reading-cleanup.js';
import {readingKinds,readingMetadata} from './reading-semantics.js';

const knownKinds=readingKinds;
const exercise=/^(?:exercises?|practice(?: questions| exercises)?|review questions|discussion questions|activities|activity)(?:\s+\d+(?:\.\d+)*)?\s*[:.]?$/i;
const chapter=/^(?:chapter|part|unit|module)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b(?:[\s.:—–-]+.*)?$/i;
const sectionCue=/^(?:\(?\d{1,2}\)?[.)]?\s+)?(?:definitions? of|introduction(?: to)?|summary(?: of)?|conclusions?|discussion|acknowledg(?:e)?ments?|references|worked example)\b/i;
const sectionNumber=/^\d{1,2}(?:\.\d{1,2}){1,3}\.?\s+/;
const numberMarker=/^\(?([0-9]{1,3})[.)]\s+/;
const bulletMarker=/^[•●◦▪‣*–−-☆◆▶✓]\s+/;
const uncertainMarker=/^[§$]\.?\s+/;
const cleanLabel=cleanHeadingText;
const words=text=>text.match(/[\p{L}\p{N}]+/gu)||[];
const endsSentence=text=>/[.!?;”’]$/.test(text);

function headingShape(text,following){
  const tokens=words(text);
  return Boolean(following&&following.length>55&&tokens.length>=2&&tokens.length<=12&&text.length<110&&
    !endsSentence(text)&&/^[A-Z0-9]/.test(text));
}

function questionableLine(block,index,next){
  const {text}=block;
  if(index>1||!next||!exercise.test(cleanLabel(next.text)))return false;
  const tokens=text.match(/[A-Z]+/g)||[];
  return /^[A-Z\s]+$/.test(text)&&tokens.length>=3&&tokens.length<=6&&
    tokens.some(word=>word.length>=3&&!/[AEIOUY]/.test(word))&&
    tokens.some(word=>word.length>=6&&/[BCDFGHJKLMNPQRSTVWXZ]{3}/.test(word));
}

function classify(block,index,all){
  if(block.kind==='title'&&block.titleRole==='running')return {...block,kind:'header'};
  if(['title','heading','exercise'].includes(block.kind))return {...block,text:cleanLabel(block.text)};
  if(block.kind!=='paragraph')return block;
  const {text}=block,next=all[index+1],label=cleanLabel(text);
  if(questionableLine(block,index,next))return {...block,kind:'uncertain'};
  if(/^\[(?:页眉|页脚)\]/.test(text))return {...block,kind:'header'};
  if(/^\[脚注\]/.test(text))return {...block,kind:'footnote',text:text.replace(/^\[脚注\]\s*/,'')};
  if(/^(?:fig(?:ure)?\.?|table)\s+\d+(?:[.:]|\s)/i.test(text)&&text.length<=220)return {...block,kind:'caption'};
  if(index>0&&chapter.test(all[index-1].text)&&/^[A-Z][A-Z ,&’'—:-]{5,110}$/.test(label))return {...block,kind:'title'};
  if(/^(?:stage|step|task|activity|exercise)\s+\d{1,2}\b/i.test(label)&&label.length<86&&!endsSentence(label))return {...block,kind:'heading',level:2};
  if(sectionCue.test(label)&&words(label).length<=12&&!endsSentence(label))return {...block,kind:'heading',text:label,level:1};
  if(exercise.test(label))return {...block,kind:'exercise',text:label};
  if(text.length<115&&chapter.test(text))return {...block,kind:'title'};
  if(/^(?:figure|fig\.|table)\s+\d+(?:[.:]|\s+[—–-])/i.test(text))return {...block,kind:'caption'};
  if(sectionNumber.test(text)&&headingShape(text,next?.text)){
    return {...block,kind:'heading',level:Math.min(3,text.match(/^\d+(?:\.\d+)+/)[0].split('.').length)};
  }
  const nearbyChapter=all[index-1]?.kind==='title'||chapter.test(all[index-1]?.text||'');
  if(headingShape(label,next?.text)){
    if(nearbyChapter)return {...block,kind:'title'};
    if(block.ocr?.scale>=1.22||sectionCue.test(label)){
      return {...block,kind:'heading',text:label,level:block.ocr?.scale>=1.38?1:2};
    }
  }
  return block;
}

function markLists(blocks){
  // OCR sometimes reads a round bullet as e/eo. Require a repeated question list.
  blocks=blocks.map((block,index)=>{
    if(block.kind!=='paragraph'||!/^eo?\s+[A-Z].*\?$/s.test(block.text))return block;
    const nearby=blocks.slice(Math.max(0,index-3),index+4);
    if(nearby.filter(item=>/^eo?\s+[A-Z].*\?$/s.test(item.text)).length<2)return block;
    return {...block,text:'• '+block.text.replace(/^eo?\s+/,'')};
  });
  const list=blocks.map(block=>{
    if(!['paragraph','list'].includes(block.kind))return block;
    const number=numberMarker.exec(block.text),bullet=bulletMarker.exec(block.text);
    if(number||bullet)return {...block,kind:'list',listType:number?'number':'bullet',
      number:number?Number(number[1]):undefined,...(block.kind==='paragraph'?{numberInferred:true}:{}),text:block.text.slice((number||bullet)[0].length)};
    return block.kind==='list'?{...block,listType:'bullet'}:block;
  });
  return list.map((block,index)=>{
    const previous=list[index-1],next=list[index+1];
    if(block.listType==='number'&&block.numberInferred&&previous?.listType==='number'&&next?.listType==='number'&&
      next.number===previous.number+2&&block.number!==previous.number+1){
      return {...block,originalNumber:block.number,number:previous.number+1};
    }
    if(block.kind!=='paragraph'||previous?.listType!=='number'||next?.listType!=='number'||next.number!==previous.number+2)return block;
    const text=block.text.replace(uncertainMarker,'');
    if(!/^[A-Z“‘]/.test(text)||text.length<25||!endsSentence(text))return block;
    return {...block,kind:'list',listType:'number',number:previous.number+1,text};
  });
}

function nearbyOCRLines(previous,next){
  const before=previous.ocr?.box,after=next.ocr?.box;
  const height=previous.ocr?.lineHeight||next.ocr?.lineHeight;
  if(!before||!after||!height)return null;
  const gap=after[1]-before[3];
  return gap>=-height*.45&&gap<=height*1.7&&Math.abs(after[0]-before[0])<=height*2;
}

function canJoinLine(previous,next){
  if(previous.groupId!==next.groupId||previous.boxRole!==next.boxRole)return false;
  if(!previous.text||!next.text||next.kind!=='paragraph'||!['paragraph','list','instructions'].includes(previous.kind))return false;
  if(previous.text.length<12||/[.!?;:…][\p{Pe}\p{Pf}"']*$/u.test(previous.text))return false;
  if(next.ocr?.scale>=1.22||/^[\[({<“‘"–—#]/u.test(next.text))return false;
  const nearby=nearbyOCRLines(previous,next);
  if(nearby===false)return false;
  // Lowercase starts are strong evidence when the preceding fragment has no sentence ending.
  if(/^\p{Ll}/u.test(next.text))return nearby===true||next.text.length<=220;
  // Geometry also disambiguates hard wraps before proper nouns or numerals.
  return nearby===true&&/\b(?:a|an|the|this|that|these|those|of|to|from|with|and|or|by|for)\s*$/i.test(previous.text)&&
    /^[\p{Lu}\p{N}]/u.test(next.text);
}

function reflowWrappedLines(blocks){
  const result=[];
  for(const block of blocks){
    const current=result.at(-1),previous=current?.parts?.at(-1)||current;
    if(!previous||!canJoinLine(previous,block)){result.push(block);continue;}
    const part={...previous,text:previous.text.replace(/\u00ad$/u,'')};
    const joiner=/[\p{L}][-‐‑\u00ad]$/u.test(previous.text)?'':' ';
    const parts=current.parts?[...current.parts.slice(0,-1),part]:[part];
    parts.push({...block,joiner});
    result[result.length-1]={...current,parts,text:parts.map(item=>(item.joiner||'')+item.text).join('')};
  }
  return result;
}

// Repeated chapter furniture is resolved across the book, not from font size alone.
const titleKey=text=>String(text||'').toLowerCase().replace(/\b(?:chapter|part|unit|module)\s+(one|two|three|four|five|six|seven|eight|nine|ten)\b/g,(_,n)=>'chapter '+(['one','two','three','four','five','six','seven','eight','nine','ten'].indexOf(n)+1)).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
function titleCandidate(block){
  const text=cleanLabel(block.text||'');
  return text.length<120&&text.length>3&&(!/[.!?;]$/.test(text))&&
    (['title','header'].includes(block.kind)||chapter.test(text)||(/^[A-Z\s]+$/.test(text)&&words(text).length<=12));
}
export function bookReadingContext(pages,pageIndex){
  const seen=new Set();let runningTitle='',runningChapter='';
  for(let n=0;n<pageIndex;n++){
    const candidates=(pages[n]?.paragraphs||[]).slice(0,4).filter(titleCandidate);
    for(const block of candidates){
      const key=titleKey(block.text);if(seen.has(key)||block.kind==='header'||block.titleRole==='running')continue;
      seen.add(key);
      if(chapter.test(block.text))runningChapter=block.text;
      else runningTitle=block.text;
    }
    if(runningChapter&&runningTitle)seen.add(titleKey(runningChapter+' '+runningTitle));
  }
  return {seen,runningTitle,runningChapter};
}
export function arrangeReadingPage(paragraphs,options={}){
  const source=cleanReadingParagraphs(paragraphs).map((block,index)=>({...block,sourceIndex:block.sourceIndex??index,
    ...readingMetadata(block),kind:knownKinds.has(block.kind)?block.kind:'paragraph',text:block.kind==='table'?String(block.text||''):String(block.text||'').trim()}));
  const context=bookReadingContext(options.pages||[],options.pageIndex||0);
  const newChapter=source.slice(0,4).some(block=>chapter.test(block.text)&&!context.seen.has(titleKey(block.text))&&block.kind!=='header'&&block.titleRole!=='running');
  source.forEach((block,index)=>{if(index<4&&!newChapter&&titleCandidate(block)&&context.seen.has(titleKey(block.text))&&block.titleRole!=='opening')block.kind='header';});
  if((options.pageIndex||0)>0&&!(newChapter&&context.runningChapter))source.forEach((block,index)=>{if(index<3&&block.titleRole!=='opening'&&(block.kind==='title'||chapter.test(block.text)))block.kind='header';});
  const classified=source.map((block,index)=>classify(block,index,source)).map(block=>
    block.kind==='heading'&&exercise.test(cleanLabel(block.text))?{...block,kind:'exercise',text:cleanLabel(block.text)}:block);
  // Original-image review determines paragraph boundaries before translation.
  const marked=markLists(classified);
  // Lettered options keep their literal prefix, including mixed cases.
  for(let n=0;n<marked.length;n++){
    const block=marked[n];
    if(block.kind==='paragraph'&&/^[a-zA-Z][.)]\s+/.test(block.text)&&marked.slice(Math.max(0,n-2),n+3).some(other=>other!==block&&/^[a-zA-Z][.)]\s+/.test(other.text))){
      marked[n]={...block,kind:'list',listType:'letter'};
    }
  }
  const blocks=options.reviewed?marked:reflowWrappedLines(marked),content=[],marginalia=[],headings=[],notes=[];
  // A chapter number and its title often occupy separate lines in scans.
  for(let i=0;i<blocks.length-1;i++){
    const block=blocks[i],next=blocks[i+1];
    if(block.kind==='title'&&/^(?:chapter|part|unit|module)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)$/i.test(block.text)&&next.kind==='title'){
      blocks[i]={...block,kind:'chapter-label'};
    }
    if(block.kind==='exercise'&&next.kind==='paragraph'&&
      /^(?:for each|in (?:each|the following)|read|identify|answer|choose|decide|consider|complete|using|explain)\b/i.test(next.text)){
      blocks[i+1]={...next,kind:'instructions'};
    }
  }
  for(const block of blocks){
    if(['header','footer','uncertain'].includes(block.kind)){marginalia.push(block);continue;}
    if(block.kind==='footnote'){notes.push(block);continue;}
    if(['title','heading','exercise'].includes(block.kind))headings.push(block);
    if(block.kind==='list'){
      const group=content.at(-1);
      if(group?.kind==='list-group'&&group.listType===block.listType&&group.items[0]?.groupId===block.groupId)group.items.push(block);
      else content.push({kind:'list-group',listType:block.listType,items:[block]});
    }else{
      content.push(block);
    }
  }
  // Contiguous source boxes become one web panel; never move prose across boxes.
  const grouped=[];
  for(const block of content){
    const first=block.items?.[0]||block,key=first.groupId;
    if(key){
      const previous=grouped.at(-1);
      if(previous?.kind==='box-group'&&previous.groupId===key)previous.items.push(block);
      else grouped.push({kind:'box-group',groupId:key,boxRole:first.boxRole||'note',items:[block]});
    }else grouped.push(block);
  }
  const title=blocks.find(block=>block.kind==='title'&&!chapter.test(block.text))?.text||context.runningTitle;
  const label=blocks.find(block=>block.kind==='chapter-label')?.text||context.runningChapter;
  return {content:grouped,headings,marginalia,notes,runningTitle:[label,title].filter(Boolean).join(' · ')};
}
