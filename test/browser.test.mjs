import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {JSDOM} from 'jsdom';
import {Script} from 'node:vm';
import {localEntries,fingerprint} from '../src/sync-state.js';
import {arrangeReadingPage} from '../src/document-layout.js';
import {dictionaryEntry} from '../worker/dictionary.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
// 页面里的 src/ 模块在测试中被内联成同作用域的普通脚本：去掉 import/export 关键字后按依赖顺序拼接。
// 新增模块时只要在这里登记，不必再改各处的读取代码。
async function inlineModules(...names){
  if(names.includes('cloud-library.js'))names=['upload-engine.js','study-counters.js',...names];
  const sources=[];
  for(const name of names){
    const source=await readFile(new URL('../src/'+name,import.meta.url),'utf8');
    sources.push(source.replace(/^import[^\n]*\n/gm,'').replace(/^export\s+/gm,''));
  }
  return sources.join('\n');
}
test('every classic inline app script parses, not just Vite modules',async()=>{
  for(const file of ['index.html','mobile.html']){
    const html=await readFile(new URL('../'+file,import.meta.url),'utf8');
    for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)){
      if(!/type=["']module["']/.test(match[1]) && !/\bsrc=/.test(match[1])) new Script(match[2],{filename:file});
    }
  }
});
test('the existing app renders and accepts cloud library updates without losing its UI state',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const state={docs:[{id:'test',title:'Synthetic book',author:'Test',category:'Test',status:'reading',color:'new',pages:2,progress:5,time:'0 h'}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));await tick();
  assert.match(w.document.querySelector('#books').textContent,/Synthetic book/);
  state.docs[0].title='Cloud update';w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.dispatchEvent(new w.Event('scribe-cloud-updated'));
  assert.match(w.document.querySelector('#books').textContent,/Cloud update/);
  assert.equal(w.document.querySelector('#docCount').textContent,'1');
  dom.window.close();
});
test('a same-origin private server exposes the independent upload channel without replacing cloud mode',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://reader.example.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;
  w.fetch=async(url)=>url==='/api/health'
    ?{ok:true,json:async()=>({status:'ok',service:'scribe-local'})}
    :new Promise(()=>{});
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));await tick();await tick();
  assert.match(w.document.querySelector('[data-channel="local"]').textContent,/独立服务器/);
  assert.equal(w.document.querySelector('[data-channel="local"]').classList.contains('active'),true);
  assert.match(w.document.querySelector('#phoneHint').textContent,/不同网络/);
  w.document.querySelector('[data-channel="cloud"]').click();
  assert.equal(w.document.querySelector('[data-channel="cloud"]').classList.contains('active'),true);
  dom.window.close();
});
test('library sync preserves edits made during a request and backs up stale-device conflicts',async()=>{
  const dom=new JSDOM('<div id="settings"><div class="settings-grid"></div></div><div class="topbar"></div>',{url:'https://scribe.test',runScripts:'outside-only'});
  const w=dom.window;w.structuredClone=structuredClone;w.setTimeout=()=>0;w.setInterval=()=>0;
  const initial={docs:[{id:'d',progress:10}],cards:[],deletedDocs:[],settings:{}};
  const metadata=Object.fromEntries([...localEntries(initial)].map(([id,entry])=>[id,{kind:entry.kind,id:entry.id,revision:1,fingerprint:fingerprint(entry)}]));
  w.localStorage.setItem('scribe-library-key','a'.repeat(64));
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(initial));w.localStorage.setItem('scribe-sync-meta-v1',JSON.stringify(metadata));
  let reply;const requests=[];
  const cloud={callFunction:async(name,body)=>{assert.equal(name,'scribe-library');assert.equal(body.action,'sync');requests.push(body);return new Promise(resolve=>{reply=resolve;});}};
  const library=await inlineModules('sync-state.js','restore-backup.js','cloud-library.js');
  w.eval(library+'\nwindow.installLibrary=installLibrary;');w.installLibrary(cloud);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));await tick();
  const response=(progress,revision,conflicts=[])=>({entries:[{kind:'doc',entry_id:'d',value:{id:'d',progress},revision,deleted:false},{kind:'preferences',entry_id:'settings',value:{settings:{}},revision:1,deleted:false}],documents:[],conflicts});
  const edit=progress=>w.localStorage.setItem('scribe-local-v1',JSON.stringify({...JSON.parse(w.localStorage.getItem('scribe-local-v1')),docs:[{id:'d',progress}]}));
  edit(20);reply(response(10,1));await tick();
  assert.equal(JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0].progress,20);
  let syncing=cloud.library.sync();await tick();assert.equal(requests.at(-1).changes[0].value.progress,20);reply(response(20,2));await syncing;
  syncing=cloud.library.sync();await tick();reply(response(40,3));await syncing;
  assert.equal(JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0].progress,40);
  edit(30);syncing=cloud.library.sync();await tick();edit(35);reply(response(45,4,[{kind:'doc',id:'d'}]));await syncing;
  assert.equal(JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0].progress,45);
  assert.equal(JSON.parse(w.localStorage.getItem('scribe-sync-conflicts'))[0].value.progress,35);
  assert.equal(Object.keys(JSON.parse(w.localStorage.getItem('scribe-sync-pending'))).length,0);
  dom.window.close();
});

test('a progress edit during delta sync keeps newly completed canonical OCR pages',async()=>{
  const dom=new JSDOM('<div id="settings"><div class="settings-grid"></div></div><div class="topbar"></div>',{url:'https://scribe.test',runScripts:'outside-only'});
  const w=dom.window;w.structuredClone=structuredClone;w.setTimeout=()=>0;w.setInterval=()=>0;
  const initial={docs:[{id:'cloud-a',cloudSessionId:'a',title:'Book',progress:10,sourcePages:[{text:'old OCR'}]}],cards:[],deletedDocs:[],settings:{}};
  w.localStorage.setItem('scribe-library-key','a'.repeat(64));w.localStorage.setItem('scribe-local-v1',JSON.stringify(initial));
  w.localStorage.setItem('scribe-sync-meta-v1',JSON.stringify(Object.fromEntries([...localEntries(initial)].map(([id,entry])=>[id,{kind:entry.kind,id:entry.id,revision:1,fingerprint:fingerprint(entry)}]))));
  let reply;const requests=[];
  const cloud={callFunction:async(name,body)=>{requests.push(body);return new Promise(resolve=>{reply=resolve;});}};
  w.eval(await inlineModules('sync-state.js','restore-backup.js','cloud-library.js')+'\nwindow.installLibrary=installLibrary;');w.installLibrary(cloud);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));await tick();
  w.localStorage.setItem('scribe-local-v1',JSON.stringify({...initial,docs:[{...initial.docs[0],progress:20}]}));
  reply({entries:[{kind:'doc',entry_id:'cloud-a',revision:1,value:localEntries(initial).get('doc:cloud-a').value}],documents:[{...initial.docs[0],cloudVersion:'v2',pages:1,sourcePages:[{text:'new OCR',paragraphs:[{text:'new OCR',translation:'新译文'}]}]}],conflicts:[]});
  await tick();const updated=JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0];
  assert.equal(updated.progress,20);assert.equal(updated.sourcePages[0].text,'new OCR');assert.equal(updated.cloudVersion,'v2');
  const sync=cloud.library.sync();await tick();
  assert.equal(requests.at(-1).knownDocuments['cloud-a'],'v2');assert.equal(requests.at(-1).changes[0].value.sourcePages,undefined);
  reply({entries:[],documents:[],conflicts:[]});await sync;dom.window.close();
});

test('imported documents render one fold flag per paragraph and keep every paragraph translation',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const state={docs:[{id:'cloud-1',title:'Imported paper',cloudSessionId:'session',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'cloud-file',order:1,name:'page-1.png',type:'image/png',url:'https://example.test/page-1.png',text:'First paragraph text.\n\nSecond paragraph text.',paragraphs:[{text:'First paragraph text.',translation:'第一段中文译文。'},{text:'Second paragraph text.',translation:'第二段中文译文。'}],sourceFileId:'11111111-1111-1111-1111-111111111111',pageIndex:0,cloud:true}]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-1',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();
  const paper=w.document.querySelector('#paper');
  assert.equal(paper.querySelectorAll('.src-para').length,2,'one block per paragraph');
  const flags=paper.querySelectorAll('[data-src-trans]');
  assert.equal(flags.length,2,'every paragraph carries its own fold flag');
  assert.equal(paper.querySelectorAll('.src-trans').length,2);
  assert.match(paper.textContent,/第一段中文译文。/);
  assert.ok(paper.querySelectorAll('.para .word.capture-word').length>0,'paragraph words stay clickable');
  const first=w.document.getElementById(flags[0].dataset.srcTrans),second=w.document.getElementById(flags[1].dataset.srcTrans);
  assert.equal(first.classList.contains('show'),false,'translations start folded');
  flags[0].click();
  assert.equal(first.classList.contains('show'),true);
  assert.equal(second.classList.contains('show'),false,'folding one paragraph leaves the others alone');
  assert.match(flags[0].textContent,/收起译文/);
  w.document.querySelector('[data-mode="bi"]').click();
  assert.equal(paper.classList.contains('mode-bi'),true);
  assert.equal(flags.length,2,'reading modes keep the per-paragraph flags in place');
  dom.window.close();
});

test('clicking an imported word collects a card with phonetic and contextual meaning',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  let hover;
  w.setTimeout=(callback,ms)=>{if(ms===240)hover=callback;return ms;};
  w.clearTimeout=ms=>{if(ms===240)hover=null;};
  w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const requests=[];
  let finishLookup;
  w.__scribeCloud={callFunction:async(name,body)=>{requests.push([name,body]);return new Promise(resolve=>{finishLookup=resolve;});},library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const paragraph='Students inherit the culture of their classroom; they also accumulate symbolic capital.';
  const state={docs:[{id:'cloud-3',title:'Imported paper',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'cloud-word',order:1,name:'page-1.png',type:'image/png',url:'https://example.test/page-1.png',text:paragraph,paragraphs:[{text:paragraph,translation:'学生继承课堂文化，同时也积累符号资本。'}],sourceFileId:'33333333-3333-3333-3333-333333333333',pageIndex:0,cloud:true}]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-3',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','b'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();
  const word=term=>[...w.document.querySelectorAll('#paper .word')].find(item=>item.textContent===term);
  const click=element=>element.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));
  const pointer=(element,type)=>element.dispatchEvent(new w.MouseEvent(type,{bubbles:true}));
  const preview=()=>w.document.querySelector('#readerWordPreview');
  const highlighted=()=>w.document.querySelector('#captureTabPanel .card-located');
  const collected=()=>JSON.parse(w.localStorage.getItem('scribe-local-v1')).cards;
  const side=w.document.querySelector('.learn-side');
  Object.defineProperties(side,{scrollHeight:{value:900},clientHeight:{value:200}});
  const bounds=(top,bottom)=>({top,bottom,left:150,width:220});
  w.HTMLElement.prototype.getBoundingClientRect=function(){
    if(this===side)return bounds(60,260);
    if(this.matches('.capture-card')){
      const top=210+[...this.parentNode.querySelectorAll('.capture-card')].indexOf(this)*100-side.scrollTop;
      return bounds(top,top+70);
    }
    return bounds(250,270);
  };
  assert.ok(word('inherit')&&word('accumulate'),'the imported paragraph exposes clickable words');
  pointer(word('inherit'),'pointerover');hover();
  assert.match(preview().textContent,/继承/);
  assert.equal(collected().length,0,'hovering alone does not collect the word');
  pointer(word('inherit'),'pointerout');
  assert.equal(preview().hidden,true);
  click(word('inherit'));await tick();await tick();
  assert.equal(requests.length,0,'a word already in the local dictionary is not sent to the cloud');
  assert.match(highlighted().textContent,/inherit/);
  assert.equal(side.scrollTop,32,'only the right study panel scrolls to expose the card');
  assert.equal(collected()[0].phonetic,'/ɪnˈherɪt/');
  assert.equal(collected()[0].translation,'继承');
  pointer(word('accumulate'),'pointerover');hover();
  assert.match(preview().textContent,/正在查询释义/);
  click(word('accumulate'));await tick();await tick();
  assert.match(highlighted().textContent,/accumulate/);
  assert.equal(side.scrollTop,132);
  assert.equal(requests.length,1,'saving while a hover lookup is pending reuses its request');
  finishLookup({words:[{word:'accumulate',phonetic:'/əˈkjuːmjəleɪt/',meaning:'积累；逐渐聚集'}]});
  await tick();await tick();
  assert.equal(requests[0][0],'scribe-study');
  assert.equal(requests[0][1].action,'define');
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0][1].words)),[{word:'accumulate',sentence:'Students inherit the culture of their classroom; they also accumulate symbolic capital.'}]);
  const card=collected().find(item=>item.term==='accumulate');
  assert.equal(card.phonetic,'/əˈkjuːmjəleɪt/');
  assert.equal(card.meaning,'积累；逐渐聚集','the card must not fall back to a placeholder meaning');
  const panel=w.document.querySelector('#captureTabPanel').textContent;
  assert.match(panel,/\/əˈkjuːmjəleɪt\//);
  assert.match(panel,/积累；逐渐聚集/);
  assert.match(highlighted().textContent,/积累；逐渐聚集/,'the highlight survives a translation update');
  pointer(word('accumulate'),'pointerover');hover();
  assert.match(preview().textContent,/积累；逐渐聚集/);
  side.scrollTop=300;
  click(word('inherit'));
  assert.equal(preview().hidden,true);
  assert.match(highlighted().textContent,/inherit/);
  assert.equal(side.scrollTop,138,'an existing word also scrolls into view');
  assert.equal(collected().length,2,'clicking again locates the same card');
  dom.window.close();
});

test('reordering reader pages writes the new order to the cloud and rolls back when it fails',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const alerts=[];w.alert=message=>alerts.push(String(message));
  const calls=[];
  w.__scribeCloud={callFunction:async(name,body)=>{calls.push([name,JSON.parse(JSON.stringify(body))]);return {ok:true,pages:3};},library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const fileIds=['aaaaaaaa-1111-2222-3333-444444444444','bbbbbbbb-1111-2222-3333-444444444444','cccccccc-1111-2222-3333-444444444444'];
  const page=(index,id)=>({id:'cloud-'+id,order:index+1,name:'page-'+(index+1)+'.png',type:'image/png',url:'https://example.test/'+index+'.png',text:'Paragraph '+(index+1)+'.',paragraphs:[{text:'Paragraph '+(index+1)+'.',translation:'第 '+(index+1)+' 段。'}],sourceFileId:id,pageIndex:index,cloud:true});
  const state={docs:[{id:'cloud-reorder',title:'Reorder me',cloudSessionId:'99999999-8888-7777-6666-555555555555',status:'reading',color:'new',pages:3,progress:0,lastPage:0,sourcePages:[page(0,fileIds[0]),page(1,fileIds[1]),page(2,fileIds[2])]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-reorder',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','c'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();
  const localOrder=()=>JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0].sourcePages.slice().sort((a,b)=>(a.order||0)-(b.order||0)).map(item=>item.sourceFileId);
  assert.deepEqual(localOrder(),fileIds,'pages start in upload order');
  const move=()=>{const buttons=[...w.document.querySelectorAll('#paper [data-move-page]')];return buttons.find(button=>button.dataset.movePage==='0'&&button.dataset.delta==='1');};
  w.document.querySelector('#paper [data-source-reorder]').click();
  assert.ok(move(),'reorder mode exposes per-page move controls');
  move().click();
  await tick();await tick();
  const reorder=calls.find(([name,body])=>name==='scribe-mobile-upload'&&body.action==='reorder');
  assert.ok(reorder,'the new order must be sent to the cloud');
  assert.equal(reorder[1].sessionId,'99999999-8888-7777-6666-555555555555');
  assert.deepEqual(reorder[1].order,[fileIds[1],fileIds[0],fileIds[2]]);
  assert.deepEqual(localOrder(),[fileIds[1],fileIds[0],fileIds[2]],'local order applies immediately');
  // 服务端仍是旧版本时：必须回退本地顺序，并且提示里不出现内部函数名。
  w.__scribeCloud.callFunction=async()=>{throw new Error('不支持的操作。');};
  const moveBack=()=>[...w.document.querySelectorAll('#paper [data-move-page]')].find(button=>button.dataset.movePage==='1'&&button.dataset.delta==='-1');
  assert.ok(moveBack(),'reorder mode stays available after a successful move');
  moveBack().click();
  await tick();await tick();
  assert.deepEqual(localOrder(),[fileIds[1],fileIds[0],fileIds[2]],'a rejected reorder rolls the local order back');
  assert.equal(alerts.length,1,'the user is told the change was not saved');
  assert.doesNotMatch(alerts[0],/scribe-mobile-upload|scribe-study|Edge Function/,'内部函数名不应出现在用户提示里');
  dom.window.close();
});

const BETA_DOM='<div class="nav"></div><div class="topbar"><span id="crumb"></span></div><div id="upload"><div class="upload-grid"></div></div><div id="settings"><div class="settings-grid"></div></div>';
async function betaPage(w,cloud,options){
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;
  w.__scribeCloud=cloud;
  const library=await inlineModules('sync-state.js','restore-backup.js','cloud-library.js');
  const beta=await inlineModules('beta-access.js');
  w.eval(library+'\n'+beta+'\nwindow.installLibrary=installLibrary;window.installBeta=installBeta;');
  w.installBeta(cloud,options);w.installLibrary(cloud,options);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await tick();await tick();await tick();
}

test('restored beta mode refuses anonymous creation and keeps the code entry',async()=>{
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  const calls=[];
  await betaPage(w,{callFunction:async(name,body)=>{calls.push([name,body]);return{};}});
  assert.equal(calls.filter(([name,body])=>name==='scribe-library'&&body.action==='create').length,0,'no anonymous library may be created during the beta');
  const card=w.document.querySelector('#betaCard-upload');
  assert.ok(card,'the upload view carries the beta code card');
  assert.match(card.textContent,/未开启/);
  assert.match(w.document.querySelector('#cloudSyncState').textContent,/内测码未填写/);
  assert.ok(w.document.querySelector('#betaCard-settings'),'settings also offers the beta code card');
  dom.window.close();
});

test('temporary open mode needs no beta code and reuses one creation for concurrent requests',async()=>{
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  const local={docs:[{id:'my-book',title:'Keep my book'}],cards:[{id:'my-word',text:'knowledge'}],settings:{}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(local));
  let finish;const calls=[],key='c'.repeat(64);
  await betaPage(w,{callFunction:async(name,body)=>{
    calls.push([name,body]);
    if(body.action==='create')return new Promise(resolve=>{finish=resolve;});
    return {entries:[],documents:[],conflicts:[]};
  }},{betaRequired:false});
  const first=w.__scribeCloud.library.ensureLibrary(),second=w.__scribeCloud.library.ensureLibrary();
  assert.equal(calls.filter(([,body])=>body.action==='create').length,1);
  assert.match(w.document.querySelector('#betaCard-upload').textContent,/无需内测码/);
  assert.equal(w.document.querySelector('#betaInput-upload'),null);
  assert.equal(w.document.querySelector('#betaGoCode'),null);
  finish({libraryKey:key});assert.equal(await first,key);assert.equal(await second,key);await tick();await tick();
  assert.equal(w.localStorage.getItem('scribe-library-key'),key);
  assert.equal(w.localStorage.getItem('scribe-beta-session'),null,'never invent a beta login');
  assert.equal(JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0].title,'Keep my book');
  assert.equal(JSON.parse(w.localStorage.getItem('scribe-local-v1')).cards[0].text,'knowledge');
  assert.ok(calls.filter(([,body])=>body.action==='sync').every(([,body])=>body.libraryKey===key));
  dom.window.close();
});

test('temporary mode preserves the existing cloud key and beta session without another library',async()=>{
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  const key='d'.repeat(64),session=JSON.stringify({libraryKey:key,mask:'existing'}),calls=[];
  w.localStorage.setItem('scribe-library-key',key);w.localStorage.setItem('scribe-beta-session',session);
  await betaPage(w,{callFunction:async(name,body)=>{calls.push(body);return {entries:[],documents:[],conflicts:[]};}},{betaRequired:false});
  assert.equal(calls.some(body=>body.action==='create'),false);
  assert.equal(w.localStorage.getItem('scribe-library-key'),key);
  assert.equal(w.localStorage.getItem('scribe-beta-session'),session);
  dom.window.close();
});

test('an undeployed cloud gate stays explicit, does not invent credentials and backs off',async()=>{
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  let calls=0;
  await betaPage(w,{callFunction:async()=>{calls++;throw Object.assign(new Error('beta only'),{status:403});}},{betaRequired:false});
  assert.match(w.document.querySelector('#cloudSyncState').textContent,/云端仍在使用旧的准入设置/);
  await assert.rejects(w.__scribeCloud.library.ensureLibrary(),error=>error.code==='TEST_ACCESS_NOT_DEPLOYED');
  assert.equal(calls,1,'do not hammer a blocked cloud');assert.equal(w.localStorage.getItem('scribe-library-key'),null);
  w.document.querySelector('#syncNow').click();await tick();await tick();assert.equal(calls,2,'manual retry is possible after deployment');
  dom.window.close();
});

test('redeeming a beta code stores a permanent session and the next visit syncs with it',async()=>{
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  const calls=[],libraryKey='a'.repeat(64);
  await betaPage(w,{callFunction:async(name,body)=>{calls.push([name,JSON.parse(JSON.stringify(body))]);return name==='scribe-beta'?{mask:'SCRIBE-****-4F2A',label:'内测用户 A',libraryKey,firstDevice:true}:{};}});
  const input=w.document.querySelector('#betaInput-upload');
  input.value='scribe abcd 4f2a';
  w.document.querySelector('#betaRedeem-upload').click();
  await tick();await tick();
  const redeem=calls.find(([name,body])=>name==='scribe-beta'&&body.action==='redeem');
  assert.ok(redeem,'the code is sent to the backend for verification');
  assert.equal(redeem[1].code,'scribe abcd 4f2a','the raw code is what the user typed; normalisation is server side');
  const session=JSON.parse(w.localStorage.getItem('scribe-beta-session'));
  assert.equal(session.libraryKey,libraryKey);
  assert.equal(session.mask,'SCRIBE-****-4F2A');
  assert.match(w.document.querySelector('#betaState-upload').textContent,/已开启/);
  assert.equal(w.document.querySelector('#betaRedeem-upload').hidden,true,'the code input is replaced by the logged-in state');
  dom.window.close();

  // 重新打开页面：会话仍在，云端同步直接使用内测码签发的钥匙，不再新建书库。
  const again=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w2=again.window;
  const calls2=[];
  w2.localStorage.setItem('scribe-beta-session',JSON.stringify({mask:'SCRIBE-****-4F2A',libraryKey,redeemedAt:new Date().toISOString()}));
  await betaPage(w2,{callFunction:async(name,body)=>{calls2.push([name,JSON.parse(JSON.stringify(body))]);return{};}});
  assert.equal(calls2.filter(([name,body])=>name==='scribe-library'&&body.action==='create').length,0,'a logged-in device reuses its key');
  const sync=calls2.find(([name,body])=>name==='scribe-library'&&body.action==='sync');
  assert.equal(sync[1].libraryKey,libraryKey,'the beta key drives the library sync');
  assert.match(w2.document.querySelector('#betaState-upload').textContent,/已开启/);
  again.window.close();
});

test('an invalid beta code is refused without storing a session',async()=>{
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  await betaPage(w,{callFunction:async(name)=>{if(name==='scribe-beta')throw new Error('内测码无效或已输入错误，请核对后重试。');return{};}});
  w.document.querySelector('#betaInput-upload').value='SCRIBE-WRNG-0000';
  w.document.querySelector('#betaRedeem-upload').click();
  await tick();await tick();
  assert.equal(w.localStorage.getItem('scribe-beta-session'),null,'a rejected code must not log the device in');
  assert.match(w.document.querySelector('#betaMessage-upload').textContent,/内测码无效/);
  assert.match(w.document.querySelector('#betaState-upload').textContent,/未开启/);
  dom.window.close();
});

test('a pre-beta device that already holds a library key keeps syncing',async()=>{
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  const legacy='b'.repeat(64),calls=[];
  w.localStorage.setItem('scribe-library-key',legacy);
  await betaPage(w,{callFunction:async(name,body)=>{calls.push([name,JSON.parse(JSON.stringify(body))]);return{};}});
  const sync=calls.find(([name,body])=>name==='scribe-library'&&body.action==='sync');
  assert.ok(sync,'an existing device must not be locked out of its own data');
  assert.equal(sync[1].libraryKey,legacy);
  assert.match(w.document.querySelector('#betaCard-upload').textContent,/尚未绑定内测码/);
  dom.window.close();
});

test('the student app carries no admin console, only the beta code login',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.doesNotMatch(html,/id=["']betaAdmin["']/,'the admin view must not exist inside the student app');
  assert.doesNotMatch(html,/管理入口/,'no admin entry may be offered to students');
  assert.doesNotMatch(html,/beta-admin-row/,'admin list styles belong to the separate console page');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  await betaPage(w,{callFunction:async()=>({}),library:{call:async()=>({sessions:[]}),sync:async()=>{}}});
  assert.equal(w.document.querySelector('#betaAdmin'),null);
  assert.equal([...w.document.querySelectorAll('.nav button')].some(button=>button.dataset.betaAdmin),false,'no admin nav entry is injected');
  assert.match(w.document.querySelector('#betaCard-upload').textContent,/内测码/,'the tester code entry stays');
  dom.window.close();
});

test('the separate admin console stays locked until the server accepts the password',async()=>{
  // 独立页面 /admin.html 与主入口路由 /?admin=1 共用 src/admin-page.js 里的结构与样式。
  const page=await readFile(new URL('../src/admin-page.js',import.meta.url),'utf8');
  const markup=JSON.parse(page.match(/const ADMIN_MARKUP = (.*);/)[1]);
  const style=JSON.parse(page.match(/const ADMIN_STYLE = (.*);/)[1]);
  assert.match(markup,/id="password"/,'共用结构里要有口令输入');
  const dom=new JSDOM('<html><head></head><body></body></html>',{url:'https://scribe.test/admin.html',runScripts:'outside-only'}),w=dom.window;
  w.document.head.appendChild(Object.assign(w.document.createElement('style'),{textContent:style}));
  w.document.body.innerHTML=markup;
  w.confirm=()=>true;
  const copied=[];
  Object.defineProperty(w.navigator,'clipboard',{value:{writeText:async text=>copied.push(text)},configurable:true});
  const calls=[];
  const entry={id:'11111111-2222-3333-4444-555555555555',mask:'SCRIBE-****-4F2A',label:'内测用户 A',revoked:false,bound:true,documents:2,cards:203,devices:2,createdAt:new Date().toISOString(),redeemedAt:new Date().toISOString(),lastSeenAt:new Date().toISOString()};
  const cloud={callFunction:async(name,body)=>{
    calls.push([name,JSON.parse(JSON.stringify(body))]);
    assert.equal(name,'scribe-beta');
    if(body.action==='adminAuth'){if(body.password==='open-sesame')return{ok:true};throw new Error('管理口令不正确。');}
    if(body.action==='adminList')return{codes:[entry]};
    if(body.action==='adminCreate')return{codes:[{code:'SCRIBE-ZZZZ-9999',mask:'SCRIBE-****-9999'}]};
    if(body.action==='adminRevoke')return{ok:true,id:entry.id,revoked:true};
    return{ok:true};
  }};
  const source=(await readFile(new URL('../src/admin-console.js',import.meta.url),'utf8')).replace('export function','function');
  w.eval(source+'\nwindow.installAdminConsole=installAdminConsole;');
  w.installAdminConsole(cloud);
  assert.equal(w.document.querySelector('#gate').hidden,false,'the console starts locked');
  assert.equal(w.document.querySelector('#console').hidden,true);
  assert.equal(calls.length,0,'a locked console asks the server for nothing');
  w.document.querySelector('#password').value='wrong-password';
  w.document.querySelector('#gateButton').click();
  await tick();await tick();
  assert.match(w.document.querySelector('#gateMessage').textContent,/口令不正确/);
  assert.equal(w.document.querySelector('#console').hidden,true);
  assert.equal(calls.filter(([,body])=>body.action==='adminList').length,0,'a rejected password must not reach the list');
  w.document.querySelector('#password').value='open-sesame';
  w.document.querySelector('#gateButton').click();
  await tick();await tick();
  assert.equal(w.document.querySelector('#console').hidden,false,'a verified password opens the console');
  assert.equal(w.document.querySelector('#gate').hidden,true);
  const rowText=w.document.querySelector('#rows').textContent;
  assert.match(rowText,/SCRIBE-\*\*\*\*-4F2A/);
  assert.match(rowText,/203/,'card counts are visible to the owner');
  assert.equal(w.document.querySelector('#statDocuments').textContent,'2');
  assert.equal(w.document.querySelector('#statDevices').textContent,'2');
  // 生成：明文只在这一次显示，可复制。
  w.document.querySelector('#count').value='1';
  w.document.querySelector('#label').value='内测用户 B';
  w.document.querySelector('#create').click();
  await tick();await tick();
  const create=calls.find(([,body])=>body.action==='adminCreate');
  assert.equal(create[1].count,1);
  assert.equal(create[1].label,'内测用户 B');
  assert.equal(create[1].password,'open-sesame','every admin call re-verifies the password server side');
  const generated=w.document.querySelector('#generated');
  assert.equal(generated.hidden,false);
  assert.match(generated.textContent,/SCRIBE-ZZZZ-9999/);
  generated.querySelector('#copyCodes').click();
  await tick();
  assert.deepEqual(copied,['SCRIBE-ZZZZ-9999'],'the plaintext codes can be copied once');
  // 停用：调用服务端动作并刷新列表。
  w.document.querySelector('[data-toggle]').click();
  await tick();await tick();
  const revoked=calls.find(([,body])=>body.action==='adminRevoke');
  assert.equal(revoked[1].id,entry.id);
  assert.equal(revoked[1].password,'open-sesame');
  dom.window.close();
});

const seedDoc=(id,title)=>({id,title,author:'示例',category:'示例',status:'reading',progress:38,pages:342,time:'12.6 h',color:''});
function seedCard(id,term){return {id,type:'word',term,meaning:'示例释义',context:'示例语境',source:'The Sociology of Education · p.137',note:'',due:true};}
// 用真实页面骨架（空 body 会让主脚本在 #heat 等处报错），再注入状态与脚本。
async function freshPage(state,libraryKey){
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const alerts=[];w.alert=message=>alerts.push(String(message));w.confirm=()=>true;
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  if(libraryKey)w.localStorage.setItem('scribe-library-key',libraryKey);
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await tick();await tick();
  return {dom,w,alerts};
}

test('the start-over entry never removes a real workspace and keeps the cloud library link',async()=>{
  const libraryKey='d'.repeat(64);
  const state={docs:[seedDoc('s','示例一'),{id:'real-1',title:'我的文献',status:'reading',progress:12,pages:9,time:'3 h'}],
    cards:[seedCard('c1','agency'),{id:'real-card',type:'word',term:'inherit',meaning:'继承',phonetic:'/ɪnˈherɪt/',translation:'继承',context:'Students inherit the culture.',source:'我的文献',note:'',due:true}],
    deletedDocs:[],minutes:412,vocabTotal:0,reviewed:31,filter:'all',tab:'all',kind:'all',settings:{auto:true,timer:true,glossary:'agency = 能动性'}};
  const {dom,w,alerts}=await freshPage(state,libraryKey);
  const entry=w.document.querySelector('#startExperience');
  assert.ok(entry,'the entry button is injected');
  assert.equal(entry.hidden,true,'a workspace with real content must not offer the start-over button');
  entry.click();
  await tick();
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  assert.deepEqual(saved.docs.map(doc=>doc.id),['real-1'],'the user document survives while the sample is removed');
  assert.deepEqual(saved.cards.map(card=>card.id),['real-card'],'the user card survives while the sample card is removed');
  assert.equal(saved.minutes,412,'study minutes are preserved');
  assert.equal(saved.reviewed,31);
  assert.equal(saved.settings.glossary,'agency = 能动性');
  assert.equal(w.localStorage.getItem('scribe-library-key'),libraryKey,'the cloud library key must never be dropped');
  assert.equal(w.localStorage.getItem('scribe-fresh-experience-v1'),null,'real users are not pushed into zero-data mode');
  assert.match(alerts.join(' '),/保留/);
  dom.window.close();
});

test('a workspace holding only built-in samples can still start from zero',async()=>{
  const libraryKey='e'.repeat(64);
  const state={docs:[seedDoc('s','示例一'),seedDoc('m','示例二'),seedDoc('c','示例三')],
    cards:['c1','c2','c3','c4','c5','c6'].map(id=>seedCard(id,'sample-'+id)),
    deletedDocs:[],minutes:47,vocabTotal:0,reviewed:0,filter:'all',tab:'all',kind:'all',settings:{auto:true,timer:true,glossary:''}};
  const {dom,w}=await freshPage(state,libraryKey);
  const entry=w.document.querySelector('#startExperience');
  assert.equal(entry.hidden,false,'a fresh visitor still sees the start-over button');
  entry.click();
  await tick();
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  assert.equal(saved.docs.length,0);
  assert.deepEqual(saved.cards.map(card=>card.id),['guide']);
  assert.equal(w.localStorage.getItem('scribe-fresh-experience-v1'),'1');
  assert.equal(w.localStorage.getItem('scribe-library-key'),libraryKey,'even a fresh start keeps the cloud link');
  dom.window.close();
});

test('an imported document re-signs expired page links instead of showing missing pages',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const calls=[],fresh='https://example.test/fresh-signed.png';
  w.__scribeCloud={callFunction:async(name,body)=>{
    calls.push([name,JSON.parse(JSON.stringify(body))]);
    if(name==='scribe-mobile-upload'&&body.action==='pages')return {files:[{id:'file-1',url:fresh,order:0,name:'page-1.png'}]};
    return {};
  },library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const stale=Date.now()-3*60*60*1000;
  const state={docs:[{id:'cloud-stale',title:'过期链接文献',cloudSessionId:'77777777-8888-9999-aaaa-bbbbbbbbbbbb',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'cloud-f1',order:1,name:'page-1.png',type:'image/png',url:'https://example.test/expired.png',urlAt:stale,text:'One page of text.',paragraphs:[{text:'One page of text.',translation:'一页正文。'}],sourceFileId:'file-1',pageIndex:0,cloud:true}]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-stale',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','f'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();await tick();
  const refresh=calls.find(([name,body])=>name==='scribe-mobile-upload'&&body.action==='pages');
  assert.ok(refresh,'stale page links must be re-signed on open');
  assert.equal(refresh[1].sessionId,'77777777-8888-9999-aaaa-bbbbbbbbbbbb');
  assert.equal(refresh[1].libraryKey,'f'.repeat(64));
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0].sourcePages[0];
  assert.equal(saved.url,fresh,'the fresh link is written back to the local document');
  assert.ok(saved.urlAt&&Date.now()-saved.urlAt<60000,'the new link is stamped so it is refreshed again only after it ages');
  assert.equal(w.document.querySelector('#sourcePageImage').getAttribute('src'),fresh,'the reader renders the re-signed image');
  assert.match(w.document.querySelector('#paper').textContent,/一页正文。/,'text and translations survive a link refresh');
  dom.window.close();
});

test('a document with no usable page link asks the cloud once, and an image failure falls back gracefully',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const calls=[];
  w.__scribeCloud={callFunction:async(name,body)=>{calls.push([name,JSON.parse(JSON.stringify(body))]);return {files:[]};},library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const state={docs:[{id:'cloud-blank',title:'无链接文献',cloudSessionId:'66666666-7777-8888-9999-aaaaaaaaaaaa',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'cloud-f9',order:1,name:'page-1.png',type:'image/png',url:'',text:'Body text only.',paragraphs:[{text:'Body text only.',translation:'只有正文。'}],sourceFileId:'file-9',pageIndex:0,cloud:true}]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-blank',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','9'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();await tick();
  const refresh=calls.filter(([name,body])=>name==='scribe-mobile-upload'&&body.action==='pages');
  assert.equal(refresh.length,1,'a cloud document with no live link asks exactly once, not in a loop');
  assert.match(w.document.querySelector('#paper').textContent,/正在重新获取/);
  assert.match(w.document.querySelector('#paper').textContent,/只有正文。|正文/,'the recognised text stays readable while links are being re-signed');
  dom.window.close();
});

test('page turning keeps working on a multi-batch cloud document with aged links',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const aged=Date.now()-3*60*60*1000, refreshed=[];
  w.__scribeCloud={callFunction:async(name,body)=>{
    if(name==='scribe-mobile-upload'&&body.action==='pages'){
      refreshed.push(body);
      return {files:pages.map((page,index)=>({id:'f-'+index,url:'https://example.test/signed-'+index+'.png',order:index,name:'p'+index+'.png'}))};
    }
    return {};
  },library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  // 27 页：前 9 页来自原批次目录，后 18 页来自续传批次目录，链接都已过期。
  const pages=[...Array(27)].map((_item,index)=>({id:'cloud-f'+index,order:index+1,name:'page-'+(index+1)+'.png',type:'image/png',
    url:'https://example.test/aged-'+(index<9?'a':'b')+'-'+index+'.png',urlAt:aged,
    text:'Paragraph of page '+(index+1)+'.',
    paragraphs:[{text:'Paragraph of page '+(index+1)+'.',translation:'第 '+(index+1)+' 页译文。'}],
    sourceFileId:'f-'+index,pageIndex:index,cloud:true}));
  const state={docs:[{id:'cloud-many',title:'电脑上传文献（9 个文件）',cloudSessionId:'12121212-3434-5656-7878-909090909090',status:'reading',color:'new',pages:27,progress:0,lastPage:17,sourcePages:pages}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-many',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','7'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();await tick();
  const paper=w.document.querySelector('#paper');
  assert.match(paper.textContent,/第 18 \/ 27 页/,'the reader opens on the remembered page');
  const position=()=>w.document.querySelector('#paper .source-page-position').textContent;
  const next=()=>w.document.querySelector('#paper [data-source-next]');
  const prev=()=>w.document.querySelector('#paper [data-source-prev]');
  next().click();
  await tick();await tick();
  assert.match(position(),/第 19 \/ 27 页/,'next page must advance even when the links were aged and re-signed');
  prev().click();
  await tick();await tick();
  assert.match(position(),/第 18 \/ 27 页/,'previous page must go back');
  prev().click();await tick();await tick();
  assert.match(position(),/第 17 \/ 27 页/);
  assert.ok(refreshed.length>=1,'aged links are re-signed, but that must not block page turning');
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0];
  assert.equal(saved.lastPage,16,'the current page is persisted for the next visit');
  assert.equal(saved.sourcePages.length,27,'no page may be dropped while re-signing');
  assert.match(w.document.querySelector('#paper').textContent,/第 17 页译文。|第 17 页/,'the page body follows the page turn');
  dom.window.close();
});

test('page turning still works when the browser refuses to save local state',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  w.__scribeCloud={callFunction:async()=>({}),library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const page=(index)=>({id:'cloud-f'+index,order:index+1,name:'page-'+(index+1)+'.png',type:'image/png',url:'https://example.test/'+index+'.png',urlAt:Date.now(),text:'Paragraph of page '+(index+1)+'.',paragraphs:[{text:'Paragraph of page '+(index+1)+'.',translation:'第 '+(index+1)+' 页译文。'}],sourceFileId:'f-'+index,pageIndex:index,cloud:true});
  const state={docs:[{id:'cloud-full',title:'存储已满的文献',status:'reading',color:'new',pages:5,progress:0,lastPage:0,sourcePages:[0,1,2,3,4].map(page)}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-full',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  // 模拟配额写满：之后所有写入都会失败（用原型补丁，和 cloud-library 的拦截方式一致）。
  const proto=Object.getPrototypeOf(w.localStorage);
  const originalSet=proto.setItem;
  let blocked=false;
  proto.setItem=function(name,value){if(blocked&&name==='scribe-local-v1')throw new Error('QuotaExceededError');return originalSet.call(this,name,value);};
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await tick();await tick();
  blocked=true;
  let threw=false;
  try{w.localStorage.setItem('scribe-local-v1','{}');}catch(error){threw=true;}
  assert.equal(threw,true,'the test must actually block writes');
  const position=()=>w.document.querySelector('#paper .source-page-position').textContent;
  assert.match(position(),/第 1 \/ 5 页/);
  w.document.querySelector('#paper [data-source-next]').click();
  await tick();await tick();
  assert.match(position(),/第 2 \/ 5 页/,'下一頁 must still turn when the local write fails');
  w.document.querySelector('#paper [data-source-next]').click();
  await tick();await tick();
  assert.match(position(),/第 3 \/ 5 页/);
  w.document.querySelector('#paper [data-source-prev]').click();
  await tick();await tick();
  assert.match(position(),/第 2 \/ 5 页/);
  assert.match(w.document.querySelector('#paper').textContent,/本机存储空间不足/,'the user is told the progress could not be saved');
  assert.match(w.document.querySelector('#paper').textContent,/第 2 页译文。/,'the page body follows the turn');
  dom.window.close();
});

test('redeeming a code from another library really switches the device over',async()=>{
  const oldKey='1'.repeat(64),newKey='2'.repeat(64),calls=[];
  const cloudDocs=[{id:'cloud-real',title:'真实书库文献',pages:27,sourcePages:[{id:'p1',order:1,name:'p1.png',type:'image/png',url:'https://example.test/p1.png',text:'Real page.'}]}];
  const cloud={callFunction:async(name,body)=>{
    calls.push([name,JSON.parse(JSON.stringify(body))]);
    if(name==='scribe-beta')return {mask:'SCRIBE-****-4F2A',label:'内测用户 A',libraryKey:newKey};
    if(name==='scribe-library'&&body.action==='validate')return {libraryId:'lib-real'};
    if(name==='scribe-library'&&body.action==='sync'){
      if(body.libraryKey===oldKey)return {entries:[],documents:[],conflicts:[]};
      return {entries:[{kind:'doc',entry_id:'cloud-real',value:cloudDocs[0],revision:1,deleted:false}],documents:cloudDocs,conflicts:[]};
    }
    return {};
  }};
  // 这台设备原本连着另一个（旧的）书库，本机还有一份旧文献。
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.localStorage.setItem('scribe-library-key',oldKey);
  w.localStorage.setItem('scribe-local-v1',JSON.stringify({docs:[{id:'cloud-old',title:'旧书库文献',pages:9,sourcePages:[{id:'o1',order:1,name:'o1.png',type:'image/png',url:'https://example.test/o1.png',text:'Old page.'}]}],cards:[],deletedDocs:[],minutes:0,settings:{}}));
  await betaPage(w,cloud);
  assert.equal(calls.filter(([name,body])=>name==='scribe-library'&&body.action==='create').length,0);
  w.document.querySelector('#betaInput-upload').value='SCRIBE-ABCD-4F2A';
  w.document.querySelector('#betaRedeem-upload').click();
  await tick();await tick();await tick();
  assert.equal(w.localStorage.getItem('scribe-library-key'),newKey,'设备必须切到内测码所属的书库');
  const session=JSON.parse(w.localStorage.getItem('scribe-beta-session'));
  assert.equal(session.libraryKey,newKey);
  const pulled=calls.filter(([name,body])=>name==='scribe-library'&&body.action==='sync'&&body.libraryKey===newKey);
  assert.ok(pulled.length>=1,'切换后必须拉取新书库的数据');
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  assert.deepEqual(saved.docs.map(doc=>doc.id),['cloud-real'],'界面显示的是新书库的文献');
  assert.equal(saved.docs[0].pages,27);
  const backup=JSON.parse(w.localStorage.getItem('scribe-last-workspace'));
  assert.equal(backup.libraryKey,oldKey,'切换前会留一份可回滚的备份');
  dom.window.close();

  // 另一种情况：内测码绑定的就是本机现有书库 —— 必须原地保留，不能清数据。
  const dom2=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w2=dom2.window;
  const sameCalls=[];
  const keepKey='3'.repeat(64);
  w2.localStorage.setItem('scribe-library-key',keepKey);
  w2.localStorage.setItem('scribe-local-v1',JSON.stringify({docs:[{id:'cloud-mine',title:'我的 27 页文献',pages:27,sourcePages:[{id:'m1',order:1,name:'m1.png',type:'image/png',url:'https://example.test/m1.png',text:'My page.'}]}],cards:[{id:'card-1',type:'word',term:'inherit'}],deletedDocs:[],minutes:412,settings:{}}));
  await betaPage(w2,{callFunction:async(name,body)=>{
    sameCalls.push([name,JSON.parse(JSON.stringify(body))]);
    if(name==='scribe-beta')return {mask:'SCRIBE-****-4F2A',label:'',libraryKey:keepKey,reused:true};
    return {};
  }});
  w2.document.querySelector('#betaInput-upload').value='SCRIBE-ABCD-4F2A';
  w2.document.querySelector('#betaRedeem-upload').click();
  await tick();await tick();await tick();
  assert.equal(w2.localStorage.getItem('scribe-library-key'),keepKey,'绑定到本机书库时钥匙不变');
  const kept=JSON.parse(w2.localStorage.getItem('scribe-local-v1'));
  assert.deepEqual(kept.docs.map(doc=>doc.id),['cloud-mine'],'绑定不能清掉本机文献');
  assert.equal(kept.cards.length,1);
  assert.equal(kept.minutes,412);
  assert.equal(sameCalls.filter(([name,body])=>name==='scribe-library'&&body.action==='validate').length,0,'绑定本机书库时不应该走切换流程');
  dom2.window.close();
});

test('each clicked word is looked up immediately and in parallel with earlier ones',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const requests=[],settle=[];
  w.__scribeCloud={callFunction:async(name,body)=>{
    if(name==='scribe-study'&&body.action==='define'){
      requests.push(body.words[0].word);
      // 挂起：模拟正在思考的模型，看看第二张卡会不会被第一张卡挡住。
      return await new Promise(resolve=>settle.push(()=>resolve({words:[{word:body.words[0].word,phonetic:'/'+body.words[0].word+'/',gloss:'简释',meaning:body.words[0].word+' 的语境释义'}]})));
    }
    return {};
  },library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const paragraph='Students accumulate symbolic capital during seminars.';
  const state={docs:[{id:'cloud-words',title:'点词测试',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'cp1',order:1,name:'p1.png',type:'image/png',url:'https://example.test/p1.png',text:paragraph,paragraphs:[{text:paragraph,translation:'学生在研讨课上积累符号资本。'}],sourceFileId:'f1',pageIndex:0,cloud:true}]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-words',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','h'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();
  const word=term=>[...w.document.querySelectorAll('#paper .word')].find(item=>item.textContent===term);
  const click=element=>element.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));
  click(word('accumulate'));
  await tick();await tick();
  assert.deepEqual(requests,['accumulate'],'点一下就应该立刻发出查询，不需要再点第二次');
  click(word('capital'));
  await tick();await tick();
  assert.deepEqual(requests,['accumulate','capital'],'第二张卡不能被第一张卡挡住，两个查询要并行');
  assert.equal(settle.length,2,'两个查询都在进行中');
  settle[1]();// 后点的词先回来也要能正确落到自己的卡片上
  await tick();await tick();
  const cards=()=>JSON.parse(w.localStorage.getItem('scribe-local-v1')).cards;
  const capital=cards().find(card=>card.term==='capital');
  assert.equal(capital.translation,'capital 的语境释义','后点的词先返回时也要写回自己的卡片');
  assert.equal(capital.phonetic,'/capital/');
  assert.equal(cards().find(card=>card.term==='accumulate').translation,'','先点的词还没返回，不能被顶替');
  settle[0]();
  await tick();await tick();
  const accumulate=cards().find(card=>card.term==='accumulate');
  assert.equal(accumulate.translation,'accumulate 的语境释义','先点的词返回后同样要写回自己的卡片');
  assert.equal(accumulate.phonetic,'/accumulate/');
  assert.equal(requests.length,2,'同一张卡不会因为渲染而重复请求');
  dom.window.close();
});

test('clicking a word that is already selected still adds it in one click',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const requests=[];
  w.__scribeCloud={callFunction:async(name,body)=>{if(name==='scribe-study'&&body.action==='define')requests.push(body.words[0].word);return {words:[{word:'capital',phonetic:'/ˈkæpɪtl/',gloss:'资本',meaning:'资本；此处指符号资本'}]};},library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const paragraph='Students accumulate symbolic capital during seminars.';
  const state={docs:[{id:'cloud-sel',title:'选中点词',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'cp1',order:1,name:'p1.png',type:'image/png',url:'https://example.test/p1.png',text:paragraph,paragraphs:[{text:paragraph,translation:'学生在研讨课上积累符号资本。'}],sourceFileId:'f1',pageIndex:0,cloud:true}]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-sel',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','i'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();
  const target=[...w.document.querySelectorAll('#paper .word')].find(item=>item.textContent==='capital');
  // 模拟“这个词此刻正被选中”的点击：旧逻辑会把它当成划选而忽略掉。
  const selection=w.getSelection(),range=w.document.createRange();
  range.selectNodeContents(target);selection.removeAllRanges();selection.addRange(range);
  assert.equal(w.getSelection().toString().trim(),'capital');
  target.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));
  await tick();await tick();
  assert.deepEqual(requests,['capital'],'选中状态下点词也要一次就发起查询');
  const card=JSON.parse(w.localStorage.getItem('scribe-local-v1')).cards.find(item=>item.term==='capital');
  assert.ok(card,'一次点击就要建卡');
  assert.equal(card.translation,'资本；此处指符号资本');
  assert.equal(w.getSelection().toString().trim(),'','处理完点词后清掉选区，避免菜单残留');
  dom.window.close();
});

test('captured words are re-marked right after a page render and the clicked word flashes',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  w.__scribeCloud={callFunction:async(name,body)=>name==='scribe-study'&&body.action==='define'?{words:[{word:body.words[0].word,phonetic:'/'+body.words[0].word+'/',gloss:'简释',meaning:'语境释义'}]}:{},library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const first='The first page mentions nothing of interest.',second='A second page about memory and attention.';
  const page=(index,text)=>({id:'pg'+index,order:index+1,name:'p'+(index+1)+'.png',type:'image/png',url:'https://example.test/'+index+'.png',urlAt:Date.now(),text,paragraphs:[{text,translation:'第 '+(index+1)+' 页译文。'}],sourceFileId:'f'+index,pageIndex:index,cloud:true});
  const state={docs:[{id:'cloud-mark',title:'标记测试',status:'reading',color:'new',pages:2,progress:0,lastPage:0,sourcePages:[page(0,first),page(1,second)]}],
    cards:[{id:'card-1',type:'word',term:'memory',meaning:'记忆',phonetic:'/ˈmeməri/',translation:'记忆',gloss:'记忆',context:second,source:'标记测试',note:'',due:true}],
    deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-mark',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','j'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();await tick();
  const find=(term)=>[...w.document.querySelectorAll('#paper .word')].find(item=>item.textContent===term);
  assert.ok(find('first'),'the first page renders');
  w.document.querySelector('#paper [data-source-next]').click();
  await tick();await tick();await tick();
  const memory=find('memory');
  assert.ok(memory,'the second page renders after the page turn');
  assert.equal(memory.classList.contains('captured'),true,'已收藏的词在翻页后立刻高亮，不需要再点一次');
  memory.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));
  await tick();
  assert.equal(memory.classList.contains('word-flash'),true,'点词时正文里那个词会闪动提示');
  dom.window.close();
});

test('the top pager turns pages and every page turn returns to the top of the page',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;
  const scrolls=[];
  w.scrollTo=(options)=>{scrolls.push(options);};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  w.__scribeCloud={callFunction:async()=>({}),library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const page=(index)=>({id:'tp'+index,order:index+1,name:'p'+(index+1)+'.png',type:'image/png',url:'https://example.test/'+index+'.png',urlAt:Date.now(),text:'Page number '+(index+1)+'.',paragraphs:[{text:'Page number '+(index+1)+'.',translation:'第 '+(index+1)+' 页。'}],sourceFileId:'tf'+index,pageIndex:index,cloud:true});
  const state={docs:[{id:'cloud-pager',title:'顶部翻页',status:'reading',color:'new',pages:3,progress:0,lastPage:0,sourcePages:[0,1,2].map(page)}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-pager',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','k'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();
  const paper=w.document.querySelector('#paper');
  const pagers=[...paper.querySelectorAll('.source-page-position')];
  assert.equal(pagers.length,2,'顶部和底部各有一条翻页条');
  const position=pagers[0].textContent;
  assert.match(position,/第 1 \/ 3 页/);
  const topNext=paper.querySelector('.source-page-tools-top [data-source-next]');
  assert.ok(topNext,'顶部翻页条要能翻页');
  scrolls.length=0;
  topNext.click();
  await tick();await tick();
  assert.match(w.document.querySelector('#paper .source-page-position').textContent,/第 2 \/ 3 页/,'顶部翻页条与底部同步');
  assert.ok(scrolls.some(options=>options&&options.top===0),'翻页后回到页面顶端');
  const bottomPrev=[...w.document.querySelectorAll('#paper [data-source-prev]')].pop();
  bottomPrev.click();
  await tick();await tick();
  assert.match(w.document.querySelector('#paper .source-page-position').textContent,/第 1 \/ 3 页/,'底部翻页条也能用');
  dom.window.close();
});

test('a word lookup that never answers times out with a retry hint',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  // 让所有定时器都尽快触发，用它验证 20 秒超时后的提示（真实环境就是等 20 秒）。
  w.setTimeout=(fn,ms)=>globalThis.setTimeout(fn,Math.min(Number(ms)||0,5));
  w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  w.__scribeCloud={callFunction:async(name,body)=>name==='scribe-study'&&body.action==='define'?new Promise(()=>{}):{},library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const paragraph='Students accumulate symbolic capital during seminars.';
  const state={docs:[{id:'cloud-slow',title:'超时测试',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'sp1',order:1,name:'p1.png',type:'image/png',url:'https://example.test/p1.png',urlAt:Date.now(),text:paragraph,paragraphs:[{text:paragraph,translation:'学生在研讨课上积累符号资本。'}],sourceFileId:'sf1',pageIndex:0,cloud:true}]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-slow',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','l'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();
  const target=[...w.document.querySelectorAll('#paper .word')].find(item=>item.textContent==='accumulate');
  target.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));
  await new Promise(resolve=>globalThis.setTimeout(resolve,40));
  await tick();await tick();
  const card=JSON.parse(w.localStorage.getItem('scribe-local-v1')).cards.find(item=>item.term==='accumulate');
  assert.ok(card,'点词先建卡');
  assert.match(String(card.lookupError),/查询超时/,'长时间没有响应要给出可重试的提示，而不是永远停在“正在查询”');
  assert.equal(card.lookupFailed,true);
  dom.window.close();
});

test('a definition written while a sync is in flight is not reverted by the stale snapshot',async()=>{
  const dom=new JSDOM('<div id="settings"><div class="settings-grid"></div></div><div class="topbar"></div>',{url:'https://scribe.test',runScripts:'outside-only'});
  const w=dom.window;w.structuredClone=structuredClone;w.setTimeout=()=>0;w.setInterval=()=>0;
  // 卡片已经建好，但还没查到释义（真实流程：点词后立刻建卡，查词结果几秒后才回来）。
  const card={id:'card-new',type:'word',term:'socioeconomic',meaning:'正在查询音标与语境释义…',phonetic:'',translation:'',context:'socioeconomic status matters',source:'x',note:'',due:true};
  const initial={docs:[],cards:[card],deletedDocs:[],settings:{}};
  w.localStorage.setItem('scribe-library-key','a'.repeat(64));
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(initial));
  // 每次同步调用都排队等待手动应答，方便精确控制「请求进行中」这个时刻。
  const resolvers=[];
  const cloud={callFunction:async(name,body)=>{assert.equal(body.action,'sync');return await new Promise(resolve=>resolvers.push(resolve));}};
  const library=await inlineModules('sync-state.js','restore-backup.js','cloud-library.js');
  w.eval(library+'\nwindow.installLibrary=installLibrary;');
  w.installLibrary(cloud);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await tick();
  // 初次同步（挂载时）先应答，让同步器空闲下来。
  assert.equal(resolvers.length,1,'挂载时会先同步一次');
  resolvers.shift()({entries:[{kind:'card',entry_id:'card-new',value:card,revision:1,deleted:false}],documents:[],conflicts:[]});
  await tick();await tick();
  // 点词后本地又改过这张卡（此刻它是待发内容）。
  const beforeSync=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  beforeSync.cards[0]={...beforeSync.cards[0],context:'socioeconomic status matters a lot'};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(beforeSync));
  const syncing=cloud.library.sync();
  await tick();
  assert.equal(resolvers.length,1,'这次同步正在请求中');
  // 请求进行中，查词结果回来了：写入音标、简释与释义。
  const withAnswer=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  withAnswer.cards[0]={...withAnswer.cards[0],phonetic:'/ˌsəʊsiəʊekəˈnɒmɪk/',gloss:'社会经济的',translation:'社会经济地位的',meaning:'社会经济的；与社会社会经济地位有关'};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(withAnswer));
  // 同步响应回来，服务端并不知道这条新释义。
  resolvers.shift()({entries:[{kind:'card',entry_id:'card-new',value:card,revision:1,deleted:false},{kind:'preferences',entry_id:'settings',value:{settings:{}},revision:1,deleted:false}],documents:[],conflicts:[]});
  await syncing;
  await tick();
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1')).cards[0];
  assert.equal(saved.translation,'社会经济地位的','请求期间写入的释义不能被请求开始时的旧快照冲掉');
  assert.equal(saved.phonetic,'/ˌsəʊsiəʊekəˈnɒmɪk/');
  assert.equal(saved.gloss,'社会经济的');
  assert.doesNotMatch(String(saved.meaning),/正在查询/,'不能退回“正在查询”的占位文案');
  // 待发镜像是“引用 + 短指纹”：内容始终取自 STATE（避免再存一份整库副本撑爆配额），
  // 所以这里校验引用仍在排队，且真正的内容最新。
  const pending=JSON.parse(w.localStorage.getItem('scribe-sync-pending'));
  assert.equal(Boolean(pending['card:card-new']),true,'这次编辑仍然排队等待下一次同步');
  assert.equal(pending['card:card-new'].deleted,false);
  assert.equal(pending['card:card-new'].value,undefined,'待发镜像不再复制整份内容');
  dom.window.close();
});

test('the card panel repaints from stored state even if a render callback was missed',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  const timers=[];
  w.setTimeout=(fn,ms)=>{timers.push({fn,ms});return 0;};
  w.setInterval=(fn,ms)=>{if(Number(ms)===2000)timers.push({fn,ms,interval:true});return 0;};
  w.fetch=()=>new Promise(()=>{});
  w.__scribeCloud={callFunction:async()=>new Promise(()=>{}),library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const paragraph='Students accumulate symbolic capital during seminars.';
  const state={docs:[{id:'cloud-panel',title:'面板对账',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'pp1',order:1,name:'p1.png',type:'image/png',url:'https://example.test/p1.png',urlAt:Date.now(),text:paragraph,paragraphs:[{text:paragraph,translation:'学生在研讨课上积累符号资本。'}],sourceFileId:'pf1',pageIndex:0,cloud:true}]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-panel',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','m'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();
  const target=[...w.document.querySelectorAll('#paper .word')].find(item=>item.textContent==='accumulate');
  target.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));
  await tick();await tick();
  assert.match(w.document.querySelector('#captureTabPanel').textContent,/正在查询音标与语境释义/, '点词后先显示查询中');
  // 模拟“查词结果已经写入状态，但那次渲染没能反映出来”：直接改存储，不碰面板。
  const current=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  const card=current.cards.find(item=>item.term==='accumulate');
  card.phonetic='/əˈkjuːmjəleɪt/';card.gloss='积累';card.translation='积累；逐渐积累';card.meaning='积累；逐渐积累（语境释义）';
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(current));
  assert.match(w.document.querySelector('#captureTabPanel').textContent,/正在查询/, '面板此刻可能还是旧内容（这就是用户看到的现象）');
  // 对账定时器跑一次，面板必须自己补上最新释义。
  const sweep=timers.find(item=>item.interval&&item.ms===2000);
  assert.ok(sweep,'存在面板对账定时器');
  sweep.fn();
  await tick();
  const panel=w.document.querySelector('#captureTabPanel').textContent;
  assert.match(panel,/\/əˈkjuːmjəleɪt\//,'面板会自动补上音标');
  assert.match(panel,/积累；逐渐积累/,'面板会自动补上语境释义');
  assert.doesNotMatch(panel,/正在查询/,'补渲染后不再停留在“正在查询”');
  dom.window.close();
});

test('a page stored with paragraphs only still renders its text and translations',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  w.__scribeCloud={callFunction:async()=>({}),library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  // text 为空、只有逐段结构（服务端为了省本机存储不再重复下发整页原文）
  const paragraphs=[{text:'First stored paragraph.',translation:'第一段译文。'},{text:'Second stored paragraph.',translation:'第二段译文。'}];
  const state={docs:[{id:'cloud-compact',title:'压缩存储',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'cc1',order:1,name:'p1.png',type:'image/png',url:'https://example.test/p1.png',urlAt:Date.now(),text:'',paragraphs,sourceFileId:'cf1',pageIndex:0,cloud:true}]}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-compact',settings:{auto:true,timer:true,glossary:''}};
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.localStorage.setItem('scribe-library-key','n'.repeat(64));
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  await tick();await tick();
  const paper=w.document.querySelector('#paper');
  assert.equal(paper.querySelectorAll('.src-para').length,2,'逐段结构单独存在时也要按段落渲染');
  assert.match(paper.textContent,/First stored paragraph\./);
  assert.match(paper.textContent,/第二段译文。/);
  assert.doesNotMatch(paper.textContent,/暂未能从这一页识别出正文文字/,'不能因为没有整页原文就说识别不到文字');
  dom.window.close();
});

test('a full local store never blocks the upload flow and offers a cleanup',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const calls=[];
  w.__scribeCloud={callFunction:async(name,body)=>{calls.push([name,JSON.parse(JSON.stringify(body))]);return {};},library:{call:async()=>({sessions:[]}),sync:async()=>{}}};
  const doc={id:'cloud-full',title:'存储写满',status:'reading',color:'new',pages:1,progress:0,lastPage:0,sourcePages:[{id:'cf1',order:1,name:'p1.png',type:'image/png',url:'https://example.test/p1.png',urlAt:Date.now(),text:'',paragraphs:[{text:'Body.',translation:'正文。'}],sourceFileId:'f1',pageIndex:0,cloud:true}]};
  w.localStorage.setItem('scribe-library-key','o'.repeat(64));
  w.localStorage.setItem('scribe-local-v1',JSON.stringify({docs:[doc],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',activeDocId:'cloud-full',settings:{}}));
  // 让所有 STATE 之外的空间也被占满：任何写入都会抛配额错误。
  const proto=Object.getPrototypeOf(w.localStorage),original=proto.setItem;
  let blocked=false;
  proto.setItem=function(name,value){if(blocked)throw new Error("Failed to execute 'setItem' on 'Storage': Setting the value of '"+name+"' exceeded the quota.");return original.call(this,name,value);};
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  // 真实场景：先正常用过一次，再把存储写满。
  await tick();await tick();
  blocked=true;
  // 再点一个词、并触发一次同步：都不应该抛出浏览器原始错误。
  const target=[...w.document.querySelectorAll('#paper .word')].find(item=>item.textContent==='Body');
  target.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true}));
  await tick();await tick();
  const panel=w.document.querySelector('#captureTabPanel').textContent;
  assert.match(panel,/本机存储空间不足/,'存储写满时要明确说明“这次没能保存”，而不是看起来点了没反应');
  blocked=false;
  dom.window.close();
});

test('desktop upload submits the whole confirmed queue to cloud in user-selected order',async()=>{
  const dom=new JSDOM('<div id="upload"><div class="notice"></div><div id="drop"><input id="fileInput"><span class="tiny muted"></span></div><div id="fileRow"><span id="fileName"></span><span id="fileMeta"></span></div><button id="process"></button></div><div id="steps"></div>',{url:'https://scribe.test',runScripts:'outside-only'});
  const w=dom.window;w.TextEncoder=TextEncoder;w.fetch=()=>{throw new Error('Must not call local server')};
  const uploaded=[],calls=[];
  w.__scribeCloud={callFunction:async(name,body)=>{calls.push(body);return{};},library:{createSession:async()=>({token:'batch',sessionId:'session'}),upload:async(token,file,order)=>uploaded.push([file.name,order]),sync:async()=>{},awaitBatch:async()=>{throw new Error('Synthetic offline pause after durable submission');}}};
  w.eval(await readFile(new URL('../public/import-queue.js',import.meta.url),'utf8'));w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  const input=w.document.querySelector('#fileInput');Object.defineProperty(input,'files',{value:['a','b','c'].map(name=>new w.File(['page'],name+'.txt',{type:'text/plain'}))});input.dispatchEvent(new w.Event('change',{bubbles:true}));await tick();
  w.document.querySelector('[aria-label="下移"]').click();w.document.querySelector('#process').click();await tick();
  assert.deepEqual(uploaded,[['b.txt',0],['a.txt',1],['c.txt',2]]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[{action:'complete',token:'batch'}]);
  assert.equal(w.document.querySelector('#fileInput').disabled,true);
  assert.match(w.document.querySelector('#computerQueueHint').textContent,/Synthetic offline/);
  dom.window.close();
});

test('a large PDF is split into one upload per page before it reaches the cloud',async()=>{
  const dom=new JSDOM('<div id="upload"><div class="notice"></div><div id="drop"><input id="fileInput"><span class="tiny muted"></span></div><div id="fileRow"><span id="fileName"></span><span id="fileMeta"></span></div><button id="process"></button></div><div id="steps"></div>',{url:'https://scribe.test',runScripts:'outside-only'});
  const w=dom.window;w.TextEncoder=TextEncoder;w.fetch=()=>{throw new Error('Must not call local server')};
  const uploaded=[],sessions=[],exploded=[];
  // 模拟 19 MB、30 页的 PDF：浏览器端拆成 30 张页面图，云端每次只读一页。
  w.__scribeExplodePdf=async(file,onProgress)=>{exploded.push(file.name);return Array.from({length:30},(_,index)=>{onProgress(index+1,30);return new w.File(['jpeg'],'未命名1 · 第 '+String(index+1).padStart(2,'0')+' 页.jpg',{type:'image/jpeg'});});};
  w.__scribeCloud={callFunction:async()=>({}),library:{createSession:async(body)=>{sessions.push(body);return{token:'batch',sessionId:'session'};},upload:async(token,file,order)=>uploaded.push([file.name,file.type,order]),sync:async()=>{},awaitBatch:async()=>{throw new Error('Synthetic pause');}}};
  w.eval(await readFile(new URL('../public/import-queue.js',import.meta.url),'utf8'));w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  const input=w.document.querySelector('#fileInput');
  Object.defineProperty(input,'files',{value:[new w.File(['%PDF-1.4'],'未命名1.pdf',{type:'application/pdf'})]});
  input.dispatchEvent(new w.Event('change',{bubbles:true}));await tick();await tick();
  assert.deepEqual(exploded,['未命名1.pdf']);
  assert.equal(w.document.querySelectorAll('#computerQueue .computer-queue-item').length,30,'队列里是 30 个页面而不是 1 个整份 PDF');
  w.document.querySelector('#process').click();await tick();await tick();
  assert.equal(uploaded.length,30);
  assert.ok(uploaded.every(([name,type],index)=>type==='image/jpeg'&&uploaded[index][2]===index),'每页按原页序作为单独的图片上传');
  assert.equal(uploaded[0][0],'未命名1 · 第 01 页.jpg');assert.equal(uploaded[29][0],'未命名1 · 第 30 页.jpg');
  assert.deepEqual(JSON.parse(JSON.stringify(sessions)),[{title:'未命名1'}],'书名沿用 PDF 文件名');
  dom.window.close();
});

test('a PDF the browser cannot split is still queued as one file with an explanation',async()=>{
  const dom=new JSDOM('<div id="upload"><div class="notice"></div><div id="drop"><input id="fileInput"><span class="tiny muted"></span></div><div id="fileRow"><span id="fileName"></span><span id="fileMeta"></span></div><button id="process"></button></div><div id="steps"></div>',{url:'https://scribe.test',runScripts:'outside-only'});
  const w=dom.window;w.TextEncoder=TextEncoder;w.console={...console,warn(){}};
  w.__scribeExplodePdf=async()=>{throw new Error('Invalid PDF structure');};
  w.__scribeCloud={callFunction:async()=>({}),library:{}};
  w.eval(await readFile(new URL('../public/import-queue.js',import.meta.url),'utf8'));w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  const input=w.document.querySelector('#fileInput');
  Object.defineProperty(input,'files',{value:[new w.File(['x'],'broken.pdf',{type:'application/pdf'})]});
  input.dispatchEvent(new w.Event('change',{bubbles:true}));await tick();await tick();
  assert.equal(w.document.querySelectorAll('#computerQueue .computer-queue-item').length,1);
  assert.match(w.document.querySelector('#fileMeta').textContent,/broken\.pdf 无法在浏览器拆页/);
  dom.window.close();
});

test('a data backup from another project restores its documents and cards here',async()=>{
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.localStorage.setItem('scribe-library-key','a'.repeat(64));
  w.localStorage.setItem('scribe-local-v1',JSON.stringify({docs:[{id:'mine',title:'我的文献'}],cards:[],deletedDocs:[],minutes:60,reviewed:0,settings:{auto:true}}));
  const pushed=[];
  const cloud={callFunction:async(name,body)=>{
    if(name==='scribe-library'){
      pushed.push(...(body.changes||[]).map(change=>change.kind+':'+change.id));
      return {entries:(body.changes||[]).map(change=>({kind:change.kind,entry_id:change.id,value:change.value,revision:1,deleted:change.deleted})),documents:[],conflicts:[]};
    }
    return {};
  }};
  await betaPage(w,cloud);
  const backup={docs:[{id:'cloud-old',title:'旧书库文献',pages:9,sourcePages:[{id:'o1',order:1,name:'o1.png',text:'Old page.'}]}],
    cards:[{id:'card-1',type:'word',term:'inherit',meaning:'继承'}],deletedDocs:[{id:'gone',title:'已删文献'}],
    minutes:412,reviewed:12,settings:{glossary:'agency = 能动性'}};
  const input=w.document.querySelector('#restoreBackupFile');
  Object.defineProperty(input,'files',{value:[new w.File([JSON.stringify(backup)],'scribe-learning-data.json',{type:'application/json'})],configurable:true});
  input.dispatchEvent(new w.Event('change'));await tick();await tick();await tick();
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  assert.deepEqual(saved.docs.map(doc=>doc.id),['mine','cloud-old'],'恢复的文献与已有文献并存');
  assert.deepEqual(saved.deletedDocs.map(doc=>doc.id),['gone'],'备份里已删除的文献不会被放回书架');
  assert.equal(saved.cards[0].term,'inherit');
  assert.equal(saved.minutes,412,'学习时长取较大值，不把已有投入算少');
  assert.equal(saved.settings.glossary,'agency = 能动性');
  assert.ok(pushed.includes('doc:cloud-old')&&pushed.includes('card:card-1'),'恢复的内容随后会同步到云端书库');
  assert.match(w.document.querySelector('#cloudSyncState').textContent,/已恢复/,'用户能看到恢复了什么');
  dom.window.close();
});

test('a restored backup never overwrites work already in this library',async()=>{
  const dom=new JSDOM(BETA_DOM,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.localStorage.setItem('scribe-library-key','a'.repeat(64));
  w.localStorage.setItem('scribe-local-v1',JSON.stringify({docs:[{id:'cloud-old',title:'我改过的标题',progress:88}],cards:[{id:'card-1',term:'inherit',meaning:'本机释义'}],deletedDocs:[],minutes:900,reviewed:0,settings:{}}));
  const cloud={callFunction:async(name,body)=>{
    if(name==='scribe-library')return {entries:[],documents:[],conflicts:[]};
    return {};
  }};
  await betaPage(w,cloud);
  const input=w.document.querySelector('#restoreBackupFile');
  Object.defineProperty(input,'files',{value:[new w.File([JSON.stringify({docs:[{id:'cloud-old',title:'旧标题'}],cards:[{id:'card-1',term:'inherit',meaning:'旧释义'}],minutes:412})],'scribe-learning-data.json',{type:'application/json'})],configurable:true});
  input.dispatchEvent(new w.Event('change'));await tick();await tick();await tick();
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  assert.equal(saved.docs.find(doc=>doc.id==='cloud-old').title,'我改过的标题','同 id 的文献保留本机版本');
  assert.equal(saved.cards.find(card=>card.id==='card-1').meaning,'本机释义');
  assert.equal(saved.minutes,900);
  assert.match(w.document.querySelector('#cloudSyncState').textContent,/本机都已经有了/);
  dom.window.close();
});

const APP_STATE={docs:[{id:'d1',title:'Original book',author:'T',category:'T',status:'reading',color:'new',pages:2,progress:5,time:'0 h'}],cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',settings:{auto:true,timer:true,glossary:''}};
async function renderApp(w,html){
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/type=["']module["']|\bsrc=/.test(match[1]))w.eval(match[2]);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));await tick();await tick();
}

test('a fresh browser stores the seed so card actions can pair, and covers stay stable',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  await renderApp(w,html);
  // 全新浏览器：示例必须真的写进存储，否则重命名/删除按钮拿不到对应文献（历史 bug）。
  const stored=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  assert.ok(Array.isArray(stored.docs)&&stored.docs.length,'示例状态要落盘，卡片操作才能配对');
  const cards=[...w.document.querySelectorAll('#books .book')];
  assert.ok(cards.length,'书库要渲染出文献卡片');
  const coverSource=cards[0].querySelector('.cover-photo').getAttribute('src');
  assert.match(coverSource,/^https:\/\/images\.unsplash\.com\//,'无封面文献用风景图作封面');
  w.dispatchEvent(new w.Event('scribe-cloud-updated'));
  const again=[...w.document.querySelectorAll('#books .book')][0].querySelector('.cover-photo').getAttribute('src');
  assert.equal(again,coverSource,'同一篇文献每次都用同一张封面');
  dom.window.close();
});

test('renaming a book in place writes it back and carries it to the cloud library',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://scribe.test',runScripts:'outside-only'}),w=dom.window;
  w.structuredClone=structuredClone;w.TextEncoder=TextEncoder;w.scrollTo=()=>{};
  w.setTimeout=()=>0;w.setInterval=()=>0;w.fetch=()=>new Promise(()=>{});
  const syncs=[];
  const cloud={callFunction:async(name,body)=>{
    if(name!=='scribe-library'||body.action!=='sync')return {};
    syncs.push(body.changes||[]);
    // 服务端回声：带上递增修订号，后续写入才会被当成新版本而不是重复插入。
    return {entries:(body.changes||[]).map(change=>({kind:change.kind,entry_id:change.id,value:change.value,revision:(change.revision||0)+1,deleted:change.deleted===true})),documents:[],conflicts:[]};
  }};
  w.__scribeCloud=cloud;
  w.localStorage.setItem('scribe-library-key','a'.repeat(64));
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(APP_STATE));
  w.eval(await inlineModules('sync-state.js','restore-backup.js','cloud-library.js')+'\nwindow.installLibrary=installLibrary;');
  w.installLibrary(cloud);
  await renderApp(w,html);
  const card=w.document.querySelector('#books .book');
  assert.ok(card.querySelector('.book-rename'),'书库卡片上有重命名入口');
  card.querySelector('.book-rename').click();
  const input=card.querySelector('.book-rename-input');
  assert.equal(input.value,'Original book','就地编辑从当前标题开始');
  input.value='  重命名后的书  ';
  card.querySelector('.save-rename').click();
  assert.equal(JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0].title,'重命名后的书','标题写回本机存储并去掉首尾空格');
  assert.match(w.document.querySelector('#books').textContent,/重命名后的书/);
  await w.__scribeCloud.library.sync();await tick();
  const pushed=syncs.flat().filter(change=>change.kind==='doc'&&change.id==='d1');
  assert.ok(pushed.length,'重命名要进入待发变更');
  assert.equal(pushed[pushed.length-1].value.title,'重命名后的书','云端拿到的是新标题');
  dom.window.close();
});

test('existing flat scans get an interactive exercise hierarchy while their source blocks remain intact',async()=>{
  const paragraphs=[
    {text:'ERPAREGSHE BMS RGEAZR'},
    {text:'[ Exercise'},
    {text:'For each set of statements below, decide whether it constitutes an argument.'},
    {text:'1. Some people are good at English, and some are not.'},
    {text:'In 1905, an American astronomer observed deviations in two orbits.',translation:'1905 年，一位美国天文学家观察到了两条轨道的偏差。'},
    {text:'3. There are many opinions on this issue, but the retirement age should not be raised.'},
    {text:'4. Another question includes multiple sentences.'},
    {text:'§. Johnson stole the money because he needed the money to buy food.'},
    {text:'6. A bird hatched from an egg.'},
  ];
  const doc=seedDoc('structured-scan','Scanned chapter');
  doc.sourcePages=[{id:'scan-5',order:1,name:'scan.jpg',type:'image/jpeg',url:'/scan.jpg',paragraphs}];
  const state={docs:[doc],activeDocId:doc.id,cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',settings:{}};
  const {w,dom}=await freshPage(state,'');
  w.__scribeArrangeReadingPage=arrangeReadingPage;
  w.dispatchEvent(new w.Event('scribe-reader-open'));
  const paper=w.document.querySelector('#paper .reading-flow');
  assert.equal(paper.querySelector('h3').textContent,'Exercise');
  assert.match(paper.querySelector('.src-instructions').textContent,/For each set/);
  const items=[...paper.querySelectorAll('ol > li')];
  assert.deepEqual(items.map(item=>item.value),[1,2,3,4,5,6]);
  assert.equal(items[4].querySelector('.para').dataset.sourceParagraph,'8');
  assert.equal(items[4].querySelector('.capture-word').textContent,'Johnson');
  assert.match(items[1].querySelector('.src-trans').textContent,/1905 年/);
  assert.match(paper.querySelector('details.src-marginalia').textContent,/ERPAREGSHE/);
  assert.equal(paper.querySelector('details.src-marginalia').open,false);
  assert.deepEqual(JSON.parse(w.localStorage.getItem('scribe-local-v1')).docs[0].sourcePages[0].paragraphs,paragraphs);
  dom.window.close();
});

test('formal section levels, OCR typography and block kinds give different reading roles',()=>{
  const paragraphs=[
    {text:'CHAPTER 2'},
    {text:'BASICS OF ARGUMENTS'},
    {text:'In everyday reading, a claim often depends on a set of reasons that can be examined individually.'},
    {text:'2.1.1 Identifying the premises'},
    {text:'This paragraph explains how a reader can distinguish evidence from the conclusion of an argument.'},
    {text:'A worked example',ocr:{scale:1.34}},
    {text:'Some examples are long enough to clarify the difference between a premise and a conclusion.'},
    {text:'Illustrations and context',kind:'heading',level:3},
    {text:'These terms should be compared with those introduced in the source.'},
  ];
  const layout=arrangeReadingPage(paragraphs);
  assert.deepEqual(layout.content.slice(0,3).map(block=>block.kind),['chapter-label','title','paragraph']);
  assert.deepEqual(layout.headings.map(block=>block.level??null),[null,3,2,3]);
});

test('printed wraps rejoin screenshot fragments while preserving word anchors and stored translations',async()=>{
  const paragraphs=[
    {text:'Consider another example:'},
    {text:'Before accepting a part-time job, I would suggest that you carefully consider'},
    {text:'your course load. Will you have sufficient time to prepare for classes and tests, and'},
    {text:'will the job take up too much of your energy?'},
    {text:'This short passage lacks a conclusion and supporting reasons.'},
    {text:"If you take this part-time job, you won't have sufficient time to prepare for classes and tests, and the job will drain your energy. So you shouldn't accept this",translation:'所以你不该接受这份'},
    {text:'job.',translation:'工作。'},
    {text:'In everyday life, we often use the word argument to refer to a dispute.'},
  ];
  const doc=seedDoc('wrapped-scan','Printed wraps');
  doc.sourcePages=[{id:'scan-wrap',order:1,name:'scan.jpg',type:'image/jpeg',url:'/scan.jpg',paragraphs}];
  const state={docs:[doc],activeDocId:doc.id,cards:[],deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',settings:{}};
  const {w,dom}=await freshPage(state,'');
  w.__scribeArrangeReadingPage=arrangeReadingPage;
  w.dispatchEvent(new w.Event('scribe-reader-open'));
  const body=[...w.document.querySelectorAll('#paper .reading-flow p.para')];
  assert.equal(body.length,5);
  assert.match(body[1].textContent,/consider your course load/);
  assert.match(body[1].textContent,/tests, and will the job/);
  assert.match(body[3].textContent,/shouldn't accept this job\.$/);
  const finalWord=body[3].querySelector('[data-source-paragraph="7"] .capture-word');
  assert.equal(finalWord.textContent,'job');
  finalWord.click();
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  assert.equal(saved.cards.find(card=>card.term==='job')?.paragraphIndex,7);
  assert.match(body[3].parentElement.querySelector('.src-trans').textContent,/所以你不该接受这份\s*工作。/);
  assert.deepEqual(saved.docs[0].sourcePages[0].paragraphs,paragraphs);
  await tick();
  dom.window.close();
});

test('wrapped-line repair honors OCR columns, real paragraph endings and semantic boundaries',()=>{
  const blocks=[
    {text:'Continue with the',ocr:{box:[100,120,570,145],lineHeight:24}},
    {text:'Johnson account before reading the conclusion.',ocr:{box:[101,151,570,174],lineHeight:24}},
    {text:'In a different example, the first line ends here.'},
    {text:'another paragraph begins with incorrectly lowercased text.'},
    {text:'The last words in the left column',ocr:{box:[100,800,570,822],lineHeight:24}},
    {text:'begin the right column separately.',ocr:{box:[650,120,1000,144],lineHeight:24}},
    {text:'1. Review the example and consider the evidence'},
    {text:'2. Write down the conclusion.'},
    {text:'Analysis of the claims',kind:'heading'},
    {text:'the first line of the next section begins here.'},
  ];
  const {content}=arrangeReadingPage(blocks);
  assert.match(content[0].text,/with the Johnson account/);
  assert.equal(content[1].text,blocks[2].text);
  assert.equal(content[2].text,blocks[3].text);
  assert.equal(content[3].text,blocks[4].text);
  assert.equal(content[4].text,blocks[5].text);
  assert.deepEqual(content[5].items.map(item=>item.number),[1,2]);
  assert.equal(content[6].kind,'heading');
  assert.equal(content[7].text,blocks[9].text);
});


test('old failed word cards heal on opening without requiring the words to be clicked again',async()=>{
  const terms=['Johnson','afraid','obvious'];
  const doc=seedDoc('word-repair','Vocabulary repair');
  doc.sourcePages=[{id:'word-page',order:1,name:'scan.jpg',type:'image/jpeg',url:'/scan.jpg',paragraphs:[{text:'Johnson was afraid of the obvious result.'}]}];
  const cards=terms.map((term,index)=>({id:'broken-'+index,type:'word',term,documentId:doc.id,documentTitle:doc.title,context:'Johnson was afraid of the obvious result.',meaning:'站点暂时无法连接 AI 服务。可先恢复英文正文，再检查 AI 连接。',lookupFailed:true}));
  const state={docs:[doc],activeDocId:doc.id,cards,deletedDocs:[],minutes:0,reviewed:0,filter:'all',tab:'all',kind:'all',settings:{}};
  const {w,dom}=await freshPage(state,'a'.repeat(64));
  const calls=[];
  w.__scribeCloud={callFunction:async(name,body)=>{
    if(name==='scribe-study'&&body.action==='define'){
      calls.push(body.words.map(item=>item.word));
      return {words:await Promise.all(body.words.map(item=>dictionaryEntry(item.word)))};
    }
    return {files:[]};
  },library:{sync:async()=>{}}};
  w.dispatchEvent(new w.Event('scribe-cloud-updated'));
  for(let attempt=0;attempt<50;attempt++){
    if(JSON.parse(w.localStorage.getItem('scribe-local-v1')).cards.every(card=>card.translation))break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1')).cards;
  assert.deepEqual([...new Set(calls.flat())].sort(),terms.slice().sort());
  assert.ok(saved.every(card=>card.phonetic&&card.translation&&card.definitionSource==='dictionary'&&!card.lookupFailed));
  const panel=w.document.querySelector('#captureTabPanel');
  assert.match(panel.textContent,/约翰逊/);
  assert.match(panel.textContent,/害怕/);
  assert.match(panel.textContent,/明显/);
  assert.ok(!panel.textContent.includes('无法连接 AI'));
  await tick();
  dom.window.close();
});

test('scan borders disappear while exercise order, source anchors and legitimate symbols survive',()=>{
  const paragraphs=[
    {text:'1. Nobody came out the front door except the delivery man; therefore the murderer left by the back door.',translation:'第一题。'},
    {text:'2. Plastic surgery is bad because it is unnatural.',translation:'第二题。'},
    {text:'| 1 3. There is nothing wrong with talking on a mobile phone during lectures. Other students | do it all the time. |',translation:'第三题。'},
    {text:']'}, {text:'|'},
    {text:"4. The defendant should not be sent to prison because she is a good person at heart.",translation:'第四题。'},
    {text:'8. We should be allowed to laugh out loud whenever we want.',translation:'第五题。'},
    {text:'6. Sanya is warm all year round and has beautiful beaches.',translation:'第六题。'},
    {text:'The absolute value |x| is nonnegative. The probability P(A | B) is conditional.'},
    {kind:'table',text:'A | B\n1 | 2'}
  ];
  const {content}=arrangeReadingPage(paragraphs);
  const items=content.find(block=>block.kind==='list-group').items;
  assert.deepEqual(items.map(item=>item.number),[1,2,3,4,5,6]);
  assert.equal(items[2].sourceIndex,2);assert.equal(items[3].sourceIndex,5);
  assert.ok(items.every(item=>item.translation));
  assert.ok(!items[2].text.includes('|'));
  assert.equal(items[4].originalNumber,8);
  assert.equal(content.length,3,'decoration must not create empty paragraph gaps');
  assert.match(content[1].text,/\|x\|/);
  assert.match(content[1].text,/P\(A \| B\)/);
  assert.equal(content[2].text,'A | B\n1 | 2');
});

test('repeated OCR bullet letters are rendered as question bullets, preserving actual text',()=>{
  const {content}=arrangeReadingPage([
    {text:'Consider the following questions:'},
    {text:'e In everyday life, does the audience have prior knowledge?'},
    {text:'eo In academic contexts, is the audience an expert?'},
    {text:'e Does the audience agree with the assumption?'}
  ]);
  const list=content.find(block=>block.kind==='list-group');
  assert.equal(list.listType,'bullet');
  assert.deepEqual(list.items.map(item=>item.text),[
    'In everyday life, does the audience have prior knowledge?',
    'In academic contexts, is the audience an expert?',
    'Does the audience agree with the assumption?'
  ]);
});

test('reader waits for the whole Sites book and uses saved translations without translating on open',async()=>{
  const page={id:'p1',order:1,name:'page.jpg',type:'image/jpeg',url:'/page.jpg',urlAt:Date.now(),ocrStage:'bilingual',ocrStatus:'complete',layoutVersion:3,paragraphs:[{text:'Dogs are mammals.',translation:'狗是哺乳动物。'}]};
  const second={...page,id:'p2',order:2,ocrStage:'translate',ocrStatus:'pending',paragraphs:[{text:'Another paragraph.',translation:'',translationChecked:true}]};
  const book={...seedDoc('bi-book','Bilingual import'),cloudSessionId:'session',processingState:'processing',pages:2,lastPage:0,sourcePages:[page,second]};
  const state={docs:[book],activeDocId:book.id,cards:[],settings:{}};
  const {w,dom}=await freshPage(state,'');
  const requests=[];
  w.__scribeCloud={provider:'sites',account:{token:()=> 'fixture'},callFunction:async(name,body)=>requests.push([name,body])};
  w.document.querySelector('.nav button[data-view="reader"]').click();
  w.document.querySelector('[data-mode="bi"]').click();
  w.dispatchEvent(new w.Event('scribe-reader-open'));
  assert.match(w.document.querySelector('[data-bilingual-progress]').textContent,/1 \/ 2/);
  assert.equal(w.document.querySelector('#paper .reading-flow'),null);
  assert.equal(w.document.querySelector('#paper .capture-word'),null);
  assert.deepEqual(requests,[]);
  book.processingState='ready';
  second.ocrStage='bilingual';second.ocrStatus='complete';second.paragraphs[0].translation='另一个段落。';
  w.localStorage.setItem('scribe-local-v1',JSON.stringify(state));
  w.dispatchEvent(new w.Event('scribe-cloud-pages-updated'));
  const paper=w.document.querySelector('#paper');
  assert.match(paper.querySelector('.src-trans').textContent,/狗是哺乳动物/);
  assert.equal(paper.classList.contains('mode-bi'),true);
  assert.equal(w.getComputedStyle(paper.querySelector('.src-trans')).display,'block');
  paper.querySelector('[data-source-next]').click();
  assert.match(paper.querySelector('.src-trans').textContent,/另一个段落/);
  assert.deepEqual(requests,[]);
  dom.window.close();
});

test('semantic reading renders source panels, accessible table, diagram relations and endnotes with working word capture',async()=>{
  const doc=seedDoc('semantic','Chapter reader');
  const diagram={nodes:[{id:'a',text:'Evidence'},{id:'b',text:'Conclusion'}],edges:[{from:'a',to:'b',label:'supports'}]};
  const paragraphs=[
    {kind:'title',titleRole:'opening',text:'CHAPTER TWO',translation:'第二章'},
    {kind:'title',titleRole:'opening',text:'BASICS OF ARGUMENTS',translation:'论证基础'},
    {kind:'heading',level:1,text:'Definition of arguments',groupId:'one',boxRole:'definition',translation:'论证的定义'},
    {kind:'paragraph',text:'An argument supports a claim.',groupId:'one',boxRole:'definition',translation:'论证支持主张。'},
    {kind:'footnote',text:'1. Logic notes.',translation:'逻辑注释。'},
    {kind:'table',text:'Term\tMeaning\nClaim\t',headerRows:1,translation:'术语与含义'},
    {kind:'diagram',text:'Evidence supports Conclusion',diagram,translation:'证据支持结论'},
    {kind:'figure',text:'Figure 1. Original chart.',translation:'原图表'},
  ];
  doc.sourcePages=[{id:'p',order:1,name:'scan.jpg',type:'image/jpeg',url:'/scan.jpg',paragraphs}];
  const state={docs:[doc],activeDocId:doc.id,cards:[],deletedDocs:[],settings:{}};
  const {w,dom}=await freshPage(state,'');
  w.__scribeArrangeReadingPage=arrangeReadingPage;w.dispatchEvent(new w.Event('scribe-reader-open'));
  const flow=w.document.querySelector('#paper .reading-flow');
  assert.equal(flow.querySelectorAll('.src-box-definition').length,1);
  assert.equal(flow.querySelectorAll('th[scope="col"]').length,2);
  assert.equal(flow.querySelector('tbody tr:last-child td:last-child').textContent,'');
  assert.equal(flow.querySelectorAll('.src-graph-relations li').length,1);
  assert.match(flow.querySelector('.src-graph-link').textContent,/supports/);
  assert.equal(flow.querySelector('.src-notes .para').dataset.sourceParagraph,'5');
  assert.equal(flow.querySelector('.src-notes').previousElementSibling.classList.contains('src-figure'),true);
  flow.querySelector('.src-graph-node .capture-word').click();await tick();
  assert.ok(JSON.parse(w.localStorage.getItem('scribe-local-v1')).cards.some(card=>card.term==='Evidence'));
  let scrolled=false;w.document.querySelector('.source-original').scrollIntoView=()=>{scrolled=true;};
  flow.querySelector('[data-view-source-figure]').click();
  assert.equal(w.document.querySelector('.source-original').open,true);assert.equal(scrolled,true);
  assert.equal(flow.querySelectorAll('[id]').length,new Set([...flow.querySelectorAll('[id]')].map(n=>n.id)).size);
  dom.window.close();
});

test('reformatting a ready book is explicit and preserves current study state',async()=>{
  const doc=seedDoc('auto-layout','Old reading book');doc.cloudSessionId='session-layout';doc.processingState='ready';doc.pages=1;
  doc.sourcePages=[{id:'old-page',sourceFileId:'old-file',order:1,name:'scan.jpg',type:'image/jpeg',url:'/scan.jpg',urlAt:Date.now(),layoutVersion:2,ocrStage:'bilingual',ocrStatus:'complete',paragraphs:[{text:'() Definition of arguments',translation:'论证的定义'}]}];
  const state={docs:[doc],activeDocId:doc.id,cards:[{id:'existing',term:'claim',type:'word',documentId:doc.id}],deletedDocs:[],settings:{},minutes:27};
  const {w,dom}=await freshPage(state,'');const calls=[];let synced=0;
  w.__scribeArrangeReadingPage=arrangeReadingPage;
  w.__scribeCloud={provider:'sites',account:{token:()=> 'fixture-token'},library:{sync:async()=>{synced++;}},callFunction:async(name,body)=>{calls.push(body);return {queued:1,nextCursor:null};}};
  w.dispatchEvent(new w.Event('scribe-reader-open'));await tick();await tick();
  w.dispatchEvent(new w.Event('scribe-reader-open'));await tick();
  assert.equal(calls.filter(c=>c.action==='reformatBook').length,0);
  w.document.querySelector('[data-reformat-book]').click();await tick();await tick();
  assert.equal(calls.filter(c=>c.action==='reformatBook').length,1);
  assert.equal(synced,1);
  const saved=JSON.parse(w.localStorage.getItem('scribe-local-v1'));
  assert.equal(saved.docs[0].sourcePages[0].layoutVersion,2,'requested is not completed');
  assert.equal(saved.cards[0].id,'existing');assert.equal(saved.minutes,27);
  assert.equal(w.document.querySelector('.reading-flow h3').textContent,'Definition of arguments');
  assert.match(w.document.querySelector('#paper').textContent,/尚未完成原图结构核验/);
  dom.window.close();
});
