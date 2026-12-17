import {parseLayoutJson} from './layout-json.js';
import {applyLayoutPlan} from './layout-plan.js';
import { fail } from './common.js';
import {cleanReadingParagraphs,cleanReadingText,cleanHeadingText} from '../src/reading-cleanup.js';

import {readingKinds as kinds,readingMetadata,READING_LAYOUT_VERSION} from '../src/reading-semantics.js';
const words = value => String(value || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

export const LEGACY_BLOCK_ERROR = '原页审校含有无法显示的阅读块，已保留识别稿。';

const kindAliases = new Map(Object.entries({
  chapter_title:'title', chapter_heading:'title', section_title:'heading', section_heading:'heading',
  subheading:'heading', body:'paragraph', prose:'paragraph', list_item:'list', bullet:'list',
  numbered_list_item:'list', blockquote:'quote', quotation:'quote', page_header:'header',
  page_footer:'footer', page_number:'footer', foot_note:'footnote', illustration:'figure',
  image:'figure', figure_caption:'caption', table_caption:'caption', box:'callout', text_box:'callout',
  definition:'callout', example:'callout', objectives:'callout', summary:'callout', note:'callout', warning:'callout'
}));
const decorationKinds = new Set(['decoration','ornament','divider','separator','border','background']);
const noise = /^[\s|¦│┃_()[\]{}—–─━═·•*.-]*$/u;

function normalizeBlock(value, index) {
  const block = typeof value === 'string' ? {text:value} : value;
  const tag = String(block?.kind ?? block?.type ?? '').trim().toLowerCase().replace(/[ -]+/g,'_');
  const text = [block?.text,block?.content].find(part=>typeof part==='string'&&part.trim()) || '';
  if(decorationKinds.has(tag)&&noise.test(text))return null;

  const kind = kinds.has(tag) ? tag : kindAliases.get(tag) || 'paragraph';
  const isEmptyFigure = kind==='figure' && !text;
  if(!text&&!isEmptyFigure)fail('审校返回的第 '+(index+1)+' 个阅读块缺少原文。请只输出含完整 text 的阅读块。',502);
  // An unexpected label by itself is a formatting issue. Keep the transcribed
  // words, then let the independent page inventory restore supported structure.
  return {...block,kind,text:isEmptyFigure?'原页图示':text,
    ...(kind==='callout'&&!block?.boxRole?{boxRole:tag}:{})};
}

export function validatePageLayout(answer, draft, previous = [], plan = null, {acceptTranslations=false,boxBlockRanges} = {}) {
  const result=parseLayoutJson(answer);
  const blocks=Array.isArray(result)?result:result?.blocks??result?.paragraphs;
  if(Array.isArray(blocks)&&blocks.length===0&&plan?.pageRole==='blank'&&!plan.chapter&&!plan.headings.length&&!plan.boxes.length&&!words(draft).length){
    return {text:'',paragraphs:[],blank:true,layoutVersion:READING_LAYOUT_VERSION,layoutPlan:plan};
  }
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > 500) fail('原页审校没有返回完整的阅读块。',502);
  // Repeated headings and examples can have different notes and translations.
  const translations=new Map();
  previous.forEach((block,index)=>{
    const key=cleanReadingText(block.text,block.kind);
    if(!translations.has(key))translations.set(key,[]);
    translations.get(key).push({...block,sourceIndex:block.sourceIndex??index});
  });
  const usedIndices=new Set();
  let nextIndex=previous.reduce((max,block,index)=>Math.max(max,(block.sourceIndex??index)+1),0);
  const normalized = blocks.map(normalizeBlock).filter(Boolean);
  let paragraphs = cleanReadingParagraphs(normalized.map(block => {
    const text = block.kind==='table'?cleanReadingText(block.text,'table'):['title','heading','exercise'].includes(block.kind)?cleanHeadingText(block.text):block.text.trim();
    const known = translations.get(cleanReadingText(text,block.kind))?.shift();
    const metadata=readingMetadata(block);
    if(block.kind==='diagram'&&!metadata.diagram)fail('结构图的节点或连线不完整，已保留原稿。',502);
    if(block.kind==='diagram'){
      const vocabulary=new Set(words(text));
      const labels=metadata.diagram.nodes.map(node=>node.text).concat(metadata.diagram.edges.map(edge=>edge.label)).join(' ');
      if(words(labels).some(word=>!vocabulary.has(word)))fail('结构图标签与转录正文不一致，已保留原稿。',502);
    }
    const sourceIndex=known&&!usedIndices.has(known.sourceIndex)?known.sourceIndex:nextIndex++;
    usedIndices.add(sourceIndex);
    return {...metadata,kind:block.kind,sourceIndex,...(block.kind==='heading'&&[1,2,3].includes(block.level)?{level:block.level}:{}),text,translation:acceptTranslations&&typeof block.translation==='string'&&/[\u3400-\u9fff]/.test(block.translation)?block.translation.trim():known?.translation || '',translationChecked:Boolean(acceptTranslations&&typeof block.translation==='string'&&/[\u3400-\u9fff]/.test(block.translation)||known?.translationChecked)};
  }));
  paragraphs=applyLayoutPlan(paragraphs,plan,boxBlockRanges);
  if(!paragraphs.length)fail('原页审校未返回可阅读正文，已保留识别稿。',502);
  const text = paragraphs.map(block=>block.text).join('\n\n');
  // The image remains authoritative. Allow OCR corrections and added missing
  // text, but reject reviews that silently discard large portions of a draft.
  const original = words(cleanReadingParagraphs(String(draft).split(/\n\s*\n/).map(text=>({text}))).map(block=>block.text).join('\n\n'));
  if (original.length >= 6) {
    const counts = new Map();
    for (const word of words(text)) counts.set(word,(counts.get(word)||0)+1);
    let retained = 0;
    for (const word of original) {
      const n = counts.get(word) || 0;
      if (n) { retained++; counts.set(word,n-1); }
    }
    if (retained/original.length < (original.length >= 30 ? 0.8 : 0.5)) fail('审校稿与原识别稿差异过大，已保留原稿并等待重试。',502);
  }
  return {text,paragraphs,layoutVersion:plan?READING_LAYOUT_VERSION:2,...(plan?{layoutPlan:plan}: {})};
}
