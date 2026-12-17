import test from 'node:test';
import assert from 'node:assert/strict';
import {arrangeReadingPage} from '../src/document-layout.js';
import {validateLayoutPlan,applyLayoutPlan} from '../worker/layout-plan.js';
import {validatePageLayout} from '../worker/page-layout.js';

const body={kind:'paragraph',text:'An argument is a claim supported by one or more reasons.',translation:'论证是一个由理由支持的主张。'};
test('chapter opening is emphasized once; running furniture is demoted across a book, a new chapter survives',()=>{
  const paragraphs=[{text:'CHAPTER TWO'},{text:'BASICS OF ARGUMENTS'},body];
  const pages=[{paragraphs},{paragraphs:[...paragraphs,{kind:'heading',level:1,text:'Definition of arguments'}]}];
  const first=arrangeReadingPage(paragraphs,{pages,pageIndex:0});
  assert.deepEqual(first.content.slice(0,2).map(b=>b.kind),['chapter-label','title']);
  const second=arrangeReadingPage(pages[1].paragraphs,{pages,pageIndex:1});
  assert.equal(second.content.some(b=>b.kind==='title'),false);
  assert.equal(second.marginalia.length,2);
  assert.match(second.runningTitle,/CHAPTER TWO · BASICS OF ARGUMENTS/);
  assert.equal(second.headings[0].text,'Definition of arguments');
  assert.deepEqual(second.content[0],{...body,sourceIndex:2});
  const next=arrangeReadingPage([{text:'CHAPTER THREE'},{text:'BASICS OF ARGUMENTS'},body],{pages,pageIndex:2});
  assert.equal(next.content[1].kind,'title','a new chapter can reuse a subtitle');
  const running=arrangeReadingPage([{kind:'title',titleRole:'running',text:'BASICS OF ARGUMENTS'},body]);
  assert.equal(running.marginalia.length,1,'visual review can identify running header without earlier pages loaded');
});

test('source boxes stay separate, notes follow prose, and ornamental heading brackets are not printed',()=>{
  const layout=arrangeReadingPage([
    {text:'[ 1 Definition of arguments'},body,
    {kind:'heading',text:'Definition',groupId:'box1',boxRole:'definition'},
    {...body,groupId:'box1',boxRole:'definition'},
    {kind:'footnote',text:'1. Source: introductory logic.',translation:'来源：逻辑导论。'},
    {kind:'heading',text:'Example',groupId:'box2',boxRole:'example'},
    {kind:'list',text:'1. A claim.',groupId:'box2',boxRole:'example'},
    {kind:'list',text:'2. A reason.',groupId:'box2',boxRole:'example'},
    {kind:'list',text:'3. Outside the box.'},
  ]);
  assert.equal(layout.content[0].kind,'heading');
  assert.equal(layout.content[0].text,'1 Definition of arguments');
  const boxes=layout.content.filter(b=>b.kind==='box-group');
  assert.deepEqual(boxes.map(b=>b.boxRole),['definition','example']);
  assert.equal(boxes[1].items[1].items.length,2);
  assert.equal(layout.content.at(-1).items[0].text,'Outside the box.');
  assert.equal(layout.notes[0].sourceIndex,4);
  assert.equal(layout.notes[0].translation,'来源：逻辑导论。');
});

test('review contract preserves semantic fields, table gaps, translations, and distinct source anchors',()=>{
  const table='Reason\tEvidence\tResult\nBirds\t\tFly';
  const diagram={nodes:[{id:'a',text:'Evidence'},{id:'b',text:'Claim'},{id:'c',text:'Reasons'}],edges:[{from:'a',to:'b',label:'supports'},{from:'c',to:'b',label:'supports'}]};
  const blocks=[{kind:'title',titleRole:'opening',text:'Arguments'},{...body,groupId:'box1',boxRole:'definition'},
    {kind:'table',text:table,headerRows:1},{kind:'diagram',text:'Evidence supports Claim. Reasons supports Claim.',diagram},
    {kind:'footnote',text:'1. Source: Logic.'}];
  const reviewed=validatePageLayout(JSON.stringify(blocks),blocks.map(b=>b.text).join('\n\n'),[{...body,sourceIndex:5}]);
  assert.equal(reviewed.layoutVersion,2);
  assert.equal(reviewed.paragraphs[1].translation,body.translation);
  assert.equal(reviewed.paragraphs[1].sourceIndex,5);
  assert.equal(new Set(reviewed.paragraphs.map(b=>b.sourceIndex)).size,5);
  assert.equal(reviewed.paragraphs[2].text,table);
  assert.deepEqual(reviewed.paragraphs[3].diagram,diagram);
  assert.equal(reviewed.paragraphs[1].groupId,'box1');
  assert.throws(()=>validatePageLayout(JSON.stringify([{kind:'diagram',text:'Evidence',diagram:{nodes:[{id:'a',text:'Evidence'}],edges:[{from:'a',to:'missing'}]}}]),'Evidence'),/节点或连线/);
  assert.throws(()=>validatePageLayout(JSON.stringify([{kind:'diagram',text:'Evidence',diagram:{nodes:[{id:'a',text:'Invented claim'}],edges:[]}}]),'Evidence'),/标签/);
  assert.throws(()=>validatePageLayout(JSON.stringify([{kind:'paragraph',text:'A short replacement.'}]),body.text.repeat(10)),/差异过大/);
});

test('layout parser accepts JSON wrappers and literal whitespace without inventing missing blocks',()=>{
  const table='Claim\tEvidence\nSample\tObservation';
  const answer='Layout result:\n\x60\x60\x60json\n{"blocks":[{"kind":"table","text":"'+table+'",},],}\n\x60\x60\x60';
  assert.equal(validatePageLayout(answer,table).paragraphs[0].text,table);
  assert.throws(()=>validatePageLayout('{"blocks":[{"kind":"paragraph","text":"An unfinished','Expected full text.'),error=>error.layoutIssue==='format');
  assert.throws(()=>validatePageLayout('{"blocks":[,]}','Expected full text.'),error=>error.layoutIssue==='format');
});

test('review accepts wrapped blocks and known synonyms while retaining semantic checks',()=>{
  const blocks=[
    {type:'section-title',content:'Definition of arguments',translation:'论证的定义'},
    {kind:'ornament',text:'—'},
    {kind:'unfamiliar_prose',text:'An argument offers reasons for a claim.',translation:'论证为主张提供理由。'},
    {kind:'image',text:''},
  ];
  const result=validatePageLayout(JSON.stringify({blocks}),'Definition of arguments\n\nAn argument offers reasons for a claim.',[],null,{acceptTranslations:true});
  assert.deepEqual(result.paragraphs.map(({kind,text})=>[kind,text]),[
    ['heading','Definition of arguments'],['paragraph','An argument offers reasons for a claim.'],['figure','原页图示']
  ]);
  assert.equal(result.paragraphs[1].translation,'论证为主张提供理由。');
  assert.throws(()=>validatePageLayout(JSON.stringify([{kind:'paragraph',translation:'缺少原文'}]),'Original words.'),/第 1 个阅读块缺少原文/);
});

test('a combined running header is recognized and visually reviewed list numbering is never guessed',()=>{
  const pages=[{paragraphs:[{kind:'title',text:'CHAPTER TWO'},{kind:'title',text:'BASICS OF ARGUMENTS'},body]}];
  const layout=arrangeReadingPage([{kind:'title',text:'CHAPTER 2 BASICS OF ARGUMENTS'},body],{pages,pageIndex:1});
  assert.equal(layout.marginalia.length,1);
  const numbered=arrangeReadingPage([1,8,3].map(n=>({kind:'list',text:n+'. A source-selected exercise.'})));
  assert.deepEqual(numbered.content[0].items.map(b=>b.number),[1,8,3]);
});

test('screenshot empty bulb brackets become a section heading even without a following long paragraph',()=>{
  for(const kind of ['paragraph','heading']){
    const result=arrangeReadingPage([{kind,text:'() Definition of arguments'}]);
    assert.equal(result.content[0].kind,'heading');assert.equal(result.content[0].text,'Definition of arguments');
  }
  const result=arrangeReadingPage([{kind:'heading',text:'(Optional) Further reading'}]);
  assert.equal(result.content[0].text,'(Optional) Further reading');
});

test('missing first-page title does not turn the next running header into an opening',()=>{
  const pages=[{paragraphs:[body]},{paragraphs:[{text:'CHAPTER 2'},{kind:'title',text:'BASICS OF ARGUMENTS'},body]}];
  const result=arrangeReadingPage(pages[1].paragraphs,{pages,pageIndex:1});
  assert.equal(result.content.some(b=>b.kind==='title'),false);
  assert.equal(result.marginalia.length,2);
});

test('missing source box or heading fails structural acceptance instead of silently passing as finished',()=>{
  const plan=validateLayoutPlan(JSON.stringify({pageRole:'unknown',chapter:null,headings:[],boxes:[{id:'b',role:'note',start:'This required box starts',end:'and ends with these words'}]}));
  assert.throws(()=>applyLayoutPlan([{kind:'paragraph',text:'Only ordinary text.'}],plan),/内容框的起止原文/);
  const headingPlan=validateLayoutPlan(JSON.stringify({pageRole:'unknown',chapter:null,headings:[{text:'1 Definition of arguments',level:1}],boxes:[]}));
  assert.throws(()=>applyLayoutPlan([{kind:'paragraph',text:'Only ordinary text.'}],headingPlan),/小节标题/);
  const continuation={...headingPlan,headings:[],pageRole:'continuation',chapter:{label:'CHAPTER 2',title:'BASICS OF ARGUMENTS'}};
  assert.equal(applyLayoutPlan([{kind:'title',text:'BASICS OF ARGUMENTS'}],continuation)[0].kind,'header');
});

test('box anchors can span blocks and prefer box edges over incidental prose matches',()=>{
  const input=[
    {kind:'paragraph',text:'First consider the two criteria for a sound argument in general.'},
    {kind:'paragraph',text:'The two criteria'},
    {kind:'paragraph',text:'for a sound argument are:'},
    {kind:'list',text:'• Valid reasoning leads to a conclusion.'},
    {kind:'list',text:'• Its premises are true.'},
    {kind:'footnote',text:'Its premises are true. Compare the related definition.'}
  ];
  const plan={headings:[],boxes:[{id:'criteria',role:'summary',start:'The two criteria for a sound argument',end:'Its premises are true'}]};
  assert.deepEqual(applyLayoutPlan(input,plan).map(b=>b.groupId||null),[null,'criteria','criteria','criteria','criteria',null]);
  const repeated=[...input.slice(1,-1),...input.slice(1,-1)];
  assert.throws(()=>applyLayoutPlan(repeated,plan),/无法唯一定位/);
});

test('photo title split across printed lines is assembled once on the opening page',()=>{
  const plan=validateLayoutPlan(JSON.stringify({pageRole:'opening',chapter:{label:'CHAPTER 2',title:'BASICS OF ARGUMENTS'},headings:[],boxes:[]}));
  const result=applyLayoutPlan([{text:'CHAPTER',kind:'paragraph'},{text:'2',kind:'paragraph'},{text:'BASICS',kind:'paragraph'},{text:'OF ARGUMENTS',kind:'paragraph'},body],plan);
  assert.deepEqual(result.map(b=>b.text),['CHAPTER 2','BASICS OF ARGUMENTS',body.text]);
});

test('a short chapter title never consumes a longer section heading that ends with the same word',()=>{
  const plan=validateLayoutPlan(JSON.stringify({pageRole:'opening',chapter:{label:'CHAPTER 2',title:'Arguments'},headings:[{text:'Definition of arguments',level:1}],boxes:[]}));
  const output=applyLayoutPlan([{kind:'paragraph',text:'Definition of arguments'},body],plan);
  assert.deepEqual(output.slice(0,3).map(b=>b.text),['CHAPTER 2','Arguments','Definition of arguments']);
  assert.equal(output[2].kind,'heading');
});

test('no-text OCR drafts can be recovered by image review, and blank pages require both visual steps to agree',()=>{
  const emptyPlan=validateLayoutPlan(JSON.stringify({pageRole:'blank',chapter:null,headings:[],boxes:[]}));
  assert.equal(validatePageLayout('[]','',[],emptyPlan).blank,true);
  assert.throws(()=>validatePageLayout('[]','Visible words must be retained.',[],emptyPlan),/阅读块/);
  const opening=validateLayoutPlan(JSON.stringify({pageRole:'opening',chapter:{label:'CHAPTER 2',title:'BASICS OF ARGUMENTS'},headings:[],boxes:[]}));
  const result=validatePageLayout(JSON.stringify([body]),'',[],opening);
  assert.deepEqual(result.paragraphs.slice(0,2).map(block=>block.text),['CHAPTER 2','BASICS OF ARGUMENTS']);
});

test('reviewed boundaries stay aligned while true absolute-value bars survive OCR cleanup',()=>{
  const paragraphs=[{text:'Compare these cases',translation:'比较这些情形'},{text:'and consider the assumptions.',translation:'并考虑这些假设。'},{text:'|x + 1|',kind:'paragraph'}];
  const layout=arrangeReadingPage(paragraphs,{reviewed:true});
  assert.deepEqual(layout.content.map(block=>block.text),paragraphs.map(block=>block.text));
});

import {extractPdfText} from '../src/pdf-text.js';
import {paragraphsFromPage} from '../src/ocr-paragraphs.js';
test('digital PDF keeps word gaps and separates columns without trusting broken glyphs',()=>{
  const item=(str,x,width)=>({str,transform:[1,0,0,1,x,50],width,height:10});
  const lines=extractPdfText([item('A clear',0,20),item('claim',24,20),item('Reasons for the claim',300,100)]);
  assert.deepEqual(lines,['A clear claim','Reasons for the claim']);
  assert.deepEqual(extractPdfText([item('A broken glyph is shown here �',0,50)]),[]);
});
test('OCR stage titles and individual criteria survive one text region',()=>{
  const blocks=paragraphsFromPage({text:'Stage 3 Revising\n☆ Check the wording.\n☆ Check the sources.'});
  const view=arrangeReadingPage(blocks);
  assert.equal(view.content[0].kind,'heading');assert.equal(view.content[1].items.length,2);
});
test('chapter opener, lettered alternatives and captions retain their order',()=>{
  const blocks=['CHAPTER 1','CRITICAL THINKING','a. First option.','b. Second option.','Fig. 5 A circular pattern'].map(text=>({text}));
  const view=arrangeReadingPage(blocks);
  assert.deepEqual(view.content.map(b=>b.kind),['chapter-label','title','list-group','caption']);
  assert.equal(view.content[2].items[1].text,'b. Second option.');
});

test('review preserves the identity of repeated examples with different translations',()=>{
  const previous=[{sourceIndex:3,text:'A claim.',translation:'一项主张。'},{sourceIndex:7,text:'A claim.',translation:'一项索赔。'}];
  const view=validatePageLayout(JSON.stringify(previous.map(({text})=>({kind:'paragraph',text}))),'A claim. A claim.',previous);
  assert.deepEqual(view.paragraphs.map(p=>[p.sourceIndex,p.translation]),[[3,'一项主张。'],[7,'一项索赔。']]);
});
test('standalone logical symbols survive the fallback renderer',()=>{
  assert.equal(arrangeReadingPage([{text:'∴'}]).content[0].text,'∴');
});
